-- Field-limited public Bexar lookup in the private pilot. No parcel records are stored here.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR to_regclass('ldos_lookup.sample_catalogs') IS NULL OR EXISTS (SELECT FROM ldos_app_auth.accounts) THEN
    RAISE EXCEPTION 'Empty loopback parcel-search fixture required';
  END IF;
END $$;
CREATE TABLE ldos_lookup.bexar_publication (
  county_fips text PRIMARY KEY CHECK (county_fips='48029') REFERENCES ldos_workspace.pilot_counties(fips),
  enabled boolean NOT NULL, version uuid NOT NULL
);
CREATE FUNCTION ldos_lookup.set_bexar_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN NEW.version := gen_random_uuid(); RETURN NEW; END $$;
CREATE TRIGGER bexar_publication_changed BEFORE INSERT OR UPDATE ON ldos_lookup.bexar_publication
  FOR EACH ROW EXECUTE FUNCTION ldos_lookup.set_bexar_version();
REVOKE ALL ON FUNCTION ldos_lookup.set_bexar_version() FROM PUBLIC;
INSERT INTO ldos_lookup.bexar_publication(county_fips,enabled) VALUES ('48029',true);

CREATE FUNCTION ldos_lookup.bexar_access(handle text,person uuid,project text,binding text)
RETURNS TABLE(expires_at timestamptz,grant_revision bigint,release_version uuid)
LANGUAGE sql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.expires_at,
    (SELECT g.revision FROM ldos_app_auth.county_grants g WHERE g.subject=person AND g.county_fips='48029'
      AND g.grant_state='allowed' FOR SHARE OF g),
    (SELECT p.version FROM ldos_lookup.bexar_publication p WHERE p.county_fips='48029' AND p.enabled)
  FROM ldos_workspace.member_status(handle,person,project,binding) m
$$;
ALTER FUNCTION ldos_lookup.bexar_access(text,uuid,text,text) OWNER TO ldos_county_writer;
REVOKE ALL ON FUNCTION ldos_lookup.bexar_access(text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ldos_workspace.member_status(text,uuid,text,text) TO ldos_county_writer;
GRANT SELECT ON ldos_lookup.bexar_publication TO ldos_county_writer;
GRANT EXECUTE ON FUNCTION ldos_lookup.bexar_access(text,uuid,text,text) TO ldos_workspace_login;
COMMIT;
