import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const sampleId = '00000000000000041';
const travis = '48453';
export async function installPilotParcelSearch(admin) {
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotParcelLookupDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
  await admin.query(
    'INSERT INTO ldos_lookup.sample_catalogs SELECT fips,true FROM ldos_workspace.pilot_counties',
  );
  await admin.query(
    `INSERT INTO ldos_lookup.sample_parcels(county_fips,account_id,site_address)
    SELECT c.fips, s.id, CASE WHEN s.id=$3 THEN NULL ELSE '100 Sample ' || c.name || ' Lane' END
    FROM ldos_workspace.pilot_counties c CROSS JOIN unnest(ARRAY[$1,$2,$3]::text[]) s(id)`,
    [sampleId, '00000000000000042', '00000000000000043'],
  );
  await admin.query(
    `INSERT INTO ldos_lookup.sample_parcels(county_fips,account_id,site_address)
    SELECT $1,'EXAMPLE-'||n,'200 Sample Courtyard' FROM generate_series(1,11) n`,
    [travis],
  );
}

export function createParcelChecks({ lookup, admin, pools }) {
  const search = async (county, by, term) => {
    const response = await lookup({ county, by, term });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, data: await response.json() };
  };
  const record = (accountId, siteAddress) => ({ accountId, siteAddress });
  const found = (county, records) => ({
    status: 200,
    data: { county, state: 'matches', source: 'sample', records },
  });
  const state = (outcome) => ({ status: 200, data: { county: travis, state: outcome, source: 'sample' } });
  return {
    async denied(county) {
      assert.deepEqual(await search(county, 'id', sampleId), { status: 403, data: {} });
    },
    async assigned() {
      assert.deepEqual(
        await search(travis, 'id', sampleId),
        found(travis, [record(sampleId, '100 Sample Travis Lane')]),
      );
      assert.deepEqual(await search(travis, 'id', '41'), state('no_match'));
      assert.deepEqual(
        await search(travis, 'id', '00000000000000043'),
        found(travis, [record('00000000000000043', null)]),
      );
      assert.deepEqual(
        await search(travis, 'address', ' 100   SAMPLE   Travis Lane '),
        found(travis, [
          record(sampleId, '100 Sample Travis Lane'),
          record('00000000000000042', '100 Sample Travis Lane'),
        ]),
      );
      assert.deepEqual(await search(travis, 'address', '100 Sample Dallas Lane'), state('no_match'));
      assert.deepEqual(await search(travis, 'address', '200 Sample Courtyard'), state('refine'));
      assert.deepEqual(await search('48113', 'id', sampleId), { status: 403, data: {} });
      // Older ledger rows can refer to a county outside this pilot.
      await admin.query('BEGIN');
      try {
        const legacy = await admin.query(
          'INSERT INTO ldos_app_auth.county_grants(subject,county_fips,grant_state) ' +
            "SELECT subject,'48001','allowed' FROM ldos_app_auth.county_grants WHERE county_fips=$1 AND grant_state='allowed' RETURNING subject",
          [travis],
        );
        assert.equal(legacy.rows.length, 1);
        assert.equal(
          (
            await admin.query('SELECT ldos_lookup.allowed_county($1,$2) AS allowed', [
              legacy.rows[0].subject,
              '48001',
            ])
          ).rows[0].allowed,
          false,
        );
      } finally {
        await admin.query('ROLLBACK');
      }
      assert.deepEqual(await search(travis, 'id', 'invalid id'), { status: 400, data: {} });
      await assert.rejects(pools.workspace.query('SELECT site_address FROM ldos_lookup.sample_parcels'), {
        code: '42501',
      });
      await assert.rejects(
        pools.workspace.query('SELECT ldos_lookup.allowed_county(gen_random_uuid(),$1)', [travis]),
        { code: '42501' },
      );

      // A source withdrawal takes the write lock first. The in-flight search
      // must finish on the committed state, including a serialization retry.
      let waiting,
        committed = false;
      await admin.query('BEGIN');
      try {
        await admin.query('UPDATE ldos_lookup.sample_catalogs SET available=false WHERE county_fips=$1', [
          travis,
        ]);
        waiting = search(travis, 'id', sampleId);
        let blocked = false;
        for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
          await admin.query('SELECT pg_stat_clear_snapshot()');
          const result = await admin.query(`SELECT EXISTS(SELECT FROM pg_stat_activity
            WHERE usename='ldos_workspace_login' AND wait_event_type='Lock'
            AND query LIKE 'SELECT * FROM ldos_lookup.find_parcels%') AS blocked`);
          blocked = result.rows[0].blocked;
          if (!blocked) await delay(25);
        }
        assert.equal(blocked, true);
        await admin.query('COMMIT');
        committed = true;
        assert.deepEqual(await waiting, state('unavailable'));
      } finally {
        if (!committed) await admin.query('ROLLBACK');
        await waiting;
        await admin.query('UPDATE ldos_lookup.sample_catalogs SET available=true WHERE county_fips=$1', [
          travis,
        ]);
      }
    },
    async secondCounty() {
      assert.deepEqual(
        await search('48029', 'id', sampleId),
        found('48029', [record(sampleId, '100 Sample Bexar Lane')]),
      );
    },
  };
}

