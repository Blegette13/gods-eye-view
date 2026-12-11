import { hasParcelMap, texasCounty } from '../config/texasCounties.js';
import { countyRecordSnapshot } from './countyRecord.js';
import { validateSection, validAmount } from './casework.js';

// Keep the two stored deal phases compatible with existing personal and project records.
export const ACQUISITION_STAGES = Object.freeze([
  'Identified', 'Screening', 'Due Diligence',
  'Negotiation', 'Under Contract', 'Acquired',
]);
// These six counties belong to the controlled account pilot. Public map coverage is tracked independently.
export const PILOT_COUNTIES = Object.freeze([
  Object.freeze({ name: 'Bexar', fips: '48029' }),
  Object.freeze({ name: 'Travis', fips: '48453' }),
  Object.freeze({ name: 'Williamson', fips: '48491' }),
  Object.freeze({ name: 'Hays', fips: '48209' }),
  Object.freeze({ name: 'Dallas', fips: '48113' }),
  Object.freeze({ name: 'Harris', fips: '48201' }),
]);
export const SEARCH_RADII_MILES = Object.freeze([0, 5, 10, 25, 50]);

export const LAND_PURPOSES = Object.freeze([
  'Residential development',
  'Commercial development',
  'Industrial / logistics',
  'Agriculture / rural',
  'Hold for investment',
  'Other / undecided',
]);

function optionalNonnegative(value, label) {
  if (value === '' || value === null || value === undefined) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1000000000000) {
    throw new Error(`${label} must be a valid nonnegative number.`);
  }
  return number;
}

export function normalizeLandCriteria(input = {}) {
  const county = texasCounty(input.county)?.name;
  if (!county) {
    throw new Error('Select a supported Texas county to begin.');
  }
  const radiusMiles = input.radiusMiles === undefined || input.radiusMiles === ''
    ? 0 : Number(input.radiusMiles);
  if (!SEARCH_RADII_MILES.includes(radiusMiles)) {
    throw new Error('Choose an available radius option.');
  }
  const purpose = String(input.purpose || '').trim();
  if (purpose && !LAND_PURPOSES.includes(purpose)) throw new Error('Choose a listed land use.');
  const zip = String(input.zip || '').trim();
  if (zip && !/^\d{5}$/.test(zip)) throw new Error('Enter a five-digit ZIP code.');
  const budgetMax = optionalNonnegative(input.budgetMax, 'Budget');
  const acresMin = optionalNonnegative(input.acresMin, 'Minimum acres');
  const acresMax = optionalNonnegative(input.acresMax, 'Maximum acres');
  if (acresMin !== null && acresMax !== null && acresMax < acresMin) {
    throw new Error('Maximum acres cannot be smaller than minimum acres.');
  }
  return Object.freeze({
    county, radiusMiles, purpose, zip, budgetMax, acresMin, acresMax,
  });
}
function safeText(input, max = 220) {
  return typeof input === 'string' ? input.slice(0, max).trim() : '';
}

export function memberBoardParcelPath(parcel) {
  const id = parcel?.providerData?.bcadPropertyId;
  if (parcel?.county !== 'Bexar' || parcel.countyFips !== '48029' || typeof id !== 'string' ||
      id !== parcel.parcelId || !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647) return null;
  return '/pilot/workspace#bexar-' + id;
}

export function acquisitionSnapshot(parcel) {
  if (!parcel || !hasParcelMap(parcel.county) || (parcel.countyFips && texasCounty(parcel.county)?.fips !== parcel.countyFips)) return null;
  const parcelId = safeText(parcel.parcelId, 100);
  if (!parcelId) return null;
  const countyFips = safeText(parcel.countyFips, 8);
  // County + external parcel ID are the durable logical identity for a
  // saved parcels, packet membership and work records.
  const key = `${parcel.county}:${parcelId}`;
  const acreage = parcel.property?.acres;
  const memberBoardPath = memberBoardParcelPath(parcel);
  return Object.freeze({
    key,
    county: parcel.county,
    countyFips: countyFips || null,
    parcelId,
    ...(memberBoardPath && { memberBoardPath }),
    address: safeText(parcel.property?.situsAddress) || `Parcel ${parcelId}`,
    ownerReported: safeText(parcel.owner?.name) || 'Not provided',
    acresReported: typeof acreage === 'number' && Number.isFinite(acreage) ? acreage : null,
    provider: safeText(parcel.source?.provider || parcel.source?.cad),
    recordCurrency: safeText(parcel.source?.recordCurrency) || 'unknown',
    stage: ACQUISITION_STAGES[0],
  });
}

