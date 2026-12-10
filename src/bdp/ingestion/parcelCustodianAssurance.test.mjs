import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { Readable } from 'node:stream';
import { createCustodianAssuranceCheck, createPilotMemberMfaVerifier } from '../../../server/providers/bdp-custodian-assurance.js';
import { createFirstReviewerReceiptIssuer, createFirstReviewerAttestation } from '../../../server/providers/bdp-first-reviewer-provider-receipt.js';
import {
  approveSuspendedEnrollment, createEnrollmentReviewEvidence, createInvitationRedemption, executeSuspendedEnrollment,
} from '../../../server/providers/bdp-suspended-enrollment.js';
import { createPilotActivation } from '../../../server/providers/bdp-pilot-activation.js';
import { createPilotInvitations } from '../../../server/providers/bdp-pilot-invitations.js';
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

test('the verifier binds database parameters to the fixed request and verified provider session', async () => {
  const f = fixture();
  const ceremony = { challenge: randomUUID(), candidate: roster.candidateSubject, issuer: f.body.iss };
  const bound = { ...ceremony };
  const receipt = randomUUID();
  const calls = [];
  const pool = { async query(sql, values) { calls.push({ sql, values }); return { rows: [{ receipt }] }; } };
  const issue = createFirstReviewerReceiptIssuer({ provider: f.config, ...roster, ceremony, pool });
  ceremony.challenge = randomUUID();
  assert.equal(await issue(f.token), receipt);
  assert.match(calls[0].sql, /issue_provider_receipt\(\$1::uuid/);
  const digest = createHash('sha256').update('land-os:first-reviewer:session\0' + bound.issuer + '\0' + f.body.session_id).digest('hex');
  assert.deepEqual(calls[0].values, [bound.challenge, bound.candidate, bound.issuer, roster.securitySubject,
    'security', digest, 'totp', new Date((f.now - 20) * 1000), new Date((f.now + 600) * 1000)]);
  assert.ok(!JSON.stringify(calls).includes(f.token) && !JSON.stringify(calls).includes(f.body.session_id));
});

test('unverified, candidate and wrong-project sessions never reach the receipt writer', async () => {
  let calls = 0;
  const pool = { async query() { calls++; } };
  for (const options of [{ claims: { aal: 'aal1' } }, { subject: roster.candidateSubject }, {}]) {
    const f = fixture(options);
    const ceremony = { challenge: randomUUID(), candidate: roster.candidateSubject,
      issuer: Object.keys(options).length ? f.body.iss : 'https://anotherproject.supabase.co/auth/v1' };
    assert.equal(await createFirstReviewerReceiptIssuer({ provider: f.config, ...roster, ceremony, pool })(f.token), null);
  }
  assert.equal(calls, 0);
});

test('the custodian submits a receipt handle with a server-bound challenge and candidate', async () => {
  const ceremony = { challenge: randomUUID(), candidate: randomUUID(), issuer: 'https://testproject.supabase.co/auth/v1' };
  const receipt = randomUUID();
  const calls = [];
  const pool = { async query(sql, values) { calls.push({ sql, values }); return { rows: [{ receipt }] }; } };
  const attest = createFirstReviewerAttestation(ceremony, pool);
  assert.equal(await attest({ receipt, duty: 'operations' }), null);
  assert.equal(await attest('00000000-0000-0000-0000-000000000000'), null);
  assert.equal(calls.length, 0);
  assert.equal(await attest(receipt), receipt);
  assert.match(calls[0].sql, /attest_with_receipt\(\$1::uuid/);
  assert.deepEqual(calls[0].values, [ceremony.challenge, ceremony.candidate, ceremony.issuer, receipt]);
  assert.throws(() => createFirstReviewerAttestation({ ...ceremony, challenge: '' }, pool), TypeError);
  const mismatched = { async query() { return { rows: [{ receipt: randomUUID() }] }; } };
  assert.equal(await createFirstReviewerAttestation(ceremony, mismatched)(receipt), null);
});

test('a serialization retry uses the same receipt and a durable duplicate does not record another approval', async () => {
  const ceremony = { challenge: randomUUID(), candidate: randomUUID(), issuer: 'https://testproject.supabase.co/auth/v1' };
  const receipt = randomUUID();
  for (const [sqlState, expectedCount, expectedResult] of [['40001', 2, receipt], ['23505', 1, null], ['42501', 1, null]]) {
    const attempts = [];
    const pool = { async query(sql, values) {
      attempts.push(values);
      if (attempts.length === 1) throw Object.assign(new Error('Fixture database rejection'), { code: sqlState });
      return { rows: [{ receipt }] };
    } };
    assert.equal(await createFirstReviewerAttestation(ceremony, pool)(receipt), expectedResult);
    assert.equal(attempts.length, expectedCount);
    if (attempts.length === 2) assert.deepEqual(attempts[0], attempts[1]);
  }
});

test('an applicant presents a one-time invitation and the live provider supplies its identity', async () => {
  const f = fixture({ subject: randomUUID() });
  const invite = randomUUID();
  const nonce = randomBytes(32).toString('hex');
  const receipt = randomUUID();
  const calls = [];
  const pool = { async query(sql, values) { calls.push({ sql, values }); return { rows: [{ receipt }] }; } };
  const redeem = createInvitationRedemption(f.config, pool);
  assert.equal(await redeem(f.token, invite, nonce), receipt);
  assert.match(calls[0].sql, /redeem_invitation/);
  assert.deepEqual(calls[0].values, [invite, f.body.sub, f.body.iss, createHash('sha256').update(nonce).digest('hex')]);
  assert.deepEqual(f.requests.map(r => new URL(r.url).pathname), ['/auth/v1/user']);
});

test('malformed invitations and unverified applicant identities never reach the database', async () => {
  const f = fixture({ user: { is_anonymous: true } });
  const nonce = randomBytes(32).toString('hex');
  let dbCalls = 0;
  const redeem = createInvitationRedemption(f.config, { async query() { dbCalls++; } });
  assert.equal(await redeem(f.token, { subject: f.body.sub }, nonce), null);
  assert.equal(await redeem(f.token, randomUUID(), 'bad nonce'), null);
  assert.equal(f.requests.length, 0);
  assert.equal(await redeem(f.token, randomUUID(), nonce), null);
  assert.equal(dbCalls, 0);
});

test('reviewer evidence uses a distinct purpose and binds signed MFA to the specified request', async () => {
  const f = fixture({ subject: roster.candidateSubject });
  const request = randomUUID();
  const receipt = randomUUID();
  const calls = [];
  const pool = { async query(sql, values) { calls.push({ sql, values }); return { rows: [{ receipt }] }; } };
  const record = createEnrollmentReviewEvidence(f.config, roster.candidateSubject, pool);
  assert.equal(await record(f.token, request), receipt);
  const digest = createHash('sha256').update('land-os:enrollment-review:session\0' + f.body.iss + '\0' + f.body.session_id).digest('hex');
  assert.match(calls[0].sql, /record_review_evidence/);
  assert.deepEqual(calls[0].values, [request, f.body.sub, f.body.iss, digest, 'totp',
    new Date((f.now - 20) * 1000), new Date((f.now + 600) * 1000)]);
});

test('enrollment review only forwards evidence from the configured reviewer with current MFA', async () => {
  let dbCalls = 0;
  const pool = { async query() { dbCalls++; } };
  for (const f of [fixture(), fixture({ subject: roster.candidateSubject, claims: { aal: 'aal1' } }),
    fixture({ subject: roster.candidateSubject, user: { factors: [] } }),
    fixture({ subject: roster.candidateSubject, claims: { iss: 'https://anotherproject.supabase.co/auth/v1' } })]) {
    assert.equal(await createEnrollmentReviewEvidence(f.config, roster.candidateSubject, pool)(f.token, randomUUID()), null);
  }
  assert.equal(dbCalls, 0);
});

test('restricted review and account calls accept only the two bound handles and preserve their separate outcomes', async () => {
  const [request, receipt, subject] = [randomUUID(), randomUUID(), randomUUID()];
  const seen = [];
  function poolFor(result) {
    return { async query(sql, values) { seen.push({ sql, values }); return { rows: [{ receipt: result }] }; } };
  }
  assert.equal(await approveSuspendedEnrollment(poolFor(receipt), request, 'invalid'), null);
  assert.equal(await executeSuspendedEnrollment(poolFor(subject), { request, subject }, receipt), null);
  assert.equal(seen.length, 0);
  assert.equal(await approveSuspendedEnrollment(poolFor(receipt), request, receipt), receipt);
  assert.equal(await executeSuspendedEnrollment(poolFor(subject), request, receipt), subject);
  assert.match(seen[0].sql, /approve_suspended/);
  assert.match(seen[1].sql, /enroll_suspended/);
  assert.deepEqual(seen.map(call => call.values), [[request, receipt], [request, receipt]]);
  assert.equal(await approveSuspendedEnrollment(poolFor(randomUUID()), request, receipt), null);
});

function sponsorPools(provider) {
  const calls = [];
  function pool(role) {
    return { async query(sql, values) { calls.push({ role, sql, values }); return { rows: [{ receipt: values[0] }] }; } };
  }
  const config = { provider, verifierPool: pool('verifier'), managerPool: pool('manager'), issuerPool: pool('issuer') };
  return { calls, config, service: createPilotInvitations(config) };
}

test('pilot invitation delivers the secret after both services commit and only passes its digest to either service', async () => {
  const f = fixture();
  const { calls, service } = sponsorPools(f.config);
  const target = randomUUID();
  const draft = service.prepareInvitation(target);
  assert.deepEqual(Object.keys(draft).sort(), ['id','issue']);
  const delivered = await draft.issue(f.token);
  assert.equal(delivered.inviteId, draft.id);
  assert.match(delivered.nonce, /^[0-9a-f]{64}$/);
  const digest = createHash('sha256').update(delivered.nonce, 'ascii').digest('hex');
  const session = createHash('sha256').update('land-os:pilot-invitation:session\0' + f.body.iss + '\0' + f.body.session_id).digest('hex');
  assert.deepEqual(calls.map(c => c.role), ['verifier','issuer']);
  assert.deepEqual(calls[0].values.slice(0,8), [draft.id,'invite',f.body.sub,target,f.body.iss,digest,session,'totp']);
  assert.deepEqual(calls[1].values, [draft.id,'invite',target,digest]);
  assert.equal(calls.some(c => c.values.includes(delivered.nonce) || c.values.includes(f.token)), false);
  const retry = await draft.issue(f.token);
  assert.ok(retry.inviteId === delivered.inviteId && retry.nonce === delivered.nonce);
});

test('designation and removal use the management connection and bind the provider-confirmed actor and intended teammate', async () => {
  const f = fixture();
  const { calls, service } = sponsorPools(f.config);
  const target = randomUUID();
  const add = randomUUID();
  const remove = randomUUID();
  assert.equal(await service.designateSponsor(f.token, target, add), add);
  assert.equal(await service.removeSponsor(f.token, target, remove), remove);
  assert.deepEqual(calls.map(c => c.role), ['verifier','manager','verifier','manager']);
  assert.deepEqual(calls[0].values.slice(0,6), [add,'designate',f.body.sub,target,f.body.iss,null]);
  assert.deepEqual(calls[3].values, [remove,'remove',target,null]);
});

test('password-only, stale and self-targeted sponsor actions never reach the database', async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const f of [fixture({ claims: { aal: 'aal1' } }), fixture({ claims: { amr: [{ method: 'totp',timestamp: now-901 }] } }),
    fixture({ user: { factors: [] } })]) {
    const { service, calls } = sponsorPools(f.config);
    assert.equal(await service.designateSponsor(f.token,randomUUID()), null);
    assert.ok(await service.prepareInvitation(randomUUID()).issue(f.token) === null);
    assert.deepEqual(calls, []);
  }
  const f = fixture();
  const { service, calls } = sponsorPools(f.config);
  assert.equal(await service.removeSponsor(f.token,f.body.sub), null);
  assert.throws(() => service.prepareInvitation({ subject: f.body.sub }), TypeError);
  assert.deepEqual(calls, []);
});

