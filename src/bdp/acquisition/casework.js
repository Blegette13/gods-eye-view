import {
  ACQUISITION_COST_FIELDS,
  evaluateAcquisitionEconomics,
} from '../economics/acquisitionEconomics.js';
import { buildOwnershipTitleReview } from '../title/ownershipReview.js';

export const BOARD_PHASES = [
  ['Identified', 'Save a candidate and decide what to check first.'],
  [
    'Screening',
    'Check seller interest, buyer criteria and mapped constraints.',
  ],
  [
    'Due Diligence',
    'Collect documents, contact responsible parties and resolve open questions.',
  ],
  ['Deal', 'Track offers, signed terms, deadlines and total cost.'],
  ['Acquired', 'Keep the closing record and hand it over to the project team.'],
];
export const boardPhase = (stage) =>
  ['Negotiation', 'Under Contract'].includes(stage) ? 'Deal' : stage;
export const DILIGENCE = buildOwnershipTitleReview().tasks;
const text = (name, label, max = 220) => ({ name, label, max, type: 'text' });
const amount = (name, label, positive = false) => ({
  name,
  label,
  type: 'number',
  positive,
});
const select = (name, label, options) => ({
  name,
  label,
  type: 'select',
  options,
});
const day = (name, label) => ({ name, label, type: 'date' });

export const SALE_FIELDS = [
  select('status', 'Sale status', [
    'Unknown',
    'Listed for sale',
    'Owner open to an offer',
    'Owner declined',
    'Listing withdrawn',
  ]),
  amount('askingPrice', 'Reported asking price ($)', true),
  text('source', 'Listing, contact or document reference'),
  day('asOf', 'Date checked'),
];
export const SCREEN_FIELDS = [
  amount('floodMax', 'Maximum mapped flood share (%)'),
  select('pipelines', 'Pipeline preference', [
    'No preference',
    'Flag mapped crossings',
  ]),
  select('survey', 'Survey requirement', [
    'No preference',
    'Require reviewed survey',
  ]),
  amount('minAcres', 'Minimum subject acres'),
  amount('maxAcres', 'Maximum subject acres'),
  amount('budget', 'Parcel purchase budget ($)'),
  text('other', 'Additional site requirements'),
];
export const EVIDENCE_FIELDS = [
  amount('flood', 'Mapped flood share (%)'),
  select('coverage', 'Flood mapping coverage', [
    'Unknown',
    'Complete for parcel',
    'Partial',
  ]),
  text('floodSource', 'Flood map or record reference'),
  amount('crossings', 'Mapped pipeline crossings'),
  text('pipeSource', 'Pipeline map or record reference'),
  amount('reportedAcres', 'Source-reported parcel acres', true),
  text('acreSource', 'Parcel acreage source'),
  day('asOf', 'Review date'),
];
export const TASK_FIELDS = [
  select('status', 'Review status', [
    'Open',
    'Requested',
    'Needs follow-up',
    'Reviewed',
  ]),
  text('responsible', 'Responsible person or office'),
  day('due', 'Follow-up date'),
  text('reference', 'Document, source or finding', 400),
];
export const CONTACT_FIELDS = [
  select('role', 'Role', [
    'Owner / seller',
    'Broker',
    'County appraisal district',
    'Tax office',
    'Planning / permitting',
    'Surveyor',
    'Title / legal',
    'Utility',
    'Other',
  ]),
  text('name', 'Person or office'),
  text('reach', 'Phone or email'),
  text('reference', 'Source or reason to contact'),
];
export const COMP_FIELDS = [
  text('name', 'Comparable address or parcel'),
  text('type', 'Property type or use'),
  amount('price', 'Reported sale price ($)', true),
  amount('acres', 'Sale acreage', true),
  day('date', 'Sale date'),
  text('reference', 'Sale evidence or source'),
];
export const TERMS_FIELDS = [
  select('phase', 'Deal phase', ['', 'Negotiation', 'Under Contract']),
  amount('offer', 'Our offer ($)', true),
  amount('counter', 'Seller counteroffer ($)', true),
  amount('contract', 'Agreed contract price ($)', true),
  amount('deposit', 'Earnest money ($)'),
  day('signed', 'Contract signed'),
  day('optionEnd', 'Option or diligence deadline'),
  day('closing', 'Target closing'),
  text('conditions', 'Contingencies and remaining obligations', 400),
];
export const COST_FIELDS = [
  select('basis', 'Purchase price used in scenario', [
    'Reported asking price',
    'Our offer',
    'Seller counteroffer',
    'Agreed contract price',
  ]),
  amount('acres', 'Documented acres override', true),
  text('acreSource', 'Acreage document or survey'),
  ...ACQUISITION_COST_FIELDS.map(([key, label]) => amount(key, label + ' ($)')),
];
const sections = {
  sale: SALE_FIELDS,
  screen: SCREEN_FIELDS,
  terms: TERMS_FIELDS,
  costs: COST_FIELDS,
  evidence: EVIDENCE_FIELDS,
};
const taskKeys = new Set(DILIGENCE.map((task) => 'task-' + task.id));
const isObject = (value) =>
  value && typeof value === 'object' && !Array.isArray(value);
