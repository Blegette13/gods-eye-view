import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readResponseTextCapped } from '../../server/providers/common/http.js';
import { bexarPublication, bexarQuery, bexarRecords, bexarScreeningParcel } from '../../server/providers/bdp-pilot-bexar-live.js';

const id = { county: '48029', by: 'id', term: '109766' };
const street = { ...id, by: 'address', term: '100 Military Plaza' };
const cityHall = { accountId: id.term, siteAddress: '100 MILITARY PLAZA, SAN ANTONIO, TX 78205' };
const reply = (body) => new Response(body, { headers: { 'content-type': 'application/json' } });

export async function capturePublicReplies(includeFootprint = false) {
  // Only the civic example's reviewed public replies enter the isolated fixture.
  const entries = [];
  async function capture(url, init) {
    const res = await fetch(url, init);
    if (
      res.status !== 200 ||
      res.redirected ||
      !/^application\/(?:geo\+)?json(?:\s*;|$)/i.test(res.headers.get('content-type') || '')
    )
      throw new Error('Bexar public source did not return JSON');
    const body = await readResponseTextCapped(res, 48 * 1024);
    if (!entries.some(([previous]) => previous === url)) entries.push([url, body]);
    return reply(body);
  }
  await bexarPublication(capture, AbortSignal.timeout(15000));
  for (const input of [id, street]) {
    const result = await bexarRecords(bexarQuery(input), capture, AbortSignal.timeout(15000));
    assert.ok(
      result.records?.some(
        (r) => r.accountId === cityHall.accountId && r.siteAddress === cityHall.siteAddress,
      ),
      'The live City Hall example changed or was unavailable',
    );
  }
  if (includeFootprint) {
    const parcel = await bexarScreeningParcel(id.term,capture,AbortSignal.timeout(20000));
    assert.ok(parcel.property.geometry && parcel.parcelId === id.term);
  }
  return JSON.stringify(entries);
}

export async function readPublicReplies(stream, includeFootprint = false) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > 200 * 1024) throw new Error('Oversized public-source fixture');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.ok(Array.isArray(data) && data.length === (includeFootprint ? 4 : 3));
  const byUrl = new Map(data);
  return async (url) => {
    assert.ok(byUrl.has(url), 'Only the reviewed City Hall requests may be replayed');
    return reply(byUrl.get(url));
  };
}

export async function installBexarLookup(admin) {
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotBexarLiveDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
}

export function observePublicSource(fetchImpl) {
  let calls = 0,
    hold;
  return {
    get calls() {
      return calls;
    },
    async fetch(url, init) {
      calls++;
      const result = await fetchImpl(url, init);
      if (hold && new URL(url).pathname.endsWith('/query')) {
        const { started, resume } = hold;
        hold = null;
        started.resolve();
        await resume.promise;
      }
      return result;
    },
    holdNext() {
      const started = Promise.withResolvers(),
        resume = Promise.withResolvers();
      hold = { started, resume };
      return { started: started.promise, release: resume.resolve };
    },
  };
}

export function createBexarChecks({ api, source, admin, pools }) {
  async function pendingChange(change, status) {
    const hold = source.holdNext(),
      pending = api(id);
    try {
      await Promise.race([
        hold.started,
        pending.then(() => assert.fail('Lookup ended before the public response')),
      ]);
      await change();
    } finally {
      hold.release();
    }
    const res = await pending;
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), {});
  }
  return {
    async denied() {
      const before = source.calls;
      assert.equal((await api(id)).status, 403);
      assert.equal(source.calls, before);
    },
    async assigned() {
      for (const input of [id, street]) {
        const res = await api(input);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const data = await res.json();
        assert.equal(data.county, '48029');
        assert.equal(data.source, 'bexar-public');
        assert.equal(data.published, '2024-05-22');
        assert.ok(Number.isFinite(Date.parse(data.retrievedAt)));
        assert.ok(data.records.some((r) => r.accountId === cityHall.accountId));
        assert.deepEqual(
          data.records.find((r) => r.accountId === cityHall.accountId),
          cityHall,
        );
      }
      await assert.rejects(pools.workspace.query('SELECT * FROM ldos_lookup.bexar_publication'), {
        code: '42501',
      });
      const setSource = (enabled) =>
        admin.query('UPDATE ldos_lookup.bexar_publication SET enabled=$1', [enabled]);
      const before = source.calls;
      await setSource(false);
      assert.equal((await api(street)).status, 503);
      assert.equal(source.calls, before);
      await setSource(true);
      // An older reply cannot survive a withdrawal followed by republication.
      await pendingChange(async () => {
        await setSource(false);
        await setSource(true);
      }, 503);
    },
    duringRemoval: (remove) => pendingChange(remove, 403),
  };
}

export async function exerciseBexarScreen(ownerPage, memberPage, exerciseSavedScreen, signInAgain) {
  const button = (action) => 'button[aria-label="' + action + ' · Bexar County"]';
  await ownerPage.click(button('Assign'));
  await ownerPage.waitForSelector(button('Remove access'), { visible: true });
  await memberPage.click('#refresh');
  await memberPage.waitForSelector('#parcel-source-label:not([hidden])');
  assert.equal(await memberPage.$eval('#parcel-source', (s) => s.value), 'live');
  await memberPage.click('#try-sample');
  await memberPage.waitForFunction(
    (address) => document.querySelector('#parcel-results li p')?.textContent === address,
    { timeout: 40000 },
    cityHall.siteAddress,
  );
  assert.equal(
    await memberPage.$eval(
      '#parcel-credit',
      (e) => !e.hidden && e.textContent.includes('City of San Antonio GIS'),
    ),
    true,
  );
  assert.match(await memberPage.$eval('#parcel-dates', (e) => e.textContent), /2024-05-22.*Retrieved/);
  await memberPage.select('#parcel-by', 'address');
  await memberPage.type('#parcel-term', street.term);
  await memberPage.click('#find-parcel');
  await memberPage.waitForFunction(
    () => document.querySelector('#parcel-results li strong')?.textContent === 'Parcel 109766',
    { timeout: 40000 },
  );
  if (exerciseSavedScreen) await exerciseSavedScreen(memberPage, signInAgain);
  await memberPage.select('#parcel-source', 'sample');
  assert.equal(await memberPage.$$eval('#parcel-results li', (items) => items.length), 0);
  assert.equal(await memberPage.$eval('#parcel-credit', (e) => e.hidden), true);
  await memberPage.select('#parcel-source', 'live');
  await ownerPage.click(button('Remove access'));
  await ownerPage.waitForSelector(button('Assign'), { visible: true });
  await memberPage.click('#try-sample');
  await memberPage.waitForFunction(
    () =>
      document.querySelector('#parcel-panel').hidden &&
      document.querySelector('#assigned').textContent === 'No counties assigned',
  );
  assert.equal(await memberPage.$eval('#saved-panel', e => e.hidden && !document.querySelector('#saved-parcels').children.length), true);
}
