import { ACQUISITION_STAGES } from '../../src/bdp/acquisition/session.js';
import { isCustodianUuid } from './bdp-custodian-assurance.js';

const county = '48029';
const sql = 'SELECT * FROM ldos_lookup.personal_bexar_parcels($1,$2,$3,$4,$5,$6,$7,$8)';
const boardSql = 'SELECT * FROM ldos_lookup.personal_bexar_board($1,$2,$3,$4,$5,$6,$7,$8)';
const pageSize = 20;
const maxPropertyId = 2_147_483_647;

function validId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= maxPropertyId;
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
