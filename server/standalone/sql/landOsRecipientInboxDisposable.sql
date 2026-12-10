-- C14B2C3G. Recipient delivery on the isolated, empty PG17 pilot.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR session_user <> 'postgres' OR current_user <> session_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regclass('ldos_enrollment.sponsor_actions') IS NULL
     OR to_regrole('ldos_auth_gateway_login') IS NOT NULL OR EXISTS (SELECT FROM ldos_app_auth.enrollment_invitations) THEN
    RAISE EXCEPTION 'Empty isolated pilot invitation database required';
  END IF;
END $$;

CREATE TABLE ldos_enrollment.inbox_deliveries (
  invite_id uuid PRIMARY KEY REFERENCES ldos_app_auth.enrollment_invitations,
  key_version text NOT NULL CHECK (key_version ~ '^[a-z0-9][a-z0-9_-]{0,31}$')
);
CREATE TRIGGER immutable_inbox_delivery BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_enrollment.inbox_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
CREATE INDEX inbound_invitation_order ON ldos_app_auth.enrollment_invitations(subject, issuer, created_at DESC, invite_id DESC);

CREATE ROLE ldos_invitation_mail_worker NOLOGIN NOINHERIT;
CREATE ROLE ldos_invitation_mail_login LOGIN NOINHERIT;
CREATE TABLE ldos_enrollment.invitation_notices (
  invite_id uuid PRIMARY KEY REFERENCES ldos_enrollment.inbox_deliveries,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease uuid, lease_until timestamptz, accepted_at timestamptz,
  CHECK ((lease IS NULL) = (lease_until IS NULL)),
  CHECK (accepted_at IS NULL OR lease IS NULL)
);
CREATE INDEX pending_invitation_notices ON ldos_enrollment.invitation_notices(next_attempt,invite_id) WHERE accepted_at IS NULL;

-- A crash can leave the authenticated sponsor action recorded before issuance.
-- On retry, choose the matching retained key even if the active key has rotated.
CREATE FUNCTION ldos_enrollment.inbox_issuance_version(id uuid, recipient uuid, project text, versions text[], digests text[])
RETURNS text LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE recorded text;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_invitation_issuer_login');
  IF cardinality(versions) <> cardinality(digests) THEN RETURN NULL; END IF;
  SELECT a.nonce_digest INTO recorded FROM ldos_enrollment.sponsor_actions a
    WHERE a.id=inbox_issuance_version.id AND a.operation='invite' AND a.target=recipient AND a.issuer=project;
  IF NOT FOUND THEN RETURN versions[1]; END IF;
  RETURN versions[array_position(digests,recorded)];
END $$;

CREATE FUNCTION ldos_enrollment.issue_inbox_invitation(id uuid, recipient uuid, digest text, version text)
RETURNS uuid LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_invitation_issuer_login');
  PERFORM ldos_enrollment.apply_sponsor_action(id,'invite',recipient,digest);
  INSERT INTO ldos_enrollment.inbox_deliveries (invite_id,key_version) VALUES (id,version) ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT FROM ldos_enrollment.inbox_deliveries d WHERE d.invite_id=id AND d.key_version=version) THEN
    RAISE EXCEPTION 'Invitation delivery binding changed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ldos_enrollment.invitation_notices (invite_id) VALUES (id) ON CONFLICT DO NOTHING;
  RETURN id;
END $$;

CREATE VIEW ldos_enrollment.recipient_invitations AS
SELECT i.invite_id,i.subject,i.issuer,i.created_at,i.expires_at,d.key_version,
  CASE WHEN q.request_id IS NULL THEN 'pending' ELSE 'submitted' END AS state
FROM ldos_enrollment.inbox_deliveries d JOIN ldos_app_auth.enrollment_invitations i USING (invite_id)
JOIN ldos_enrollment.sponsors s ON s.subject=i.issued_by AND s.issuer=i.issuer
LEFT JOIN ldos_app_auth.enrollment_requests q ON q.invite_id=i.invite_id AND q.subject=i.subject AND q.issuer=i.issuer
WHERE (i.invitation_state='pending' AND q.request_id IS NULL AND i.expires_at>statement_timestamp()
       AND s.active AND s.revision=i.sponsor_revision)
   OR (i.invitation_state='redeemed' AND q.request_id IS NOT NULL);

