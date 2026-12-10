import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ACQUISITION_STAGES } from '../../src/bdp/acquisition/session.js';

const county = '48029',
  accountId = '109766';
const parcel = { county, accountId };
const firstPage = { county, after: '' };
const table = 'ldos_lookup.saved_bexar_parcels';

export async function installSavedParcels(admin) {
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotSavedParcelsDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
}

export async function upgradeSavedParcels(admin, issuer, other) {
  // Exercise the upgrade with references written by the previous shortlist schema.
  await admin.query('INSERT INTO ' + table + ' (issuer,subject,property_id) VALUES ($1,$2,$3),($1,$2,99)', [
    issuer,
    other,
    Number(accountId),
  ]);
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotAcquisitionBoardDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
  const legacy = await admin.query('SELECT stage,stage_version FROM ' + table + ' WHERE subject=$1', [other]);
  assert.deepEqual(
    legacy.rows.map((row) => row.stage),
    ['Identified', 'Identified'],
  );
  assert.equal(new Set(legacy.rows.map((row) => row.stage_version)).size, 2);
  const before = await admin.query(
    'UPDATE ' +
      table +
      " SET stage='Negotiation' WHERE subject=$1 AND property_id=99 RETURNING stage,stage_version",
    [other],
  );
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotParcelFollowupsDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
  const upgraded = await admin.query(
    'SELECT stage,stage_version,next_action,due_on,disposition,decision_reason FROM ' +
      table +
      ' WHERE subject=$1 AND property_id=99',
    [other],
  );
  assert.deepEqual(upgraded.rows, [
    { ...before.rows[0], next_action: null, due_on: null, disposition: 'Active', decision_reason: null },
  ]);
  await admin.query(
    'UPDATE ' +
      table +
      " SET next_action='Other member follow-up',due_on=DATE '2000-01-01' WHERE issuer=$1 AND subject=$2 AND property_id=$3",
    [issuer, other, Number(accountId)],
  );
}

