import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function loadMigrationManifest(directory = new URL('../apps/api/migrations/', import.meta.url)) {
  const names = readdirSync(directory).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  if (!names.length) throw new Error('Release migration catalog is empty');
  if (new Set(names.map((name) => name.slice(0, 3))).size !== names.length) {
    throw new Error('Duplicate database migration number');
  }
  return names.map((name) => ({
    version: name.slice(0, -4),
    sha256: createHash('sha256').update(readFileSync(new URL(name, directory), 'utf8')).digest('hex'),
  }));
}

export function verifyMigrationCatalog(rows, manifest = loadMigrationManifest()) {
  if (!Array.isArray(rows)) throw new Error('Invalid database migration catalog');
  const expected = new Map(manifest.map((row) => [row.version, row.sha256]));
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row.version !== 'string' || typeof row.sha256 !== 'string') {
      throw new Error('Invalid database migration record');
    }
    if (seen.has(row.version)) throw new Error(`Duplicate migration record: ${row.version}`);
    seen.add(row.version);
    if (!expected.has(row.version)) throw new Error(`Database contains unknown migration ${row.version}`);
    if (expected.get(row.version) !== row.sha256.trim()) {
      throw new Error(`Database migration checksum mismatch: ${row.version}`);
    }
  }
  for (const version of expected.keys()) {
    if (!seen.has(version)) throw new Error(`Database migration is missing: ${version}`);
  }
  return expected.size;
}

function main() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) throw new Error('Run as root on the ECS');
  if (process.argv[2] === '--verify-migration-catalog' && process.argv.length === 3) {
    const count = verifyMigrationCatalog(JSON.parse(readFileSync(0, 'utf8')));
    console.log(`Restored migration catalog verified: ${count} release versions and SHA-256 checksums match.`);
    return;
  }
  if (process.argv.length > 2) throw new Error('Unsupported verification arguments');
  const config = readFileSync('/etc/dongxin/db-app.env', 'utf8');
  const databaseUrl = config.match(/^DATABASE_URL=(.+)$/m)?.[1];
  if (!databaseUrl || !/^DATABASE_TLS_MODE=local$/m.test(config)) {
    throw new Error('Local application database configuration is incomplete');
  }
  const url = new URL(databaseUrl);
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/dongxin' || url.username !== 'dongxin_app') {
    throw new Error('Unexpected application database target');
  }
  const query = `
SELECT json_build_object(
  'migrations', (SELECT COALESCE(json_agg(json_build_object('version', version, 'sha256', trim(sha256)) ORDER BY version), '[]'::json) FROM dongxin.schema_migrations),
  'schemaUsage', has_schema_privilege(current_user, 'dongxin', 'USAGE'),
  'schemaCreate', has_schema_privilege(current_user, 'dongxin', 'CREATE'),
  'tableDml', has_table_privilege(current_user, 'dongxin.devices', 'SELECT,INSERT,UPDATE,DELETE')
);
`;
  const result = spawnSync('/usr/pgsql-17/bin/psql', [
    '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1',
    '-U', url.username, '-d', 'dongxin',
  ], { input: query, encoding: 'utf8', env: {
    ...process.env, PGPASSWORD: decodeURIComponent(url.password),
  } });
  if (result.error || result.status !== 0) {
    throw new Error('Application database connection or permission check failed');
  }
  const values = JSON.parse(result.stdout);
  const count = verifyMigrationCatalog(values.migrations);
  if (values.schemaUsage !== true || values.schemaCreate !== false || values.tableDml !== true) {
    throw new Error('Unexpected database role permissions');
  }
  console.log(`Application role authenticated locally; ${count} migration versions and SHA-256 checksums, schema usage and table DML verified; schema CREATE denied.`);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) main();
