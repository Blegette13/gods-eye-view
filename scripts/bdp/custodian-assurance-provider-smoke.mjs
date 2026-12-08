import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { runCustodianAssuranceCheck } from './custodian-assurance-check.mjs';

async function freeLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// The Auth enrollment endpoint issues a new base32 secret for each temporary
// authenticator. Generate its six-digit RFC 6238 code entirely in memory.
function authenticatorCode(secret, counterValue) {
  const bits = [...secret.replace(/=+$/, '')].map(char => {
    const digit = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
    assert.ok(digit >= 0);
    return digit.toString(2).padStart(5, '0');
  }).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(counterValue));
  const digest = createHmac('sha1', key).update(counter).digest();
  const value = digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

async function exerciseProvider(origin, issuer, signal, exerciseReceipts, database) {
  async function request(path, method, body, token, requestSignal = signal) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const reply = await fetch(origin + path, {
      method, headers, body: JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([signal, requestSignal, AbortSignal.timeout(5000)]),
    });
    if (!reply.ok) {
      const errorCode = (await reply.json().catch(() => ({}))).error_code;
      const detail = typeof errorCode === 'string' && /^[a-z_]{1,64}$/.test(errorCode) ? ', ' + errorCode : '';
      throw new Error('Fixture Auth request failed (' + reply.status + detail + ')');
    }
    return method === 'DELETE' ? reply.body?.cancel() : reply.json();
  }

  const env = {
    LDOS_SUPABASE_DEV_URL: new URL(issuer).origin,
    LDOS_SUPABASE_DEV_PUBLISHABLE_KEY: 'sb_publishable_fixtureonly',
  };
  const syntheticUsers = new Map();
  async function createTestUser() {
    const credentials = { email: randomBytes(12).toString('hex') + '@example.invalid', password: randomBytes(24).toString('base64url') };
    const session = await request('/signup', 'POST', credentials);
    assert.ok(session.user?.id && session.access_token);
    syntheticUsers.set(session.user.id, session.access_token);
    return { subject: session.user.id, token: session.access_token, credentials };
  }
  async function lookupTestDirectoryUser(subject, lookupSignal) {
    const token = syntheticUsers.get(subject);
    const user = token ? await request('/user', 'GET', undefined, token, lookupSignal) : null;
    return { data: { user }, error: null };
  }
  async function enrollAuthenticator(initialToken) {
    const factor = await request('/factors', 'POST', { factor_type: 'totp', friendly_name: 'Fixture '+randomBytes(6).toString('hex') }, initialToken);
    const path = '/factors/' + factor.id;
    let token = initialToken;
    let lastCounter = 0;
    async function nextCode() {
      // A new review reuses the same device after its next 30-second TOTP period.
      const wait = (lastCounter + 1) * 30_000 + 150 - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal });
      lastCounter = Math.floor(Date.now() / 30_000);
      return authenticatorCode(factor.totp.secret, lastCounter);
    }
    async function verify() {
      const code = await nextCode();
      const challenge = await request(path + '/challenge', 'POST', {}, token);
      const session = await request(path + '/verify', 'POST', {
        challenge_id: challenge.id, code,
      }, token);
      token = session.access_token;
      return token;
    }
    return { path, verify, nextCode };
  }
  const sessions = new Map();
  let reviewerCredentials;
  for (const person of ['security', 'operations', 'candidate']) {
    const session = await createTestUser();
    env['LDOS_BOOTSTRAP_' + person.toUpperCase() + '_SUBJECT'] = session.subject;
    sessions.set(person, session.token);
    if (person === 'candidate') reviewerCredentials = session.credentials;
  }
  // The fixture has no hosted HTTPS gateway. Map only the verifier's two
  // allowed Auth reads to our private server; GoTrue validates the actual JWT.
  const fetchImpl = (url, options) => {
    assert.ok(url === issuer + '/user' || url === issuer + '/.well-known/jwks.json');
    return fetch(origin + url.slice(issuer.length), { ...options, signal: AbortSignal.any([signal, options.signal]) });
  };
  const check = token => runCustodianAssuranceCheck({
    args: ['--dev-only', '--stdin-token'], env, stream: Readable.from([token + '\n']), fetchImpl,
  });
  const enrolled = [];
  let reviewerAuthenticator;
  async function completeMfa() {
    const tokens = new Map();
    for (const [person, token] of sessions) {
      await assert.rejects(check(token), /assurance check did not pass/);
      const authenticator = await enrollAuthenticator(token);
      const verifiedToken = await authenticator.verify();
      tokens.set(person, verifiedToken);
      if (person === 'candidate') {
        reviewerAuthenticator = authenticator;
        await assert.rejects(check(verifiedToken), /assurance check did not pass/);
      } else {
        assert.equal(await check(verifiedToken),
          'PASS C14B2C3C: ' + person + ' custodian identity and recent MFA verified. Read-only check.');
        enrolled.push({ path: authenticator.path, token: verifiedToken });
      }
    }
    return tokens;
  }
  if (exerciseReceipts) {
    await exerciseReceipts({
      database, issuer, authOrigin: origin, lookupTestDirectoryUser, passwordTokens: sessions, completeMfa, createTestUser, enrollAuthenticator,
      verifyReviewer: () => reviewerAuthenticator.verify(),
      reviewerCredentials,
      nextReviewerCode: () => reviewerAuthenticator.nextCode(),
      provider: { projectUrl: env.LDOS_SUPABASE_DEV_URL, publishableKey: env.LDOS_SUPABASE_DEV_PUBLISHABLE_KEY, fetchImpl },
      roster: { securitySubject: env.LDOS_BOOTSTRAP_SECURITY_SUBJECT, operationsSubject: env.LDOS_BOOTSTRAP_OPERATIONS_SUBJECT,
        candidateSubject: env.LDOS_BOOTSTRAP_CANDIDATE_SUBJECT },
    });
  } else {
    await completeMfa();
  }
  for (const { path, token } of enrolled) {
    await request(path, 'DELETE', undefined, token);
    await assert.rejects(check(token), /assurance check did not pass/);
  }
}

