import {
  EVIDENCE_FIELDS,
  SALE_FIELDS,
  SCREEN_FIELDS,
  TASK_FIELDS,
  CONTACT_FIELDS,
  COMP_FIELDS,
  TERMS_FIELDS,
  COST_FIELDS,
  boardPhase,
  caseMetrics,
  packetMetrics,
  screenFindings,
  validateSection,
  validAmount,
} from './casework.js';
import { buildOwnershipTitleReview } from '../title/ownershipReview.js';

const money = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 2,
});
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });
export const usd = (value) => (value == null ? 'Unknown' : money.format(value));
const acres = (value) =>
  value == null ? 'Unknown' : decimal.format(value) + ' ac';
function el(tag, label, cls) {
  const node = document.createElement(tag);
  if (label != null) node.textContent = label;
  if (cls) node.className = cls;
  return node;
}
function btn(label, click) {
  const b = el('button', label);
  b.type = 'button';
  b.addEventListener('click', click);
  return b;
}
function link(label, url) {
  const a = el('a', label);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function field(spec, value) {
  const wrap = el('label', spec.label);
  const input = el(spec.options ? 'select' : 'input');
  if (spec.options)
    for (const item of spec.options) {
      const option = el('option', item || 'Keep current stage');
      option.value = item;
      input.append(option);
    }
  else {
    input.type = spec.type;
    input.maxLength = spec.max || 220;
    if (spec.type === 'number') {
      input.min = '0';
      input.max = '1000000000000';
      input.step = 'any';
    }
  }
  input.name = spec.name;
  input.value = value ?? spec.options?.[0] ?? '';
  wrap.append(input);
  return wrap;
}
function form(
  fields,
  values,
  label,
  action,
  { editable = true, preview, formKey } = {},
) {
  const f = el('form', null, 'acq-form');
  if (formKey) {
    f.dataset.formKey = formKey;
    f.addEventListener('input', () => {
      f.dataset.edited = 'true';
    });
  }
  const err = el('p', '', 'acq-error');
  err.setAttribute('role', 'alert');
  const grid = el('div', null, 'acq-fields');
  const data = () =>
    Object.fromEntries(
      [...new FormData(f)].map(([key, value]) => [key, value.trim()]),
    );
  for (const spec of fields) grid.append(field(spec, values?.[spec.name]));
  const fs = el('fieldset');
  fs.disabled = !editable;
  fs.append(grid);
  f.append(fs);
  if (preview) {
    const output = el('div');
    const update = () =>
      output.replaceChildren(preview(editable ? data() : values || {}));
    update();
    f.addEventListener('input', update);
    f.append(output);
  }
  if (editable) {
    const submit = el('button', label);
    submit.type = 'submit';
    f.append(submit);
    f.addEventListener('submit', async (event) => {
      event.preventDefault();
      err.textContent = '';
      submit.disabled = true;
      try {
        await action(data());
      } catch (e) {
        err.textContent = e.message || 'Unable to save.';
      } finally {
        submit.disabled = false;
      }
    });
  }
  f.append(err);
  return f;
}
function block(title, description) {
  const section = el('section', null, 'acq-block');
  section.append(el('h3', title));
  if (description) section.append(el('p', description));
  return section;
}
function disclosure(title, ...children) {
  const d = el('details', null, 'acq-disclosure');
  d.append(el('summary', title), ...children);
  return d;
}
function facts(rows) {
  const dl = el('dl', null, 'acq-facts');
  for (const [key, value] of rows) dl.append(el('dt', key), el('dd', value));
  return dl;
}
function financeFacts(entry) {
  const m = caseMetrics(entry);
  return facts([
    ['Purchase basis', usd(m.price)],
    ['Total acquisition cost', usd(m.total)],
    ['All-in cost per acre', usd(m.perAcre)],
    ['Comparable sales per acre', usd(m.rate)],
    ['Estimated land value', usd(m.estimate)],
  ]);
}
const directory =
  'https://comptroller.texas.gov/taxes/property-tax/county-directory/';
const fema = 'https://msc.fema.gov/portal/home';
const rrc = 'https://gis.rrc.texas.gov/gisviewer/';

export function parcelWorkbook({
  entry,
  save,
  addNote,
  readNotes,
  getScreening,
  districtUrl = directory,
  initialTab,
  onTab,
  editable = true,
  canNote = editable,
  shared = false,
  criteria,
  findings = [],
}) {
  const root = el('section', null, 'acq-workbook'),
    controls = el('nav', null, 'acq-tabs'),
    body = el('div');
  controls.setAttribute('aria-label', 'Parcel work');
  const work = { ...entry.work };
  entry = { ...entry, work };
  let confirmation = '';
  const drafts = new Map();
  let savedSection = null;
  let tab =
    initialTab ||
    (boardPhase(entry.stage) === 'Deal'
      ? 'Deal'
      : entry.stage === 'Due Diligence'
        ? 'Due diligence'
        : 'Screening');
  let screening = null,
    screenState = '',
    loading = false;
  async function persist(section, value) {
    validateSection(section, value);
    if ((await save(section, value)) === false) return;
    work[section] = value;
    confirmation = 'Changes saved.';
    savedSection = section;
    if (section === 'terms' && value.phase) entry.stage = value.phase;
    render();
  }
  function edit(key, fields, values = work[key], opts = {}) {
    return form(
      fields,
      values,
      'Save changes',
      (value) => persist(key, value),
      { editable, formKey: key, ...opts },
    );
  }
  function rowsEditor(key, fields, singular) {
    const area = block(
      key === 'comps' ? 'Comparable sales' : 'Contact directory',
      key === 'comps'
        ? 'Enter closed sales of similar property types. The calculator divides their combined sale prices by their combined acres.'
        : '',
    );
    const rows = work[key] || [];
    for (const [i, row] of rows.entries()) {
      const change = form(
        fields,
        row,
        'Save ' + singular,
        (data) =>
          persist(
            key,
            rows.map((r, j) => (j === i ? data : r)),
          ),
        { editable, formKey: key + '-' + i },
      );
      const d = disclosure(row.name + ' · ' + (row.role || row.type), change);
      if (editable)
        d.append(
          btn('Remove ' + singular, () =>
            persist(
              key,
              rows.filter((_, j) => j !== i),
            ).catch((e) => {
              notice.textContent = e.message;
            }),
          ),
        );
      area.append(d);
    }
    if (editable)
      area.append(
        disclosure(
          'Add ' + singular,
          form(
            fields,
            {},
            'Add ' + singular,
            (data) => persist(key, [...rows, data]),
            { formKey: key + '-new' },
          ),
        ),
      );
    return area;
  }
  const notice = el('p', '', 'acq-feedback');
  notice.setAttribute('role', 'status');
  function screenTab() {
    const sale = block(
      'Sale status and criteria',
      'Record what the seller or listing actually says and when you checked.',
    );
    sale.append(edit('sale', SALE_FIELDS));
    const budget = criteria?.budgetMax;
    const price = work.sale?.askingPrice;
    const results = findings.filter(
      (row) => !(budget != null && row[0] === 'Budget / asking price'),
    );
    if (budget != null)
      results.push([
        'Reported asking price vs budget',
        price
          ? Number(price) <= budget
            ? 'Within purchase budget'
            : 'Above purchase budget'
          : 'Unknown',
      ]);
    if (results.length) sale.append(facts(results));
    const gis = block(
      'Site screening',
      'Set the site requirements for this parcel and review the mapped evidence.',
    );
    gis.append(
      edit('screen', SCREEN_FIELDS),
      facts(screenFindings(work, screening, entry)),
    );
    const links = el('p', null, 'acq-links');
    links.append(
      link('FEMA flood maps', fema),
      link('Texas RRC pipelines and survey abstracts', rrc),
    );
    if (getScreening) {
      const run = btn(
        loading ? 'Checking sources…' : 'Run parcel GIS checks',
        async () => {
          if (loading) return;
          loading = true;
          screenState = '';
          render();
          try {
            screening = await getScreening();
            if (!screening?.sourceCoverage)
              throw Error('No source coverage returned.');
            const coverage = Object.values(screening.sourceCoverage);
            const available = coverage.filter(
              (row) => row.status === 'returned' || row.status === 'limited',
            ).length;
            screenState =
              'Checked ' +
              new Date().toLocaleString() +
              ' · ' +
              available +
              ' of ' +
              coverage.length +
              ' sources returned evidence.';
          } catch {
            screening = null;
            screenState =
              'GIS service unavailable. Use the source links and record outstanding checks in Due diligence.';
          } finally {
            loading = false;
            render();
          }
        },
      );
      run.disabled = loading;
      gis.append(run);
    }
    gis.append(
      links,
      el(
        'p',
        screenState ||
          (getScreening
            ? 'Run the checks to see current source coverage.'
            : entry.countyRecord ? 'Attach a parcel boundary to run GIS checks, or record dated findings from the county and map sources.' : 'Use the county and map sources to document this project review.'),
      ),
    );
    if (screening?.sourceCoverage) {
      const e = screening.evidence || {};
      const sourceRows = Object.values(screening.sourceCoverage).map((s) => [
        s.label,
        s.status + ' · ' + s.detail,
      ]);
      if (e.flood?.mapped_flood_percent != null)
        sourceRows.unshift([
          'Mapped flood share',
          decimal.format(e.flood.mapped_flood_percent) + '%',
        ]);
      if (e.energy?.pipeline_crossing_count != null)
        sourceRows.unshift([
          'Mapped pipeline crossings',
          String(e.energy.pipeline_crossing_count),
        ]);
      gis.append(facts(sourceRows));
    }
    const mapped = screening?.evidence;
    const prefill = mapped
      ? {
          ...work.evidence,
          asOf: new Date().toISOString().slice(0, 10),
          ...((screening?.reportedAcres || entry.acresReported) && {
            reportedAcres: String(
              screening?.reportedAcres || entry.acresReported,
            ),
            acreSource:
              (entry.provider || 'County parcel record') + ' · ' + entry.key,
          }),
          ...(mapped.flood?.mapped_flood_percent != null && {
            flood: String(mapped.flood.mapped_flood_percent),
            coverage:
              mapped.flood.coverage_complete === true
                ? 'Complete for parcel'
                : 'Partial',
            floodSource: 'FEMA NFHL via Land OS · ' + entry.key,
          }),
          ...(mapped.energy?.pipeline_crossing_count != null && {
            crossings: String(mapped.energy.pipeline_crossing_count),
            pipeSource: 'Texas RRC via Land OS · ' + entry.key,
          }),
        }
      : work.evidence;
    gis.append(
      disclosure(
        'Record or update mapped findings',
        edit('evidence', EVIDENCE_FIELDS, prefill),
      ),
    );
    if (work.evidence?.asOf)
      gis.append(
        facts([
          ['Recorded review', work.evidence.asOf],
          [
            'Recorded flood share',
            work.evidence.flood ? work.evidence.flood + '%' : 'Unknown',
          ],
          ['Recorded pipeline crossings', work.evidence.crossings || 'Unknown'],
        ]),
      );
    body.append(sale, gis);
  }
  function diligenceTab() {
    const review = buildOwnershipTitleReview(
      { county: entry.county, owner: { name: entry.ownerReported } },
      screening?.evidence,
    );
    const contacts = rowsEditor('contacts', CONTACT_FIELDS, 'contact');
    if (entry.ownerReported)
      contacts.append(el('p', 'CAD-listed owner · ' + entry.ownerReported));
    const tasks = block(
      'Documents and obligations',
      'For each check, record who is handling it, the due date and the evidence reviewed.',
    );
    const refs = el('p', null, 'acq-links');
    refs.append(link('Appraisal district and tax office directory', districtUrl));
    if (review.recordLookup.url)
      refs.append(link(review.recordLookup.label, review.recordLookup.url));
    refs.append(link('Texas title guidance', review.guidanceUrl));
    tasks.append(refs);
    for (const task of review.tasks) {
      const key = 'task-' + task.id;
      const d = disclosure(
        task.label + ' · ' + (work[key]?.status || 'Open'),
        el('p', task.action),
      );
      for (const trigger of task.triggers) d.append(el('p', trigger.detail));
      d.append(edit(key, TASK_FIELDS));
      tasks.append(d);
    }
    body.append(tasks, contacts);
  }
  function dealTab() {
    const terms = block(
      'Offers and contract',
      'Negotiation tracks proposed terms. Under Contract records a signed agreement and its remaining deadlines.',
    );
    terms.append(
      edit('terms', TERMS_FIELDS, {
        ...work.terms,
        phase: boardPhase(entry.stage) === 'Deal' ? entry.stage : '',
      }),
    );
    const calc = block(
      'Acquisition calculator',
      'Choose the purchase price and enter each cost. Use 0 for a cost you expect to be zero. Earnest money is tracked separately from costs.',
    );
    calc.append(
      edit('costs', COST_FIELDS, work.costs, {
        preview: (draft) =>
          financeFacts({ ...entry, work: { ...work, costs: draft } }),
      }),
    );
    calc.append(
      el(
        'p',
        'Estimated land value uses the comparable sale rate × subject acres. Compare similar uses and document the evidence behind your estimate.',
      ),
    );
    body.append(
      terms,
      calc,
      rowsEditor('comps', COMP_FIELDS, 'comparable sale'),
    );
  }
  function notesTab() {
    const section = block(
      shared ? 'Team notes' : 'Parcel notes',
      shared
        ? 'Project members can read these dated notes.'
        : 'These notes stay in this browser tab.',
    );
    const list = el('ol', null, 'acq-notes'),
      message = el('p');
    const writeNote = async (data) => {
      if (!data.note) throw Error('Enter a note.');
      if ((await addNote(data.note)) !== false) {
        confirmation = 'Note saved.';
        savedSection = 'note';
        render();
      }
    };
    if (canNote)
      section.append(
        form(
          [textSpec('note', 'Conversation, decision or follow-up', 600)],
          {},
          'Save note',
          writeNote,
          { formKey: 'note' },
        ),
      );
    const more = btn('Earlier notes', () => load(before));
    let before = '';
    more.hidden = true;
    async function load(cursor) {
      more.disabled = true;
      try {
        const page = await readNotes(cursor);
        for (const note of page.notes) {
          const li = el('li');
          li.append(
            el(
              'strong',
              note.author + ' · ' + new Date(note.at).toLocaleString(),
            ),
            el('p', note.text),
          );
          list.append(li);
        }
        before = page.next;
        more.hidden = !before;
        message.textContent = list.children.length ? '' : 'No notes yet.';
      } catch {
        message.textContent = 'Notes are unavailable. Reopen Notes to retry.';
      } finally {
        more.disabled = false;
      }
    }
    section.append(list, more, message);
    body.append(section);
    void load('');
  }
  function render() {
    const saved = (key) =>
      savedSection &&
      (key === savedSection || key.startsWith(savedSection + '-'));
    for (const key of drafts.keys()) if (saved(key)) drafts.delete(key);
    for (const f of body.querySelectorAll('form[data-edited]')) {
      if (!saved(f.dataset.formKey))
        drafts.set(f.dataset.formKey, Object.fromEntries(new FormData(f)));
    }
    savedSection = null;
    const expanded = [...body.querySelectorAll('details[open] > summary')].map(
      (s) => s.textContent,
    );
    controls.replaceChildren();
    body.replaceChildren();
    notice.textContent = confirmation;
    for (const name of ['Screening', 'Due diligence', 'Deal', 'Notes']) {
      const b = btn(name, () => {
        tab = name;
        confirmation = '';
        onTab?.(name);
        render();
      });
      b.setAttribute('aria-pressed', String(name === tab));
      controls.append(b);
    }
    if (tab === 'Due diligence') diligenceTab();
    else if (tab === 'Deal') dealTab();
    else if (tab === 'Notes') notesTab();
    else screenTab();
    for (const f of body.querySelectorAll('form[data-form-key]')) {
      const values = drafts.get(f.dataset.formKey);
      if (!values) continue;
      for (const [key, value] of Object.entries(values))
        if (f.elements.namedItem(key)) f.elements.namedItem(key).value = value;
      f.dispatchEvent(new Event('input', { bubbles: true }));
    }
    for (const summary of body.querySelectorAll('details > summary'))
      if (expanded.includes(summary.textContent))
        summary.parentElement.open = true;
  }
  root.append(controls, notice, body);
  render();
  return root;
}
function textSpec(name, label, max = 100) {
  return { name, label, max, type: 'text' };
}

export function packetPanel({
  entries,
  packets,
  save,
  dissolve,
  editable = true,
  purchaseBudget = null,
  shared = false,
}) {
  const root = block(
    'Acquisition packets',
    'Group parcels you want to pursue together. Verify parcel adjacency against the survey.',
  );
  root.className += ' acq-packets';
  const byKey = new Map(entries.map((row) => [row.key, row]));
  function editor(packet) {
    const formNode = el('form', null, 'acq-form'),
      choices = el('fieldset', null, 'acq-choices');
    choices.append(el('legend', 'Parcels in this packet'));
    const members = new Set(packet?.members || []);
    for (const row of entries) {
      if (row.archived && !members.has(row.key)) continue;
      const label = el('label');
      const box = el('input');
      box.type = 'checkbox';
      box.name = 'members';
      box.value = row.key;
      box.checked = members.has(row.key);
      label.append(box, el('span', row.address + ' · ' + row.key));
      choices.append(label);
    }
    formNode.append(
      field(textSpec('name', 'Packet name'), packet?.name),
      field(
        {
          name: 'budget',
          label: 'Total acquisition budget ($)',
          type: 'number',
        },
        packet?.budget ?? '',
      ),
      choices,
    );
    const preview = el('div');
    preview.setAttribute('aria-live', 'polite');
    function showTotals(ids, budget) {
      const metric = packetMetrics(
        ids.map((id) => byKey.get(id) || {}),
        budget,
      );
      const rows = [
        ['Selected acreage', acres(metric.acres)],
        ['Combined purchase prices', usd(metric.price)],
        ['Total acquisition cost', usd(metric.total)],
        ['Total budget remaining', usd(metric.balance)],
      ];
      if (purchaseBudget != null)
        rows.push([
          'Purchase budget remaining (map criteria)',
          usd(metric.price == null ? null : purchaseBudget - metric.price),
        ]);
      preview.replaceChildren(facts(rows));
    }
    formNode.addEventListener('input', () => {
      const data = new FormData(formNode);
      showTotals(data.getAll('members'), data.get('budget'));
    });
    showTotals([...members], packet?.budget ?? '');
    formNode.append(preview);
    const submit = el(
      'button',
      packet ? 'Save packet changes' : 'Create packet',
    );
    submit.type = 'submit';
    const error = el('p', '', 'acq-error');
    error.setAttribute('role', 'alert');
    formNode.append(submit, error);
    formNode.addEventListener('submit', async (event) => {
      event.preventDefault();
      const data = new FormData(formNode);
      const name = data.get('name').trim(),
        budget = data.get('budget'),
        selected = data.getAll('members');
      if (
        !name ||
        selected.length < 2 ||
        selected.length > 20 ||
        (budget && !validAmount(budget))
      ) {
        error.textContent =
          'Name the packet, choose 2–20 distinct parcels and enter a valid budget if known.';
        return;
      }
      submit.disabled = true;
      try {
        await save({
          id: packet?.id,
          version: packet?.version,
          name,
          budget,
          members: selected,
        });
      } catch (e) {
        error.textContent = e.message;
      } finally {
        submit.disabled = false;
      }
    });
    return formNode;
  }
  for (const packet of packets) {
    const parcels = packet.members.map(
      (id) => byKey.get(id) || { key: id, address: 'Unavailable parcel' },
    );
    const metric = packetMetrics(parcels, packet.budget);
    const group = disclosure(
      packet.name + ' · ' + packet.members.length + ' parcels',
    );
    const list = el('ul');
    for (const row of parcels)
      list.append(
        el(
          'li',
          row.address + ' · ' + row.key + (row.archived ? ' · Archived' : ''),
        ),
      );
    group.append(
      list,
      facts([
        ['Combined acreage', acres(metric.acres)],
        ['Combined purchase prices', usd(metric.price)],
        ['Total acquisition cost', usd(metric.total)],
        ['All-in cost per acre', usd(metric.perAcre)],
        ['Combined estimated value', usd(metric.estimate)],
        [
          'Packet budget',
          usd(packet.budget === '' ? null : Number(packet.budget)),
        ],
        ['Budget remaining', usd(metric.balance)],
      ]),
    );
    if (metric.balance != null)
      group.append(
        el(
          'p',
          metric.balance < 0
            ? 'Over budget by ' + usd(-metric.balance)
            : 'Within budget · ' + usd(metric.balance) + ' remaining.',
        ),
      );
    if (metric.total == null)
      group.append(
        el(
          'p',
          'Complete the purchase basis and cost fields on every parcel to check the combined budget.',
        ),
      );
    if (editable) group.append(disclosure('Edit packet', editor(packet)));
    if (editable && dissolve)
      group.append(
        disclosure(
          'Dissolve packet',
          el('p', 'The parcels stay on your board.'),
          btn('Confirm dissolve', () => dissolve(packet)),
        ),
      );
    root.append(group);
  }
  if (editable && entries.filter((e) => !e.archived).length >= 2)
    root.append(disclosure('New acquisition packet', editor(null)));
  else if (editable)
    root.append(
      el(
        'p',
        shared
          ? 'Share two parcels to this project to create a packet.'
          : 'Save two parcels from the map to create a packet.',
      ),
    );
  return root;
}
