-- C14B2C3F. One pilot team in the empty, isolated Auth/PG17 exercise.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR current_setting('password_encryption') <> 'scram-sha-256'
     OR to_regnamespace('ldos_enrollment') IS NULL OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR nullif(current_setting('ldos_fixture.pilot_owner',true),'')::uuid IS NULL
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_invitations) OR EXISTS (SELECT FROM ldos_app_auth.enrollment_audit_events)
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_reviewer_authorities) OR EXISTS (SELECT FROM ldos_app_auth.accounts) THEN
    RAISE EXCEPTION 'Empty loopback enrollment fixture and a fixed pilot owner required';
  END IF;
END $$;

CREATE ROLE ldos_sponsor_writer NOLOGIN NOINHERIT;
CREATE ROLE ldos_sponsor_manager_login LOGIN NOINHERIT;
CREATE ROLE ldos_invitation_issuer_login LOGIN NOINHERIT;

CREATE TABLE ldos_enrollment.sponsors (
  subject uuid PRIMARY KEY CHECK (subject <> '00000000-0000-0000-0000-000000000000'::uuid),
  issuer text NOT NULL REFERENCES ldos_bootstrap.project(issuer),
  kind text NOT NULL CHECK (kind IN ('owner','team')),
  active boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  CHECK (kind <> 'owner' OR (active AND revision = 1)),
  UNIQUE (subject, issuer)
);
CREATE UNIQUE INDEX one_pilot_owner ON ldos_enrollment.sponsors(issuer) WHERE kind = 'owner';
INSERT INTO ldos_enrollment.sponsors(subject, issuer, kind)
  SELECT current_setting('ldos_fixture.pilot_owner')::uuid, issuer, 'owner' FROM ldos_bootstrap.project;

CREATE TABLE ldos_enrollment.sponsor_actions (
  id uuid PRIMARY KEY,
  operation text NOT NULL CHECK (operation IN ('designate','remove','invite')),
  actor uuid NOT NULL,
  target uuid NOT NULL CHECK (target <> '00000000-0000-0000-0000-000000000000'::uuid AND target <> actor),
  issuer text NOT NULL,
  actor_revision bigint NOT NULL CHECK (actor_revision > 0),
  target_revision bigint CHECK (target_revision >= 0),
  nonce_digest text CHECK (nonce_digest ~ '^[0-9a-f]{64}$'),
  session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
  factor_type text NOT NULL CHECK (factor_type IN ('totp','phone','webauthn')),
  verified_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (actor,issuer) REFERENCES ldos_enrollment.sponsors(subject,issuer),
  CHECK ((operation = 'invite') = (nonce_digest IS NOT NULL)),
  CHECK ((operation = 'invite') = (target_revision IS NULL)),
  CHECK (verified_at <= recorded_at AND recorded_at < expires_at AND expires_at <= verified_at + interval '15 minutes')
);
CREATE TABLE ldos_enrollment.sponsor_events (
  action_id uuid PRIMARY KEY REFERENCES ldos_enrollment.sponsor_actions(id),
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  applied_by name NOT NULL DEFAULT session_user
);
CREATE TRIGGER immutable_sponsor_action BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_enrollment.sponsor_actions
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
CREATE TRIGGER immutable_sponsor_event BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_enrollment.sponsor_events
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();

-- An invitation can come from a sponsor who has never held reviewer authority.
ALTER TABLE ldos_app_auth.enrollment_invitations
  DROP CONSTRAINT enrollment_invitations_issued_by_fkey,
  ADD COLUMN sponsor_revision bigint NOT NULL CHECK (sponsor_revision > 0),
  ADD FOREIGN KEY (issued_by,issuer) REFERENCES ldos_enrollment.sponsors(subject,issuer);
