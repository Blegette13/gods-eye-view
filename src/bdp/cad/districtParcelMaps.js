import { normalizeParcel } from '../parcels/parcelSchema.js';

const commonFields =
  'prop_id,geo_id,legal_acreage,situs_num,situs_street_prefx,situs_street,situs_street_sufix,situs_city,situs_state,situs_zip';
const fullFields =
  commonFields +
  ',file_as_name,legal_desc,owner_tax_yr,land_val,imprv_val,market';
const clean = (value) => String(value ?? '').trim();
function publishedNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}
function boundedLimit(value, maximum) {
  if (!Number.isInteger(value) || value < 1)
    throw Error('Invalid parcel result limit.');
  return Math.min(value, maximum);
}

// These are the parcel layers published in the two districts' own public web maps.
function districtMap({ county, fips, source, url }) {
  function normalize(feature) {
    const p = feature?.properties;
    if (
      !Number.isSafeInteger(p?.prop_id) ||
      p.prop_id <= 0 ||
      !['Polygon', 'MultiPolygon'].includes(feature.geometry?.type) ||
      !feature.geometry.coordinates?.length
    )
      return null;
    const parcelId = String(p.prop_id);
    const street = [
      p.situs_num,
      p.situs_street_prefx,
      p.situs_street,
      p.situs_street_sufix,
    ]
      .map(clean)
      .filter(Boolean)
      .join(' ');
    const situsAddress = [street, p.situs_city, p.situs_state, p.situs_zip]
      .map(clean)
      .filter(Boolean)
      .join(' ');
    const parcel = normalizeParcel({
      parcelId,
      county,
      countyFips: fips,
      owner: { name: clean(p.file_as_name) },
      property: {
        situsAddress,
        acres: publishedNumber(p.legal_acreage),
        legalDescription: clean(p.legal_desc),
        geometry: feature.geometry,
      },
      valuation: {
        landValue: publishedNumber(p.land_val),
        improvementValue: publishedNumber(p.imprv_val),
        marketValue: publishedNumber(p.market),
      },
      source: {
        cad: source,
        provider: source,
        recordUrl: url,
        lastVerified: new Date().toISOString(),
        recordCurrency: 'unverified',
        sourceNotice:
          'Appraisal-district parcel map. Acreage and ownership reflect the published record. Verify the survey, deed and sale terms separately.',
      },
    });
    parcel.providerData = {
      geoId: clean(p.geo_id),
      taxYear: publishedNumber(p.owner_tax_yr),
    };
    return parcel;
  }
  async function query(where, limit, spatial, { signal } = {}) {
    const params = new URLSearchParams({
      where,
      outFields: fullFields,
      returnGeometry: 'true',
      outSR: '4326',
      orderByFields: 'ObjectID_1',
      resultRecordCount: String(limit + 1),
      f: 'geojson',
      ...spatial,
    });
    const response = await fetch(url + '/query?' + params, { signal });
    if (!response.ok)
      throw Error(county + ' parcel service returned HTTP ' + response.status);
    const data = await response.json();
    if (
      data.type !== 'FeatureCollection' ||
      !Array.isArray(data.features) ||
      data.error
    )
      throw Error(county + ' parcel service returned an invalid response.');
    if (
      data.exceededTransferLimit ||
      data.properties?.exceededTransferLimit ||
      data.features.length > limit
    )
      throw Error(
        county + ' parcel result exceeds the source limit. Narrow the search.',
      );
    const parcels = data.features.map(normalize);
    if (
      parcels.some((p) => !p) ||
      new Set(parcels.map((p) => p.parcelId)).size !== parcels.length
    )
      throw Error(county + ' returned incomplete or ambiguous parcel records.');
    return parcels;
  }
  return Object.freeze({
    county,
    countyFips: fips,
    id: county.toLowerCase().replaceAll(' ', '-') + '-cad',
    source,
    sourceUrl: url,
    discovery: Object.freeze({
      url,
      normalize,
      fields: commonFields,
      id: 'prop_id',
      oid: 'ObjectID_1',
      acres: 'legal_acreage',
      address: 'situs_zip',
      spatialSample: true,
    }),
    async fetchParcel(value, options = {}) {
      const id = clean(value).toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9-]{0,39}$/.test(id))
        throw Error('Invalid parcel or geographic ID.');
      // The district uses a numeric property ID and a separate text geographic ID.
      const numeric = /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647;
      const where = numeric
        ? 'prop_id = ' + id + " OR geo_id = '" + id + "'"
        : "geo_id = '" + id + "'";
      const parcels = await query(where, 2, {}, options);
      if (parcels.length > 1)
        throw Error(
          'Multiple records match this identifier. Use the district property ID.',
        );
      const match = parcels[0];
      return match &&
        (match.parcelId === id || match.providerData.geoId.toUpperCase() === id)
        ? match
        : null;
    },
    async fetchParcelsByOwner(value, { limit = 100, signal } = {}) {
      const term = clean(value).toUpperCase();
      if (!/^[\p{L}\p{N}&.,'() -]{2,70}$/u.test(term))
        throw Error('Enter a name using letters and numbers.');
      return query(
        "UPPER(file_as_name) LIKE '%" + term.replaceAll("'", "''") + "%'",
        boundedLimit(limit, 250),
        {},
        { signal },
      );
    },
    async fetchParcelsInBounds(
      { west, south, east, north },
      { limit = 500, signal } = {},
    ) {
      if (
        ![west, south, east, north].every(Number.isFinite) ||
        west >= east ||
        south >= north ||
        west < -180 ||
        east > 180 ||
        south < -90 ||
        north > 90
      )
        throw Error('Invalid WGS84 bounds.');
      return query(
        'prop_id > 0',
        boundedLimit(limit, 999),
        {
          geometry: [west, south, east, north].join(','),
          geometryType: 'esriGeometryEnvelope',
          inSR: '4326',
          spatialRel: 'esriSpatialRelIntersects',
        },
        { signal },
      );
    },
  });
}

export const elPasoCadAdapter = districtMap({
  county: 'El Paso',
  fips: '48141',
  source: 'El Paso Central Appraisal District',
  url: 'https://utility.arcgis.com/usrsvcs/servers/dc78b28373a3426994331e5b1a30c7b9/rest/services/ElPasoCADWebService/FeatureServer/0',
});
export const brewsterCadAdapter = districtMap({
  county: 'Brewster',
  fips: '48043',
  source: 'Brewster County Appraisal District',
  url: 'https://utility.arcgis.com/usrsvcs/servers/1f4e657270584bd8830474bfd16d4eb0/rest/services/BrewsterCADWebService/FeatureServer/0',
});
