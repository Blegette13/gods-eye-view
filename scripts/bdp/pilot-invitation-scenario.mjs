import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createPilotInvitations } from '../../server/providers/bdp-pilot-invitations.js';
import { createInvitationRedemption } from '../../server/providers/bdp-suspended-enrollment.js';

const apply = 'SELECT ldos_enrollment.apply_sponsor_action($1,$2,$3,$4) AS receipt';

export async function installPilotSponsors(admin, pools, openPool, { createTestUser }) {
  const owner = await createTestUser();
  await admin.query("SELECT set_config('ldos_fixture.pilot_owner',$1,false)", [owner.subject]);
  await admin.query(readFileSync(new URL('../../server/standalone/sql/landOsPilotInvitationSponsorsDisposable.sql', import.meta.url), 'utf8'));
  for (const [key, login] of [['manager','ldos_sponsor_manager_login'], ['issuer','ldos_invitation_issuer_login']]) {
    const password = randomBytes(32).toString('hex');
    await admin.query("ALTER ROLE " + login + " PASSWORD '" + password + "'");
    pools[key] = openPool(login, password);
  }
  return context => exercisePilotInvitations(context, owner);
}

async function exercisePilotInvitations({ admin, pools, provider, issuer, tokens, reviewer, first, second, createTestUser, enrollAuthenticator }, owner) {
  const config = { provider, verifierPool: pools.provider, managerPool: pools.manager, issuerPool: pools.issuer };
  const service = createPilotInvitations(config);
  const redeem = createInvitationRedemption(provider, pools.provider);
  const sponsor = await createTestUser();
  const [ownerDevice, sponsorDevice] = await Promise.all([enrollAuthenticator(owner.token), enrollAuthenticator(sponsor.token)]);
  const [ownerToken, sponsorToken] = await Promise.all([ownerDevice.verify(), sponsorDevice.verify()]);
  const draft = service.prepareInvitation(first.subject);

  assert.equal(await service.designateSponsor(owner.token, sponsor.subject), null, 'password-only owner cannot designate');
  assert.equal(await service.designateSponsor(tokens.get('security'), sponsor.subject), null);
  assert.ok(await draft.issue(sponsorToken) === null, 'an authenticated teammate needs an explicit designation');
  assert.ok(await service.prepareInvitation(owner.subject).issue(ownerToken) === null);
  const designation = randomUUID();
  assert.equal(await service.designateSponsor(ownerToken, sponsor.subject, designation), designation);
  assert.equal(await service.designateSponsor(ownerToken, sponsor.subject, designation), designation);
  assert.equal(await service.designateSponsor(ownerToken, second.subject, designation), null, 'the action target is fixed');
  assert.equal(await service.removeSponsor(ownerToken, sponsor.subject, designation), null, 'the action purpose is fixed');
  assert.equal(await service.designateSponsor(sponsorToken, second.subject), null, 'sponsors cannot delegate');
  assert.equal(await service.removeSponsor(sponsorToken, owner.subject), null);
  assert.equal(await service.removeSponsor(ownerToken, owner.subject), null);

  const [old, retry] = await Promise.all([draft.issue(sponsorToken), draft.issue(sponsorToken)]);
  assert.ok(old && retry && old.inviteId === draft.id && retry.inviteId === old.inviteId && retry.nonce === old.nonce,
    'repeated deliveries recover one pending invitation');
  const stored = await admin.query('SELECT i.nonce_digest,i.issued_by,i.sponsor_revision,e.applied_by ' +
    'FROM ldos_app_auth.enrollment_invitations i JOIN ldos_enrollment.sponsor_events e ON e.action_id=i.invite_id WHERE i.invite_id=$1', [old.inviteId]);
  assert.deepEqual(stored.rows, [{ nonce_digest: createHash('sha256').update(old.nonce).digest('hex'),
    issued_by: sponsor.subject, sponsor_revision: '1', applied_by: 'ldos_invitation_issuer_login' }]);

  // Preserve real MFA receipts while the separate execution identities are unavailable.
  const delayed = createPilotInvitations({ ...config, managerPool: pools.issuer, issuerPool: pools.manager });
  const queuedInvite = delayed.prepareInvitation(second.subject);
  const queuedRemoval = randomUUID();
  assert.ok(await queuedInvite.issue(sponsorToken) === null);
  assert.equal(await delayed.removeSponsor(ownerToken, sponsor.subject, queuedRemoval), null);
  const queued = await admin.query('SELECT nonce_digest FROM ldos_enrollment.sponsor_actions WHERE id=$1', [queuedInvite.id]);
  assert.equal(queued.rowCount, 1);
  // An already-open transaction cannot redeem from a snapshot that predates the removal.
  const reader = await pools.provider.connect();
  try {
    await reader.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await reader.query('SELECT pg_current_snapshot()');
    assert.ok(await service.removeSponsor(ownerToken, sponsor.subject));
    await assert.rejects(reader.query('SELECT ldos_enrollment.redeem_invitation($1,$2,$3,$4)',
      [old.inviteId, first.subject, issuer, stored.rows[0].nonce_digest]), { code: '40001' });
  } finally {
    try { await reader.query('ROLLBACK'); } finally { reader.release(true); }
  }
  assert.equal(await redeem(first.token, old.inviteId, old.nonce), null);
  assert.ok(await service.prepareInvitation(first.subject).issue(sponsorToken) === null);
  assert.ok(await service.designateSponsor(ownerToken, sponsor.subject));
  assert.equal(await redeem(first.token, old.inviteId, old.nonce), null, 'a renewed designation cannot restore an old invitation');
  assert.equal(await service.designateSponsor(ownerToken, sponsor.subject, designation), null);
  await assert.rejects(pools.issuer.query(apply, [queuedInvite.id,'invite',second.subject,queued.rows[0].nonce_digest]), { code: '42501' });
  await assert.rejects(pools.manager.query(apply, [queuedRemoval,'remove',sponsor.subject,null]), { code: '42501' });

  const direct = service.prepareInvitation(second.subject);
  // Reject the audit at COMMIT so the actual invitation write is rolled back with it.
  await admin.query("CREATE FUNCTION ldos_enrollment.fixture_fail_pilot_audit() RETURNS trigger LANGUAGE plpgsql AS $$ " +
    "BEGIN RAISE EXCEPTION 'fixture audit failure' USING ERRCODE='23514'; END $$");
  await admin.query('CREATE CONSTRAINT TRIGGER fixture_sponsor_audit AFTER INSERT ON ldos_enrollment.sponsor_events ' +
    'DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ldos_enrollment.fixture_fail_pilot_audit()');
  try {
    assert.ok(await direct.issue(ownerToken) === null, 'failed audit must reject issuance');
    const { rows } = await admin.query('SELECT nonce_digest FROM ldos_enrollment.sponsor_actions WHERE id=$1', [direct.id]);
    await assert.rejects(pools.issuer.query(apply, [direct.id,'invite',second.subject,rows[0].nonce_digest]),
      { code: '23514', message: 'fixture audit failure' });
  } finally {
    await admin.query('DROP TRIGGER fixture_sponsor_audit ON ldos_enrollment.sponsor_events');
    await admin.query('DROP FUNCTION ldos_enrollment.fixture_fail_pilot_audit()');
  }
  assert.deepEqual((await admin.query('SELECT (SELECT count(*)::int FROM ldos_enrollment.sponsor_events WHERE action_id=$1) AS events,' +
    '(SELECT count(*)::int FROM ldos_app_auth.enrollment_invitations WHERE invite_id=$1) AS invites', [direct.id])).rows, [{ events: 0, invites: 0 }]);

  const ownerInvite = await direct.issue(ownerToken);
  const teamInvite = await service.prepareInvitation(first.subject).issue(sponsorToken);
  const forReviewer = await service.prepareInvitation(reviewer).issue(ownerToken);
  assert.ok(ownerInvite && teamInvite && forReviewer, 'owner and designated sponsor can issue');
  assert.ok(await service.prepareInvitation(second.subject).issue(tokens.get('candidate')) === null);
  // Deliberately give the reviewer a separate sponsor designation to check independence per applicant.
  assert.ok(await service.designateSponsor(ownerToken, reviewer));
  const byReviewer = await service.prepareInvitation(second.subject).issue(tokens.get('candidate'));
  assert.ok(byReviewer, 'the separately designated reviewer can invite');
  const row = await admin.query('SELECT (SELECT count(*)::int FROM ldos_app_auth.enrollment_reviewer_authorities ' +
    'WHERE reviewer_subject IN ($1,$2)) AS reviewers,(SELECT revision FROM ldos_enrollment.sponsors WHERE subject=$2) AS revision,' +
    '(SELECT issuer FROM ldos_enrollment.sponsors WHERE subject=$1) AS issuer', [owner.subject,sponsor.subject]);
  assert.deepEqual(row.rows, [{ reviewers: 0, revision: '3', issuer }]);
  for (const pool of [pools.manager, pools.issuer]) {
    await assert.rejects(pool.query('SELECT subject FROM ldos_enrollment.sponsors'), { code: '42501' });
  }
  const privileges = await admin.query("SELECT r.rolname FROM pg_roles r WHERE r.rolname = ANY($1::name[]) AND (" +
    "has_any_column_privilege(r.oid,'ldos_app_auth.enrollment_reviewer_authorities','INSERT,UPDATE') OR " +
    "has_any_column_privilege(r.oid,'ldos_app_auth.accounts','INSERT,UPDATE') OR " +
    "has_any_column_privilege(r.oid,'ldos_app_auth.sessions','INSERT,UPDATE') OR " +
    "has_any_column_privilege(r.oid,'ldos_app_auth.county_grants','INSERT,UPDATE'))",
    [['ldos_sponsor_manager_login','ldos_invitation_issuer_login','ldos_sponsor_writer']]);
  assert.deepEqual(privileges.rows, []);
  const args = invitation => [invitation.inviteId, invitation.nonce];
  return {
    invitation: args(teamInvite), otherInvitation: args(ownerInvite), reviewerInvitation: args(forReviewer), ownInvitation: args(byReviewer),
    async afterRedemption(teamRequest, ownerRequest) {
      const events = await admin.query('SELECT e.request_id,e.reviewer_subject,e.invitation_sponsor,i.issued_by,a.actor ' +
        'FROM ldos_app_auth.enrollment_audit_events e JOIN ldos_app_auth.enrollment_requests q USING(request_id,subject) ' +
        'JOIN ldos_app_auth.enrollment_invitations i USING(invite_id,subject,issuer) ' +
        'JOIN ldos_enrollment.sponsor_events v ON v.action_id=i.invite_id JOIN ldos_enrollment.sponsor_actions a ON a.id=v.action_id ' +
        "WHERE e.event_type='requested' AND e.request_id IN ($1,$2)", [teamRequest, ownerRequest]);
      assert.equal(events.rowCount, 2);
      for (const e of events.rows) {
        const sender = e.request_id === teamRequest ? sponsor.subject : owner.subject;
        assert.deepEqual([e.reviewer_subject,e.invitation_sponsor,e.issued_by,e.actor], [null,sender,sender,sender]);
      }
      // The application request is already committed. Its independent reviewer still controls enrollment.
      assert.ok(await service.removeSponsor(ownerToken, sponsor.subject));
    },
  };
}
