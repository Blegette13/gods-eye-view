# Invoked by the Node runner in a new container or with a local PG17 toolchain.
# This program always initializes its own private, loopback-only cluster.
set -euo pipefail
umask 077
sql_dir=$1
[[ $(postgres --version) == *' 17.'* ]] || { echo 'PostgreSQL 17 binaries required' >&2; exit 1; }
unset PGHOST PGHOSTADDR PGPORT PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSFILE PGPASSWORD PGDATABASE PGUSER
work=$(mktemp -d /tmp/ldos-first-reviewer.XXXXXXXX)
cluster="$work/data"
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -s "$cluster/postmaster.pid" ]]; then
    pg_ctl -D "$cluster" -m fast -w stop >/dev/null || exit 1
  fi
  rm -rf -- "$work" || exit 1
  if [[ $status == 0 ]]; then
    echo 'PASS C14B2C3B: two authenticated custodians, one committed reviewer, audit rollback and revocation verified on isolated PostgreSQL 17.'
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

security=ldos_bootstrap_security
operations=ldos_bootstrap_operations
executor=ldos_bootstrap_executor
recovery=ldos_bootstrap_recovery
old_executor=ldos_auth_enrollment_executor_login
old_issuer=ldos_auth_review_issuer_login
declare -A passwords
for role in postgres "$security" "$operations" "$executor" "$recovery" "$old_executor" "$old_issuer"; do
  passwords[$role]=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
done
printf '%s\n' "${passwords[postgres]}" > "$work/initial-password"
initdb -D "$cluster" -U postgres -A scram-sha-256 --pwfile="$work/initial-password" \
  --no-locale --encoding=UTF8 > "$work/init.log"
rm -- "$work/initial-password"
# Only our freshly initialized data directory may start a server. A busy port
# occasions another choice; no test connects unless pg_ctl confirms this start.
for attempt in 1 2 3 4 5; do
  port=$((20000 + $(od -An -N2 -tu2 /dev/urandom) % 35000))
  log="$work/postgres-$attempt.log"
  if pg_ctl -D "$cluster" -l "$log" -w start -o \
    "-c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c port=$port" > /dev/null 2>"$work/start.err"; then
    break
  fi
  if [[ $attempt == 5 ]] || ! grep -q 'Address already in use' "$log"; then
    cat "$work/start.err" "$log" >&2; exit 1
  fi
done

database=postgres
db() {
  local role=$1
  shift
  PGSSLMODE=disable PGGSSENCMODE=disable PGPASSWORD="${passwords[$role]}" PGCONNECT_TIMEOUT=5 \
    psql -X -w -qAt -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
      -h 127.0.0.1 -p "$port" -U "$role" -d "$database" "$@"
}
expect() {
  local expected=$1 actual
  shift
  actual=$("$@")
  if [[ "$actual" != "$expected" ]]; then
    echo "Expected '$expected', observed '$actual' at stage '$stage'" >&2; exit 1
  fi
}
deny() {
  local state=$1
  shift
  if "$@" >"$work/denied.out" 2>"$work/denied.err"; then
    echo "Unexpected success at stage '$stage'" >&2; exit 1
  fi
  if ! grep -Eq "ERROR: +($state):" "$work/denied.err"; then
    echo "Unexpected SQLSTATE at stage '$stage'; expected $state" >&2
    cat "$work/denied.err" >&2; exit 1
  fi
}
stage=installation
db postgres -c 'CREATE DATABASE ldos_c14b_disposable'
database=ldos_c14b_disposable
for source in landOsAccountAuthorityFoundation landOsEnrollmentReviewDisposable \
    landOsEnrollmentAtomicDisposable landOsReviewIssuanceAtomicDisposable; do
  db postgres -f "$sql_dir/$source.sql"
