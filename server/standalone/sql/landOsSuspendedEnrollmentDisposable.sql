-- C14B2C3E. Install only in the disposable Auth / PostgreSQL integration fixture.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR session_user <> 'postgres' OR current_user <> 'postgres'
     OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int / 10000 <> 17
     OR current_setting('password_encryption') <> 'scram-sha-256'
     OR to_regclass('ldos_bootstrap.provider_receipts') IS NULL
     OR to_regrole('ldos_auth_enrollment_writer') IS NULL OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_reviewer_authorities)
     OR EXISTS (SELECT FROM ldos_app_auth.accounts) THEN
    RAISE EXCEPTION 'Empty loopback PostgreSQL 17 enrollment fixture required';
  END IF;
END $$;

CREATE SCHEMA ldos_enrollment;
REVOKE ALL ON SCHEMA ldos_enrollment FROM PUBLIC;
CREATE TABLE ldos_enrollment.review_evidence (
  receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES ldos_app_auth.enrollment_requests(request_id),
  reviewer uuid NOT NULL REFERENCES ldos_app_auth.enrollment_reviewer_authorities(reviewer_subject),
  authority_revision bigint NOT NULL CHECK (authority_revision > 0),
  session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
  factor_type text NOT NULL CHECK (factor_type IN ('totp','phone','webauthn')),
  verified_at timestamptz NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  UNIQUE (session_digest, verified_at),
  CHECK (verified_at <= issued_at AND issued_at < expires_at AND expires_at <= verified_at + interval '15 minutes')
);
CREATE TRIGGER immutable_review_evidence BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_enrollment.review_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();

CREATE VIEW ldos_enrollment.bound_requests AS
SELECT q.request_id, q.subject, q.issuer, i.issued_by, i.nonce_digest AS invitation_digest, q.request_state, q.created_at,
       least(i.expires_at, q.expires_at) AS expires_at
FROM ldos_app_auth.enrollment_requests q
JOIN ldos_app_auth.enrollment_invitations i USING (invite_id, subject, issuer)
JOIN ldos_bootstrap.project p USING (issuer)
WHERE i.invitation_state = 'redeemed';

CREATE FUNCTION ldos_enrollment.require_login(expected name) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user <> expected OR system_user IS DISTINCT FROM 'scram-sha-256:' || expected::text
     OR current_setting('transaction_isolation') <> 'serializable' OR pg_is_in_recovery()
     OR current_setting('transaction_read_only') <> 'off'
     OR NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = expected AND r.rolcanlogin
       AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
       AND (r.rolvaliduntil IS NULL OR r.rolvaliduntil > clock_timestamp())
       AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)) THEN
    RAISE EXCEPTION 'Enrollment principal unavailable' USING ERRCODE = '42501';
  END IF;
END $$;

-- A share lock orders review and execution with the recovery operator's revocation.
CREATE FUNCTION ldos_enrollment.reviewer_revision(person uuid, project text) RETURNS bigint
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE result bigint;
BEGIN
  SELECT a.revision INTO result FROM ldos_app_auth.enrollment_reviewer_authorities a
    JOIN ldos_bootstrap.ceremonies c ON c.candidate = a.reviewer_subject
    JOIN ldos_bootstrap.decisions d ON d.challenge = c.challenge AND d.authority_revision = a.revision
    WHERE a.reviewer_subject = person AND c.issuer = project AND d.event = 'installed'
      AND a.authority_state = 'active' AND a.authority_scope = 'account_enrollment_review'
    FOR SHARE OF a;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current first reviewer required' USING ERRCODE = '42501'; END IF;
  RETURN result;
END $$;

CREATE FUNCTION ldos_enrollment.audit_redemption(id uuid, invitation ldos_app_auth.enrollment_invitations) RETURNS void
LANGUAGE plpgsql STRICT SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO ldos_app_auth.enrollment_audit_events (event_id, request_id, subject, reviewer_subject, event_type)
    VALUES (gen_random_uuid(), id, invitation.subject, invitation.issued_by, 'requested');
  IF NOT FOUND THEN RAISE EXCEPTION 'Request audit required'; END IF;
END $$;