ALTER TABLE ldos_app_auth.enrollment_audit_events
  ALTER COLUMN reviewer_subject DROP NOT NULL,
  ADD COLUMN invitation_sponsor uuid REFERENCES ldos_enrollment.sponsors(subject),
  ADD CHECK (CASE WHEN event_type='requested' THEN reviewer_subject IS NULL AND invitation_sponsor IS NOT NULL
                  ELSE reviewer_subject IS NOT NULL AND invitation_sponsor IS NULL END);

CREATE OR REPLACE FUNCTION ldos_enrollment.audit_redemption(id uuid, invitation ldos_app_auth.enrollment_invitations)
RETURNS void LANGUAGE plpgsql STRICT SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO ldos_app_auth.enrollment_audit_events (event_id, request_id, subject, invitation_sponsor, event_type)
    VALUES (gen_random_uuid(), id, invitation.subject, invitation.issued_by, 'requested');
  IF NOT FOUND THEN RAISE EXCEPTION 'Request audit required'; END IF;
END $$;

CREATE FUNCTION ldos_enrollment.current_sponsor(person uuid, project text) RETURNS ldos_enrollment.sponsors
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE sponsor ldos_enrollment.sponsors;
BEGIN
  SELECT * INTO sponsor FROM ldos_enrollment.sponsors s
    WHERE s.subject = person AND s.issuer = project AND s.active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active invitation sponsor required' USING ERRCODE = '42501'; END IF;
  RETURN sponsor;
END $$;

CREATE FUNCTION ldos_enrollment.check_invitation_sponsor() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.sponsor_revision IS DISTINCT FROM OLD.sponsor_revision THEN
    RAISE EXCEPTION 'Invitation sponsor revision is immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.invitation_state = 'redeemed' THEN
    IF (ldos_enrollment.current_sponsor(OLD.issued_by, OLD.issuer)).revision <> OLD.sponsor_revision THEN
      RAISE EXCEPTION 'Invitation sponsor designation changed' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_invitation_sponsor BEFORE UPDATE ON ldos_app_auth.enrollment_invitations
  FOR EACH ROW EXECUTE FUNCTION ldos_enrollment.check_invitation_sponsor();

