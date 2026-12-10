import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createInvitationKeys,
  createRecipientInbox,
} from '../../../server/providers/bdp-invitation-inbox.js';
import {
  createInvitationMailDirectory,
  createInvitationMailTransport,
  createInvitationNotificationWorker,
} from '../../../server/providers/bdp-invitation-notifications.js';

const project = 'https://testpilotfixture.supabase.co';
const issuer = project + '/auth/v1';
const subject = randomUUID();
const invitation = randomUUID();
const token = ['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)].join('.');
const freshUser = () => ({
  id: subject,
  role: 'authenticated',
  is_anonymous: false,
  email: 'recipient+pilot@example.invalid',
  email_confirmed_at: new Date(Date.now() - 60000).toISOString(),
});
const json = (body) => Response.json(body);
const provider = {
  projectUrl: project,
  publishableKey: 'sb_publishable_fixtureonly',
  fetchImpl: async (url, options) => {
    assert.equal(url, issuer + '/user');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    return json(freshUser());
  },
};
const mailConfig = {
  from: 'pilot@example.invalid',
  apiKey: 're_testonly_0123',
  inboxUrl: 'https://land.example.invalid/pilot/invitations',
};

test('invitation verification survives a key rotation and binds project, subject and invitation', () => {
  const first = { version: 'first', key: randomBytes(32) };
  const second = { version: 'second', key: randomBytes(32) };
  const saved = createInvitationKeys('first', [first]).digest('first', issuer, subject, invitation);
  const keys = createInvitationKeys('second', [first, second]);
  first.key.fill(0);
  assert.deepEqual(keys.versions, ['second', 'first']);
  assert.equal(keys.digest('first', issuer, subject, invitation), saved);
  const changed = [
    keys.digest('second', issuer, subject, invitation),
    keys.digest('first', issuer + '2', subject, invitation),
    keys.digest('first', issuer, randomUUID(), invitation),
    keys.digest('first', issuer, subject, randomUUID()),
  ];
  assert.equal(new Set([saved, ...changed]).size, 5);
  assert.throws(() => keys.digest('retired', issuer, subject, invitation), /unavailable/);
});

test('invitation key configuration rejects duplicates, weak keys and an absent active key', () => {
  const entry = { version: 'current', key: randomBytes(32) };
  for (const entries of [
    [],
    [entry, entry],
    [{ ...entry, key: randomBytes(31) }],
    [{ ...entry, version: 'CURRENT' }],
  ]) {
    assert.throws(() => createInvitationKeys('current', entries), TypeError);
  }
});

test('the inbox passes the authenticated recipient to the database and pages with the last returned ID', async () => {
  const dates = { issued_at: new Date(), expires_at: new Date(Date.now() + 60000) };
  const rows = Array.from({ length: 21 }, () => ({
    id: randomUUID(),
    ...dates,
    state: 'pending',
    private_marker: 'internal',
  }));
  let count = 0;
  const inbox = createRecipientInbox({
    provider,
    pool: {
      async query(sql, args) {
        assert.match(sql, /list_inbox_invitations/);
        assert.deepEqual(args, [subject, issuer, count === 0 ? null : rows[19].id]);
        return { rows: count++ === 0 ? rows : rows.slice(20) };
      },
    },
  });
  const first = await inbox.list(token);
  const last = await inbox.list(token, first.next);
  assert.equal(first.invitations.length, 20);
  assert.equal(first.next, rows[19].id);
  assert.equal(last.next, null);
  assert.deepEqual(
    [...first.invitations, ...last.invitations].map((r) => r.id),
    rows.map((r) => r.id),
  );
  assert.deepEqual(Object.keys(first.invitations[0]).sort(), ['expiresAt', 'id', 'issuedAt', 'state']);
});

test('the inbox declines invalid requests and an unavailable invitation without creating an application', async () => {
  let reads = 0;
  const inbox = createRecipientInbox({
    provider,
    pool: {
      async query(sql, args) {
        assert.match(sql, /inbox_submission_binding/);
        assert.deepEqual(args, [invitation, subject, issuer]);
        reads++;
        return { rows: [] };
      },
    },
  });
  assert.deepEqual(await inbox.list(token, 'invalid'), { status: 400 });
  assert.deepEqual(await inbox.list(null), { status: 401 });
  assert.deepEqual(await inbox.accept(token, 'invalid'), { status: 400 });
  assert.deepEqual(await inbox.accept(null, invitation), { status: 401 });
  assert.deepEqual(await inbox.accept(token, invitation), { status: 404 });
  assert.equal(reads, 1);
});

test('mail is addressed using the confirmed account in the fixed project', async () => {
  let calls = 0;
  const directory = createInvitationMailDirectory(issuer, async (id) => {
    calls++;
    assert.equal(id, subject);
    return { data: { user: { ...freshUser(), user_metadata: { email: 'other@example.invalid' } } } };
  });
  assert.equal(await directory(issuer + '2', subject), null);
  assert.equal(await directory(issuer, 'invalid'), null);
  assert.equal(await directory(issuer, subject), freshUser().email);
  assert.equal(calls, 1);
});

test('mail is withheld for unverified, disabled, mismatched or malformed directory results', async () => {
  const badUsers = [
    null,
    { ...freshUser(), id: randomUUID() },
    { ...freshUser(), role: 'anon' },
    { ...freshUser(), is_anonymous: true },
    { ...freshUser(), email_confirmed_at: null },
    { ...freshUser(), email_confirmed_at: new Date(Date.now() + 60000).toISOString() },
    { ...freshUser(), banned_until: new Date(Date.now() + 60000).toISOString() },
    { ...freshUser(), deleted_at: new Date().toISOString() },
    { ...freshUser(), email: 'a@example.invalid\r\nCc: b@example.invalid' },
  ];
  for (const user of badUsers) {
    const directory = createInvitationMailDirectory(issuer, async () => ({ data: { user } }));
    assert.equal(await directory(issuer, subject), null);
  }
  const failed = createInvitationMailDirectory(issuer, async () => ({
    data: { user: freshUser() },
    error: 'unavailable',
  }));
  assert.equal(await failed(issuer, subject), null);
});

test('the mail relay receives a stable retry key and a sign-in link with no invitation parameters', async () => {
  const submissions = [];
  const send = createInvitationMailTransport({
    ...mailConfig,
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.resend.com/emails');
      assert.equal(options.redirect, 'error');
      submissions.push({ key: options.headers['Idempotency-Key'], message: JSON.parse(options.body) });
      return json({ id: randomUUID() });
    },
  });
  assert.equal(await send(invitation, freshUser().email), true);
  assert.equal(await send(invitation, freshUser().email), true);
  assert.deepEqual(submissions[0], submissions[1]);
  const { key, message } = submissions[0];
  assert.equal(key, 'pilot-invitation/' + invitation);
  assert.deepEqual(message.to, [freshUser().email]);
  assert.deepEqual(message.text.match(/https?:\/\/\S+/g), [mailConfig.inboxUrl]);
  for (const privateValue of [invitation, subject, mailConfig.apiKey])
    assert.ok(!message.text.includes(privateValue));
});

