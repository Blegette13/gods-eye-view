-- Organization and project membership are provisioned separately from county grants.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR to_regclass('ldos_lookup.saved_bexar_parcels') IS NULL THEN RAISE EXCEPTION 'Disposable Bexar board required'; END IF;
END $$;
CREATE ROLE ldos_project_owner NOLOGIN NOINHERIT;
CREATE SCHEMA ldos_projects AUTHORIZATION ldos_project_owner;
GRANT USAGE ON SCHEMA ldos_lookup TO ldos_project_owner;
GRANT EXECUTE ON FUNCTION ldos_lookup.bexar_access(text,uuid,text,text) TO ldos_project_owner;
GRANT SELECT,UPDATE(version) ON ldos_lookup.bexar_publication TO ldos_project_owner;
GRANT SELECT(issuer,subject,property_id,stage,stage_version,next_action,due_on,decision_reason),
  UPDATE(stage_version) ON ldos_lookup.saved_bexar_parcels TO ldos_project_owner;
-- UPDATE(stage_version) permits FOR SHARE while copying the explicitly selected fields.
CREATE TABLE ldos_projects.organizations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100)
);
CREATE TABLE ldos_projects.directory (
 org uuid NOT NULL REFERENCES ldos_projects.organizations, id uuid NOT NULL DEFAULT gen_random_uuid(),
 issuer text NOT NULL, subject uuid NOT NULL REFERENCES ldos_app_auth.accounts(subject),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100), supervisor boolean NOT NULL DEFAULT false,
 active boolean NOT NULL DEFAULT true, PRIMARY KEY(org,id), UNIQUE(org,issuer,subject)
);
CREATE INDEX project_directory_identity ON ldos_projects.directory(issuer,subject) WHERE active;
CREATE TABLE ldos_projects.projects (
 org uuid NOT NULL REFERENCES ldos_projects.organizations, id uuid NOT NULL, name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
 archived boolean NOT NULL DEFAULT false, version uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY(org,id)
);
CREATE TABLE ldos_projects.members (
 org uuid NOT NULL, project uuid NOT NULL, member uuid NOT NULL, role text NOT NULL CHECK(role IN ('Lead','Member','Removed')),
 PRIMARY KEY(org,project,member), FOREIGN KEY(org,project) REFERENCES ldos_projects.projects,
 FOREIGN KEY(org,member) REFERENCES ldos_projects.directory
);
CREATE INDEX project_member_work ON ldos_projects.members(org,member,project) WHERE role<>'Removed';
CREATE TABLE ldos_projects.parcels (
 org uuid NOT NULL, project uuid NOT NULL, property integer NOT NULL CHECK(property>0), owner_id uuid NOT NULL,
 stage text NOT NULL CHECK(stage IN ('Identified','Screening','Due Diligence','Negotiation','Under Contract','Acquired')),
 next_action text CHECK(length(next_action) BETWEEN 1 AND 200), due_on date CHECK(due_on BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
 blocker text CHECK(length(blocker) BETWEEN 1 AND 300), disposition text NOT NULL DEFAULT 'Active' CHECK(disposition IN ('Active','Parked','Passed')),
 work jsonb NOT NULL DEFAULT '{}',
 reason text CHECK(length(reason) BETWEEN 1 AND 600), pending jsonb, archived boolean NOT NULL DEFAULT false,
 version uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY(org,project,property),
 FOREIGN KEY(org,project,owner_id) REFERENCES ldos_projects.members, CHECK ((next_action IS NULL)=(due_on IS NULL))
);
CREATE INDEX project_assigned_work ON ldos_projects.parcels(org,owner_id,project,property);
CREATE INDEX project_open_decisions ON ldos_projects.parcels(org,project,property) WHERE pending IS NOT NULL AND NOT archived;
CREATE TABLE ldos_projects.packets (
 org uuid NOT NULL, project uuid NOT NULL, id uuid NOT NULL, name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
 budget numeric CHECK(budget BETWEEN 0 AND 1000000000000), version uuid NOT NULL DEFAULT gen_random_uuid(),
 PRIMARY KEY(org,project,id), FOREIGN KEY(org,project) REFERENCES ldos_projects.projects
);
CREATE TABLE ldos_projects.packet_members (
 org uuid NOT NULL, project uuid NOT NULL, packet uuid NOT NULL, property integer NOT NULL,
 PRIMARY KEY(org,project,packet,property), FOREIGN KEY(org,project,packet) REFERENCES ldos_projects.packets ON DELETE CASCADE,
 FOREIGN KEY(org,project,property) REFERENCES ldos_projects.parcels
);
CREATE TABLE ldos_projects.activity (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, org uuid NOT NULL, project uuid NOT NULL, property integer,
 actor uuid NOT NULL, event text NOT NULL, detail jsonb NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(org,project) REFERENCES ldos_projects.projects, FOREIGN KEY(org,actor) REFERENCES ldos_projects.directory
);
CREATE INDEX project_history ON ldos_projects.activity(org,project,property,id DESC);
-- A retry uses the same command ID and payload. A replay never runs a second mutation.
CREATE TABLE ldos_projects.receipts (
 org uuid NOT NULL, actor uuid NOT NULL, operation_id uuid NOT NULL, command text NOT NULL, payload jsonb NOT NULL,
 PRIMARY KEY(org,actor,operation_id), FOREIGN KEY(org,actor) REFERENCES ldos_projects.directory
);
DO $$ DECLARE t text; BEGIN
 FOR t IN SELECT unnest(ARRAY['organizations','directory','projects','members','parcels','packets','packet_members','activity','receipts']) LOOP
   EXECUTE format('ALTER TABLE ldos_projects.%I OWNER TO ldos_project_owner',t);
   EXECUTE format('ALTER TABLE ldos_projects.%I ENABLE ROW LEVEL SECURITY',t);
 END LOOP;
END $$;
GRANT USAGE ON SCHEMA ldos_projects TO ldos_workspace_login;
SET LOCAL ROLE ldos_project_owner;
ALTER DEFAULT PRIVILEGES IN SCHEMA ldos_projects REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE FUNCTION ldos_projects.cards(company uuid,viewer uuid,params jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 WITH available AS (
  SELECT p.*,j.name AS project_name,j.archived AS project_archived,d.name AS owner_name,m.role,
    CASE params->>'view' WHEN 'decisions' THEN p.pending->>'at'
      WHEN 'overdue' THEN to_char(p.due_on,'YYYY-MM-DD') ELSE '' END
      ||'/'||p.project::text||'/'||lpad(p.property::text,10,'0') AS sort_key
  FROM ldos_projects.parcels p
  JOIN ldos_projects.projects j ON (j.org,j.id)=(p.org,p.project)
  JOIN ldos_projects.members m ON (m.org,m.project,m.member)=(p.org,p.project,viewer) AND m.role<>'Removed'
  JOIN ldos_projects.directory d ON (d.org,d.id)=(p.org,p.owner_id)
  WHERE p.org=company AND (nullif(params->>'owner','') IS NULL OR p.owner_id=nullif(params->>'owner','')::uuid)
    AND CASE params->>'view'
      WHEN 'project' THEN p.project=(params->>'project')::uuid AND NOT p.archived
      WHEN 'archived' THEN p.project=(params->>'project')::uuid AND p.archived
      WHEN 'mine' THEN p.owner_id=viewer AND NOT j.archived AND NOT p.archived
      ELSE m.role='Lead' AND NOT j.archived AND NOT p.archived AND CASE params->>'view'
        WHEN 'decisions' THEN p.pending IS NOT NULL
        WHEN 'blocked' THEN p.blocker IS NOT NULL AND p.disposition='Active'
        WHEN 'overdue' THEN p.due_on < (statement_timestamp() AT TIME ZONE 'America/Chicago')::date AND p.disposition='Active'
        WHEN 'managed' THEN true ELSE false END END
 ), page AS (
  SELECT * FROM available WHERE sort_key COLLATE "C" > (params->>'after') COLLATE "C" ORDER BY sort_key COLLATE "C" LIMIT 21
 ), visible AS (SELECT * FROM page ORDER BY sort_key COLLATE "C" LIMIT 20)
 SELECT jsonb_build_object('cards',coalesce((SELECT jsonb_agg(jsonb_build_object(
  'project',project,'projectName',project_name,'accountId',property::text,'owner',owner_id,'ownerName',owner_name,
  'stage',stage,'nextAction',next_action,'dueOn',to_char(due_on,'YYYY-MM-DD'),'blocker',blocker,
  'disposition',disposition,'reason',reason,'decision',pending,'archived',archived,'projectArchived',project_archived,
  'version',version,'lead',role='Lead') ORDER BY sort_key COLLATE "C") FROM visible),'[]'::jsonb),
  'next',CASE WHEN (SELECT count(*) FROM page)>20 THEN (SELECT max(sort_key COLLATE "C") FROM visible) END)
$$;

CREATE FUNCTION ldos_projects.roster(company uuid,board uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',d.id,'name',d.name,'role',m.role,'active',d.active)
  ORDER BY d.name,d.id),'[]'::jsonb) FROM ldos_projects.members m
  JOIN ldos_projects.directory d ON (d.org,d.id)=(m.org,m.member)
  WHERE m.org=company AND m.project=board AND m.role<>'Removed'
$$;

CREATE FUNCTION ldos_projects.history(company uuid,board uuid,params jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 WITH page AS (
  SELECT a.id,a.at,a.event,a.detail,a.property,d.name FROM ldos_projects.activity a
  JOIN ldos_projects.directory d ON (d.org,d.id)=(a.org,a.actor)
  WHERE a.org=company AND a.project=board AND (NOT (params ? 'notesOnly') OR a.event='comment') AND (params->>'accountId'='' OR a.property=nullif(params->>'accountId','')::int)
   AND (params->>'before'='' OR a.id<nullif(params->>'before','')::bigint) ORDER BY a.id DESC LIMIT 21
 ), visible AS (SELECT * FROM page ORDER BY id DESC LIMIT 20)
 SELECT jsonb_build_object('events',coalesce((SELECT jsonb_agg(jsonb_build_object('id',id::text,'at',at,
  'event',event,'detail',detail,'accountId',property::text,'actor',name) ORDER BY id DESC) FROM visible),'[]'::jsonb),
  'next',CASE WHEN (SELECT count(*) FROM page)>20 THEN (SELECT min(id)::text FROM visible) END)
$$;

CREATE FUNCTION ldos_projects.change_team(company uuid,board uuid,actor uuid,params jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE target uuid := (params->>'member')::uuid; replacement uuid := nullif(params->>'replacement','')::uuid;
 wanted text := params->>'role'; prior text; target_name text; next_name text;
BEGIN
 SELECT name INTO target_name FROM ldos_projects.directory WHERE org=company AND id=target AND (active OR wanted='Removed') FOR SHARE;
 IF NOT FOUND THEN RETURN '{"error":"denied"}'; END IF;
 SELECT role INTO prior FROM ldos_projects.members WHERE org=company AND project=board AND member=target;
 IF wanted=prior THEN RETURN NULL; END IF;
 IF wanted NOT IN ('Lead','Member','Removed') OR (wanted='Removed' AND prior IS NULL) THEN RETURN '{"error":"invalid"}'; END IF;
 IF prior='Lead' AND wanted<>'Lead' AND NOT EXISTS (
  SELECT FROM ldos_projects.members m JOIN ldos_projects.directory d ON (d.org,d.id)=(m.org,m.member)
  WHERE m.org=company AND m.project=board AND m.role='Lead' AND d.active AND m.member<>target
 ) THEN RETURN '{"error":"last_lead"}'; END IF;
 IF wanted='Removed' AND EXISTS(SELECT FROM ldos_projects.parcels WHERE org=company AND project=board AND owner_id=target) THEN
  SELECT d.name INTO next_name FROM ldos_projects.members m JOIN ldos_projects.directory d ON (d.org,d.id)=(m.org,m.member)
   WHERE m.org=company AND m.project=board AND m.member=replacement AND m.member<>target AND m.role<>'Removed' AND d.active FOR SHARE OF d;
  IF NOT FOUND THEN RETURN '{"error":"replacement"}'; END IF;
  WITH moved AS (UPDATE ldos_projects.parcels SET owner_id=replacement,version=gen_random_uuid()
    WHERE org=company AND project=board AND owner_id=target RETURNING property)
   INSERT INTO ldos_projects.activity(org,project,property,actor,event,detail)
    SELECT company,board,property,actor,'Reassigned',jsonb_build_object('from',target_name,'to',next_name) FROM moved;
 END IF;
 INSERT INTO ldos_projects.members VALUES(company,board,target,wanted)
  ON CONFLICT(org,project,member) DO UPDATE SET role=excluded.role;
 UPDATE ldos_projects.projects SET version=gen_random_uuid() WHERE org=company AND id=board;
 RETURN jsonb_build_object('member',target_name,'from',prior,'to',wanted);
END $$;

CREATE FUNCTION ldos_projects.change_card(company uuid,board uuid,actor uuid,person uuid,issuer_value text,
 lead boolean,command text,params jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prop integer := (params->>'accountId')::integer; card ldos_projects.parcels%ROWTYPE; private_row record;
 target uuid; target_name text; current_name text; decided text; detail jsonb;
BEGIN
 IF command='share' THEN
  SELECT p.stage,p.stage_version,
   CASE WHEN params->>'includeAction'='yes' THEN p.next_action END AS action,
   CASE WHEN params->>'includeAction'='yes' THEN p.due_on END AS due,
   CASE WHEN params->>'includeNote'='yes' THEN p.decision_reason END AS note
   INTO private_row FROM ldos_lookup.saved_bexar_parcels p
   WHERE p.issuer=issuer_value AND p.subject=person AND p.property_id=prop FOR SHARE OF p;
  IF NOT FOUND THEN RETURN '{"error":"missing"}'; END IF;
  IF private_row.stage_version IS DISTINCT FROM (params->>'version')::uuid THEN RETURN '{"error":"conflict"}'; END IF;
  INSERT INTO ldos_projects.parcels(org,project,property,owner_id,stage,next_action,due_on,reason)
   VALUES(company,board,prop,actor,private_row.stage,private_row.action,private_row.due,private_row.note)
   ON CONFLICT(org,project,property) DO NOTHING;
  IF NOT FOUND THEN
   IF EXISTS (SELECT FROM ldos_projects.parcels WHERE org=company AND project=board AND property=prop AND archived)
    THEN RETURN '{"error":"archived"}'; END IF;
   RETURN NULL;
  END IF;
  RETURN jsonb_build_object('stage',private_row.stage,'followUpIncluded',private_row.action IS NOT NULL,
   'decisionNoteIncluded',private_row.note IS NOT NULL);
 END IF;
 SELECT * INTO card FROM ldos_projects.parcels WHERE org=company AND project=board AND property=prop FOR UPDATE;
 IF NOT FOUND THEN RETURN '{"error":"missing"}'; END IF;
 IF command IN ('assign','resolve','cardArchive','reopen') AND NOT lead THEN RETURN '{"error":"denied"}'; END IF;
 IF command IN ('plan','work') AND NOT lead AND card.owner_id<>actor THEN RETURN '{"error":"denied"}'; END IF;
 IF card.archived AND command<>'cardArchive' THEN RETURN '{"error":"archived"}'; END IF;
 IF command<>'comment' AND card.version IS DISTINCT FROM (params->>'version')::uuid THEN RETURN '{"error":"conflict"}'; END IF;
 CASE command
 WHEN 'work' THEN
  UPDATE ldos_projects.parcels SET work=jsonb_set(work,ARRAY[params->>'section'],(params->>'value')::jsonb),
   stage=CASE WHEN params->>'section'='terms' THEN coalesce(nullif((params->>'value')::jsonb->>'phase',''),stage) ELSE stage END,
   version=gen_random_uuid() WHERE org=company AND project=board AND property=prop;
  detail:=jsonb_build_object('section',params->>'section');
 WHEN 'plan' THEN
  UPDATE ldos_projects.parcels SET stage=params->>'stage',next_action=nullif(params->>'nextAction',''),
   due_on=nullif(params->>'dueOn','')::date,blocker=nullif(params->>'blocker',''),version=gen_random_uuid()
   WHERE org=company AND project=board AND property=prop;
  detail := jsonb_build_object('stage',params->>'stage','nextAction',nullif(params->>'nextAction',''),
   'dueOn',nullif(params->>'dueOn',''),'blocker',nullif(params->>'blocker',''));
 WHEN 'assign' THEN
  target := (params->>'member')::uuid;
  SELECT d.name INTO target_name FROM ldos_projects.members m JOIN ldos_projects.directory d ON (d.org,d.id)=(m.org,m.member)
   WHERE m.org=company AND m.project=board AND m.member=target AND m.role<>'Removed' AND d.active FOR SHARE OF d;
  IF NOT FOUND THEN RETURN '{"error":"denied"}'; END IF;
  SELECT name INTO current_name FROM ldos_projects.directory WHERE org=company AND id=card.owner_id;
  UPDATE ldos_projects.parcels SET owner_id=target,version=gen_random_uuid() WHERE org=company AND project=board AND property=prop;
  detail := jsonb_build_object('from',current_name,'to',target_name);
 WHEN 'comment' THEN
  detail := jsonb_build_object('note',params->>'note','evidence',nullif(params->>'evidence',''));
 WHEN 'request' THEN
  IF card.pending IS NOT NULL THEN RETURN '{"error":"conflict"}'; END IF;
  SELECT name INTO current_name FROM ldos_projects.directory WHERE org=company AND id=actor;
  detail := jsonb_build_object('question',params->>'question','recommendation',params->>'recommendation',
   'evidence',nullif(params->>'evidence',''),'askedBy',current_name,'at',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
  UPDATE ldos_projects.parcels SET pending=detail,version=gen_random_uuid() WHERE org=company AND project=board AND property=prop;
 WHEN 'resolve' THEN
  IF card.pending IS NULL THEN RETURN '{"error":"conflict"}'; END IF;
  decided := params->>'outcome';
  IF decided NOT IN ('Proceed','Park','Pass','Request follow-up') THEN RETURN '{"error":"invalid"}'; END IF;
  UPDATE ldos_projects.parcels SET pending=NULL,reason=params->>'reason',version=gen_random_uuid(),
   disposition=CASE decided WHEN 'Park' THEN 'Parked' WHEN 'Pass' THEN 'Passed' ELSE 'Active' END
   WHERE org=company AND project=board AND property=prop;
  detail := jsonb_build_object('question',card.pending->>'question','decision',decided,'reason',params->>'reason');
 WHEN 'cardArchive' THEN
  UPDATE ldos_projects.parcels SET archived=(params->>'state'='archived'),version=gen_random_uuid()
   WHERE org=company AND project=board AND property=prop;
  detail := jsonb_build_object('state',params->>'state');
 WHEN 'reopen' THEN
  UPDATE ldos_projects.parcels SET disposition='Active',version=gen_random_uuid() WHERE org=company AND project=board AND property=prop;
  detail := jsonb_build_object('from',card.disposition,'to','Active');
 ELSE RETURN '{"error":"invalid"}';
 END CASE;
 RETURN detail;
END $$;

CREATE FUNCTION ldos_projects.packet_list(company uuid, board uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object(
  'entries',coalesce((SELECT jsonb_agg(jsonb_build_object('key',p.property::text,'archived',p.archived,
   'work',jsonb_strip_nulls(jsonb_build_object('sale',p.work->'sale','costs',p.work->'costs','evidence',jsonb_build_object('reportedAcres',p.work->'evidence'->'reportedAcres'),'terms',p.work->'terms','comps',p.work->'comps')))
   ORDER BY p.property) FROM ldos_projects.parcels p
   WHERE p.org=company AND p.project=board AND (NOT p.archived OR EXISTS (SELECT FROM ldos_projects.packet_members m
    WHERE (m.org,m.project,m.property)=(p.org,p.project,p.property)))),'[]'::jsonb),
  'packets',coalesce((SELECT jsonb_agg(jsonb_build_object('id',b.id,'name',b.name,'version',b.version,
   'budget',coalesce(b.budget::text,''),'members',(SELECT jsonb_agg(m.property::text ORDER BY m.property)
    FROM ldos_projects.packet_members m WHERE (m.org,m.project,m.packet)=(b.org,b.project,b.id))) ORDER BY b.name,b.id)
   FROM ldos_projects.packets b WHERE b.org=company AND b.project=board),'[]'::jsonb))
$$;

CREATE FUNCTION ldos_projects.change_packet(company uuid,board uuid,command text,params jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE packet_key uuid := (params->>'packetId')::uuid; prior ldos_projects.packets%ROWTYPE;
 wanted int[]; matched int; stamp uuid := nullif(params->>'version','')::uuid;
BEGIN
 SELECT * INTO prior FROM ldos_projects.packets WHERE org=company AND project=board AND id=packet_key FOR UPDATE;
 IF prior.version IS DISTINCT FROM stamp THEN RETURN '{"error":"conflict"}'; END IF;
 IF command='dissolve' THEN
  IF prior.id IS NULL THEN RETURN '{"error":"missing"}'; END IF;
  DELETE FROM ldos_projects.packets WHERE org=company AND project=board AND id=packet_key;
  RETURN jsonb_build_object('name',prior.name);
 END IF;
 wanted:=string_to_array(params->>'members',',')::integer[];
 IF cardinality(wanted) NOT BETWEEN 2 AND 20 OR cardinality(wanted)<>(SELECT count(DISTINCT n) FROM unnest(wanted) n)
  THEN RETURN '{"error":"invalid"}'; END IF;
 PERFORM p.property FROM ldos_projects.parcels p WHERE p.org=company AND p.project=board AND p.property=ANY(wanted)
 AND (NOT p.archived OR EXISTS (SELECT FROM ldos_projects.packet_members m
  WHERE (m.org,m.project,m.packet,m.property)=(company,board,packet_key,p.property))) ORDER BY p.property FOR SHARE OF p;
 GET DIAGNOSTICS matched=ROW_COUNT;
 IF matched<>cardinality(wanted) THEN RETURN '{"error":"missing"}'; END IF;
 IF prior.id IS NULL THEN
  INSERT INTO ldos_projects.packets(org,project,id,name,budget) VALUES(company,board,packet_key,params->>'name',nullif(params->>'budget','')::numeric)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN '{"error":"conflict"}'; END IF;
 ELSE
  UPDATE ldos_projects.packets SET name=params->>'name',budget=nullif(params->>'budget','')::numeric,version=gen_random_uuid()
   WHERE org=company AND project=board AND id=packet_key;
  DELETE FROM ldos_projects.packet_members WHERE org=company AND project=board AND packet=packet_key;
 END IF;
 INSERT INTO ldos_projects.packet_members SELECT company,board,packet_key,n FROM unnest(wanted) n;
 RETURN jsonb_build_object('name',params->>'name','parcels',cardinality(wanted));
END $$;

CREATE FUNCTION ldos_projects.workspace(handle text,person uuid,issuer_value text,binding text,command text,params jsonb)
RETURNS TABLE(expires_at timestamptz,outcome text,result jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE grant_revision bigint; released uuid; company uuid := nullif(params->>'org','')::uuid;
 board uuid := nullif(params->>'project','')::uuid; op_key uuid := nullif(params->>'operationId','')::uuid;
 me ldos_projects.directory%ROWTYPE; j ldos_projects.projects%ROWTYPE; my_role text; detail jsonb; replay ldos_projects.receipts%ROWTYPE;
BEGIN
 SELECT a.expires_at,a.grant_revision,a.release_version INTO expires_at,grant_revision,released
  FROM ldos_lookup.bexar_access(handle,person,issuer_value,binding) a;
 IF expires_at IS NULL THEN RETURN; END IF;
 IF grant_revision IS NULL THEN outcome:='denied'; RETURN NEXT; RETURN; END IF;
 PERFORM FROM ldos_lookup.bexar_publication p WHERE p.county_fips='48029' AND p.enabled AND p.version=released FOR SHARE OF p;
 IF NOT FOUND THEN outcome:='unavailable'; RETURN NEXT; RETURN; END IF;
 outcome:='ok'; result:='{}';
 IF command='organizations' THEN
  SELECT jsonb_build_object('organizations',coalesce(jsonb_agg(jsonb_build_object('id',o.id,'name',o.name)
   ORDER BY o.name,o.id),'[]'::jsonb)) INTO result FROM ldos_projects.directory d
   JOIN ldos_projects.organizations o ON o.id=d.org WHERE d.subject=person AND d.issuer=issuer_value AND d.active;
  RETURN NEXT; RETURN;
 END IF;
 SELECT * INTO me FROM ldos_projects.directory d WHERE d.org=company AND d.subject=person AND d.issuer=issuer_value AND d.active FOR SHARE;
 IF NOT FOUND THEN outcome:='denied'; RETURN NEXT; RETURN; END IF;
 IF command='home' THEN
  SELECT jsonb_build_object('me',me.id,'name',me.name,'canCreate',me.supervisor,'projects',coalesce(jsonb_agg(
   jsonb_build_object('id',p.id,'name',p.name,'archived',p.archived,'lead',m.role='Lead','version',p.version)
   ORDER BY p.archived,p.name,p.id),'[]'::jsonb))
   INTO result FROM ldos_projects.members m JOIN ldos_projects.projects p ON (p.org,p.id)=(m.org,m.project)
   WHERE m.org=company AND m.member=me.id AND m.role<>'Removed';
  RETURN NEXT; RETURN;
 END IF;
 IF command='cards' AND params->>'view' NOT IN ('project','archived') THEN
  IF params->>'view'<>'mine' AND NOT EXISTS(SELECT FROM ldos_projects.members m WHERE m.org=company AND m.member=me.id AND m.role='Lead')
   THEN outcome:='denied'; RETURN NEXT; RETURN; END IF;
  result:=ldos_projects.cards(company,me.id,params); RETURN NEXT; RETURN;
 END IF;
 IF command='create' THEN
  IF NOT me.supervisor THEN outcome:='denied'; RETURN NEXT; RETURN; END IF;
 ELSE
  IF command IN ('team','archive') THEN
   SELECT * INTO j FROM ldos_projects.projects WHERE org=company AND id=board FOR UPDATE;
  ELSE
   SELECT * INTO j FROM ldos_projects.projects WHERE org=company AND id=board FOR SHARE;
  END IF;
  SELECT role INTO my_role FROM ldos_projects.members WHERE org=company AND project=board AND member=me.id AND role<>'Removed';
  IF j.id IS NULL OR my_role IS NULL THEN outcome:='denied'; RETURN NEXT; RETURN; END IF;
  IF command='context' THEN
   result:=jsonb_build_object('members',ldos_projects.roster(company,board),'version',j.version,'archived',j.archived,'lead',my_role='Lead');
   IF my_role='Lead' THEN
    result:=result||jsonb_build_object('directory',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',d.id,'name',d.name)
     ORDER BY d.name,d.id),'[]'::jsonb) FROM ldos_projects.directory d WHERE d.org=company AND d.active));
   END IF;
   RETURN NEXT; RETURN;
  ELSIF command='packets' THEN result:=ldos_projects.packet_list(company,board); RETURN NEXT; RETURN;
  ELSIF command='screen' THEN
   SELECT jsonb_build_object('revision',grant_revision::text,'release',released,'projectVersion',j.version,'parcelVersion',p.version)
    INTO result FROM ldos_projects.parcels p WHERE p.org=company AND p.project=board AND p.property=(params->>'accountId')::integer;
   IF NOT FOUND THEN outcome:='missing'; END IF; RETURN NEXT; RETURN;
  ELSIF command='workbook' THEN
   SELECT jsonb_build_object('work',p.work,'version',p.version) INTO result FROM ldos_projects.parcels p
    WHERE p.org=company AND p.project=board AND p.property=(params->>'accountId')::integer;
   IF NOT FOUND THEN outcome:='missing'; END IF; RETURN NEXT; RETURN;
  ELSIF command='notes' THEN result:=ldos_projects.history(company,board,params||'{"notesOnly":true}'::jsonb); RETURN NEXT; RETURN;
  ELSIF command='cards' THEN result:=ldos_projects.cards(company,me.id,params); RETURN NEXT; RETURN;
  ELSIF command='history' THEN result:=ldos_projects.history(company,board,params); RETURN NEXT; RETURN;
  END IF;
  IF command IN ('team','archive','assign','resolve','reopen','cardArchive','packet','dissolve') AND my_role<>'Lead'
   THEN outcome:='denied'; RETURN NEXT; RETURN; END IF;
 END IF;
 IF op_key IS NULL THEN outcome:='invalid'; RETURN NEXT; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(me.id::text||'/'||op_key::text,0));
 SELECT * INTO replay FROM ldos_projects.receipts r WHERE r.org=company AND r.actor=me.id AND r.operation_id=op_key;
 IF FOUND THEN
  IF replay.command<>command OR replay.payload<>params THEN outcome:='conflict'; END IF;
  RETURN NEXT; RETURN;
 END IF;
 IF j.archived AND command<>'archive' THEN outcome:='archived'; RETURN NEXT; RETURN; END IF;
 IF command IN ('archive','team') AND j.version IS DISTINCT FROM (params->>'version')::uuid
  THEN outcome:='conflict'; RETURN NEXT; RETURN; END IF;
 CASE command
 WHEN 'create' THEN
  INSERT INTO ldos_projects.projects(org,id,name) VALUES(company,board,params->>'name') ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN outcome:='conflict'; RETURN NEXT; RETURN; END IF;
  INSERT INTO ldos_projects.members VALUES(company,board,me.id,'Lead');
  detail:=jsonb_build_object('name',params->>'name');
 WHEN 'archive' THEN
  UPDATE ldos_projects.projects SET archived=(params->>'state'='archived'),version=gen_random_uuid() WHERE org=company AND id=board;
  detail:=jsonb_build_object('state',params->>'state');
 WHEN 'packet','dissolve' THEN detail:=ldos_projects.change_packet(company,board,command,params);
 WHEN 'team' THEN detail:=ldos_projects.change_team(company,board,me.id,params);
 ELSE detail:=ldos_projects.change_card(company,board,me.id,person,issuer_value,my_role='Lead',command,params);
 END CASE;
 IF detail ? 'error' THEN outcome:=detail->>'error'; RETURN NEXT; RETURN; END IF;
 IF detail IS NOT NULL THEN
  INSERT INTO ldos_projects.activity(org,project,property,actor,event,detail)
   VALUES(company,board,nullif(params->>'accountId','')::int,me.id,command,detail);
 END IF;
 INSERT INTO ldos_projects.receipts VALUES(company,me.id,op_key,command,params);
 RETURN NEXT;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_projects FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ldos_projects.workspace(text,uuid,text,text,text,jsonb) TO ldos_workspace_login;
COMMIT;
