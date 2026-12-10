import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createPilotWorkspace } from '../../server/providers/bdp-pilot-workspace.js';
import { PILOT_COUNTIES } from '../../src/bdp/acquisition/session.js';
import { startDisposableInvitationInbox } from '../../server/standalone/pilot-invitation-inbox-dev.mjs';

export async function installPilotWorkspace(admin, pools, openPool) {
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotWorkspaceDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
  await admin.query(
    'INSERT INTO ldos_workspace.pilot_counties SELECT fips,name FROM jsonb_to_recordset($1) AS c(fips text,name text)',
    [JSON.stringify(PILOT_COUNTIES)],
  );
  const password = randomBytes(32).toString('hex');
  await admin.query("ALTER ROLE ldos_workspace_login PASSWORD '" + password + "'");
  pools.workspace = openPool('ldos_workspace_login', password);
}

export function fixtureProvider(provider, authOrigin) {
  const issuer = provider.projectUrl + '/auth/v1';
  return {
    ...provider,
    fetchImpl(url, options) {
      if (options.method === 'GET') return provider.fetchImpl(url, options);
      assert.equal(options.method, 'POST');
      assert.ok(url.startsWith(issuer + '/factors/'));
      const path = url.slice(issuer.length);
      assert.match(path, /^\/factors\/[a-f0-9-]{36}\/(challenge|verify)$/);
      return fetch(authOrigin + path, options);
    },
  };
}

