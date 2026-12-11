import { normalizeBexarFeature, BEXAR_PARCEL_LAYER_URL } from '../cad/bexarAdapter.js';
import { normalizeDallasFeature, DALLAS_PARCEL_LAYER_URL } from '../cad/dallasAdapter.js';
import { normalizeHarrisFeature, HARRIS_PARCEL_LAYER_URL } from '../cad/harrisAdapter.js';
import { normalizeHaysFeature, HAYS_PARCEL_LAYER_URL } from '../cad/haysAdapter.js';
import { normalizeTravisFeature, TRAVIS_PARCEL_LAYER_URL } from '../cad/travisAdapter.js';
import { normalizeWilliamsonFeature, WILLIAMSON_PARCEL_LAYER_URL } from '../cad/williamsonAdapter.js';
import { brewsterCadAdapter, elPasoCadAdapter } from '../cad/districtParcelMaps.js';
import { radiusEnvelope } from './discoveryGeography.js';
import { suggestViewportParcels } from './candidateHints.js';

// Request only the public fields needed to place and evaluate a candidate.
// Opening it still retrieves the full record through the county's exact-ID adapter.
const sources = {
  Brewster: brewsterCadAdapter.discovery,
  'El Paso': elPasoCadAdapter.discovery,
  Bexar: {
    spatialSample: true, url: BEXAR_PARCEL_LAYER_URL, normalize: normalizeBexarFeature, id: 'PropID',
    fields: 'PropID,Acres,LglAcres,Situs', address: 'Situs', acres: 'Acres', fallbackAcres: 'LglAcres',
  },
  Dallas: {
    spatialSample: true, url: DALLAS_PARCEL_LAYER_URL, normalize: normalizeDallasFeature, id: 'PARCELID',
    fields: 'PARCELID,STATEDAREA,PRPRTYDSCRP,UNIT,CLASSDSCRP,SITEADDRESS', address: 'SITEADDRESS',
    areaCandidates: dallasAreaCandidates,
  },
  Harris: {
    url: HARRIS_PARCEL_LAYER_URL, normalize: normalizeHarrisFeature, id: 'HCAD_NUM',
    fields: 'HCAD_NUM,acct_num,Acreage,site_str_pfx,site_str_num,site_str_num_sfx,site_str_name,site_str_sfx,site_str_sfx_dir,site_city,site_county,site_zip',
    address: 'site_zip', areaWithUnits: 'Acreage',
  },
  Hays: {
    url: HAYS_PARCEL_LAYER_URL, normalize: normalizeHaysFeature, id: 'Prop_ID',
    fields: 'Prop_ID,LEGAL_AREA,LGL_AREA_U,SITUS_ADDR,FIPS', address: 'SITUS_ADDR', acres: 'LEGAL_AREA',
    unitPredicate: "UPPER(LGL_AREA_U) = 'ACRES'",
  },
  Travis: {
    url: TRAVIS_PARCEL_LAYER_URL, normalize: normalizeTravisFeature, id: 'PROP_ID',
    fields: 'PROP_ID,tcad_acres,GIS_acres,situs_address', address: 'situs_address',
    acres: 'tcad_acres', fallbackAcres: 'GIS_acres',
  },
  Williamson: {
    url: WILLIAMSON_PARCEL_LAYER_URL, normalize: normalizeWilliamsonFeature, id: 'PropertyID',
    fields: 'PropertyID,Acres,PropertyAddress', address: 'PropertyAddress',
    // WCAD publishes numeric acreage as text. A string comparison sorts 12 before 5.
    acres: 'CAST(Acres AS FLOAT)',
  },
};
export const HIGH_ALTITUDE_DISCOVERY_COUNTIES = Object.freeze(Object.keys(sources));
export const COUNTY_SAMPLE_LIMIT = 80;
export const COUNTY_SCAN_LIMIT = 320;

// Narrow ranges can use the whole-acre prefix of a labelled amount. SQL
// selects possible candidates only. The adapter reads the entire number and
// the final numeric range check applies identically to the list and pins.
function dallasAreaCandidates(min, max) {
  const field = 'UPPER(PRPRTYDSCRP)';
  const first = Math.floor(min ?? 0), last = Math.floor(max ?? Infinity);
  if (!(first > 0 && Number.isSafeInteger(last) && last >= first && last - first < 20)) {
    return `(STATEDAREA IS NOT NULL OR ${field} LIKE '%AC%')`;
  }
  const terms = ['STATEDAREA IS NOT NULL'];
  for (let acres = first; acres <= last; acres++) terms.push(`${field} LIKE '%AC% ${acres}%'`);
  // Keep zero-padded whole numbers without selecting every sub-acre lot.
  terms.push(`(${field} LIKE '%AC% 0%' AND ${field} NOT LIKE '%AC% 0.%')`);
  return '(' + terms.join(' OR ') + ')';
}