CREATE FUNCTION ldos_enrollment.record_sponsor_action(
  action_id uuid, command text, person uuid, recipient uuid, project text, invite_digest text,
  session_hash text, factor text, factor_at timestamptz, valid_until timestamptz
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sponsor ldos_enrollment.sponsors;
  target_row ldos_enrollment.sponsors;
  observed bigint;
  proof ldos_enrollment.sponsor_actions;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_bootstrap_provider_login');
  IF action_id IS NULL OR command IS NULL OR command NOT IN ('designate','remove','invite')
     OR person IS NULL OR project IS NULL OR recipient IS NULL OR person = recipient
     OR session_hash IS NULL OR session_hash !~ '^[0-9a-f]{64}$' OR factor IS NULL OR factor NOT IN ('totp','phone','webauthn')
     OR factor_at IS NULL OR valid_until IS NULL OR factor_at <> date_trunc('second',factor_at)
     OR factor_at > clock_timestamp() OR valid_until <= clock_timestamp() OR valid_until > factor_at + interval '15 minutes'
     OR (command = 'invite') IS DISTINCT FROM (invite_digest IS NOT NULL) THEN
    RAISE EXCEPTION 'Current sponsor identity and MFA required' USING ERRCODE = '42501';
  END IF;
  sponsor := ldos_enrollment.current_sponsor(person, project);
  IF command IN ('designate','remove') AND sponsor.kind <> 'owner' THEN
    RAISE EXCEPTION 'Pilot owner required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO proof FROM ldos_enrollment.sponsor_actions a WHERE a.id = action_id;
  IF NOT FOUND THEN
    IF command IN ('designate','remove') THEN
      SELECT * INTO target_row FROM ldos_enrollment.sponsors s WHERE s.subject = recipient AND s.issuer = project;
      IF target_row.kind = 'owner' OR coalesce(target_row.active,false) IS DISTINCT FROM (command = 'remove') THEN
        RAISE EXCEPTION 'Sponsor designation is unavailable' USING ERRCODE = '42501';
      END IF;
      observed := coalesce(target_row.revision,0);
    END IF;
    INSERT INTO ldos_enrollment.sponsor_actions
      (id,operation,actor,target,issuer,actor_revision,target_revision,nonce_digest,session_digest,factor_type,verified_at,expires_at)
      VALUES (action_id,command,person,recipient,project,sponsor.revision,observed,invite_digest,session_hash,factor,factor_at,valid_until)
      ON CONFLICT (id) DO NOTHING;
    SELECT * INTO STRICT proof FROM ldos_enrollment.sponsor_actions a WHERE a.id = action_id;
  END IF;
  IF proof.operation IS DISTINCT FROM command OR proof.actor IS DISTINCT FROM person OR proof.target IS DISTINCT FROM recipient
     OR proof.issuer IS DISTINCT FROM project OR proof.actor_revision <> sponsor.revision
     OR proof.nonce_digest IS DISTINCT FROM invite_digest OR least(valid_until,proof.expires_at) <= clock_timestamp() THEN
    RAISE EXCEPTION 'Sponsor action binding changed' USING ERRCODE = '42501';
  END IF;
  RETURN action_id;
END $$;

CREATE FUNCTION ldos_enrollment.apply_sponsor_action(action_id uuid, command text, recipient uuid, invite_digest text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  proof ldos_enrollment.sponsor_actions;
  sponsor ldos_enrollment.sponsors;
BEGIN
  PERFORM ldos_enrollment.require_login(CASE WHEN command='invite' THEN 'ldos_invitation_issuer_login'::name
    ELSE 'ldos_sponsor_manager_login'::name END);
  SELECT * INTO proof FROM ldos_enrollment.sponsor_actions a WHERE a.id = action_id AND a.operation = command
    AND a.target = recipient AND a.nonce_digest IS NOT DISTINCT FROM invite_digest AND a.expires_at > clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Matching current sponsor action required' USING ERRCODE = '42501'; END IF;
  sponsor := ldos_enrollment.current_sponsor(proof.actor, proof.issuer);
  IF sponsor.revision <> proof.actor_revision OR (command <> 'invite' AND sponsor.kind <> 'owner') THEN
    RAISE EXCEPTION 'Sponsor authority changed' USING ERRCODE = '42501';
  END IF;

  -- A unique audit entry and its effect commit together. Retries may recover an applicable result.
  INSERT INTO ldos_enrollment.sponsor_events (action_id) VALUES (proof.id) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    IF command = 'invite' THEN
      IF NOT EXISTS (SELECT FROM ldos_app_auth.enrollment_invitations i WHERE i.invite_id = proof.id
          AND i.invitation_state = 'pending' AND i.expires_at > clock_timestamp()) THEN
        RAISE EXCEPTION 'Invitation is no longer pending' USING ERRCODE = '42501';
      END IF;
    ELSIF NOT EXISTS (SELECT FROM ldos_enrollment.sponsors s WHERE s.subject = recipient AND s.issuer = proof.issuer
        AND s.active = (command = 'designate') AND s.revision = proof.target_revision + 1) THEN
      RAISE EXCEPTION 'Sponsor designation has since changed' USING ERRCODE = '42501';
    END IF;
    IF proof.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'Sponsor action expired' USING ERRCODE = '42501'; END IF;
    RETURN proof.id;
  END IF;
  IF command = 'invite' THEN
    IF EXISTS (SELECT FROM ldos_app_auth.accounts a WHERE a.subject = recipient) THEN
      RAISE EXCEPTION 'Applicant already enrolled' USING ERRCODE = '42501';
    END IF;
    INSERT INTO ldos_app_auth.enrollment_invitations
      (invite_id,subject,issuer,issued_by,sponsor_revision,nonce_digest,invitation_state,expires_at)
      VALUES (proof.id,recipient,proof.issuer,proof.actor,proof.actor_revision,invite_digest,'pending',clock_timestamp()+interval '20 minutes');
  ELSIF command = 'designate' AND proof.target_revision = 0 THEN
    INSERT INTO ldos_enrollment.sponsors(subject,issuer,kind) VALUES (recipient,proof.issuer,'team');
  ELSE
    UPDATE ldos_enrollment.sponsors s SET active = (command = 'designate'), revision = s.revision + 1
      WHERE s.subject = recipient AND s.issuer = proof.issuer AND s.kind = 'team'
        AND s.revision = proof.target_revision AND s.active = (command = 'remove');
    IF NOT FOUND THEN RAISE EXCEPTION 'Sponsor designation changed' USING ERRCODE = '42501'; END IF;
  END IF;
  RETURN proof.id;
END $$;

CREATE FUNCTION ldos_enrollment.sponsor_action_deadline() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM ldos_enrollment.sponsor_actions a WHERE a.id = NEW.action_id AND a.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'Sponsor action expired' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER sponsor_action_deadline AFTER INSERT ON ldos_enrollment.sponsor_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ldos_enrollment.sponsor_action_deadline();

ALTER FUNCTION ldos_enrollment.current_sponsor(uuid,text) OWNER TO ldos_sponsor_writer;
ALTER FUNCTION ldos_enrollment.record_sponsor_action(uuid,text,uuid,uuid,text,text,text,text,timestamptz,timestamptz)
  OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_enrollment.apply_sponsor_action(uuid,text,uuid,text) OWNER TO ldos_sponsor_writer;
ALTER FUNCTION ldos_enrollment.sponsor_action_deadline() OWNER TO ldos_sponsor_writer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_enrollment FROM PUBLIC;

GRANT USAGE ON SCHEMA ldos_enrollment TO ldos_sponsor_writer,ldos_sponsor_manager_login,ldos_invitation_issuer_login;
GRANT USAGE ON SCHEMA ldos_app_auth TO ldos_sponsor_writer;
GRANT SELECT ON ldos_enrollment.sponsors,ldos_enrollment.sponsor_actions TO ldos_sponsor_writer,ldos_bootstrap_provider_owner;
GRANT INSERT (id,operation,actor,target,issuer,actor_revision,target_revision,nonce_digest,session_digest,factor_type,verified_at,expires_at)
  ON ldos_enrollment.sponsor_actions TO ldos_bootstrap_provider_owner;
GRANT INSERT (invitation_sponsor) ON ldos_app_auth.enrollment_audit_events TO ldos_bootstrap_provider_owner;
GRANT INSERT (subject,issuer,kind), UPDATE (active,revision) ON ldos_enrollment.sponsors TO ldos_sponsor_writer;
GRANT INSERT (action_id) ON ldos_enrollment.sponsor_events TO ldos_sponsor_writer;
GRANT SELECT (invite_id,invitation_state,expires_at), INSERT (invite_id,subject,issuer,issued_by,sponsor_revision,nonce_digest,invitation_state,expires_at)
  ON ldos_app_auth.enrollment_invitations TO ldos_sponsor_writer;
GRANT SELECT (subject) ON ldos_app_auth.accounts TO ldos_sponsor_writer;
GRANT EXECUTE ON FUNCTION ldos_enrollment.current_sponsor(uuid,text) TO ldos_bootstrap_provider_owner;
GRANT EXECUTE ON FUNCTION ldos_enrollment.require_login(name) TO ldos_sponsor_writer;
GRANT EXECUTE ON FUNCTION ldos_enrollment.record_sponsor_action(uuid,text,uuid,uuid,text,text,text,text,timestamptz,timestamptz)
  TO ldos_bootstrap_provider_login;
GRANT EXECUTE ON FUNCTION ldos_enrollment.apply_sponsor_action(uuid,text,uuid,text) TO ldos_sponsor_manager_login,ldos_invitation_issuer_login;
COMMIT;