test('a missing or mismatched database acknowledgment withholds the invitation secret', async () => {
  const f = fixture();
  const { config, calls } = sponsorPools(f.config);
  const mismatch = { async query() { return { rows: [{ receipt: randomUUID() }] }; } };
  const rejectedProof = createPilotInvitations({ ...config, verifierPool: mismatch });
  assert.ok(await rejectedProof.prepareInvitation(randomUUID()).issue(f.token) === null);
  assert.equal(calls.length, 0);
  const rejectedWrite = createPilotInvitations({ ...config, issuerPool: mismatch });
  assert.ok(await rejectedWrite.prepareInvitation(randomUUID()).issue(f.token) === null);
  assert.deepEqual(calls.map(c => c.role), ['verifier']);
});

function activationFixture(f, { completed = false, evidence = true, write = true } = {}) {
  const request = randomUUID(),
    action = randomUUID(),
    receipt = randomUUID();
  const calls = [];
  const pool = (name, respond) => ({
    async query(sql, values) {
      calls.push({ name, sql, values });
      return { rows: [{ receipt: respond(sql, values) }] };
    },
  });
  const service = createPilotActivation({
    provider: f.config,
    reviewerSubject: roster.candidateSubject,
    verifierPool: pool('verifier', (sql) => {
      if (sql.includes('open_activation')) return action;
      if (sql.includes('completed_activation')) return completed ? action : null;
      return evidence ? receipt : null;
    }),
    reviewerPool: pool('reviewer', () => receipt),
    writerPool: pool('activation writer', () => (write ? action : null)),
  });
  return { request, action, receipt, calls, service };
}

