import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPilotCountyAccess } from '../../../server/providers/bdp-pilot-county-access.js';
import { startDisposableInvitationInbox } from '../../../server/standalone/pilot-invitation-inbox-dev.mjs';

const key = 'sb_publishable_countyfixture';
const token = ['a'.repeat(22), 'b'.repeat(22), 'c'.repeat(22)].join('.');
const reference = randomUUID(),
  actionId = randomUUID();
async function fixture(t, countyAccess) {
  const site = await startDisposableInvitationInbox({
    inbox: {},
    countyAccess,
    authOrigin: 'http://127.0.0.1:16163',
    publishableKey: key,
  });
  t.after(() => site.close());
  const origin = new URL(site.url).origin;
  const api = origin + '/api/pilot/county-access';
  const headers = {
    Authorization: 'Bearer ' + token,
    Origin: origin,
    'Content-Type': 'application/json',
  };
  return { origin, api, headers };
}

test('the county manager page and API are available only with a configured county authority', async (t) => {
  const { origin, api } = await fixture(t);
  for (const url of [origin + '/pilot/county-access', origin + '/pilot/county-access.js', api])
    assert.equal((await fetch(url)).status, 404);
});
test('county inspections resolve only structured application references and owner lookup targets', async (t) => {
  const calls = [];
  const { api, origin, headers } = await fixture(t, {
    inspect: async (...args) => {
      calls.push(args);
      return { status: 200, data: { role: 'owner' } };
    },
  });
  for (const url of ['/pilot/county-access', '/pilot/county-access.js'])
    assert.equal((await fetch(origin + url)).status, 200);
  for (const path of ['', '/members/' + reference, '/managers/' + reference]) {
    const reply = await fetch(api + path, { headers });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
  }
  assert.deepEqual(calls, [
    [token, 'role', null],
    [token, 'member', reference],
    [token, 'manager', reference],
  ]);
  assert.equal((await fetch(api)).status, 401);
  assert.equal(
    (
      await fetch(api, {
        headers: { ...headers, Cookie: '__Host-ldos_pilot=fixture' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(api + '/members/' + reference + '?subject=' + reference, {
        headers,
      })
    ).status,
    404,
  );
  assert.equal((await fetch(api + '/members/' + reference + '/48453/assign', { headers })).status, 404);
  assert.equal(calls.length, 3);
});
test('county management changes take only the target revision and operation ID from the request body', async (t) => {
  const calls = [];
  const { api, headers } = await fixture(t, {
    change: async (...args) => {
      calls.push(args);
      return { status: 200, data: { actionId, revision: '1' } };
    },
  });
  const body = { actionId, revision: '0' };
  const post = (url, data, extra = {}) =>
    fetch(api + url, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify(data),
    });
  const path = '/members/' + reference + '/48453/assign';
  assert.equal((await post(path, body, { Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await post(path, body, { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await post(path, { ...body, role: 'owner' })).status, 400);
  assert.equal((await post(path, { ...body, revision: 0 })).status, 400);
  assert.equal((await post(path, body)).status, 200);
  assert.equal((await post('/managers/' + reference + '/designate', body)).status, 200);
  assert.deepEqual(calls, [
    [token, 'assign', reference, '48453', '0', actionId],
    [token, 'designate', reference, null, '0', actionId],
  ]);
});
test('the county service rejects invalid action shapes and unauthenticated changes before using the ledger', async () => {
  let reads = 0;
  const service = createPilotCountyAccess({
    provider: {
      projectUrl: 'https://countyfixture.supabase.co',
      publishableKey: key,
      fetchImpl: async () => {
        reads++;
        return new Response(null, { status: 401 });
      },
    },
    pool: {
      query() {
        assert.fail('Invalid input must not reach the ledger');
      },
    },
  });
  for (const revision of [-1, '-1', '01', '9223372036854775808', null])
    assert.deepEqual(await service.change(token, 'assign', reference, '48453', revision, actionId), {
      status: 400,
    });
  assert.equal((await service.change(token, 'assign', reference, 48453, '0', actionId)).status, 400);
  assert.equal((await service.change(token, 'designate', reference, '48453', '0', actionId)).status, 400);
  assert.equal((await service.inspect(token, 'role', reference)).status, 400);
  assert.equal((await service.inspect(token, 'member', 'unknown')).status, 400);
  assert.equal((await service.change(null, 'assign', reference, '48453', '0', actionId)).status, 403);
  assert.equal(reads, 0);
});