export function createSavedParcelChecks({
  request,
  signInAgain,
  admin,
  pools,
  source,
  issuer,
  member,
  other,
}) {
  async function call(operation, body, expected) {
    const res = await request(operation, body);
    assert.equal(res.status, expected, operation);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const json = await res.json();
    if (expected !== 200) assert.deepEqual(json, {});
    return json;
  }
  const list = (after = '') => call('list-saved', { county, after }, 200);
  const board = (stage = '', after = '') => call('list-board', { county, after, stage }, 200);
  const move = (stage, version, status = 200, id = accountId) =>
    call('move-parcel', { county, accountId: id, stage, version }, status);
  const worklist = (view = 'all', after = '', stage = '') =>
    call('list-followups', { county, view, after, stage }, 200);
  const blank = { nextAction: '', dueOn: '', disposition: 'Active', reason: '' };
  const edit = (version, fields, status = 200, id = accountId) =>
    call('save-followup', { county, accountId: id, version, ...blank, ...fields }, status);
  const save = () => call('save-parcel', parcel, 200);
  const remove = () => call('remove-parcel', parcel, 200);
  const setSource = (enabled) =>
    admin.query('UPDATE ldos_lookup.bexar_publication SET enabled=$1', [enabled]);
  async function denied(status) {
    const before = source.calls;
    for (const [operation, body] of [
      ['list-saved', firstPage],
      ['list-board', { ...firstPage, stage: '' }],
      ['list-followups', { ...firstPage, view: 'attention', stage: '' }],
      ['save-followup', { ...parcel, ...blank, version: randomUUID() }],
      ['move-parcel', { ...parcel, stage: 'Screening', version: randomUUID() }],
      ['save-parcel', parcel],
      ['remove-parcel', parcel],
    ])
      await call(operation, body, status);
    assert.equal(source.calls, before);
  }
  async function withFiveParcels(run) {
    // Four synthetic board references plus the public City Hall example already saved from the UI.
    const ids = [401, 402, 403, 404];
    const days = await admin.query(
      "SELECT to_char((statement_timestamp() AT TIME ZONE 'America/Chicago')::date,'YYYY-MM-DD') AS today",
    );
    const { today } = days.rows[0];
    try {
      await admin.query(
        'INSERT INTO ' +
          table +
          ' (issuer,subject,property_id,next_action,due_on,disposition,decision_reason) ' +
          'SELECT $1,$2,id,task,$3::date+offset_days,decision,reason FROM (VALUES ' +
          "(401,'Request utility capacity letter',-2,'Active',NULL),(402,'Review survey',2,'Active',NULL)," +
          "(403,'Check access',-4,'Parked','Awaiting easement records'),(404,'Review title',-6,'Passed','Access cost exceeds budget')) " +
          'AS examples(id,task,offset_days,decision,reason)',
        [issuer, member, today],
      );
      await run(today);
    } finally {
      await admin.query(
        'DELETE FROM ' + table + ' WHERE issuer=$1 AND subject=$2 AND property_id=ANY($3::int[])',
        [issuer, member, ids],
      );
    }
  }
  return {
    denied,
    exerciseScreen: (page, login) => exerciseSavedScreen(page, login, withFiveParcels),
    async assigned() {
      assert.deepEqual(await list(), { county, accountIds: [], next: null });
      assert.deepEqual((await board()).parcels, []);
      assert.deepEqual((await worklist()).parcels, []);
      assert.deepEqual((await worklist('attention')).parcels, []);
      await edit(randomUUID(), { disposition: 'Parked', reason: 'Not my parcel' }, 404, '99');
      await move('Screening', randomUUID(), 404, '99');
      await call('list-saved', { ...firstPage, subject: other }, 400);
      for (const body of [
        { ...parcel, county: '48113' },
        { ...parcel, accountId: '00000000000000041' },
      ])
        await call('save-parcel', body, 400);
      await assert.rejects(pools.workspace.query('SELECT * FROM ' + table), { code: '42501' });
      await assert.rejects(pools.workspace.query('DELETE FROM ' + table), { code: '42501' });
      await assert.rejects(pools.workspace.query('UPDATE ' + table + " SET stage='Screening'"), {
        code: '42501',
      });
      await Promise.all([save(), save()]);
      assert.deepEqual(await list(), { county, accountIds: [accountId], next: null });
      const initial = await board('Identified');
      assert.deepEqual(initial.stages, ACQUISITION_STAGES);
      assert.equal(initial.parcels.length, 1);
      const [original] = initial.parcels;
      assert.equal(original.accountId, accountId);
      assert.equal(original.stage, 'Identified');
      const { today } = await worklist();
      const plan = { nextAction: 'Request utility letter', dueOn: today };
      await edit(original.version, plan);
      await edit(original.version, plan); // A repeat after a lost response leaves the same version.
      await edit(original.version, { ...plan, nextAction: 'Changed elsewhere' }, 409);
      await move('Screening', original.version, 409);
      const [due] = (await worklist('attention')).parcels;
      assert.deepEqual([due.accountId, due.nextAction, due.dueOn], [accountId, plan.nextAction, today]);
      await edit(due.version, { ...plan, disposition: 'Parked', reason: 'Awaiting records' });
      assert.deepEqual((await worklist('attention')).parcels, []);
      const [parked] = (await worklist('parked')).parcels;
      assert.deepEqual(
        [parked.disposition, parked.reason, parked.nextAction],
        ['Parked', 'Awaiting records', plan.nextAction],
      );
      await edit(parked.version, { disposition: 'Passed', reason: 'Cost exceeds budget' });
      const [passed] = (await worklist('passed')).parcels;
      assert.equal(passed.reason, 'Cost exceeds budget');
      await edit(passed.version, { ...plan, reason: passed.reason });
      const current = (await worklist()).parcels[0];
      await move('Screening', current.version);
      await move('Screening', current.version); // Retry after a lost confirmation.
      await move('Acquired', original.version, 409);
      await save(); // Duplicate saves preserve the current stage.
      await withFiveParcels(async () => {
        await signInAgain();
        assert.equal((await worklist()).parcels.length, 5);
        const attention = await worklist('attention');
        assert.deepEqual(
          attention.parcels.map((row) => row.accountId),
          ['401', accountId],
        );
        assert.equal(attention.parcels[0].nextAction, 'Request utility capacity letter');
        assert.equal(attention.parcels[1].dueOn, plan.dueOn);
        await edit(attention.parcels[0].version, blank, 200, '401');
        assert.deepEqual(
          (await worklist('attention')).parcels.map((row) => row.accountId),
          [accountId],
        );
        assert.deepEqual(
          (await worklist('parked')).parcels.map((row) => row.reason),
          ['Awaiting easement records'],
        );
        assert.deepEqual(
          (await worklist('passed')).parcels.map((row) => row.reason),
          ['Access cost exceeds budget'],
        );
      });
      assert.equal((await worklist('attention')).parcels[0].reason, passed.reason);
      await edit(current.version, blank, 409);
      const saved = await list();
      assert.deepEqual(saved, { county, accountIds: [accountId], next: null });
      assert.deepEqual((await board('Identified')).parcels, []);
      const [screening] = (await board('Screening')).parcels;
      assert.equal(screening.accountId, accountId);
      assert.equal(screening.stage, 'Screening');
      assert.notEqual(screening.version, original.version);
      assert.deepEqual(
        (
          await admin.query(
            'SELECT stage,next_action FROM ' + table + ' WHERE subject=$1 AND property_id=$2',
            [other, Number(accountId)],
          )
        ).rows[0],
        { stage: 'Identified', next_action: 'Other member follow-up' },
      );
      const choices = ['Negotiation', 'Due Diligence'];
      const competing = await Promise.all(
        choices.map((stage) => request('move-parcel', { ...parcel, stage, version: screening.version })),
      );
      assert.deepEqual(competing.map((res) => res.status).sort(), [200, 409]);
      assert.equal(
        (await board()).parcels[0].stage,
        choices[competing.findIndex((res) => res.status === 200)],
      );
      for (const stage of ACQUISITION_STAGES) {
        const [current] = (await board()).parcels;
        await move(stage, current.version);
        assert.equal((await board(stage)).parcels[0].stage, stage);
      }
      const [latest] = (await worklist()).parcels;
      const actions = ['Review utility response', 'Review survey response'];
      const edits = await Promise.all(
        actions.map((nextAction) =>
          request('save-followup', {
            ...parcel,
            ...blank,
            dueOn: today,
            nextAction,
            version: latest.version,
          }),
        ),
      );
      assert.deepEqual(edits.map((res) => res.status).sort(), [200, 409]);
      assert.equal(
        (await worklist()).parcels[0].nextAction,
        actions[edits.findIndex((res) => res.status === 200)],
      );
      const beforeOpen = source.calls;
      const live = await call('search-bexar', { county, by: 'id', term: saved.accountIds[0] }, 200);
      assert.equal(source.calls, beforeOpen + 2); // The publisher metadata and parcel were both read again.
      assert.equal(live.records[0].siteAddress, '100 MILITARY PLAZA, SAN ANTONIO, TX 78205');
      await remove();
      await move('Negotiation', screening.version, 404);
      await save();
      await move('Negotiation', screening.version, 409);
      assert.equal((await board()).parcels[0].stage, 'Identified');
      await remove();
      await remove();
      assert.deepEqual((await list()).accountIds, []);
      assert.deepEqual(
        (
          await admin.query('SELECT property_id FROM ' + table + ' WHERE subject=$1 ORDER BY property_id', [
            other,
          ])
        ).rows,
        [{ property_id: 99 }, { property_id: Number(accountId) }],
      );

      // More than one page, using disposable IDs for this pagination check only.
      await admin.query('INSERT INTO ' + table + ' SELECT $1,$2,n FROM generate_series(1,22) n', [
        issuer,
        member,
      ]);
      const page = await list();
      assert.deepEqual(page, {
        county,
        accountIds: Array.from({ length: 20 }, (_, i) => String(i + 1)),
        next: '20',
      });
      assert.deepEqual(await list(page.next), { county, accountIds: ['21', '22'], next: null });
      // Due-order pagination crosses a date boundary and excludes the other member's references.
      await admin.query(
        'UPDATE ' +
          table +
          " SET next_action='Check evidence',due_on=$2::date-(property_id%2) WHERE subject=$1",
        [member, today],
      );
      const attention = await worklist('attention');
      const remaining = await worklist('attention', attention.next);
      const expected = [
        ...Array.from({ length: 11 }, (_, i) => i * 2 + 1),
        ...Array.from({ length: 11 }, (_, i) => i * 2 + 2),
      ];
      assert.deepEqual(
        [...attention.parcels, ...remaining.parcels].map((p) => Number(p.accountId)),
        expected,
      );
      assert.equal(remaining.next, null);
      await admin.query('UPDATE ' + table + " SET stage='Screening' WHERE subject=$1 AND property_id=1", [
        member,
      ]);
      const byStage = await board('Identified');
      assert.equal(byStage.next, '21');
      assert.equal(byStage.parcels[0].accountId, '2');
      assert.deepEqual(
        (await board('Identified', byStage.next)).parcels.map((p) => p.accountId),
        ['22'],
      );
      assert.deepEqual(
        (await board('Screening')).parcels.map((p) => p.accountId),
        ['1'],
      );
      await admin.query('DELETE FROM ' + table + ' WHERE subject=$1', [member]);

      const hold = source.holdNext();
      const saving = request('save-parcel', parcel);
      try {
        await Promise.race([
          hold.started,
          saving.then(() => assert.fail('Save ended before the source replied')),
        ]);
        await setSource(false);
        await denied(503);
        await setSource(true);
      } finally {
        hold.release();
      }
      assert.equal((await saving).status, 503);
      assert.deepEqual((await list()).accountIds, []);
      await save();
    },
  };
}

