import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AUTH_DEV_ROLE_SWITCH_ATTEST_SQL } from '../../server/providers/bdp-auth-dev-role-switch-pg.js';
import { CONTAINER, verifyTarget } from './app-auth-local-ledger-first-migration.mjs';
import { extractC11Postflight, verifyC12Postflight } from './app-auth-gateway-installed-preflight.mjs';

const database = 'ldos_auth_dev';
const primary =
  "SELECT current_setting('server_version_num')::int / 10000 = 17 AND current_user = 'postgres';";
const installed = extractC11Postflight(
  readFileSync(new URL('./app-auth-dev-gateway-provision.ps1', import.meta.url), 'utf8'),
);
const ownerCheck = primary + '\n' + installed;
export const readerCheck =
  'BEGIN READ ONLY; SET LOCAL ROLE ldos_auth_account_reader;\n' +
  AUTH_DEV_ROLE_SWITCH_ATTEST_SQL +
  ';\nROLLBACK;';
const sourceConnection = ['-h', '/var/run/postgresql', '-p', '5432', '-w', '-U', 'postgres'];
const schemaDumpArgs = ['--schema-only', '--schema=ldos_app_auth', '--encoding=UTF8'];

function command(stage, program, args, input, env = process.env) {
  // Keep archive bytes off the console and out of command-line arguments.
  const result = spawnSync(program, args, {
    input,
    env,
    windowsHide: true,
    timeout: 270_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error(stage + ' failed');
  return result.stdout;
}

export function localDocker() {
  let host = process.env.DOCKER_HOST;
  if (!host || process.env.DOCKER_CONTEXT) {
    const name = command('Docker context lookup', 'docker', ['context', 'show']).toString().trim();
    host = command('Docker endpoint lookup', 'docker', [
      'context',
      'inspect',
      name,
      '--format',
      '{{(index .Endpoints "docker").Host}}',
    ])
      .toString()
      .trim();
  }
  if (!/^npipe:\/{4}\.\/pipe\/[a-z0-9_.-]+$/i.test(host))
    throw new Error('select your local Docker Desktop Linux engine');
  const env = { ...process.env };
  delete env.DOCKER_HOST;
  delete env.DOCKER_CONTEXT;
  return (stage, args, input) => command(stage, 'docker', ['--host', host, ...args], input, env);
}

export function identifySource(docker) {
  const format = [
    '{{.Id}}',
    '{{.Image}}',
    '{{.Config.Image}}',
    '{{.State.Health.Status}}',
    '{{json .Config.Labels}}',
    '{{json .NetworkSettings.Ports}}',
    '{{json .Mounts}}',
  ].join('\n');
  const [id, imageId, image, health, labels, ports, mounts] = docker(
    'inspection of the existing auth-dev container',
    ['inspect', '--type', 'container', '--format', format, CONTAINER],
  )
    .toString()
    .trim()
    .split(/\r?\n/);
  if (health !== 'healthy')
    throw new Error('start the existing ' + CONTAINER + ' container and wait for Healthy');
  if (!/^[a-f0-9]{64}$/.test(id) || !/^sha256:[a-f0-9]{64}$/.test(imageId))
    throw new Error('unexpected container or image identity');
  verifyTarget({
    image,
    health,
    labels: JSON.parse(labels),
    ports: JSON.parse(ports),
    mounts: JSON.parse(mounts),
  });
  return { id, imageId };
}

function verifyOwner(lines) {
  if (lines.length !== 2 || lines[0] !== 't') throw new Error('PostgreSQL 17 owner check failed');
  verifyC12Postflight(lines[1]);
}

export function verifyReader(result, failure = 'account-reader privileges differ') {
  if (result !== Array(19).fill('t').join('|')) throw new Error(failure);
}

function comparableDump(sql) {
  // Ignore the per-dump psql key on its two wrapper lines. Keep function bodies intact.
  const text = sql.toString('utf8');
  const opening = /^\\restrict ([a-zA-Z0-9]+)(?=\r?$)/m;
  // pg_dumpall writes its final comment after the closing command.
  const closing = /\n\\unrestrict ([a-zA-Z0-9]+)(?=(?:\r?\n(?:--[^\r\n]*)?)*$)/;
  const key = opening.exec(text)?.[1];
  if (!key || closing.exec(text)?.[1] !== key) return text;
  return text.replace(opening, '\\restrict').replace(closing, '\n\\unrestrict');
}

export function captureRecoverySql(readSource) {
  function check() {
    const result = readSource('source gateway and ledger check', [
      'psql',
      ...sourceConnection,
      '-XqAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-d',
      database,
      '-c',
      ownerCheck,
    ]);
    verifyOwner(result.toString().trim().split(/\r?\n/));
  }
  const roles = () =>
    readSource('password-free role export', [
      'pg_dumpall',
      ...sourceConnection,
      '-l',
      database,
      '--roles-only',
      '--no-role-passwords',
    ]);
  check();
  const before = roles();
  const sql = readSource('database export', [
    'pg_dump',
    ...sourceConnection,
    '-d',
    database,
    '--format=plain',
    '--create',
    '--encoding=UTF8',
  ]);
  const declarations = comparableDump(before);
  if (
    declarations.match(/^CREATE ROLE postgres;$/gm)?.length !== 1 ||
    !/^CREATE ROLE ldos_auth_gateway_login;$/m.test(declarations) ||
    !/^CREATE ROLE ldos_auth_account_reader;$/m.test(declarations) ||
    /^ALTER ROLE .*?\bPASSWORD\s+'/im.test(declarations)
  )
    throw new Error('the role snapshot did not match the installed configuration');
  if (!sql.includes('CREATE DATABASE ldos_auth_dev') || !sql.includes('CREATE TABLE ldos_app_auth.accounts'))
    throw new Error('the database export is missing the application ledger');
  if (declarations !== comparableDump(roles()))
    throw new Error('roles changed during capture; retry after changes finish');
  check();
  return Buffer.concat([before, Buffer.from('\n'), sql]);
}

function schemaDigest(dump) {
  const ddl = comparableDump(dump);
  if (!ddl.includes('CREATE SCHEMA ldos_app_auth;') || !ddl.includes('CREATE TABLE ldos_app_auth.accounts ('))
    throw new Error('the schema export is missing the application ledger');
  return createHash('sha256').update(ddl).digest('hex');
}

export function captureRecoverySnapshot(readSource) {
  const readSchema = () => schemaDigest(readSource('application schema export', [
    'pg_dump', ...sourceConnection, '-d', database, ...schemaDumpArgs,
  ]));
  const expectedSchema = readSchema();
  const sql = captureRecoverySql(readSource);
  if (readSchema() !== expectedSchema) {
    sql.fill(0);
    throw new Error('the application schema changed during capture');
  }
  return { sql, expectedSchema };
}

function protectBytes(mode, bytes) {
  const helper = fileURLToPath(new URL('./app-auth-recovery-dpapi.ps1', import.meta.url));
  return command(
    'Windows account ' + mode,
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'RemoteSigned',
      '-File',
      helper,
      '-Operation',
      mode,
    ],
    bytes,
  );
}

function saveAndReadBack(sql) {
  const root = join(homedir(), 'ldos-local-secrets');
  mkdirSync(root, { recursive: true });
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unexpected local recovery folder');
  const sealed = protectBytes('Protect', sql);
  const folder = mkdtempSync(join(root, 'c14c-'));
  const pending = join(folder, 'archive.partial'),
    archive = join(folder, 'auth-recovery.sql.dpapi');
  try {
    writeFileSync(pending, sealed, { flag: 'wx', mode: 0o600, flush: true });
    const recovered = protectBytes('Unprotect', readFileSync(pending));
    if (!recovered.equals(sql)) throw new Error('the saved archive failed its read-back check');
    renameSync(pending, archive);
    return { archive, recovered };
  } finally {
    rmSync(pending, { force: true });
  }
}

export function restoreInSeparateCluster(docker, imageId, archive, expectedSchema) {
  const script = readFileSync(new URL('./app-auth-recovery-restore.sh', import.meta.url), 'utf8');
  const output = docker(
    'isolated PostgreSQL restore',
    [
      'run',
      '--rm',
      '-i',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--user',
      'postgres',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,mode=1777',
      '--tmpfs',
      '/var/lib/postgresql/data:rw,nosuid,nodev',
      '--entrypoint',
      '/usr/bin/timeout',
      imageId,
      '--kill-after=10s',
      '210s',
      'bash',
      '-ceu',
      script,
      'restore',
      ownerCheck,
      readerCheck,
      ...(expectedSchema === undefined ? [] : schemaDumpArgs),
    ],
    archive,
  );
  let checks = output;
  if (expectedSchema !== undefined) {
    const marker = Buffer.from('\nLDOS_SCHEMA_DUMP\n');
    const start = output.indexOf(marker);
    if (start < 0 || schemaDigest(output.subarray(start + marker.length)) !== expectedSchema)
      throw new Error('the restored application schema differs from the source');
    checks = output.subarray(0, start);
  }
  const lines = checks.toString().trim().split(/\r?\n/);
  const reader = lines.pop();
  verifyOwner(lines);
  verifyReader(reader, 'restored account-reader privileges differ');
}

export function runRecoveryDrill(args) {
  if (args.length !== 1 || args[0] !== '--rehearse-local-auth' || process.platform !== 'win32')
    throw new Error('run on the Windows development host with --rehearse-local-auth');
  const docker = localDocker();
  const { id, imageId } = identifySource(docker);
  const { sql, expectedSchema } = captureRecoverySnapshot((stage, args) =>
    docker(stage, [
      'exec',
      '-e',
      'PGOPTIONS=-c default_transaction_read_only=on',
      '-e',
      'PGCLIENTENCODING=UTF8',
      id,
      ...args,
    ]),
  );
  const { archive, recovered } = saveAndReadBack(sql);
  sql.fill(0);
  console.log('Encrypted recovery copy: ' + archive);
  try {
    restoreInSeparateCluster(docker, imageId, recovered, expectedSchema);
  } finally {
    recovered.fill(0);
  }
  console.log('Verified the restored ldos_app_auth schema against the source.');
  console.log(
    'PASS C14-C recovery: fresh database and role backup restored in a separate PostgreSQL 17 instance; gateway and reader permissions verified.',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runRecoveryDrill(process.argv.slice(2));
  } catch (error) {
    console.error('STOP C14-C recovery: ' + error.message);
    process.exitCode = 1;
  }
}
