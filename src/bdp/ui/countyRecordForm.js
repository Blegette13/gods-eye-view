import {
  TEXAS_COUNTIES,
  appraisalDirectoryUrl,
} from '../config/texasCounties.js';
import { MAX_BOUNDARY_FILE_BYTES } from '../acquisition/countyRecord.js';

function element(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}
function input(name, type = 'text', maxLength = 220) {
  const el = element('input');
  Object.assign(el, { name, type, maxLength });
  return el;
}
function localDate() {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}

export function countyRecordForm({ getCounty, save }) {
  const panel = element('details');
  panel.className = 'ldos-county-record acq-disclosure';
  const summary = element('summary', 'Add from county record');
  const form = element('form');
  form.className = 'acq-form';
  const fields = element('div');
  fields.className = 'acq-fields';
  const county = element('select');
  county.name = 'county';
  county.required = true;
  const empty = element('option', 'Choose a Texas county');
  empty.value = '';
  county.append(empty);
  for (const item of TEXAS_COUNTIES) {
    const option = element('option', item.name);
    option.value = item.name;
    county.append(option);
  }
  const district = element('a', 'Find the appraisal district and tax office');
  district.target = '_blank';
  district.rel = 'noopener noreferrer';
  const id = input('parcelId', 'text', 100),
    address = input('address'),
    acres = input('acres', 'number');
  const reference = input('reference', 'text', 400),
    date = input('checkedOn', 'date'),
    boundary = input('boundary', 'file');
  id.required = reference.required = date.required = true;
  acres.min = '0';
  acres.step = 'any';
  boundary.accept = '.geojson,.json,application/geo+json,application/json';
  for (const [label, control] of [
    ['Texas county', county],
    ['Parcel or account ID', id],
    ['Address or tract name (optional)', address],
    ['Reported acres (optional)', acres],
    ['Record link or document reference', reference],
    ['Date checked', date],
    ['Parcel boundary (optional GeoJSON)', boundary],
  ]) {
    const group = element('label');
    group.append(element('span', label), control);
    fields.append(group);
  }
  const removeBoundary = input('removeBoundary', 'checkbox');
  const removeLabel = element('label');
  removeLabel.append(
    removeBoundary,
    element('span', 'Remove attached boundary'),
  );
  const help = element(
    'p',
    'Use a county record to work on this parcel. A single WGS84 parcel polygon enables mapped screening.',
  );
  const message = element('p');
  message.setAttribute('role', 'status');
  const submit = element('button', 'Save to board');
  submit.type = 'submit';
  let editing = null;
  function syncCounty() {
    district.href = appraisalDirectoryUrl(county.value);
    district.textContent = county.value
      ? 'Open ' + county.value + ' appraisal district and tax office directory'
      : 'Find the appraisal district and tax office';
  }
  function reset(name, parcelId, entry = null) {
    editing = entry;
    county.value = name || '';
    id.value = parcelId || '';
    county.disabled = id.readOnly = Boolean(entry);
    address.value =
      entry && entry.address !== 'Parcel ' + entry.parcelId
        ? entry.address
        : '';
    acres.value = entry?.acresReported ?? '';
    reference.value = entry?.countyRecord.reference || '';
    date.value = entry?.countyRecord.checkedOn || localDate();
    boundary.value = '';
    help.textContent = entry?.countyRecord.geometry
      ? 'A boundary is attached. Choose a file to replace it.'
      : 'Use a county record to work on this parcel. A single WGS84 parcel polygon enables mapped screening.';
    removeLabel.hidden = !entry?.countyRecord.geometry;
    removeBoundary.checked = false;
    message.textContent = '';
    syncCounty();
  }
  reset(getCounty(), '');
  county.addEventListener('change', syncCounty);
  panel.addEventListener('toggle', () => {
    if (panel.open && !county.value) {
      county.value = getCounty() || '';
      syncCounty();
    }
    if (!panel.open) reset(getCounty(), '');
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const file = boundary.files?.[0];
      if (file && file.size > MAX_BOUNDARY_FILE_BYTES)
        throw Error('Export a single parcel GeoJSON smaller than 512 KB.');
      let geometry = removeBoundary.checked
        ? null
        : editing?.countyRecord.geometry || null;
      if (file) {
        try {
          geometry = JSON.parse(await file.text());
        } catch {
          throw Error('Choose a readable GeoJSON file.');
        }
      }
      save(
        {
          county: county.value,
          parcelId: id.value,
          address: address.value,
          acres: acres.value,
          reference: reference.value,
          checkedOn: date.value,
          geometry,
        },
        editing?.key,
      );
      panel.open = false;
      reset(getCounty(), '');
    } catch (error) {
      message.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  form.append(help, district, fields, removeLabel, submit, message);
  panel.append(summary, form);
  return {
    panel,
    open(name, parcelId, entry) {
      reset(name || getCounty(), parcelId, entry);
      panel.open = true;
      (entry ? address : name ? id : county).focus?.();
    },
  };
}