test('opening an activation binds the signed-in reviewer and application without changing an account', async () => {
  const f = fixture({ subject: roster.candidateSubject, claims: { aal: 'aal1' } });
  const h = activationFixture(f);
  assert.deepEqual(await h.service.open(f.token, h.request), { status: 201, action: h.action });
  assert.deepEqual(
    h.calls.map((c) => c.name),
    ['verifier'],
  );
  assert.deepEqual(h.calls[0].values, [h.request, roster.candidateSubject, f.body.iss]);
  assert.deepEqual(await h.service.confirm(f.token, h.action), { status: 403 });
  assert.equal(h.calls.length, 1);
});

test('activation uses the verified MFA event and separate approval and writer connections', async () => {
  const f = fixture({ subject: roster.candidateSubject });
  const h = activationFixture(f);
  assert.deepEqual(await h.service.confirm(f.token, h.action), { status: 200, state: 'active' });
  assert.deepEqual(
    h.calls.map((c) => c.name),
    ['verifier', 'verifier', 'reviewer', 'activation writer'],
  );
  const session = createHash('sha256')
    .update('land-os:enrollment-review:session\0' + f.body.iss + '\0' + f.body.session_id)
    .digest('hex');
  assert.deepEqual(h.calls[1].values.slice(0, 5), [
    h.action,
    roster.candidateSubject,
    f.body.iss,
    session,
    'totp',
  ]);
  assert.deepEqual(h.calls[2].values, [h.action, h.receipt]);
  assert.deepEqual(h.calls[3].values, [h.action, h.receipt]);
  assert.ok(h.calls.every(({ values }) => !values.includes(f.token)));
});

