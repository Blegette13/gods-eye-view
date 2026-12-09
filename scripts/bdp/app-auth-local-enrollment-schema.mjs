import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validC14BSource } from './app-auth-enrollment-schema-disposable-smoke.mjs';
import { extractC11Postflight } from './app-auth-gateway-installed-preflight.mjs';
import { requireFlag } from './app-auth-local-ledger-first-migration.mjs';
import { identifySource, localDocker, readerCheck, verifyReader } from './app-auth-recovery-drill.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

export function enrollmentSchemaSql(
  source = read('../../server/standalone/sql/landOsEnrollmentReviewDisposable.sql'),
) {
  if (!validC14BSource(source)) throw new Error('The reviewed enrollment object definitions changed');
  // Share only the pinned table, trigger and function definitions. Each installation
  // has its own target checks and scope for changes to privileges.
  const first = source.indexOf('CREATE TABLE ldos_app_auth.enrollment_reviewer_authorities');
  const last = source.indexOf('\nREVOKE ALL ON ALL TABLES IN SCHEMA');
  const objects = source.slice(first, last).trimEnd();
  const gateway = extractC11Postflight(read('./app-auth-dev-gateway-provision.ps1')).trimEnd().slice(0, -1);
  return read('./app-auth-local-enrollment-schema.sql')
    .replace('@C12_POSTFLIGHT@', () => gateway)
    .replace('@ENROLLMENT_OBJECT_DEFINITIONS@', () => objects);
}

export function installEnrollmentSchema(docker) {
  const sql = enrollmentSchemaSql();
  const { id } = identifySource(docker);
  function psql(stage, input) {
    return docker(stage, [
      'exec', '-i', id, 'psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1',
      '-h', '/var/run/postgresql', '-p', '5432', '-U', 'postgres', '-d', 'ldos_auth_dev', '-f', '-',
    ], Buffer.from(input)).toString().trim();
  }
  function checkReader() {
    verifyReader(psql('gateway and reader check', 'SET SESSION AUTHORIZATION ldos_auth_gateway_login;\n' + readerCheck));
  }
  checkReader();
  try {
    psql('enrollment schema transaction', sql);
  } catch {
    throw new Error('Schema installation was not confirmed. Inspect the existing enrollment tables before retrying.');
  }
  try {
    checkReader();
  } catch {
    throw new Error('The schema committed. The gateway and reader recheck failed.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const mode = requireFlag(process.argv.slice(2));
    if (mode === '--plan-only') {
      process.stdout.write(enrollmentSchemaSql());
    } else {
      if (process.platform !== 'win32') throw new Error('Use the Windows development PC for local installation');
      installEnrollmentSchema(localDocker());
      console.log('PASS C14-C enrollment schema: five empty tables installed in local auth-dev. Gateway and reader permissions verified.');
    }
  } catch (error) {
    console.error('STOP C14-C enrollment schema: ' + error.message);
    process.exitCode = 1;
  }
}
