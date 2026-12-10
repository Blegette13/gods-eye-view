-- Personal BCAD references in the disposable signed-in pilot.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR to_regclass('ldos_lookup.bexar_publication') IS NULL OR EXISTS (SELECT FROM ldos_app_auth.accounts) THEN
    RAISE EXCEPTION 'Empty disposable Bexar pilot required';
  END IF;
END $$;

CREATE TABLE ldos_lookup.saved_bexar_parcels (
  issuer text NOT NULL,
  subject uuid NOT NULL REFERENCES ldos_app_auth.accounts(subject),
  property_id integer NOT NULL CHECK (property_id > 0),
  PRIMARY KEY (issuer,subject,property_id)
);

CREATE FUNCTION ldos_lookup.personal_bexar_parcels(handle text,person uuid,project text,binding text,
  command text,property integer,expected_grant bigint,expected_release uuid)
RETURNS TABLE(expires_at timestamptz,outcome text,ids integer[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE revision bigint; released uuid;
BEGIN
  SELECT a.expires_at,a.grant_revision,a.release_version INTO expires_at,revision,released
    FROM ldos_lookup.bexar_access(handle,person,project,binding) a;
  IF expires_at IS NULL THEN RETURN; END IF;
  IF revision IS NULL OR (command='save' AND expected_grant IS DISTINCT FROM revision) THEN
    outcome := 'denied'; RETURN NEXT; RETURN;
  END IF;
  -- The grant and session are already locked. Hold the release until this
  -- statement commits too, including when a saved reference is being written.
  PERFORM FROM ldos_lookup.bexar_publication p
    WHERE p.county_fips='48029' AND p.enabled AND p.version=released FOR SHARE OF p;
  IF NOT FOUND OR (command='save' AND expected_release IS DISTINCT FROM released) THEN
    outcome := 'unavailable'; RETURN NEXT; RETURN;
  END IF;
  IF property IS NULL OR property < 0 OR (property=0 AND command<>'list') THEN
    RAISE EXCEPTION 'Invalid BCAD property ID' USING ERRCODE='22023';
  END IF;
  CASE command
  WHEN 'list' THEN
    ids := ARRAY(SELECT p.property_id FROM ldos_lookup.saved_bexar_parcels p
      WHERE p.issuer=project AND p.subject=person AND p.property_id>property ORDER BY p.property_id LIMIT 21);
  WHEN 'save' THEN
    INSERT INTO ldos_lookup.saved_bexar_parcels(issuer,subject,property_id)
      VALUES(project,person,property) ON CONFLICT DO NOTHING;
  WHEN 'remove' THEN
    DELETE FROM ldos_lookup.saved_bexar_parcels p
      WHERE p.issuer=project AND p.subject=person AND p.property_id=property;
  ELSE RAISE EXCEPTION 'Invalid shortlist operation' USING ERRCODE='22023';
  END CASE;
  outcome := 'ok'; RETURN NEXT;
END $$;

ALTER FUNCTION ldos_lookup.personal_bexar_parcels(text,uuid,text,text,text,integer,bigint,uuid) OWNER TO ldos_pilot_lookup_owner;
REVOKE ALL ON FUNCTION ldos_lookup.personal_bexar_parcels(text,uuid,text,text,text,integer,bigint,uuid) FROM PUBLIC;
GRANT SELECT,INSERT,DELETE ON ldos_lookup.saved_bexar_parcels TO ldos_pilot_lookup_owner;
GRANT SELECT,UPDATE(version) ON ldos_lookup.bexar_publication TO ldos_pilot_lookup_owner;
GRANT EXECUTE ON FUNCTION ldos_lookup.bexar_access(text,uuid,text,text) TO ldos_pilot_lookup_owner;
GRANT EXECUTE ON FUNCTION ldos_lookup.personal_bexar_parcels(text,uuid,text,text,text,integer,bigint,uuid) TO ldos_workspace_login;
COMMIT;
