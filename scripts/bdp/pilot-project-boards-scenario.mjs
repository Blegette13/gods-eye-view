import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPilotWorkspace } from '../../server/providers/bdp-pilot-workspace.js';
import { startDisposableInvitationInbox } from '../../server/standalone/pilot-invitation-inbox-dev.mjs';
import { fixtureProvider, requests, sessionCookie, signInAtProvider } from './pilot-workspace-scenario.mjs';

const county = '48029',
  accountId = '109766';
const privateParcel = { county, accountId };
const names = ['Acquisition analyst', 'Team supervisor', 'Site specialist', 'Outside supervisor'];
const [analyst, supervisor, specialist, outsider] = [0, 1, 2, 3];
const privateNote = 'Private draft for my next review';
const privateAction = 'Verify my personal screening assumptions';

export async function installProjectBoards(admin) {
  for (const name of ['AcquisitionBoard', 'ParcelFollowups', 'ProjectBoards']) {
    const path = new URL(
      '../../server/standalone/sql/landOsPilot' + name + 'Disposable.sql',
      import.meta.url,
    );
    await admin.query(readFileSync(path, 'utf8'));
  }
}

export async function exerciseProjectBoards({
  admin,
  pools,
  provider,
  authOrigin,
  enrollAuthenticator,
  first,
  extra,
  publicFetch,
  inbox,
}) {
  const users = [first, ...extra],
    people = users.map(() => randomUUID());
  const org = randomUUID(),
    otherOrg = randomUUID(),
    project = randomUUID(),
    otherProject = randomUUID(),
    secondProject = randomUUID();
  const issuer = provider.projectUrl + '/auth/v1';
  await admin.query('INSERT INTO ldos_projects.organizations(id,name) VALUES ($1,$2),($3,$4)', [
    org,
    'Fieldstone Acquisition',
    otherOrg,
    'Separate company',
  ]);
  for (const [i, user] of users.entries()) {
    await admin.query(
      'INSERT INTO ldos_projects.directory(org,id,issuer,subject,name,supervisor) VALUES($1,$2,$3,$4,$5,$6)',
      [
        i === outsider ? otherOrg : org,
        people[i],
        issuer,
        user.subject,
        names[i],
        i === supervisor || i === outsider,
      ],
    );
    await admin.query(
      "INSERT INTO ldos_app_auth.county_grants(subject,county_fips,grant_state) VALUES($1,$2,'allowed')",
      [user.subject, county],
    );
  }
  const workspace = createPilotWorkspace({
    provider: fixtureProvider(provider, authOrigin),
    pool: pools.workspace,
    sessionKey: randomBytes(32),
    parcelSearch: true,
    bexarLive: true,
    savedParcels: true,
    projectBoards: true,
    publicParcelFetch: publicFetch,
  });
  const app = await startDisposableInvitationInbox({
    workspace,
    inbox,
    authOrigin,
    publishableKey: provider.publishableKey,
  });
  const origin = new URL(app.url).origin,
    api = requests(origin);
  const devices = [],
    cookies = [];
  async function signIn(i) {
    const device = devices[i],
      token = await signInAtProvider(authOrigin, users[i]);
    const challenge = await api('challenge', { token, body: { factor: device.path.split('/').at(-1) } });
    assert.equal(challenge.status, 201, 'Workspace challenge');
    const { attempt } = await challenge.json();
    cookies[i] = sessionCookie(
      await api('confirm', { token, body: { attempt, code: await device.nextCode() } }),
    );
  }
  async function http(i, path, data, expected = 200) {
    const response = await api(path, { cookie: cookies[i], ...(data && { body: data }) });
    const payload = await response.json();
    assert.equal(response.status, expected, path + ' for ' + names[i] + ': ' + JSON.stringify(payload));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if ([400, 401, 403, 404, 503].includes(expected)) assert.deepEqual(payload, {});
    return payload;
  }
  const read = (i, command, params, status) => http(i, 'projects/' + command, params, status);
  const write = (i, cmd, data, status) =>
    read(i, cmd, { org, project, operationId: randomUUID(), ...data }, status);
  const scope = { org, project };
  const context = (i = supervisor, board = project) => read(i, 'context', { org, project: board });
  const cards = async (i, view = 'project', override = {}) =>
    (
      await read(i, 'cards', {
        org,
        project: ['project', 'archived'].includes(view) ? project : '',
        view,
        owner: '',
        after: '',
        ...override,
      })
    ).cards;
  const card = async (i = supervisor) => (await cards(i))[0];
  async function team(member, role, options = {}, expected = 200) {
    const board = options.project ?? project;
    return write(
      supervisor,
      'team',
      {
        project: board,
        version: (await context(supervisor, board)).version,
        member: people[member],
        role,
        replacement: '',
        ...options,
      },
      expected,
    );
  }
  const requested = {
    question: 'Authorize a utility capacity review?',
    recommendation: 'Review the utility letter before an offer.',
    evidence: 'https://example.org/utility-letter',
  };
  const plan = {
    stage: 'Due Diligence',
    nextAction: 'Request the utility letter',
    dueOn: '2020-01-02',
    blocker: 'Utility capacity pending',
  };
  const work = async (i = analyst) =>
    (await http(i, 'list-followups', { county, view: 'all', stage: '', after: '' })).parcels;
  try {
    await Promise.all(
      users.map(async (user, i) => {
        devices[i] = await enrollAuthenticator(user.token);
        await devices[i].verify();
        await signIn(i);
      }),
    );
    assert.equal(new Set(cookies).size, users.length);
    assert.equal((await http(analyst, '')).projectBoardsAvailable, true);
    assert.deepEqual((await read(outsider, 'organizations')).organizations, [
      { id: otherOrg, name: 'Separate company' },
    ]);
    assert.deepEqual((await read(analyst, 'home', { org })).projects, []);
    await read(outsider, 'home', { org }, 403);
    await write(analyst, 'create', { name: 'Unapproved project' }, 403);
    await write(supervisor, 'create', { name: 'San Antonio sites' });
    await write(outsider, 'create', { org: otherOrg, project: otherProject, name: 'Independent project' });
    await read(outsider, 'context', scope, 403);
    await read(specialist, 'context', scope, 403);
    await read(outsider, 'history', { ...scope, accountId, before: '' }, 403);
    await read(outsider, 'cards', { ...scope, view: 'project', owner: '', after: '' }, 403);
    await read(analyst, 'organizations', { subject: users[supervisor].subject }, 400);
    assert.equal(
      (
        await api('projects/organizations', {
          cookie: cookies[supervisor],
          site: 'https://unrelated.example',
        })
      ).status,
      403,
    );
    for (const table of ['directory', 'parcels', 'activity', 'receipts']) {
      await assert.rejects(pools.workspace.query('SELECT * FROM ldos_projects.' + table), { code: '42501' });
    }
    await team(analyst, 'Member');
    await team(specialist, 'Member');
    assert.equal(Object.hasOwn(await context(analyst), 'directory'), false);
    assert.equal((await team(supervisor, 'Removed', {}, 409)).problem, 'last_lead');
    await http(analyst, 'save-parcel', privateParcel);
    await http(analyst, 'save-followup', {
      ...privateParcel,
      version: (await work())[0].version,
      nextAction: privateAction,
      dueOn: '2027-04-10',
      disposition: 'Active',
      reason: privateNote,
    });
    const privateRow = (await work())[0];
    const share = { accountId, version: privateRow.version, includeAction: 'no', includeNote: 'no' };
    await write(analyst, 'share', share);
    const shared = await card();
    assert.deepEqual(
      [shared.accountId, shared.owner, shared.stage, shared.reason, shared.nextAction, shared.dueOn],
      [accountId, people[analyst], 'Identified', null, null, null],
    );
    assert.deepEqual(
      (await cards(analyst, 'mine')).map((c) => c.version),
      [shared.version],
    );
    assert.deepEqual(await work(supervisor), []);
    await write(supervisor, 'share', share, 404);
    await write(analyst, 'share', { ...share, includeAction: 'yes', includeNote: 'yes' });
    assert.deepEqual(await card(), shared);
    await write(supervisor, 'create', { project: secondProject, name: 'Utility review' });
    await team(analyst, 'Member', { project: secondProject });
    await write(analyst, 'share', {
      ...share,
      project: secondProject,
      includeAction: 'yes',
      includeNote: 'yes',
    });
    const [included] = await cards(analyst, 'project', { project: secondProject });
    assert.deepEqual(
      [included.reason, included.nextAction, included.dueOn],
      [privateNote, privateAction, '2027-04-10'],
    );
    await team(analyst, 'Lead', { project: secondProject });
    assert.equal((await context(analyst, secondProject)).lead, true);
    assert.equal((await context(analyst)).lead, false);
    assert.deepEqual(
      (await cards(analyst, 'managed')).map((c) => c.project),
      [secondProject],
    );
    await team(analyst, 'Member', { project: secondProject });
    await read(specialist, 'history', { org, project: secondProject, accountId, before: '' }, 403);
    await write(supervisor, 'archive', {
      project: secondProject,
      version: (await context(supervisor, secondProject)).version,
      state: 'archived',
    });
    assert.equal((await cards(analyst, 'mine')).length, 1);
    const edit = { accountId, version: shared.version };
    await write(specialist, 'plan', { ...edit, ...plan }, 403);
    await write(analyst, 'assign', { ...edit, member: people[specialist] }, 403);
    await write(
      analyst,
      'team',
      {
        member: people[outsider],
        role: 'Member',
        replacement: '',
        version: (await context(analyst)).version,
      },
      403,
    );
    await write(supervisor, 'assign', { ...edit, member: people[outsider] }, 403);
    await write(supervisor, 'assign', { ...edit, member: people[specialist] });
    assert.equal((await cards(specialist, 'mine'))[0].ownerName, names[specialist]);
    assert.deepEqual(await cards(analyst, 'mine'), []);
    const before = (await card()).version;
    const competing = await Promise.all(
      ['Request the utility letter', 'Check utility capacity'].map((nextAction) =>
        api('projects/plan', {
          cookie: cookies[specialist],
          body: { ...scope, operationId: randomUUID(), accountId, version: before, ...plan, nextAction },
        }),
      ),
    );
    assert.deepEqual(competing.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await cards(supervisor, 'blocked'))[0].blocker, plan.blocker);
    assert.equal((await cards(supervisor, 'overdue'))[0].dueOn, plan.dueOn);
    await read(analyst, 'cards', { org, project: '', view: 'managed', owner: '', after: '' }, 403);
    const note = {
      operationId: randomUUID(),
      accountId,
      note: 'Utility correspondence attached',
      evidence: requested.evidence,
    };
    await write(analyst, 'comment', note);
    await write(analyst, 'comment', note);
    assert.equal(
      (await write(analyst, 'comment', { ...note, note: 'Different payload' }, 409)).problem,
      'conflict',
    );
    await write(specialist, 'request', { accountId, version: (await card()).version, ...requested });
    const [decision] = await cards(supervisor, 'decisions');
    assert.deepEqual(
      [decision.decision.question, decision.decision.askedBy],
      [requested.question, names[specialist]],
    );
    await write(
      analyst,
      'resolve',
      { accountId, version: decision.version, outcome: 'Park', reason: 'Await the utility letter' },
      403,
    );
    await write(supervisor, 'resolve', {
      accountId,
      version: decision.version,
      outcome: 'Park',
      reason: 'Await the utility letter',
    });
    assert.deepEqual(await cards(supervisor, 'decisions'), []);
    assert.deepEqual(await cards(supervisor, 'overdue'), []);
    const resolved = await card(specialist);
    assert.deepEqual(
      [resolved.disposition, resolved.reason, resolved.decision],
      ['Parked', 'Await the utility letter', null],
    );
    const { events } = await read(analyst, 'history', { ...scope, accountId, before: '' });
    assert.equal(events.filter((e) => e.event === 'comment').length, 1);
    assert.equal(events.find((e) => e.event === 'resolve').actor, names[supervisor]);
    assert.ok(!JSON.stringify(events).includes(privateNote));
    await write(supervisor, 'reopen', { accountId, version: resolved.version });
    await write(supervisor, 'cardArchive', { accountId, version: (await card()).version, state: 'archived' });
    assert.deepEqual(await cards(analyst), []);
    assert.equal((await write(analyst, 'share', share, 409)).problem, 'archived');
    const [archived] = await cards(supervisor, 'archived');
    await write(supervisor, 'cardArchive', { accountId, version: archived.version, state: 'active' });
    await write(supervisor, 'archive', { version: (await context()).version, state: 'archived' });
    assert.ok((await cards(specialist, 'mine')).every((c) => c.project !== project));
    await write(analyst, 'comment', { ...note, operationId: randomUUID() }, 409);
    await write(supervisor, 'archive', { version: (await context()).version, state: 'active' });
    if (process.env.LDOS_FIXTURE_CHROMIUM) {
      const { exerciseBrowser } = await import('./pilot-project-boards-browser.mjs');
      await exerciseBrowser({
        origin,
        cookies,
        project,
        people,
        executablePath: process.env.LDOS_FIXTURE_CHROMIUM,
      });
    }
    assert.equal((await team(specialist, 'Removed', {}, 409)).problem, 'replacement');
    await team(specialist, 'Removed', { replacement: people[analyst] });
    assert.equal((await card(analyst)).owner, people[analyst]);
    await read(specialist, 'context', scope, 403);
    assert.ok((await cards(specialist, 'mine')).every((c) => c.project !== project));
    await read(specialist, 'history', { ...scope, accountId, before: '' }, 403);
    await http(analyst, 'logout');
    await read(analyst, 'context', scope, 401);
    await signIn(analyst);
    assert.equal((await card(analyst)).owner, people[analyst]);
    assert.equal((await work())[0].reason, privateNote);
    await http(analyst, 'remove-parcel', privateParcel);
    assert.equal((await card(analyst)).accountId, accountId);
    await verifyPages(admin, read, scope, people[supervisor]);
    const file = { ...scope, accountId };
    const initial = await read(analyst,'workbook',file);
    const {screening} = await read(analyst,'screen',file);
    assert.ok(screening.reportedAcres > 0 && screening.sourceCoverage.flood && screening.sourceCoverage.energy);
    assert.equal(Object.hasOwn(screening,'geometry'),false);
    await read(specialist,'screen',file,403);
    const sale = {status:'Owner open to an offer',askingPrice:'110000',source:'Fixture owner call',asOf:'2026-12-10'};
    const editSale = {accountId,version:initial.version,section:'sale',value:JSON.stringify(sale)};
    await write(analyst,'work',editSale);
    await write(supervisor,'work',editSale,409);
    assert.deepEqual((await read(supervisor,'workbook',file)).work.sale,sale);
    assert.equal((await read(supervisor,'workbook',{...file,project:secondProject})).work.sale,undefined);
    await read(outsider,'workbook',file,403);
    await write(specialist,'work',editSale,403);
    await write(analyst,'comment',{accountId,note:'The owner may accept a lower price.',evidence:''});
    const notes = await read(supervisor,'notes',{...file,before:''});
    assert.equal(notes.events[0].detail.note,'The owner may accept a lower price.');
    assert.ok(notes.events.every(event=>event.event==='comment') && notes.next);
    const packetId=randomUUID(), packet={packetId,name:'Two-tract purchase',budget:'250000',members:accountId+',400',version:''};
    await write(analyst,'packet',packet,403);
    await write(supervisor,'packet',{...packet,members:accountId+',2147483647'},404);
    const packetOp=randomUUID();
    await write(supervisor,'packet',{...packet,operationId:packetOp});
    await write(supervisor,'packet',{...packet,operationId:packetOp});
    const [joined]=(await read(analyst,'packets',scope)).packets;
    assert.deepEqual(joined.members,['400',accountId]);
    assert.equal(joined.budget,'250000');
    assert.deepEqual((await read(supervisor,'packets',{...scope,project:secondProject})).packets,[]);
    await write(supervisor,'packet',{...packet,version:randomUUID()},409);
    await write(supervisor,'packet',{...packet,version:joined.version,members:'400,401'});
    const [changed]=(await read(analyst,'packets',scope)).packets;
    assert.deepEqual(changed.members,['400','401']);
    await write(supervisor,'dissolve',{packetId,version:changed.version});
    assert.deepEqual((await read(analyst,'packets',scope)).packets,[]);
    await admin.query('UPDATE ldos_lookup.bexar_publication SET enabled=false');
    await read(analyst, 'history', { ...scope, accountId, before: '' }, 503);
    await write(supervisor, 'comment', { ...note, operationId: randomUUID() }, 503);
    await read(analyst,'packets',scope,503);
    await read(analyst,'workbook',file,503);
    await admin.query('UPDATE ldos_lookup.bexar_publication SET enabled=true');
    await admin.query('UPDATE ldos_projects.directory SET active=false WHERE org=$1 AND id=$2', [
      org,
      people[analyst],
    ]);
    await read(analyst, 'context', scope, 403);
    assert.deepEqual((await read(analyst, 'organizations')).organizations, []);
    await admin.query(
      "UPDATE ldos_app_auth.county_grants SET grant_state='denied' WHERE subject=ANY($1::uuid[]) AND county_fips=$2",
      [users.map((u) => u.subject), county],
    );
    await read(supervisor, 'context', scope, 403);
    await read(outsider, 'organizations', undefined, 403);
  } finally {
    await app.close();
    workspace.close();
  }
}

