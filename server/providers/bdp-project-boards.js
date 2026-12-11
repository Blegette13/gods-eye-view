import { ACQUISITION_STAGES } from '../../src/bdp/acquisition/session.js';
import { validateSection, validAmount } from '../../src/bdp/acquisition/casework.js';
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
  notes: [...project, 'accountId', 'before'],
  workbook: [...project, 'accountId'],
  screen: [...project, 'accountId'],
  packets: project,
  work: [...card, 'section', 'value'],
  packet: [...project, 'operationId', 'packetId', 'version', 'name', 'budget', 'members'],
  dissolve: [...change, 'packetId'],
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
  packetId: uuid,
  budget: optional(validAmount),
  section: line(64),
  value: value => value.length <= 30000,
  members: value => {
    const ids = value.split(',');
    return ids.length >= 2 && ids.length <= 20 && new Set(ids).size === ids.length && ids.every(validId);
  },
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
    } else if (command === 'packet' && field === 'version' && value === '') continue;
    else if (command === 'history' && field === 'accountId' && value === '') continue;
    else if (!validators[field](value)) return false;
  }
  if (command === 'work') {
    try { validateSection(data.section, JSON.parse(data.value)); } catch { return false; }
  }
  return command !== 'plan' || Boolean(data.nextAction) === Boolean(data.dueOn);
}

const readKeys = {
  organizations: ['organizations'],
  home: ['me', 'name', 'canCreate', 'projects'],
  context: ['members', 'version', 'archived', 'lead', 'directory'],
  cards: ['cards', 'next'],
  history: ['events', 'next'],
  notes: ['events', 'next'],
  workbook: ['work', 'version'],
  packets: ['entries', 'packets'],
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
export function createProjectBoards(readMember, screenParcel) {
  async function query(raw, command, data) {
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
    if (command === 'screen') {
      if (typeof result.revision !== 'string' || !uuid(result.release) || !uuid(result.projectVersion) || !uuid(result.parcelVersion))
        return {status:503};
      return {status:200, stamp:[result.revision,result.release,result.projectVersion,result.parcelVersion].join('/')};
    }
    const payload = { status: 200 };
    for (const key of readKeys[command] ?? []) {
      if (key === 'directory' && result.lead !== true) continue;
      if (!Object.hasOwn(result, key)) return { status: 503 };
      payload[key] = result[key];
    }
    return payload;
  }
  return async (raw, command, data) => {
    if (!validProjectRequest(command,data)) return {status:400};
    const initial = await query(raw,command,data);
    if (command !== 'screen' || initial.status !== 200) return initial;
    if (!screenParcel) return {status:503};
    let screening;
    try { screening = await screenParcel(data.accountId); } catch { return {status:503}; }
    const final = await query(raw,command,data);
    if (final.status !== 200) return final;
    if (initial.stamp !== final.stamp) return {status:409,problem:'conflict'};
    return {status:200,screening};
  };
}
