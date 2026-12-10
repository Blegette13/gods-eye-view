import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPilotInvitations } from '../../server/providers/bdp-pilot-invitations.js';
import {
  createInvitationKeys,
  createInboxInvitationIssuer,
  createRecipientInbox,
} from '../../server/providers/bdp-invitation-inbox.js';
import {
  createInvitationMailDirectory,
  createInvitationMailTransport,
  createInvitationNotificationWorker,
} from '../../server/providers/bdp-invitation-notifications.js';
import {
  approveSuspendedEnrollment,
  createEnrollmentReviewEvidence,
  executeSuspendedEnrollment,
} from '../../server/providers/bdp-suspended-enrollment.js';
import { createPilotActivation } from '../../server/providers/bdp-pilot-activation.js';
import { startDisposableInvitationInbox } from '../../server/standalone/pilot-invitation-inbox-dev.mjs';
import { waitForEnrollmentReviewClock } from './suspended-enrollment-scenario.mjs';

export async function installRecipientInbox(admin, pools, openPool) {
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsRecipientInboxDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
  const password = randomBytes(32).toString('hex');
  await admin.query("ALTER ROLE ldos_invitation_mail_login PASSWORD '" + password + "'");
  pools.mail = openPool('ldos_invitation_mail_login', password);
}

async function startTestMailbox(apiKey) {
  const messages = new Map();
  let submissions = 0;
  const server = createServer(async (req, res) => {
    const key = req.headers['idempotency-key'];
    if (
      req.url !== '/emails' ||
      req.method !== 'POST' ||
      req.headers.authorization !== 'Bearer ' + apiKey ||
      typeof key !== 'string'
    ) {
      res.writeHead(403).end();
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) {
        res.writeHead(413).end();
        return;
      }
    }
    const first = !messages.has(key);
    if (first) messages.set(key, { id: randomUUID(), body });
    const entry = messages.get(key);
    if (entry.body !== body) {
      res.writeHead(409).end();
      return;
    }
    submissions++;
    // The relay accepted the first message, but its acknowledgment did not reach the worker.
    if (first) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: entry.id }));
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  return {
    messages,
    submissions: () => submissions,
    async fetchImpl(url, init) {
      assert.equal(url, 'https://api.resend.com/emails');
      return fetch('http://127.0.0.1:' + server.address().port + '/emails', init);
    },
    close: () => new Promise((ok) => server.close(ok)),
  };
}

async function exerciseBrowser(url, authOrigin, credentials, executablePath) {
  assert.ok(isAbsolute(executablePath));
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844 });
    await page.setRequestInterception(true);
    const origins = new Set([new URL(url).origin, authOrigin]);
    const replies = [];
    page.on('response', (reply) => {
      const path = new URL(reply.url()).pathname;
      if (['/token', '/api/pilot/invitations', '/pilot/config'].includes(path))
        replies.push([path, reply.status()]);
    });
    page.on('request', (req) => {
      if (origins.has(new URL(req.url()).origin)) void req.continue();
      else void req.abort();
    });
    await page.goto(url);
    await page.type('#email', credentials.email);
    await page.type('#password', credentials.password);
    await page.click('#login-form button');
    try {
      await page.waitForSelector('#items li button', { visible: true, timeout: 12000 });
    } catch {
      throw new Error(
        'Browser sign-in did not reach the inbox. ' +
          (await page.$eval('#status', (node) => node.textContent)) +
          ' HTTP ' +
          JSON.stringify(replies),
      );
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.$eval('#items li button', (button) => button.textContent), 'Request review');
    await page.click('#items li button');
    await page.waitForFunction(
      () => document.querySelector('#items strong')?.textContent === 'Application submitted',
      { timeout: 12000 },
    );
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await page.click('#signout');
    await page.waitForSelector('#signin:not([hidden])');
  } finally {
    await browser.close();
  }
}

async function countDelivery(admin, id) {
  return (
    await admin.query(
      'SELECT (SELECT count(*)::int FROM ldos_app_auth.enrollment_invitations WHERE invite_id=$1) AS issued,' +
        '(SELECT count(*)::int FROM ldos_enrollment.inbox_deliveries WHERE invite_id=$1) AS inbox,' +
        '(SELECT count(*)::int FROM ldos_enrollment.invitation_notices WHERE invite_id=$1) AS mail',
      [id],
    )
  ).rows[0];
}

