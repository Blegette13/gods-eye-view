import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Pool } from 'pg';
import { createFirstReviewerReceiptIssuer, createFirstReviewerAttestation } from '../../server/providers/bdp-first-reviewer-provider-receipt.js';
import { runDisposableCustodianProvider } from './custodian-assurance-provider-smoke.mjs';

const databaseName = 'ldos_c14b_disposable';
const sqlDir = new URL('../../server/standalone/sql/', import.meta.url);
const attestSql = 'SELECT ldos_bootstrap.attest_with_receipt($1,$2,$3,$4) AS receipt';
const installSql = 'SELECT ldos_bootstrap.install_reviewer($1,$2,$3) AS revision';
const argsFor = ({ challenge, candidate, issuer }) => [challenge, candidate, issuer];
const secret = () => randomBytes(32).toString('hex');

async function installFixture(admin, roster, issuer) {
  await admin.query("SELECT set_config('ldos_fixture.provider_issuer',$1,false)," +
    "set_config('ldos_fixture.security_subject',$2,false),set_config('ldos_fixture.operations_subject',$3,false)",
    [issuer, roster.securitySubject, roster.operationsSubject]);
  for (const name of ['landOsAccountAuthorityFoundation', 'landOsEnrollmentReviewDisposable',
    'landOsEnrollmentAtomicDisposable', 'landOsReviewIssuanceAtomicDisposable',
    'landOsFirstReviewerBootstrapDisposable', 'landOsFirstReviewerProviderReceiptsDisposable']) {
    await admin.query(readFileSync(new URL(name + '.sql', sqlDir), 'utf8'));
  }
}

async function raceSingleCommit(pool, sql, args) {
  const clients = [];
  try {
    for (let i = 0; i < 2; i++) {
      const client = await pool.connect();
      clients.push(client);
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query('SELECT pg_current_snapshot()');
    }
    const outcomes = await Promise.all(clients.map(async client => {
      try {
        await client.query(sql, args);
        await client.query('COMMIT');
        return 'committed';
      } catch (error) {
        await client.query('ROLLBACK');
        return error.code;
      }
    }));
    assert.equal(outcomes.filter(v => v === 'committed').length, 1);
    assert.ok(outcomes.some(v => ['23505','40001','42501'].includes(v)));
  } finally {
    for (const client of clients) client.release(true);
  }
}

// Exercise expiry with a deliberately short provider deadline while the
// request itself is still open. The main approvals below use real Auth tokens.
async function proveExpiry(admin, pools, roster, ceremony, pending) {
  const args = argsFor(ceremony);
  const issue = 'SELECT ldos_bootstrap.issue_provider_receipt($1,$2,$3,$4,$5,$6,\'totp\',' +
    'date_trunc(\'second\',clock_timestamp()),$7::timestamptz) AS receipt';
  const deadline = (await admin.query("SELECT clock_timestamp() + interval '5 seconds' AS deadline")).rows[0].deadline;
  for (const duty of ['security', 'operations']) {
    const subject = duty === 'security' ? roster.securitySubject : roster.operationsSubject;
    const row = (await pools.provider.query(issue, [...args, subject, duty, secret(), deadline])).rows[0];
    assert.equal(await createFirstReviewerAttestation(ceremony, pools[duty])(row.receipt), row.receipt);
  }
  const pendingArgs = argsFor(pending);
  const pendingReceipt = (await pools.provider.query(issue,
    [...pendingArgs, roster.securitySubject, 'security', secret(), deadline])).rows[0].receipt;
  const db = await pools.executor.connect();
  let custodian;
  try {
    custodian = await pools.security.connect();
    await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    assert.equal((await db.query(installSql, args)).rows[0].revision, '1');
    await custodian.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await custodian.query(attestSql, [...pendingArgs, pendingReceipt]);
    await admin.query('SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz-clock_timestamp())))', [deadline]);
    await assert.rejects(db.query('COMMIT'), { code: '42501' });
    await assert.rejects(custodian.query('COMMIT'), { code: '42501' });
  } finally {
    db.release(true);
    custodian?.release(true);
  }
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM ldos_bootstrap.attestations WHERE receipt_id=$1',
    [pendingReceipt])).rows[0].n, 0);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM ldos_bootstrap.decisions')).rows[0].n, 0);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM ldos_app_auth.enrollment_reviewer_authorities')).rows[0].n, 0);
}