done
role_sql=$(<"$sql_dir/landOsEnrollmentRolesDisposable.sql")
role_sql=${role_sql//__C14B2C1_EXECUTOR_64HEX__/${passwords[$old_executor]}}
role_sql=${role_sql//__C14B2C1_ISSUER_64HEX__/${passwords[$old_issuer]}}
printf '%s\n' "$role_sql" | db postgres
unset role_sql
db postgres -f "$sql_dir/landOsFirstReviewerBootstrapDisposable.sql"
# psql obtains fixture credentials from its own environment via stdin.
SECURITY_PASSWORD="${passwords[$security]}" OPERATIONS_PASSWORD="${passwords[$operations]}" \
EXECUTOR_PASSWORD="${passwords[$executor]}" RECOVERY_PASSWORD="${passwords[$recovery]}" db postgres <<'SQL'
\getenv s SECURITY_PASSWORD
\getenv o OPERATIONS_PASSWORD
\getenv e EXECUTOR_PASSWORD
\getenv r RECOVERY_PASSWORD
ALTER ROLE ldos_bootstrap_security PASSWORD :'s';
ALTER ROLE ldos_bootstrap_operations PASSWORD :'o';
ALTER ROLE ldos_bootstrap_executor PASSWORD :'e';
ALTER ROLE ldos_bootstrap_recovery PASSWORD :'r';
SQL

stage='independent authentication and role privileges'
for role in "$security" "$operations" "$executor" "$recovery" "$old_executor" "$old_issuer"; do
  expect "scram-sha-256:$role|$role" db "$role" -c 'SELECT system_user, session_user'
done
privileges() {
  db postgres <<'SQL'
WITH actors AS (
  SELECT rolname AS actor FROM pg_roles WHERE rolname IN (
    'ldos_bootstrap_security','ldos_bootstrap_operations','ldos_bootstrap_executor',
    'ldos_bootstrap_recovery','ldos_auth_enrollment_executor_login','ldos_auth_review_issuer_login')
), routines AS (
  SELECT oid AS routine, proname FROM pg_proc WHERE pronamespace='ldos_bootstrap'::regnamespace
), protected_tables AS (
  SELECT oid AS relation FROM pg_class WHERE relnamespace IN ('ldos_bootstrap'::regnamespace,'ldos_app_auth'::regnamespace)
    AND relkind IN ('r','v')
)
SELECT NOT EXISTS (SELECT FROM actors, routines WHERE has_function_privilege(actor,routine,'EXECUTE') <>
  ((proname='attest' AND actor IN ('ldos_bootstrap_security','ldos_bootstrap_operations'))
   OR (proname='install_reviewer' AND actor='ldos_bootstrap_executor')
   OR (proname='revoke_reviewer' AND actor='ldos_bootstrap_recovery')))
  AND NOT EXISTS (SELECT FROM actors, protected_tables WHERE
    has_any_column_privilege(actor,relation,'SELECT,INSERT,UPDATE,REFERENCES')
    OR has_table_privilege(actor,relation,'DELETE,TRUNCATE,TRIGGER'))
  AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('ldos_bootstrap_evidence_owner',
    'ldos_bootstrap_authority_owner') AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolbypassrls))
  AND NOT has_any_column_privilege('ldos_bootstrap_evidence_owner',
    'ldos_app_auth.enrollment_reviewer_authorities','INSERT,UPDATE')
  AND NOT has_any_column_privilege('ldos_bootstrap_authority_owner','ldos_bootstrap.attestations','INSERT,UPDATE')
  AND NOT has_column_privilege('ldos_bootstrap_authority_owner','ldos_app_auth.sessions','session_digest','SELECT');
SQL
}
expect t privileges
issuer='https://abcdefghijabcdefghij.supabase.co/auth/v1'
candidate_a=11111111-1111-4111-8111-111111111111
candidate_b=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
custodian_subject=22222222-2222-4222-8222-222222222222