-- The inbox reports only committed milestones for this invitation and subject.
CREATE VIEW ldos_enrollment.inbox_application_status AS
SELECT q.invite_id,q.subject,q.issuer,q.request_id,
  CASE
    WHEN q.request_state='pending' AND q.expires_at>statement_timestamp() THEN 'awaiting_review'
    WHEN q.request_state='pending' THEN 'expired'
    WHEN q.request_state='approved_for_enrollment' AND p.approval_state='unconsumed'
      THEN CASE WHEN least(q.expires_at,p.expires_at)>statement_timestamp() THEN 'approved' ELSE 'expired' END
    WHEN q.request_state='enrolled_suspended' AND a.account_state='suspended' AND p.approval_state='consumed'
      AND EXISTS (SELECT FROM ldos_app_auth.enrollment_audit_events e WHERE e.request_id=q.request_id
        AND e.subject=q.subject AND e.event_type='enrolled_suspended' AND e.account_revision=a.revision) THEN 'awaiting_activation'
    WHEN q.request_state='activated' AND a.account_state='active' AND p.approval_state='consumed'
      AND EXISTS (SELECT FROM ldos_app_auth.enrollment_audit_events e WHERE e.request_id=q.request_id
        AND e.subject=q.subject AND e.event_type='activated' AND e.account_revision=a.revision) THEN 'active'
    WHEN q.request_state='denied' THEN 'declined'
    WHEN q.request_state='revoked' THEN 'withdrawn'
    ELSE 'unavailable'
  END AS application_status
FROM ldos_app_auth.enrollment_requests q
LEFT JOIN ldos_app_auth.enrollment_approvals p ON p.request_id=q.request_id AND p.subject=q.subject AND p.issuer=q.issuer
  AND p.purpose='enroll_suspended' AND p.decision='approve'
LEFT JOIN ldos_app_auth.accounts a ON a.subject=q.subject;
GRANT SELECT ON ldos_enrollment.inbox_application_status TO ldos_bootstrap_provider_owner;

