import assert from 'node:assert/strict';
import test from 'node:test';
import { createPilotParcelSearch } from '../../../server/providers/bdp-pilot-parcel-search.js';
import { startDisposableInvitationInbox } from '../../../server/standalone/pilot-invitation-inbox-dev.mjs';
import { districtSearchUrl } from '../../../server/standalone/pilot-inbox/workspace-parcels.js';
import { PILOT_COUNTIES } from '../acquisition/session.js';

const query = { county: '48113', by: 'id', term: '00041' };
const handle = 'a'.repeat(43);

test('an exact parcel search preserves leading zeros and returns only the approved sample fields', async () => {
  const search = createPilotParcelSearch(async (session, sql, values) => {
    assert.equal(session, handle);
    assert.equal(sql, 'SELECT * FROM ldos_lookup.find_parcels($1,$2,$3,$4,$5,$6,$7)');
    assert.deepEqual(values, ['48113', 'id', '00041']);
    return {
      row: { outcome: 'matches', records: [{ accountId: '00041', siteAddress: null, unused: 'omit' }] },
    };
  });
  assert.deepEqual(await search(handle, { ...query, term: ' 00041 ' }), {
    status: 200,
    state: 'matches',
    county: '48113',
    source: 'sample',
    records: [{ accountId: '00041', siteAddress: null }],
  });
});

test('unsupported search modes, invalid county codes and malformed or oversized terms do not reach the ledger', async () => {
  const search = createPilotParcelSearch(() => assert.fail('Unexpected database call'));
  for (const input of [
    { ...query, county: '48113\n' },
    { ...query, county: '12001' },
    { ...query, by: 'owner' },
    { ...query, term: 41 },
    { ...query, term: ' ' },
    { ...query, term: 'A'.repeat(81) },
    { ...query, term: 'A B' },
    { ...query, by: 'address', term: 'x' },
    { ...query, by: 'address', term: 'x'.repeat(121) },
    { ...query, by: 'address', term: 'West\u0000Road' },
    { ...query, by: 'address', term: 'w\ud800' },
    { ...query, by: 'address', term: '💠' },
  ])
    assert.deepEqual(await search(handle, input), { status: 400 });
});

test('a revoked county, missing session, absent match, unavailable catalog and ambiguous address stay distinct', async () => {
  const run = (row) => createPilotParcelSearch(async () => row && { row })(handle, query);
  assert.deepEqual(await run(null), { status: 401 });
  assert.deepEqual(await run({ outcome: 'denied', records: null }), { status: 403 });
  for (const state of ['no_match', 'refine', 'unavailable'])
    assert.deepEqual(await run({ outcome: state, records: null }), {
      status: 200,
      state,
      county: '48113',
      source: 'sample',
    });
  assert.deepEqual(await run({ outcome: 'no_match', records: [] }), { status: 503 });
});

test('invalid, mismatched, duplicate or excessive sample results cannot become a parcel match', async () => {
  const item = { accountId: '00041', siteAddress: '12 Sample Road' };
  for (const records of [
    null,
    [],
    [null],
    [{ ...item, accountId: '41' }],
    [item, item],
    Array(11).fill(item),
    [{ ...item, siteAddress: '' }],
    [{ ...item, siteAddress: 'wrong\naddress' }],
    [{ ...item, siteAddress: 's'.repeat(121) }],
  ]) {
    const search = createPilotParcelSearch(async () => ({ row: { outcome: 'matches', records } }));
    assert.deepEqual(await search(handle, query), { status: 503 });
  }
});

test('the official lookup sites cover the existing six pilot counties and Dallas opens the matching search form', () => {
  const expected = {
    48029: 'https://hgo.harrisgovern.com/bexar/property/search',
    48113: 'https://www.dallascad.org/SearchAcct.aspx',
    48201: 'https://hcad.org/quicksearch',
    48209: 'https://esearch.hayscad.com/',
    48453: 'https://travis.prodigycad.com/property-search',
    48491: 'https://search.wcad.org/',
  };
  assert.deepEqual(PILOT_COUNTIES.map((c) => c.fips).sort(), Object.keys(expected).sort());
  for (const [county, url] of Object.entries(expected)) assert.equal(districtSearchUrl(county, 'id'), url);
  assert.equal(districtSearchUrl('48113', 'address'), 'https://www.dallascad.org/SearchAddr.aspx');
  assert.equal(districtSearchUrl('48001', 'address'), null);
});

async function host(t, workspace) {
  const app = await startDisposableInvitationInbox({
    inbox: {},
    workspace,
    authOrigin: 'http://127.0.0.1:16163',
    publishableKey: 'sb_publishable_parcelfixture',
  });
  t.after(() => app.close());
  const origin = new URL(app.url).origin;
  const headers = {
    Origin: origin,
    Cookie: '__Host-ldos_pilot=' + handle,
    'Content-Type': 'application/json',
  };
  const url = origin + '/api/pilot/workspace/search';
  const post = (data, extra = {}) =>
    fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) });
  return { origin, post, url };
}

test('pilot parcel HTTP searches use the member cookie, same origin and an exact, bounded request body', async (t) => {
  const calls = [];
  const { post, url } = await host(t, {
    async search(raw, body) {
      calls.push({ raw, body });
      return { status: 200, state: 'no_match' };
    },
  });
  assert.equal((await post(query, { Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await post(query, { Cookie: '' })).status, 401);
  assert.equal((await post(query, { Authorization: 'Bearer pretend' })).status, 400);
  assert.equal((await post({ ...query, subject: 'other' })).status, 400);
  assert.equal((await post(query, { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await post({ ...query, term: 'Z'.repeat(1030) })).status, 400);
  const utf8 = Buffer.from(JSON.stringify({ ...query, term: 'Q' }));
  utf8[utf8.indexOf(81)] = 255;
  assert.equal(
    (
      await fetch(url, {
        method: 'POST',
        headers: {
          Origin: new URL(url).origin,
          Cookie: '__Host-ldos_pilot=' + handle,
          'Content-Type': 'application/json',
        },
        body: utf8,
      })
    ).status,
    400,
  );
  assert.equal((await fetch(url)).status, 404);
  const address = { ...query, by: 'address', term: '界'.repeat(100) };
  const reply = await post(address);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.deepEqual(calls, [{ raw: handle, body: address }]);
});

test('a workspace with parcel lookup disabled retains its existing routes and rejects searches', async (t) => {
  const { origin, post } = await host(t, {});
  assert.equal((await fetch(origin + '/pilot/workspace')).status, 200);
  assert.equal((await post(query)).status, 404);
});
