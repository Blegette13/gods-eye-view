-- Owner-designated county managers for the isolated pilot.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF current_database() <> 'ldos_c14b_disposable' OR current_user <> 'postgres' OR session_user <> current_user
     OR pg_is_in_recovery() OR current_setting('server_version_num')::int / 10000 <> 17
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR current_setting('listen_addresses') <> '127.0.0.1'
     OR current_setting('unix_socket_directories') <> '' OR to_regrole('ldos_auth_gateway_login') IS NOT NULL
     OR to_regclass('ldos_workspace.pilot_counties') IS NULL OR EXISTS (SELECT FROM ldos_app_auth.accounts)
     OR NOT EXISTS (SELECT FROM ldos_enrollment.sponsors WHERE kind='owner' AND active) THEN
    RAISE EXCEPTION 'Empty loopback pilot workspace required';
  END IF;
END $$;

CREATE SCHEMA ldos_county;
REVOKE ALL ON SCHEMA ldos_county FROM PUBLIC;
CREATE ROLE ldos_county_writer NOLOGIN NOINHERIT;
CREATE ROLE ldos_county_login LOGIN NOINHERIT;
CREATE TABLE ldos_county.managers (
  issuer text NOT NULL REFERENCES ldos_bootstrap.project(issuer),
  subject uuid NOT NULL,
  active boolean NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  PRIMARY KEY (issuer,subject)
);
CREATE TABLE ldos_county.events (
  action_id uuid PRIMARY KEY,
  issuer text NOT NULL REFERENCES ldos_bootstrap.project(issuer),
  actor uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('designate','remove','assign','revoke')),
  target uuid NOT NULL,
  fips text REFERENCES ldos_workspace.pilot_counties(fips),
  prior_revision bigint NOT NULL CHECK (prior_revision >= 0),
  revision bigint NOT NULL CHECK (revision = prior_revision + 1),
  session_digest text NOT NULL CHECK (session_digest ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK ((operation IN ('assign','revoke')) = (fips IS NOT NULL)),
  CHECK (verified_at <= recorded_at AND recorded_at < expires_at AND expires_at <= verified_at + interval '15 minutes')
);
CREATE TRIGGER retain_county_events BEFORE UPDATE OR DELETE OR TRUNCATE ON ldos_county.events
  FOR EACH STATEMENT EXECUTE FUNCTION ldos_app_auth.guard_enrollment_audit();

CREATE FUNCTION ldos_county.actor_role(person uuid, project text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM ldos_enrollment.sponsors s WHERE s.issuer=project AND s.subject=person AND s.kind='owner' AND s.active) THEN
    RETURN 'owner';
  END IF;
  -- Hold the designation until the operation commits. Concurrent removal must
  -- either follow this action or make the transaction retry against the new roster.
  PERFORM FROM ldos_county.managers m WHERE m.issuer=project AND m.subject=person AND m.active FOR SHARE;
  IF FOUND THEN RETURN 'manager'; END IF;
  RAISE EXCEPTION 'County manager required' USING ERRCODE='42501';
END $$;

CREATE FUNCTION ldos_county.member(reference uuid, project text) RETURNS TABLE(person uuid, can_assign boolean)
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT q.subject, EXISTS (SELECT FROM ldos_enrollment.completed_activations c WHERE c.request_id=q.request_id
    AND c.account_revision=ldos_workspace.active_revision(q.subject,project))
  FROM ldos_app_auth.enrollment_requests q
  WHERE q.request_id=reference AND q.issuer=project AND q.request_state IN ('enrolled_suspended','activated')
$$;

