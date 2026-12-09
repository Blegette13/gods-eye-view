const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const controls = /\p{Cc}/u;
const lookupSql = 'SELECT * FROM ldos_lookup.find_parcels($1,$2,$3,$4,$5,$6,$7)';

function validId(value) {
  return typeof value === 'string' && idPattern.test(value) && !controls.test(value);
}

function validRecord(record) {
  if (!validId(record?.accountId)) return false;
  const address = record.siteAddress;
  return (
    address === null ||
    (typeof address === 'string' &&
      address.trim().length > 0 &&
      !controls.test(address) &&
      [...address].length <= 120)
  );
}

export function createPilotParcelSearch(readMember) {
  return async (raw, { county, by, term }) => {
    if (
      typeof county !== 'string' ||
      county.length !== 5 ||
      !/^48[0-9]{3}$/.test(county) ||
      typeof term !== 'string' ||
      !term.isWellFormed() ||
      controls.test(term)
    )
      return { status: 400 };
    const value = term.trim();
    const length = [...value].length;
    const valid = by === 'id' ? validId(value) : by === 'address' && length >= 2 && length <= 120;
    if (!valid) return { status: 400 };

    const member = await readMember(raw, lookupSql, [county, by, value]);
    if (!member) return { status: 401 };
    const { outcome, records } = member.row;
    if (outcome === 'denied') return { status: 403 };
    if (['unavailable', 'no_match', 'refine'].includes(outcome) && records === null)
      return { status: 200, state: outcome, county, source: 'sample' };
    if (
      outcome !== 'matches' ||
      !Array.isArray(records) ||
      records.length < 1 ||
      records.length > 10 ||
      !records.every(validRecord) ||
      new Set(records.map((r) => r.accountId)).size !== records.length ||
      (by === 'id' && (records.length !== 1 || records[0].accountId !== value))
    )
      return { status: 503 };
    return {
      status: 200,
      state: 'matches',
      county,
      source: 'sample',
      records: records.map(({ accountId, siteAddress }) => ({ accountId, siteAddress })),
    };
  };
}