const storageKey = 'ldos.acquisition.tab.v1';
export function createAcquisitionSession(storage = null) {
  const entries = new Map(), packets = new Map();
  let durable = Boolean(storage);
  function store() {
    if (!storage) return;
    try {
      storage.setItem(storageKey, JSON.stringify({ entries: [...entries.values()], packets: [...packets.values()] }));
      durable = true;
    } catch { durable = false; }
  }
  function packetValue(input) {
    const name = safeText(input.name, 100);
    if (!name || !Array.isArray(input.members) || input.members.length < 2 || input.members.length > 20 ||
      new Set(input.members).size !== input.members.length || !input.members.every(key => entries.has(key)) ||
      (input.budget !== '' && !validAmount(input.budget))) throw Error('Check the packet name, parcels and budget.');
    return Object.freeze({ id: input.id || crypto.randomUUID(), name, budget: input.budget, members: Object.freeze([...input.members]) });
  }
  try {
    const copy = JSON.parse(storage?.getItem(storageKey) || 'null');
    for (const stored of copy?.entries || []) {
      let row = stored;
      if (row?.countyRecord) {
        try {
          const record = countyRecordSnapshot({ county: row.county, parcelId: row.parcelId, address: row.address,
            acres: row.acresReported, ...row.countyRecord });
          if (row.countyFips !== record.countyFips || row.key !== record.key) continue;
          row = { ...record, stage: row.stage, work: row.work, notes: row.notes };
        } catch { continue; }
      }
      if (!row || (!row.countyRecord && !hasParcelMap(row.county)) || !row.parcelId || row.key !== row.county + ':' + row.parcelId || !ACQUISITION_STAGES.includes(row.stage)) continue;
      const work = {};
      for (const [section, value] of Object.entries(row.work || {})) {
        try { validateSection(section, value); work[section] = value; } catch { /* Skip an incompatible section. */ }
      }
      const notes = Array.isArray(row.notes) ? row.notes.filter(note => typeof note?.text === 'string' && Number.isFinite(Date.parse(note.at))) : [];
      entries.set(row.key, Object.freeze({ ...row, work, notes }));
    }
    for (const row of copy?.packets || []) {
      try { const packet = packetValue(row); packets.set(packet.id, packet); } catch { /* Parcel no longer on board. */ }
    }
  } catch { durable = false; }
  function update(key, fields) {
    if (!entries.has(key)) return false;
    entries.set(key, Object.freeze({ ...entries.get(key), ...fields })); store(); return true;
  }
  return Object.freeze({
    survivesReload: () => durable,
    add(parcel) {
      const entry = acquisitionSnapshot(parcel);
      if (!entry) return null;
      const previous = entries.get(entry.key);
      if (!previous || previous.countyRecord) {
        // A later district map lookup can supply authoritative identity and geometry without losing board work.
        entries.set(entry.key, previous ? Object.freeze({
          ...entry, stage: previous.stage, work: previous.work, notes: previous.notes,
          originalCountyRecord: previous.countyRecord,
        }) : entry);
        store();
      }
      return entries.get(entry.key);
    },
    saveCountyRecord(input, editingKey = null) {
      const record = countyRecordSnapshot(input);
      const old = entries.get(record.key);
      if (editingKey && (editingKey !== record.key || !old?.countyRecord)) throw Error('Reopen the county record before editing it.');
      if (old && !editingKey) return old;
      entries.set(record.key, Object.freeze({ ...old, ...record, stage: old?.stage || record.stage }));
      store();
      return entries.get(record.key);
    },
    move(key, stage) { return ACQUISITION_STAGES.includes(stage) && update(key, { stage }); },
    saveWork(key, section, value) {
      validateSection(section, value);
      const old = entries.get(key);
      return old && update(key, { work: { ...old.work, [section]: structuredClone(value) },
        ...(section === 'terms' && value.phase ? { stage: value.phase } : {}) });
    },
    addNote(key, text) {
      const note = safeText(text, 600), row = entries.get(key);
      if (!row || !note) throw Error('Enter a note.');
      return update(key, { notes: [{ text: note, at: new Date().toISOString(), author: 'You' }, ...(row.notes || [])] });
    },
    savePacket(input) {
      const packet = packetValue(input); packets.set(packet.id, packet); store(); return packet;
    },
    packets: () => [...packets.values()],
    remove(key) {
      if ([...packets.values()].some(packet => packet.members.includes(key))) return false;
      const removed = entries.delete(key); if (removed) store(); return removed;
    },
    dissolvePacket(id) { const removed = packets.delete(id); if (removed) store(); return removed; },
    all() { return Object.freeze([...entries.values()]); },
  });
}

/**
 * Criteria badges are NOT a candidate score and never filter out missing
 * records. Acreage, addresses and documented asking prices are preliminary.
 */
export function reviewLandCriteria(criteria, entry) {
  const findings = [];
  if (criteria?.zip) {
    // Only interpret a ZIP at the end of the situs address; a five-digit
    // street number or arbitrary parcel text must not masquerade as a ZIP.
    const match = entry?.address?.match(/(?:^|\s)(\d{5})(?:-\d{4})?\s*$/);
    findings.push(Object.freeze({
      field: 'ZIP (source address)',
      status: match ? (match[1] === criteria.zip ? 'reported-match' : 'reported-outside') : 'unknown',
    }));
  }
  if (criteria?.acresMin !== null && criteria?.acresMin !== undefined
      || criteria?.acresMax !== null && criteria?.acresMax !== undefined) {
    const a = entry?.acresReported;
    findings.push(Object.freeze({
      field: 'Acreage (source reported)',
      status: typeof a !== 'number' || a <= 0
        ? 'unknown'
        : (criteria.acresMin !== null && criteria.acresMin !== undefined && a < criteria.acresMin)
          || (criteria.acresMax !== null && criteria.acresMax !== undefined && a > criteria.acresMax)
          ? 'reported-outside' : 'reported-match',
    }));
  }
  if (criteria?.budgetMax !== null && criteria?.budgetMax !== undefined) {
    const sale = entry?.work?.sale;
    const reported = sale?.source && sale.asOf && validAmount(sale.askingPrice, true);
    findings.push(Object.freeze({ field: 'Budget / asking price',
      status: reported ? (Number(sale.askingPrice) <= criteria.budgetMax ? 'reported-match' : 'reported-outside') : 'unknown' }));
  }
  if (criteria?.purpose) {
    findings.push(Object.freeze({ field: 'Permitted land use', status: 'unknown' }));
  }
  return Object.freeze(findings);
}