CREATE FUNCTION ldos_enrollment.redeem_invitation(id uuid, person uuid, project text, nonce_hash text) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  invitation ldos_app_auth.enrollment_invitations;
  new_request uuid := gen_random_uuid();
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  UPDATE ldos_app_auth.enrollment_invitations i SET invitation_state = 'redeemed'
    WHERE i.invite_id = id AND i.subject = person AND i.issuer = project AND i.nonce_digest = nonce_hash
      AND person <> '00000000-0000-0000-0000-000000000000'::uuid
      AND i.invitation_state = 'pending' AND i.expires_at > clock_timestamp()
      AND EXISTS (SELECT FROM ldos_bootstrap.project p WHERE p.issuer = project)
      AND NOT EXISTS (SELECT FROM ldos_app_auth.accounts a WHERE a.subject = person)
    RETURNING i.* INTO invitation;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE = '42501'; END IF;
  INSERT INTO ldos_app_auth.enrollment_requests (request_id, invite_id, subject, issuer, expires_at)
    VALUES (new_request, id, person, project, invitation.expires_at);
  PERFORM ldos_enrollment.audit_redemption(new_request, invitation);
  RETURN new_request;
END $$;

CREATE FUNCTION ldos_enrollment.record_review_evidence(
  id uuid, person uuid, project text, session_hash text, factor text, factor_at timestamptz, valid_until timestamptz
) RETURNS uuid LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  req ldos_enrollment.bound_requests;
  evidence ldos_enrollment.review_evidence;
  revision bigint;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  SELECT * INTO req FROM ldos_enrollment.bound_requests q WHERE q.request_id = id AND q.issuer = project
    AND q.request_state = 'pending' AND q.issued_by <> person AND q.subject <> person;
  IF NOT FOUND OR factor_at <> date_trunc('second', factor_at) OR factor_at < req.created_at
     OR factor_at > clock_timestamp() OR valid_until <= clock_timestamp() OR req.expires_at - interval '1 second' <= clock_timestamp()
     OR valid_until > factor_at + interval '15 minutes' THEN
    RAISE EXCEPTION 'Current MFA for this request required' USING ERRCODE = '42501';
  END IF;
  revision := ldos_enrollment.reviewer_revision(person, project);
  INSERT INTO ldos_enrollment.review_evidence
    (request_id, reviewer, authority_revision, session_digest, factor_type, verified_at, expires_at)
    VALUES (id, person, revision, session_hash, factor, factor_at, least(valid_until, req.expires_at - interval '1 second'))
    ON CONFLICT (session_digest, verified_at) DO NOTHING RETURNING * INTO evidence;
  IF NOT FOUND THEN
    SELECT * INTO evidence FROM ldos_enrollment.review_evidence e WHERE e.request_id = id
      AND e.reviewer = person AND e.authority_revision = revision AND e.session_digest = session_hash
      AND e.factor_type = factor AND e.verified_at = factor_at;
  END IF;
  IF evidence.receipt_id IS NULL OR evidence.expires_at <= clock_timestamp() OR evidence.expires_at > valid_until THEN
    RAISE EXCEPTION 'Enrollment MFA receipt unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN evidence.receipt_id;
END $$;

-- Both writes recheck the same immutable identity binding and the current reviewer revision.
CREATE FUNCTION ldos_enrollment.require_evidence(id uuid, handle uuid, expected_state text)
RETURNS ldos_enrollment.review_evidence LANGUAGE plpgsql STRICT SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  proof ldos_enrollment.review_evidence;
  project text;
BEGIN
  SELECT e.* INTO proof FROM ldos_enrollment.review_evidence e JOIN ldos_enrollment.bound_requests q USING (request_id)
    WHERE e.receipt_id = handle AND e.request_id = id AND q.request_state = expected_state
      AND e.reviewer <> q.subject AND e.reviewer <> q.issued_by
      AND q.invitation_digest <> encode(sha256(uuid_send(handle)),'hex')
      AND least(q.expires_at,e.expires_at) > clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Current request-bound evidence required' USING ERRCODE = '42501'; END IF;
  SELECT q.issuer INTO STRICT project FROM ldos_enrollment.bound_requests q WHERE q.request_id = id;
  IF proof.authority_revision <> ldos_enrollment.reviewer_revision(proof.reviewer, project) THEN
    RAISE EXCEPTION 'Reviewer authority changed' USING ERRCODE = '42501';
  END IF;
  RETURN proof;
END $$;

