import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjectBoards, validProjectRequest } from '../../../server/providers/bdp-project-boards.js';
import { startDisposableInvitationInbox } from '../../../server/standalone/pilot-invitation-inbox-dev.mjs';

const org = randomUUID(),
  project = randomUUID(),
  version = randomUUID(),
  operationId = randomUUID();
const parcel = { org, project, version, operationId, accountId: '109766' };

test('project sharing requires explicit choices and accepts only the saved version of a valid parcel', () => {
  const share = { ...parcel, includeAction: 'no', includeNote: 'yes' };
  assert.ok(validProjectRequest('share', share));
  for (const wrong of [
    { org: '' },
    { includeNote: true },
    { includeAction: '' },
    { project: '48029' },
    { accountId: '0109766' },
    { actor: randomUUID() },
    { owner: randomUUID() },
    { note: 'extra private notes' },
    { version: 'old' },
  ])
    assert.equal(validProjectRequest('share', { ...share, ...wrong }), false);
  assert.equal(validProjectRequest('delete', parcel), false);
});

test('project scope, assignment and decision fields have narrow input formats', () => {
  const list = { org, project: '', view: 'decisions', owner: '', after: '' };
  assert.ok(validProjectRequest('cards', list));
  assert.ok(!validProjectRequest('cards', { ...list, project }));
  assert.ok(!validProjectRequest('cards', { ...list, view: 'project' }));
  assert.ok(validProjectRequest('cards', { ...list, view: 'project', project, owner: randomUUID() }));
  const work = {
    ...parcel,
    stage: 'Screening',
    nextAction: 'Review the survey',
    dueOn: '2028-02-29',
    blocker: '',
  };
  assert.ok(validProjectRequest('plan', work));
  for (const fields of [
    { nextAction: '' },
    { dueOn: '' },
    { dueOn: '2027-02-29' },
    { blocker: 'x'.repeat(301) },
    { stage: 'Closed' },
  ])
    assert.ok(!validProjectRequest('plan', { ...work, ...fields }));
  const request = {
    ...parcel,
    question: 'Review the survey?',
    recommendation: 'Proceed with review',
    evidence: 'https://example.org/survey',
  };
  assert.ok(validProjectRequest('request', request));
  for (const fields of [
    { evidence: 'http://example.org' },
    { evidence: 'https://user:password@example.org' },
    { recommendation: '  ' },
    { question: 'x'.repeat(301) },
  ])
    assert.ok(!validProjectRequest('request', { ...request, ...fields }));
  assert.ok(!validProjectRequest('resolve', { ...parcel, outcome: 'Delete', reason: 'irreversible' }));
});

test('the session supplies identity and only a project lead receives directory picks', async () => {
  let lead = false;
  const run = createProjectBoards(async (handle, sql, params) => {
    assert.equal(handle, 'test-handle');
    assert.match(sql, /ldos_projects\.workspace/);
    assert.deepEqual(params, ['context', JSON.stringify({ org, project })]);
    return {
      row: {
        outcome: 'ok',
        result: { members: [], version, archived: false, lead, directory: [], private: 'omitted' },
      },
    };
  });
  const result = { status: 200, members: [], version, archived: false, lead: false };
  assert.deepEqual(await run('test-handle', 'context', { org, project }), result);
  lead = true;
  assert.deepEqual(await run('test-handle', 'context', { org, project }), {
    ...result,
    lead: true,
    directory: [],
  });
  for (const [outcome, expected] of [
    ['denied', 403],
    ['missing', 404],
    ['replacement', 409],
    ['unavailable', 503],
    ['unknown', 503],
  ]) {
    const check = createProjectBoards(async () => ({ row: { outcome, result: { private: 'omitted' } } }));
    assert.deepEqual(
      await check('h', 'context', { org, project }),
      expected === 409 ? { status: expected, problem: outcome } : { status: expected },
    );
  }
  assert.deepEqual(await createProjectBoards(async () => null)('h', 'home', { org }), { status: 401 });
});

test('project routes require the enabled service, the member cookie and the same origin', async () => {
  let calls = 0;
  const workspace = {
    projectBoards: async (raw, cmd, body) => {
      assert.deepEqual([raw, cmd, body], ['sample', 'home', { org }]);
      calls++;
      return { status: 200, projects: [] };
    },
  };
  for (const enabled of [true, false]) {
    const app = await startDisposableInvitationInbox({
      inbox: {},
      workspace: enabled ? workspace : {},
      authOrigin: 'http://127.0.0.1:2222',
      publishableKey: 'sb_publishable_fixture_test',
    });
    try {
      const origin = new URL(app.url).origin;
      const post = async (params, { headers = {}, cookie = true } = {}) =>
        fetch(origin + '/api/pilot/workspace/projects/home', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: origin,
            ...(cookie && { Cookie: '__Host-ldos_pilot=sample' }),
            ...headers,
          },
          body: JSON.stringify(params),
        });
      if (!enabled) {
        assert.equal((await post({ org })).status, 404);
        continue;
      }
      assert.equal((await post({ org }, { cookie: false })).status, 401);
      assert.equal((await post({ org }, { headers: { Origin: 'https://unrelated.example' } })).status, 403);
      assert.equal((await post({ org, role: 'Lead' })).status, 400);
      const reply = await post({ org });
      assert.equal(reply.status, 200);
      assert.equal(reply.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await reply.json(), { projects: [] });
    } finally {
      await app.close();
    }
  }
  assert.equal(calls, 1);
});
