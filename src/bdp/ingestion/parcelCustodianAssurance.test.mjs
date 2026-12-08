import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { Readable } from 'node:stream';
import { createCustodianAssuranceCheck } from '../../../server/providers/bdp-custodian-assurance.js';
import { runCustodianAssuranceCheck } from '../../../scripts/bdp/custodian-assurance-check.mjs';

const roster = Object.freeze({
  securitySubject: randomUUID(), operationsSubject: randomUUID(), candidateSubject: randomUUID(),
});
const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const signingKey = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'ES256', use: 'sig' };
const asSegment = value => Buffer.from(JSON.stringify(value)).toString('base64url');

// All keys and users belong to this process. Only the injected, in-memory
// provider receives tokens. The application uses the real SDK verification code.
function fixture({
  subject = roster.securitySubject, claims = {}, user = {}, alg = 'ES256',
  privateKey = pair.privateKey, projectUrl = 'https://' + randomBytes(10).toString('hex') + '.supabase.co',
} = {}) {
  const now = Math.floor(Date.now() / 1000);
  const issuer = projectUrl + '/auth/v1';
  const body = { sub: subject, iss: issuer, role: 'authenticated', aud: 'authenticated',
    is_anonymous: false, session_id: randomUUID(), aal: 'aal2', iat: now, exp: now + 600,
    amr: [{ method: 'password', timestamp: now - 60 }, { method: 'mfa/totp', timestamp: now - 20 }], ...claims };
  const input = asSegment({ alg, kid: 'fixture', typ: 'JWT' }) + '.' + asSegment(body);
  const signature = alg === 'HS256' ? createHmac('sha256', randomBytes(32)).update(input).digest()
    : sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const token = input + '.' + signature.toString('base64url');
  const userRecord = { id: subject, role: 'authenticated', is_anonymous: false,
    factors: [{ status: 'verified', factor_type: 'totp' }], ...user };
  const requests = [];
  const config = {
    projectUrl, publishableKey: 'sb_publishable_testonlykey', fetchImpl: async (url, init) => {
      requests.push({ url, ...init });
      if (url === issuer + '/.well-known/jwks.json') return Response.json({ keys: [signingKey] });
      if (url === issuer + '/user' && init.headers.Authorization === 'Bearer ' + token) {
        return Response.json(userRecord);
      }
      return new Response(null, { status: 401 });
    },
  };
  return { now, body, config, token, requests, userRecord, check: createCustodianAssuranceCheck(config, roster) };
}

test('a signed session and a current user lookup confirm the roster duty and MFA expiry', async () => {
  const f = fixture();
  const result = await f.check(f.token);
  assert.deepEqual(result, { duty: 'security', factorType: 'totp', verifiedAt: f.now - 20, expiresAt: f.now + 600 });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(f.requests.map(r => new URL(r.url).pathname), ['/auth/v1/.well-known/jwks.json', '/auth/v1/user']);
  assert.equal(f.requests[0].headers.Authorization, undefined);
  assert.equal(f.requests[1].headers.Authorization, 'Bearer ' + f.token);
  for (const r of f.requests) {
    assert.equal(r.method, 'GET');
    assert.equal(r.headers.apikey, f.config.publishableKey);
    assert.equal(r.redirect, 'error');
    assert.equal(r.cache, 'no-store');
    assert.equal(r.credentials, 'omit');
  }
});

for (const [method, factorType] of [['totp','totp'], ['mfa/phone','phone'], ['mfa/webauthn','webauthn']]) {
  test('the operations roster entry accepts provider method ' + method + ' with a matching factor', async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = fixture({ subject: roster.operationsSubject,
      claims: { aud: ['authenticated'], amr: [{ method, timestamp: now - 30 }] },
      user: { factors: [{ status: 'verified', factor_type: factorType }] } });
    assert.equal((await f.check(f.token))?.duty, 'operations');
  });
}

test('a project with a symmetric key verifies the exact token online once per check', async () => {
  const f = fixture({ alg: 'HS256' });
  assert.equal((await f.check(f.token))?.duty, 'security');
  assert.deepEqual(f.requests.map(r => new URL(r.url).pathname), ['/auth/v1/user']);
  f.userRecord.factors.length = 0;
  assert.equal(await f.check(f.token), null);
  assert.equal(f.requests.length, 2);
});

test('a signature from a different fixture key is declined', async () => {
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const f = fixture({ privateKey: other.privateKey });
  assert.equal(await f.check(f.token), null);
  assert.equal(f.requests.some(r => r.url.endsWith('/user')), false);
});

test('candidate and non-roster subjects cannot choose a duty through metadata', async () => {
  for (const subject of [roster.candidateSubject, randomUUID()]) {
    const f = fixture({ subject, claims: { app_metadata: { duty: 'security' }, user_metadata: { duty: 'operations' } } });
    assert.equal(await f.check(f.token), null);
  }
  const f = fixture();
  for (const changes of [
    { securitySubject: roster.operationsSubject }, { candidateSubject: roster.securitySubject },
    { candidateSubject: roster.operationsSubject }, { operationsSubject: '' }, { securitySubject: 'invalid' },
  ]) assert.throws(() => createCustodianAssuranceCheck(f.config, { ...roster, ...changes }), TypeError);
});