CREATE FUNCTION ldos_enrollment.approve_suspended(id uuid, handle uuid) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  proof ldos_enrollment.review_evidence;
  applicant uuid;
  project text;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_auth_review_issuer_login');
  proof := ldos_enrollment.require_evidence(id, handle, 'pending');
  UPDATE ldos_app_auth.enrollment_requests SET request_state = 'approved_for_enrollment'
    WHERE request_id = id AND request_state = 'pending'
      AND NOT EXISTS (SELECT FROM ldos_app_auth.accounts a WHERE a.subject = enrollment_requests.subject)
    RETURNING subject, issuer INTO applicant, project;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending enrollment required' USING ERRCODE = '42501'; END IF;
  INSERT INTO ldos_app_auth.enrollment_approvals
    (approval_id,request_id,subject,issuer,reviewer_subject,purpose,decision,approval_state,nonce_digest,expires_at)
    VALUES (handle,id,applicant,project,proof.reviewer,'enroll_suspended','approve','unconsumed',
      encode(sha256(uuid_send(handle)),'hex'),proof.expires_at);
  INSERT INTO ldos_app_auth.enrollment_audit_events (event_id,request_id,subject,reviewer_subject,event_type)
    VALUES (gen_random_uuid(),id,applicant,proof.reviewer,'reviewed');
  IF NOT FOUND THEN RAISE EXCEPTION 'Review audit required'; END IF;
  RETURN handle;
END $$;

CREATE FUNCTION ldos_enrollment.enroll_suspended(id uuid, handle uuid) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  proof ldos_enrollment.review_evidence;
  applicant uuid;
  account_revision bigint;
  initial_state text;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_auth_enrollment_executor_login');
  proof := ldos_enrollment.require_evidence(id, handle, 'approved_for_enrollment');
  UPDATE ldos_app_auth.enrollment_requests SET request_state = 'enrolled_suspended'
    WHERE request_id = id AND request_state = 'approved_for_enrollment' RETURNING subject INTO applicant;
  IF NOT FOUND THEN RAISE EXCEPTION 'Approved enrollment required' USING ERRCODE = '42501'; END IF;
  UPDATE ldos_app_auth.enrollment_approvals SET approval_state = 'consumed', consumed_at = clock_timestamp()
    WHERE approval_id = handle AND request_id = id AND subject = applicant AND reviewer_subject = proof.reviewer
      AND purpose = 'enroll_suspended' AND decision = 'approve' AND approval_state = 'unconsumed'
      AND expires_at > clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Unused approval required' USING ERRCODE = '42501'; END IF;
  INSERT INTO ldos_app_auth.accounts(subject) VALUES (applicant) RETURNING account_state, revision INTO initial_state, account_revision;
  IF initial_state IS DISTINCT FROM 'suspended' OR account_revision IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Suspended account required' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ldos_app_auth.enrollment_audit_events (event_id,request_id,subject,reviewer_subject,event_type,account_revision)
    VALUES (gen_random_uuid(),id,applicant,proof.reviewer,'enrolled_suspended',account_revision);
  IF NOT FOUND THEN RAISE EXCEPTION 'Account audit required'; END IF;
  RETURN applicant;
END $$;

CREATE FUNCTION ldos_enrollment.check_deadline() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM ldos_app_auth.enrollment_approvals a
    JOIN ldos_enrollment.review_evidence e ON e.receipt_id = a.approval_id AND e.request_id = a.request_id
    WHERE a.request_id = NEW.request_id AND e.reviewer = NEW.reviewer_subject AND a.subject = NEW.subject
      AND a.purpose = 'enroll_suspended' AND least(a.expires_at, e.expires_at) > clock_timestamp()) THEN
    RAISE EXCEPTION 'Enrollment approval expired' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER check_suspended_deadline AFTER INSERT ON ldos_app_auth.enrollment_audit_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.event_type IN ('reviewed','enrolled_suspended'))
  EXECUTE FUNCTION ldos_enrollment.check_deadline();

ALTER FUNCTION ldos_enrollment.reviewer_revision(uuid,text) OWNER TO ldos_bootstrap_authority_owner;
ALTER FUNCTION ldos_enrollment.redeem_invitation(uuid,uuid,text,text) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.record_review_evidence(uuid,uuid,text,text,text,timestamptz,timestamptz) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.approve_suspended(uuid,uuid) OWNER TO ldos_auth_review_issuer_writer;
ALTER FUNCTION ldos_enrollment.enroll_suspended(uuid,uuid) OWNER TO ldos_auth_enrollment_writer;
ALTER FUNCTION ldos_enrollment.check_deadline() OWNER TO ldos_auth_enrollment_writer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_enrollment FROM PUBLIC;