test('an unassigned reviewer, removed factor or invalid action cannot activate through the service', async () => {
  for (const f of [fixture(), fixture({ subject: roster.candidateSubject, user: { factors: [] } })]) {
    const h = activationFixture(f);
    assert.deepEqual(await h.service.confirm(f.token, h.action), { status: 403 });
    assert.deepEqual(await h.service.confirm(f.token, 'invalid'), { status: 400 });
    if (f.body.sub !== roster.candidateSubject)
      assert.deepEqual(await h.service.open(f.token, h.request), { status: 403 });
    assert.deepEqual(h.calls, []);
  }
});

test('activation recovers a committed result and withholds success on missing evidence or failed writes', async () => {
  const f = fixture({ subject: roster.candidateSubject });
  const done = activationFixture(f, { completed: true });
  assert.deepEqual(await done.service.confirm(f.token, done.action), { status: 200, state: 'active' });
  assert.deepEqual(
    done.calls.map((c) => c.name),
    ['verifier'],
  );
  const missing = activationFixture(f, { evidence: false });
  assert.deepEqual(await missing.service.confirm(f.token, missing.action), { status: 409 });
  assert.ok(missing.calls.every((c) => c.name === 'verifier'));
  const failed = activationFixture(f, { write: false });
  assert.deepEqual(await failed.service.confirm(f.token, failed.action), { status: 409 });
  assert.match(failed.calls.at(-1).sql, /completed_activation/);
});

test('pilot member assurance follows the specific pre-enrolled authenticator checked at sign-in', async () => {
  const id = randomUUID();
  const other = {id:randomUUID(), factor_type:'totp', status:'verified'};
  const factor = {id, factor_type:'totp', status:'verified'};
  const f = fixture({user:{factors:[factor, other]}});
  const verify = createPilotMemberMfaVerifier(f.config,id);
  assert.equal((await verify(f.token)).factorType,'totp');
  f.userRecord.factors=[other];
  assert.equal(await verify(f.token),null);
  f.userRecord.factors=[{...factor,status:'unverified'}];
  assert.equal(await verify(f.token),null);
  f.userRecord.factors=[{...factor,factor_type:'phone'}];
  assert.equal(await verify(f.token),null);
  assert.throws(()=>createPilotMemberMfaVerifier(f.config,'invalid'),/enrolled authenticator/);
});
