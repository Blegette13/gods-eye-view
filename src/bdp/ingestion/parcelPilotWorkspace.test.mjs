import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPilotWorkspace } from '../../../server/providers/bdp-pilot-workspace.js';
import { startDisposableInvitationInbox } from '../../../server/standalone/pilot-invitation-inbox-dev.mjs';

const base = 'https://workspacepilotfixture.supabase.co';
const publishableKey = 'sb_publishable_workspacefixture';
const bearer = ['a'.repeat(22), 'b'.repeat(22), 'c'.repeat(22)].join('.');
const person = randomUUID(),
  factor = randomUUID();
function mockMember(overrides = {}) {
  const acted = [],
    requests = [];
  const user = { id: person, role: 'authenticated', is_anonymous: false, factors: [], ...overrides };
  const service = createPilotWorkspace({
    provider: {
      projectUrl: base,
      publishableKey,
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        if (url === base + '/auth/v1/user') return Response.json(user);
        if (url === base + '/auth/v1/factors/' + factor + '/challenge')
          return Response.json({ id: randomUUID() });
        return new Response(null, { status: 401 });
      },
    },
    pool: {
      async query(sql, values) {
        acted.push({ sql, values });
        return { rows: [{ eligible: true }] };
      },
    },
    sessionKey: randomBytes(32),
  });
  return { service, acted, requests };
}

test('workspace lists only already verified authenticator apps from the current provider user', async (t) => {
  const { service, acted, requests } = mockMember({
    factors: [
      { id: factor, status: 'verified', factor_type: 'totp', friendly_name: 'Office device' },
      { id: randomUUID(), status: 'unverified', factor_type: 'totp' },
      { id: randomUUID(), status: 'verified', factor_type: 'phone' },
    ],
  });
  t.after(() => service.close());
  assert.deepEqual(await service.options(bearer), {
    status: 200,
    factors: [{ id: factor, name: 'Office device' }],
  });
  assert.deepEqual(acted[0].values, [person, base + '/auth/v1']);
  assert.equal((await service.challenge(bearer, randomUUID())).status, 403);
  assert.equal((await service.challenge(bearer, factor)).status, 201);
  assert.deepEqual(
    requests.filter((q) => q.init.method === 'POST').map((q) => q.url),
    [base + '/auth/v1/factors/' + factor + '/challenge'],
  );
  assert.ok(requests.every((q) => q.init.redirect === 'error' && q.init.credentials === 'omit'));
});

test('an anonymous identity, a blank cookie and an unknown attempt cannot start a member session', async (t) => {
  const { service, acted, requests } = mockMember({ is_anonymous: true });
  t.after(() => service.close());
  assert.deepEqual(await service.options(bearer), { status: 401 });
  assert.deepEqual(await service.confirm(bearer, randomUUID(), '000000', null), { status: 403 });
  assert.deepEqual(await service.status(randomBytes(32).toString('base64url')), { status: 401 });
  assert.deepEqual(await service.status(null), { status: 401 });
  assert.deepEqual(await service.logout(null), { status: 200 });
  assert.equal(acted.length, 0);
  assert.equal(requests.length, 1);
});

async function httpFixture(t, workspace) {
  const app = await startDisposableInvitationInbox({
    workspace,
    inbox: {},
    authOrigin: 'http://127.0.0.1:16163',
    publishableKey,
  });
  t.after(() => app.close());
  const origin = new URL(app.url).origin;
  return {
    origin,
    api: origin + '/api/pilot/workspace',
    auth: { Origin: origin, Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
  };
}
test('the existing invitation host exposes workspace pages and operations only when configured', async (t) => {
  const { origin, api } = await httpFixture(t);
  for (const path of ['/pilot/workspace', '/pilot/workspace.js', '/pilot/workspace-access.js'])
    assert.equal((await fetch(origin + path)).status, 404);
  assert.equal((await fetch(api)).status, 404);
});

test('workspace HTTP writes require the same origin and accept only their documented fields', async (t) => {
  let count = 0;
  const { api, auth } = await httpFixture(t, {
    challenge: async () => {
      count++;
      return { status: 201, attempt: randomUUID() };
    },
  });
  const post = (body, headers) =>
    fetch(api + '/challenge', { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post({ factor }, { ...auth, Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await post({ factor }, { ...auth, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post({ factor, county: '48453' }, auth)).status, 400);
  assert.equal((await post({ factor }, { ...auth, 'Content-Type': 'text/plain' })).status, 400);
  assert.equal(
    (await post({ factor }, { ...auth, Cookie: '__Host-ldos_pilot=a; __Host-ldos_pilot=b' })).status,
    400,
  );
  assert.equal((await post({ factor }, auth)).status, 201);
  assert.equal(count, 1);
});

test('workspace cookies stay out of JSON and clear only after sign-out is acknowledged', async (t) => {
  const handle = randomBytes(32).toString('base64url');
  let canEnd = false;
  const { api, origin, auth } = await httpFixture(t, {
    confirm: async () => ({ status: 200, handle, expiry: Date.now() + 90000 }),
    logout: async () => ({ status: canEnd ? 200 : 503 }),
  });
  const response = await fetch(api + '/confirm', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ attempt: randomUUID(), code: '000000' }),
  });
  assert.deepEqual(await response.json(), { state: 'signed_in' });
  assert.match(
    response.headers.get('set-cookie'),
    /^__Host-ldos_pilot=.{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/,
  );
  const logout = () =>
    fetch(api + '/logout', {
      method: 'POST',
      headers: { Origin: origin, Cookie: '__Host-ldos_pilot=' + handle },
    });
  const failed = await logout();
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.has('set-cookie'), false);
  canEnd = true;
  const ended = await logout();
  assert.equal(ended.status, 200);
  assert.match(ended.headers.get('set-cookie'), /Max-Age=0$/);
});
