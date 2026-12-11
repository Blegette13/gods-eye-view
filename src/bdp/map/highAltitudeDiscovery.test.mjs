import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTravisDiscoveryUrl, buildCountyDiscoveryUrl, fetchHighAltitudeDiscovery,
  HIGH_ALTITUDE_DISCOVERY_COUNTIES, COUNTY_SAMPLE_LIMIT,
} from './highAltitudeDiscovery.js';
import { normalizeLandCriteria } from '../acquisition/session.js';

const criteria = normalizeLandCriteria({
  county: 'Travis', radiusMiles: 25, acresMin: 10, acresMax: 60,
  purpose: 'Residential development', budgetMax: 600000,
});
const center = { lat: 30.245, lon: -97.755 };

test('high-altitude source query is independent of camera and has bounded server-side filters', () => {
  const url = new URL(buildTravisDiscoveryUrl(criteria, center));
  assert.equal(url.searchParams.get('f'), 'geojson');
  assert.equal(url.searchParams.get('resultRecordCount'), String(COUNTY_SAMPLE_LIMIT + 1));
  assert.equal(url.searchParams.get('resultOffset'), '0');
  assert.equal(new URL(buildTravisDiscoveryUrl(criteria, center, COUNTY_SAMPLE_LIMIT, 80)).searchParams.get('resultOffset'), '80');
  assert.throws(() => buildTravisDiscoveryUrl(criteria, center, COUNTY_SAMPLE_LIMIT, 401));
  assert.match(url.searchParams.get('where'), /tcad_acres >= 10/);
  assert.match(url.searchParams.get('where'), /tcad_acres <= 60/);
  assert.equal(url.searchParams.get('geometryType'), 'esriGeometryEnvelope');
  assert.equal(url.searchParams.get('inSR'), '4326');
  assert.ok(url.searchParams.get('geometry').split(',').length === 4);
  assert.deepEqual([...HIGH_ALTITUDE_DISCOVERY_COUNTIES].sort(), ['Bexar', 'Brewster', 'Dallas', 'El Paso', 'Harris', 'Hays', 'Travis', 'Williamson']);
  assert.throws(() => buildTravisDiscoveryUrl(criteria, center, 1000));
  assert.throws(() => buildTravisDiscoveryUrl(criteria, null));
});

test('invalid county and malformed source do not become fabricated matches', async () => {
  const unsupported = await fetchHighAltitudeDiscovery({ criteria: { county: 'Presidio', acresMin: 10 } });
  assert.equal(unsupported.state, 'unsupported');
  assert.equal(unsupported.results.length, 0);
  await assert.rejects(fetchHighAltitudeDiscovery({
    criteria, center, fetcher: async () => ({ok: true, json: async () => ({ error: { code: 498 } })}),
  }), /invalid GeoJSON/);
});

test('a real unambiguous sampled source record yields a provisional zoom-independent candidate', async () => {
  const feature = {
    type: 'Feature',
    properties: {
      OBJECTID: 123, PROP_ID: 302959,
      tcad_acres: 20, situs_address: 'Annie Street Austin TX 78704',
      py_owner_name: 'SOURCE NAME', market_value: 360000,
    },
    geometry: { type: 'Polygon', coordinates: [[
      [-97.76, 30.24], [-97.75, 30.24],
      [-97.75, 30.25], [-97.76, 30.24],
    ]] },
  };
  const result = await fetchHighAltitudeDiscovery({
    criteria, center,
    fetcher: async () => ({
      ok: true, json: async () => ({ type: 'FeatureCollection', features: [feature] }),
    }),
  });
  assert.equal(result.state, 'sample');
  assert.equal(result.complete, false, 'do not imply full county coverage');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].parcelId, '302959');
  assert.equal(result.results[0].acresReported, 20);
  assert.match(result.message, /not (?:an )?exhaustive/i);
});


test('Williamson applies numeric acreage to its text field, checks radius and preserves exact parcel IDs', async () => {
  const search = normalizeLandCriteria({ county: 'Williamson', radiusMiles: 10,
    purpose: 'Residential development', budgetMax: 700000, acresMin: 1, acresMax: 5 });
  const here = { lat: 30.67, lon: -97.6 };
  const url = new URL(buildCountyDiscoveryUrl(search, here));
  assert.match(url.searchParams.get('where'), /CAST\(Acres AS FLOAT\) >= 1 AND CAST\(Acres AS FLOAT\) <= 5/);
  const feature = (id, acres, lon) => ({
    properties: { PropertyID: id, Acres: acres },
    geometry: { type: 'Polygon', coordinates: [[[lon,30.67],[lon+0.001,30.67],[lon,30.671],[lon,30.67]]] },
  });
  const features = [feature('0012','2.10',-97.6), feature('0013','12',-97.6), feature('0014','3',-99)];
  const page = await fetchHighAltitudeDiscovery({ criteria: search, center: here,
    fetcher: async () => ({ ok: true, json: async () => ({ type: 'FeatureCollection', features }) }) });
  assert.deepEqual(page.results.map(r => [r.parcelId,r.acresReported,r.confirmedCriteria]), [['0012',2.1,['Acreage (source reported)']]]);
  const geoOnly = await fetchHighAltitudeDiscovery({ criteria: normalizeLandCriteria({ county: 'Williamson', budgetMax: 700000 }),
    fetcher: async () => ({ ok: true, json: async () => ({ type: 'FeatureCollection', features: [features[0]] }) }) });
  assert.equal(geoOnly.geographyOnly, true);
  assert.deepEqual(geoOnly.results[0].confirmedCriteria, []);
});

