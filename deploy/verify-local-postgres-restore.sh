#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo 'Run as root on the ECS' >&2; exit 1; }
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ -x /opt/dongxin/node/bin/node && -f $script_dir/verify-local-postgres.mjs ]] || {
  echo 'Release migration verifier or Node runtime is missing' >&2; exit 1;
}
backup=${1:?Usage: verify-local-postgres-restore.sh /var/backups/dongxin/postgres-*.dump}
[[ $backup == /var/backups/dongxin/postgres-*.dump && -f $backup && ! -L $backup ]] || {
  echo 'Backup must be a regular PostgreSQL dump inside /var/backups/dongxin' >&2; exit 1;
}
test_db="dongxin_restore_$(date +%s)_$$"
created=false
cleanup() {
  if [[ $created == true ]]; then
    runuser -u postgres -- /usr/pgsql-17/bin/dropdb --if-exists "$test_db"
  fi
}
trap cleanup EXIT
runuser -u postgres -- /usr/pgsql-17/bin/createdb "$test_db"
created=true
runuser -u postgres -- /usr/pgsql-17/bin/pg_restore --exit-on-error -d "$test_db" < "$backup"
runuser -u postgres -- /usr/pgsql-17/bin/psql -X -A -t -v ON_ERROR_STOP=1 -d "$test_db" <<'SQL' | /opt/dongxin/node/bin/node "$script_dir/verify-local-postgres.mjs" --verify-migration-catalog
SELECT COALESCE(json_agg(json_build_object('version', version, 'sha256', trim(sha256)) ORDER BY version), '[]'::json)
FROM dongxin.schema_migrations;
SQL
echo 'Isolated restore succeeded: release migration versions and checksums match; temporary database will be removed.'
