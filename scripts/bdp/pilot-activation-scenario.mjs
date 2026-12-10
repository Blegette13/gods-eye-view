import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createPilotActivation } from '../../server/providers/bdp-pilot-activation.js';
import {
  approveSuspendedEnrollment,
  createEnrollmentReviewEvidence,
  executeSuspendedEnrollment,
} from '../../server/providers/bdp-suspended-enrollment.js';
import { waitForEnrollmentReviewClock } from './suspended-enrollment-scenario.mjs';

export async function installPilotActivation(admin, pools, openPool) {
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotActivationDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
  const password = randomBytes(32).toString('hex');
  await admin.query("ALTER ROLE ldos_activation_executor PASSWORD '" + password + "'");
  pools.activation = openPool('ldos_activation_executor', password);
}

// The first real invitation has a shorter lifetime so activation after its
// original deadline can be exercised without a twenty-minute test.
export async function shortenTestInvitation(admin) {
  await admin.query(
    'CREATE FUNCTION ldos_enrollment.fixture_short_invite() RETURNS trigger LANGUAGE plpgsql AS $$ ' +
      "BEGIN NEW.expires_at:=clock_timestamp()+interval '72 seconds'; RETURN NEW; END $$; " +
      'CREATE TRIGGER fixture_short_invite BEFORE INSERT ON ldos_app_auth.enrollment_invitations ' +
      'FOR EACH ROW EXECUTE FUNCTION ldos_enrollment.fixture_short_invite()',
  );
}
export async function restoreInvitationWindow(admin) {
  await admin.query(
    'DROP TRIGGER fixture_short_invite ON ldos_app_auth.enrollment_invitations; DROP FUNCTION ldos_enrollment.fixture_short_invite()',
  );
}

async function browserActivation(
  { origin, request, reviewerCredentials, first, nextReviewerCode },
  executablePath,
) {
  assert.ok(isAbsolute(executablePath));
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
  });
  try {
    const applicant = await browser.newPage();
    await applicant.setViewport({ width: 390, height: 844 });
    await applicant.goto(origin + '/pilot/invitations');
    await applicant.type('#email', first.credentials.email);
    await applicant.type('#password', first.credentials.password);
    await applicant.click('#login-form button');
    await applicant.waitForFunction(
      () => document.querySelector('#items strong')?.textContent === 'Awaiting activation',
    );
    assert.ok((await applicant.$eval('#items small', (e) => e.textContent)).includes(request));
    const page = await browser.newPage();
    // Lose one browser acknowledgment after the real database transaction succeeds.
    await page.evaluateOnNewDocument(() => {
      const original = window.fetch.bind(window);
      let drop = true;
      window.fetch = async (...args) => {
        const reply = await original(...args);
        if (drop && reply.ok && new URL(reply.url).pathname.endsWith('/confirm')) {
          drop = false;
          await reply.arrayBuffer();
          throw new TypeError('Fixture interrupted the committed confirmation');
        }
        return reply;
      };
    });
    await page.goto(origin + '/pilot/activation');
    await page.type('#reviewer-email', reviewerCredentials.email);
    await page.type('#reviewer-password', reviewerCredentials.password);
    await page.type('#reference', request);
    const opening = page.waitForResponse(
      (r) => r.url() === origin + '/api/pilot/activation/' + request + '/open',
    );
    await page.click('#open-form button');
    const openReply = await opening;
    assert.equal(openReply.status(), 201);
    const { action } = await openReply.json();
    await page.waitForSelector('#confirm:not([hidden])');
    assert.equal(await page.$eval('#selected', (e) => e.textContent), request);
    const code = await nextReviewerCode();
    await page.type('#code', code);
    await page.click('#confirm-form button');
    try {
      await page.waitForSelector('#retry:not([hidden])', { timeout: 12000 });
      assert.match(await page.$eval('#status', (node) => node.textContent), /response was interrupted/);
      await page.click('#retry');
      await page.waitForFunction(
        () => document.querySelector('#status').textContent.startsWith('Pilot account active.'),
        { timeout: 12000 },
      );
    } catch {
      throw new Error('Reviewer page: ' + (await page.$eval('#status', (node) => node.textContent)));
    }
    await applicant.click('#refresh');
    await applicant.waitForFunction(
      () => document.querySelector('#items strong')?.textContent === 'Pilot account active',
    );
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await page.click('#restart');
    await page.waitForSelector('#start:not([hidden])');
    return action;
  } finally {
    await browser.close();
  }
}

