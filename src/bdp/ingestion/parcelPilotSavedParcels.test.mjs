import assert from 'node:assert/strict';
import test from 'node:test';
import { ACQUISITION_STAGES } from '../acquisition/session.js';
import { createSavedParcelOperations } from '../../../server/providers/bdp-pilot-saved-parcels.js';
import { startDisposableInvitationInbox } from '../../../server/standalone/pilot-invitation-inbox-dev.mjs';

const county = '48029';
const parcel = { county, accountId: '109766' };
const access = { grant: '3', release: '195cb5b2-7ca5-4d21-b13a-6564aaa79ae7' };
const unexpected = () => assert.fail('Unexpected read or write');
const boardRow = { accountId: '109766', stage: 'Screening', version: 'c491b4d0-d7b8-4682-8e01-1e4ec2da4fce' };

test('follow-ups require an action and real calendar date together and a reason to park or pass', async () => {
  const plan = {
    county,
    accountId: boardRow.accountId,
    version: boardRow.version,
    nextAction: 'Request utility letter',
    dueOn: '2028-02-29',
    disposition: 'Active',
    reason: '',
  };
  const ops = createSavedParcelOperations(async (_raw, sql, values) => {
    assert.match(sql, /personal_bexar_followups/);
    assert.deepEqual(values, [
      'edit',
      109766,
      null,
      null,
      plan.nextAction,
      '2028-02-29',
      'Active',
      null,
      boardRow.version,
    ]);
    return { row: { outcome: 'ok' } };
  }, unexpected);
  assert.deepEqual(await ops.saveFollowup('session', plan), { status: 200 });
  const closed = createSavedParcelOperations(unexpected, unexpected);
  for (const bad of [
    { dueOn: '2027-02-29' },
    { dueOn: '2026-13-01' },
    { dueOn: '0000-12-21' },
    { dueOn: '' },
    { nextAction: '' },
    { nextAction: '  ' },
    { nextAction: 'a'.repeat(201) },
    { nextAction: 'bad\u0000text' },
    { nextAction: 'bad\ud800' },
    { disposition: 'Parked' },
    { disposition: 'Passed', reason: ' ' },
    { disposition: 'Screening' },
    { reason: null },
    { version: 'stale' },
    { county: '48453' },
  ])
    assert.deepEqual(await closed.saveFollowup('session', { ...plan, ...bad }), { status: 400 });
});

test('the attention queue pages by due date then numeric parcel ID and returns only active work due by the county day', async () => {
  const due = {
    ...boardRow,
    nextAction: 'Review survey',
    dueOn: '2026-12-08',
    disposition: 'Active',
    reason: null,
  };
  const input = { county, view: 'attention', after: '2026-12-07/99', stage: 'Screening' };
  function list(rows, day = '2026-12-09') {
    return createSavedParcelOperations(async (_raw, _sql, values) => {
      assert.deepEqual(values, ['attention', 99, '2026-12-07', 'Screening']);
      return { row: { outcome: 'ok', local_day: day, parcels: rows } };
    }, unexpected).listFollowups('session', input);
  }
  assert.deepEqual(await list([{ ...due, internal: 'hidden' }]), {
    status: 200,
    county,
    today: '2026-12-09',
    stages: ACQUISITION_STAGES,
    parcels: [due],
    next: null,
  });
  for (const rows of [
    [null],
    [due, due],
    [{ ...due, dueOn: '2026-12-10' }],
    [{ ...due, stage: 'Acquired' }],
    [{ ...due, disposition: 'Parked', reason: 'Awaiting survey' }],
    [{ ...due, nextAction: null }],
    [{ ...due, dueOn: '2026-12-07', accountId: '99' }],
    [{ ...due, dueOn: '2026-12-09' }, due],
  ])
    assert.deepEqual(await list(rows), { status: 503 });
  assert.deepEqual(await list([], '2026-02-30'), { status: 503 });
  const closed = createSavedParcelOperations(unexpected, unexpected);
  for (const bad of [
    { after: '99' },
    { after: '2026-02-30/99' },
    { after: '2026-12-09/01' },
    { after: '2026-12-09/99/trailing' },
    { view: 'all' },
    { view: 'private' },
    { stage: 'missing' },
  ]) {
    assert.deepEqual(await closed.listFollowups('session', { ...input, ...bad }), { status: 400 });
  }
});

test('a board page uses the chosen stage and a county-qualified cursor and returns only valid ordered references', async () => {
  const read = (rows) =>
    createSavedParcelOperations(async (handle, sql, args) => {
      assert.equal(handle, 'session');
      assert.match(sql, /personal_bexar_board/);
      assert.deepEqual(args, ['list', 99, 'Screening', null]);
      return { row: { outcome: 'ok', parcels: rows } };
    }, unexpected).listBoard('session', { county, after: '99', stage: 'Screening' });
  assert.deepEqual(await read([boardRow]), {
    status: 200,
    county,
    stages: ACQUISITION_STAGES,
    parcels: [boardRow],
    next: null,
  });
  for (const rows of [
    null,
    [null],
    [boardRow, boardRow],
    [{ ...boardRow, accountId: '99' }],
    [{ ...boardRow, stage: 'Negotiation' }],
    [{ ...boardRow, version: '' }],
  ]) {
    assert.deepEqual(await read(rows), { status: 503 });
  }
});

test('a stage change requires a saved parcel in Bexar, a supported stage, and the version the member saw', async () => {
  const input = { county, ...boardRow };
  const closed = createSavedParcelOperations(unexpected, unexpected);
  for (const bad of [{ county: '48453' }, { accountId: '0099' }, { version: 'old' }, { stage: 'For sale' }])
    assert.deepEqual(await closed.moveParcel('session', { ...input, ...bad }), { status: 400 });
  for (const bad of [{ county: '48453' }, { after: '0' }, { stage: 'For sale' }])
    assert.deepEqual(await closed.listBoard('session', { county, after: '', stage: '', ...bad }), {
      status: 400,
    });
  for (const [outcome, status] of [
    ['ok', 200],
    ['conflict', 409],
    ['denied', 403],
    ['missing', 404],
    ['unavailable', 503],
    [null, 401],
  ]) {
    const ops = createSavedParcelOperations(async (_, sql, args) => {
      assert.match(sql, /personal_bexar_board/);
      assert.deepEqual(args, ['move', 109766, 'Screening', boardRow.version]);
      return outcome && { row: { outcome } };
    }, unexpected);
    assert.deepEqual(await ops.moveParcel('session', input), { status });
  }
});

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
  const workspace = {
    listSaved: () => ({ status: 200, county, accountIds: [], next: null }),
    saveFollowup: () => ({ status: 200 }),
    moveParcel: (_, body) => {
      assert.deepEqual(body, { county, ...boardRow });
      return { status: 200 };
    },
  };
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
  const move = { county, ...boardRow };
  const plan = {
    ...parcel,
    version: boardRow.version,
    nextAction: '🌱'.repeat(200),
    dueOn: '2026-12-10',
    disposition: 'Parked',
    reason: '🌱'.repeat(200),
  };
  assert.equal((await call('save-followup', plan)).status, 200);
  assert.equal((await call('save-followup', { ...plan, subject: 'other' })).status, 400);
  assert.equal((await call('save-followup', plan, { Cookie: '' })).status, 401);
  assert.equal((await call('save-followup', plan, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await call('move-parcel', move)).status, 200);
  assert.equal((await call('move-parcel', { ...move, subject: 'someone' })).status, 400);
  assert.equal((await call('move-parcel', move, { Cookie: '' })).status, 401);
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
