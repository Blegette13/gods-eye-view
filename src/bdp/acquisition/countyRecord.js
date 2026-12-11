import { texasCounty } from '../config/texasCounties.js';
import { normalizeSoilParcelRequest } from '../soil/screeningContract.js';
import { normalizeParcel } from '../parcels/parcelSchema.js';

export const MAX_BOUNDARY_FILE_BYTES = 512 * 1024;

export function countyRecordBoundary(input, county, parcelId) {
  if (!input || typeof input !== 'object')
    throw Error('Choose a parcel polygon in GeoJSON format.');
  if (input.type === 'FeatureCollection' && input.features?.length !== 1)
    throw Error('Export one selected parcel from the county map.');
  const feature =
    input.type === 'FeatureCollection' ? input.features[0] : input;
  const crs = input.crs?.properties?.name || feature?.crs?.properties?.name;
  if (crs && !/(?:CRS84|EPSG(?::|::|\/0\/)4326)$/i.test(crs))
    throw Error('Export the boundary using WGS84 longitude and latitude.');
  const fields = feature?.properties || {};
  const sourceFips = fields.county_fips ?? fields.countyFips ?? fields.FIPS;
  if (sourceFips != null && String(sourceFips) !== county.fips)
    throw Error('The boundary county differs from the selected county.');
  const sourceId =
    fields.parcelId ?? fields.parcel_id ?? fields.Prop_ID ?? fields.prop_id;
  if (sourceId != null && String(sourceId).trim() !== parcelId)
    throw Error('The parcel ID in the file differs from the entered ID.');
  const raw = feature?.type === 'Feature' ? feature.geometry : feature;
  const parts =
    raw?.type === 'Polygon'
      ? [raw.coordinates]
      : raw?.type === 'MultiPolygon'
        ? raw.coordinates
        : null;
  if (
    !Array.isArray(parts) ||
    !parts.length ||
    parts.some(
      (rings) =>
        !Array.isArray(rings) ||
        rings.some(
          (ring) =>
            !Array.isArray(ring) ||
            ring.some(
              (p) =>
                !Array.isArray(p) ||
                !Number.isFinite(p[0]) ||
                !Number.isFinite(p[1]),
            ),
        ),
    )
  )
    throw Error(
      'Choose a parcel Polygon or MultiPolygon with numeric WGS84 coordinates.',
    );
  const { geometry, positions } = normalizeSoilParcelRequest({ geometry: raw });
  if (!positions) throw Error('The parcel boundary is empty.');
  const polygons =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const { west, south, east, north } = county.bounds;
  for (const rings of polygons) {
    for (const ring of rings) {
      if (
        ring.some(
          ([x, y]) =>
            x < west - 0.01 ||
            x > east + 0.01 ||
            y < south - 0.01 ||
            y > north + 0.01,
        )
      )
        throw Error(
          'The boundary falls outside the selected county extent. Check the county and WGS84 coordinates.',
        );
      const [originX, originY] = ring[0];
      let doubledArea = 0;
      for (let i = 1; i < ring.length; i++) {
        const [ax, ay] = ring[i - 1];
        const [bx, by] = ring[i];
        doubledArea +=
          (ax - originX) * (by - originY) - (bx - originX) * (ay - originY);
      }
      if (!doubledArea)
        throw Error('The parcel boundary must enclose an area.');
    }
  }
  return geometry;
}

export function countyRecordSnapshot({
  county: name,
  parcelId,
  address = '',
  acres = '',
  reference,
  checkedOn,
  geometry = null,
}) {
  const county = texasCounty(name);
  if (!county) throw Error('Choose a Texas county.');
  parcelId = String(parcelId ?? '').trim();
  if (
    !parcelId ||
    parcelId.length > 100 ||
    /[\u0000-\u001f\u007f]/.test(parcelId)
  )
    throw Error('Enter the parcel or account ID shown on the county record.');
  reference = String(reference ?? '').trim();
  if (!reference || reference.length > 400)
    throw Error('Enter the record link or document reference.');
  if (
    typeof checkedOn !== 'string' ||
    !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(checkedOn) ||
    !Number.isFinite(Date.parse(checkedOn + 'T00:00:00Z')) ||
    new Date(checkedOn + 'T00:00:00Z').toISOString().slice(0, 10) !== checkedOn
  )
    throw Error('Enter the date you checked the county record.');
  const acreage = acres === '' || acres == null ? null : Number(acres);
  if (
    acreage !== null &&
    (!Number.isFinite(acreage) || acreage <= 0 || acreage > 1e12)
  )
    throw Error('Enter positive reported acres or leave acreage blank.');
  return Object.freeze({
    key: county.name + ':' + parcelId,
    county: county.name,
    countyFips: county.fips,
    parcelId,
    address:
      String(address || '')
        .trim()
        .slice(0, 220) || 'Parcel ' + parcelId,
    acresReported: acreage,
    ownerReported: 'Not provided',
    provider: 'User-entered county record',
    recordCurrency: 'unverified',
    stage: 'Identified',
    countyRecord: {
      reference,
      checkedOn,
      geometry: geometry
        ? countyRecordBoundary(geometry, county, parcelId)
        : null,
    },
  });
}

export function parcelFromCountyRecord(entry) {
  return normalizeParcel({
    county: entry.county,
    countyFips: entry.countyFips,
    parcelId: entry.parcelId,
    property: {
      situsAddress: entry.address,
      acres: entry.acresReported,
      geometry: entry.countyRecord.geometry,
    },
    source: {
      provider: entry.provider,
      lastVerified: entry.countyRecord.checkedOn,
      recordCurrency: 'unverified',
      sourceNotice:
        'Boundary supplied with the county record. Verify its identity and survey independently.',
    },
  });
}