# Inputs below are synthetic constants or PostgreSQL-generated UUIDs.
ceremony() {
  db postgres -c "INSERT INTO ldos_bootstrap.ceremonies(candidate,issuer,expires_at)
    VALUES ('$1','$issuer',statement_timestamp()+ interval '$2') RETURNING challenge"
}
call() {
  local role=$1 routine=$2 challenge=$3 candidate=$4 realm=${5:-$issuer}
  db "$role" -c "BEGIN ISOLATION LEVEL SERIALIZABLE;
    SELECT ldos_bootstrap.$routine('$challenge','$candidate','$realm'); COMMIT;"
}
both_approve() {
  call "$security" attest "$1" "$2" >/dev/null
  call "$operations" attest "$1" "$2" >/dev/null
}

stage='candidate, challenge, issuer and two distinct custodians'
a=$(ceremony "$candidate_a" '10 minutes')
self=$(ceremony "$custodian_subject" '10 minutes')
deny 42501 call "$security" attest "$self" "$custodian_subject"
deny 42501 call "$operations" attest "$a" "$candidate_b"
deny 42501 call "$security" attest "$a" "$candidate_a" 'https://otherproject.supabase.co/auth/v1'
deny 42501 call "$security" attest '00000000-0000-4000-8000-000000000000' "$candidate_a"
deny 42501 call "$executor" install_reviewer "$a" "$candidate_a"
deny 42501 call "$old_executor" attest "$a" "$candidate_a"
deny 42501 call "$old_issuer" install_reviewer "$a" "$candidate_a"
deny 42501 call "$executor" attest "$a" "$candidate_a"
deny 42501 call "$security" install_reviewer "$a" "$candidate_a"
deny 42501 db "$security" -c "SELECT ldos_bootstrap.attest('$a','$candidate_a','$issuer')"
call "$security" attest "$a" "$candidate_a" >/dev/null
deny 23505 call "$security" attest "$a" "$candidate_a"
deny 42501 call "$executor" install_reviewer "$a" "$candidate_a"
alternate=$(ceremony "$candidate_b" '10 minutes')
call "$operations" attest "$alternate" "$candidate_b" >/dev/null
deny 42501 call "$executor" install_reviewer "$a" "$candidate_a"
deny 42501 call "$executor" install_reviewer "$alternate" "$candidate_b"
call "$operations" attest "$a" "$candidate_a" >/dev/null
db postgres -c "ALTER ROLE $operations NOLOGIN"
deny 42501 call "$executor" install_reviewer "$a" "$candidate_a"
db postgres -c "ALTER ROLE $operations LOGIN"
expect 2 db postgres -c "SELECT count(*) FROM ldos_bootstrap.attestations WHERE challenge='$a'"

stage='evidence expiry on the database clock'
short=$(ceremony "$candidate_b" '4 seconds')
both_approve "$short" "$candidate_b"
db postgres -c "SELECT pg_sleep(greatest(0, extract(epoch FROM expires_at-clock_timestamp())))
  FROM ldos_bootstrap.ceremonies WHERE challenge='$short'" >/dev/null
deny 42501 call "$executor" install_reviewer "$short" "$candidate_b"
deny 42501 call "$operations" attest "$short" "$candidate_b"

stage='rollback if the install receipt cannot be recorded'
db postgres -c "ALTER TABLE ldos_bootstrap.decisions ADD CONSTRAINT fixture_require_audit CHECK (event <> 'installed')"
deny 23514 call "$executor" install_reviewer "$a" "$candidate_a"
expect '0|0' db postgres -c 'SELECT (SELECT count(*) FROM ldos_app_auth.enrollment_reviewer_authorities),
  (SELECT count(*) FROM ldos_bootstrap.decisions)'
db postgres -c 'ALTER TABLE ldos_bootstrap.decisions DROP CONSTRAINT fixture_require_audit'