test('Bexar samples the center and surrounding areas with independent bounded cursors', async () => {
  const search = normalizeLandCriteria({ county: 'Bexar', radiusMiles: 50, acresMin: 5, acresMax: 15 });
  const point = { lat: 29.45, lon: -98.52 };
  const countyBounds = { west: -98.72, east: -98.32, south: 29.25, north: 29.65 };
  const areas = new Map(), calls = [];
  let requestsInFlight = 0, peak = 0;
  async function source(url) {
    const qs = new URL(url).searchParams;
    const area = qs.get('geometry');
    if (!areas.has(area)) areas.set(area, areas.size);
    const i = areas.get(area);
    const start = Number(qs.get('resultOffset')), requested = Number(qs.get('resultRecordCount'));
    calls.push({ i, start, requested });
    peak = Math.max(peak, ++requestsInFlight);
    await new Promise(resolve => setImmediate(resolve));
    requestsInFlight--;
    const [w, s, e, n] = area.split(',').map(Number);
    const lon = (w + e) / 2, lat = (s + n) / 2;
    const features = Array.from({ length: i === 1 ? 0 : i === 2 ? 1 : 8 }, (_, row) => ({
      properties: { PropID: String(row === 0 && (i === 0 || i === 3) ? 777 : 1000 + i * 10 + row), Acres: 9 },
      geometry: { type: 'Polygon', coordinates: [[[lon,lat],[lon+.001,lat],[lon,lat+.001],[lon,lat]]] },
    })).slice(start, start + requested);
    return { ok: true, json: async () => ({ type: 'FeatureCollection', features }) };
  }
  const opts = { criteria: search, center: point, countyBounds, limit: 18, fetcher: source };
  const first = await fetchHighAltitudeDiscovery(opts);
  assert.equal(areas.size, 9);
  assert.ok(peak <= 3);
  assert.equal(first.sampled, 15);
  assert.equal(first.results.length, 14, 'a parcel straddling two sample areas uses one pin');
  assert.equal(first.cursor[1], null);
  assert.equal(first.cursor[2], null);
  assert.equal(first.cursor[0], 2);
  const central = first.results.find(r => r.parcelId === '777');
  assert.ok(Math.abs(central.point.lon - point.lon) < .01);
  const priorCalls = calls.length;
  const next = await fetchHighAltitudeDiscovery({ ...opts, offset: first.sampled, cursor: first.cursor });
  assert.ok(next.results.length);
  assert.ok(calls.slice(priorCalls).every(call => call.start === 2 && ![1,2].includes(call.i)));
  assert.ok(calls.slice(priorCalls).reduce((sum, c) => sum + c.requested - 1, 0) <= opts.limit);
  assert.ok(!next.results.some(r => first.results.some(p => p.parcelId === r.parcelId)));
  const mostlyExhausted = first.cursor.map((_, i) => i === 1 || i === 3 ? 0 : null);
  const empty = await fetchHighAltitudeDiscovery({ ...opts, limit: 1, cursor: mostlyExhausted, offset: 16 });
  assert.equal(empty.sampled, 0);
  assert.equal(empty.moreAvailable, true, 'an empty area cannot exhaust an unqueried area');
  assert.equal(empty.cursor[1], null);
  const fresh = await fetchHighAltitudeDiscovery({ ...opts, limit: 1, cursor: empty.cursor, offset: 16 });
  assert.equal(fresh.results.length, 1);
  const tail = await fetchHighAltitudeDiscovery({ ...opts, offset: 319, cursor: first.cursor });
  assert.equal(tail.sampled, 1);
  assert.equal(tail.moreAvailable, false);
  await assert.rejects(fetchHighAltitudeDiscovery({ ...opts, fetcher: async () => ({ ok: false, status: 503 }) }), /503/);
});

test('Dallas filters the explicit DCAD acreage numerically for every result and keeps its account ID', async () => {
  const criteria = normalizeLandCriteria({ county: 'Dallas', acresMin: 5, acresMax: 15, zip: '75201', budgetMax: 100000000 });
  const feature = (id, desc) => ({ properties: { PARCELID: id, SITEADDRESS: 'TEST ST DALLAS TX 75201', PRPRTYDSCRP: desc },
    geometry: { type: 'Polygon', coordinates: [[[-96.8,32.77],[-96.801,32.77],[-96.8,32.771],[-96.8,32.77]]] } });
  const features = [feature('000A01','BLK 2 LT 9 ACS 5.2'), feature('000002','TR 7 ACS 50.28'),
    feature('000003','BLK 10'), feature('000004','TR 1 ACS 15.001'), feature('000005','TR 6 ACS 015')];
  const query = new URL(buildCountyDiscoveryUrl(criteria, null)).searchParams;
  assert.match(query.get('where'), /STATEDAREA IS NOT NULL OR UPPER\(PRPRTYDSCRP\) LIKE/);
  assert.match(query.get('outFields'), /PRPRTYDSCRP/);
  const page = await fetchHighAltitudeDiscovery({ criteria, fetcher: async () => ({ ok: true,
    json: async () => ({ type: 'FeatureCollection', features }) }) });
  assert.deepEqual(page.results.map(r => [r.parcelId,r.acresReported]), [['000A01',5.2],['000005',15]]);
  assert.equal(page.moreAvailable, false);
});
