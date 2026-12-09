const county = '48029';
const sql = 'SELECT * FROM ldos_lookup.personal_bexar_parcels($1,$2,$3,$4,$5,$6,$7,$8)';
const pageSize = 20;
const maxPropertyId = 2_147_483_647;

function validId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= maxPropertyId;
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