export async function exerciseInvitationDelivery(
  {
    admin,
    pools,
    provider,
    issuer,
    authOrigin,
    lookupTestDirectoryUser,
    createTestUser,
    enrollAuthenticator,
    roster,
    verifyReviewer,
    reviewerCredentials,
    nextReviewerCode,
  },
  owner,
  activationProof,
  afterActivation,
  projectProof,
) {
  const [sponsor, first, outsider] = await Promise.all([
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ]);
  const [ownerDevice, teamDevice] = await Promise.all([
    enrollAuthenticator(owner.token),
    enrollAuthenticator(sponsor.token),
  ]);
  const [ownerToken, teamToken] = await Promise.all([ownerDevice.verify(), teamDevice.verify()]);
  const service = createPilotInvitations({
    provider,
    verifierPool: pools.provider,
    issuerPool: pools.issuer,
    managerPool: pools.manager,
  });
  const original = { version: 'pilot-1', key: randomBytes(32) };
  const next = { version: 'pilot-2', key: randomBytes(32) };
  const oldKeys = createInvitationKeys(original.version, [original]);
  const issue = createInboxInvitationIssuer({
    provider,
    verifierPool: pools.provider,
    issuerPool: pools.issuer,
    keys: oldKeys,
  });
  assert.ok(await service.designateSponsor(ownerToken, sponsor.subject));
  const removed = await issue(teamToken, outsider.subject);
  assert.ok(removed);
  assert.ok(await service.removeSponsor(ownerToken, sponsor.subject));

  const id = randomUUID();
  if (activationProof) await activationProof.shortenTestInvitation(admin);
  await admin.query(
    'ALTER TABLE ldos_enrollment.invitation_notices ADD CONSTRAINT fixture_block_notice CHECK(false) NOT VALID',
  );
  try {
    assert.equal(await issue(ownerToken, first.subject, id), null);
  } finally {
    await admin.query('ALTER TABLE ldos_enrollment.invitation_notices DROP CONSTRAINT fixture_block_notice');
  }
  assert.deepEqual(await countDelivery(admin, id), { issued: 0, inbox: 0, mail: 0 });
  const keys = createInvitationKeys(next.version, [next, original]);
  const restartedIssuer = createInboxInvitationIssuer({
    provider,
    verifierPool: pools.provider,
    issuerPool: pools.issuer,
    keys,
  });
  const duplicate = await Promise.all([
    issue(ownerToken, first.subject, id),
    restartedIssuer(ownerToken, first.subject, id),
  ]);
  assert.deepEqual(duplicate, [id, id]);
  assert.deepEqual(await countDelivery(admin, id), { issued: 1, inbox: 1, mail: 1 });

  if (activationProof) await activationProof.restoreInvitationWindow(admin);
  // A new recipient service starts after issuance, with a new active key and the previous verification key.
  const inbox = createRecipientInbox({ provider, pool: pools.provider, keys });
  const activationConfig = {
    provider,
    reviewerSubject: roster.candidateSubject,
    verifierPool: pools.provider,
    reviewerPool: pools.reviewer,
    writerPool: pools.activation,
  };
  const activation = activationProof && createPilotActivation(activationConfig);
  const app = await startDisposableInvitationInbox({
    activation,
    inbox,
    authOrigin,
    publishableKey: provider.publishableKey,
  });
  const origin = new URL(app.url).origin;
  const api = (token, suffix = '', method = 'GET') =>
    fetch(origin + '/api/pilot/invitations' + suffix, {
      method,
      headers: {
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(method === 'POST' && { Origin: origin }),
      },
    });
  const mailKey = 're_fixture_' + randomBytes(12).toString('hex');
  let mailbox;
  try {
    mailbox = await startTestMailbox(mailKey);
    const lookupAddress = createInvitationMailDirectory(issuer, lookupTestDirectoryUser);
    const send = createInvitationMailTransport({
      from: 'pilot@example.invalid',
      apiKey: mailKey,
      inboxUrl: app.url,
      fetchImpl: mailbox.fetchImpl,
    });
    const newWorker = () => createInvitationNotificationWorker({ pool: pools.mail, lookupAddress, send });
    const abandoned = (await pools.mail.query('SELECT * FROM ldos_enrollment.claim_invitation_notice()'))
      .rows[0];
    assert.equal(abandoned.invite_id, id);
    assert.equal(await newWorker().processOne(), 'idle');
    await admin.query(
      "UPDATE ldos_enrollment.invitation_notices SET lease_until=clock_timestamp()-interval '1 second' WHERE invite_id=$1",
      [id],
    );
    assert.equal(await newWorker().processOne(), 'retry');
    const lateAck = await pools.mail.query(
      'SELECT ldos_enrollment.finish_invitation_notice($1,$2,true) AS recorded',
      [id, abandoned.lease],
    );
    assert.deepEqual(lateAck.rows, [{ recorded: false }]);
    const listed = await (await api(first.token)).json();
    assert.deepEqual(
      listed.invitations.map((i) => i.id),
      [id],
    );
    assert.deepEqual(Object.keys(listed.invitations[0]).sort(), ['expiresAt', 'id', 'issuedAt', 'state']);
    assert.equal(listed.invitations[0].state, 'pending');
    assert.equal((await api(null)).status, 401);
    assert.deepEqual((await (await api(outsider.token)).json()).invitations, []);
    assert.equal((await api(outsider.token, '/' + id + '/accept', 'POST')).status, 404);
    assert.equal((await api(outsider.token, '/' + removed + '/accept', 'POST')).status, 404);
    assert.equal((await api(first.token, '?subject=' + outsider.subject)).status, 400);
    const disputed = await fetch(origin + '/api/pilot/invitations/' + id + '/accept', {
      method: 'POST',
      headers: { Origin: 'https://unrelated.example', Authorization: 'Bearer ' + first.token },
    });
    assert.equal(disputed.status, 403);
    assert.deepEqual(
      (await admin.query('SELECT count(*)::int AS n FROM ldos_app_auth.enrollment_requests')).rows,
      [{ n: 0 }],
    );

    const leased = await admin.query(
      'SELECT attempts,accepted_at,lease FROM ldos_enrollment.invitation_notices WHERE invite_id=$1',
      [id],
    );
    assert.deepEqual(leased.rows, [{ attempts: 2, accepted_at: null, lease: null }]);
    await admin.query(
      'UPDATE ldos_enrollment.invitation_notices SET next_attempt=clock_timestamp() WHERE invite_id=$1',
      [id],
    );
    const controller = new AbortController();
    const running = newWorker().run(controller.signal);
    try {
      for (let i = 0; i < 60; i++) {
        const { rows } = await admin.query(
          'SELECT accepted_at FROM ldos_enrollment.invitation_notices WHERE invite_id=$1',
          [id],
        );
        if (rows[0].accepted_at) break;
        await delay(100);
      }
    } finally {
      controller.abort();
      await running;
    }
    assert.equal(await newWorker().processOne(), 'idle');
    assert.equal(mailbox.submissions(), 2);
    assert.equal(mailbox.messages.size, 1);
    const mail = JSON.parse(mailbox.messages.get('pilot-invitation/' + id).body);
    assert.deepEqual(mail.to, [first.credentials.email]);
    assert.ok(mail.text.endsWith(app.url));
    assert.equal(
      mail.text.includes(id) || mail.text.includes(first.token) || mail.text.includes(first.subject),
      false,
    );
    const landing = await fetch(app.url);
    assert.equal(landing.status, 200);
    assert.equal(landing.headers.get('referrer-policy'), 'no-referrer');
    assert.match(await landing.text(), /Sign in to view your invitations/);
    assert.equal(
      (await admin.query('SELECT count(*)::int AS n FROM ldos_app_auth.enrollment_requests')).rows[0].n,
      0,
    );

    const preflight = await fetch(authOrigin + '/token?grant_type=password', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'apikey,content-type',
      },
    });
    assert.ok(preflight.ok);
    assert.ok([origin, '*'].includes(preflight.headers.get('access-control-allow-origin')));
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /apikey/i);
    const login = await fetch(authOrigin + '/token?grant_type=password', {
      method: 'POST',
      headers: {
        Origin: origin,
        apikey: provider.publishableKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(first.credentials),
    });
    assert.equal(login.status, 200);
    const freshToken = (await login.json()).access_token;
    assert.equal((await api(freshToken)).status, 200);
    const noOldKey = createRecipientInbox({
      provider,
      pool: pools.provider,
      keys: createInvitationKeys(next.version, [next]),
    });
    await assert.rejects(noOldKey.accept(first.token, id), /key unavailable/);
    if (process.env.LDOS_FIXTURE_CHROMIUM)
      await exerciseBrowser(app.url, authOrigin, first.credentials, process.env.LDOS_FIXTURE_CHROMIUM);
    const results = await Promise.all([
      api(first.token, '/' + id + '/accept', 'POST'),
      api(first.token, '/' + id + '/accept', 'POST'),
    ]);
    for (const result of results) {
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { state: 'submitted' });
    }
    assert.deepEqual(await noOldKey.accept(first.token, id), { status: 200, state: 'submitted' });
    assert.equal((await (await api(first.token)).json()).invitations[0].state, 'submitted');
    const requests = await admin.query(
      'SELECT q.request_id,e.invitation_sponsor FROM ldos_app_auth.enrollment_requests q ' +
        "JOIN ldos_app_auth.enrollment_audit_events e USING(request_id,subject) WHERE q.invite_id=$1 AND e.event_type='requested'",
      [id],
    );
    assert.equal(requests.rowCount, 1);
    assert.equal(requests.rows[0].invitation_sponsor, owner.subject);
    const request = requests.rows[0].request_id;
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM ldos_app_auth.accounts')).rows[0].n, 0);
    await waitForEnrollmentReviewClock(admin, request);
    const enrollmentToken = await verifyReviewer();
    const proof = await createEnrollmentReviewEvidence(
      provider,
      roster.candidateSubject,
      pools.provider,
    )(enrollmentToken, request);
    assert.ok(proof);
    assert.equal(await approveSuspendedEnrollment(pools.reviewer, request, proof), proof);
    assert.equal((await (await api(first.token)).json()).invitations[0].applicationStatus, 'approved');
    assert.equal(await executeSuspendedEnrollment(pools.enrollment, request, proof), first.subject);
    assert.equal(
      (await (await api(first.token)).json()).invitations[0].applicationStatus,
      'awaiting_activation',
    );
    assert.deepEqual((await admin.query('SELECT account_state,revision FROM ldos_app_auth.accounts')).rows, [
      { account_state: 'suspended', revision: '1' },
    ]);
    await assert.rejects(pools.mail.query('SELECT subject FROM ldos_app_auth.accounts'), { code: '42501' });
    const sent = await admin.query(
      'SELECT attempts, accepted_at IS NOT NULL AS accepted FROM ldos_enrollment.invitation_notices WHERE invite_id=$1',
      [id],
    );
    assert.deepEqual(sent.rows, [{ attempts: 3, accepted: true }]);

    // The inbox must also allow an older invitation to be found when a recipient
    // has more than one page. Removing this designation withdraws the whole batch.
    assert.ok(await service.designateSponsor(ownerToken, sponsor.subject));
    const batch = [];
    for (let i = 0; i < 21; i++) batch.push(await restartedIssuer(teamToken, outsider.subject));
    assert.ok(batch.every(Boolean));
    const firstPage = await (await api(outsider.token)).json();
    assert.equal(firstPage.invitations.length, 20);
    assert.equal(firstPage.next, firstPage.invitations.at(-1).id);
    const secondPage = await (await api(outsider.token, '?before=' + firstPage.next)).json();
    assert.equal(secondPage.next, null);
    assert.deepEqual(
      [...firstPage.invitations, ...secondPage.invitations].map((item) => item.id),
      batch.reverse(),
    );
    assert.deepEqual((await (await api(outsider.token, '?before=' + id)).json()).invitations, []);
    assert.ok(await service.removeSponsor(ownerToken, sponsor.subject));
    assert.deepEqual((await (await api(outsider.token)).json()).invitations, []);
    assert.equal(await newWorker().processOne(), 'idle');
    if (activationProof)
      return await activationProof.exercisePilotActivation({
        admin,
        pools,
        provider,
        roster,
        origin,
        request,
        first,
        outsider,
        ownerToken,
        enrollmentToken,
        reviewerCredentials,
        nextReviewerCode,
        activation,
        activationConfig,
        projectProof: projectProof && ((actors) =>
          projectProof({ ...actors, provider, authOrigin, enrollAuthenticator, inbox, admin, pools })),
        afterActivation:
          afterActivation &&
          ((members) =>
            afterActivation({
              ...members,
              admin,
              pools,
              provider,
              authOrigin,
              inbox,
              activation,
              enrollAuthenticator,
              countyActors: {
                owner,
                ownerToken,
                ownerDevice,
                sponsor,
                teamToken,
                teamDevice,
                enrollmentToken,
                invitations: service,
              },
            })),
        issue: restartedIssuer,
        inbox,
        createTestUser,
        verifyReviewer,
      });
  } finally {
    try {
      if (mailbox) await mailbox.close();
    } finally {
      await app.close();
    }
  }
}
