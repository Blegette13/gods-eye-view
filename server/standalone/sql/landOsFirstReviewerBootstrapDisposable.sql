-- C14B2C3B. Install only in the fresh, offline PostgreSQL 17 proof fixture.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR session_user <> 'postgres'
     OR current_user <> session_user OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int / 10000 <> 17
     OR current_setting('listen_addresses') <> '127.0.0.1'
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
     OR current_setting('unix_socket_directories') <> ''
     OR current_setting('password_encryption') <> 'scram-sha-256'
     OR to_regnamespace('ldos_bootstrap') IS NOT NULL
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_reviewer_authorities)
     OR EXISTS (SELECT FROM ldos_app_auth.accounts)
     OR EXISTS (SELECT FROM ldos_app_auth.sessions)
     OR EXISTS (SELECT FROM ldos_app_auth.county_grants) THEN
    RAISE EXCEPTION 'Expected fresh loopback-only PG17 bootstrap fixture';
  END IF;
END $$;

-- All roles are new to this disposable cluster. The harness provisions
-- unrelated random credentials after installation; owners never log in.
CREATE ROLE ldos_bootstrap_evidence_owner NOLOGIN NOINHERIT;
CREATE ROLE ldos_bootstrap_authority_owner NOLOGIN NOINHERIT;
CREATE ROLE ldos_bootstrap_security LOGIN NOINHERIT;
CREATE ROLE ldos_bootstrap_operations LOGIN NOINHERIT;
CREATE ROLE ldos_bootstrap_executor LOGIN NOINHERIT;
CREATE ROLE ldos_bootstrap_recovery LOGIN NOINHERIT;

CREATE SCHEMA ldos_bootstrap;
REVOKE ALL ON SCHEMA ldos_bootstrap FROM PUBLIC;
-- Only the fresh-cluster installer reads these settings. Later connections
-- use the immutable rows, even if they have different session settings.
CREATE TABLE ldos_bootstrap.project (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  issuer text NOT NULL UNIQUE CHECK (issuer ~ '^https://[a-z0-9]{8,40}\.supabase\.co/auth/v1$')
);
INSERT INTO ldos_bootstrap.project (issuer) VALUES (coalesce(
  nullif(current_setting('ldos_fixture.provider_issuer', true), ''), 'https://abcdefghijabcdefghij.supabase.co/auth/v1'));
CREATE TABLE ldos_bootstrap.operators (
  role_oid oid PRIMARY KEY,
  login_name name NOT NULL UNIQUE,
  duty text NOT NULL UNIQUE CHECK (duty IN ('security','operations','executor','recovery')),
  subject uuid NOT NULL UNIQUE,
  UNIQUE (role_oid, duty)
);
INSERT INTO ldos_bootstrap.operators VALUES
  ('ldos_bootstrap_security'::regrole, 'ldos_bootstrap_security', 'security',
    coalesce(nullif(current_setting('ldos_fixture.security_subject', true), '')::uuid, '22222222-2222-4222-8222-222222222222')),
  ('ldos_bootstrap_operations'::regrole, 'ldos_bootstrap_operations', 'operations',
    coalesce(nullif(current_setting('ldos_fixture.operations_subject', true), '')::uuid, '33333333-3333-4333-8333-333333333333')),
  ('ldos_bootstrap_executor'::regrole, 'ldos_bootstrap_executor', 'executor', '44444444-4444-4444-8444-444444444444'),
  ('ldos_bootstrap_recovery'::regrole, 'ldos_bootstrap_recovery', 'recovery', '55555555-5555-4555-8555-555555555555');

-- Only the fixture installer can pre-bind a candidate to the synthetic issuer.
CREATE TABLE ldos_bootstrap.ceremonies (
  challenge uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate uuid NOT NULL,
  issuer text NOT NULL REFERENCES ldos_bootstrap.project (issuer),
  opened_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > opened_at AND expires_at <= opened_at + interval '15 minutes')
);
CREATE TABLE ldos_bootstrap.attestations (
  challenge uuid NOT NULL REFERENCES ldos_bootstrap.ceremonies,
  duty text NOT NULL CHECK (duty IN ('security','operations')),
  operator_oid oid NOT NULL,
  authenticated_as text NOT NULL,
  attested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (challenge, duty),
  FOREIGN KEY (operator_oid, duty) REFERENCES ldos_bootstrap.operators (role_oid, duty)
);
CREATE TABLE ldos_bootstrap.decisions (
  -- Global single-use receipt, including after recovery or a competing ceremony.
  event text PRIMARY KEY CHECK (event IN ('installed','revoked')),
  challenge uuid NOT NULL REFERENCES ldos_bootstrap.ceremonies,
  operator_oid oid NOT NULL,
  duty text NOT NULL,
  authenticated_as text NOT NULL,
  authority_revision bigint NOT NULL CHECK (authority_revision > 0),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((event = 'installed' AND duty = 'executor') OR (event = 'revoked' AND duty = 'recovery')),
  FOREIGN KEY (operator_oid, duty) REFERENCES ldos_bootstrap.operators (role_oid, duty)
);

