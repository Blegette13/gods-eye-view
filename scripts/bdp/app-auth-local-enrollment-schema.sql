-- Render with app-auth-local-enrollment-schema.mjs --plan-only to see the full transaction.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Keep the empty-ledger check valid through commit while allowing reads.
LOCK TABLE ldos_app_auth.accounts, ldos_app_auth.sessions, ldos_app_auth.county_grants IN SHARE MODE;
DO $baseline$
BEGIN
  IF session_user <> 'postgres' OR current_user <> session_user
     OR current_setting('server_version_num')::int / 10000 <> 17
     OR (SELECT nspowner FROM pg_namespace WHERE nspname = 'ldos_app_auth')
        IS DISTINCT FROM 'postgres'::regrole::oid
     OR NOT (SELECT db = 'ldos_auth_dev' AND NOT recovering AND gateway_ok AND membership_ok
                AND one_membership AND no_usage AND no_accounts AND no_sessions AND no_counties AND ledger_empty
             FROM (
@C12_POSTFLIGHT@
             ) AS installed(db, recovering, gateway_ok, membership_ok, one_membership,
                            no_usage, no_accounts, no_sessions, no_counties, ledger_empty)) THEN
    RAISE EXCEPTION 'Expected the empty C12 local auth primary and installed gateway';
  END IF;
END
$baseline$;

@ENROLLMENT_OBJECT_DEFINITIONS@

-- Limit changes to privileges on the objects just created.
REVOKE ALL ON TABLE
  ldos_app_auth.enrollment_reviewer_authorities, ldos_app_auth.enrollment_invitations,
  ldos_app_auth.enrollment_requests, ldos_app_auth.enrollment_approvals,
  ldos_app_auth.enrollment_audit_events FROM PUBLIC;
REVOKE ALL ON FUNCTION ldos_app_auth.guard_enrollment_revision(),
  ldos_app_auth.guard_enrollment_audit() FROM PUBLIC;

DO $private_objects$
BEGIN
  IF EXISTS (SELECT FROM ldos_app_auth.enrollment_reviewer_authorities)
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_invitations)
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_requests)
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_approvals)
     OR EXISTS (SELECT FROM ldos_app_auth.enrollment_audit_events) THEN
    RAISE EXCEPTION 'Expected five empty enrollment tables';
  END IF;
  IF EXISTS (
    SELECT FROM pg_class c,
      LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
    WHERE c.relnamespace = 'ldos_app_auth'::regnamespace AND c.relname IN (
      'enrollment_reviewer_authorities', 'enrollment_invitations', 'enrollment_requests',
      'enrollment_approvals', 'enrollment_audit_events') AND acl.grantee <> c.relowner
  ) OR EXISTS (
    SELECT FROM pg_proc p,
      LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid IN ('ldos_app_auth.guard_enrollment_revision()'::regprocedure,
                    'ldos_app_auth.guard_enrollment_audit()'::regprocedure)
      AND acl.grantee <> p.proowner
  ) THEN
    RAISE EXCEPTION 'Unexpected enrollment object privileges';
  END IF;
END
$private_objects$;
COMMIT;
