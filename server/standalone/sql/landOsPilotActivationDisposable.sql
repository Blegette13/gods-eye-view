-- A separate, request-bound activation after a committed suspended enrollment.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR session_user <> 'postgres' OR current_user <> session_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regclass('ldos_enrollment.inbox_deliveries') IS NULL
     OR to_regrole('ldos_auth_gateway_login') IS NOT NULL OR EXISTS (SELECT FROM ldos_app_auth.accounts) THEN
    RAISE EXCEPTION 'Empty isolated pilot inbox database required';
  END IF;
END $$;

CREATE ROLE ldos_activation_writer NOLOGIN NOINHERIT;
CREATE ROLE ldos_activation_executor LOGIN NOINHERIT;
CREATE TABLE ldos_enrollment.activation_actions (
  action_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES ldos_app_auth.enrollment_requests,
  reviewer uuid NOT NULL REFERENCES ldos_app_auth.enrollment_reviewer_authorities,
  authority_revision bigint NOT NULL CHECK (authority_revision > 0),
  account_revision bigint NOT NULL CHECK (account_revision > 0),
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_activation_action BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_enrollment.activation_actions
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
ALTER TABLE ldos_enrollment.review_evidence ADD COLUMN activation_action uuid UNIQUE REFERENCES ldos_enrollment.activation_actions;
-- Each activation attempt may have one approval. Exactly one can be consumed
-- for the enrollment. An expired attempt can be replaced by a fresh ceremony.
ALTER TABLE ldos_app_auth.enrollment_approvals DROP CONSTRAINT enrollment_approvals_request_id_purpose_key;
CREATE UNIQUE INDEX one_enrollment_or_completed_activation ON ldos_app_auth.enrollment_approvals(request_id,purpose)
  WHERE purpose='enroll_suspended' OR approval_state='consumed';
ALTER TABLE ldos_app_auth.enrollment_audit_events
  DROP CONSTRAINT enrollment_audit_events_event_type_check,
  ADD CHECK (event_type IN ('requested','reviewed','denied','enrolled_suspended','activation_reviewed','activated','revoked')),
  ADD COLUMN activation_receipt uuid REFERENCES ldos_enrollment.review_evidence(receipt_id),
  ADD CHECK ((event_type IN ('activation_reviewed','activated')) = (activation_receipt IS NOT NULL));
CREATE UNIQUE INDEX one_event_per_activation_receipt ON ldos_app_auth.enrollment_audit_events(activation_receipt,event_type)
  WHERE activation_receipt IS NOT NULL;

CREATE VIEW ldos_enrollment.activation_targets AS
SELECT q.request_id,q.subject,q.issuer,i.issued_by,a.revision AS account_revision
FROM ldos_app_auth.enrollment_requests q
JOIN ldos_app_auth.enrollment_invitations i USING(invite_id,subject,issuer)
JOIN ldos_enrollment.inbox_deliveries d USING(invite_id)
JOIN ldos_app_auth.accounts a ON a.subject=q.subject AND a.account_state='suspended'
JOIN ldos_app_auth.enrollment_audit_events e ON e.request_id=q.request_id AND e.subject=q.subject
  AND e.event_type='enrolled_suspended' AND e.account_revision=a.revision
JOIN ldos_app_auth.enrollment_approvals p ON p.request_id=q.request_id AND p.subject=q.subject AND p.issuer=q.issuer
  AND p.reviewer_subject=e.reviewer_subject AND p.purpose='enroll_suspended' AND p.decision='approve' AND p.approval_state='consumed'
WHERE q.request_state='enrolled_suspended' AND i.invitation_state='redeemed';

CREATE FUNCTION ldos_enrollment.open_activation(id uuid, person uuid, project text) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE target ldos_enrollment.activation_targets; authority bigint; handle uuid;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  SELECT * INTO STRICT target FROM ldos_enrollment.activation_targets t
    WHERE t.request_id=id AND t.issuer=project AND person NOT IN (t.issued_by,t.subject);
  authority := ldos_enrollment.reviewer_revision(person,project);
  INSERT INTO ldos_enrollment.activation_actions(request_id,reviewer,authority_revision,account_revision)
    VALUES (id,person,authority,target.account_revision) RETURNING action_id INTO STRICT handle;
  RETURN handle;
END $$;

CREATE VIEW ldos_enrollment.pending_activation_actions AS
SELECT x.*,t.subject,t.issuer FROM ldos_enrollment.activation_actions x
JOIN ldos_enrollment.activation_targets t USING(request_id,account_revision)
WHERE x.reviewer NOT IN (t.subject,t.issued_by);

CREATE FUNCTION ldos_enrollment.record_activation_evidence(
  action uuid,person uuid,project text,session_hash text,factor text,factor_at timestamptz,valid_until timestamptz
) RETURNS uuid LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE target ldos_enrollment.pending_activation_actions; handle uuid; deadline timestamptz;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  SELECT * INTO STRICT target FROM ldos_enrollment.pending_activation_actions x
    WHERE x.action_id=action AND x.reviewer=person AND x.issuer=project;
  deadline := least(valid_until,target.opened_at+interval '5 minutes');
  IF factor_at <> date_trunc('second',factor_at) OR factor_at <= target.opened_at OR factor_at > clock_timestamp()
     OR deadline <= clock_timestamp() OR valid_until > factor_at+interval '15 minutes'
     OR ldos_enrollment.reviewer_revision(person,project) <> target.authority_revision THEN
    RAISE EXCEPTION 'Fresh MFA after opening this activation is required' USING ERRCODE='42501';
  END IF;
  INSERT INTO ldos_enrollment.review_evidence(request_id,reviewer,authority_revision,session_digest,factor_type,verified_at,expires_at,activation_action)
    VALUES(target.request_id,person,target.authority_revision,session_hash,factor,factor_at,deadline,action)
    ON CONFLICT DO NOTHING;
  SELECT e.receipt_id INTO STRICT handle FROM ldos_enrollment.review_evidence e
    WHERE e.activation_action=action AND e.reviewer=person AND e.session_digest=session_hash AND e.factor_type=factor
      AND e.verified_at=factor_at AND e.expires_at<=deadline AND e.expires_at>clock_timestamp();
  RETURN handle;
END $$;

CREATE VIEW ldos_enrollment.current_activation_evidence AS
SELECT x.action_id,x.request_id,x.subject,x.issuer,x.reviewer,x.authority_revision,x.account_revision,e.receipt_id,e.expires_at
FROM ldos_enrollment.pending_activation_actions x JOIN ldos_enrollment.review_evidence e
  ON e.activation_action=x.action_id AND e.request_id=x.request_id AND e.reviewer=x.reviewer AND e.authority_revision=x.authority_revision
WHERE e.verified_at>x.opened_at AND e.expires_at<=x.opened_at+interval '5 minutes';

CREATE FUNCTION ldos_enrollment.require_activation_evidence(action uuid, handle uuid)
RETURNS ldos_enrollment.current_activation_evidence LANGUAGE plpgsql STRICT SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE proof ldos_enrollment.current_activation_evidence;
BEGIN
  SELECT * INTO STRICT proof FROM ldos_enrollment.current_activation_evidence e
    WHERE e.action_id=action AND e.receipt_id=handle AND e.expires_at>clock_timestamp();
  IF ldos_enrollment.reviewer_revision(proof.reviewer,proof.issuer) <> proof.authority_revision THEN
    RAISE EXCEPTION 'Current activation reviewer required' USING ERRCODE='42501';
  END IF;
  RETURN proof;
END $$;

CREATE FUNCTION ldos_enrollment.approve_activation(action uuid, handle uuid) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE proof ldos_enrollment.current_activation_evidence;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_auth_review_issuer_login');
  proof := ldos_enrollment.require_activation_evidence(action,handle);
  INSERT INTO ldos_app_auth.enrollment_approvals
    (approval_id,request_id,subject,issuer,reviewer_subject,purpose,decision,approval_state,nonce_digest,expires_at)
    VALUES(handle,proof.request_id,proof.subject,proof.issuer,proof.reviewer,'activate','approve','unconsumed',
      encode(sha256(uuid_send(handle)),'hex'),proof.expires_at)
    ON CONFLICT (approval_id) DO NOTHING;
  IF FOUND THEN
    INSERT INTO ldos_app_auth.enrollment_audit_events(event_id,request_id,subject,reviewer_subject,event_type,activation_receipt)
      VALUES(gen_random_uuid(),proof.request_id,proof.subject,proof.reviewer,'activation_reviewed',handle);
    IF NOT FOUND THEN RAISE EXCEPTION 'Activation review audit required'; END IF;
  END IF;
  RETURN handle;
END $$;

-- Preserve the original request guard for every previous operation. An enrolled
-- applicant's separate activation has its own deadline, even after the invitation expired.
CREATE FUNCTION ldos_enrollment.advance_activation_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE expected ldos_app_auth.enrollment_requests := OLD;
BEGIN
  expected.request_state := 'activated';
  IF session_user <> 'ldos_activation_executor' OR current_user <> 'ldos_activation_writer' OR NEW IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Only the separate activation writer may advance this request' USING ERRCODE='42501';
  END IF;
  NEW.revision := OLD.revision+1;
  RETURN NEW;
END $$;
DROP TRIGGER c14b_request_revision ON ldos_app_auth.enrollment_requests;
CREATE TRIGGER c14b_request_insert_delete BEFORE INSERT OR DELETE ON ldos_app_auth.enrollment_requests
  FOR EACH ROW EXECUTE FUNCTION ldos_app_auth.guard_enrollment_revision();
CREATE TRIGGER c14b_request_revision BEFORE UPDATE ON ldos_app_auth.enrollment_requests FOR EACH ROW
  WHEN (NOT (OLD.request_state='enrolled_suspended' AND NEW.request_state='activated'))
  EXECUTE FUNCTION ldos_app_auth.guard_enrollment_revision();
CREATE TRIGGER activation_request_revision BEFORE UPDATE ON ldos_app_auth.enrollment_requests FOR EACH ROW
  WHEN (OLD.request_state='enrolled_suspended' AND NEW.request_state='activated')
  EXECUTE FUNCTION ldos_enrollment.advance_activation_revision();

CREATE FUNCTION ldos_enrollment.activate_account(action uuid, handle uuid) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE proof ldos_enrollment.current_activation_evidence; new_revision bigint;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_activation_executor');
  proof := ldos_enrollment.require_activation_evidence(action,handle);
  UPDATE ldos_app_auth.enrollment_requests q SET request_state='activated'
    WHERE q.request_id=proof.request_id AND q.subject=proof.subject AND q.issuer=proof.issuer AND q.request_state='enrolled_suspended';
  IF NOT FOUND THEN RAISE EXCEPTION 'Suspended enrollment required'; END IF;
  UPDATE ldos_app_auth.enrollment_approvals p SET approval_state='consumed',consumed_at=clock_timestamp()
    WHERE p.approval_id=handle AND p.request_id=proof.request_id AND p.subject=proof.subject AND p.issuer=proof.issuer
      AND p.reviewer_subject=proof.reviewer AND p.purpose='activate' AND p.decision='approve'
      AND p.approval_state='unconsumed' AND p.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Unused activation approval required'; END IF;
  UPDATE ldos_app_auth.accounts a SET account_state='active'
    WHERE a.subject=proof.subject AND a.account_state='suspended' AND a.revision=proof.account_revision
    RETURNING a.revision INTO STRICT new_revision;
  INSERT INTO ldos_app_auth.enrollment_audit_events(event_id,request_id,subject,reviewer_subject,event_type,account_revision,activation_receipt)
    VALUES(gen_random_uuid(),proof.request_id,proof.subject,proof.reviewer,'activated',new_revision,handle);
  IF NOT FOUND THEN RAISE EXCEPTION 'Activation audit required'; END IF;
  RETURN action;
END $$;

CREATE FUNCTION ldos_enrollment.activation_audit_deadline() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM ldos_app_auth.enrollment_approvals p
    JOIN ldos_enrollment.review_evidence e ON e.receipt_id=p.approval_id AND e.request_id=p.request_id
    JOIN ldos_enrollment.activation_actions x ON x.action_id=e.activation_action AND x.request_id=p.request_id
    WHERE p.approval_id=NEW.activation_receipt AND p.request_id=NEW.request_id AND p.subject=NEW.subject
      AND p.purpose='activate' AND p.decision='approve' AND p.reviewer_subject=NEW.reviewer_subject
      AND x.reviewer=NEW.reviewer_subject AND x.authority_revision=ldos_enrollment.reviewer_revision(x.reviewer,p.issuer)
      AND least(p.expires_at,e.expires_at,x.opened_at+interval '5 minutes')>clock_timestamp()
      AND (NEW.event_type='activation_reviewed' OR (p.approval_state='consumed' AND NEW.account_revision=x.account_revision+1))) THEN
    RAISE EXCEPTION 'Activation evidence expired or changed at commit' USING ERRCODE='42501';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER current_activation_audit AFTER INSERT ON ldos_app_auth.enrollment_audit_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.activation_receipt IS NOT NULL)
  EXECUTE FUNCTION ldos_enrollment.activation_audit_deadline();