CREATE TRIGGER immutable_project BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_bootstrap.project
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
CREATE TRIGGER immutable_operator_binding BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_bootstrap.operators
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
CREATE TRIGGER immutable_ceremony BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_bootstrap.ceremonies
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
CREATE TRIGGER immutable_attestation BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_bootstrap.attestations
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
CREATE TRIGGER immutable_decision BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_bootstrap.decisions
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();

CREATE VIEW ldos_bootstrap.eligible_operators AS
SELECT o.* FROM ldos_bootstrap.operators AS o
JOIN pg_catalog.pg_roles AS r ON r.oid = o.role_oid AND r.rolname = o.login_name
WHERE r.rolcanlogin AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole
  OR r.rolreplication OR r.rolbypassrls)
  AND (r.rolvaliduntil IS NULL OR r.rolvaliduntil > clock_timestamp())
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid);

CREATE VIEW ldos_bootstrap.authenticated_operator AS
SELECT o.* FROM ldos_bootstrap.eligible_operators AS o
WHERE o.login_name = session_user AND system_user = 'scram-sha-256:' || o.login_name::text;

-- Shared request binding. The clock, candidate, issuer and role roster are
-- server-owned. Only recovery may use a ceremony after its approval window.
CREATE FUNCTION ldos_bootstrap.bound_ceremony(id uuid, subject_id uuid, expected_issuer text, require_fresh boolean)
RETURNS ldos_bootstrap.ceremonies LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ceremony ldos_bootstrap.ceremonies;
BEGIN
  SELECT * INTO ceremony FROM ldos_bootstrap.ceremonies AS c
    WHERE c.challenge = id AND c.candidate = subject_id AND c.issuer = expected_issuer;
  IF NOT FOUND OR current_database() <> 'ldos_c14b_disposable' OR pg_is_in_recovery()
     OR current_setting('transaction_isolation') <> 'serializable'
     OR current_setting('transaction_read_only') <> 'off'
     OR EXISTS (SELECT FROM ldos_bootstrap.operators WHERE subject = subject_id)
     OR (require_fresh AND (clock_timestamp() < ceremony.opened_at OR clock_timestamp() >= ceremony.expires_at)) THEN
    RAISE EXCEPTION 'Bootstrap ceremony unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN ceremony;
END $$;

