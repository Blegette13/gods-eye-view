import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bexarPublication,
  bexarQuery,
  bexarRecords,
  createBexarWorkspaceSearch,
} from '../../../server/providers/bdp-pilot-bexar-live.js';
import { startDisposableInvitationInbox } from '../../../server/standalone/pilot-invitation-inbox-dev.mjs';

const item = '72ec3aacab004c819e029669ff660c25';
const service =
  'https://services.arcgis.com/g1fRTDLeMgspWrYp/arcgis/rest/services/BCAD_Parcels/FeatureServer';
const meta = {
  id: item,
  owner: 'CoSAGIS_Opendata',
  title: 'BCAD Parcels',
  access: 'public',
  type: 'Feature Service',
  url: service,
  created: 1716355624000,
  licenseInfo:
    '<p>No restrictions on use or distribution. Bexar Appraisal District is not responsible for errors or omissions.</p>',
};
const fields = [
  { name: 'PropID', type: 'esriFieldTypeInteger' },
  { name: 'Situs', type: 'esriFieldTypeString' },
];
const feature = (PropID, Situs) => ({ attributes: { PropID, Situs } });
const id = { county: '48029', by: 'id', term: '0000123' };
const street = { county: '48029', by: 'address', term: "12 O'Connor Dr" };
const parcel = feature(123, "12 O'CONNOR DR, SAN ANTONIO, TX");
const reply = (data) => Response.json(data);
const granted = { row: { grant_revision: '1', release_version: '195cb5b2-7ca5-4d21-b13a-6564aaa79ae7' } };

test('Bexar requests name the pinned publisher and ask only for the property ID and site address', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.deepEqual(init.headers, { Accept: 'application/json' });
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.referrerPolicy, 'no-referrer');
    calls.push(new URL(url));
    return reply(calls.length === 1 ? meta : { fields, features: [parcel] });
  };
  let reads = 0;
  const search = createBexarWorkspaceSearch(async (raw, sql) => {
    assert.equal(raw, 'member');
    assert.equal(sql, 'SELECT * FROM ldos_lookup.bexar_access($1,$2,$3,$4)');
    reads++;
    return granted;
  }, fetchImpl);
  const result = await search('member', street);
  assert.equal(reads, 3);
  assert.equal(calls[0].href, 'https://www.arcgis.com/sharing/rest/content/items/' + item + '?f=json');
  assert.equal(calls[1].origin + calls[1].pathname, service + '/0/query');
  assert.deepEqual(Object.fromEntries(calls[1].searchParams), {
    f: 'json',
    where: "UPPER(Situs) = '12 O''CONNOR DR' OR UPPER(Situs) LIKE '12 O''CONNOR DR,%'",
    outFields: 'PropID,Situs',
    returnGeometry: 'false',
    orderByFields: 'PropID',
    resultRecordCount: '11',
  });
  assert.deepEqual(result, {
    status: 200,
    county: '48029',
    source: 'bexar-public',
    published: '2024-05-22',
    retrievedAt: result.retrievedAt,
    state: 'matches',
    records: [{ accountId: '123', siteAddress: parcel.attributes.Situs }],
  });
  assert.ok(Number.isFinite(Date.parse(result.retrievedAt)));
});

test('numeric BCAD IDs, full addresses, punctuation and the street boundary have exact meanings', async () => {
  assert.deepEqual(bexarQuery(id), { by: 'id', value: '123', where: 'PropID = 123' });
  assert.equal(
    bexarQuery({ ...street, term: ' 12   oak st, san antonio, tx ' }).where,
    "UPPER(Situs) = '12 OAK ST, SAN ANTONIO, TX'",
  );
  for (const term of ['0', '2147483648', '100A', '+123', '1.2', '12\n3'])
    assert.equal(bexarQuery({ ...id, term }), null);
  for (const term of ['12%', '12_', '💫', 'A'.repeat(61), '12\u0000', '\ud800'])
    assert.equal(bexarQuery({ ...street, term }), null);
  const response = (f) => async () => reply({ fields, features: [f] });
  assert.deepEqual(await bexarRecords(bexarQuery(id), response(feature(123, null))), {
    state: 'matches',
    records: [{ accountId: '123', siteAddress: null }],
  });
  await assert.rejects(bexarRecords(bexarQuery(street), response(feature(123, "12 O'CONNOR DRIVEWAY"))));
  await assert.rejects(bexarRecords(bexarQuery(id), response(feature(124, null))));
});