CREATE FUNCTION ldos_county.inspect(actor uuid, project text, scope text, target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE duty text; person uuid; available boolean; result jsonb;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_county_login');
  duty := ldos_county.actor_role(actor,project);
  IF scope='role' THEN RETURN jsonb_build_object('role',duty); END IF;
  IF scope='manager' AND duty='owner' THEN
    IF EXISTS (SELECT FROM ldos_enrollment.sponsors s WHERE s.issuer=project AND s.subject=target AND s.kind='owner') THEN
      RAISE EXCEPTION 'The pilot owner already manages counties' USING ERRCODE='LD409';
    END IF;
    SELECT jsonb_build_object('designated',m.active,'revision',m.revision::text) INTO result
      FROM ldos_county.managers m WHERE m.issuer=project AND m.subject=target;
    RETURN coalesce(result,jsonb_build_object('designated',false,'revision','0'));
  END IF;
  IF scope IS DISTINCT FROM 'member' OR target IS NULL THEN RAISE EXCEPTION 'Owner required' USING ERRCODE='42501'; END IF;
  SELECT m.person,m.can_assign INTO person,available FROM ldos_county.member(target,project) m;
  IF NOT FOUND THEN RAISE EXCEPTION 'Application unavailable' USING ERRCODE='LD404'; END IF;
  SELECT jsonb_agg(jsonb_build_object('fips',p.fips,'name',p.name,'assigned',coalesce(g.grant_state='allowed',false),
    'revision',coalesce(g.revision,0)::text) ORDER BY p.fips) INTO result FROM ldos_workspace.pilot_counties p
    LEFT JOIN ldos_app_auth.county_grants g ON g.subject=person AND g.county_fips=p.fips;
  RETURN jsonb_build_object('canAssign',available,'counties',result);
END $$;

CREATE FUNCTION ldos_county.change(actor uuid, project text, id uuid, command text, target uuid, county text,
  expected bigint, binding text, factor_at timestamptz, deadline timestamptz) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE duty text; prior ldos_county.events%ROWTYPE; person uuid; available boolean;
  current_revision bigint; current_state boolean; next_revision bigint; desired boolean;
BEGIN
  PERFORM ldos_enrollment.require_login('ldos_county_login');
  IF num_nonnulls(actor,project,id,command,target,expected,binding,factor_at,deadline)<>9
     OR command NOT IN ('assign','revoke','designate','remove') OR expected < 0
     OR ((command IN ('assign','revoke')) <> (county IS NOT NULL)) OR binding !~ '^[0-9a-f]{64}$'
     OR NOT isfinite(factor_at) OR NOT isfinite(deadline) OR factor_at <> date_trunc('second',factor_at)
     OR factor_at > clock_timestamp() OR deadline <= clock_timestamp() OR deadline > factor_at + interval '15 minutes' THEN
    RAISE EXCEPTION 'Current provider evidence required' USING ERRCODE='42501';
  END IF;
  duty := ldos_county.actor_role(actor,project);
  IF county IS NULL AND (duty <> 'owner' OR target=actor) THEN
    RAISE EXCEPTION 'Only the owner designates other managers' USING ERRCODE='42501';
  END IF;
  SELECT * INTO prior FROM ldos_county.events e WHERE e.action_id=id;
  IF FOUND THEN
    IF (prior.issuer,prior.actor,prior.operation,prior.target,prior.fips,prior.prior_revision)
       IS DISTINCT FROM (project,actor,command,target,county,expected) THEN
      RAISE EXCEPTION 'Different operation' USING ERRCODE='LD409';
    END IF;
    RETURN prior.revision;
  END IF;
  desired := command IN ('assign','designate');
  IF county IS NULL THEN
    SELECT m.active,m.revision INTO current_state,current_revision FROM ldos_county.managers m
      WHERE m.issuer=project AND m.subject=target FOR UPDATE;
  ELSE
    IF NOT EXISTS (SELECT FROM ldos_workspace.pilot_counties p WHERE p.fips=county) THEN
      RAISE EXCEPTION 'Unknown pilot county' USING ERRCODE='LD404';
    END IF;
    SELECT m.person,m.can_assign INTO person,available FROM ldos_county.member(target,project) m;
    IF NOT FOUND THEN RAISE EXCEPTION 'Application unavailable' USING ERRCODE='LD404'; END IF;
    IF desired AND NOT available THEN RAISE EXCEPTION 'Active member required' USING ERRCODE='LD409'; END IF;
    SELECT g.grant_state='allowed',g.revision INTO current_state,current_revision FROM ldos_app_auth.county_grants g
      WHERE g.subject=person AND g.county_fips=county FOR UPDATE;
  END IF;
  IF coalesce(current_revision,0) <> expected OR coalesce(current_state,false)=desired THEN
    RAISE EXCEPTION 'State changed, refresh' USING ERRCODE='LD409';
  END IF;
  IF county IS NULL THEN
    IF current_revision IS NULL THEN
      INSERT INTO ldos_county.managers VALUES(project,target,true,1) RETURNING revision INTO next_revision;
    ELSE
      UPDATE ldos_county.managers m SET active=desired, revision=m.revision+1 WHERE m.issuer=project AND m.subject=target
        RETURNING m.revision INTO next_revision;
    END IF;
  ELSIF current_revision IS NULL THEN
    INSERT INTO ldos_app_auth.county_grants(subject,county_fips,grant_state) VALUES(person,county,'allowed')
      RETURNING revision INTO next_revision;
  ELSE
    UPDATE ldos_app_auth.county_grants g SET grant_state=CASE WHEN desired THEN 'allowed' ELSE 'denied' END
      WHERE g.subject=person AND g.county_fips=county RETURNING g.revision INTO next_revision;
  END IF;
  IF next_revision IS DISTINCT FROM expected+1 THEN RAISE EXCEPTION 'County change incomplete'; END IF;
  INSERT INTO ldos_county.events(action_id,issuer,actor,operation,target,fips,prior_revision,revision,session_digest,verified_at,expires_at)
    VALUES(id,project,actor,command,target,county,expected,next_revision,binding,factor_at,deadline);
  IF NOT FOUND THEN RAISE EXCEPTION 'County change audit required'; END IF;
  RETURN next_revision;
END $$;

CREATE FUNCTION ldos_county.check_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'County change expired' USING ERRCODE='42501'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER current_county_action AFTER INSERT ON ldos_county.events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ldos_county.check_deadline();

ALTER FUNCTION ldos_county.inspect(uuid,text,text,uuid) OWNER TO ldos_county_writer;
ALTER FUNCTION ldos_county.change(uuid,text,uuid,text,uuid,text,bigint,text,timestamptz,timestamptz) OWNER TO ldos_county_writer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ldos_county FROM PUBLIC;
GRANT USAGE ON SCHEMA ldos_county TO ldos_county_login,ldos_county_writer;
GRANT USAGE ON SCHEMA ldos_workspace,ldos_enrollment,ldos_app_auth TO ldos_county_writer;
GRANT EXECUTE ON FUNCTION ldos_county.actor_role(uuid,text),ldos_county.member(uuid,text),
  ldos_enrollment.require_login(name),ldos_workspace.active_revision(uuid,text) TO ldos_county_writer;
GRANT SELECT ON ldos_workspace.pilot_counties,ldos_enrollment.completed_activations TO ldos_county_writer;
GRANT SELECT(subject,issuer,kind,active) ON ldos_enrollment.sponsors TO ldos_county_writer;
GRANT SELECT(subject,issuer,request_id,request_state) ON ldos_app_auth.enrollment_requests TO ldos_county_writer;
GRANT SELECT,INSERT,UPDATE(active,revision) ON ldos_county.managers TO ldos_county_writer;
GRANT SELECT,INSERT ON ldos_county.events TO ldos_county_writer;
GRANT SELECT,INSERT(subject,county_fips,grant_state),UPDATE(grant_state) ON ldos_app_auth.county_grants TO ldos_county_writer;
GRANT EXECUTE ON FUNCTION ldos_county.inspect(uuid,text,text,uuid),
  ldos_county.change(uuid,text,uuid,text,uuid,text,bigint,text,timestamptz,timestamptz) TO ldos_county_login;
COMMIT;
