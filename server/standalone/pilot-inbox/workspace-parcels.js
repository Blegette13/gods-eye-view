import { connectSavedParcels } from './workspace-saved-parcels.js';

const portals = new Map([
  ['48029', 'https://hgo.harrisgovern.com/bexar/property/search'],
  ['48113', 'https://www.dallascad.org/SearchAcct.aspx'],
  ['48201', 'https://hcad.org/quicksearch'],
  ['48209', 'https://esearch.hayscad.com/'],
  ['48453', 'https://travis.prodigycad.com/property-search'],
  ['48491', 'https://search.wcad.org/'],
]);

export function districtSearchUrl(fips, by) {
  if (fips === '48113' && by === 'address') return 'https://www.dallascad.org/SearchAddr.aspx';
  return portals.get(fips) ?? null;
}

export function connectParcelSearch(request, refreshAccess) {
  const el = (id) => document.getElementById(id);
  const form = el('parcel-form'),
    counties = el('parcel-county'),
    by = el('parcel-by'),
    term = el('parcel-term');
  const message = el('parcel-message'),
    results = el('parcel-results'),
    link = el('district-search');
  const source = el('parcel-source'),
    dates = el('parcel-dates');
  let active,
    bexarLive = false;
  const live = () => bexarLive && counties.value === '48029' && source.value === 'live';
  const saved = connectSavedParcels(request, refreshAccess, openSavedParcel, () => {
    if (live()) clearResults();
  });
  function openSavedParcel(id) {
    counties.value = '48029';
    source.value = 'live';
    by.value = 'id';
    selectionChanged();
    term.value = id;
    term.focus({ preventScroll: true });
    void search({ focusResult: true });
  }
  function clearResults() {
    active?.abort();
    active = null;
    results.replaceChildren();
    message.textContent = '';
    dates.textContent = '';
    el('find-parcel').disabled = false;
  }
  function reset() {
    clearResults();
    saved.reset();
    el('parcel-panel').hidden = true;
    counties.replaceChildren();
    term.value = '';
    by.value = 'id';
    bexarLive = false;
    el('parcel-source-label').hidden = el('parcel-credit').hidden = true;
    link.removeAttribute('href');
    link.textContent = '';
  }
  function selectionChanged() {
    clearResults();
    el('parcel-source-label').hidden = !(bexarLive && counties.value === '48029');
    el('parcel-credit').hidden = !live();
    el('parcel-description').textContent = live()
      ? 'Look up a Bexar property ID or street address. Each search reads the published San Antonio GIS layer.'
      : 'Search sample records here, or open the appraisal district’s search for live records.';
    el('try-sample').textContent = live() ? 'Try San Antonio City Hall' : 'Try a sample ID';
    results.setAttribute('aria-label', live() ? 'Matching public parcels' : 'Matching sample parcels');
    const url = districtSearchUrl(counties.value, by.value);
    if (url) {
      link.href = url;
      link.textContent = 'Open ' + counties.selectedOptions[0].textContent + ' appraisal district search';
    }
    el('parcel-term-label').textContent =
      by.value === 'id' ? (live() ? 'BCAD property ID' : 'Parcel or account ID') : 'Full street address';
    term.maxLength = live() ? (by.value === 'id' ? 10 : 60) : by.value === 'id' ? 80 : 120;
  }
  source.onchange = by.onchange = () => {
    term.value = '';
    selectionChanged();
  };
  counties.onchange = () => {
    source.value = 'live';
    by.onchange();
  };
  term.oninput = clearResults;
  async function search({ focusResult = false } = {}) {
    clearResults();
    const isLive = live(),
      county = counties.value,
      value = term.value.trim();
    if (!districtSearchUrl(county, by.value) || !value) return;
    const controller = new AbortController();
    active = controller;
    el('find-parcel').disabled = true;
    message.textContent = isLive ? 'Searching Bexar public records…' : 'Searching sample records…';
    try {
      const { status, data } = await request(isLive ? 'search-bexar' : 'search', {
        body: { county, by: by.value, term: value },
        signal: controller.signal,
      });
      if (controller !== active) return;
      if (status === 401 || status === 403) {
        await refreshAccess(status);
        return;
      }
      if (status === 400) {
        message.textContent = 'Check the ID or enter the full street address.';
        return;
      }
      if (status !== 200 || data.county !== county || data.source !== (isLive ? 'bexar-public' : 'sample'))
        throw new Error('Search unavailable');
      if (isLive) {
        dates.textContent =
          'Dataset published ' +
          data.published +
          '. Retrieved ' +
          new Date(data.retrievedAt).toLocaleString() +
          '. The date of the individual record is unknown.';
      }
      if (data.state === 'unavailable')
        message.textContent =
          'Sample records are unavailable for this county. Use the district search for live records.';
      else if (data.state === 'no_match')
        message.textContent = isLive
          ? 'No match in the published Bexar layer. Check the spelling or try the district search.'
          : 'No match in this county’s sample records. Try the district search for live records.';
      else if (data.state === 'refine')
        message.textContent = isLive
          ? 'More than 10 public records share this address. Search by BCAD property ID.'
          : 'More than 10 sample records share this address. Search by parcel or account ID.';
      else if (data.state === 'matches' && Array.isArray(data.records) && data.records.length) {
        results.replaceChildren(
          ...data.records.map((record) => {
            const item = document.createElement('li');
            const id = document.createElement('strong'),
              address = document.createElement('p');
            id.textContent = 'Parcel ' + record.accountId;
            address.textContent = record.siteAddress ?? 'Street address unavailable';
            item.append(id, address);
            if (isLive) saved.addSaveButton(item, record.accountId);
            return item;
          }),
        );
        message.textContent =
          data.records.length +
          (isLive ? ' public' : ' sample') +
          (data.records.length === 1 ? ' record found.' : ' records found.');
      } else throw new Error('Invalid response');
    } catch {
      if (controller === active)
        message.textContent = isLive
          ? 'Bexar public records are unavailable. Try again or open the appraisal district search.'
          : 'Parcel search is unavailable. Try again.';
    } finally {
      if (controller === active) {
        active = null;
        el('find-parcel').disabled = false;
        if (focusResult && document.activeElement === term) {
          const target = results.firstElementChild ?? message;
          target.tabIndex = -1;
          target.focus();
        }
      }
    }
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    void search();
  };
  el('try-sample').onclick = () => {
    by.value = 'id';
    selectionChanged();
    term.value = live() ? '109766' : '00000000000000041';
    void search();
  };
  return {
    reset,
    openBexar: openSavedParcel,
    clearResults,
    setCounties(assignments, enableBexar = false, enableSaved = false, shareParcel = null) {
      reset();
      bexarLive = enableBexar;
      source.value = 'live';
      for (const { fips, name } of assignments) {
        if (name && portals.has(fips)) counties.add(new Option(name + ' County', fips));
      }
      if (counties.length) {
        el('parcel-panel').hidden = false;
        selectionChanged();
      }
      const hasBexar = enableBexar && assignments.some((c) => c.fips === '48029');
      if (hasBexar && enableSaved) saved.show(shareParcel);
      const fromMap = /^#bexar-([1-9]\d{0,9})$/.exec(location.hash);
      if (fromMap && Number(fromMap[1]) <= 2147483647) {
        history.replaceState(null, '', location.pathname);
        if (hasBexar) openSavedParcel(fromMap[1]);
        else el('status').textContent = 'Bexar parcel lookup is unavailable for this account.';
      }
    },
  };
}
