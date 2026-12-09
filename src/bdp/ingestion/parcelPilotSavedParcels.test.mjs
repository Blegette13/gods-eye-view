import assert from 'node:assert/strict';
import test from 'node:test';
import { createSavedParcelOperations } from '../../../server/providers/bdp-pilot-saved-parcels.js';
import { startDisposableInvitationInbox } from '../../../server/standalone/pilot-invitation-inbox-dev.mjs';

const county = '48029';
const parcel = { county, accountId: '109766' };
const access = { grant: '3', release: '195cb5b2-7ca5-4d21-b13a-6564aaa79ae7' };
const unexpected = () => assert.fail('Unexpected read or write');

test('saving a BCAD reference requires a fresh exact match and binds the write to the accepted release and grant', async () => {
  const calls = [];
  const ops = createSavedParcelOperations(
    async (raw, sql, args) => {
      assert.match(sql, /personal_bexar_parcels/);
      calls.push([raw, ...args]);
      return { row: { outcome: 'ok' } };
    },
    async (raw, input, consume) => {
      assert.equal(raw, 'cookie');
      assert.deepEqual(input, { county, by: 'id', term: parcel.accountId });
      return consume(
        { state: 'matches', records: [{ accountId: parcel.accountId, siteAddress: 'CURRENT STREET' }] },
        access,
      );
    },
  );
  assert.deepEqual(await ops.saveParcel('cookie', parcel), { status: 200 });
  assert.deepEqual(calls, [['cookie', 'save', 109766, access.grant, access.release]]);
});

test('a missing, changed, or incomplete source result never saves a parcel', async () => {
  for (const [report, status] of [
    [{ state: 'no_match' }, 404],
    [{ state: 'refine' }, 503],
    [{ state: 'matches', records: [{ accountId: '109765' }] }, 503],
    [{ state: 'matches', records: [parcel, parcel] }, 503],
  ]) {
    const ops = createSavedParcelOperations(unexpected, (raw, input, consume) => consume(report, access));
    assert.deepEqual(await ops.saveParcel('cookie', parcel), { status });
  }
  for (const status of [401, 403, 503]) {
    const ops = createSavedParcelOperations(unexpected, () => ({ status }));
    assert.deepEqual(await ops.saveParcel('cookie', parcel), { status });
  }
});

test('shortlist routes accept only the enabled county and canonical BCAD property IDs', async () => {
  const ops = createSavedParcelOperations(unexpected, unexpected);
  for (const body of [
    { ...parcel, county: '48113' },
    { ...parcel, accountId: '00041' },
    { ...parcel, accountId: '0' },
    { ...parcel, accountId: '2147483648' },
    { ...parcel, accountId: 123 },
    { ...parcel, accountId: '1 ' },
  ]) {
    assert.deepEqual(await ops.saveParcel('cookie', body), { status: 400 });
    assert.deepEqual(await ops.removeParcel('cookie', body), { status: 400 });
    assert.deepEqual(await ops.listSaved('cookie', { county: body.county, after: body.accountId }), {
      status: 400,
    });
  }
});

test('shortlist pages contain only ordered IDs and continue after the last displayed ID', async () => {
  const list = (after, ids) =>
    createSavedParcelOperations(async (raw, sql, args) => {
      assert.deepEqual(args, ['list', Number(after), null, null]);
      return { row: { outcome: 'ok', ids } };
    }, unexpected).listSaved('cookie', { county, after });
  const ids = Array.from({ length: 21 }, (_, i) => i + 1);
  assert.deepEqual(await list('', []), { status: 200, county, accountIds: [], next: null });
  assert.deepEqual(await list('', ids), {
    status: 200,
    county,
    accountIds: ids.slice(0, 20).map(String),
    next: '20',
  });
  assert.deepEqual(await list('20', [21]), { status: 200, county, accountIds: ['21'], next: null });
  for (const wrong of [[20], [21, 21], [25, 22], [2147483648], ['21'], [...ids, 22]]) {
    assert.deepEqual(await list('20', wrong), { status: 503 });
  }
});

test('each shortlist operation checks the authenticated account and current source release', async () => {
  for (const [member, status] of [
    [null, 401],
    [{ row: { outcome: 'denied' } }, 403],
    [{ row: { outcome: 'unavailable' } }, 503],
  ]) {
    const ops = createSavedParcelOperations(
      async () => member,
      (raw, input, consume) => consume({ state: 'matches', records: [parcel] }, access),
    );
    for (const operation of [
      ops.listSaved('cookie', { county, after: '' }),
      ops.saveParcel('cookie', parcel),
      ops.removeParcel('cookie', parcel),
    ]) {
      assert.deepEqual(await operation, { status });
    }
  }
});

test('only cookie-backed same-origin shortlist operations accept the member’s chosen parcel', async (t) => {
  const workspace = { listSaved: () => ({ status: 200, county, accountIds: [], next: null }) };
  const app = await startDisposableInvitationInbox({
    inbox: {},
    workspace,
    authOrigin: 'http://127.0.0.1:14932',
    publishableKey: 'sb_publishable_savedfixture',
  });
  t.after(() => app.close());
  const origin = new URL(app.url).origin;
  const call = (op, body, headers = {}) =>
    fetch(origin + '/api/pilot/workspace/' + op, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: '__Host-ldos_pilot=fixture',
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const page = { county, after: '' };
  assert.equal((await call('save-parcel', parcel)).status, 404);
  assert.equal((await call('list-saved', page, { Cookie: '' })).status, 401);
  assert.equal((await call('list-saved', page, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await call('list-saved', { ...page, subject: 'another' })).status, 400);
  assert.equal((await call('list-saved', page, { Authorization: 'Bearer other' })).status, 400);
  const response = await call('list-saved', page);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { county, accountIds: [], next: null });
});