export async function exerciseParcelScreen(page) {
  await page.waitForSelector('#parcel-panel:not([hidden])');
  assert.deepEqual(await page.$$eval('#parcel-county option', (opts) => opts.map((o) => o.value)), ['48113']);
  await page.click('#try-sample');
  await page.waitForFunction(
    () => document.querySelector('#parcel-results li p')?.textContent === '100 Sample Dallas Lane',
  );
  assert.equal(await page.$eval('#parcel-results li strong', (e) => e.textContent), 'Parcel ' + sampleId);
  await page.select('#parcel-by', 'address');
  assert.equal(await page.$$eval('#parcel-results li', (rows) => rows.length), 0);
  assert.equal(
    await page.$eval('#district-search', (e) => e.href),
    'https://www.dallascad.org/SearchAddr.aspx',
  );
  await page.type('#parcel-term', '100   SAMPLE Dallas Lane');
  await page.click('#find-parcel');
  await page.waitForFunction(() => document.querySelectorAll('#parcel-results li').length === 2);
  await page.type('#parcel-term', ' annex');
  await page.click('#find-parcel');
  await page.waitForFunction(() =>
    document.querySelector('#parcel-message').textContent.startsWith('No match'),
  );
  assert.equal(await page.$$eval('#parcel-results li', (rows) => rows.length), 0);
  // A reply can arrive after a newer search. Discard it even when the transport
  // already buffered the completed reply and abort can no longer cancel it.
  await page.evaluate(() => {
    const realFetch = window.fetch.bind(window);
    let hold = true;
    window.fetch = async (...args) => {
      const response = await realFetch(...args);
      if (hold && new URL(response.url).pathname === '/api/pilot/workspace/search') {
        hold = false;
        const text = await response.text();
        await new Promise((ok) => {
          window.releaseSampleReply = ok;
        });
        return new Response(text, { status: response.status, headers: response.headers });
      }
      return response;
    };
  });
  await page.click('#try-sample');
  await page.waitForFunction(() => typeof window.releaseSampleReply === 'function');
  await page.type('#parcel-term', '9');
  await page.click('#find-parcel');
  await page.waitForFunction(() =>
    document.querySelector('#parcel-message').textContent.startsWith('No match'),
  );
  await page.evaluate(async () => {
    window.releaseSampleReply();
    await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
  });
  assert.equal(await page.$$eval('#parcel-results li', (rows) => rows.length), 0);
  return async () => {
    const denied = page.waitForResponse(
      (r) => r.url().endsWith('/api/pilot/workspace/search') && r.status() === 403,
      { timeout: 10000 },
    );
    await page.click('#try-sample');
    await denied;
    await page.waitForFunction(
      () =>
        document.querySelector('#parcel-panel').hidden &&
        document.querySelector('#assigned').textContent === 'No counties assigned',
    );
    assert.equal(await page.$$eval('#parcel-results li', (rows) => rows.length), 0);
    assert.equal(await page.$eval('#district-search', (a) => a.hasAttribute('href')), false);
  };
}