async function verifyPages(admin, read, scope, owner) {
  // Synthetic references exercise page boundaries in the disposable database.
  await admin.query(
    "INSERT INTO ldos_projects.parcels(org,project,owner_id,property,stage) SELECT $1,$2,$3,id,'Screening' FROM generate_series(400,422) AS id",
    [scope.org, scope.project, owner],
  );
  const data = { ...scope, view: 'project', owner, after: '' };
  const first = await read(supervisor, 'cards', data);
  assert.equal(first.cards.length, 20);
  const second = await read(supervisor, 'cards', { ...data, after: first.next });
  assert.equal(second.next, null);
  assert.deepEqual(
    [...first.cards, ...second.cards].map((c) => Number(c.accountId)),
    Array.from({ length: 23 }, (_, i) => 400 + i),
  );
  for (let i = 0; i < 22; i++)
    await read(analyst, 'comment', {
      ...scope,
      operationId: randomUUID(),
      accountId,
      note: 'Activity ' + i,
      evidence: '',
    });
  const history = { ...scope, accountId, before: '' };
  const recent = await read(analyst, 'history', history),
    earlier = await read(analyst, 'history', { ...history, before: recent.next });
  assert.equal(recent.events.length, 20);
  assert.ok(
    earlier.events.length > 0 &&
      recent.events.every((e) => earlier.events.every((other) => other.id !== e.id)),
  );
}
