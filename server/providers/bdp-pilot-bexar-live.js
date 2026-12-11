import { readResponseJsonCapped } from './common/http.js';

const item = '72ec3aacab004c819e029669ff660c25';
const service =
  'https://services.arcgis.com/g1fRTDLeMgspWrYp/arcgis/rest/services/BCAD_Parcels/FeatureServer';
const itemUrl = 'https://www.arcgis.com/sharing/rest/content/items/' + item + '?f=json';
const policy =
  'No restrictions on use or distribution. Bexar Appraisal District is not responsible for errors or omissions.';
const accessSql = 'SELECT * FROM ldos_lookup.bexar_access($1,$2,$3,$4)';
const county = '48029';
const tidy = (s) => s.normalize('NFC').trim().replace(/ +/g, ' ');

export function bexarQuery({ by, term }) {
  if (typeof term !== 'string' || !term.isWellFormed() || /\p{Cc}/u.test(term)) return null;
  const value = tidy(term);
  if (by === 'id' && /^\d{1,10}$/.test(value) && Number(value) > 0 && Number(value) <= 2147483647)
    return { by, value: String(Number(value)), where: 'PropID = ' + Number(value) };
  if (
    by !== 'address' ||
    value.length < 2 ||
    [...value].length > 60 ||
    !/^[\p{L}\p{M}\p{N} #&'’.,/()-]+$/u.test(value) ||
    !/[\p{L}\p{N}]/u.test(value)
  )
    return null;
  const upper = value.toUpperCase();
  const literal = upper.replaceAll("'", "''");
  // The published Situs often appends city, state and ZIP after the first comma.
  // A street-only query matches the complete street line, including any unit.
  const where =
    "UPPER(Situs) = '" +
    literal +
    "'" +
    (upper.includes(',') ? '' : " OR UPPER(Situs) LIKE '" + literal + ",%'");
  return { by, value: upper, where };
}

async function publicJson(fetchImpl, url, signal, geometry = false) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  });
  try {
    if (
      response.status !== 200 ||
      response.redirected ||
      !(geometry ? /^application\/(?:geo\+)?json(?:\s*;|$)/i : /^application\/json(?:\s*;|$)/i).test(response.headers.get('content-type') || '')
    )
      throw new Error('Public source unavailable');
    return await readResponseJsonCapped(response, geometry ? 1000000 : 48 * 1024);
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}

export async function bexarPublication(fetchImpl, signal) {
  const meta = await publicJson(fetchImpl, itemUrl, signal);
  // Strip only the item's presentational tags. Changed wording or a link requires a new source review.
  const terms =
    typeof meta?.licenseInfo === 'string'
      ? meta.licenseInfo
          .replace(/<\/?(?:div|p|span)(?: style='text-align:Left;')?>/gi, '')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  if (
    meta?.id !== item ||
    meta.owner !== 'CoSAGIS_Opendata' ||
    meta.access !== 'public' ||
    meta.type !== 'Feature Service' ||
    meta.title !== 'BCAD Parcels' ||
    meta.url !== service ||
    terms !== policy ||
    !Number.isSafeInteger(meta.created) ||
    meta.created <= 0 ||
    meta.created > Date.now()
  )
    throw new Error('Public source review unavailable');
  return new Date(meta.created).toISOString().slice(0, 10);
}

// Project GIS checks only use the released parcel's ID, reported acreage and polygon.
export async function bexarScreeningParcel(id, fetchImpl, signal) {
  const query = bexarQuery({by:'id',term:id});
  if (!query || query.value !== id) throw Error('Invalid parcel ID');
  await bexarPublication(fetchImpl, signal);
  const params = new URLSearchParams({ f:'geojson', where:query.where, outFields:'PropID,legal_acre',
    returnGeometry:'true', outSR:'4326', resultRecordCount:'2' });
  const data = await publicJson(fetchImpl, service + '/0/query?' + params, signal, true);
  const feature = data?.features?.[0];
  if (data?.type !== 'FeatureCollection' || data.features.length !== 1 || data.exceededTransferLimit ||
      feature.properties?.PropID !== Number(id) || !['Polygon','MultiPolygon'].includes(feature.geometry?.type))
    throw Error('Published parcel geometry unavailable');
  const raw = feature.properties.legal_acre;
  const acres = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : null;
  return { id:'48029:' + id, parcelId:id, county:'Bexar', countyFips:'48029',
    property:{geometry:feature.geometry,acres:Number.isFinite(acres) && acres>0 ? acres : null},
    source:{provider:'San Antonio GIS / BCAD Parcels',recordCurrency:'unknown'} };
}