CREATE VIEW ldos_enrollment.completed_activations AS
SELECT x.action_id,x.reviewer,x.authority_revision,p.issuer,e.request_id,e.subject,e.account_revision
FROM ldos_app_auth.enrollment_audit_events e
JOIN ldos_enrollment.review_evidence v ON v.receipt_id=e.activation_receipt AND v.request_id=e.request_id
JOIN ldos_enrollment.activation_actions x ON x.action_id=v.activation_action AND x.reviewer=e.reviewer_subject
JOIN ldos_app_auth.enrollment_approvals p ON p.approval_id=v.receipt_id AND p.request_id=e.request_id AND p.subject=e.subject
JOIN ldos_app_auth.accounts a ON a.subject=e.subject AND a.account_state='active' AND a.revision=e.account_revision
WHERE e.event_type='activated' AND p.purpose='activate' AND p.approval_state='consumed';

CREATE FUNCTION ldos_enrollment.completed_activation(action uuid, person uuid, project text) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  RETURN (SELECT c.action_id FROM ldos_enrollment.completed_activations c WHERE c.action_id=action AND c.reviewer=person
    AND c.issuer=project AND c.authority_revision=ldos_enrollment.reviewer_revision(person,project));
END $$;

ALTER FUNCTION ldos_enrollment.open_activation(uuid,uuid,text) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.record_activation_evidence(uuid,uuid,text,text,text,timestamptz,timestamptz) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.completed_activation(uuid,uuid,text) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.approve_activation(uuid,uuid) OWNER TO ldos_auth_review_issuer_writer;
ALTER FUNCTION ldos_enrollment.activate_account(uuid,uuid) OWNER TO ldos_activation_writer;
ALTER FUNCTION ldos_enrollment.activation_audit_deadline() OWNER TO ldos_activation_writer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_enrollment FROM PUBLIC;
GRANT USAGE ON SCHEMA ldos_enrollment TO ldos_activation_executor,ldos_activation_writer;
GRANT USAGE ON SCHEMA ldos_app_auth TO ldos_activation_writer;
GRANT SELECT ON ldos_enrollment.activation_targets,ldos_enrollment.pending_activation_actions,ldos_enrollment.completed_activations TO ldos_bootstrap_provider_owner;
GRANT SELECT ON ldos_enrollment.activation_actions TO ldos_bootstrap_provider_owner,ldos_activation_writer;
GRANT INSERT(request_id,reviewer,authority_revision,account_revision) ON ldos_enrollment.activation_actions TO ldos_bootstrap_provider_owner;
GRANT INSERT(activation_action) ON ldos_enrollment.review_evidence TO ldos_bootstrap_provider_owner;
GRANT SELECT ON ldos_enrollment.current_activation_evidence TO ldos_activation_writer,ldos_auth_review_issuer_writer;
GRANT SELECT ON ldos_enrollment.review_evidence TO ldos_activation_writer;
GRANT SELECT(approval_id) ON ldos_app_auth.enrollment_approvals TO ldos_auth_review_issuer_writer;
GRANT INSERT(activation_receipt) ON ldos_app_auth.enrollment_audit_events TO ldos_auth_review_issuer_writer;
GRANT SELECT(request_id,subject,issuer,request_state), UPDATE(request_state) ON ldos_app_auth.enrollment_requests TO ldos_activation_writer;
GRANT SELECT(approval_id,request_id,subject,issuer,reviewer_subject,purpose,decision,approval_state,expires_at),UPDATE(approval_state,consumed_at)
  ON ldos_app_auth.enrollment_approvals TO ldos_activation_writer;
