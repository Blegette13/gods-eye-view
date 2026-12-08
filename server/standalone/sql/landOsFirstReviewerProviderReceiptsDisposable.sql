-- C14B2C3D. Extend only the empty first-reviewer fixture in a fresh PG17 cluster.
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
     OR EXISTS (SELECT FROM ldos_bootstrap.ceremonies)
     OR EXISTS (SELECT FROM ldos_bootstrap.decisions)
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_reviewer_authorities)
     OR EXISTS (SELECT FROM ldos_app_auth.accounts)
     OR EXISTS (SELECT FROM ldos_app_auth.sessions)
     OR EXISTS (SELECT FROM ldos_app_auth.county_grants) THEN
    RAISE EXCEPTION 'Expected an empty loopback-only first-reviewer fixture';
  END IF;
END $$;

CREATE ROLE ldos_bootstrap_provider_login LOGIN NOINHERIT;
CREATE ROLE ldos_bootstrap_provider_owner NOLOGIN NOINHERIT;
ALTER ROLE ldos_bootstrap_provider_login IN DATABASE ldos_c14b_disposable
  SET default_transaction_isolation = 'serializable';

-- The immutable ceremony supplies issuer and candidate. The immutable operator
-- row supplies the provider subject. The session digest includes the issuer.
CREATE TABLE ldos_bootstrap.provider_receipts (
  receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge uuid NOT NULL REFERENCES ldos_bootstrap.ceremonies,
  duty text NOT NULL CHECK (duty IN ('security', 'operations')),
  operator_oid oid NOT NULL,
  session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
  factor_type text NOT NULL CHECK (factor_type IN ('totp', 'phone', 'webauthn')),
  verified_at timestamptz NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (operator_oid, duty) REFERENCES ldos_bootstrap.operators (role_oid, duty),
  UNIQUE (challenge, duty),
  UNIQUE (session_digest, verified_at),
  UNIQUE (receipt_id, challenge, duty, operator_oid),
  CHECK (verified_at <= issued_at AND issued_at < expires_at AND expires_at <= verified_at + interval '15 minutes')
);
CREATE TRIGGER immutable_provider_receipt BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_bootstrap.provider_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();
ALTER TABLE ldos_bootstrap.ceremonies ADD CHECK (candidate <> '00000000-0000-0000-0000-000000000000'::uuid);
ALTER TABLE ldos_bootstrap.attestations ADD COLUMN receipt_id uuid NOT NULL UNIQUE,
  ADD FOREIGN KEY (receipt_id, challenge, duty, operator_oid)
    REFERENCES ldos_bootstrap.provider_receipts (receipt_id, challenge, duty, operator_oid);
DROP FUNCTION ldos_bootstrap.attest(uuid, uuid, text);

CREATE FUNCTION ldos_bootstrap.issue_provider_receipt(
  request_id uuid, candidate_id uuid, expected_issuer text, provider_subject uuid, requested_duty text,
  session_hash text, factor text, factor_at timestamptz, valid_until timestamptz
) RETURNS uuid LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ceremony ldos_bootstrap.ceremonies;
  actor ldos_bootstrap.operators;
  receipt ldos_bootstrap.provider_receipts;
BEGIN
  IF session_user <> 'ldos_bootstrap_provider_login'
     OR system_user IS DISTINCT FROM 'scram-sha-256:ldos_bootstrap_provider_login'
     OR NOT EXISTS (SELECT FROM pg_roles AS r WHERE r.rolname = session_user AND r.rolcanlogin
       AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
       AND (r.rolvaliduntil IS NULL OR r.rolvaliduntil > clock_timestamp())
       AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)) THEN
    RAISE EXCEPTION 'Authenticated provider verifier required' USING ERRCODE = '42501';
  END IF;
  ceremony := ldos_bootstrap.bound_ceremony(request_id, candidate_id, expected_issuer, true);
  SELECT * INTO actor FROM ldos_bootstrap.eligible_operators AS o
    WHERE o.subject = provider_subject AND o.duty = requested_duty AND o.duty IN ('security','operations');
  IF NOT FOUND OR EXISTS (SELECT FROM ldos_bootstrap.decisions)
     OR factor NOT IN ('totp','phone','webauthn') OR session_hash !~ '^[0-9a-f]{64}$'
     OR factor_at <> date_trunc('second', factor_at) OR factor_at < ceremony.opened_at
     OR factor_at > clock_timestamp() OR valid_until <= clock_timestamp()
     OR valid_until > factor_at + interval '15 minutes' THEN
    RAISE EXCEPTION 'Provider evidence does not match this request' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ldos_bootstrap.provider_receipts (challenge, duty, operator_oid, session_digest, factor_type, verified_at, expires_at)
    VALUES (request_id, actor.duty, actor.role_oid, session_hash, factor, factor_at, least(valid_until, ceremony.expires_at))
    ON CONFLICT DO NOTHING RETURNING * INTO receipt;
  IF NOT FOUND THEN
    -- A retried delivery of the same proof returns the original handle and deadline.
    SELECT * INTO receipt FROM ldos_bootstrap.provider_receipts AS r
      WHERE r.challenge = request_id AND r.duty = actor.duty AND r.operator_oid = actor.role_oid
        AND r.session_digest = session_hash AND r.factor_type = factor AND r.verified_at = factor_at;
  END IF;
  IF receipt.receipt_id IS NULL OR receipt.expires_at <= clock_timestamp() OR receipt.expires_at > valid_until THEN
    RAISE EXCEPTION 'Provider receipt unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN receipt.receipt_id;