async function waitForFactorClock(admin, action) {
  await admin.query(
    "SELECT pg_sleep(greatest(0,extract(epoch FROM date_trunc('second',opened_at)+interval '1 second'-clock_timestamp()))) FROM ldos_enrollment.activation_actions WHERE action_id=$1",
    [action],
  );
}

async function state(admin, request) {
  const { rows } = await admin.query(
    'SELECT q.request_state,a.account_state,a.revision,' +
      "(SELECT count(*)::int FROM ldos_app_auth.enrollment_audit_events e WHERE e.request_id=q.request_id AND e.event_type='activated') AS activations " +
      'FROM ldos_app_auth.enrollment_requests q JOIN ldos_app_auth.accounts a USING(subject) WHERE q.request_id=$1',
    [request],
  );
  return rows[0];
}

export async function exercisePilotActivation(context) {
  const {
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
    activation,
    activationConfig,
    issue,
    inbox,
    createTestUser,
    verifyReviewer,
  } = context;
  const post = (operation, id, token, site = origin) =>
    fetch(origin + '/api/pilot/activation/' + id + '/' + operation, {
      method: 'POST',
      headers: { Origin: site, ...(token && { Authorization: 'Bearer ' + token }) },
    });
  const suspended = {
    request_state: 'enrolled_suspended',
    account_state: 'suspended',
    revision: '1',
    activations: 0,
  };
  assert.deepEqual(await state(admin, request), suspended);
  // The already completed enrollment survives the end of the intake window.
  await admin.query(
    'SELECT pg_sleep(greatest(0,extract(epoch FROM expires_at-clock_timestamp()))) FROM ldos_app_auth.enrollment_requests WHERE request_id=$1',
    [request],
  );
  assert.equal((await inbox.list(first.token)).invitations[0].applicationStatus, 'awaiting_activation');
  assert.equal((await post('open', request, null)).status, 401);
  for (const token of [first.token, outsider.token, ownerToken])
    assert.equal((await post('open', request, token)).status, 403);
  assert.equal((await post('open', request, enrollmentToken, 'https://other.example')).status, 403);
  assert.equal((await post('open', randomUUID(), enrollmentToken)).status, 409);
  const opening = await post('open', request, enrollmentToken);
  assert.equal(opening.status, 201);
  const { action } = await opening.json();
  assert.equal((await post('confirm', action, enrollmentToken)).status, 409);
  assert.equal((await post('confirm', action, ownerToken)).status, 403);
  await waitForFactorClock(admin, action);
  let token = await verifyReviewer();
  let expiry;
  const shortEvidence = {
    async query(sql, values) {
      if (sql.includes('record_activation_evidence')) {
        expiry = (await admin.query("SELECT clock_timestamp()+interval '6 seconds' AS deadline")).rows[0]
          .deadline;
        return pools.provider.query(sql, [...values.slice(0, -1), expiry]);
      }
      return pools.provider.query(sql, values);
    },
  };
  const shortAction = createPilotActivation({ ...activationConfig, verifierPool: shortEvidence });
  await admin.query(
    "ALTER TABLE ldos_app_auth.enrollment_audit_events ADD CONSTRAINT fixture_reject_activation CHECK(event_type<>'activated') NOT VALID",
  );
  try {
    assert.equal((await shortAction.confirm(token, action)).status, 409);
  } finally {
    await admin.query(
      'ALTER TABLE ldos_app_auth.enrollment_audit_events DROP CONSTRAINT fixture_reject_activation',
    );
  }
  assert.deepEqual(await state(admin, request), suspended);
  const approved = await admin.query(
    "SELECT p.approval_state FROM ldos_app_auth.enrollment_approvals p WHERE p.request_id=$1 AND p.purpose='activate'",
    [request],
  );
  assert.deepEqual(approved.rows, [{ approval_state: 'unconsumed' }]);
  const {
    rows: [short],
  } = await admin.query('SELECT receipt_id FROM ldos_enrollment.review_evidence WHERE activation_action=$1', [
    action,
  ]);
  const delayed = await pools.activation.connect();
  try {
    await delayed.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    assert.equal(
      (
        await delayed.query('SELECT ldos_enrollment.activate_account($1,$2) AS action', [
          action,
          short.receipt_id,
        ])
      ).rows[0].action,
      action,
    );
    await admin.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))', [
      expiry,
    ]);
    await assert.rejects(delayed.query('COMMIT'), { code: '42501' });
  } finally {
    delayed.release(true);
  }
  assert.deepEqual(await state(admin, request), suspended);
  assert.equal((await post('confirm', action, token)).status, 409);
  let committed;
  if (process.env.LDOS_FIXTURE_CHROMIUM) {
    committed = await browserActivation(context, process.env.LDOS_FIXTURE_CHROMIUM);
  } else {
    const reopened = await post('open', request, token);
    assert.equal(reopened.status, 201);
    committed = (await reopened.json()).action;
    await waitForFactorClock(admin, committed);
    token = await verifyReviewer();
  }
  const confirms = await Promise.all([post('confirm', committed, token), post('confirm', committed, token)]);
  for (const response of confirms) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { state: 'active' });
  }
  assert.deepEqual(await state(admin, request), {
    request_state: 'activated',
    account_state: 'active',
    revision: '2',
    activations: 1,
  });
  assert.equal((await inbox.list(first.token)).invitations[0].applicationStatus, 'active');
  assert.equal((await inbox.list(outsider.token)).invitations.length, 0);
  const audits = await admin.query(
    "SELECT event_type,reviewer_subject FROM ldos_app_auth.enrollment_audit_events WHERE request_id=$1 AND event_type IN ('enrolled_suspended','activated') ORDER BY occurred_at",
    [request],
  );
  assert.deepEqual(
    audits.rows,
    ['enrolled_suspended', 'activated'].map((event_type) => ({
      event_type,
      reviewer_subject: roster.candidateSubject,
    })),
  );
  assert.equal((await post('open', request, token)).status, 409);
  await assert.rejects(pools.activation.query('SELECT subject FROM ldos_app_auth.accounts'), {
    code: '42501',
  });
  await assert.rejects(
    pools.enrollment.query('SELECT ldos_enrollment.activate_account($1,$2)', [action, randomUUID()]),
    { code: '42501' },
  );

  async function enrollNext() {
    const person = await createTestUser();
    const invite = await issue(ownerToken, person.subject);
    assert.ok(invite);
    assert.equal((await inbox.accept(person.token, invite)).status, 200);
    const requestId = (await inbox.list(person.token)).invitations[0].requestId;
    await waitForEnrollmentReviewClock(admin, requestId);
    const review = await verifyReviewer();
    const evidence = await createEnrollmentReviewEvidence(
      provider,
      roster.candidateSubject,
      pools.provider,
    )(review, requestId);
    assert.equal(await approveSuspendedEnrollment(pools.reviewer, requestId, evidence), evidence);
    assert.equal(await executeSuspendedEnrollment(pools.enrollment, requestId, evidence), person.subject);
    const opened = await activation.open(review, requestId);
    assert.equal(opened.status, 201);
    return { person, requestId, opened };
  }

  if (context.projectProof) {
    const extra = [];
    for (let i = 0; i < 3; i++) {
      const { person, opened } = await enrollNext();
      await waitForFactorClock(admin, opened.action);
      assert.equal((await activation.confirm(await verifyReviewer(), opened.action)).status, 200);
      extra.push(person);
    }
    await context.projectProof({ first, extra });
    return;
  }

  // Hold a second genuine approval before execution, then revoke its reviewer.
  const { person: second, requestId: secondRequest, opened } = await enrollNext();
  await waitForFactorClock(admin, opened.action);
  const secondToken = await verifyReviewer();
  let pendingReceipt;
  const holdWriter = {
    query: async (_sql, values) => {
      pendingReceipt = values[1];
      return { rows: [] };
    },
  };
  const held = createPilotActivation({ ...activationConfig, writerPool: holdWriter });
  assert.equal((await held.confirm(secondToken, opened.action)).status, 409);
  assert.ok(pendingReceipt);
  assert.deepEqual(await state(admin, secondRequest), suspended);
  return async () => {
    await assert.rejects(
      pools.activation.query('SELECT ldos_enrollment.activate_account($1,$2)', [
        opened.action,
        pendingReceipt,
      ]),
      { code: '42501' },
    );
    assert.equal((await activation.confirm(secondToken, opened.action)).status, 409);
    assert.deepEqual(await state(admin, secondRequest), suspended);
    assert.equal((await inbox.list(second.token)).invitations[0].applicationStatus, 'awaiting_activation');
    assert.equal((await inbox.list(first.token)).invitations[0].applicationStatus, 'active');
    if (context.afterActivation) await context.afterActivation({ first, second, outsider, request });
  };
}