GRANT SELECT(subject,account_state,revision),UPDATE(account_state) ON ldos_app_auth.accounts TO ldos_activation_writer;
GRANT INSERT(event_id,request_id,subject,reviewer_subject,event_type,account_revision,activation_receipt) ON ldos_app_auth.enrollment_audit_events TO ldos_activation_writer;
GRANT EXECUTE ON FUNCTION ldos_enrollment.require_login(name),ldos_enrollment.reviewer_revision(uuid,text) TO ldos_activation_writer;
GRANT EXECUTE ON FUNCTION ldos_enrollment.require_activation_evidence(uuid,uuid) TO ldos_activation_writer,ldos_auth_review_issuer_writer;
GRANT EXECUTE ON FUNCTION ldos_enrollment.open_activation(uuid,uuid,text),ldos_enrollment.completed_activation(uuid,uuid,text),
  ldos_enrollment.record_activation_evidence(uuid,uuid,text,text,text,timestamptz,timestamptz) TO ldos_bootstrap_provider_login;
GRANT EXECUTE ON FUNCTION ldos_enrollment.approve_activation(uuid,uuid) TO ldos_auth_review_issuer_login;
GRANT EXECUTE ON FUNCTION ldos_enrollment.activate_account(uuid,uuid) TO ldos_activation_executor;
COMMIT;
