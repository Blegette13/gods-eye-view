-- Follow-ups on a member's existing Bexar acquisition board.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR to_regprocedure('ldos_lookup.personal_bexar_board(text,uuid,text,text,text,integer,text,uuid)') IS NULL THEN
    RAISE EXCEPTION 'Disposable Bexar acquisition board required';
  END IF;
END $$;

ALTER TABLE ldos_lookup.saved_bexar_parcels
  ADD COLUMN next_action text CHECK (length(next_action) BETWEEN 1 AND 200 AND
    next_action=btrim(next_action) AND next_action !~ '[[:cntrl:]]'),
  ADD COLUMN due_on date CHECK (due_on BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  ADD COLUMN disposition text NOT NULL DEFAULT 'Active' CHECK (disposition IN ('Active','Parked','Passed')),
  ADD COLUMN decision_reason text CHECK (length(decision_reason) BETWEEN 1 AND 200 AND
    decision_reason=btrim(decision_reason) AND decision_reason !~ '[[:cntrl:]]'),
  ADD CHECK ((next_action IS NULL) = (due_on IS NULL)),
  ADD CHECK (disposition='Active' OR decision_reason IS NOT NULL);
CREATE INDEX saved_bexar_parcels_due
  ON ldos_lookup.saved_bexar_parcels(issuer,subject,due_on,property_id)
  WHERE disposition='Active' AND due_on IS NOT NULL;
GRANT UPDATE(next_action,due_on,disposition,decision_reason) ON ldos_lookup.saved_bexar_parcels TO ldos_pilot_lookup_owner;

CREATE FUNCTION ldos_lookup.personal_bexar_followups(handle text,person uuid,project text,binding text,
  command text,property integer,cursor_day date,filter_stage text,
  new_action text DEFAULT NULL,new_due date DEFAULT NULL,new_disposition text DEFAULT NULL,
  new_reason text DEFAULT NULL,expected_version uuid DEFAULT NULL)
RETURNS TABLE(expires_at timestamptz,outcome text,local_day text,parcels jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  revision bigint;
  release uuid;
  today date := (statement_timestamp() AT TIME ZONE 'America/Chicago')::date;
  saved ldos_lookup.saved_bexar_parcels%ROWTYPE;
BEGIN
  SELECT a.expires_at,a.grant_revision,a.release_version INTO expires_at,revision,release
    FROM ldos_lookup.bexar_access(handle,person,project,binding) a;
  IF expires_at IS NULL THEN RETURN; END IF;
  IF revision IS NULL THEN outcome := 'denied'; RETURN NEXT; RETURN; END IF;
  PERFORM FROM ldos_lookup.bexar_publication p
    WHERE p.county_fips='48029' AND p.enabled AND p.version=release FOR SHARE OF p;
  IF NOT FOUND THEN outcome := 'unavailable'; RETURN NEXT; RETURN; END IF;

  IF command IN ('all','attention','parked','passed') AND property>=0 THEN
    local_day := to_char(today,'YYYY-MM-DD');
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'accountId',r.property_id::text,'stage',r.stage,'version',r.stage_version,
      'nextAction',r.next_action,'dueOn',to_char(r.due_on,'YYYY-MM-DD'),
      'disposition',r.disposition,'reason',r.decision_reason
    ) ORDER BY r.sort_day,r.property_id),'[]'::jsonb) INTO parcels
    FROM (
      -- Each view reads in its own index order before building the JSON page.
      (SELECT p.*,p.due_on AS sort_day FROM ldos_lookup.saved_bexar_parcels p
       WHERE command='attention' AND p.issuer=project AND p.subject=person
         AND p.disposition='Active' AND p.due_on<=today AND (filter_stage IS NULL OR p.stage=filter_stage)
         AND (p.due_on,p.property_id)>(coalesce(cursor_day,'-infinity'::date),property)
       ORDER BY p.due_on,p.property_id LIMIT 21)
      UNION ALL
      (SELECT p.*,NULL::date AS sort_day FROM ldos_lookup.saved_bexar_parcels p
       WHERE command<>'attention' AND p.issuer=project AND p.subject=person AND p.property_id>property
         AND (filter_stage IS NULL OR p.stage=filter_stage)
         AND (command='all' OR (command='parked' AND p.disposition='Parked') OR (command='passed' AND p.disposition='Passed'))
       ORDER BY p.property_id LIMIT 21)
    ) r;
  ELSIF command='edit' AND property>0 AND expected_version IS NOT NULL AND new_disposition IS NOT NULL THEN
    SELECT p.* INTO saved FROM ldos_lookup.saved_bexar_parcels p
      WHERE p.issuer=project AND p.subject=person AND p.property_id=property FOR UPDATE;
    IF NOT FOUND THEN outcome := 'missing'; RETURN NEXT; RETURN; END IF;
    IF (saved.next_action,saved.due_on,saved.disposition,saved.decision_reason)
       IS DISTINCT FROM (new_action,new_due,new_disposition,new_reason) THEN
      IF saved.stage_version<>expected_version THEN outcome := 'conflict'; RETURN NEXT; RETURN; END IF;
      UPDATE ldos_lookup.saved_bexar_parcels p SET next_action=new_action,due_on=new_due,
        disposition=new_disposition,decision_reason=new_reason,stage_version=gen_random_uuid()
        WHERE p.issuer=project AND p.subject=person AND p.property_id=property;
    END IF;
  ELSE
    RAISE EXCEPTION 'Invalid follow-up operation' USING ERRCODE='22023';
  END IF;
  outcome := 'ok'; RETURN NEXT;
END $$;
ALTER FUNCTION ldos_lookup.personal_bexar_followups(text,uuid,text,text,text,integer,date,text,text,date,text,text,uuid) OWNER TO ldos_pilot_lookup_owner;
REVOKE ALL ON FUNCTION ldos_lookup.personal_bexar_followups(text,uuid,text,text,text,integer,date,text,text,date,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ldos_lookup.personal_bexar_followups(text,uuid,text,text,text,integer,date,text,text,date,text,text,uuid) TO ldos_workspace_login;
COMMIT;
