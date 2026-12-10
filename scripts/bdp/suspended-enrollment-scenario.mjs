import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  approveSuspendedEnrollment, createEnrollmentReviewEvidence, createInvitationRedemption, executeSuspendedEnrollment,
} from '../../server/providers/bdp-suspended-enrollment.js';

const secret = () => randomBytes(32).toString('hex');
const fixtureSql = name => readFileSync(new URL('../../server/standalone/sql/' + name + '.sql', import.meta.url), 'utf8');
const approveSql = 'SELECT ldos_enrollment.approve_suspended($1,$2) AS receipt';
const executeSql = 'SELECT ldos_enrollment.enroll_suspended($1,$2) AS subject';

export async function waitForEnrollmentReviewClock(admin, request) {
  // Provider MFA timestamps have whole-second precision. Start verification after the saved request.
  const result = await admin.query(
    "SELECT pg_sleep(greatest(0,extract(epoch FROM date_trunc('second',created_at)+interval '1 second'-clock_timestamp()))) " +
      'FROM ldos_app_auth.enrollment_requests WHERE request_id=$1',
    [request],
  );
  assert.equal(result.rowCount, 1);
}

export async function installEnrollmentRoles(admin, pools, openPool) {
  const reviewerPassword = secret();
  const writerPassword = secret();
  await admin.query(fixtureSql('landOsEnrollmentRolesDisposable')
    .replaceAll('__C14B2C1_EXECUTOR_64HEX__', writerPassword).replaceAll('__C14B2C1_ISSUER_64HEX__', reviewerPassword));
  await admin.query(fixtureSql('landOsSuspendedEnrollmentDisposable'));
  pools.reviewer = openPool('ldos_auth_review_issuer_login', reviewerPassword);
  pools.enrollment = openPool('ldos_auth_enrollment_executor_login', writerPassword);
}

// Invitation issuance is an explicit setup assumption. All parties have distinct
// accounts on the isolated Auth service. The applicant redeems their own invitation.
async function prepareInvitation(admin, applicant, issuer, sponsor) {
  const nonce = secret();
  const id = randomUUID();
  await admin.query('INSERT INTO ldos_app_auth.enrollment_invitations ' +
    '(invite_id,subject,issuer,issued_by,nonce_digest,invitation_state,expires_at) ' +
    "VALUES ($1,$2,$3,$4,$5,'pending',clock_timestamp()+interval '20 minutes')",
    [id, applicant, issuer, sponsor, createHash('sha256').update(nonce, 'ascii').digest('hex')]);
  return [id, nonce];
}

async function progress(admin, id) {
  return (await admin.query('SELECT q.request_state AS state,' +
    '(SELECT count(*)::int FROM ldos_app_auth.accounts a WHERE a.subject=q.subject) AS accounts,' +
    '(SELECT a.approval_state FROM ldos_app_auth.enrollment_approvals a WHERE a.request_id=q.request_id) AS approval,' +
    '(SELECT array_agg(e.event_type ORDER BY e.occurred_at) FROM ldos_app_auth.enrollment_audit_events e ' +
    'WHERE e.request_id=q.request_id) AS events FROM ldos_app_auth.enrollment_requests q WHERE q.request_id=$1', [id])).rows[0];
}

async function proveReviewExpiry({ admin, provider, pools, reviewer, token, request }) {
  // Keep the genuine factor, subject and timestamp; shorten only its usable lifetime.
  let deadline;
  const shortWindow = { query: async (sql, values) => {
    deadline = (await admin.query("SELECT clock_timestamp() + interval '3 seconds' AS t")).rows[0].t;
    return pools.provider.query(sql, [...values.slice(0, -1), deadline]);
  } };
  const handle = await createEnrollmentReviewEvidence(provider, reviewer, shortWindow)(token, request);
  assert.ok(handle, 'short-lived reviewer evidence');
  const client = await pools.reviewer.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    assert.equal((await client.query(approveSql, [request, handle])).rows[0].receipt, handle);
    await admin.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))', [deadline]);
    await assert.rejects(client.query('COMMIT'), { code: '42501' });
  } finally { client.release(true); }
  assert.deepEqual(await progress(admin, request), { state: 'pending', approval: null, accounts: 0, events: ['requested'] });
}

async function seedInvitations({ admin, issuer, reviewer, first, second, createTestUser }) {
  const sponsor = await createTestUser();
  // The independent sponsor is seeded only after the two custodians installed the first reviewer.
  await admin.query('INSERT INTO ldos_app_auth.enrollment_reviewer_authorities ' +
    "(reviewer_subject,authority_state,authority_scope) VALUES ($1,'active','account_enrollment_review')", [sponsor.subject]);
  return {
    invitation: await prepareInvitation(admin, first.subject, issuer, sponsor.subject),
    reviewerInvitation: await prepareInvitation(admin, reviewer, issuer, sponsor.subject),
    ownInvitation: await prepareInvitation(admin, second.subject, issuer, reviewer),
    otherInvitation: await prepareInvitation(admin, second.subject, issuer, sponsor.subject),
  };
}