async function exerciseReceipts(context, stages) {
  const { enrollment, pilot, delivery, activation, workspace, countyAccess, parcelLookup, bexar, savedParcels, projectBoards } = stages;
  const { database, issuer, provider, roster, passwordTokens, completeMfa } = context;
  const connection = { ...database, database: 'postgres', ssl: false, connectionTimeoutMillis: 5000 };
  const setup = new Client(connection);
  await setup.connect();
  try { await setup.query('CREATE DATABASE ldos_c14b_disposable'); }
  finally { await setup.end(); }
  const admin = new Client({ ...connection, database: databaseName });
  const pools = {};
  await admin.connect();
  try {
    await installFixture(admin, roster, issuer);
    const openPool = (user, password) => new Pool({ ...connection, database: databaseName, user, password, max: 3,
      options: '-c default_transaction_isolation=serializable -c statement_timeout=12000' });
    if (enrollment) await enrollment.installEnrollmentRoles(admin, pools, openPool);
    const pilotOwner = pilot && await pilot.installPilotSponsors(admin, pools, openPool, context);
    if (delivery) await delivery.installRecipientInbox(admin, pools, openPool);
    if (activation) await activation.installPilotActivation(admin, pools, openPool);
    if (workspace) await workspace.installPilotWorkspace(admin, pools, openPool);
    if (countyAccess) await countyAccess.installPilotCountyAccess(admin, pools, openPool);
    if (parcelLookup) await parcelLookup.installPilotParcelSearch(admin);
    if (bexar) await bexar.installBexarLookup(admin);
    if (savedParcels) await savedParcels.installSavedParcels(admin);
    if (projectBoards) await projectBoards.installProjectBoards(admin);
    for (const [name, user] of Object.entries({ provider: 'ldos_bootstrap_provider_login', security: 'ldos_bootstrap_security',
      operations: 'ldos_bootstrap_operations', executor: 'ldos_bootstrap_executor', recovery: 'ldos_bootstrap_recovery' })) {
      const password = secret();
      // Both the role name and the random hex password are fixture-owned.
      await admin.query("ALTER ROLE " + user + " PASSWORD '" + password + "'");
      pools[name] = openPool(user, password);
    }
    async function openRequest(candidate) {
      const result = await admin.query("INSERT INTO ldos_bootstrap.ceremonies(candidate,issuer,expires_at) " +
        "VALUES ($1,$2,clock_timestamp()+interval '10 minutes') RETURNING challenge,candidate,issuer", [candidate, issuer]);
      return result.rows[0];
    }
    const request = await openRequest(roster.candidateSubject);
    const alternate = await openRequest(randomUUID());
    const expiryRequest = await openRequest(roster.candidateSubject);
    const pending = await openRequest(roster.candidateSubject);
    // Auth records MFA to whole seconds. Wait for the first full second after all requests opened.
    await admin.query("SELECT pg_sleep(greatest(0,extract(epoch FROM date_trunc('second',max(opened_at))" +
      "+interval '1 second'-clock_timestamp()))) FROM ldos_bootstrap.ceremonies");
    await proveExpiry(admin, pools, roster, expiryRequest, pending);

    const issueFor = (ceremony, pool = pools.provider) => createFirstReviewerReceiptIssuer({ provider, ...roster, ceremony, pool });
    const issue = issueFor(request);
    assert.equal(await issue(passwordTokens.get('security')), null);
    const tokens = await completeMfa();
    assert.equal(await issue(tokens.get('candidate')), null);
    assert.equal(await issueFor(request, pools.security)(tokens.get('security')), null);
    const [securityReceipt, retry] = await Promise.all([issue(tokens.get('security')), issue(tokens.get('security'))]);
    assert.ok(securityReceipt);
    assert.equal(retry, securityReceipt);
    assert.equal(await issueFor(alternate)(tokens.get('security')), null);
    const args = argsFor(request);
    const consume = (ceremony, pool) => createFirstReviewerAttestation(ceremony, pool)(securityReceipt);
    assert.equal(await consume(alternate, pools.security), null);
    assert.equal(await consume({ ...request, candidate: alternate.candidate }, pools.security), null);
    assert.equal(await consume({ ...request, issuer: 'https://anotherproject.supabase.co/auth/v1' }, pools.security), null);
    assert.equal(await consume(request, pools.operations), null);
    assert.equal(await consume(request, pools.provider), null);
    await assert.rejects(pools.security.query('SELECT * FROM ldos_bootstrap.provider_receipts'), { code: '42501' });
    await assert.rejects(pools.provider.query(installSql, args), { code: '42501' });
    assert.equal((await admin.query("SELECT to_regprocedure('ldos_bootstrap.attest(uuid,uuid,text)') AS old")).rows[0].old, null);

    const cancel = await pools.security.connect();
    try {
      await cancel.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await cancel.query(attestSql, [...args, securityReceipt]);
      await cancel.query('ROLLBACK');
    } finally { cancel.release(true); }
    await raceSingleCommit(pools.security, attestSql, [...args, securityReceipt]);
    assert.equal(await consume(request, pools.security), null);
    await assert.rejects(pools.executor.query(installSql, args), { code: '42501' });
    const opsReceipt = await issue(tokens.get('operations'));
    assert.ok(opsReceipt && opsReceipt !== securityReceipt);
    assert.equal(await createFirstReviewerAttestation(request, pools.operations)(opsReceipt), opsReceipt);
    assert.equal((await pools.executor.query(installSql, args)).rows[0].revision, '1');
    const audit = await admin.query('SELECT a.duty,o.subject FROM ldos_bootstrap.attestations a ' +
      'JOIN ldos_bootstrap.provider_receipts r USING(receipt_id,challenge,duty,operator_oid) ' +
      'JOIN ldos_bootstrap.operators o ON o.role_oid=a.operator_oid WHERE a.challenge=$1 ORDER BY a.duty', [request.challenge]);
    assert.deepEqual(audit.rows, [{ duty: 'operations', subject: roster.operationsSubject }, { duty: 'security', subject: roster.securitySubject }]);
    const enrolledContext = { ...context, admin, pools, tokens, raceSingleCommit };
    let verifyRevoked;
    if (delivery) {
      const afterActivation = workspace && (state => workspace.exercisePilotWorkspace({ ...state, countyAccess, parcelLookup, bexar, savedParcels }));
      const projectProof = projectBoards && (state => projectBoards.exerciseProjectBoards({ ...state, publicFetch: bexar.publicFetch }));
      verifyRevoked = await delivery.exerciseInvitationDelivery(enrolledContext, pilotOwner, activation, afterActivation, projectProof);
    } else if (enrollment) {
      const prepare = pilot ? state => pilot.exercisePilotInvitations(state, pilotOwner) : undefined;
      verifyRevoked = await enrollment.exerciseSuspendedEnrollment(enrolledContext, prepare);
    }
    assert.equal((await pools.recovery.query('SELECT ldos_bootstrap.revoke_reviewer($1,$2,$3) AS revision',args)).rows[0].revision, '2');
    await assert.rejects(pools.executor.query(installSql, args), { code: '42501' });
    if (verifyRevoked) await verifyRevoked();
    const totals = await admin.query('SELECT (SELECT count(*)::int FROM ldos_app_auth.accounts) AS accounts,' +
      '(SELECT count(*)::int FROM ldos_app_auth.sessions) AS sessions,(SELECT count(*)::int FROM ldos_app_auth.county_grants' +
      (countyAccess ? " WHERE grant_state='allowed'" : '') + ') AS grants');
    assert.equal(totals.rows[0].accounts, projectBoards ? 4 : activation ? 2 : enrollment ? 1 : 0);
    assert.equal(totals.rows[0].grants, 0);
    if (workspace) assert.ok(totals.rows[0].sessions >= 2);
    else assert.equal(totals.rows[0].sessions, 0);
  } finally {
    await Promise.all(Object.values(pools).map(pool => pool.end()));
    await admin.end();
  }
}