async function exerciseSavedScreen(page, signInAgain, withFiveParcels) {
  const record = '#saved-parcels li';
  const saveButton = 'button[aria-label="Save parcel 109766 to shortlist"]';
  const remove = 'button[aria-label="Remove parcel 109766 from shortlist"]';
  await page.waitForSelector(remove, { visible: true });
  await page.click(remove);
  await page.waitForFunction(
    () => document.querySelector('#saved-message').textContent === 'Parcel 109766 removed.',
  );
  assert.equal(await page.$eval(saveButton, (button) => button.disabled), false);
  const handoff = new URL('/pilot/workspace#bexar-109766', page.url()).href;
  await page.goto('about:blank');
  await page.goto(handoff);
  await page.waitForSelector(saveButton, { visible: true });
  assert.equal(
    await page.$eval('#parcel-results li p', (e) => e.textContent),
    '100 MILITARY PLAZA, SAN ANTONIO, TX 78205',
  );
  await page.waitForFunction(
    () => document.querySelector('#saved-message').textContent === 'No saved parcels yet.',
  );
  await page.click(saveButton);
  await page.waitForSelector(record, { visible: true, timeout: 40000 });
  const stage = '#parcel-stage-109766';
  assert.equal(await page.$eval(stage, (e) => e.value), 'Identified');
  await page.select(stage, 'Screening');
  await page.waitForFunction(
    () => document.querySelector('#saved-message').textContent === 'Parcel 109766 moved to Screening.',
  );
  await page.select('#saved-stage-filter', 'Due Diligence');
  await page.waitForFunction(
    () => document.querySelector('#saved-message').textContent === 'No saved parcels in Due Diligence.',
  );
  await page.select('#saved-stage-filter', 'Screening');
  await page.waitForSelector(record, { visible: true });
  await withFiveParcels(async (today) => {
    const form = '#followup-109766 + form';
    const view = (name) => page.click('#saved-views button[data-view="' + name + '"]');
    const titles = () => page.$$eval('#saved-parcels li > strong', (rows) => rows.map((r) => r.textContent));
    await page.click('#followup-109766');
    await page.type(form + ' [name="nextAction"]', 'Request project records');
    await page.$eval(
      form + ' [name="dueOn"]',
      (input, day) => {
        input.value = day;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      },
      today,
    );
    await page.click(form + ' button[type="submit"]');
    await page.waitForFunction(
      () => document.querySelector('#saved-message').textContent === 'Changes saved for parcel 109766.',
    );
    await signInAgain();
    await page.waitForFunction(() => document.querySelectorAll('#saved-parcels li').length === 5);
    const [queueReply] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().endsWith('/list-followups') && JSON.parse(res.request().postData()).view === 'attention',
      ),
      view('attention'),
    ]);
    const visibleDay = (await queueReply.json()).today;
    await page.waitForFunction(() => document.querySelectorAll('#saved-parcels li').length === 2);
    assert.deepEqual(await titles(), ['Bexar County · Parcel 401', 'Bexar County · Parcel 109766']);
    assert.deepEqual(
      await page.$$eval('#saved-parcels .followup-action', (rows) => rows.map((r) => r.textContent)),
      ['Request utility capacity letter', 'Request project records'],
    );
    assert.deepEqual(
      await page.$$eval('#saved-parcels .followup-date', (rows) => rows.map((r) => r.dataset.urgency)),
      ['overdue', today === visibleDay ? 'today' : 'overdue'],
    );
    await page.click('button[aria-label="Complete next action for parcel 401"]');
    await page.waitForFunction(
      () => document.querySelector('#saved-message').textContent === 'Next action completed for parcel 401.',
    );
    assert.deepEqual(await titles(), ['Bexar County · Parcel 109766']);
    await view('parked');
    await page.waitForSelector('#followup-403');
    assert.equal(
      await page.$eval('#saved-parcels .followup-decision', (e) => e.textContent),
      'Parked · Awaiting easement records',
    );
    await view('passed');
    await page.waitForSelector('#followup-404');
    assert.equal(
      await page.$eval('#saved-parcels .followup-decision', (e) => e.textContent),
      'Passed · Access cost exceeds budget',
    );
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
  await page.click('#saved-views button[data-view="all"]');
  await page.waitForSelector(record, { visible: true });
  assert.equal(await page.$eval(stage, (e) => e.value), 'Screening');
  assert.equal(await page.$eval('#parcel-results', (e) => e.children.length), 0);
  await page.focus('button[aria-label="Open latest record for parcel 109766"]');
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () =>
      document.querySelector('#parcel-results li p')?.textContent ===
      '100 MILITARY PLAZA, SAN ANTONIO, TX 78205',
    { timeout: 40000 },
  );
  assert.equal(await page.$eval('#parcel-term', (e) => e.value), accountId);
  assert.equal(
    await page.$eval('#parcel-results li', (record) => {
      const address = record.querySelector('p').getBoundingClientRect();
      return document.activeElement === record && address.top >= 0 && address.bottom <= innerHeight;
    }),
    true,
  );
  await page.click(remove);
  await page.waitForFunction(
    () => document.querySelector('#saved-message').textContent === 'Parcel 109766 removed.',
  );
  assert.equal(await page.$$eval(record, (items) => items.length), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}