function acreagePredicate(field, min, max) {
  const range = [];
  if (min != null) range.push(field + ' >= ' + min);
  if (max != null) range.push(field + ' <= ' + max);
  return range.join(' AND ');
}

export function buildCountyDiscoveryUrl(criteria, center, limit = COUNTY_SAMPLE_LIMIT, offset = 0, area = null) {
  const source = sources[criteria?.county];
  if (!source?.url) throw new Error('County parcel discovery is unavailable');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid query sample limit');
  if (!Number.isInteger(offset) || offset < 0 || offset > COUNTY_SCAN_LIMIT) throw new Error('Invalid bounded discovery offset');
  const { acresMin, acresMax, zip, radiusMiles } = criteria;
  if ([acresMin, acresMax].some(value => value != null && (!Number.isFinite(value) || value < 0))) {
    throw new Error('Invalid acreage range');
  }
  const predicates = [source.id + ' IS NOT NULL'];
  if (acresMin != null || acresMax != null) {
    if (source.unitPredicate) predicates.push(source.unitPredicate);
    if (source.areaCandidates) {
      predicates.push(source.areaCandidates(acresMin, acresMax));
    } else if (source.areaWithUnits) {
      // The Harris adapter checks the number and units locally.
      predicates.push(`UPPER(${source.areaWithUnits}) LIKE '%AC%'`);
    } else {
      const primary = acreagePredicate(source.acres, acresMin, acresMax);
      predicates.push(source.fallbackAcres
        ? `((${primary}) OR (${source.acres} IS NULL AND ${acreagePredicate(source.fallbackAcres, acresMin, acresMax)}))`
        : primary);
    }
  }
  if (zip) {
    if (!/^\d{5}$/.test(zip)) throw new Error('Invalid ZIP');
    predicates.push(source.address + " LIKE '%" + zip + "%'");
  }
  const qs = new URLSearchParams({
    f: 'geojson', outFields: (source.oid || 'OBJECTID') + ',' + source.fields,
    returnGeometry: 'true', outSR: '4326', where: predicates.join(' AND '),
    orderByFields: source.oid || 'OBJECTID', resultRecordCount: String(limit + 1), resultOffset: String(offset),
  });
  if (area || radiusMiles > 0) {
    const box = area || radiusEnvelope(center, radiusMiles);
    if (!box) throw new Error('Census county internal point required for radius search');
    qs.set('geometry', [box.west, box.south, box.east, box.north].join(','));
    qs.set('geometryType', 'esriGeometryEnvelope');
    qs.set('inSR', '4326');
    qs.set('spatialRel', 'esriSpatialRelIntersects');
  }
  return source.url + '/query?' + qs;
}

// Preserve the existing Travis-specific entry point.
export function buildTravisDiscoveryUrl(criteria, center, limit, offset) {
  if (criteria?.county !== 'Travis') throw new Error('Travis County criteria required');
  return buildCountyDiscoveryUrl(criteria, center, limit, offset);
}

export function usesSpatialParcelSample(county) {
  return sources[county]?.spatialSample === true;
}

// A small central area includes the city near the Census internal point. The
// other eight rectangles cover the rest of the county/search envelope. Asking
// for a few records per area prevents the source's OBJECTID order from filling
// an entire county page with consecutive parcels from one subdivision.
function countySampleAreas(center, extent, miles) {
  const radius = miles ? radiusEnvelope(center, miles) : extent;
  const west = Math.max(extent.west, radius.west), east = Math.min(extent.east, radius.east);
  const south = Math.max(extent.south, radius.south), north = Math.min(extent.north, radius.north);
  const inner = radiusEnvelope(center, Math.min(3, (miles || 50) / 3));
  const xs = [west, Math.max(west, inner.west), Math.min(east, inner.east), east];
  const ys = [south, Math.max(south, inner.south), Math.min(north, inner.north), north];
  const areas = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const box = { west: xs[col], east: xs[col + 1], south: ys[row], north: ys[row + 1] };
      if (box.west >= box.east || box.south >= box.north) continue;
      if (row === 1 && col === 1) areas.unshift(box);
      else areas.push(box);
    }
  }
  return areas;
}

