import test from 'node:test';
import assert from 'node:assert/strict';
import {
  caseMetrics,
  packetMetrics,
  screenFindings,
  validateSection,
} from './casework.js';
import { createAcquisitionSession } from './session.js';
import { validProjectRequest } from '../../../server/providers/bdp-project-boards.js';
import { randomUUID } from 'node:crypto';

const sale = {
  status: 'Owner open to an offer',
  askingPrice: '150000',
  source: 'Seller correspondence',
  asOf: '2026-12-10',
};
const costs = {
  basis: 'Reported asking price',
  acres: '',
  acreSource: '',
  closingCosts: '1000',
  dueDiligenceCosts: '2000',
  siteWorkCosts: '0',
  holdingCosts: '0',
  dispositionCosts: '0',
};
const terms = {
  phase: 'Under Contract',
  offer: '130000',
  counter: '',
  contract: '140000',
  deposit: '3000',
  signed: '2026-12-07',
  optionEnd: '2026-12-30',
  closing: '2027-02-01',
  conditions: 'Survey review',
};
const comps = [
  {
    name: 'Tract A',
    type: 'Rural',
    acres: '2',
    price: '20000',
    date: '2026-04-10',
    reference: 'First sale record',
  },
  {
    name: 'Tract B',
    type: 'Rural',
    acres: '8',
    price: '120000',
    date: '2026-05-15',
    reference: 'Second sale record',
  },
];
test('deal estimate weights comparable acreage and credits earnest money only through the purchase basis', () => {
  const entry = { acresReported: 5, work: { sale, terms, costs, comps } };
  assert.deepEqual(caseMetrics(entry), {
    acres: 5,
    price: 150000,
    total: 153000,
    perAcre: 30600,
    rate: 14000,
    estimate: 70000,
    missingCosts: [],
  });
  const second = {
    ...entry,
    acresReported: 10,
    work: {
      ...entry.work,
      costs: { ...costs, basis: 'Agreed contract price' },
    },
  };
  assert.deepEqual(packetMetrics([entry, second], '280000'), {
    acres: 15,
    price: 290000,
    total: 296000,
    perAcre: 296000 / 15,
    estimate: 210000,
    balance: -16000,
  });
  assert.equal(
    packetMetrics([entry, { acresReported: 0, work: {} }], '300000').total,
    null,
  );
  assert.equal(
    packetMetrics([entry, { acresReported: 0, work: {} }], '300000').acres,
    null,
  );
  assert.equal(packetMetrics([entry], '').balance, null);
  assert.equal(
    caseMetrics({
      ...entry,
      work: { ...entry.work, costs: { ...costs, holdingCosts: '' } },
    }).total,
    null,
  );
  assert.equal(caseMetrics({ acresReported: 10, work: {} }).estimate, null);
});
test('site criteria retain incomplete GIS evidence and record a dated, sourced survey review', () => {
  const entry = { acresReported: 3 };
  const work = {
    sale,
    screen: {
      minAcres: '2',
      maxAcres: '4',
      budget: '100000',
      floodMax: '5',
      pipelines: 'Flag mapped crossings',
      survey: 'Require reviewed survey',
    },
  };
  assert.deepEqual(
    screenFindings(work, null, entry).map((r) => r[1]),
    [
      'Within range',
      'Above purchase budget',
      'Unknown',
      'Unknown',
      'Survey review outstanding',
    ],
  );
  assert.deepEqual(
    screenFindings(
      work,
      {
        evidence: {
          flood: { mapped_flood_percent: 0, coverage_complete: false },
          energy: { pipeline_crossing_count: 2 },
        },
        sourceCoverage: {},
      },
      entry,
    ).slice(2, 4),
    [
      ['Flood share limit', 'Unknown · incomplete mapping'],
      ['Pipeline crossings', 'Mapped crossing · review easement'],
    ],
  );
  assert.throws(() => validateSection('sale', { ...sale, source: '' }));
  assert.throws(() => validateSection('sale', { ...sale, asOf: '2026-02-30' }));
  assert.throws(() => validateSection('terms', { ...terms, signed: '' }));
  assert.throws(() =>
    validateSection('task-survey-easements', {
      status: 'Reviewed',
      reference: '',
      responsible: '',
      due: '',
    }),
  );
  assert.throws(() => validateSection('comps', [{ ...comps[0], price: '-1' }]));
  assert.throws(() => validateSection('costs', { ...costs, acres: '3' }));
  validateSection('comps', comps);
});
test('private tab refresh preserves two county-qualified parcels, work, notes and editable packets', () => {
  const cache = new Map(),
    storage = {
      setItem: (k, v) => cache.set(k, v),
      getItem: (k) => cache.get(k),
    };
  let b = createAcquisitionSession(storage);
  for (const county of ['Bexar', 'Travis'])
    b.add({ county, parcelId: '77', property: { acres: 2 } });
  assert.equal(b.saveWork('Bexar:77', 'terms', terms), true);
  b.addNote('Bexar:77', 'The owner may consider a lower price.');
  const p = b.savePacket({
    name: 'Two seller review',
    budget: '350000',
    members: ['Bexar:77', 'Travis:77'],
  });
  assert.throws(() =>
    b.savePacket({ ...p, members: ['Bexar:77', 'Bexar:77'] }),
  );
  assert.throws(() =>
    b.savePacket({ ...p, members: ['Bexar:77', 'Travis:88'] }),
  );
  assert.equal(b.remove('Bexar:77'), false);
  b = createAcquisitionSession(storage);
  assert.equal(b.all()[0].stage, 'Under Contract');
  assert.deepEqual(b.all()[0].work.terms, terms);
  assert.equal(b.all()[0].notes.length, 1);
  assert.equal(b.packets()[0].name, p.name);
  assert.deepEqual(createAcquisitionSession().all(), []);
  b.dissolvePacket(p.id);
  assert.equal(b.all().length, 2);
});
test('project writes accept only scoped parcel sections and distinct members with idempotency keys', () => {
  const scope = {
    org: randomUUID(),
    project: randomUUID(),
    operationId: randomUUID(),
  };
  const work = {
    ...scope,
    version: randomUUID(),
    accountId: '123',
    section: 'sale',
    value: JSON.stringify(sale),
  };
  assert.ok(validProjectRequest('work', work));
  assert.ok(!validProjectRequest('work', { ...work, section: 'role' }));
  assert.ok(
    !validProjectRequest('work', {
      ...work,
      value: JSON.stringify({ ...sale, actor: 'forged' }),
    }),
  );
  const packet = {
    ...scope,
    version: '',
    packetId: randomUUID(),
    name: 'Joint review',
    budget: '0',
    members: '123,124',
  };
  assert.ok(validProjectRequest('packet', packet));
  for (const members of ['123', '123,123', '0123,124', '123,0', '123,,124'])
    assert.ok(!validProjectRequest('packet', { ...packet, members }));
});

test('in-flight shared GIS reports are bound to the same active project, parcel and source revision', async () => {
  const { createProjectBoards } =
    await import('../../../server/providers/bdp-project-boards.js');
  const scope = {
    org: randomUUID(),
    project: randomUUID(),
    accountId: '109766',
  };
  const stamp = {
    revision: '5',
    release: randomUUID(),
    projectVersion: randomUUID(),
    parcelVersion: randomUUID(),
  };
  for (const [finish, expected] of [
    [{ result: stamp }, 200],
    [{ result: { ...stamp, release: randomUUID() } }, 409],
    [{ outcome: 'denied' }, 403],
    [{ outcome: 'unavailable' }, 503],
  ]) {
    let gate = { result: stamp };
    const report = { reportedAcres: 1.2093, sourceCoverage: {} };
    const request = createProjectBoards(
      async () => ({ row: { outcome: 'ok', ...gate } }),
      async (id) => {
        assert.equal(id, scope.accountId);
        gate = finish;
        return report;
      },
    );
    const response = await request('fixture', 'screen', scope);
    assert.equal(response.status, expected);
    assert.equal(response.screening, expected === 200 ? report : undefined);
    assert.equal(response.stamp, undefined);
  }
});
