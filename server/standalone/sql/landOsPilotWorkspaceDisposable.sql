-- Private pilot workspace sign-in. Install only on the empty activation fixture.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR session_user <> 'postgres' OR current_user <> session_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regclass('ldos_enrollment.completed_activations') IS NULL
     OR to_regrole('ldos_auth_gateway_login') IS NOT NULL OR EXISTS (SELECT FROM ldos_app_auth.accounts)
     OR EXISTS (SELECT FROM ldos_app_auth.sessions) THEN RAISE EXCEPTION 'Empty disposable pilot activation fixture required';
  END IF;
END $$;
CREATE SCHEMA ldos_workspace;
REVOKE ALL ON SCHEMA ldos_workspace FROM PUBLIC;
CREATE ROLE ldos_workspace_owner NOLOGIN NOINHERIT;
CREATE ROLE ldos_workspace_login LOGIN NOINHERIT;

CREATE TABLE ldos_workspace.pilot_counties (
  fips text PRIMARY KEY CHECK (fips ~ '^48[0-9]{3}$'),
  name text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 80)
);

ALTER TABLE ldos_app_auth.sessions
  ADD COLUMN pilot_issuer text,
  ADD COLUMN pilot_account_revision bigint CHECK (pilot_account_revision > 0),
  ADD COLUMN pilot_provider_session text UNIQUE CHECK (pilot_provider_session ~ '^[0-9a-f]{64}$'),
  ADD CHECK (num_nonnulls(pilot_issuer,pilot_account_revision,pilot_provider_session) IN (0,3));

CREATE TABLE ldos_workspace.session_events (
  session_digest text NOT NULL REFERENCES ldos_app_auth.sessions,
  event text NOT NULL CHECK (event IN ('signed_in','signed_out')),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (session_digest,event)
);
CREATE TRIGGER retain_session_events BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_workspace.session_events
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();

-- Lock the account against suspension while issuing or inspecting a session.
-- This predefined reader uses the activation owner's existing account lock privilege.
CREATE FUNCTION ldos_workspace.active_revision(person uuid, project text) RETURNS bigint
LANGUAGE sql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.revision FROM ldos_app_auth.accounts a WHERE a.subject=person AND a.account_state='active'
    AND EXISTS (SELECT FROM ldos_enrollment.completed_activations c
      WHERE c.subject=a.subject AND c.issuer=project AND c.account_revision=a.revision)
  FOR SHARE OF a
$$;
CREATE FUNCTION ldos_workspace.can_sign_in(person uuid, project text) RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_workspace_login');
  RETURN ldos_workspace.active_revision(person,project) IS NOT NULL;
END $$;

CREATE FUNCTION ldos_workspace.sign_out(handle text) RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_workspace_login');
  UPDATE ldos_app_auth.sessions SET session_state='revoked',mfa_state='unverified'
    WHERE session_digest=handle AND pilot_provider_session IS NOT NULL AND session_state='active';
  IF FOUND THEN
    INSERT INTO ldos_workspace.session_events VALUES (handle,'signed_out',clock_timestamp());
    IF NOT FOUND THEN RAISE EXCEPTION 'Sign-out audit required'; END IF;
  END IF;
  RETURN true;
END $$;

CREATE FUNCTION ldos_workspace.sign_in(person uuid,project text,provider_binding text,factor_at timestamptz,
  deadline timestamptz,handle text,previous_handle text) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE current_revision bigint; expiry timestamptz; issued timestamptz := clock_timestamp();
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_workspace_login');
  IF num_nonnulls(person,project,provider_binding,factor_at,deadline,handle) <> 6
     OR provider_binding !~ '^[0-9a-f]{64}$' OR handle !~ '^[0-9a-f]{64}$'
     OR factor_at <> date_trunc('second',factor_at) OR factor_at > issued
     OR deadline <= issued OR deadline > factor_at + interval '15 minutes' THEN RETURN NULL; END IF;
  current_revision := ldos_workspace.active_revision(person,project);
  IF current_revision IS NULL THEN RETURN NULL; END IF;
  INSERT INTO ldos_app_auth.sessions(session_digest,subject,session_state,mfa_state,issued_at,expires_at,
    pilot_issuer,pilot_account_revision,pilot_provider_session)
    VALUES(handle,person,'active','verified',issued,deadline,project,current_revision,provider_binding)
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO ldos_workspace.session_events VALUES (handle,'signed_in',clock_timestamp());
    IF NOT FOUND THEN RAISE EXCEPTION 'Sign-in audit required'; END IF;
  END IF;
  SELECT s.expires_at INTO expiry FROM ldos_app_auth.sessions s
    WHERE s.session_digest=handle AND s.subject=person AND s.pilot_issuer=project AND s.pilot_provider_session=provider_binding
      AND s.pilot_account_revision=current_revision AND s.session_state='active' AND s.mfa_state='verified'
      AND s.issued_at<=clock_timestamp() AND s.expires_at>clock_timestamp() FOR SHARE OF s;
  IF expiry IS NOT NULL AND previous_handle IS NOT NULL AND previous_handle<>handle THEN
    PERFORM ldos_workspace.sign_out(previous_handle);
  END IF;
  IF expiry IS NULL THEN RETURN NULL; END IF;
  RETURN least(expiry,deadline);