function dockerProof(mode, publicReplies) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const build = spawnSync('docker', ['build', '--quiet', '-'], {
    input: readFileSync(new URL('./first-reviewer-proof.Dockerfile', import.meta.url)), encoding: 'utf8',
    stdio: ['pipe','pipe','inherit'], windowsHide: true,
  });
  if (build.error) throw build.error;
  const image = build.stdout.trim();
  if (build.status !== 0 || !/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('Disposable proof image build failed');
  const mounts = ['package.json','node_modules','server','scripts/bdp','src/bdp'].flatMap(path =>
    ['--mount', 'type=bind,source=' + join(root, path) + ',target=/app/' + path + ',readonly']);
  const entryArgs = mode
    ? ['--disposable-only','--native','/usr/local/bin/fixture-auth','/opt/fixture-auth/migrations',
      ...(publicReplies ? ['--public-replies-stdin'] : []),mode] : [];
  const run = spawnSync('docker', ['run','--rm',...(publicReplies ? ['-i'] : []),'--network=none','--read-only','--user','postgres',
    '--tmpfs','/tmp:rw,nosuid,nodev,mode=1777', ...mounts, image, ...entryArgs], {
    ...(publicReplies ? { input: publicReplies, stdio: ['pipe','inherit','inherit'] } : { stdio: 'inherit' }), windowsHide: true });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error('Disposable provider and database proof failed');
}

