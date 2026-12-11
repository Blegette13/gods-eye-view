import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countyRecordSnapshot,
  parcelFromCountyRecord,
} from './countyRecord.js';
import { createAcquisitionSession, normalizeLandCriteria } from './session.js';
import {
  appraisalDirectoryUrl,
  hasParcelMap,
} from '../config/texasCounties.js';
import { parseBdpLandSearch } from '../ui/landSearch.js';

const record = {
  county: 'Presidio',
  parcelId: '00002-A',
  reference: 'CAD map extract 12',
  checkedOn: '2026-12-10',
};
const geometry = {
  type: 'Polygon',
  coordinates: [
    [
      [-104.022, 30.31],
      [-104.021, 30.31],
      [-104.021, 30.311],
      [-104.022, 30.31],
    ],
  ],
};
const feature = {
  type: 'Feature',
  properties: { countyFips: '48377', parcelId: '00002-A' },
  geometry,
};

test('a rural county can be selected or named in search, with its own district directory', () => {
  assert.equal(
    normalizeLandCriteria({ county: 'Presidio' }).county,
    'Presidio',
  );
  assert.equal(hasParcelMap('Presidio'), false);
  assert.equal(hasParcelMap('Brewster'), true);
  assert.equal(parseBdpLandSearch('el paso parcel: 641186').county, 'El Paso');
  assert.equal(
    parseBdpLandSearch('Tom Green account: 00002-A').county,
    'Tom Green',
  );
  assert.equal(
    parseBdpLandSearch('parcel: 00002-A', 'Presidio').county,
    'Presidio',
  );
  assert.match(appraisalDirectoryUrl('El Paso'), /\/elpaso\.php$/);
  assert.match(appraisalDirectoryUrl('DeWitt'), /\/dewitt\.php$/);
  assert.match(appraisalDirectoryUrl('Dimmit'), /\/dimmitt\.php$/);
});

test('county evidence retains the original ID and URL or document, and missing price, acreage and geometry stay unknown', () => {
  const saved = countyRecordSnapshot(record);
  assert.equal(saved.key, 'Presidio:00002-A');
  assert.equal(saved.countyFips, '48377');
  assert.equal(saved.countyRecord.reference, record.reference);
  assert.equal(saved.recordCurrency, 'unverified');
  assert.equal(saved.acresReported, null);
  assert.equal(saved.countyRecord.geometry, null);
  const parcel = parcelFromCountyRecord(saved);
  assert.equal(parcel.property.geometry, null);
  assert.equal(parcel.acquisition.askingPrice, null);
  assert.ok(!saved.memberBoardPath);
  for (const change of [
    { county: 'Atlantis' },
    { parcelId: '' },
    { reference: '' },
    { acres: -1 },
    { checkedOn: '2026-02-31' },
  ])
    assert.throws(() => countyRecordSnapshot({ ...record, ...change }));
});

test('attach one bounded WGS84 parcel polygon with matching identity, including multipolygons', () => {
  const uploaded = countyRecordSnapshot({
    ...record,
    acres: '2',
    geometry: { type: 'FeatureCollection', features: [feature] },
  });
  assert.deepEqual(
    parcelFromCountyRecord(uploaded).property.geometry,
    geometry,
  );
  assert.equal(uploaded.acresReported, 2);
  const multi = { type: 'MultiPolygon', coordinates: [geometry.coordinates] };
  assert.deepEqual(
    countyRecordSnapshot({ ...record, geometry: multi }).countyRecord.geometry,
    multi,
  );
  const wrong = [
    { type: 'FeatureCollection', features: [feature, feature] },
    { ...feature, properties: { countyFips: '48141' } },
    { ...feature, properties: { parcelId: 'different' } },
    { ...feature, crs: { properties: { name: 'EPSG:3857' } } },
    { type: 'Point', coordinates: [-104, 30] },
    {
      type: 'Polygon',
      coordinates: [
        [
          [-98, 30],
          [-97.999, 30],
          [-98, 30.001],
          [-98, 30],
        ],
      ],
    },
    {
      type: 'Polygon',
      coordinates: [
        [
          [-104, 30],
          [-104, 30],
          [-104, 30],
          [-104, 30],
        ],
      ],
    },
    {
      type: 'Polygon',
      coordinates: [
        [
          ['-104', 30],
          [-104.2, 30],
          [-104.1, 30.1],
          ['-104', 30],
        ],
      ],
    },
  ];
  for (const boundary of wrong)
    assert.throws(() =>
      countyRecordSnapshot({ ...record, geometry: boundary }),
    );
});

test('rural work and multi-county packets survive a tab reload, reopening a duplicate preserves its evidence', () => {
  let json;
  const storage = {
    getItem: () => json,
    setItem: (_key, value) => {
      json = value;
    },
  };
  const board = createAcquisitionSession(storage);
  const a = board.saveCountyRecord({ ...record, geometry: feature });
  const b = board.saveCountyRecord({ ...record, county: 'Jeff Davis' });
  board.addNote(a.key, 'Verify the easement.');
  board.move(a.key, 'Due Diligence');
  const packet = board.savePacket({
    name: 'West Texas tracts',
    budget: '90000',
    members: [a.key, b.key],
  });
  const dup = board.saveCountyRecord({ ...record, reference: 'Other lookup' });
  assert.deepEqual(dup.countyRecord.geometry, geometry);
  assert.equal(dup.countyRecord.reference, record.reference);
  const restored = createAcquisitionSession(storage);
  assert.equal(restored.packets()[0].id, packet.id);
  assert.deepEqual(restored.packets()[0].members, [a.key, b.key]);
  const edited = restored.saveCountyRecord(
    { ...record, reference: 'Updated county reference', geometry: null },
    a.key,
  );
  assert.equal(edited.notes[0].text, 'Verify the easement.');
  assert.equal(edited.stage, 'Due Diligence');
  assert.equal(edited.countyRecord.geometry, null);
  assert.throws(() =>
    restored.saveCountyRecord({ ...record, county: 'El Paso' }, a.key),
  );
});

test('a later district lookup upgrades a manual entry without losing local work or granting a member-board link', () => {
  const board = createAcquisitionSession();
  const row = board.saveCountyRecord({
    ...record,
    county: 'El Paso',
    parcelId: '641186',
  });
  board.addNote(row.key, 'Confirm survey.');
  const mapped = board.add({
    county: 'El Paso',
    countyFips: '48141',
    parcelId: '641186',
    source: { provider: 'El Paso Central Appraisal District' },
    property: { acres: 1.4504 },
  });
  assert.equal(mapped.notes[0].text, 'Confirm survey.');
  assert.equal(mapped.acresReported, 1.4504);
  assert.equal(mapped.countyRecord, undefined);
  assert.equal(mapped.originalCountyRecord.reference, record.reference);
  assert.ok(!mapped.memberBoardPath);
  assert.equal(
    board.saveCountyRecord({
      ...record,
      county: 'El Paso',
      parcelId: '641186',
    }),
    mapped,
  );
  assert.equal(board.all().length, 1);
});