export async function exerciseSuspendedEnrollment(context, prepareInvitations = seedInvitations) {
  const { admin, pools, provider, roster, passwordTokens, tokens, createTestUser, verifyReviewer, raceSingleCommit } = context;
  const reviewer = roster.candidateSubject;
  const [first, second] = await Promise.all([createTestUser(), createTestUser()]);
  const { invitation, reviewerInvitation, ownInvitation, otherInvitation, afterRedemption } =
    await prepareInvitations({ ...context, reviewer, first, second });
  const redeem = createInvitationRedemption(provider, pools.provider);
  const evidence = createEnrollmentReviewEvidence(provider, reviewer, pools.provider);
  assert.equal(await redeem(second.token, ...invitation), null);
  assert.equal(await redeem(first.token, invitation[0], secret()), null);
  const request = await redeem(first.token, ...invitation);
  const other = await redeem(second.token, ...otherInvitation);
  const self = await redeem(tokens.get('candidate'), ...reviewerInvitation);
  const own = await redeem(second.token, ...ownInvitation);
  assert.ok(request && other && self && own, 'provider identities must redeem their own invitations');
  assert.equal(await redeem(first.token, ...invitation), null);
  if (afterRedemption) await afterRedemption(request, other);
  assert.equal(await evidence(passwordTokens.get('candidate'), request), null);
  assert.equal(await evidence(tokens.get('candidate'), request), null, 'the bootstrap MFA predates the enrollment request');
  assert.equal(await evidence(tokens.get('security'), request), null);

  await waitForEnrollmentReviewClock(admin, own);
  let reviewerToken = await verifyReviewer();
  assert.equal(await evidence(reviewerToken, self), null, 'applicant cannot review their own request');
  assert.equal(await evidence(reviewerToken, own), null, 'invitation issuer cannot approve that invitation');
  await proveReviewExpiry({ admin, provider, pools, reviewer, token: reviewerToken, request });

  reviewerToken = await verifyReviewer();
  const handle = await evidence(reviewerToken, request);
  assert.ok(handle, 'fresh evidence for the installed reviewer');
  assert.equal(await evidence(reviewerToken, request), handle);
  assert.equal(await evidence(reviewerToken, other), null, 'one factor event cannot be used for two requests');
  assert.equal(await approveSuspendedEnrollment(pools.provider, request, handle), null);
  assert.equal(await approveSuspendedEnrollment(pools.reviewer, other, handle), null);
  assert.equal(await executeSuspendedEnrollment(pools.enrollment, request, handle), null, 'independent review is required');

  assert.equal(await approveSuspendedEnrollment(pools.reviewer, request, handle), handle);
  assert.equal(await approveSuspendedEnrollment(pools.reviewer, request, handle), null);
  assert.equal(await executeSuspendedEnrollment(pools.reviewer, request, handle), null);
  assert.equal(await executeSuspendedEnrollment(pools.enrollment, other, handle), null);
  const approved = { state: 'approved_for_enrollment', approval: 'unconsumed', accounts: 0, events: ['requested','reviewed'] };
  assert.deepEqual(await progress(admin, request), approved);

  // A failed audit must undo the account, request transition and approval consumption together.
  await admin.query("ALTER TABLE ldos_app_auth.enrollment_audit_events ADD CONSTRAINT fixture_audit_fault " +
    "CHECK (event_type <> 'enrolled_suspended') NOT VALID");
  try {
    await assert.rejects(pools.enrollment.query(executeSql, [request, handle]), { code: '23514' });
  } finally { await admin.query('ALTER TABLE ldos_app_auth.enrollment_audit_events DROP CONSTRAINT fixture_audit_fault'); }
  assert.deepEqual(await progress(admin, request), approved);

  const writer = await pools.enrollment.connect();
  try {
    await writer.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    assert.equal(await executeSuspendedEnrollment(writer, request, handle), first.subject);
    await writer.query('ROLLBACK');
  } finally { writer.release(true); }
  assert.deepEqual(await progress(admin, request), approved);
  await raceSingleCommit(pools.enrollment, executeSql, [request, handle]);
  assert.equal(await executeSuspendedEnrollment(pools.enrollment, request, handle), null);
  assert.deepEqual(await progress(admin, request),
    { state: 'enrolled_suspended', approval: 'consumed', accounts: 1, events: ['requested','reviewed','enrolled_suspended'] });
  const audit = await admin.query('SELECT a.subject,a.account_state,a.revision,e.reviewer_subject,e.account_revision ' +
    "FROM ldos_app_auth.accounts a JOIN ldos_app_auth.enrollment_audit_events e USING(subject) WHERE e.event_type='enrolled_suspended'");
  assert.deepEqual(audit.rows, [{ subject: first.subject, account_state: 'suspended', revision: '1',
    reviewer_subject: reviewer, account_revision: '1' }]);

  const pendingHandle = await evidence(await verifyReviewer(), other);
  assert.ok(pendingHandle);
  assert.equal(await approveSuspendedEnrollment(pools.reviewer, other, pendingHandle), pendingHandle);
  for (const role of [pools.provider, pools.reviewer, pools.enrollment]) {
    await assert.rejects(role.query('SELECT subject FROM ldos_app_auth.accounts'), { code: '42501' });
  }
  const privileges = await admin.query("SELECT r.rolname FROM pg_roles r WHERE r.rolname = ANY($1::name[]) AND (" +
    "has_any_column_privilege(r.oid,'ldos_app_auth.accounts','UPDATE') OR " +
    "has_any_column_privilege(r.oid,'ldos_app_auth.sessions','INSERT,UPDATE') OR " +
    "has_any_column_privilege(r.oid,'ldos_app_auth.county_grants','INSERT,UPDATE'))", [[
    'ldos_bootstrap_provider_login','ldos_bootstrap_provider_owner','ldos_auth_review_issuer_login',
    'ldos_auth_review_issuer_writer','ldos_auth_enrollment_executor_login','ldos_auth_enrollment_writer',
  ]]);
  assert.deepEqual(privileges.rows, []);
  return async () => {
    assert.equal(await executeSuspendedEnrollment(pools.enrollment, other, pendingHandle), null,
      'revocation invalidates an approval awaiting execution');
    await assert.rejects(pools.enrollment.query(executeSql, [other, pendingHandle]),
      { code: '42501', message: 'Current first reviewer required' });
    assert.deepEqual(await progress(admin, other), approved);
  };
}
