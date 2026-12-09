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
  let active;
  function clearResults() {
    active?.abort();
    active = null;
    results.replaceChildren();
    message.textContent = '';
    el('find-parcel').disabled = false;
  }
  function reset() {
    clearResults();
    el('parcel-panel').hidden = true;
    counties.replaceChildren();
    term.value = '';
    by.value = 'id';
    link.removeAttribute('href');
    link.textContent = '';
  }
  function selectionChanged() {
    clearResults();
    const url = districtSearchUrl(counties.value, by.value);
    if (url) {
      link.href = url;
      link.textContent = 'Open ' + counties.selectedOptions[0].textContent + ' appraisal district search';
    }
    el('parcel-term-label').textContent = by.value === 'id' ? 'Parcel or account ID' : 'Full street address';
    term.maxLength = by.value === 'id' ? 80 : 120;
  }
  counties.onchange = by.onchange = () => {
    term.value = '';
    selectionChanged();
  };
  term.oninput = clearResults;
  async function search() {
    clearResults();
    const county = counties.value,
      value = term.value.trim();
    if (!districtSearchUrl(county, by.value) || !value) return;
    const controller = new AbortController();
    active = controller;
    el('find-parcel').disabled = true;
    message.textContent = 'Searching sample records…';
    try {
      const { status, data } = await request('search', {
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
      if (status !== 200 || data.county !== county || data.source !== 'sample')
        throw new Error('Search unavailable');
      if (data.state === 'unavailable')
        message.textContent =
          'Sample records are unavailable for this county. Use the district search for live records.';
      else if (data.state === 'no_match')
        message.textContent =
          'No match in this county’s sample records. Try the district search for live records.';
      else if (data.state === 'refine')
        message.textContent =
          'More than 10 sample records share this address. Search by parcel or account ID.';
      else if (data.state === 'matches' && Array.isArray(data.records) && data.records.length) {
        results.replaceChildren(
          ...data.records.map((record) => {
            const item = document.createElement('li');
            const id = document.createElement('strong'),
              address = document.createElement('p');
            id.textContent = 'Parcel ' + record.accountId;
            address.textContent = record.siteAddress ?? 'Street address unavailable';
            item.append(id, address);
            return item;
          }),
        );
        message.textContent =
          data.records.length === 1
            ? '1 sample record found.'
            : data.records.length + ' sample records found.';
      } else throw new Error('Invalid response');
    } catch {
      if (controller === active) message.textContent = 'Parcel search is unavailable. Try again.';
    } finally {
      if (controller === active) {
        active = null;
        el('find-parcel').disabled = false;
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
    term.value = '00000000000000041';
    void search();
  };
  return {
    reset,
    clearResults,
    setCounties(assignments) {
      reset();
      for (const { fips, name } of assignments) {
        if (name && portals.has(fips)) counties.add(new Option(name + ' County', fips));
      }
      if (counties.length) {
        el('parcel-panel').hidden = false;
        selectionChanged();
      }
    },
  };
}