CREATE FUNCTION ldos_bootstrap.attest(id uuid, subject_id uuid, expected_issuer text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor ldos_bootstrap.operators;
BEGIN
  SELECT * INTO actor FROM ldos_bootstrap.authenticated_operator WHERE duty IN ('security','operations');
  IF NOT FOUND THEN RAISE EXCEPTION 'Custodian required' USING ERRCODE = '42501'; END IF;
  PERFORM ldos_bootstrap.bound_ceremony(id, subject_id, expected_issuer, true);
  IF EXISTS (SELECT FROM ldos_bootstrap.decisions WHERE event = 'installed') THEN
    RAISE EXCEPTION 'Bootstrap closed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ldos_bootstrap.attestations (challenge, duty, operator_oid, authenticated_as)
    VALUES (id, actor.duty, actor.role_oid, system_user);
END $$;

CREATE FUNCTION ldos_bootstrap.install_reviewer(id uuid, subject_id uuid, expected_issuer text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ceremony ldos_bootstrap.ceremonies;
  actor ldos_bootstrap.operators;
  reviewer_revision bigint;
BEGIN
  SELECT * INTO actor FROM ldos_bootstrap.authenticated_operator WHERE duty = 'executor';
  IF NOT FOUND THEN RAISE EXCEPTION 'Executor required' USING ERRCODE = '42501'; END IF;
  ceremony := ldos_bootstrap.bound_ceremony(id, subject_id, expected_issuer, true);
  IF (SELECT count(*) FROM ldos_bootstrap.attestations AS a
      JOIN ldos_bootstrap.eligible_operators AS o ON o.role_oid = a.operator_oid AND o.duty = a.duty
      WHERE a.challenge = id AND a.authenticated_as = 'scram-sha-256:' || o.login_name::text
        AND a.attested_at >= ceremony.opened_at AND a.attested_at < ceremony.expires_at) <> 2
     OR EXISTS (SELECT FROM ldos_bootstrap.decisions)
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_reviewer_authorities)
     OR EXISTS (SELECT FROM ldos_app_auth.accounts)
     OR EXISTS (SELECT FROM ldos_app_auth.sessions)
     OR EXISTS (SELECT FROM ldos_app_auth.county_grants) THEN
    RAISE EXCEPTION 'First reviewer approval unavailable' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ldos_app_auth.enrollment_reviewer_authorities (reviewer_subject, authority_state, authority_scope)
    VALUES (subject_id, 'active', 'account_enrollment_review') RETURNING revision INTO reviewer_revision;
  INSERT INTO ldos_bootstrap.decisions (event, challenge, operator_oid, duty, authenticated_as, authority_revision)
    VALUES ('installed', id, actor.role_oid, actor.duty, system_user, reviewer_revision);
  -- Recheck time after any lock wait. An exception rolls back both inserts.
  IF clock_timestamp() >= ceremony.expires_at THEN
    RAISE EXCEPTION 'Bootstrap expired' USING ERRCODE = '42501';
  END IF;
  RETURN reviewer_revision;
END $$;

CREATE FUNCTION ldos_bootstrap.revoke_reviewer(id uuid, subject_id uuid, expected_issuer text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor ldos_bootstrap.operators;
  reviewer_revision bigint;
BEGIN
  SELECT * INTO actor FROM ldos_bootstrap.authenticated_operator WHERE duty = 'recovery';
  IF NOT FOUND THEN RAISE EXCEPTION 'Recovery operator required' USING ERRCODE = '42501'; END IF;
  PERFORM ldos_bootstrap.bound_ceremony(id, subject_id, expected_issuer, false);
  UPDATE ldos_app_auth.enrollment_reviewer_authorities AS r SET authority_state = 'revoked', authority_scope = 'none'
    FROM ldos_bootstrap.decisions AS d
    WHERE d.event = 'installed' AND d.challenge = id AND d.authority_revision = r.revision
      AND r.reviewer_subject = subject_id AND r.authority_state = 'active'
    RETURNING r.revision INTO reviewer_revision;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active first reviewer unavailable' USING ERRCODE = '42501'; END IF;
  INSERT INTO ldos_bootstrap.decisions (event, challenge, operator_oid, duty, authenticated_as, authority_revision)
    VALUES ('revoked', id, actor.role_oid, actor.duty, system_user, reviewer_revision);
  RETURN reviewer_revision;
END $$;

ALTER FUNCTION ldos_bootstrap.attest(uuid,uuid,text) OWNER TO ldos_bootstrap_evidence_owner;
ALTER FUNCTION ldos_bootstrap.install_reviewer(uuid,uuid,text) OWNER TO ldos_bootstrap_authority_owner;
ALTER FUNCTION ldos_bootstrap.revoke_reviewer(uuid,uuid,text) OWNER TO ldos_bootstrap_authority_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_bootstrap FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA ldos_bootstrap FROM PUBLIC;
GRANT USAGE ON SCHEMA ldos_bootstrap TO ldos_bootstrap_evidence_owner, ldos_bootstrap_authority_owner,
  ldos_bootstrap_security, ldos_bootstrap_operations, ldos_bootstrap_executor, ldos_bootstrap_recovery;
GRANT SELECT ON ldos_bootstrap.operators, ldos_bootstrap.authenticated_operator,
  ldos_bootstrap.ceremonies, ldos_bootstrap.decisions TO ldos_bootstrap_evidence_owner, ldos_bootstrap_authority_owner;
GRANT EXECUTE ON FUNCTION ldos_bootstrap.bound_ceremony(uuid,uuid,text,boolean)
  TO ldos_bootstrap_evidence_owner, ldos_bootstrap_authority_owner;

GRANT INSERT (challenge, duty, operator_oid, authenticated_as) ON ldos_bootstrap.attestations TO ldos_bootstrap_evidence_owner;
GRANT SELECT ON ldos_bootstrap.eligible_operators, ldos_bootstrap.attestations TO ldos_bootstrap_authority_owner;
GRANT INSERT (event, challenge, operator_oid, duty, authenticated_as, authority_revision)
  ON ldos_bootstrap.decisions TO ldos_bootstrap_authority_owner;
GRANT USAGE ON SCHEMA ldos_app_auth TO ldos_bootstrap_authority_owner;
GRANT SELECT (reviewer_subject, authority_state, authority_scope, revision)
  ON ldos_app_auth.enrollment_reviewer_authorities TO ldos_bootstrap_authority_owner;
-- These three reads establish emptiness without exposing session digests or identities.
GRANT SELECT (revision) ON ldos_app_auth.accounts, ldos_app_auth.sessions, ldos_app_auth.county_grants
  TO ldos_bootstrap_authority_owner;
GRANT INSERT (reviewer_subject, authority_state, authority_scope), UPDATE (authority_state, authority_scope)
  ON ldos_app_auth.enrollment_reviewer_authorities TO ldos_bootstrap_authority_owner;

GRANT EXECUTE ON FUNCTION ldos_bootstrap.attest(uuid,uuid,text) TO ldos_bootstrap_security, ldos_bootstrap_operations;
GRANT EXECUTE ON FUNCTION ldos_bootstrap.install_reviewer(uuid,uuid,text) TO ldos_bootstrap_executor;
GRANT EXECUTE ON FUNCTION ldos_bootstrap.revoke_reviewer(uuid,uuid,text) TO ldos_bootstrap_recovery;
COMMIT;
