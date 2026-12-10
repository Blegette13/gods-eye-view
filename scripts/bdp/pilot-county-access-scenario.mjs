import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PILOT_COUNTIES } from '../../src/bdp/acquisition/session.js';

export { createPilotCountyAccess } from '../../server/providers/bdp-pilot-county-access.js';

export async function installPilotCountyAccess(admin, pools, openPool) {
  await admin.query(
    readFileSync(
      new URL('../../server/standalone/sql/landOsPilotCountyAccessDisposable.sql', import.meta.url),
      'utf8',
    ),
  );
  const password = randomBytes(32).toString('hex');
  await admin.query("ALTER ROLE ldos_county_login PASSWORD '" + password + "'");
  pools.county = openPool('ldos_county_login', password);
}

export async function exercisePilotCountyAccess({
  admin,
  pools,
  origin,
  request,
  first,
  second,
  memberDevice,
  countyActors,
  memberStatus,
  parcelChecks,
  exerciseParcelScreen,
  bexarChecks, exerciseBexarScreen,
  savedChecks,
}) {
  const { owner, ownerToken, sponsor, teamToken, enrollmentToken, invitations } = countyActors;
  async function api(path, token, body) {
    const response = await fetch(origin + '/api/pilot/county-access' + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: {
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(body && { Origin: origin, 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  }
  const operation = (revision) => ({
    actionId: randomUUID(),
    revision: String(revision),
  });
  const manager = '/managers/' + sponsor.subject,
    member = '/members/' + request;
  const travis = member + '/48453',
    bexar = member + '/48029';
  const checkCounties = async (expected) => {
    const status = await memberStatus();
    assert.equal(status.applicationReference, request);
    assert.deepEqual(status.counties, expected);
    assert.equal(status.assignedCounties, expected.length);
  };
  assert.equal((await api('', owner.token)).status, 403);
  assert.equal((await api('', ownerToken)).data.role, 'owner');
  assert.equal((await api('', enrollmentToken)).status, 403);
  assert.ok(await invitations.designateSponsor(ownerToken, sponsor.subject));
  assert.equal((await api('', teamToken)).status, 403);
  assert.equal((await api(travis + '/assign', teamToken, operation(0))).status, 403);
  await checkCounties([]);
  assert.deepEqual((await api(manager, ownerToken)).data, {
    designated: false,
    revision: '0',
  });
  const appointment = operation(0);
  const appoint = () => api(manager + '/designate', ownerToken, appointment);
  const appointed = await Promise.all([appoint(), appoint()]);
  assert.deepEqual(appointed[0], {
    status: 200,
    data: { actionId: appointment.actionId, revision: '1' },
  });
  assert.deepEqual(appointed[0], appointed[1]);
  assert.equal((await api('', teamToken)).data.role, 'manager');
  assert.equal((await api('/managers/' + first.subject + '/designate', teamToken, operation(0))).status, 403);
  assert.equal((await api(manager, teamToken)).status, 403);
  assert.equal((await api('/members/' + randomUUID(), teamToken)).status, 404);
  const catalog = (await api(member, teamToken)).data;
  assert.equal(catalog.canAssign, true);
  assert.deepEqual(
    catalog.counties,
    PILOT_COUNTIES.toSorted((a, b) => a.fips.localeCompare(b.fips)).map((c) => ({
      ...c,
      assigned: false,
      revision: '0',
    })),
  );
  const secondRef = (
    await admin.query('SELECT request_id FROM ldos_app_auth.enrollment_requests WHERE subject=$1', [
      second.subject,
    ])
  ).rows[0].request_id;
  const suspended = '/members/' + secondRef;
  assert.equal((await api(suspended, ownerToken)).data.canAssign, false);
  assert.equal((await api(suspended + '/48453/assign', ownerToken, operation(0))).status, 409);
  assert.equal((await api(member + '/48001/assign', ownerToken, operation(0))).status, 404);
  await assert.rejects(pools.workspace.query('SELECT * FROM ldos_county.managers'), { code: '42501' });
  await assert.rejects(pools.county.query('SELECT * FROM ldos_app_auth.county_grants'), { code: '42501' });
  await assert.rejects(pools.county.query('SELECT * FROM ldos_county.events'), {
    code: '42501',
  });

  // The grant and its audit entry must fail together, including a retried write.
  await admin.query(
    "ALTER TABLE ldos_county.events ADD CONSTRAINT fixture_reject_county CHECK (operation <> 'assign') NOT VALID",
  );
  const grant = operation(0);
  try {
    assert.equal((await api(travis + '/assign', teamToken, grant)).status, 503);
  } finally {
    await admin.query('ALTER TABLE ldos_county.events DROP CONSTRAINT fixture_reject_county');
  }
  await checkCounties([]);
  const grantResult = await Promise.all([
    api(travis + '/assign', teamToken, grant),
    api(travis + '/assign', teamToken, grant),
  ]);
  assert.deepEqual(grantResult[0], {
    status: 200,
    data: { actionId: grant.actionId, revision: '1' },
  });
  assert.deepEqual(grantResult[0], grantResult[1]);
  assert.equal((await api(bexar + '/assign', teamToken, grant)).status, 409);
  assert.equal((await api(travis + '/revoke', ownerToken, operation(0))).status, 409);
  assert.equal(
    (await api(suspended, teamToken)).data.counties.some((c) => c.assigned),
    false,
  );
  await checkCounties([{ fips: '48453', name: 'Travis' }]);
  if (parcelChecks) await parcelChecks.assigned();
  const contenders = await Promise.all([
    api(bexar + '/assign', ownerToken, operation(0)),
    api(bexar + '/assign', teamToken, operation(0)),
  ]);
  assert.deepEqual(contenders.map((r) => r.status).sort(), [200, 409]);
  if (parcelChecks) await parcelChecks.secondCounty();
  if (bexarChecks) await bexarChecks.assigned();
  if (savedChecks) await savedChecks.assigned();
  await checkCounties([
    { fips: '48029', name: 'Bexar' },
    { fips: '48453', name: 'Travis' },
  ]);

  const audit = (await admin.query('SELECT * FROM ldos_county.events WHERE action_id=$1', [grant.actionId]))
    .rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, sponsor.subject);
  assert.equal(audit[0].target, request);
  assert.equal(audit[0].fips, '48453');
  const late = await pools.county.connect();
  try {
    await late.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const deadline = (await admin.query("SELECT clock_timestamp()+interval '1 second' AS deadline")).rows[0]
      .deadline;
    const accepted = await late.query(
      'SELECT ldos_county.change($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS revision',
      [
        sponsor.subject,
        audit[0].issuer,
        randomUUID(),
        'assign',
        request,
        '48491',
        '0',
        audit[0].session_digest,
        audit[0].verified_at,
        deadline,
      ],
    );
    assert.equal(accepted.rows[0].revision, '1');
    await admin.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))', [
      deadline,
    ]);
    await assert.rejects(late.query('COMMIT'), { code: '42501' });
  } finally {
    late.release(true);
  }
  assert.equal((await api(manager + '/remove', ownerToken, operation(1))).status, 200);
  assert.equal((await api('', teamToken)).status, 403);
  assert.equal((await api(travis + '/revoke', teamToken, operation(1))).status, 403);
  assert.equal((await api(travis + '/assign', teamToken, grant)).status, 403);
  // Removing the manager leaves the member's committed assignments intact.
  await checkCounties([
    { fips: '48029', name: 'Bexar' },
    { fips: '48453', name: 'Travis' },
  ]);
  assert.equal((await api(travis + '/revoke', ownerToken, operation(1))).status, 200);
  if (parcelChecks) await parcelChecks.denied('48453');
  const removeBexar = async () => assert.equal((await api(bexar + '/revoke', ownerToken, operation(1))).status, 200);
  if (bexarChecks) {
    await bexarChecks.duringRemoval(removeBexar);
    await bexarChecks.denied();
  } else await removeBexar();
  if (savedChecks) await savedChecks.denied(403);
  await checkCounties([]);
  assert.equal((await api(manager + '/designate', ownerToken, appointment)).status, 200);
  assert.equal((await api('', teamToken)).status, 403); // A stale receipt never reappoints the manager.
  assert.equal((await api(bexar + '/assign', ownerToken, operation(0))).status, 409);
  assert.deepEqual(
    (await admin.query('SELECT revision, grant_state FROM ldos_app_auth.county_grants ORDER BY county_fips'))
      .rows,
    [
      { revision: '2', grant_state: 'denied' },
      { revision: '2', grant_state: 'denied' },
    ],
  );
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM ldos_county.events')).rows[0].n, 6);

  if (process.env.LDOS_FIXTURE_CHROMIUM) {
    const { exerciseCountyScreens } = await import('./pilot-county-access-browser.mjs');
    await exerciseCountyScreens({
      origin,
      request,
      memberAccount: first,
      memberDevice,
      countyActors,
      exerciseParcelScreen,
      exerciseBexarScreen,
      executablePath: process.env.LDOS_FIXTURE_CHROMIUM,
    });
    await checkCounties([]);
  }
  assert.ok(await invitations.removeSponsor(ownerToken, sponsor.subject));
  assert.equal((await api(member + '/48209/assign', ownerToken, operation(0))).status, 200);
  await checkCounties([{ fips: '48209', name: 'Hays' }]);
  return async () => {
    const suspendedMember = (await api(member, ownerToken)).data;
    assert.equal(suspendedMember.canAssign, false);
    assert.equal(suspendedMember.counties.find(c => c.fips === '48209').assigned, true);
    assert.equal((await api(member + '/48201/assign', ownerToken, operation(0))).status, 409);
    assert.equal((await api(member + '/48209/revoke', ownerToken, operation(1))).status, 200);
    assert.equal((await api(member, ownerToken)).data.counties.some(c => c.assigned), false);
  };
}