test('issuer, audience, subject, validity, session and AAL must match', async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const claims of [
    { iss: 'https://elsewhere.supabase.co/auth/v1' }, { aud: 'anon' }, { aud: ['anon'] },
    { sub: null }, { session_id: null }, { session_id: '00000000-0000-0000-0000-000000000000' },
    { role: 'anon' }, { is_anonymous: true }, { is_anonymous: null }, { aal: 'aal1' },
    { nbf: now + 60 }, { iat: now + 60 }, { exp: now - 1 }, { iat: String(now) },
  ]) {
    const f = fixture({ claims });
    assert.equal(await f.check(f.token), null, Object.keys(claims)[0]);
  }
});

test('refresh, enrollment, a first factor or a method without a timestamp cannot establish recent MFA', async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const amr of [
    [], null, ['mfa/totp'], [{ method: 'password', timestamp: now }], [{ method: 'otp', timestamp: now }],
    [{ method: 'mfa/recovery_code', timestamp: now }], [{ method: 'mfa/totp', timestamp: String(now) }],
    [{ method: 'mfa/totp', timestamp: now + 60 }], [{ method: 'totp', timestamp: now - 901 }],
    [{ method: 'password', timestamp: now }, { method: 'mfa/totp', timestamp: now - 1800 }],
  ]) {
    const f = fixture({ claims: { amr } });
    assert.equal(await f.check(f.token), null);
  }
});

test('current provider subject, role and verified factor type must agree with the signed session', async () => {
  for (const user of [
    { id: roster.operationsSubject }, { role: 'anon' }, { is_anonymous: true }, { factors: [] },
    { factors: null }, { factors: [{ status: 'unverified', factor_type: 'totp' }] },
    { factors: [{ status: 'verified', factor_type: 'phone' }] },
  ]) {
    const f = fixture({ user });
    assert.equal(await f.check(f.token), null);
  }
});

test('freshness is checked at completion, including when the window closes during the provider call', async t => {
  const ms = Date.now();
  let clock = ms;
  t.mock.method(Date, 'now', () => clock);
  const now = Math.floor(ms / 1000);
  const f = fixture({ claims: { amr: [{ method: 'totp', timestamp: now - 899 }] } });
  assert.equal((await f.check(f.token))?.expiresAt, now + 1);
  const fetch = f.config.fetchImpl;
  const check = createCustodianAssuranceCheck({ ...f.config, fetchImpl: (url, init) => {
    if (url.endsWith('/user')) clock += 1000;
    return fetch(url, init);
  } }, roster);
  assert.equal(await check(f.token), null);
});

test('provider outage, an oversized reply, or malformed input yields no evidence', async () => {
  for (const getReply of [
    () => new Response(null, { status: 503 }),
    () => Response.json({ padding: 'x'.repeat(17000) }),
    () => new Response('invalid json', { headers: { 'content-type': 'application/json' } }),
  ]) {
    const f = fixture();
    const fetch = f.config.fetchImpl;
    const check = createCustodianAssuranceCheck({ ...f.config,
      fetchImpl: (url, init) => url.endsWith('/user') ? getReply() : fetch(url, init) }, roster);
    assert.equal(await check(f.token), null);
  }
  const f = fixture();
  for (const token of [null, { accessToken: f.token }, 'x'.repeat(8200), 'malformed']) {
    assert.equal(await f.check(token), null);
  }
  assert.equal(f.requests.length, 0);
});

test('the operator command accepts one piped token and prints only a redacted verdict', async () => {
  const f = fixture();
  const options = {
    args: ['--dev-only', '--stdin-token'],
    env: { LDOS_SUPABASE_DEV_URL: f.config.projectUrl, LDOS_SUPABASE_DEV_PUBLISHABLE_KEY: f.config.publishableKey,
      LDOS_BOOTSTRAP_SECURITY_SUBJECT: roster.securitySubject, LDOS_BOOTSTRAP_OPERATIONS_SUBJECT: roster.operationsSubject,
      LDOS_BOOTSTRAP_CANDIDATE_SUBJECT: roster.candidateSubject },
    fetchImpl: f.config.fetchImpl,
  };
  const run = (input, changes = {}) => runCustodianAssuranceCheck({ ...options, stream: Readable.from([input]), ...changes });
  assert.equal(await run(f.token + '\r\n'),
    'PASS C14B2C3C: security custodian identity and recent MFA verified. Read-only check.');
  await assert.rejects(run('', { args: ['--dev-only', f.token] }));
  await assert.rejects(run(f.token, { stream: { isTTY: true } }));
  await assert.rejects(run(f.token, { env: { ...options.env, LDOS_BOOTSTRAP_CANDIDATE_SUBJECT: '' } }));
  await assert.rejects(run('x'.repeat(8200)));
  await assert.rejects(run(f.token + '\n' + f.token));
});
