import { ACQUISITION_STAGES } from '../../src/bdp/acquisition/session.js';
import { isCustodianUuid } from './bdp-custodian-assurance.js';

const county = '48029';
const sql = 'SELECT * FROM ldos_lookup.personal_bexar_parcels($1,$2,$3,$4,$5,$6,$7,$8)';
const boardSql = 'SELECT * FROM ldos_lookup.personal_bexar_board($1,$2,$3,$4,$5,$6,$7,$8)';
const followupListSql = 'SELECT * FROM ldos_lookup.personal_bexar_followups($1,$2,$3,$4,$5,$6,$7,$8)';
const followupEditSql =
  'SELECT * FROM ldos_lookup.personal_bexar_followups($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)';
const boardViews = ['all', 'attention', 'parked', 'passed'];
const dispositions = ['Active', 'Parked', 'Passed'];
const pageSize = 20;
const maxPropertyId = 2_147_483_647;

export function validId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= maxPropertyId;
}

export function validDay(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function validNote(value, limit = 200) {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value === value.trim() &&
    Array.from(value).length <= limit &&
    value.isWellFormed() &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
  );
}

function validFollowup({ nextAction, dueOn, disposition, reason }) {
  const scheduled = nextAction === null ? dueOn === null : validNote(nextAction) && validDay(dueOn);
  return (
    scheduled &&
    dispositions.includes(disposition) &&
    (reason === null ? disposition === 'Active' : validNote(reason))
  );
}

function followupCursor(after, view) {
  if (after === '') return { id: 0, day: null };
  if (view !== 'attention') return validId(after) ? { id: Number(after), day: null } : null;
  if (typeof after !== 'string') return null;
  const [day, id, extra] = after.split('/');
  return extra === undefined && validDay(day) && validId(id) ? { day, id: Number(id) } : null;
}

function followupPage(row, view, stage, cursor) {
  const rows = row.parcels,
    today = row.local_day;
  if (!validDay(today) || !Array.isArray(rows) || rows.length > pageSize + 1) return { status: 503 };
  const attention = view === 'attention';
  let last = cursor;
  const parcels = [];
  for (const item of rows) {
    if (
      !validId(item?.accountId) ||
      !ACQUISITION_STAGES.includes(item.stage) ||
      !isCustodianUuid(item.version) ||
      (stage && item.stage !== stage) ||
      !validFollowup(item)
    )
      return { status: 503 };
    const { accountId, stage: parcelStage, version, nextAction, dueOn, disposition, reason } = item;
    if (attention && (disposition !== 'Active' || !dueOn || dueOn > today)) return { status: 503 };
    if ((view === 'parked' && disposition !== 'Parked') || (view === 'passed' && disposition !== 'Passed'))
      return { status: 503 };
    const id = Number(accountId),
      day = attention ? dueOn : null;
    if ((last.day && day < last.day) || (day === last.day && id <= last.id)) return { status: 503 };
    last = { day, id };
    if (parcels.length < pageSize)
      parcels.push({ accountId, stage: parcelStage, version, nextAction, dueOn, disposition, reason });
  }
  const end = parcels.at(-1);
  const next = rows.length > pageSize ? (attention ? end.dueOn + '/' + end.accountId : end.accountId) : null;
  return { status: 200, county, today, stages: ACQUISITION_STAGES, parcels, next };
}

function boardStatus(member) {
  if (!member) return 401;
  switch (member.row.outcome) {
    case 'ok':
      return 200;
    case 'denied':
      return 403;
    case 'missing':
      return 404;
    case 'conflict':
      return 409;
    default:
      return 503;
  }
}