export async function runDisposableCustodianProvider([flag, authBinary, migrationsPath, ...extra], exerciseReceipts) {
  if (flag !== '--disposable-only' || !isAbsolute(authBinary || '') ||
      !isAbsolute(migrationsPath || '') || extra.length || !existsSync(authBinary) ||
      !existsSync(join(migrationsPath, '00_init_auth_schema.up.sql'))) {
    throw new Error('Usage: --disposable-only /absolute/path/to/auth /absolute/path/to/migrations');
  }
  const env = { PATH: process.env.PATH, LANG: 'C' };
  function command(name, args, input) {
    const result = spawnSync(name, args, { env, input, encoding: 'utf8', timeout: 30_000 });
    if (result.status !== 0) throw new Error(name + ' failed in the disposable fixture');
    return result.stdout;
  }
  if (!command('postgres', ['--version']).includes(' 17.')) throw new Error('PostgreSQL 17 binaries required');
  const work = mkdtempSync(join(tmpdir(), 'ldos-custodian-'));
  const cluster = join(work, 'data');
  const pgPassword = randomBytes(32).toString('hex');
  const authPassword = randomBytes(32).toString('hex');
  const issuer = 'https://' + randomBytes(10).toString('hex') + '.supabase.co/auth/v1';
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let auth, closed;
  try {
    const passwordFile = join(work, 'initial-password');
    writeFileSync(passwordFile, pgPassword + '\n', { mode: 0o600 });
    command('initdb', ['-D', cluster, '-U', 'postgres', '-A', 'scram-sha-256',
      '--pwfile=' + passwordFile, '--encoding=UTF8', '--no-locale']);
    rmSync(passwordFile);
    const dbPort = await freeLoopbackPort();
    command('pg_ctl', ['-D', cluster, '-w', '-l', join(work, 'postgres.log'), '-o',
      "-c listen_addresses=127.0.0.1 -c unix_socket_directories='' -p " + dbPort, 'start']);
    env.PGPASSWORD = pgPassword;
    command('psql', ['-X', '-w', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', String(dbPort),
      '-U', 'postgres', '-d', 'postgres'],
      "CREATE ROLE fixture_auth LOGIN PASSWORD '" + authPassword + "';\nCREATE SCHEMA auth AUTHORIZATION fixture_auth;\n");
    delete env.PGPASSWORD;
    const authPort = await freeLoopbackPort();
    const origin = 'http://127.0.0.1:' + authPort;
    auth = spawn(authBinary, [], { cwd: work, stdio: 'ignore', env: {
      ...env, GOTRUE_API_HOST: '127.0.0.1', PORT: String(authPort), API_EXTERNAL_URL: origin, GOTRUE_SITE_URL: origin,
      DB_NAMESPACE: 'auth', GOTRUE_DB_DRIVER: 'postgres', GOTRUE_DB_MIGRATIONS_PATH: migrationsPath,
      DATABASE_URL: 'postgresql://fixture_auth:' + authPassword + '@127.0.0.1:' + dbPort + '/postgres?sslmode=disable&search_path=auth',
      GOTRUE_JWT_SECRET: randomBytes(40).toString('hex'), GOTRUE_JWT_ISSUER: issuer,
      GOTRUE_JWT_AUD: 'authenticated', GOTRUE_JWT_DEFAULT_GROUP_NAME: 'authenticated',
      GOTRUE_MAILER_AUTOCONFIRM: 'true', GOTRUE_EXTERNAL_EMAIL_ENABLED: 'true',
      GOTRUE_CORS_ALLOWED_HEADERS: 'apikey',
      GOTRUE_MFA_TOTP_ENROLL_ENABLED: 'true', GOTRUE_MFA_TOTP_VERIFY_ENABLED: 'true',
    } });
    closed = new Promise(resolve => { auth.once('error', resolve); auth.once('close', resolve); });
    // Identify our new process by its random issuer before creating any test user.
    let ready = false;
    for (let i = 0; i < 100 && auth.exitCode === null && auth.pid; i++) {
      controller.signal.throwIfAborted();
      try {
        const response = await fetch(origin + '/.well-known/openid-configuration', {
          redirect: 'error', signal: AbortSignal.timeout(1000),
        });
        if (response.ok && (await response.json()).issuer === issuer) { ready = true; break; }
      } catch { /* The fixture is still starting. */ }
      await delay(100);
    }
    if (!ready) throw new Error('The disposable Auth server did not publish its expected issuer');
    await exerciseProvider(origin, issuer, controller.signal, exerciseReceipts,
      { host: '127.0.0.1', port: dbPort, user: 'postgres', password: pgPassword });
  } finally {
    if (auth?.pid && auth.exitCode === null && auth.signalCode === null) {
      const deadline = setTimeout(() => auth.kill('SIGKILL'), 5000);
      auth.kill();
      await closed;
      clearTimeout(deadline);
    }
    if (existsSync(join(cluster, 'postmaster.pid'))) command('pg_ctl', ['-D', cluster, '-w', '-m', 'fast', 'stop']);
    rmSync(work, { recursive: true, force: true });
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDisposableCustodianProvider(process.argv.slice(2)).then(
    () => console.log('PASS C14B2C3C: two custodians completed real TOTP on disposable Supabase Auth. Candidate, password-only sign-ins and removed factors were denied.'),
    error => { console.error(error.message); process.exitCode = 1; },
  );
}
