-- Searchable sample records for the private loopback pilot.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR to_regclass('ldos_county.events') IS NULL OR EXISTS (SELECT FROM ldos_app_auth.accounts) THEN
    RAISE EXCEPTION 'Empty disposable county-access fixture required';
  END IF;
END $$;

CREATE ROLE ldos_pilot_lookup_owner NOLOGIN NOINHERIT;
CREATE SCHEMA ldos_lookup;
REVOKE ALL ON SCHEMA ldos_lookup FROM PUBLIC;
CREATE TABLE ldos_lookup.sample_catalogs (
  county_fips text PRIMARY KEY REFERENCES ldos_workspace.pilot_counties(fips),
  available boolean NOT NULL DEFAULT false
);
CREATE FUNCTION ldos_lookup.address_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT lower(normalize(btrim(regexp_replace(value,'[[:space:]]+',' ','g'))) COLLATE pg_catalog."unicode")
$$;
CREATE TABLE ldos_lookup.sample_parcels (
  county_fips text NOT NULL REFERENCES ldos_lookup.sample_catalogs(county_fips),
  account_id text COLLATE "C" NOT NULL CHECK (account_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$'),
  site_address text CHECK (length(site_address) BETWEEN 1 AND 120 AND btrim(site_address) <> '' AND site_address !~ '[[:cntrl:]]'),
  address_key text COLLATE "C" GENERATED ALWAYS AS (ldos_lookup.address_key(site_address)) STORED,
  PRIMARY KEY (county_fips,account_id)
);
CREATE INDEX sample_parcels_by_address ON ldos_lookup.sample_parcels(county_fips,address_key,account_id);

-- The existing county writer owns this fixed row-locking reader. The workspace
-- login never receives direct grant-table privileges.
CREATE FUNCTION ldos_lookup.allowed_county(person uuid, county text) RETURNS boolean
LANGUAGE sql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM ldos_app_auth.county_grants g
    JOIN ldos_workspace.pilot_counties c ON c.fips=g.county_fips
    WHERE g.subject=person AND g.county_fips=county AND g.grant_state='allowed' FOR SHARE OF g)
$$;
CREATE FUNCTION ldos_lookup.find_parcels(handle text,person uuid,project text,binding text,county text,kind text,term text)
RETURNS TABLE (expires_at timestamptz,outcome text,records jsonb)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE items jsonb;
BEGIN
  SELECT m.expires_at INTO expires_at FROM ldos_workspace.member_status(handle,person,project,binding) m;
  IF expires_at IS NULL THEN RETURN; END IF;
  IF NOT ldos_lookup.allowed_county(person,county) THEN outcome := 'denied'; RETURN NEXT; RETURN; END IF;
  IF county !~ '^48[0-9]{3}$' OR kind NOT IN ('id','address') OR term ~ '[[:cntrl:]]'
     OR (kind='id' AND term !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$')
     OR (kind='address' AND length(btrim(term)) NOT BETWEEN 2 AND 120) THEN
    RAISE EXCEPTION 'Invalid parcel search' USING ERRCODE='22023';
  END IF;
  PERFORM FROM ldos_lookup.sample_catalogs c WHERE c.county_fips=county AND c.available FOR SHARE;
  IF NOT FOUND THEN outcome := 'unavailable'; RETURN NEXT; RETURN; END IF;

  SELECT jsonb_agg(jsonb_build_object('accountId',p.account_id,'siteAddress',p.site_address) ORDER BY p.account_id)
    INTO items FROM (
      SELECT r.account_id,r.site_address FROM ldos_lookup.sample_parcels r WHERE r.county_fips=county
        AND ((kind='id' AND r.account_id=term) OR (kind='address' AND r.address_key=ldos_lookup.address_key(term)))
        ORDER BY r.account_id LIMIT 11
    ) p;
  IF items IS NULL THEN outcome := 'no_match';
  ELSIF jsonb_array_length(items)>10 THEN outcome := 'refine';
  ELSE outcome := 'matches'; records := items;
  END IF;
  RETURN NEXT;
END $$;

ALTER FUNCTION ldos_lookup.allowed_county(uuid,text) OWNER TO ldos_county_writer;
ALTER FUNCTION ldos_lookup.find_parcels(text,uuid,text,text,text,text,text) OWNER TO ldos_pilot_lookup_owner;
ALTER TABLE ldos_lookup.sample_catalogs OWNER TO ldos_pilot_lookup_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_lookup FROM PUBLIC;
GRANT USAGE ON SCHEMA ldos_lookup TO ldos_pilot_lookup_owner,ldos_county_writer,ldos_workspace_login;
GRANT USAGE ON SCHEMA ldos_workspace TO ldos_pilot_lookup_owner;
GRANT SELECT ON ldos_lookup.sample_parcels TO ldos_pilot_lookup_owner;
GRANT EXECUTE ON FUNCTION ldos_workspace.member_status(text,uuid,text,text),ldos_lookup.address_key(text),
  ldos_lookup.allowed_county(uuid,text) TO ldos_pilot_lookup_owner;
GRANT EXECUTE ON FUNCTION ldos_lookup.find_parcels(text,uuid,text,text,text,text,text) TO ldos_workspace_login;
COMMIT;