async function readSourcePage({ criteria, center, area, offset, limit, fetcher, signal }) {
  const url = buildCountyDiscoveryUrl(criteria, center, limit, offset, area);
  const response = await fetcher(url, { signal });
  if (!response.ok) throw new Error(`County discovery service returned HTTP ${response.status}`);
  const data = await response.json();
  if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features) || data.error) {
    throw new Error('County parcel discovery returned invalid GeoJSON');
  }
  if (data.features.length > limit + 1) throw new Error('County source exceeded the discovery sample limit');
  const features = data.features.slice(0, limit);
  const more = data.exceededTransferLimit === true || data.properties?.exceededTransferLimit === true || data.features.length > limit;
  if (more && !features.length) throw new Error('County source returned an incomplete empty page');
  return { features, returned: data.features.length, more };
}

export async function fetchHighAltitudeDiscovery({
  criteria, center, countyBounds = null, cursor = null, signal, limit = COUNTY_SAMPLE_LIMIT, offset = 0, fetcher = fetch,
} = {}) {
  const source = sources[criteria?.county];
  if (!source?.url) return { state: 'unsupported', results: [], complete: false };
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isInteger(offset) || offset < 0 || offset >= COUNTY_SCAN_LIMIT) throw new Error('Invalid discovery page');
  const areas = source.spatialSample && countyBounds && center
    ? countySampleAreas(center, countyBounds, criteria.radiusMiles) : [null];
  // Each area advances only by rows it consumed. A null cursor for one area
  // means that the source already returned its last page for this search.
  const offsets = cursor ? [...cursor] : areas.map(() => areas.length === 1 ? offset : 0);
  if (offsets.length !== areas.length || offsets.some(n => n !== null && (!Number.isInteger(n) || n < 0 || n > offset))) {
    throw new Error('Invalid discovery area cursor');
  }
  const budget = Math.min(limit, COUNTY_SCAN_LIMIT - offset);
  const active = areas.map((_, i) => i).filter(i => offsets[i] !== null)
    .sort((a, b) => offsets[a] - offsets[b]).slice(0, budget);
  const requests = active.map((index, n) => ({ index,
    limit: Math.floor(budget / active.length) + Number(n < budget % active.length) }));
  const page = [];
  let returned = 0;
  for (let start = 0; start < requests.length; start += 3) {
    signal?.throwIfAborted();
    const group = requests.slice(start, start + 3);
    const pages = await Promise.all(group.map(({ index, limit: count }) => readSourcePage({
      criteria, center, area: areas[index], offset: offsets[index], limit: count, fetcher, signal,
    })));
    for (const [j, part] of pages.entries()) {
      const i = group[j].index;
      offsets[i] = part.more ? offsets[i] + part.features.length : null;
      returned += part.returned;
      page.push(...part.features);
    }
  }
  const records = new Map();
  for (const feature of page) {
    if (!['Polygon', 'MultiPolygon'].includes(feature?.geometry?.type)) continue;
    const parcel = source.normalize(feature);
    if (parcel?.parcelId && !records.has(parcel.parcelId)) records.set(parcel.parcelId, parcel);
  }
  const geographyOnly = !criteria.zip && criteria.acresMin == null && criteria.acresMax == null;
  const candidates = suggestViewportParcels({
    criteria, center, parcels: [...records.values()], limit, allowGeographyOnly: geographyOnly,
  });
  const requireAcres = criteria.acresMin != null || criteria.acresMax != null;
  const results = candidates.filter(candidate => !requireAcres || candidate.acresReported !== null).map(candidate => {
    const record = records.get(candidate.parcelId);
    return { ...candidate, acresReported: record.property.acres, source: record.source.provider,
      recordCurrency: record.source.recordCurrency, confirmedCriteria: candidate.evidence };
  });
  const possiblyMore = offsets.some(n => n !== null);
  return {
    state: 'sample', county: criteria.county, complete: false, geographyOnly, results,
    returned, sampled: page.length, offset, cursor: offsets, spatialSample: areas.length > 1,
    moreAvailable: possiblyMore && offset + page.length < COUNTY_SCAN_LIMIT,
    possiblyMore, unidentifiable: page.length - records.size,
    message: `Reviewed ${page.length} ${criteria.county} County GIS records in this sample. Coverage is not exhaustive.`,
  };
}
