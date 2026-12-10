-- Extend personal Bexar references already saved in the local pilot.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR to_regclass('ldos_lookup.saved_bexar_parcels') IS NULL THEN
    RAISE EXCEPTION 'Disposable Bexar shortlist required';
  END IF;
END $$;

ALTER TABLE ldos_lookup.saved_bexar_parcels
  ADD COLUMN stage text NOT NULL DEFAULT 'Identified'
    CHECK (stage IN ('Identified','Screening','Due Diligence','Negotiation','Under Contract','Acquired')),
  ADD COLUMN stage_version uuid NOT NULL DEFAULT gen_random_uuid();
CREATE INDEX saved_bexar_parcels_by_stage
  ON ldos_lookup.saved_bexar_parcels(issuer,subject,stage,property_id);
GRANT UPDATE(stage,stage_version) ON ldos_lookup.saved_bexar_parcels TO ldos_pilot_lookup_owner;

CREATE FUNCTION ldos_lookup.personal_bexar_board(handle text,person uuid,project text,binding text,
  command text,property integer,requested_stage text,expected_version uuid)
RETURNS TABLE(expires_at timestamptz,outcome text,parcels jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE grant_version bigint; source_version uuid; current_stage text; current_version uuid;
BEGIN
  SELECT a.expires_at,a.grant_revision,a.release_version INTO expires_at,grant_version,source_version
    FROM ldos_lookup.bexar_access(handle,person,project,binding) a;
  IF expires_at IS NULL THEN RETURN; END IF;
  IF grant_version IS NULL THEN outcome := 'denied'; RETURN NEXT; RETURN; END IF;
  PERFORM FROM ldos_lookup.bexar_publication p
    WHERE p.county_fips='48029' AND p.enabled AND p.version=source_version FOR SHARE OF p;
  IF NOT FOUND THEN outcome := 'unavailable'; RETURN NEXT; RETURN; END IF;

  IF command='list' AND property IS NOT NULL AND property>=0 AND expected_version IS NULL THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('accountId',b.property_id::text,'stage',b.stage,'version',b.stage_version)
      ORDER BY b.property_id), '[]'::jsonb) INTO parcels FROM (
      SELECT p.property_id,p.stage,p.stage_version FROM ldos_lookup.saved_bexar_parcels p
      WHERE p.issuer=project AND p.subject=person AND p.property_id>property
        AND (requested_stage IS NULL OR p.stage=requested_stage)
      ORDER BY p.property_id LIMIT 21
    ) b;
  ELSIF command='move' AND property>0 AND expected_version IS NOT NULL AND requested_stage IS NOT NULL THEN
    SELECT p.stage,p.stage_version INTO current_stage,current_version FROM ldos_lookup.saved_bexar_parcels p
      WHERE p.issuer=project AND p.subject=person AND p.property_id=property FOR UPDATE;
    IF NOT FOUND THEN outcome := 'missing'; RETURN NEXT; RETURN; END IF;
    -- Retrying an already applied move is harmless. A stale tab cannot overwrite a different stage.
    IF requested_stage <> current_stage THEN
      IF current_version <> expected_version THEN outcome := 'conflict'; RETURN NEXT; RETURN; END IF;
      UPDATE ldos_lookup.saved_bexar_parcels p SET stage=requested_stage,stage_version=gen_random_uuid()
        WHERE p.issuer=project AND p.subject=person AND p.property_id=property;
    END IF;
  ELSE
    RAISE EXCEPTION 'Invalid acquisition board operation' USING ERRCODE='22023';
  END IF;
  outcome := 'ok'; RETURN NEXT;
END $$;
ALTER FUNCTION ldos_lookup.personal_bexar_board(text,uuid,text,text,text,integer,text,uuid) OWNER TO ldos_pilot_lookup_owner;
REVOKE ALL ON FUNCTION ldos_lookup.personal_bexar_board(text,uuid,text,text,text,integer,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ldos_lookup.personal_bexar_board(text,uuid,text,text,text,integer,text,uuid) TO ldos_workspace_login;
COMMIT;
