import { ACQUISITION_STAGES } from '../../src/bdp/acquisition/session.js';
import { isCustodianUuid as uuid } from './bdp-custodian-assurance.js';
import { validId, validDay, validNote } from './bdp-pilot-saved-parcels.js';

const project = ['org', 'project'];
const change = [...project, 'operationId', 'version'];
const card = [...change, 'accountId'];

// The HTTP reader and provider use the same whitelist. The actor and organization role come from the session.
export const projectCommands = Object.freeze({
  organizations: [],
  home: ['org'],
  context: project,
  cards: [...project, 'view', 'owner', 'after'],
  history: [...project, 'accountId', 'before'],
  create: [...project, 'operationId', 'name'],
  team: [...change, 'member', 'role', 'replacement'],
  archive: [...change, 'state'],
  share: [...card, 'includeAction', 'includeNote'],
  plan: [...card, 'stage', 'nextAction', 'dueOn', 'blocker'],
  assign: [...card, 'member'],
  comment: [...project, 'operationId', 'accountId', 'note', 'evidence'],
  request: [...card, 'question', 'recommendation', 'evidence'],
  resolve: [...card, 'outcome', 'reason'],
  cardArchive: [...card, 'state'],
  reopen: card,
});
const optional = (validate) => (value) => value === '' || validate(value);
const oneOf = (values) => (value) => values.includes(value);
const line = (max) => (value) => validNote(value, max);
function reference(value) {
  if (!validNote(value, 800)) return false;
  try {
    const url = new URL(value);
    return (
      /^https:\/\//i.test(value) &&
      url.protocol === 'https:' &&
      !!url.hostname &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}
const validators = {
  org: uuid,
  project: uuid,
  operationId: uuid,
  version: uuid,
  member: uuid,
  owner: optional(uuid),
  replacement: optional(uuid),
  accountId: validId,
  name: line(100),
  stage: oneOf(ACQUISITION_STAGES),
  nextAction: optional(line(200)),
  dueOn: optional(validDay),
  blocker: optional(line(300)),
  note: line(600),
  question: line(300),
  recommendation: line(300),
  reason: line(600),
  evidence: optional(reference),
  view: oneOf(['mine', 'project', 'archived', 'managed', 'decisions', 'blocked', 'overdue']),
  role: oneOf(['Lead', 'Member', 'Removed']),
  state: oneOf(['active', 'archived']),
  includeAction: oneOf(['yes', 'no']),
  includeNote: oneOf(['yes', 'no']),
  outcome: oneOf(['Proceed', 'Park', 'Pass', 'Request follow-up']),
  before: optional((v) => /^[1-9]\d{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n),
  after: optional((v) =>
    /^(?:\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}\.\d{6}Z)?)?\/[0-9a-f-]{36}\/\d{10}$/.test(v),
  ),
};

export function validProjectRequest(command, data) {
  if (!Object.hasOwn(projectCommands, command) || !data || typeof data !== 'object' || Array.isArray(data))
    return false;
  const fields = projectCommands[command];
  if (Object.keys(data).length !== fields.length) return false;
  for (const field of fields) {
    const value = data[field];
    if (!Object.hasOwn(data, field) || typeof value !== 'string') return false;
    if (command === 'cards' && field === 'project' && !['project', 'archived'].includes(data.view)) {
      if (value !== '') return false;
    } else if (command === 'history' && field === 'accountId' && value === '') continue;
    else if (!validators[field](value)) return false;
  }
  return command !== 'plan' || Boolean(data.nextAction) === Boolean(data.dueOn);
}

const readKeys = {
  organizations: ['organizations'],
  home: ['me', 'name', 'canCreate', 'projects'],
  context: ['members', 'version', 'archived', 'lead', 'directory'],
  cards: ['cards', 'next'],
  history: ['events', 'next'],
};
const errors = {
  denied: 403,
  missing: 404,
  invalid: 400,
  conflict: 409,
  archived: 409,
  replacement: 409,
  last_lead: 409,
};
export function createProjectBoards(readMember) {
  return async (raw, command, data) => {
    if (!validProjectRequest(command, data)) return { status: 400 };
    const member = await readMember(raw, 'SELECT * FROM ldos_projects.workspace($1,$2,$3,$4,$5,$6::jsonb)', [
      command,
      JSON.stringify(data),
    ]);
    if (!member) return { status: 401 };
    const { outcome, result } = member.row;
    if (outcome !== 'ok') {
      const status = Object.hasOwn(errors, outcome) ? errors[outcome] : 503;
      return status === 409 ? { status, problem: outcome } : { status };
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) return { status: 503 };
    const payload = { status: 200 };
    for (const key of readKeys[command] ?? []) {
      if (key === 'directory' && result.lead !== true) continue;
      if (!Object.hasOwn(result, key)) return { status: 503 };
      payload[key] = result[key];
    }
    return payload;
  };
}