test('the public item must still identify the reviewed publisher, service, permission and publication date', async () => {
  assert.equal(await bexarPublication(async () => reply(meta)), '2024-05-22');
  for (const changed of [
    { id: 'another' },
    { owner: 'other' },
    { type: 'Web Map' },
    { access: 'private' },
    { url: 'https://example.org' },
    { licenseInfo: meta.licenseInfo + ' Changed conditions.' },
    { created: 0 },
  ])
    await assert.rejects(bexarPublication(async () => reply({ ...meta, ...changed })));
});

test('a complete empty reply, too many exact address matches, and a broken source stay distinct', async () => {
  const read = (data) => bexarRecords(bexarQuery(street), async () => reply(data));
  assert.deepEqual(await read({ features: [] }), { state: 'no_match' });
  assert.deepEqual(
    await read({
      fields,
      features: Array.from({ length: 11 }, (_, i) => feature(i + 1, parcel.attributes.Situs)),
      exceededTransferLimit: true,
    }),
    { state: 'refine' },
  );
  for (const bad of [
    { error: { code: 400 }, features: [] },
    { features: [], exceededTransferLimit: true },
    { fields, features: [parcel, parcel] },
    { fields, features: [{ ...parcel, geometry: {} }] },
    { fields, features: [{ attributes: { ...parcel.attributes, unrelated: 'extra' } }] },
    { fields: [fields[0]], features: [parcel] },
    { features: [parcel] },
    { fields, features: [feature(123, 'no\nstreet')] },
  ])
    await assert.rejects(read(bad));
  await assert.rejects(bexarRecords(bexarQuery(id), async () => new Response('<html>')));
  await assert.rejects(
    bexarRecords(
      bexarQuery(id),
      async () => new Response('x'.repeat(49 * 1024), { headers: { 'content-type': 'application/json' } }),
    ),
  );
});

test('an unassigned or expired member cannot contact the public source and other counties cannot use Bexar', async () => {
  const unexpected = () => assert.fail('Unexpected source request');
  for (const [evidence, status] of [
    [null, 401],
    [{ row: { grant_revision: null } }, 403],
    [{ row: { grant_revision: '1', release_version: null } }, 503],
  ]) {
    assert.deepEqual(await createBexarWorkspaceSearch(async () => evidence, unexpected)('member', id), {
      status,
    });
  }
  assert.deepEqual(
    await createBexarWorkspaceSearch(unexpected, unexpected)('member', { ...id, county: '48113' }),
    { status: 400 },
  );
});

test('a change before the county query or before delivery discards the older result', async () => {
  for (const [changed, status] of [
    [null, 401],
    [{ row: { ...granted.row, grant_revision: '3' } }, 403],
    [{ row: { ...granted.row, release_version: 'changed' } }, 503],
  ]) {
    for (const stage of [2, 3]) {
      let reads = 0,
        calls = 0;
      const fetchImpl = async () => reply(++calls === 1 ? meta : { fields, features: [parcel] });
      const result = await createBexarWorkspaceSearch(
        async () => (++reads === stage ? changed : granted),
        fetchImpl,
      )('member', id);
      assert.deepEqual(result, { status });
      assert.equal(calls, stage - 1);
    }
  }
});

test('the live route uses the workspace cookie and the strict search body', async (t) => {
  const app = await startDisposableInvitationInbox({
    inbox: {},
    workspace: {
      searchBexar: async (raw, body) => {
        assert.equal(raw, 'a'.repeat(43));
        assert.deepEqual(body, street);
        return { status: 200, state: 'no_match' };
      },
    },
    authOrigin: 'http://127.0.0.1:14931',
    publishableKey: 'sb_publishable_bexarfixture',
  });
  t.after(() => app.close());
  const origin = new URL(app.url).origin;
  const send = (body, headers = {}) =>
    fetch(origin + '/api/pilot/workspace/search-bexar', {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: '__Host-ldos_pilot=' + 'a'.repeat(43),
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  assert.equal((await send(street, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await send(street, { Cookie: '' })).status, 401);
  assert.equal((await send(street, { Authorization: 'Bearer other' })).status, 400);
  assert.equal((await send({ ...street, provider: 'other' })).status, 400);
  const res = await send(street);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});