CREATE FUNCTION ldos_enrollment.list_inbox_invitations(person uuid, project text, before_id uuid)
RETURNS TABLE(id uuid, issued_at timestamptz, expires_at timestamptz, state text, request_id uuid, application_status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE boundary timestamptz;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  IF before_id IS NOT NULL THEN
    SELECT i.created_at INTO boundary FROM ldos_app_auth.enrollment_invitations i
      WHERE i.invite_id=before_id AND i.subject=person AND i.issuer=project;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  RETURN QUERY SELECT v.invite_id,v.created_at,v.expires_at,v.state,s.request_id,s.application_status
    FROM ldos_enrollment.recipient_invitations v
    LEFT JOIN ldos_enrollment.inbox_application_status s ON s.invite_id=v.invite_id AND s.subject=v.subject AND s.issuer=v.issuer
    WHERE v.subject=person AND v.issuer=project AND (before_id IS NULL OR (v.created_at,v.invite_id)<(boundary,before_id))
    ORDER BY v.created_at DESC,v.invite_id DESC LIMIT 21;
END $$;

CREATE FUNCTION ldos_enrollment.inbox_submission_binding(id uuid, person uuid, project text)
RETURNS TABLE(key_version text, state text)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  RETURN QUERY SELECT v.key_version,v.state FROM ldos_enrollment.recipient_invitations v
    WHERE v.invite_id=id AND v.subject=person AND v.issuer=project;
END $$;

CREATE FUNCTION ldos_enrollment.accept_inbox_invitation(id uuid, person uuid, project text, digest text) RETURNS uuid
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE invitation_state text; existing uuid;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  SELECT i.invitation_state INTO invitation_state FROM ldos_app_auth.enrollment_invitations i
    JOIN ldos_enrollment.inbox_deliveries d USING(invite_id)
    WHERE i.invite_id=id AND i.subject=person AND i.issuer=project AND i.nonce_digest=digest FOR UPDATE OF i;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE = '42501'; END IF;
  IF invitation_state='redeemed' THEN
    SELECT q.request_id INTO STRICT existing FROM ldos_app_auth.enrollment_requests q
      WHERE q.invite_id=id AND q.subject=person AND q.issuer=project;
    RETURN existing;
  END IF;
  RETURN ldos_enrollment.redeem_invitation(id,person,project,digest);
END $$;

-- A leased row remains in PostgreSQL across worker restarts. An invitation ID
-- is also the email relay's idempotency key throughout the invitation lifetime.
CREATE FUNCTION ldos_enrollment.claim_invitation_notice()
RETURNS TABLE(invite_id uuid, subject uuid, issuer text, lease uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_invitation_mail_login');
  RETURN QUERY WITH candidate AS (
    SELECT n.invite_id,v.subject,v.issuer FROM ldos_enrollment.invitation_notices n
    JOIN ldos_enrollment.recipient_invitations v ON v.invite_id=n.invite_id AND v.state='pending'
    WHERE n.accepted_at IS NULL AND n.next_attempt<=clock_timestamp()
      AND (n.lease IS NULL OR n.lease_until<=clock_timestamp())
    ORDER BY n.next_attempt,n.invite_id LIMIT 1 FOR UPDATE OF n SKIP LOCKED
  )
  UPDATE ldos_enrollment.invitation_notices n SET attempts=n.attempts+1,lease=gen_random_uuid(),
    lease_until=clock_timestamp()+interval '30 seconds' FROM candidate c WHERE c.invite_id=n.invite_id
    RETURNING n.invite_id,c.subject,c.issuer,n.lease;
END $$;

CREATE FUNCTION ldos_enrollment.notice_is_current(id uuid, claim uuid) RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_invitation_mail_login');
  RETURN EXISTS (SELECT FROM ldos_enrollment.invitation_notices n JOIN ldos_enrollment.recipient_invitations v USING(invite_id)
    WHERE n.invite_id=id AND n.lease=claim AND n.lease_until>clock_timestamp() AND n.accepted_at IS NULL AND v.state='pending');
END $$;

CREATE FUNCTION ldos_enrollment.finish_invitation_notice(id uuid, claim uuid, accepted boolean) RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_invitation_mail_login');
  UPDATE ldos_enrollment.invitation_notices n SET lease=NULL, lease_until=NULL,
    accepted_at=CASE WHEN accepted THEN clock_timestamp() END,
    next_attempt=clock_timestamp() + make_interval(secs => least(n.attempts,12)*5)
    WHERE n.invite_id=id AND n.lease=claim AND n.accepted_at IS NULL;
  RETURN FOUND;
END $$;

ALTER FUNCTION ldos_enrollment.inbox_issuance_version(uuid,uuid,text,text[],text[]) OWNER TO ldos_sponsor_writer;
ALTER FUNCTION ldos_enrollment.issue_inbox_invitation(uuid,uuid,text,text) OWNER TO ldos_sponsor_writer;
ALTER FUNCTION ldos_enrollment.list_inbox_invitations(uuid,text,uuid) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.inbox_submission_binding(uuid,uuid,text) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.accept_inbox_invitation(uuid,uuid,text,text) OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.claim_invitation_notice() OWNER TO ldos_invitation_mail_worker;
ALTER FUNCTION ldos_enrollment.notice_is_current(uuid,uuid) OWNER TO ldos_invitation_mail_worker;
ALTER FUNCTION ldos_enrollment.finish_invitation_notice(uuid,uuid,boolean) OWNER TO ldos_invitation_mail_worker;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_enrollment FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ldos_enrollment.apply_sponsor_action(uuid,text,uuid,text) FROM ldos_invitation_issuer_login;
GRANT SELECT, INSERT ON ldos_enrollment.inbox_deliveries TO ldos_sponsor_writer;
GRANT SELECT ON ldos_enrollment.inbox_deliveries,ldos_enrollment.recipient_invitations TO ldos_bootstrap_provider_owner;
GRANT SELECT (request_id,invite_id,subject,issuer) ON ldos_app_auth.enrollment_requests TO ldos_bootstrap_provider_owner;
GRANT EXECUTE ON FUNCTION ldos_enrollment.inbox_issuance_version(uuid,uuid,text,text[],text[]),
  ldos_enrollment.issue_inbox_invitation(uuid,uuid,text,text) TO ldos_invitation_issuer_login;
GRANT EXECUTE ON FUNCTION ldos_enrollment.list_inbox_invitations(uuid,text,uuid),ldos_enrollment.inbox_submission_binding(uuid,uuid,text),
  ldos_enrollment.accept_inbox_invitation(uuid,uuid,text,text) TO ldos_bootstrap_provider_login;
GRANT INSERT (invite_id) ON ldos_enrollment.invitation_notices TO ldos_sponsor_writer;
GRANT USAGE ON SCHEMA ldos_enrollment TO ldos_invitation_mail_login,ldos_invitation_mail_worker;
GRANT SELECT ON ldos_enrollment.recipient_invitations,ldos_enrollment.invitation_notices TO ldos_invitation_mail_worker;
GRANT UPDATE (lease,lease_until,attempts,next_attempt,accepted_at) ON ldos_enrollment.invitation_notices TO ldos_invitation_mail_worker;
GRANT EXECUTE ON FUNCTION ldos_enrollment.require_login(name) TO ldos_invitation_mail_worker;
GRANT EXECUTE ON FUNCTION ldos_enrollment.claim_invitation_notice(),ldos_enrollment.notice_is_current(uuid,uuid),
  ldos_enrollment.finish_invitation_notice(uuid,uuid,boolean) TO ldos_invitation_mail_login;
COMMIT;