export async function runFirstReviewerProviderProof(args) {
  const modes = ['--enroll-suspended', '--pilot-invitations', '--invitation-delivery', '--pilot-activation',
    '--pilot-workspace', '--pilot-county-access', '--pilot-parcel-search', '--bexar-live-lookup', '--pilot-saved-parcels', '--pilot-project-boards'];
  const mode = modes.includes(args.at(-1)) ? args.at(-1) : null;
  const base = mode ? args.slice(0, -1) : args;
  const projectBoards = mode === '--pilot-project-boards' ? await import('./pilot-project-boards-scenario.mjs') : null;
  const savedParcels = (projectBoards || mode === '--pilot-saved-parcels') ? await import('./pilot-saved-parcels-scenario.mjs') : null;
  const bexar = (savedParcels || mode === '--bexar-live-lookup') ? await import('./pilot-bexar-live-scenario.mjs') : null;
  if (base.length === 1 && base[0] === '--disposable-only') {
    const replies = bexar && await bexar.capturePublicReplies(Boolean(projectBoards));
    if (replies) console.log('Public source verified: San Antonio City Hall matched by BCAD property ID and street address.');
    return dockerProof(mode, replies);
  }
  const stdin = bexar && base.length === 5 && base.at(-1) === '--public-replies-stdin';
  if (stdin) base.pop();
  if (base.length !== 4 || base[0] !== '--disposable-only' || base[1] !== '--native') {
    throw new Error('Usage: --disposable-only [--native /path/to/auth /path/to/migrations] [' + modes.join(' | ') + ']');
  }
  const enrollment = mode ? await import('./suspended-enrollment-scenario.mjs') : null;
  const parcelLookup = (bexar || mode === '--pilot-parcel-search') ? await import('./pilot-parcel-search-scenario.mjs') : null;
  const countyAccess = (parcelLookup || mode === '--pilot-county-access') ? await import('./pilot-county-access-scenario.mjs') : null;
  const workspace = (countyAccess || mode === '--pilot-workspace') ? await import('./pilot-workspace-scenario.mjs') : null;
  const activation = (workspace || mode === '--pilot-activation') ? await import('./pilot-activation-scenario.mjs') : null;
  const delivery = (activation || mode === '--invitation-delivery') ? await import('./invitation-delivery-scenario.mjs') : null;
  const pilot = (delivery || mode === '--pilot-invitations') ? await import('./pilot-invitation-scenario.mjs') : null;
  const publicFetch = bexar && (stdin ? await bexar.readPublicReplies(process.stdin,Boolean(projectBoards)) : fetch);
  await runDisposableCustodianProvider([base[0], base[2], base[3]], context =>
    exerciseReceipts(context, { enrollment, pilot, delivery, activation, workspace, countyAccess, parcelLookup,
      bexar: bexar && { ...bexar, publicFetch }, savedParcels, projectBoards }));
  if (projectBoards) {
    console.log('PASS collaborative acquisition pilot: four signed-in accounts verified private sharing, project membership, assignment, the supervisor decision queue, history and access removal.');
    return;
  }
  if (savedParcels) {
    console.log('PASS five-parcel follow-ups: overdue and due-today actions appeared in order after a new sign-in. Completing an action removed it from Needs attention. Parked and passed parcels retained their reasons.');
    console.log('PASS acquisition board: the saved Bexar stage survived a new sign-in. Stage filters, account isolation and stale edits were verified.');
    console.log('PASS C14B2C3M: the member saved one Bexar parcel, signed out and reopened it after signing back in. Another account’s shortlist stayed private. Source withdrawal and county removal blocked access.');
    return;
  }
  if (bexar) {
    console.log('PASS C14B2C3L: the assigned member found San Antonio City Hall by property ID and street address. Withdrawing the source or removing Bexar access blocked an in-flight result.');
    return;
  }
  if (parcelLookup) {
    console.log('PASS C14B2C3K: the member found sample parcels by exact ID and street address in assigned counties. Withdrawing the sample catalog hid results. Removing county access blocked the next search.');
    return;
  }
  if (countyAccess) {
    console.log('PASS C14B2C3J: the owner designated a county manager. The member saw assigned counties by name. Removing the manager blocked further changes. Zero allowed counties at the end.');
    return;
  }
  if (workspace) {
    console.log('PASS C14B2C3I: an active member signed in with an already-enrolled authenticator. Sign-out, factor removal and suspension blocked workspace access. Zero county grants.');
    return;
  }
  if (activation) {
    console.log('PASS C14B2C3H: the enrollment reviewer activated one account using fresh MFA. A revoked reviewer could not activate the second. Zero application sessions and county grants.');
    return;
  }
  if (delivery) {
    console.log('PASS C14B2C3G: one email captured after retry. The signed-in applicant submitted the in-app invitation for independent review and enrolled suspended.');
    return;
  }
  if (pilot) {
    console.log('PASS C14B2C3F: owner and designated sponsors issued invitations. Removal invalidated unused invitations. Independent review enrolled one suspended account.');
    return;
  }
  console.log(enrollment
    ? 'PASS C14B2C3E: approved applicant enrolled suspended exactly once. Audit rollback and reviewer revocation verified. Zero sessions and county grants.'
    : 'PASS C14B2C3D: two MFA approvals bound to one reviewer request. Concurrent replay, rollback, expiry and revocation verified.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runFirstReviewerProviderProof(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