END $$;

CREATE FUNCTION ldos_workspace.member_status(handle text,person uuid,project text,provider_binding text)
RETURNS TABLE (application_reference uuid,expires_at timestamptz,counties jsonb)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE current_revision bigint;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_workspace_login');
  current_revision := ldos_workspace.active_revision(person,project);
  IF current_revision IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT c.request_id,s.expires_at,
    coalesce((SELECT jsonb_agg(jsonb_build_object('fips',g.county_fips,'name',p.name) ORDER BY g.county_fips)
      FROM ldos_app_auth.county_grants g LEFT JOIN ldos_workspace.pilot_counties p ON p.fips=g.county_fips
      WHERE g.subject=s.subject AND g.grant_state='allowed'), '[]'::jsonb)
    FROM ldos_app_auth.sessions s JOIN ldos_enrollment.completed_activations c
      ON c.subject=s.subject AND c.issuer=s.pilot_issuer AND c.account_revision=s.pilot_account_revision
    WHERE s.session_digest=handle AND s.subject=person AND s.pilot_issuer=project AND s.pilot_provider_session=provider_binding
      AND s.pilot_account_revision=current_revision AND s.session_state='active' AND s.mfa_state='verified'
      AND s.issued_at<=clock_timestamp() AND s.expires_at>clock_timestamp() FOR SHARE OF s;
END $$;

-- A delayed commit must not issue an already expired sign-in.
CREATE FUNCTION ldos_workspace.check_issue_deadline() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM ldos_app_auth.sessions s WHERE s.session_digest=NEW.session_digest
    AND s.session_state='active' AND s.mfa_state='verified' AND s.expires_at>clock_timestamp()
    AND s.pilot_account_revision=ldos_workspace.active_revision(s.subject,s.pilot_issuer)) THEN
    RAISE EXCEPTION 'Workspace sign-in expired or account changed before commit' USING ERRCODE='42501';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER current_workspace_issue AFTER INSERT ON ldos_workspace.session_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.event='signed_in')
  EXECUTE FUNCTION ldos_workspace.check_issue_deadline();

ALTER FUNCTION ldos_workspace.check_issue_deadline() OWNER TO ldos_workspace_owner;
ALTER FUNCTION ldos_workspace.active_revision(uuid,text) OWNER TO ldos_activation_writer;
ALTER FUNCTION ldos_workspace.can_sign_in(uuid,text) OWNER TO ldos_workspace_owner;
ALTER FUNCTION ldos_workspace.sign_in(uuid,text,text,timestamptz,timestamptz,text,text) OWNER TO ldos_workspace_owner;
ALTER FUNCTION ldos_workspace.sign_out(text) OWNER TO ldos_workspace_owner;
ALTER FUNCTION ldos_workspace.member_status(text,uuid,text,text) OWNER TO ldos_workspace_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_workspace FROM PUBLIC;
GRANT USAGE ON SCHEMA ldos_workspace TO ldos_workspace_login,ldos_workspace_owner,ldos_activation_writer;
GRANT USAGE ON SCHEMA ldos_app_auth,ldos_enrollment TO ldos_workspace_owner;
GRANT SELECT ON ldos_enrollment.completed_activations TO ldos_workspace_owner,ldos_activation_writer;
GRANT EXECUTE ON FUNCTION ldos_workspace.active_revision(uuid,text),ldos_enrollment.require_login(name) TO ldos_workspace_owner;
GRANT SELECT(session_digest,subject,session_state,mfa_state,issued_at,expires_at,pilot_issuer,pilot_account_revision,pilot_provider_session),
  INSERT(session_digest,subject,session_state,mfa_state,issued_at,expires_at,pilot_issuer,pilot_account_revision,pilot_provider_session),
  UPDATE(session_state,mfa_state) ON ldos_app_auth.sessions TO ldos_workspace_owner;
GRANT SELECT(subject,county_fips,grant_state) ON ldos_app_auth.county_grants TO ldos_workspace_owner;
GRANT SELECT ON ldos_workspace.pilot_counties TO ldos_workspace_owner;
GRANT INSERT ON ldos_workspace.session_events TO ldos_workspace_owner;
GRANT EXECUTE ON FUNCTION ldos_workspace.can_sign_in(uuid,text),ldos_workspace.sign_out(text),
  ldos_workspace.sign_in(uuid,text,text,timestamptz,timestamptz,text,text),ldos_workspace.member_status(text,uuid,text,text)
  TO ldos_workspace_login;
COMMIT;
