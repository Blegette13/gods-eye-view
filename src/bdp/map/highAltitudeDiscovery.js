import { normalizeBexarFeature, BEXAR_PARCEL_LAYER_URL } from '../cad/bexarAdapter.js';
import { normalizeDallasFeature, DALLAS_PARCEL_LAYER_URL } from '../cad/dallasAdapter.js';
import { normalizeHarrisFeature, HARRIS_PARCEL_LAYER_URL } from '../cad/harrisAdapter.js';
import { normalizeHaysFeature, HAYS_PARCEL_LAYER_URL } from '../cad/haysAdapter.js';
import { normalizeTravisFeature, TRAVIS_PARCEL_LAYER_URL } from '../cad/travisAdapter.js';
import { normalizeWilliamsonFeature, WILLIAMSON_PARCEL_LAYER_URL } from '../cad/williamsonAdapter.js';
import { radiusEnvelope } from './discoveryGeography.js';
import { suggestViewportParcels } from './candidateHints.js';

// Request only the public fields needed to place and evaluate a candidate.
// Opening it still retrieves the full record through the county's exact-ID adapter.
const sources = {
  Bexar: {
    url: BEXAR_PARCEL_LAYER_URL, normalize: normalizeBexarFeature, id: 'PropID',
    fields: 'PropID,Acres,LglAcres,Situs', address: 'Situs', acres: 'Acres', fallbackAcres: 'LglAcres',
  },
  Dallas: {
    url: DALLAS_PARCEL_LAYER_URL, normalize: normalizeDallasFeature, id: 'PARCELID',
    fields: 'PARCELID,STATEDAREA,SITEADDRESS', address: 'SITEADDRESS', areaWithUnits: 'STATEDAREA',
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

function acreagePredicate(field, min, max) {
  const range = [];
  if (min != null) range.push(field + ' >= ' + min);
  if (max != null) range.push(field + ' <= ' + max);
  return range.join(' AND ');
}

export function buildCountyDiscoveryUrl(criteria, center, limit = COUNTY_SAMPLE_LIMIT, offset = 0) {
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
    if (source.areaWithUnits) {
      // DCAD and HCAD use strings with units. Their adapters parse the number
      // and check the requested range locally, never comparing acreage as text.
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
    f: 'geojson', outFields: 'OBJECTID,' + source.fields,
    returnGeometry: 'true', outSR: '4326', where: predicates.join(' AND '),
    orderByFields: 'OBJECTID', resultRecordCount: String(limit + 1), resultOffset: String(offset),
  });
  if (radiusMiles > 0) {
    const box = radiusEnvelope(center, radiusMiles);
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

export async function fetchHighAltitudeDiscovery({
  criteria, center, signal, limit = COUNTY_SAMPLE_LIMIT, offset = 0, fetcher = fetch,
} = {}) {
  const source = sources[criteria?.county];
  if (!source?.url) return { state: 'unsupported', results: [], complete: false };
  const url = buildCountyDiscoveryUrl(criteria, center, limit, offset);
  const response = await fetcher(url, { signal });
  if (!response.ok) throw new Error(`County discovery service returned HTTP ${response.status}`);
  const data = await response.json();
  if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features) || data.error) {
    throw new Error('County parcel discovery returned invalid GeoJSON');
  }
  if (data.features.length > limit + 1) throw new Error('County source exceeded the discovery sample limit');
  const page = data.features.slice(0, limit);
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
  const results = candidates.map(candidate => {
    const record = records.get(candidate.parcelId);
    return { ...candidate, acresReported: record.property.acres, source: record.source.provider,
      recordCurrency: record.source.recordCurrency, confirmedCriteria: candidate.evidence };
  });
  const possiblyMore = data.exceededTransferLimit === true || data.properties?.exceededTransferLimit === true || data.features.length > limit;
  return {
    state: 'sample', county: criteria.county, complete: false, geographyOnly, results,
    returned: data.features.length, sampled: page.length, offset,
    moreAvailable: possiblyMore && page.length > 0 && offset + page.length < COUNTY_SCAN_LIMIT,
    possiblyMore, unidentifiable: page.length - records.size,
    message: `Reviewed ${page.length} ${criteria.county} County GIS records in this sample. Coverage is not exhaustive.`,
  };
}