export function requests(origin) {
  const endpoint = origin + '/api/pilot/workspace';
  return async (operation = '', { token, body, cookie, site = origin } = {}) =>
    fetch(endpoint + (operation ? '/' + operation : ''), {
      method: operation ? 'POST' : 'GET',
      redirect: 'error',
      headers: {
        ...(operation && { Origin: site }),
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(cookie && { Cookie: cookie }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
}

export function sessionCookie(reply) {
  assert.equal(reply.status, 200);
  const cookie = reply.headers.get('set-cookie');
  assert.ok(
    /^__Host-ldos_pilot=[a-zA-Z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/.test(
      cookie,
    ),
  );
  return cookie.split(';')[0];
}

export async function signInAtProvider(origin, user) {
  const res = await fetch(origin + '/token?grant_type=password', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(user.credentials),
  });
  assert.equal(res.status, 200);
  return (await res.json()).access_token;
}

async function proofInBrowser(origin, user, device, request, executablePath) {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844 });
    if (device)
      await page.evaluateOnNewDocument(() => {
        const fetchReal = window.fetch.bind(window);
        let interrupt = true;
        window.fetch = async (...args) => {
          const response = await fetchReal(...args);
          if (interrupt && response.ok && new URL(response.url).pathname === '/api/pilot/workspace/confirm') {
            interrupt = false;
            await response.arrayBuffer();
            throw new TypeError('Fixture lost the committed sign-in response');
          }
          return response;
        };
      });
    await page.goto(origin + (device ? '/pilot/invitations' : '/pilot/workspace'));
    await page.waitForSelector('#email', { visible: true });
    await page.type('#email', user.credentials.email);
    await page.type('#password', user.credentials.password);
    await page.click('#login-form button');
    if (!device) {
      await page.waitForFunction(() =>
        document
          .querySelector('dialog[open] .verification-status')
          ?.textContent.includes('Set it up with your identity provider'),
      );
      assert.equal(await page.$eval('dialog[open] form', (f) => f.hidden), true);
      assert.ok(!(await browser.cookies()).some((c) => c.name === '__Host-ldos_pilot'));
      return;
    }
    await page.waitForSelector('a[href="/pilot/workspace"]', { visible: true });
    await page.click('a[href="/pilot/workspace"]');
    await page.waitForSelector('dialog[open] form:not([hidden])');
    await page.select('dialog[open] select', device.path.split('/').at(-1));
    const code = await device.nextCode();
    await page.type('dialog[open] input', code);
    await page.click('dialog[open] button[type=submit]');
    await page.waitForSelector('dialog[open] .retry:not([hidden])', { timeout: 15000 });
    await page.click('dialog[open] .retry');
    await page.waitForSelector('#member:not([hidden])', { timeout: 15000 });
    assert.equal(await page.$eval('#reference', (e) => e.textContent), request);
    assert.equal(await page.$eval('#assigned', (e) => e.textContent), 'No counties assigned');
    assert.equal(await page.evaluate(() => document.cookie), '');
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const cookies = await browser.cookies();
    assert.ok(
      cookies.some(
        (c) => c.name === '__Host-ldos_pilot' && c.secure && c.httpOnly && c.sameSite === 'Strict',
      ),
    );
    await page.reload();
    await page.waitForSelector('#member:not([hidden])');
    const other = await browser.newPage();
    await other.goto(origin + '/pilot/workspace');
    await other.waitForSelector('#member:not([hidden])');
    await page.click('#logout');
    await page.waitForSelector('#login:not([hidden])');
    await other.waitForSelector('#login:not([hidden])');
  } finally {
    await browser.close();
  }
}

export async function exercisePilotWorkspace({
  admin,
  pools,
  provider,
  authOrigin,
  first,
  second,
  outsider,
  request,
  inbox,
  activation,
  enrollAuthenticator,
  countyAccess,
  countyActors,
  parcelLookup,
  bexar,
  savedParcels,
}) {
  let verifiedIssue;
  const observedPool = {
    query(sql, values) {
      if (sql.includes('ldos_workspace.sign_in(')) verifiedIssue = { sql, values };
      return pools.workspace.query(sql, values);
    },
  };
  const publicSource = bexar?.observePublicSource(bexar.publicFetch);
  if (savedParcels) await savedParcels.upgradeSavedParcels(admin, provider.projectUrl + '/auth/v1', second.subject);
  const workspace = createPilotWorkspace({
    provider: fixtureProvider(provider, authOrigin),
    pool: observedPool,
    sessionKey: randomBytes(32),
    parcelSearch: Boolean(parcelLookup),
    bexarLive: Boolean(bexar),
    savedParcels: Boolean(savedParcels),
    publicParcelFetch: publicSource?.fetch,
  });
  const app = await startDisposableInvitationInbox({
    workspace,
    countyAccess: countyAccess?.createPilotCountyAccess({
      provider,
      pool: pools.county,
    }),
    inbox,
    activation,
    authOrigin,
    publishableKey: provider.publishableKey,
  });
  const origin = new URL(app.url).origin,
    api = requests(origin);
  const count = async (sql) => (await admin.query('SELECT count(*)::int AS n FROM ' + sql)).rows[0].n;
  const challenge = async (token, device) => {
    const response = await api('challenge', { token, body: { factor: device.path.split('/').at(-1) } });
    assert.equal(response.status, 201);
    return { attempt: (await response.json()).attempt, code: await device.nextCode() };
  };
  try {
    assert.equal(await count('ldos_app_auth.sessions'), 0);
    assert.equal((await api()).status, 401);
    assert.equal((await api('options')).status, 401);
    for (const who of [second, outsider])
      assert.equal((await api('options', { token: who.token })).status, 403);
    const before = await api('options', { token: first.token });
    assert.equal(before.status, 200);
    assert.deepEqual(await before.json(), { factors: [] });
    if (process.env.LDOS_FIXTURE_CHROMIUM)
      await proofInBrowser(origin, first, null, request, process.env.LDOS_FIXTURE_CHROMIUM);
    const device = await enrollAuthenticator(first.token); // Independent identity-provider setup only.
    const factor = device.path.split('/').at(-1);
    assert.deepEqual(await (await api('options', { token: first.token })).json(), { factors: [] });
    assert.equal((await api('challenge', { token: first.token, body: { factor } })).status, 403);
    const independentlyVerified = await device.verify();
    const login = await signInAtProvider(authOrigin, first);
    assert.deepEqual(
      (await (await api('options', { token: login })).json()).factors.map((f) => f.id),
      [factor],
    );
    assert.equal((await api('challenge', { token: login, body: { factor: randomUUID() } })).status, 403);
    assert.equal(
      (await api('challenge', { token: login, body: { factor }, site: 'https://outside.invalid' })).status,
      403,
    );
    assert.equal(
      (await api('challenge', { token: login, body: { factor, subject: first.subject } })).status,
      400,
    );
    const body = await challenge(login, device);
    assert.equal((await api('confirm', { token: outsider.token, body })).status, 403);
    await admin.query(
      "ALTER TABLE ldos_workspace.session_events ADD CONSTRAINT fixture_refuse_login CHECK(event<>'signed_in') NOT VALID",
    );
    try {
      const failed = await api('confirm', { token: login, body });
      assert.equal(failed.status, 503);
      assert.equal(failed.headers.has('set-cookie'), false);
      assert.equal(await count('ldos_app_auth.sessions'), 0);
    } finally {
      await admin.query('ALTER TABLE ldos_workspace.session_events DROP CONSTRAINT fixture_refuse_login');
    }
    // Keep the genuine provider evidence and shorten only the accepted deadline
    // inside this uncommitted test transaction.
    const delayed = await pools.workspace.connect();
    try {
      await delayed.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const expiry = (await admin.query("SELECT clock_timestamp()+interval '2 seconds' AS expiry")).rows[0]
        .expiry;
      const args = [...verifiedIssue.values];
      args[4] = expiry;
      assert.ok((await delayed.query(verifiedIssue.sql, args)).rows[0].expiry);
      await admin.query(
        'SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))',
        [expiry],
      );
      await assert.rejects(delayed.query('COMMIT'), { code: '42501' });
    } finally {
      delayed.release(true);
    }
    assert.equal(await count('ldos_app_auth.sessions'), 0);
    const successful = await Promise.all([
      api('confirm', { token: login, body }),
      api('confirm', { token: login, body }),
    ]);
    const cookie = sessionCookie(successful[0]);
    assert.ok(cookie === sessionCookie(successful[1]));
    assert.deepEqual(await successful[0].json(), { state: 'signed_in' });
    const inspect = await api('', { cookie });
    assert.equal(inspect.status, 200);
    const info = await inspect.json();
    assert.deepEqual(
      Object.keys(info).sort(),
      [
        'applicationReference',
        'assignedCounties',
        'counties',
        'expiresAt',
        ...(parcelLookup ? ['parcelSearchAvailable'] : []),
      ].sort(),
    );
    assert.equal(info.applicationReference, request);
    assert.equal(info.assignedCounties, 0);
    assert.deepEqual(info.counties, []);
    assert.ok(Date.parse(info.expiresAt) > Date.now() && Date.parse(info.expiresAt) <= Date.now() + 900000);
    assert.equal(await count('ldos_app_auth.sessions'), 1);
    assert.equal(await count("ldos_workspace.session_events WHERE event='signed_in'"), 1);
    assert.equal((await api('logout', { cookie, site: 'https://outside.invalid' })).status, 403);
    assert.equal((await api('', { cookie })).status, 200);
    await assert.rejects(pools.workspace.query('SELECT * FROM ldos_app_auth.sessions'), { code: '42501' });
    await assert.rejects(pools.workspace.query('SELECT * FROM ldos_app_auth.county_grants'), {
      code: '42501',
    });
    const alternate = await enrollAuthenticator(independentlyVerified);
    await alternate.verify();
    if (process.env.LDOS_FIXTURE_CHROMIUM)
      await proofInBrowser(origin, first, device, request, process.env.LDOS_FIXTURE_CHROMIUM);
    const removed = await fetch(authOrigin + device.path, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + independentlyVerified },
    });
    assert.ok(removed.ok);
    assert.equal((await api('', { cookie })).status, 401); // Another verified TOTP factor still exists.
    const sample = { county: '48453', by: 'id', term: '00000000000000041' };
    if (parcelLookup) assert.equal((await api('search', { cookie, body: sample })).status, 401);
    const end = await api('logout', { cookie });
    assert.equal(end.status, 200);
    assert.match(end.headers.get('set-cookie'), /Max-Age=0$/);
    assert.equal((await api('logout', { cookie })).status, 200);
    assert.equal((await api('', { cookie })).status, 401);
    const later = await signInAtProvider(authOrigin, first);
    const body2 = await challenge(later, alternate);
    let cookie2 = sessionCookie(await api('confirm', { token: later, body: body2 }));
    assert.ok(cookie !== cookie2);
    assert.equal((await api('', { cookie: cookie2 })).status, 200);
    const parcelChecks = parcelLookup?.createParcelChecks({
      admin,
      pools,
      lookup: (body) => api('search', { cookie: cookie2, body }),
    });
    const bexarChecks = bexar?.createBexarChecks({
      admin, pools, source: publicSource, api: (body) => api('search-bexar', { cookie: cookie2, body }),
    });
    const savedChecks = savedParcels?.createSavedParcelChecks({
      request: (operation, body) => api(operation, { cookie: cookie2, body }),
      admin,
      pools,
      source: publicSource,
      issuer: provider.projectUrl + '/auth/v1',
      member: first.subject,
      other: second.subject,
      async signInAgain() {
        const previous = cookie2;
        assert.equal((await api('logout', { cookie: previous })).status, 200);
        const signedOut = await api('list-saved', { cookie: previous, body: { county: '48029', after: '' } });
        assert.equal(signedOut.status, 401);
        assert.equal((await api('list-board', { cookie: previous, body: { county: '48029', after: '', stage: '' } })).status, 401);
        assert.equal((await api('list-followups', { cookie: previous, body: { county: '48029', view: 'attention', after: '', stage: '' } })).status, 401);
        const token = await signInAtProvider(authOrigin, first);
        cookie2 = sessionCookie(await api('confirm', { token, body: await challenge(token, alternate) }));
        assert.notEqual(cookie2, previous);
      },
    });
    if (savedChecks) await savedChecks.denied(403);
    if (bexarChecks) await bexarChecks.denied();
    if (parcelChecks) await parcelChecks.denied('48453');
    const checkSuspendedCounties =
      countyAccess &&
      (await countyAccess.exercisePilotCountyAccess({
        admin,
        pools,
        origin,
        request,
        first,
        second,
        memberDevice: alternate,
        countyActors,
        parcelChecks,
        exerciseParcelScreen: parcelLookup?.exerciseParcelScreen,
        bexarChecks,
        savedChecks,
        exerciseBexarScreen: bexar && ((owner, member, signInAgain) =>
          bexar.exerciseBexarScreen(owner, member, savedChecks?.exerciseScreen, signInAgain)),
        memberStatus: async () => (await api('', { cookie: cookie2 })).json(),
      }));
    await admin.query("UPDATE ldos_app_auth.accounts SET account_state='suspended' WHERE subject=$1", [
      first.subject,
    ]);
    assert.equal((await api('', { cookie: cookie2 })).status, 401);
    if (savedChecks) await savedChecks.denied(401);
    if (parcelLookup) assert.equal((await api('search', { cookie: cookie2, body: sample })).status, 401);
    if (checkSuspendedCounties) await checkSuspendedCounties();
    assert.equal((await api('options', { token: later })).status, 403);
    await admin.query("UPDATE ldos_app_auth.accounts SET account_state='active' WHERE subject=$1", [
      first.subject,
    ]);
    assert.equal((await api('', { cookie: cookie2 })).status, 401);
    assert.equal((await api('confirm', { token: later, body: body2 })).status, 403);
    assert.equal((await api('logout', { cookie: cookie2 })).status, 200);
    assert.equal(await count("ldos_app_auth.sessions WHERE session_state='active'"), 0);
    assert.equal(
      await count(
        countyAccess
          ? "ldos_app_auth.county_grants WHERE grant_state='allowed'"
          : 'ldos_app_auth.county_grants',
      ),
      0,
    );
  } finally {
    await app.close();
    workspace.close();
  }
}