test('mail settings reject unsafe senders and links, and delivery requires a valid acknowledgment', async () => {
  for (const config of [
    { from: 'a@example.invalid\n' },
    { inboxUrl: 'http://public.example.invalid/pilot/invitations' },
    { inboxUrl: mailConfig.inboxUrl + '?claim=secret' },
    { inboxUrl: mailConfig.inboxUrl + '#secret' },
  ])
    assert.throws(() => createInvitationMailTransport({ ...mailConfig, ...config }), TypeError);
  for (const reply of [
    new Response(null, { status: 429 }),
    json({ id: 'missing' }),
    new Response('plain text'),
  ]) {
    const send = createInvitationMailTransport({ ...mailConfig, fetchImpl: async () => reply });
    assert.equal(await send(invitation, freshUser().email), false);
  }
  const send = createInvitationMailTransport({ ...mailConfig, fetchImpl: assert.fail });
  assert.equal(await send(invitation, 'a@example.invalid\n'), false);
  assert.equal(await send('invalid', freshUser().email), false);
});

test('a delivery worker rechecks eligibility after directory lookup and records only a confirmed handoff', async () => {
  for (const [address, current, ack, expectedSends] of [
    [null, true, true, 0],
    [freshUser().email, false, true, 0],
    [freshUser().email, true, false, 1],
    [freshUser().email, true, true, 1],
  ]) {
    const lease = randomUUID();
    let sends = 0;
    const pool = {
      async query(sql, args) {
        if (sql.includes('claim_invitation_notice'))
          return { rows: [{ invite_id: invitation, subject, issuer, lease }] };
        if (sql.includes('notice_is_current')) {
          assert.deepEqual(args, [invitation, lease]);
          return { rows: [{ ok: current }] };
        }
        assert.match(sql, /finish_invitation_notice/);
        assert.deepEqual(args, [invitation, lease, Boolean(expectedSends && ack)]);
        return { rows: [{ ok: true }] };
      },
    };
    const worker = createInvitationNotificationWorker({
      pool,
      lookupAddress: async () => address,
      send: async () => {
        sends++;
        return ack;
      },
    });
    assert.equal(await worker.processOne(), expectedSends && ack ? 'accepted' : 'retry');
    assert.equal(sends, expectedSends);
  }
});

test('only submitted invitations expose their own application status and reference', async () => {
  const reference = randomUUID();
  const rows = ['pending', 'submitted', 'submitted'].map((state, index) => ({
    state,
    id: randomUUID(),
    issued_at: new Date(),
    expires_at: new Date(),
    request_id: reference,
    application_status: index === 1 ? 'awaiting_activation' : null,
    reviewer_subject: randomUUID(),
    account_revision: '1',
  }));
  const inbox = createRecipientInbox({
    provider,
    pool: {
      async query(_sql, values) {
        assert.deepEqual(values, [subject, issuer, null]);
        return { rows };
      },
    },
  });
  const { invitations } = await inbox.list(token);
  assert.ok(
    !Object.hasOwn(invitations[0], 'applicationStatus') && !Object.hasOwn(invitations[0], 'requestId'),
  );
  assert.equal(invitations[1].requestId, reference);
  assert.equal(invitations[1].applicationStatus, 'awaiting_activation');
  assert.equal(invitations[2].applicationStatus, 'unavailable');
  assert.ok(
    invitations.every((i) => !Object.hasOwn(i, 'reviewer_subject') && !Object.hasOwn(i, 'account_revision')),
  );
});
