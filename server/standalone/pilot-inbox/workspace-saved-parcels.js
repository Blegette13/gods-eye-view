import { parcelFollowup } from './workspace-parcel-followup.js';

export function connectSavedParcels(request, refreshAccess, openBexar, clearSearch) {
  const el = (id) => document.getElementById(id);
  const section = el('saved-panel'),
    list = el('saved-parcels'),
    message = el('saved-message');
  const previous = el('saved-previous'),
    next = el('saved-next'),
    filter = el('saved-stage-filter');
  const views = [...el('saved-views').querySelectorAll('button')];
  const emptyView = {
    attention: 'No active follow-ups are due.',
    parked: 'No parked parcels.',
    passed: 'No passed parcels.',
  };
  let view = 'all';
  let shareParcel = null;
  const county = '48029';
  let openAtBoard = location.hash === '#saved-panel';
  let session,
    reading,
    writing = false,
    cursors = [''];

  function setWriting(value) {
    writing = value;
    el('refresh-saved').disabled = value;
    filter.disabled = value;
    for (const button of views) button.disabled = value;
    for (const save of document.querySelectorAll('#parcel-results button')) save.disabled = value;
  }
  function clearList() {
    reading?.abort();
    reading = null;
    list.replaceChildren();
    previous.hidden = next.hidden = true;
  }
  function selectView(value) {
    view = value;
    for (const button of views) button.setAttribute('aria-pressed', String(button.dataset.view === view));
    filter.value = '';
  }
  function reset() {
    shareParcel = null;
    session?.abort();
    session = null;
    setWriting(false);
    cursors = [''];
    filter.replaceChildren(new Option('All stages', ''));
    selectView('all');
    clearList();
    message.textContent = '';
    section.hidden = true;
  }
  function button(label, action, accessibleName) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'secondary';
    b.textContent = label;
    b.setAttribute('aria-label', accessibleName);
    b.onclick = action;
    return b;
  }
  function row(parcel, stages, today) {
    const { accountId: id, stage, version } = parcel;
    const li = document.createElement('li'),
      title = document.createElement('strong');
    title.textContent = 'Bexar County · Parcel ' + id;
    const label = document.createElement('label');
    label.textContent = 'Acquisition stage';
    const select = document.createElement('select');
    select.id = 'parcel-stage-' + id;
    select.setAttribute('aria-label', 'Acquisition stage for parcel ' + id);
    select.append(...stages.map((name) => new Option(name, name)));
    select.value = stage;
    select.onchange = () => change('move-parcel', id, { stage: select.value, version }, select);
    label.append(select);
    const controls = document.createElement('div');
    controls.className = 'controls';
    controls.append(
      button('Open latest record', () => openBexar(id), 'Open latest record for parcel ' + id),
      button('Remove', () => change('remove-parcel', id), 'Remove parcel ' + id + ' from shortlist'),
    );
    const followup = parcelFollowup(parcel, today, (fields, control, confirmation) =>
      change('save-followup', id, { ...fields, version }, control, confirmation),
    );
    li.append(title);
    if (shareParcel) {
      const visibility = document.createElement('small');
      visibility.className = 'project-visibility';
      visibility.textContent = 'Private';
      li.append(visibility);
      controls.prepend(button('Add to project', () => shareParcel(parcel), 'Add parcel ' + id + ' to project'));
    }
    li.append(followup, label, controls);
    return li;
  }
  async function load(pages, confirmation = '') {
    if (!session) return;
    clearList();
    message.textContent = 'Loading saved parcels…';
    const controller = new AbortController();
    reading = controller;
    const selected = filter.value;
    try {
      const { status, data } = await request('list-followups', {
        body: { county, view, after: pages.at(-1), stage: selected },
        signal: controller.signal,
      });
      if (reading !== controller) return;
      if (status === 401 || status === 403) return await refreshAccess(status);
      if (
        status !== 200 ||
        data.county !== county ||
        !Array.isArray(data.parcels) ||
        !Array.isArray(data.stages)
      )
        throw new Error();
      if (filter.options.length === 1) filter.append(...data.stages.map((name) => new Option(name, name)));
      if (!data.parcels.length && pages.length > 1) return load([''], confirmation);
      list.replaceChildren(...data.parcels.map((parcel) => row(parcel, data.stages, data.today)));
      cursors = pages;
      previous.hidden = pages.length === 1;
      next.hidden = !data.next;
      next.onclick = () => load([...pages, data.next]);
      const empty = selected
        ? (view === 'all' ? 'No saved parcels in ' : 'No matches in ') + selected + '.'
        : (emptyView[view] ?? 'No saved parcels yet.');
      message.textContent = confirmation || (data.parcels.length ? '' : empty);
    } catch {
      if (reading === controller) {
        clearSearch();
        message.textContent = [confirmation, 'Your saved list is unavailable. Refresh to try again.']
          .filter(Boolean)
          .join(' ');
      }
    }
  }
  async function change(operation, id, fields = {}, control = null, confirmation = '') {
    if (!session || writing) return;
    const { signal } = session;
    const restoreFocus = control && list.contains(document.activeElement);
    setWriting(true);
    clearList();
    const save = operation === 'save-parcel';
    const move = operation === 'move-parcel';
    const progress = {
      'move-parcel': 'Saving acquisition stage…',
      'save-parcel': 'Checking the current BCAD record…',
      'remove-parcel': 'Removing parcel…',
      'save-followup': 'Saving follow-up and decision…',
    };
    message.textContent = progress[operation];
    try {
      const { status } = await request(operation, { body: { county, accountId: id, ...fields }, signal });
      if (signal.aborted) return;
      if (status === 401 || status === 403) return await refreshAccess(status);
      if (status === 409)
        return await load(
          cursors,
          'This parcel changed in another session. Review the latest saved details.',
        );
      if (!save && status === 404) return await load(cursors, 'This parcel was removed from your board.');
      if (status === 404 && save) {
        clearSearch();
        return await load([''], 'Parcel ' + id + ' is no longer in the published source.');
      }
      if (status !== 200) throw new Error();
      if (move) return await load(cursors, 'Parcel ' + id + ' moved to ' + fields.stage + '.');
      if (operation === 'save-followup') return await load(cursors, confirmation);
      if (save) selectView('all');
      await load(save ? [''] : cursors, 'Parcel ' + id + (save ? ' saved.' : ' removed.'));
    } catch {
      if (!signal.aborted) {
        clearSearch();
        await load([''], 'Could not confirm the change. Check the list and try again.');
      }
    } finally {
      if (!signal.aborted) {
        setWriting(false);
        if (restoreFocus && document.activeElement === document.body)
          (el(control.id) ?? views.find((button) => button.dataset.view === view)).focus();
      }
    }
  }
  previous.onclick = () => load(cursors.slice(0, -1));
  for (const button of views)
    button.onclick = () => {
      selectView(button.dataset.view);
      void load(['']);
    };
  filter.onchange = () => load(['']);
  el('refresh-saved').onclick = () => {
    if (!writing) void load(['']);
  };
  return {
    reset,
    show(onShare = null) {
      reset();
      shareParcel = onShare;
      session = new AbortController();
      section.hidden = false;
      if (openAtBoard) {
        openAtBoard = false;
        section.focus();
      }
      void load(['']);
    },
    addSaveButton(item, id) {
      if (!session) return;
      const save = button(
        'Save to shortlist',
        () => change('save-parcel', id),
        'Save parcel ' + id + ' to shortlist',
      );
      save.disabled = writing;
      item.append(save);
    },
  };
}