const numberOf = (value) =>
  value === '' || value == null ? null : Number(value);
export function validAmount(value, positive = false) {
  return (
    typeof value === 'string' &&
    /^\d{1,13}(?:\.\d{1,8})?$/.test(value) &&
    Number(value) <= 1e12 &&
    (!positive || Number(value) > 0)
  );
}
function validFields(fields, data) {
  if (!isObject(data) || Object.keys(data).length !== fields.length)
    return false;
  return fields.every(({ name, type, max, options, positive }) => {
    const value = data[name];
    if (
      typeof value !== 'string' ||
      value !== value.trim() ||
      /[\u0000-\u001f\u007f]/.test(value)
    )
      return false;
    if (type === 'select') return options.includes(value);
    if (!value) return true;
    if (type === 'number') return validAmount(value, positive);
    if (type === 'date') {
      if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const ms = Date.parse(value + 'T00:00:00Z');
      return (
        Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
      );
    }
    return value.length <= max;
  });
}
export function validateSection(key, value) {
  if (key === 'contacts' || key === 'comps') {
    const contacts = key === 'contacts';
    if (
      !Array.isArray(value) ||
      value.length > 16 ||
      !value.every(
        (row) =>
          validFields(contacts ? CONTACT_FIELDS : COMP_FIELDS, row) &&
          row.name &&
          (contacts ||
            (row.type && row.price && row.acres && row.date && row.reference)),
      )
    ) {
      throw Error(
        contacts
          ? 'Enter a name for each contact (up to 16).'
          : 'Each comparable needs a property, type, sale price, acreage, date and source (up to 16).',
      );
    }
    return;
  }
  const fields = taskKeys.has(key)
    ? TASK_FIELDS
    : Object.hasOwn(sections, key) && sections[key];
  if (!fields || !validFields(fields, value))
    throw Error('Check the numbers, dates and text lengths in this section.');
  if (
    key === 'sale' &&
    (value.status !== 'Unknown' || value.askingPrice) &&
    (!value.source || !value.asOf)
  )
    throw Error('Give the sale information a source and date.');
  if (key === 'screen' && Number(value.floodMax) > 100)
    throw Error('Enter a flood share from 0 to 100%.');
  if (
    key === 'screen' &&
    value.minAcres &&
    value.maxAcres &&
    Number(value.minAcres) > Number(value.maxAcres)
  )
    throw Error('Maximum subject acres must be at least the minimum.');
  if (
    key === 'evidence' &&
    ((value.flood && (!value.floodSource || Number(value.flood) > 100)) ||
      (value.crossings &&
        (!value.pipeSource || !Number.isInteger(Number(value.crossings)))) ||
      (value.reportedAcres && !value.acreSource) ||
      ((value.flood || value.crossings || value.reportedAcres) && !value.asOf))
  )
    throw Error(
      'Enter a dated source for each measurement, a flood share from 0 to 100%, and whole crossing counts.',
    );
  if (taskKeys.has(key) && value.status === 'Reviewed' && !value.reference)
    throw Error('Record the document or finding you reviewed.');
  if (key === 'costs' && value.acres && !value.acreSource)
    throw Error('Add the source for the acreage override.');
  if (key === 'terms' && value.phase === 'Under Contract' && !value.signed)
    throw Error('Enter the signed date to record an executed contract.');
}
export function caseMetrics(entry) {
  const work = entry.work || {},
    costs = work.costs || {},
    terms = work.terms || {};
  const basis = costs.basis || 'Reported asking price';
  const price = {
    'Reported asking price': work.sale?.askingPrice,
    'Our offer': terms.offer,
    'Seller counteroffer': terms.counter,
    'Agreed contract price': terms.contract,
  }[basis];
  const economics = evaluateAcquisitionEconomics({
    property: {
      acres: costs.acres || entry.acresReported || work.evidence?.reportedAcres,
    },
    acquisition: { askingPrice: price, scenario: costs },
  });
  const comps = work.comps || [];
  const compAcres = comps.reduce((sum, row) => sum + Number(row.acres), 0);
  const rate =
    compAcres > 0
      ? comps.reduce((sum, row) => sum + Number(row.price), 0) / compAcres
      : null;
  const estimate =
    rate !== null && economics.reportedAcres !== null
      ? rate * economics.reportedAcres
      : null;
  return {
    acres: economics.reportedAcres,
    price: economics.askingPrice,
    total: economics.allInCost,
    perAcre: economics.allInCostPerAcre,
    rate,
    estimate,
    missingCosts: economics.missingInputs,
  };
}
export function packetMetrics(entries, budget) {
  const metrics = entries.map(caseMetrics);
  function sum(field) {
    if (!metrics.length || metrics.some((m) => m[field] == null)) return null;
    return metrics.reduce((total, m) => total + m[field], 0);
  }
  const total = sum('total'),
    acres = sum('acres'),
    limit = numberOf(budget);
  return {
    acres,
    price: sum('price'),
    total,
    estimate: sum('estimate'),
    perAcre: total !== null && acres > 0 ? total / acres : null,
    balance: total !== null && limit !== null ? limit - total : null,
  };
}
export function screenFindings(work, screening, entry = {}) {
  const findings = [],
    rules = work.screen || {};
  const evidence = screening?.evidence || {},
    coverage = screening?.sourceCoverage || {};
  const recorded = work.evidence || {};
  const share = numberOf(
    screening ? evidence.flood?.mapped_flood_percent : recorded.flood,
  );
  const complete = screening
    ? evidence.flood?.coverage_complete === true &&
      coverage.flood?.status === 'returned'
    : recorded.coverage === 'Complete for parcel';
  const size = caseMetrics({ ...entry, work }).acres;
  if (rules.minAcres || rules.maxAcres)
    findings.push([
      'Parcel acreage target',
      size === null
        ? 'Unknown'
        : (rules.minAcres && size < Number(rules.minAcres)) ||
            (rules.maxAcres && size > Number(rules.maxAcres))
          ? 'Outside range'
          : 'Within range',
    ]);
  if (rules.budget)
    findings.push([
      'Purchase budget',
      !work.sale?.askingPrice
        ? 'Unknown'
        : Number(work.sale.askingPrice) <= Number(rules.budget)
          ? 'Within purchase budget'
          : 'Above purchase budget',
    ]);
  if (rules.floodMax !== undefined && rules.floodMax !== '') {
    findings.push([
      'Flood share limit',
      share === null || !Number.isFinite(share)
        ? 'Unknown'
        : share > Number(rules.floodMax)
          ? 'Exceeds limit'
          : complete
            ? 'Within mapped limit'
            : 'Unknown · incomplete mapping',
    ]);
  }
  if (rules.pipelines === 'Flag mapped crossings') {
    const count = numberOf(
      screening ? evidence.energy?.pipeline_crossing_count : recorded.crossings,
    );
    findings.push([
      'Pipeline crossings',
      count > 0
        ? 'Mapped crossing · review easement'
        : count === 0 &&
            (screening
              ? coverage.energy?.status === 'returned'
              : recorded.pipeSource)
          ? 'None returned by source'
          : 'Unknown',
    ]);
  }
  if (rules.survey === 'Require reviewed survey')
    findings.push([
      'Survey requirement',
      work['task-survey-easements']?.status === 'Reviewed'
        ? 'Review recorded'
        : 'Survey review outstanding',
    ]);
  return findings;
}