GRANT USAGE ON SCHEMA ldos_enrollment TO ldos_bootstrap_provider_owner, ldos_bootstrap_authority_owner,
  ldos_auth_review_issuer_writer, ldos_auth_enrollment_writer, ldos_bootstrap_provider_login,
  ldos_auth_review_issuer_login, ldos_auth_enrollment_executor_login;
GRANT USAGE ON SCHEMA ldos_app_auth TO ldos_bootstrap_provider_owner, ldos_auth_review_issuer_writer, ldos_auth_enrollment_writer;
GRANT SELECT ON ldos_enrollment.bound_requests, ldos_enrollment.review_evidence
  TO ldos_bootstrap_provider_owner, ldos_auth_review_issuer_writer, ldos_auth_enrollment_writer;
GRANT EXECUTE ON FUNCTION ldos_enrollment.require_login(name), ldos_enrollment.reviewer_revision(uuid,text)
  TO ldos_bootstrap_provider_owner, ldos_auth_review_issuer_writer, ldos_auth_enrollment_writer;
GRANT EXECUTE ON FUNCTION ldos_enrollment.require_evidence(uuid,uuid,text) TO ldos_auth_review_issuer_writer, ldos_auth_enrollment_writer;

GRANT EXECUTE ON FUNCTION ldos_enrollment.audit_redemption(uuid,ldos_app_auth.enrollment_invitations) TO ldos_bootstrap_provider_owner;
GRANT SELECT ON ldos_bootstrap.project TO ldos_bootstrap_provider_owner;
GRANT SELECT, UPDATE (invitation_state) ON ldos_app_auth.enrollment_invitations TO ldos_bootstrap_provider_owner;
GRANT SELECT (subject) ON ldos_app_auth.accounts TO ldos_bootstrap_provider_owner, ldos_auth_review_issuer_writer;
GRANT INSERT (request_id,invite_id,subject,issuer,expires_at) ON ldos_app_auth.enrollment_requests TO ldos_bootstrap_provider_owner;
GRANT INSERT (request_id,reviewer,authority_revision,session_digest,factor_type,verified_at,expires_at)
  ON ldos_enrollment.review_evidence TO ldos_bootstrap_provider_owner;
GRANT SELECT (request_id,request_state,subject,issuer), UPDATE (request_state)
  ON ldos_app_auth.enrollment_requests TO ldos_auth_review_issuer_writer, ldos_auth_enrollment_writer;
GRANT INSERT (approval_id,request_id,subject,issuer,reviewer_subject,purpose,decision,approval_state,nonce_digest,expires_at)
  ON ldos_app_auth.enrollment_approvals TO ldos_auth_review_issuer_writer;
GRANT SELECT (approval_id,request_id,subject,reviewer_subject,purpose,decision,approval_state,expires_at),
  UPDATE (approval_state,consumed_at) ON ldos_app_auth.enrollment_approvals TO ldos_auth_enrollment_writer;
GRANT INSERT (subject), SELECT (account_state,revision) ON ldos_app_auth.accounts TO ldos_auth_enrollment_writer;
GRANT INSERT (event_id,request_id,subject,reviewer_subject,event_type)
  ON ldos_app_auth.enrollment_audit_events TO ldos_bootstrap_provider_owner, ldos_auth_review_issuer_writer;
GRANT INSERT (event_id,request_id,subject,reviewer_subject,event_type,account_revision)
  ON ldos_app_auth.enrollment_audit_events TO ldos_auth_enrollment_writer;

GRANT EXECUTE ON FUNCTION ldos_enrollment.redeem_invitation(uuid,uuid,text,text),
  ldos_enrollment.record_review_evidence(uuid,uuid,text,text,text,timestamptz,timestamptz) TO ldos_bootstrap_provider_login;
GRANT EXECUTE ON FUNCTION ldos_enrollment.approve_suspended(uuid,uuid) TO ldos_auth_review_issuer_login;
GRANT EXECUTE ON FUNCTION ldos_enrollment.enroll_suspended(uuid,uuid) TO ldos_auth_enrollment_executor_login;
COMMIT;