END $$;

CREATE FUNCTION ldos_bootstrap.attest_with_receipt(request_id uuid, candidate_id uuid, expected_issuer text, evidence_id uuid)
RETURNS uuid LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor ldos_bootstrap.operators;
BEGIN
  SELECT * INTO actor FROM ldos_bootstrap.authenticated_operator WHERE duty IN ('security','operations');
  IF NOT FOUND THEN RAISE EXCEPTION 'Custodian required' USING ERRCODE = '42501'; END IF;
  PERFORM ldos_bootstrap.bound_ceremony(request_id, candidate_id, expected_issuer, true);
  IF EXISTS (SELECT FROM ldos_bootstrap.decisions) OR NOT EXISTS (
    SELECT FROM ldos_bootstrap.provider_receipts AS r WHERE r.receipt_id = evidence_id AND r.challenge = request_id
      AND r.duty = actor.duty AND r.operator_oid = actor.role_oid AND r.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'Matching current provider receipt required' USING ERRCODE = '42501';
  END IF;
  -- The append-only attestation is also the unique consumption record.
  INSERT INTO ldos_bootstrap.attestations (receipt_id, challenge, duty, operator_oid, authenticated_as)
    VALUES (evidence_id, request_id, actor.duty, actor.role_oid, system_user);
  RETURN evidence_id;
END $$;

CREATE FUNCTION ldos_bootstrap.check_provider_deadline()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'attestations' THEN
    IF EXISTS (SELECT FROM ldos_bootstrap.provider_receipts AS r
        WHERE r.receipt_id = NEW.receipt_id AND r.expires_at > clock_timestamp()) THEN RETURN NULL; END IF;
  ELSIF (SELECT count(*) FROM ldos_bootstrap.attestations AS a
      JOIN ldos_bootstrap.provider_receipts AS r USING (receipt_id)
      WHERE a.challenge = NEW.challenge AND r.expires_at > clock_timestamp()) = 2 THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'Custodian evidence expired' USING ERRCODE = '42501';
END $$;
CREATE CONSTRAINT TRIGGER check_attestation_deadline AFTER INSERT ON ldos_bootstrap.attestations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ldos_bootstrap.check_provider_deadline();
CREATE CONSTRAINT TRIGGER check_install_deadline AFTER INSERT ON ldos_bootstrap.decisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.event = 'installed')
  EXECUTE FUNCTION ldos_bootstrap.check_provider_deadline();

ALTER FUNCTION ldos_bootstrap.issue_provider_receipt(uuid,uuid,text,uuid,text,text,text,timestamptz,timestamptz)
  OWNER TO ldos_bootstrap_provider_owner;
ALTER FUNCTION ldos_bootstrap.attest_with_receipt(uuid,uuid,text,uuid) OWNER TO ldos_bootstrap_evidence_owner;
ALTER FUNCTION ldos_bootstrap.check_provider_deadline() OWNER TO ldos_bootstrap_authority_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_bootstrap FROM PUBLIC;
REVOKE ALL ON ldos_bootstrap.provider_receipts FROM PUBLIC;
GRANT USAGE ON SCHEMA ldos_bootstrap TO ldos_bootstrap_provider_owner, ldos_bootstrap_provider_login;
GRANT EXECUTE ON FUNCTION ldos_bootstrap.bound_ceremony(uuid,uuid,text,boolean) TO ldos_bootstrap_provider_owner;
GRANT SELECT ON ldos_bootstrap.ceremonies, ldos_bootstrap.operators, ldos_bootstrap.eligible_operators,
  ldos_bootstrap.decisions, ldos_bootstrap.provider_receipts TO ldos_bootstrap_provider_owner;
GRANT INSERT (challenge, duty, operator_oid, session_digest, factor_type, verified_at, expires_at)
  ON ldos_bootstrap.provider_receipts TO ldos_bootstrap_provider_owner;
GRANT SELECT ON ldos_bootstrap.provider_receipts TO ldos_bootstrap_evidence_owner, ldos_bootstrap_authority_owner;
GRANT INSERT (receipt_id) ON ldos_bootstrap.attestations TO ldos_bootstrap_evidence_owner;
GRANT EXECUTE ON FUNCTION ldos_bootstrap.issue_provider_receipt(uuid,uuid,text,uuid,text,text,text,timestamptz,timestamptz)
  TO ldos_bootstrap_provider_login;
GRANT EXECUTE ON FUNCTION ldos_bootstrap.attest_with_receipt(uuid,uuid,text,uuid)
  TO ldos_bootstrap_security, ldos_bootstrap_operations;
COMMIT;