stage='two concurrent attempts for different approved candidates'
b=$alternate
call "$security" attest "$b" "$candidate_b" >/dev/null
race_worker() {
  local lane=$1 challenge=$2 candidate=$3
  # Hold both SERIALIZABLE snapshots open before sending either install.
  {
    printf 'BEGIN ISOLATION LEVEL SERIALIZABLE;\n\\o %s/%s.ready\nSELECT pg_current_snapshot();\n\\o\n' "$work" "$lane"
    for ((i=0; i<200; i++)); do
      [[ -s "$work/a.ready" && -s "$work/b.ready" ]] && break
      sleep 0.05
    done
    [[ -s "$work/a.ready" && -s "$work/b.ready" ]] || { echo 'Race barrier timed out' >&2; return 1; }
    printf "SELECT ldos_bootstrap.install_reviewer('%s','%s','%s');\nCOMMIT;\n" "$challenge" "$candidate" "$issuer"
  } | db "$executor"
}
race_worker a "$a" "$candidate_a" >"$work/a.out" 2>"$work/a.err" & first_pid=$!
race_worker b "$b" "$candidate_b" >"$work/b.out" 2>"$work/b.err" & second_pid=$!
first=0; second=0
wait "$first_pid" || first=$?
wait "$second_pid" || second=$?
if [[ $first == 0 && $second != 0 ]]; then
  winner=$a; subject=$candidate_a; loser=$b; other=$candidate_b; lost=b
elif [[ $second == 0 && $first != 0 ]]; then
  winner=$b; subject=$candidate_b; loser=$a; other=$candidate_a; lost=a
else
  echo "Expected exactly one committed bootstrap (statuses $first, $second)" >&2
  cat "$work/a.err" "$work/b.err" >&2; exit 1
fi
grep -Eq 'ERROR: +(40001|23505|42501):' "$work/$lost.err"
expect '1|active|account_enrollment_review|1' db postgres -c \
  "SELECT count(*) OVER (), authority_state,authority_scope,revision FROM ldos_app_auth.enrollment_reviewer_authorities WHERE reviewer_subject='$subject'"
expect 1 db postgres -c 'SELECT count(*) FROM ldos_app_auth.enrollment_reviewer_authorities'
expect 'security,operations' db postgres -c "SELECT string_agg(a.duty,',' ORDER BY a.duty DESC)
  FROM ldos_bootstrap.attestations a JOIN ldos_bootstrap.operators o ON o.role_oid=a.operator_oid AND o.duty=a.duty
  WHERE a.challenge='$winner' AND a.authenticated_as='scram-sha-256:'||o.login_name::text"
expect "installed|scram-sha-256:$executor|1" db postgres -c \
  "SELECT event,authenticated_as,authority_revision FROM ldos_bootstrap.decisions WHERE challenge='$winner'"
deny 42501 call "$executor" install_reviewer "$winner" "$subject"
deny 42501 call "$executor" install_reviewer "$loser" "$other"

stage='recovery, append-only evidence and permissions after revocation'
deny 42501 call "$executor" revoke_reviewer "$winner" "$subject"
deny 42501 call "$recovery" revoke_reviewer "$loser" "$other"
expect 2 call "$recovery" revoke_reviewer "$winner" "$subject"
expect 'revoked|none|2' db postgres -c \
  "SELECT authority_state,authority_scope,revision FROM ldos_app_auth.enrollment_reviewer_authorities WHERE reviewer_subject='$subject'"
expect "revoked|scram-sha-256:$recovery|2" db postgres -c \
  "SELECT event,authenticated_as,authority_revision FROM ldos_bootstrap.decisions WHERE event='revoked' AND challenge='$winner'"
deny 42501 call "$recovery" revoke_reviewer "$winner" "$subject"
deny 42501 call "$executor" install_reviewer "$loser" "$other"
deny 42501 db postgres -c "UPDATE ldos_bootstrap.ceremonies SET candidate='$other' WHERE challenge='$winner'"
deny 42501 db postgres -c "DELETE FROM ldos_bootstrap.attestations WHERE challenge='$winner'"
deny 42501 db postgres -c 'TRUNCATE ldos_bootstrap.decisions'
expect 2 db postgres -c 'SELECT count(*) FROM ldos_bootstrap.decisions'
expect '0|0|0' db postgres -c 'SELECT (SELECT count(*) FROM ldos_app_auth.accounts),
  (SELECT count(*) FROM ldos_app_auth.sessions), (SELECT count(*) FROM ldos_app_auth.county_grants)'
expect t privileges
