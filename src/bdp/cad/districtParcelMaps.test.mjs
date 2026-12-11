import test from 'node:test';
import assert from 'node:assert/strict';
import { brewsterCadAdapter, elPasoCadAdapter } from './districtParcelMaps.js';

const ring = [
  [-106.49, 31.76],
  [-106.489, 31.76],
  [-106.49, 31.761],
  [-106.49, 31.76],
];
const sample = {
  type: 'Feature',
  properties: {
    ObjectID_1: 12,
    prop_id: 641186,
    geo_id: 'E38099900100200',
    legal_acreage: 1.4504,
    situs_num: '300',
    situs_street_prefx: 'N',
    situs_street: 'CAMPBELL',
    situs_city: 'EL PASO',
    situs_state: 'TX',
    situs_zip: '79901',
    land_val: 450000,
  },
  geometry: { type: 'Polygon', coordinates: [ring] },
};

test('district fields map property and geographic IDs, acreage and address, separately from asking price', async (t) => {
  let query;
  t.mock.method(globalThis, 'fetch', async (url) => {
    query = new URL(url);
    return Response.json({ type: 'FeatureCollection', features: [sample] });
  });
  const parcel = await elPasoCadAdapter.fetchParcel('641186');
  assert.match(query.hostname, /^utility\.arcgis\.com$/);
  assert.equal(query.searchParams.get('orderByFields'), 'ObjectID_1');
  assert.equal(parcel.parcelId, '641186');
  assert.equal(parcel.countyFips, '48141');
  assert.equal(parcel.acquisition.askingPrice, null);
  assert.equal(parcel.valuation.landValue, 450000);
  assert.equal(parcel.property.situsAddress, '300 N CAMPBELL EL PASO TX 79901');
  assert.equal(parcel.property.acres, 1.4504);
  assert.deepEqual(parcel.property.geometry, sample.geometry);
  assert.equal(
    (await elPasoCadAdapter.fetchParcel('e38099900100200')).parcelId,
    parcel.parcelId,
  );
  assert.equal(query.searchParams.get('where'), "geo_id = 'E38099900100200'");
  assert.equal(elPasoCadAdapter.discovery.oid, 'ObjectID_1');
  assert.equal(elPasoCadAdapter.discovery.acres, 'legal_acreage');
});

test('rural query preserves leading zeroes and uses a bounded spatial request with an explicit source limit', async (t) => {
  let query;
  const geoId = '000123456789000001';
  const rural = {
    ...sample,
    properties: {
      ...sample.properties,
      prop_id: 27113,
      geo_id: geoId,
      legal_acreage: null,
    },
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    query = new URL(url);
    return Response.json({ type: 'FeatureCollection', features: [rural] });
  });
  const p = await brewsterCadAdapter.fetchParcel(geoId);
  assert.equal(p.county, 'Brewster');
  assert.equal(p.property.acres, null);
  assert.equal(query.searchParams.get('where'), "geo_id = '" + geoId + "'");
  await brewsterCadAdapter.fetchParcelsInBounds(
    { west: -103.58, south: 29.31, east: -103.57, north: 29.32 },
    { limit: 10 },
  );
  assert.equal(
    query.searchParams.get('geometry'),
    '-103.58,29.31,-103.57,29.32',
  );
  assert.equal(query.searchParams.get('resultRecordCount'), '11');
  await brewsterCadAdapter.fetchParcelsByOwner("O'Brien");
  assert.match(query.searchParams.get('where'), /O''BRIEN/);
  await assert.rejects(brewsterCadAdapter.fetchParcel('bad?'), /Invalid/);
});

test('a missing parcel is distinct from a truncated, ambiguous or failed district response', async (t) => {
  let response = { type: 'FeatureCollection', features: [] };
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  assert.equal(await elPasoCadAdapter.fetchParcel('1'), null);
  response = {
    type: 'FeatureCollection',
    features: [sample],
    exceededTransferLimit: true,
  };
  await assert.rejects(elPasoCadAdapter.fetchParcel('1'), /exceeds/);
  response = { type: 'FeatureCollection', features: [sample, sample] };
  await assert.rejects(elPasoCadAdapter.fetchParcel('1'), /ambiguous/);
  response = { error: { message: 'Source unavailable' } };
  await assert.rejects(elPasoCadAdapter.fetchParcel('1'), /invalid response/);
});