export async function bexarRecords(query, fetchImpl, signal) {
  const params = new URLSearchParams({
    f: 'json',
    where: query.where,
    outFields: 'PropID,Situs',
    returnGeometry: 'false',
    orderByFields: 'PropID',
    resultRecordCount: '11',
  });
  const data = await publicJson(fetchImpl, service + '/0/query?' + params, signal);
  if (
    !data ||
    data.error ||
    !Array.isArray(data.features) ||
    data.features.length > 11 ||
    (Object.hasOwn(data, 'exceededTransferLimit') && typeof data.exceededTransferLimit !== 'boolean')
  )
    throw new Error('Invalid public parcel reply');
  // ArcGIS omits its field definitions on a successful empty query.
  if (data.features.length || Object.hasOwn(data, 'fields')) {
    const fields = data.fields;
    if (
      !Array.isArray(fields) ||
      fields.length !== 2 ||
      !fields.some((f) => f?.name === 'PropID' && f.type === 'esriFieldTypeInteger') ||
      !fields.some((f) => f?.name === 'Situs' && f.type === 'esriFieldTypeString')
    )
      throw new Error('Unexpected public parcel fields');
  }
  const records = [];
  for (const feature of data.features) {
    const a = feature?.attributes;
    if (
      !a ||
      Object.hasOwn(feature, 'geometry') ||
      Object.keys(a).length !== 2 ||
      !Object.hasOwn(a, 'PropID') ||
      !Number.isInteger(a.PropID) ||
      a.PropID < 1 ||
      a.PropID > 2147483647 ||
      !Object.hasOwn(a, 'Situs') ||
      (a.Situs !== null &&
        (typeof a.Situs !== 'string' ||
          !a.Situs.isWellFormed() ||
          /[\p{Cc}\uFFFD]/u.test(a.Situs) ||
          [...a.Situs].length > 60))
    )
      throw new Error('Invalid public parcel');
    const accountId = String(a.PropID),
      siteAddress = a.Situs?.trim() || null;
    const address = siteAddress && tidy(siteAddress).toUpperCase();
    if (
      query.by === 'id'
        ? accountId !== query.value
        : address !== query.value &&
          (!address || query.value.includes(',') || address.split(',')[0].trim() !== query.value)
    )
      throw new Error('Public parcel did not match the request');
    records.push({ accountId, siteAddress });
  }
  if (
    new Set(records.map((r) => r.accountId)).size !== records.length ||
    (query.by === 'id' && records.length > 1)
  )
    throw new Error('Ambiguous public parcel reply');
  if (records.length === 11) return { state: 'refine' };
  if (data.exceededTransferLimit) throw new Error('Incomplete public parcel reply');
  return records.length ? { state: 'matches', records } : { state: 'no_match' };
}

export function createBexarWorkspaceSearch(readMember, fetchImpl) {
  async function access(raw, expected) {
    const member = await readMember(raw, accessSql);
    if (!member) return { status: 401 };
    const { grant_revision: grant, release_version: release } = member.row;
    if (typeof grant !== 'string' || !/^[1-9]\d*$/.test(grant) || (expected && grant !== expected.grant))
      return { status: 403 };
    if (!release || (expected && release !== expected.release)) return { status: 503 };
    return { grant, release };
  }
  return async (raw, body, consume) => {
    if (body.county !== county) return { status: 400 };
    const query = bexarQuery(body);
    if (!query) return { status: 400 };
    const start = await access(raw);
    if (start.status) return start;
    const signal = AbortSignal.timeout(15000);
    try {
      const published = await bexarPublication(fetchImpl, signal);
      const beforeQuery = await access(raw, start);
      if (beforeQuery.status) return beforeQuery;
      const result = await bexarRecords(query, fetchImpl, signal);
      const retrievedAt = new Date().toISOString();
      const finish = await access(raw, start);
      if (finish.status) return finish;
      const report = { status: 200, county, source: 'bexar-public', published, retrievedAt, ...result };
      // A save can bind its database write to the same grant and source as the lookup.
      return consume ? await consume(report, finish) : report;
    } catch {
      return { status: 503 };
    }
  };
}
