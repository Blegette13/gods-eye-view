# Runs inside a fresh, network-disabled PostgreSQL container. The archive arrives on stdin.
set -euo pipefail
umask 077
work=$(mktemp -d)
export PGHOST=127.0.0.1 PGPORT=5432 PGPASSFILE="$work/pgpass"
od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$work/initial-password"
test "$(wc -c < "$work/initial-password")" -eq 64
initdb -D "$work/db" -U postgres --no-locale --encoding=UTF8 \
  --auth=scram-sha-256 --pwfile="$work/initial-password" >/dev/null
{ printf '127.0.0.1:5432:*:postgres:'; cat "$work/initial-password"; printf '\n'; } > "$PGPASSFILE"
rm "$work/initial-password"
pg_ctl -D "$work/db" -w -l "$work/postgres.log" -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories=''" start >/dev/null
trap 'pg_ctl -D "$work/db" -w -m fast stop >/dev/null' EXIT
# initdb supplied the original bootstrap principal. Suppress only its duplicate
# CREATE in the replay, preserving its ALTER and every GRANTED BY statement.
sed '0,/^CREATE ROLE postgres;$/ { /^CREATE ROLE postgres;$/d; }' |
  psql -Xqw -v ON_ERROR_STOP=1 -U postgres -d postgres -f - >/dev/null
# Check the restored privileges under the original roles. Their passwords are outside this archive.
psql -XqAtw -v ON_ERROR_STOP=1 -U postgres -d ldos_auth_dev -c "$1"
psql -XqAtw -v ON_ERROR_STOP=1 -U postgres -d ldos_auth_dev -c 'SET SESSION AUTHORIZATION ldos_auth_gateway_login' -c "$2"
shift 2
if (( $# )); then
  printf 'LDOS_SCHEMA_DUMP\n'
  pg_dump -w -U postgres -d ldos_auth_dev "$@"
fi
