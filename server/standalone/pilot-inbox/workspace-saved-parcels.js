export function connectSavedParcels(request, refreshAccess, openBexar, clearSearch) {
  const el = (id) => document.getElementById(id);
  const section = el('saved-panel'),
    list = el('saved-parcels'),
    message = el('saved-message');
  const previous = el('saved-previous'),
    next = el('saved-next');
  const county = '48029';
  let session,
    reading,
    writing = false,
    cursors = [''];

  function setWriting(value) {
    writing = value;
    el('refresh-saved').disabled = value;
    for (const save of document.querySelectorAll('#parcel-results button')) save.disabled = value;
  }
  function clearList() {
    reading?.abort();
    reading = null;
    list.replaceChildren();
    previous.hidden = next.hidden = true;
  }
  function reset() {
    session?.abort();
    session = null;
    setWriting(false);
    cursors = [''];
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
  function row(id) {
    const li = document.createElement('li'),
      title = document.createElement('strong');
    title.textContent = 'Bexar County · Parcel ' + id;
    const controls = document.createElement('div');
    controls.className = 'controls';
    controls.append(
      button('Open latest record', () => openBexar(id), 'Open latest record for parcel ' + id),
      button('Remove', () => change('remove-parcel', id), 'Remove parcel ' + id + ' from shortlist'),
    );
    li.append(title, controls);
    return li;
  }
  async function load(pages, confirmation = '') {
    if (!session) return;
    clearList();
    message.textContent = 'Loading saved parcels…';
    const controller = new AbortController();
    reading = controller;
    try {
      const { status, data } = await request('list-saved', {
        body: { county, after: pages.at(-1) },
        signal: controller.signal,
      });
      if (reading !== controller) return;
      if (status === 401 || status === 403) return await refreshAccess(status);
      if (status !== 200 || data.county !== county || !Array.isArray(data.accountIds)) throw new Error();
      list.replaceChildren(...data.accountIds.map(row));
      cursors = pages;
      previous.hidden = pages.length === 1;
      next.hidden = !data.next;
      next.onclick = () => load([...pages, data.next]);
      const empty = pages.length > 1 ? 'No more saved parcels.' : 'No saved parcels yet.';
      message.textContent = confirmation || (data.accountIds.length ? '' : empty);
    } catch {
      if (reading === controller) {
        clearSearch();
        message.textContent = [confirmation, 'Your saved list is unavailable. Refresh to try again.']
          .filter(Boolean)
          .join(' ');
      }
    }
  }
  async function change(operation, id) {
    if (!session || writing) return;
    const { signal } = session;
    setWriting(true);
    clearList();
    const save = operation === 'save-parcel';
    message.textContent = save ? 'Checking the current BCAD record…' : 'Removing parcel…';
    try {
      const { status } = await request(operation, { body: { county, accountId: id }, signal });
      if (signal.aborted) return;
      if (status === 401 || status === 403) return await refreshAccess(status);
      if (status === 404 && save) {
        clearSearch();
        return await load([''], 'Parcel ' + id + ' is no longer in the published source.');
      }
      if (status !== 200) throw new Error();
      await load([''], 'Parcel ' + id + (save ? ' saved.' : ' removed.'));
    } catch {
      if (!signal.aborted) {
        clearSearch();
        await load([''], 'Could not confirm the change. Check the list and try again.');
      }
    } finally {
      if (!signal.aborted) setWriting(false);
    }
  }
  previous.onclick = () => load(cursors.slice(0, -1));
  el('refresh-saved').onclick = () => {
    if (!writing) void load(['']);
  };
  return {
    reset,
    show() {
      reset();
      session = new AbortController();
      section.hidden = false;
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
