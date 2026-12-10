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
  const save = () => call('save-parcel', parcel, 200);
  const remove = () => call('remove-parcel', parcel, 200);
  const setSource = (enabled) =>
    admin.query('UPDATE ldos_lookup.bexar_publication SET enabled=$1', [enabled]);
  async function denied(status) {
    const before = source.calls;
    for (const [operation, body] of [
      ['list-saved', firstPage],
      ['list-board', { ...firstPage, stage: '' }],
      ['move-parcel', { ...parcel, stage: 'Screening', version: randomUUID() }],
      ['save-parcel', parcel],
      ['remove-parcel', parcel],
    ])
      await call(operation, body, status);
    assert.equal(source.calls, before);
  }
  return {
    denied,
    async assigned() {
      assert.deepEqual(await list(), { county, accountIds: [], next: null });
      assert.deepEqual((await board()).parcels, []);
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
      await move('Screening', original.version);
      await move('Screening', original.version); // Retry after a lost confirmation.
      await move('Acquired', original.version, 409);
      await save(); // Duplicate saves preserve the current stage.
      await signInAgain();
      const saved = await list();
      assert.deepEqual(saved, { county, accountIds: [accountId], next: null });
      assert.deepEqual((await board('Identified')).parcels, []);
      const [screening] = (await board('Screening')).parcels;
      assert.equal(screening.accountId, accountId);
      assert.equal(screening.stage, 'Screening');
      assert.notEqual(screening.version, original.version);
      assert.equal(
        (
          await admin.query('SELECT stage FROM ' + table + ' WHERE subject=$1 AND property_id=$2', [
            other,
            Number(accountId),
          ])
        ).rows[0].stage,
        'Identified',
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

export async function exerciseSavedScreen(page, signInAgain) {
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
  await signInAgain();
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