export function createSavedParcelOperations(readMember, searchBexar) {
  async function run(raw, command, propertyId, access) {
    const member = await readMember(raw, sql, [
      command,
      propertyId,
      access?.grant ?? null,
      access?.release ?? null,
    ]);
    if (!member) return { status: 401 };
    const { outcome, ids } = member.row;
    if (outcome === 'denied') return { status: 403 };
    if (outcome !== 'ok') return { status: 503 };
    if (command !== 'list') return { status: 200 };
    if (
      !Array.isArray(ids) ||
      ids.length > pageSize + 1 ||
      !ids.every((id, i) => Number.isInteger(id) && id <= maxPropertyId && id > (i ? ids[i - 1] : propertyId))
    )
      return { status: 503 };
    const accountIds = ids.slice(0, pageSize).map(String);
    return { status: 200, county, accountIds, next: ids.length > pageSize ? accountIds.at(-1) : null };
  }
  return {
    async listFollowups(raw, { county: selected, view, stage, after }) {
      if (
        selected !== county ||
        !boardViews.includes(view) ||
        (stage !== '' && !ACQUISITION_STAGES.includes(stage))
      )
        return { status: 400 };
      const cursor = followupCursor(after, view);
      if (!cursor) return { status: 400 };
      const member = await readMember(raw, followupListSql, [view, cursor.id, cursor.day, stage || null]);
      const status = boardStatus(member);
      return status === 200 ? followupPage(member.row, view, stage, cursor) : { status };
    },
    async saveFollowup(
      raw,
      { county: selected, accountId, version, nextAction, dueOn, disposition, reason },
    ) {
      if (typeof nextAction !== 'string' || typeof dueOn !== 'string' || typeof reason !== 'string')
        return { status: 400 };
      const plan = {
        nextAction: nextAction === '' ? null : nextAction,
        dueOn: dueOn === '' ? null : dueOn,
        disposition,
        reason: reason === '' ? null : reason,
      };
      if (selected !== county || !validId(accountId) || !isCustodianUuid(version) || !validFollowup(plan))
        return { status: 400 };
      const member = await readMember(raw, followupEditSql, [
        'edit',
        Number(accountId),
        null,
        null,
        plan.nextAction,
        plan.dueOn,
        disposition,
        plan.reason,
        version,
      ]);
      return { status: boardStatus(member) };
    },
    async listBoard(raw, { county: selected, after, stage }) {
      if (
        selected !== county ||
        (after !== '' && !validId(after)) ||
        (stage !== '' && !ACQUISITION_STAGES.includes(stage))
      )
        return { status: 400 };
      const member = await readMember(raw, boardSql, ['list', Number(after), stage || null, null]);
      const status = boardStatus(member);
      if (status !== 200) return { status };
      const rows = member.row.parcels;
      if (!Array.isArray(rows) || rows.length > pageSize + 1) return { status: 503 };
      let lastId = Number(after);
      for (const row of rows) {
        if (
          !validId(row?.accountId) ||
          Number(row.accountId) <= lastId ||
          !ACQUISITION_STAGES.includes(row.stage) ||
          (stage && row.stage !== stage) ||
          !isCustodianUuid(row.version)
        )
          return { status: 503 };
        lastId = Number(row.accountId);
      }
      const parcels = rows
        .slice(0, pageSize)
        .map(({ accountId, stage, version }) => ({ accountId, stage, version }));
      return {
        status,
        county,
        parcels,
        stages: ACQUISITION_STAGES,
        next: rows.length > pageSize ? parcels.at(-1).accountId : null,
      };
    },
    async moveParcel(raw, { county: selected, accountId, stage, version }) {
      if (
        selected !== county ||
        !validId(accountId) ||
        !ACQUISITION_STAGES.includes(stage) ||
        !isCustodianUuid(version)
      )
        return { status: 400 };
      const member = await readMember(raw, boardSql, ['move', Number(accountId), stage, version]);
      return { status: boardStatus(member) };
    },
    listSaved(raw, { county: selected, after }) {
      if (selected !== county || (after !== '' && !validId(after))) return { status: 400 };
      return run(raw, 'list', Number(after));
    },
    saveParcel(raw, { county: selected, accountId }) {
      if (selected !== county || !validId(accountId)) return { status: 400 };
      return searchBexar(raw, { county, by: 'id', term: accountId }, (report, access) => {
        if (report.state === 'no_match') return { status: 404 };
        if (
          report.state !== 'matches' ||
          report.records?.length !== 1 ||
          report.records[0]?.accountId !== accountId
        )
          return { status: 503 };
        return run(raw, 'save', Number(accountId), access);
      });
    },
    removeParcel(raw, { county: selected, accountId }) {
      if (selected !== county || !validId(accountId)) return { status: 400 };
      return run(raw, 'remove', Number(accountId));
    },
  };
}
