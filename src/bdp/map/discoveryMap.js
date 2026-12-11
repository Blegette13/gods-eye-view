import { appraisalDirectoryUrl, hasParcelMap } from '../config/texasCounties.js';
import { mountCountyRecordBoundary } from './countyRecordBoundary.js';
import * as Cesium from 'cesium';
import {
  censusCountyUrl, countyForCriteria, countyPoint, countyEnvelope,
  validateCountyFeatures, radiusLineCoordinates, radiusEnvelope,
  countyBoundaryLines,
} from './discoveryGeography.js';
import { summarizeDiscoveryCandidates } from './discoveryFeedback.js';
import { fetchHighAltitudeDiscovery, usesSpatialParcelSample, HIGH_ALTITUDE_DISCOVERY_COUNTIES, COUNTY_SCAN_LIMIT } from './highAltitudeDiscovery.js';
import { fetchGeographicLabels } from './geographicLabels.js';
import { frameGuidedRadius, frameFreeBrowse, freeBrowseLookPoint, mountCameraAltimeter, cameraHeightMeters } from './cameraAltitude.js';
import {
  freeBrowseCountyUrl, countyFromFreeBrowseResponse, shouldDiscoverFreeParcels,
  freeBrowseVisibleParcels, MAX_FREE_BROWSE_ROWS,
} from './freeBrowseParcels.js';
import { filterAndSortMappedParcels } from './parcelListView.js';

const icon = (className, text) => {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
};

/**
 * Public Census boundary overlay for the selected pilot county. A radius is
 * measured from Census INTPT (not the county edge or a particular address).
 * It is a geographic guide, not a claim of searched or available parcels.
 *
 * No synthetic geometry. Provider errors produce a visible "unavailable"
 * notice. County parcel layer source logic is completely separate.
 */
export function createDiscoveryMap({ viewer, initialCriteria = null, onGuidedNavigation } = {}) {
  if (!viewer?.dataSources || !viewer.scene) {
    throw new Error('Cesium viewer required for county discovery boundary');
  }
  let current = null;
  let controller = null;
  let sequence = 0;
  let sources = [];
  let destroyed = false;
  let censusCenter = null;
  let countyBounds = null;
  let candidateMarkers = [];
  let lookupResults = [];
  let pendingLookup = null;
  let selectedResult = '';
  const viewportByCounty = new Map();
  let neighborsVisible = false;
  let boundaryAvailable = false;
  let openedDuringSearch = false;
  let sourcePreview = null;
  let sourceScan = null;
  let labelsScan = null;
  let navLabels = [];
  let navLabelsEnabled = true;
  let freeRows = null;
  let freeCoverage = null;
  let freeCounty = null;
  let freeRequest = null;
  let freeSequence = 0;
  let freeSnapshotPinned = false;
  const recordBoundary = mountCountyRecordBoundary(viewer);
  const click = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  click.setInputAction((movement) => {
    const hit = viewer.scene.pick(movement.position);
    recordBoundary.onMapClick(hit?.id);
    const id = hit?.id?.id;
    if (typeof id !== 'string' || !id.startsWith('ldos-candidate:')) return;
    const key = id.slice('ldos-candidate:'.length);
    const candidate = candidateMarkers.find((item) => item.county + ':' + item.parcelId === key);
    if (!candidate) return;
    openProperty(candidate);
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  const altimeter = mountCameraAltimeter(viewer);
  const sidebar = document.createElement('div');
  sidebar.id = 'land-discovery-sidebar';
  sidebar.setAttribute('aria-label', 'Land discovery tools');

  const legend = document.createElement('aside');
  legend.id = 'land-discovery-map-legend';
  legend.setAttribute('aria-label', 'County and radius map legend');
  const title = document.createElement('strong');
  title.textContent = 'Search geography';
  const description = document.createElement('p');
  description.className = 'ldos-map-legend-description';
  const rows = document.createElement('div');
  rows.className = 'ldos-map-legend-rows';
  const sourceLink = document.createElement('a');
  sourceLink.href = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer';
  sourceLink.target = '_blank';
  sourceLink.rel = 'noopener noreferrer';
  sourceLink.textContent = 'Boundaries: U.S. Census Bureau TIGERweb · preliminary mapping';
  legend.append(title, description, rows, sourceLink);
  // The geography legend lives below the property results, not over the globe.

  // Guided search replaces the full layer registry as the primary left-panel
  // action. Source layers remain accessible on demand, never deleted.
  const finder = document.createElement('aside');
  finder.id = 'land-discovery-finder';
  finder.setAttribute('aria-label', 'Guided property discovery');
  const finderKicker = document.createElement('span');
  finderKicker.className = 'ldos-finder-kicker';
  finderKicker.textContent = 'YOUR LAND SEARCH';
  const finderTitle = document.createElement('h2');
  const matchCount = document.createElement('strong');
  matchCount.id = 'ldos-discovery-match-count';
  matchCount.setAttribute('aria-live', 'polite');
  const matchDetails = document.createElement('p');
  matchDetails.id = 'ldos-discovery-match-details';
  const finderHelp = document.createElement('p');
  finderHelp.className = 'ldos-finder-help';
  finderHelp.textContent = 'Matches are preliminary GIS acreage/address evidence only. Budget, availability and permitted use remain UNKNOWN.';
  const freeNotes = document.createElement('details');
  freeNotes.className = 'ldos-free-source-notes';
  freeNotes.hidden = true;
  const freeNotesLabel = document.createElement('summary');
  freeNotesLabel.textContent = 'Source limitations and verification';
  const freeNotesText = document.createElement('p');
  freeNotesText.textContent = 'County GIS parcel boundaries are not surveys. Mapped parcels are not confirmed for sale, entitled for any use, legally accessible, or verified for current ownership or valuation. Orange outlines show only the actual queried areas.';
  freeNotes.append(freeNotesLabel, freeNotesText);
  const finderActions = document.createElement('div');
  finderActions.className = 'ldos-finder-actions';
  const enableParcels = document.createElement('button');
  enableParcels.type = 'button';
  enableParcels.textContent = 'Enable county parcels';
  const layersButton = document.createElement('button');
  layersButton.type = 'button';
  layersButton.textContent = 'Map layers';
  layersButton.setAttribute('aria-expanded', 'false');
  layersButton.setAttribute('aria-controls', 'data-panel');
  enableParcels.addEventListener('click', () => {
    if (!current?.county) return;
    if (sourcePreview?.state === 'error') {
      if (current.radiusMiles && !censusCenter) void setCriteria(current);
      else void loadSourcePreview();
      return;
    }
    enableParcels.disabled = true;
    enableParcels.textContent = 'Enabling…';
    window.dispatchEvent(new CustomEvent('land:discovery-enable-county', {
      detail: { county: current.county },
    }));
  });
  const browseLayersButton = document.createElement('button');
  browseLayersButton.type = 'button';
  browseLayersButton.className = 'ldos-nav-button ldos-nav-minor';
  browseLayersButton.setAttribute('aria-controls', 'data-panel');
  browseLayersButton.textContent = 'Map layers';
  browseLayersButton.id = 'land-browse-layers';
  browseLayersButton.hidden = true;
  document.getElementById('land-workspace-nav')?.append(browseLayersButton);
  function setLayersOpen(open) {
    document.body.dataset.landLayers = open ? 'open' : 'closed';
    for (const control of [layersButton, browseLayersButton]) {
      control.setAttribute('aria-expanded', String(open));
      control.textContent = open ? 'Hide map layers' : 'Map layers';
    }
    if (open) {
      const panel = document.getElementById('data-panel');
      if (panel?.classList.contains('collapsed')) panel.querySelector('.panel-collapse-btn')?.click();
    }
  }
  const toggleLayers = () => setLayersOpen(document.body.dataset.landLayers !== 'open');
  layersButton.addEventListener('click', toggleLayers);
  browseLayersButton.addEventListener('click', toggleLayers);
  const recordActions = document.createElement('div');
  recordActions.className = 'ldos-record-actions';
  const districtLink = document.createElement('a');
  districtLink.target = '_blank'; districtLink.rel = 'noopener noreferrer';
  const addRecord = document.createElement('button');
  addRecord.type = 'button'; addRecord.textContent = 'Add from county record';
  addRecord.addEventListener('click', () => window.dispatchEvent(new CustomEvent('land:county-record-entry', {
    detail: { county: current?.county || freeCounty },
  })));
  recordActions.append(districtLink, addRecord);
  finderActions.append(enableParcels, layersButton);
  const labelButton = document.createElement('button');
  labelButton.type = 'button';
  labelButton.className = 'ldos-label-toggle';
  labelButton.setAttribute('aria-pressed', 'true');
  labelButton.textContent = 'City & highway labels: On';
  labelButton.addEventListener('click', () => {
    navLabelsEnabled = !navLabelsEnabled;
    labelButton.setAttribute('aria-pressed', String(navLabelsEnabled));
    labelButton.textContent = 'City & highway labels: ' + (navLabelsEnabled ? 'On' : 'Off');
    for (const entity of navLabels) entity.show = navLabelsEnabled;
    viewer.scene.requestRender?.();
  });
  finderActions.append(labelButton);
  const labelsStatus = document.createElement('p');
  labelsStatus.className = 'ldos-navigation-label-status';
  labelsStatus.setAttribute('role', 'status');
  labelsStatus.textContent = 'Map place and highway names: sourced from Census and TxDOT where available.';
  const resultsHeading = document.createElement('h3');
  resultsHeading.className = 'ldos-discovery-list-heading';
  resultsHeading.textContent = 'Property results';
  const freeFilters = document.createElement('section');
  freeFilters.id = 'ldos-free-parcel-filters';
  freeFilters.setAttribute('aria-label', 'Filter mapped county parcel records');
  freeFilters.hidden = true;
  const filterText = document.createElement('input');
  filterText.type = 'search';
  filterText.maxLength = 120;
  filterText.placeholder = 'Find address or parcel ID';
  filterText.setAttribute('aria-label', 'Filter by source-reported address or parcel ID');
  const filterMin = document.createElement('input');
  filterMin.type = 'number';
  filterMin.min = '0';
  filterMin.step = 'any';
  filterMin.placeholder = 'Min acres';
  filterMin.setAttribute('aria-label', 'Minimum source-reported acres');
  const filterMax = document.createElement('input');
  filterMax.type = 'number';
  filterMax.min = '0';
  filterMax.step = 'any';
  filterMax.placeholder = 'Max acres';
  filterMax.setAttribute('aria-label', 'Maximum source-reported acres');
  const acresRow = document.createElement('div');
  acresRow.className = 'ldos-free-filter-acres';
  acresRow.append(filterMin, filterMax);
  const filterSort = document.createElement('select');
  filterSort.setAttribute('aria-label', 'Sort mapped county source parcels');
  for (const [value,label] of [
    ['address','Address A to Z'],
    ['acres-desc','Reported acreage: largest first'],
    ['acres-asc','Reported acreage: smallest first'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    filterSort.append(option);
  }
  filterSort.value = 'address';
  const filterCount = document.createElement('p');
  filterCount.className = 'ldos-free-filter-count';
  filterCount.setAttribute('aria-live','polite');
  freeFilters.append(filterText, acresRow, filterSort, filterCount);
  const results = document.createElement('ol');
  results.id = 'ldos-discovery-results';
  results.setAttribute('aria-label', 'Preliminary property candidates');
  const moreButton = document.createElement('button');
  moreButton.type = 'button';
  moreButton.className = 'ldos-discovery-more';
  moreButton.textContent = 'Load more county source records';
  moreButton.hidden = true;
  moreButton.addEventListener('click', () => loadSourcePreview(true));

  async function loadSourcePreview(append = false) {
    const prior = append ? sourcePreview : null;
    if (!current || (append && (moreButton.disabled || !prior?.moreAvailable))) return;
    const token = sequence;
    sourceScan?.abort();
    sourceScan = new AbortController();
    const { signal } = sourceScan;
    let sampled = prior?.sampled || 0;
    let cursor = prior?.cursor;
    const found = new Map((prior?.results || []).map(item => [item.parcelId, item]));
    if (!append) sourcePreview = { state: 'loading', results: [] };
    moreButton.disabled = true;
    moreButton.textContent = 'Loading source records…';
    updateFinder();
    try {
      let page;
      do {
        page = await fetchHighAltitudeDiscovery({ criteria: current, center: censusCenter, countyBounds, offset: sampled, cursor, signal });
        if (signal.aborted || token !== sequence || destroyed) return;
        if (page.state !== 'sample') {
          sourcePreview = page;
          updateFinder();
          return;
        }
        for (const record of page.results) found.set(record.parcelId, record);
        sampled += page.sampled;
        cursor = page.cursor;
      } while (!found.size && page.sampled > 0 && page.moreAvailable && sampled < COUNTY_SCAN_LIMIT);
      sourcePreview = { ...page, results: [...found.values()], sampled,
        moreAvailable: page.moreAvailable && sampled < COUNTY_SCAN_LIMIT };
      renderCandidateMarkers();
    } catch (error) {
      if (signal.aborted || token !== sequence || destroyed) return;
      if (prior) {
        matchDetails.textContent = 'Additional county records are unavailable. The previous results are still shown.';
      } else {
        sourcePreview = { state: 'error', results: [], message: current.county + ' County parcel search could not finish. ' + error.message };
        renderCandidateMarkers();
      }
    } finally {
      if (!signal.aborted && token === sequence && !destroyed) {
        moreButton.disabled = false;
        moreButton.textContent = 'Load more county source records';
        moreButton.hidden = !sourcePreview?.moreAvailable;
      }
    }
  }
  finder.append(finderKicker, finderTitle, matchCount, matchDetails, finderHelp,
    freeNotes, recordActions, finderActions, labelsStatus, resultsHeading, freeFilters, results, moreButton);
  sidebar.append(finder, legend);
  document.body.append(sidebar);

  // A typed parcel or owner lookup has its own pins. It never contributes
  // to the guided acreage/ZIP counts, and stays visible as the user zooms out.
  function onLookupStarted(event) {
    const command = event.detail;
    if (!['parcel', 'owner'].includes(command?.kind)) return;
    selectedResult = '';
    pendingLookup = { kind: command.kind, value: command.value, county: command.county || 'Bexar' };
    openedDuringSearch = true;
    if (lookupResults.length) {
      lookupResults = [];
      renderCandidateMarkers();
    }
  }
  function onLookupFinished(event) {
    const result = event.detail;
    if (!pendingLookup || result?.kind !== pendingLookup.kind || result.query !== pendingLookup.value) return;
    if (result.county !== pendingLookup.county) return;
    if (result.ok) lookupResults = result.markers || [];
    pendingLookup = null;
    renderCandidateMarkers();
  }
  function rememberSelection(event) {
    selectedResult = event.detail.county + ':' + event.detail.parcelId;
  }
  function clearDetailMarkers() {
    selectedResult = '';
    pendingLookup = null;
    lookupResults = [];
    renderCandidateMarkers();
  }
  window.addEventListener('land:parcel-selected', rememberSelection);
  window.addEventListener('land:parcel-selection-cleared', clearDetailMarkers);
  window.addEventListener('land:parcel-dismissed', clearDetailMarkers);
  window.addEventListener('bdp:land-search', onLookupStarted);
  window.addEventListener('bdp:land-search-result', onLookupFinished);

  function openProperty(candidate) {
    const samePending = pendingLookup?.kind === 'parcel' && pendingLookup.county === candidate.county
      && pendingLookup.value === candidate.parcelId;
    if (samePending || selectedResult === candidate.county + ':' + candidate.parcelId) {
      window.dispatchEvent(new CustomEvent('land:parcel-clear'));
      return;
    }
    const input = document.getElementById('location-search');
    if (input) input.value = candidate.county + ' parcel: ' + candidate.parcelId;
    window.dispatchEvent(new CustomEvent('bdp:land-search', {
      detail: {
        kind: 'parcel', county: candidate.county,
        // The selected source polygon already gets a geometry-derived
        // camera range with surrounding streets. Using 2.3x here pushed
        // 5–7 acre parcels out to 2.8–3.9 km in recorded browser QA, too
        // far away for practical parcel inspection.
        value: candidate.parcelId, cameraRangeMultiplier: 1.15,
      },
    }));
  }

  function availableResults(viewSummary) {
    const collected = new Map();
    // High-altitude county source samples are independent of current camera.
    for (const record of sourcePreview?.results || []) {
      collected.set(record.county + ':' + record.parcelId, record);
    }
    // As the operator explores, viewport results can enrich the list without
    // erasing the county preview or confusing the two different scan scopes.
    for (const record of viewSummary.pins) {
      const key = record.county + ':' + record.parcelId;
      if (!collected.has(key)) collected.set(key, record);
    }
    return [...collected.values()];
  }

  function renderFilteredFreeList() {
    const filtered = filterAndSortMappedParcels(freeRows || [], {
      search: filterText.value, minAcres: filterMin.value,
      maxAcres: filterMax.value, sort: filterSort.value,
    });
    const full = freeRows?.length || 0;
    filterCount.textContent = filtered.invalidRange
      ? 'Minimum acres exceeds maximum. Adjust the list filters.'
      : filtered.records.length + ' of ' + full + ' sourced parcels shown' +
        (filtered.unknownExcluded
          ? ' · ' + filtered.unknownExcluded + ' with UNKNOWN acreage excluded by acreage filter.'
          : ' · Sale status and permitted uses remain UNKNOWN.');
    renderResultList(filtered.records);
  }
  for (const control of [filterText,filterMin,filterMax,filterSort]) {
    control.addEventListener(control === filterSort ? 'change' : 'input', () => {
      if (!current && freeCoverage?.count !== null) renderFilteredFreeList();
    });
  }

  function renderResultList(records) {
    results.replaceChildren();
    if (!records.length) {
      const empty = document.createElement('li');
      empty.className = 'ldos-discovery-result-empty';
      empty.textContent = !current
        ? freeCoverage?.count === null
          ? 'Map coverage is not yet established for these source records.'
          : 'No sourced parcels match these LIST filters. This is not an availability or zoning determination.'
        : sourcePreview?.state === 'sample'
          ? 'No matching parcels in the records checked. Try a wider area or acreage range.'
          : sourcePreview?.state === 'error' ? 'Retry the county search to see results.' : 'Waiting for county parcel records…';
      results.append(empty);
      return;
    }
    for (const candidate of (current ? records : records.slice(0, MAX_FREE_BROWSE_ROWS))) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ldos-discovery-result';
      const name = document.createElement('strong');
      name.textContent = candidate.label;
      const meta = document.createElement('span');
      const acres = candidate.acresReported;
      meta.textContent = candidate.county + ' · Parcel ' + candidate.parcelId +
        (typeof acres === 'number' && acres > 0 ? ' · ' + acres + ' reported ac' : ' · acreage UNKNOWN');
      const note = document.createElement('small');
      note.textContent = current
        ? (candidate.recordCurrency === 'stale' ? 'Historical county record' : 'County parcel record') + ' · View intelligence →'
        : 'Mapped source parcel · View intelligence →';
      button.append(name, meta, note);
      button.addEventListener('click', () => openProperty(candidate));
      row.append(button);
      results.append(row);
    }
  }

  function updateFinder() {
    const active = Boolean(current?.county);
    document.body.dataset.landProfile = active ? 'active' : 'browse';
    browseLayersButton.hidden = true;
    finder.hidden = !active;
    legend.hidden = !active;
    moreButton.hidden = !active || sourcePreview?.state !== 'sample' || !sourcePreview.moreAvailable;
    const county = current?.county || freeCounty;
    const recordOnly = Boolean(county && !hasParcelMap(county));
    recordActions.hidden = !recordOnly && sourcePreview?.state !== 'error';
    if (!recordActions.hidden) {
      districtLink.href = appraisalDirectoryUrl(county);
      districtLink.textContent = 'Find ' + county + ' County appraisal records ↗';
    }
    if (recordOnly) {
      finder.hidden = false;
      document.body.dataset.landBrowseResults = active ? 'closed' : 'open';
      legend.hidden = !active;
      finderKicker.textContent = 'COUNTY RECORDS';
      finderTitle.textContent = county + ' County';
      matchCount.textContent = 'County-record access';
      matchDetails.textContent = 'Find a parcel in the appraisal district, then enter its ID and source to open its acquisition workspace.';
      finderHelp.textContent = 'Automated parcel search is unavailable here. A supplied parcel boundary enables GIS checks.';
      finderHelp.hidden = false;
      enableParcels.hidden = freeNotes.hidden = freeFilters.hidden = moreButton.hidden = true;
      labelButton.hidden = labelsStatus.hidden = !active;
      resultsHeading.hidden = results.hidden = true;
      return;
    }
    resultsHeading.hidden = results.hidden = false;
    if (!active) {
      // Free browsing never pretends that every parcel is for sale. The left
      // list appears only after a real GIS snapshot has been rendered.
      const hasSnapshot = Boolean(freeCoverage && freeCounty
        && (freeSnapshotPinned || shouldDiscoverFreeParcels(cameraHeightMeters(viewer))));
      document.body.dataset.landBrowseResults = hasSnapshot ? 'open' : 'closed';
      finder.hidden = !hasSnapshot;
      legend.hidden = true;
      browseLayersButton.hidden = hasSnapshot;
      freeFilters.hidden = !hasSnapshot || freeCoverage?.count === null;
      if (!hasSnapshot) return;
      finderKicker.textContent = 'YOUR LAND SEARCH';
      finderTitle.textContent = 'Nearby · ' + freeCounty + ' County';
      matchCount.textContent = freeCoverage?.count === null
        ? 'Not evaluated yet'
        : freeRows.length + ' mapped ' + (freeRows.length === 1 ? 'parcel' : 'parcels');
      matchDetails.textContent = (freeCoverage?.message || 'Source coverage unverified') +
        (freeSnapshotPinned ? ' · Previous neighborhood snapshot; pan map to refresh.' : '');
      finderHelp.hidden = true;
      freeNotes.hidden = false;
      enableParcels.hidden = true;
      labelButton.hidden = true;
      labelsStatus.hidden = true;
      moreButton.hidden = true;
      resultsHeading.textContent = 'Parcels in mapped neighborhood';
      renderFilteredFreeList();
      return;
    }
    document.body.dataset.landBrowseResults = 'closed';
    freeFilters.hidden = true;
    freeNotes.hidden = true;
    finderHelp.hidden = false;
    finderKicker.textContent = 'YOUR LAND SEARCH';
    finderHelp.textContent = 'Matches are preliminary GIS acreage/address evidence only. Budget, availability and permitted use remain UNKNOWN.';
    enableParcels.hidden = false;
    labelButton.hidden = false;
    labelsStatus.hidden = false;
    resultsHeading.textContent = 'Property results';
    const profile = current;
    finderTitle.textContent = profile.county + ' County' +
      (profile.radiusMiles ? ' · ' + profile.radiusMiles + ' mi' : '');
    if (!enableParcels.disabled && !enableParcels.textContent.startsWith('Retry')
        && !enableParcels.textContent.startsWith('Refresh')) {
      enableParcels.textContent = 'Enable ' + profile.county + ' parcels';
    }
    const summary = summarizeDiscoveryCandidates({
      criteria: current,
      center: censusCenter,
      viewports: [...viewportByCounty.values()],
    });
    if (sourcePreview?.state === 'loading') {
      matchCount.textContent = 'Searching county source…';
      matchDetails.textContent = 'Sampling real county GIS records independently of camera zoom. Results are NOT a complete county inventory.';
    } else if (sourcePreview?.state === 'sample') {
      const records = availableResults(summary);
      matchCount.textContent = records.length + (sourcePreview.geographyOnly
        ? (records.length === 1 ? ' mapped parcel' : ' mapped parcels')
        : (records.length === 1 ? ' preliminary match' : ' preliminary matches'));
      const scope = profile.radiusMiles ? ' within ' + profile.radiusMiles + ' mi of the county center' : '';
      matchDetails.textContent = 'Reviewed ' + sourcePreview.sampled + ' ' + profile.county +
        ' County GIS records' + (sourcePreview.spatialSample ? ' across the search area' : '') +
        '. Pins show the returned parcels' + scope + '. Coverage is not exhaustive.';
      if (sourcePreview.possiblyMore && !sourcePreview.moreAvailable) matchDetails.textContent += ' Narrow the search to explore beyond this sample.';
      renderResultList(records);
      return;
    } else if (sourcePreview?.state === 'error') {
      matchCount.textContent = 'County search unavailable';
      matchDetails.textContent = sourcePreview.message;
      enableParcels.disabled = false;
      enableParcels.textContent = 'Retry county search';
    } else {
      matchCount.textContent = summary.count === null
        ? 'Not evaluated yet'
        : summary.count + ' possible ' + (summary.count === 1 ? 'match' : 'matches');
      matchDetails.textContent = summary.message;
    }
    renderResultList(availableResults(summary));
  }
  const onLayerResult = (event) => {
    if (!current || event?.detail?.county !== current.county) return;
    if (sourcePreview?.state === 'error') return;
    enableParcels.disabled = false;
    enableParcels.textContent = event.detail.ok ? 'Refresh county parcels' : 'Retry county parcels';
    if (sourcePreview?.state === 'sample' || sourcePreview?.state === 'loading') return;
    if (!event.detail.ok) {
      matchDetails.textContent = 'County parcel layer unavailable: ' + event.detail.message +
        '. No source-backed results can be claimed.';
    } else if (event.detail.status === 'zoom-in') {
      matchDetails.textContent = 'Parcel layer enabled. Zoom closer to a neighborhood to load source records and evaluate matching parcels.';
    }
  };
  window.addEventListener('land:discovery-layer-result', onLayerResult);


  function addLegendLine(kind, label) {
    const row = document.createElement('div');
    row.className = 'ldos-map-legend-item';
    row.append(icon(`ldos-map-key ldos-map-key-${kind}`, '—'), icon('', label));
    rows.append(row);
  }
  const candidateKey = document.createElement('div');
  candidateKey.className = 'ldos-map-legend-item';
  candidateKey.append(icon('ldos-map-key ldos-map-key-candidate', '●'), icon('', 'Parcel result · select a pin to open'));
  candidateKey.hidden = true;
  const lookupKey = document.createElement('div');
  lookupKey.className = 'ldos-map-legend-item';
  lookupKey.append(icon('ldos-map-key ldos-map-key-lookup', '●'), icon('', 'Parcel or owner lookup'));
  lookupKey.hidden = true;

  function clearNavigationLabels() {
    for (const entity of navLabels) viewer.entities.removeById(entity.id);
    navLabels = [];
    viewer.scene.requestRender?.();
  }

  function addNavigationLabels(data) {
    clearNavigationLabels();
    const taken = new Set();
    for (const item of [...data.cityLabels, ...data.highwayLabels]) {
      const key = item.category + ':' + item.name;
      if (taken.has(key)) continue;
      taken.add(key);
      const isCity = item.category === 'city';
      const entity = viewer.entities.add({
        id: 'ldos-navigation:' + key,
        position: Cesium.Cartesian3.fromDegrees(item.lon, item.lat, 120),
        label: {
          text: item.name,
          font: isCity ? 'bold 15px sans-serif' : 'bold 12px sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.fromCssColorString('#153e57'),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          showBackground: !isCity,
          backgroundColor: Cesium.Color.fromCssColorString('#173e56').withAlpha(0.78),
          pixelOffset: new Cesium.Cartesian2(0, isCity ? -16 : -10),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, isCity ? 550000 : 170000),
        },
      });
      entity.show = navLabelsEnabled;
      navLabels.push(entity);
    }
    viewer.scene.requestRender?.();
  }

  function clearCandidateMarkers() {
    for (const item of candidateMarkers) {
      viewer.entities.removeById('ldos-candidate:' + item.county + ':' + item.parcelId);
    }
    candidateMarkers = [];
  }

  function renderCandidateMarkers() {
    clearCandidateMarkers();
    const summary = summarizeDiscoveryCandidates({
      criteria: current, center: censusCenter,
      viewports: [...viewportByCounty.values()],
    });
    const combined = availableResults(summary);
    const keyFor = item => item.county + ':' + item.parcelId;
    const markers = new Map(combined.map(item => [keyFor(item), item]));
    const lookupKeys = new Set();
    for (const item of lookupResults) {
      const key = keyFor(item);
      lookupKeys.add(key);
      markers.set(key, item);
    }
    for (const [key, candidate] of markers) {
      viewer.entities.add({
        id: 'ldos-candidate:' + candidate.county + ':' + candidate.parcelId,
        name: candidate.label,
        position: Cesium.Cartesian3.fromDegrees(candidate.point.lon, candidate.point.lat),
        point: {
          pixelSize: 15,
          color: Cesium.Color.fromCssColorString(lookupKeys.has(key) ? '#195ca8' : '#087e62'),
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 3,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: 'Parcel ' + candidate.parcelId,
          fillColor: Cesium.Color.WHITE,
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString('#1a4153').withAlpha(0.9),
          font: '12px sans-serif',
          pixelOffset: new Cesium.Cartesian2(0, -20),
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 30000),
        },
      });
      candidateMarkers.push(candidate);
    }
    candidateKey.hidden = !combined.length;
    lookupKey.hidden = !lookupKeys.size;
    updateFinder();
    viewer.scene.requestRender?.();
    return summary;
  }

  function status(message, { withNearby = false, withRadius = false } = {}) {
    rows.replaceChildren();
    if (current) addLegendLine('county', `${current.county} County (Census)`);
    if (withNearby) addLegendLine('neighbor', 'Neighbor county borders (context only)');
    if (withRadius) addLegendLine('radius', `${current.radiusMiles}-mile radius from Census county internal point`);
    rows.append(candidateKey, lookupKey);
    description.textContent = message;
  }

  function erase() {
    for (const source of sources) viewer.dataSources.remove(source, true);
    sources = [];
    viewer.scene.requestRender?.();
  }
  async function loadLineSource(features, color, width) {
    const fc = countyBoundaryLines(features);
    if (!fc.features.length) throw new Error('County source contained no drawable boundary lines');
    return Cesium.GeoJsonDataSource.load(fc, {
      clampToGround: true,
      stroke: Cesium.Color.fromCssColorString(color).withAlpha(0.95),
      fill: Cesium.Color.TRANSPARENT,
      strokeWidth: width,
    });
  }
  async function fetchCounties(url, signal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Census boundary service HTTP ${response.status}`);
    return validateCountyFeatures(await response.json());
  }

  async function setCriteria(criteria) {
    const token = ++sequence;
    if (criteria?.county !== current?.county) window.dispatchEvent(new CustomEvent('land:discovery-county-changed', {
      detail: { county: criteria?.county || null },
    }));
    freeRequest?.abort();
    freeRequest = null;
    freeSequence++;
    freeRows = null;
    freeCoverage = null;
    freeCounty = null;
    freeSnapshotPinned = false;
    sourceScan?.abort();
    sourceScan = null;
    labelsScan?.abort();
    labelsScan = null;
    clearNavigationLabels();
    sourcePreview = null;
    lookupResults = [];
    pendingLookup = null;
    selectedResult = '';
    candidateKey.hidden = true;
    lookupKey.hidden = true;
    openedDuringSearch = false;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    current = criteria?.county ? criteria : null;
    if (current) onGuidedNavigation?.();
    if (current) document.body.dataset.landSearchCounty = current.county;
    else delete document.body.dataset.landSearchCounty;
    setLayersOpen(false);
    moreButton.disabled = false;
    enableParcels.disabled = false;
    enableParcels.textContent = 'Enable county parcels';
    erase();
    censusCenter = null;
    countyBounds = null;
    boundaryAvailable = false;
    neighborsVisible = false;
    viewportByCounty.clear();
    clearCandidateMarkers();
    updateFinder();
    if (!current || destroyed) {
      // No county is necessary for Free Exploration. Frame the current local
      // district at a readable medium altitude, never a rooftop close-up or
      // statewide overview, while preserving user's map controls and layers.
      frameFreeBrowse(viewer);
      void activateFreeParcelDiscovery();
      status('Free browsing · county outlines shown for local context only.');
      if (viewer.camera) {
        const center = freeBrowseLookPoint(viewer);
        const lat = center.latitude;
        const lon = center.longitude;
        if (Number.isFinite(lat) && Number.isFinite(lon)
            && lat >= 25 && lat <= 37 && lon >= -107 && lon <= -93) {
          try {
            const nearby = await fetchCounties(censusCountyUrl({
              envelope: radiusEnvelope({ lat, lon }, 26),
            }), signal);
            if (signal.aborted || token !== sequence || destroyed) return;
            if (nearby.length > 0 && nearby.length <= 16) {
              const contextSource = await loadLineSource(nearby, '#869daf', 1.8);
              if (signal.aborted || token !== sequence || destroyed) return;
              await viewer.dataSources.add(contextSource);
              if (signal.aborted || token !== sequence || destroyed) {
                viewer.dataSources.remove(contextSource, true);
                return;
              }
              sources.push(contextSource);
              // In Free Explorer the native Map Layers panel owns the left rail.
              // Do NOT open the separate Search Geography card over it. The
              // sourced county outlines still render as contextual map lines.
              legend.hidden = true;
              viewer.scene.requestRender?.();
            }
          } catch (error) {
            if (signal.aborted || token !== sequence || destroyed) return;
            console.warn('Free-browse contextual county outlines unavailable:', error);
            legend.hidden = true;
          }
        }
      }
      return;
    }
    const selected = countyForCriteria(current);
    if (!selected) {
      status('This county has no supported source configuration.');
      return;
    }
    const supportsPreview = HIGH_ALTITUDE_DISCOVERY_COUNTIES.includes(current.county);
    const needsGeography = current.radiusMiles > 0 || usesSpatialParcelSample(current.county);
    if (supportsPreview) {
      if (!needsGeography) void loadSourcePreview();
      else {
        sourcePreview = { state: 'loading', results: [] };
        updateFinder();
      }
    }
    status('Loading official county outlines…');
    try {
      const features = await fetchCounties(censusCountyUrl({ geoid: selected.fips }), signal);
      if (signal.aborted || token !== sequence || destroyed) return;
      const county = features.find((feature) => feature.properties.GEOID === selected.fips);
      if (!county) throw new Error('Selected Census county ID was not returned');
      const point = countyPoint(county);
      if (!point) throw new Error('Census county internal point was not returned');
      censusCenter = point;
      countyBounds = countyEnvelope(county);
      if (current.radiusMiles > 0 && !openedDuringSearch) frameGuidedRadius(viewer, point, current.radiusMiles);
      if (supportsPreview && needsGeography) void loadSourcePreview();
      updateFinder();
      let neighbors = [];
      let neighborsUnavailable = false;
      if (current.radiusMiles > 0) {
        try {
          const envelope = radiusEnvelope(point, current.radiusMiles);
          const nearby = await fetchCounties(censusCountyUrl({ envelope }), signal);
          if (nearby.length > 40) throw new Error('County response exceeds safe display scope');
          neighbors = nearby.filter((feature) => feature.properties.GEOID !== selected.fips);
        } catch (error) {
          if (signal.aborted) return;
          neighborsUnavailable = true;
          console.warn('Neighbor county outlines unavailable:', error);
        }
      }
      if (signal.aborted || token !== sequence || destroyed) return;
      const resultSources = [];
      try {
        if (neighbors.length) {
          resultSources.push(await loadLineSource(neighbors, '#8397a8', 1.5));
        }
        const main = await loadLineSource([county], '#1b64ab', 4);
        resultSources.push(main);
        if (current.radiusMiles > 0) {
          const circle = radiusLineCoordinates(point, current.radiusMiles);
          if (!circle.length) throw new Error('Radius geometry unavailable');
          resultSources.push(await Cesium.GeoJsonDataSource.load({
            type: 'FeatureCollection',
            features: [{
              type: 'Feature',
              properties: { label: 'Search-radius guide, not a guarantee of parcel coverage' },
              geometry: { type: 'LineString', coordinates: circle },
            }],
          }, {
            clampToGround: true,
            stroke: Cesium.Color.fromCssColorString('#d47c39'),
            strokeWidth: 4,
          }));
        }
        if (signal.aborted || token !== sequence || destroyed) return;
        for (const source of resultSources) {
          await viewer.dataSources.add(source);
          if (signal.aborted || token !== sequence || destroyed) return;
          sources.push(source);
        }
        boundaryAvailable = true;
        neighborsVisible = neighbors.length > 0;
        labelsScan = new AbortController();
        labelsStatus.textContent = 'Loading Census city and TxDOT highway labels…';
        const navController = labelsScan;
        void fetchGeographicLabels({
          countyFeature: county, point, radiusMiles: current.radiusMiles,
          signal: navController.signal,
        }).then((data) => {
          if (navController.signal.aborted || token !== sequence || destroyed) return;
          addNavigationLabels(data);
          labelsStatus.textContent = (data.cityLabels.length + data.highwayLabels.length) +
            ' sourced map names loaded · Census / TxDOT' +
            (data.errors.length ? ' · some sources unavailable' : '');
          if (data.errors.length) {
            console.warn('Some sourced navigation labels are unavailable:', data.errors.join(', '));
          }
        }).catch((error) => {
          if (navController.signal.aborted || token !== sequence || destroyed) return;
          labelsStatus.textContent = 'City/highway labels unavailable from source services; map remains navigable.';
          console.warn('Census/TxDOT map labels unavailable:', error);
        });
        renderCandidateMarkers();
        status(
          neighborsUnavailable
            ? 'Source county line loaded; neighboring boundaries unavailable. Radius is a distance guide.'
            : supportsPreview ? 'The outline and radius show the search geography. Select a parcel pin to open its county record.'
              : 'County reference boundary. Use the appraisal district to identify a property.',
          { withRadius: current.radiusMiles > 0, withNearby: neighbors.length > 0 },
        );
        if (current.radiusMiles === 0 && !openedDuringSearch) await viewer.flyTo(main, { duration: 1.5 });
        viewer.scene.requestRender?.();
      } finally {
        if (signal.aborted || token !== sequence || destroyed) {
          for (const source of resultSources) viewer.dataSources.remove(source, true);
        }
      }
    } catch (error) {
      if (signal.aborted || token !== sequence || destroyed) return;
      if (supportsPreview && current.radiusMiles === 0 && needsGeography && !censusCenter) void loadSourcePreview();
      if (supportsPreview && current.radiusMiles > 0 && !censusCenter) {
        sourcePreview = { state: 'error', results: [], message: 'The Census county center is unavailable for this radius.' };
        updateFinder();
      }
      console.warn('Census county boundary unavailable:', error);
      status(`County boundary unavailable: ${error.message}. No guessed boundaries displayed.`);
    }
  }

  async function activateFreeParcelDiscovery() {
    if (current || destroyed) return;
    const height = cameraHeightMeters(viewer);
    if (!shouldDiscoverFreeParcels(height)) {
      // Hide actual county polygons and neighborhood UI when above 2.4 km.
      // The guarded manager only refreshes already-enabled layers.
      if (freeCounty) window.dispatchEvent(new CustomEvent('land:discovery-free-zoomed-out', {
        detail: { county: freeCounty },
      }));
      if (!freeSnapshotPinned || (freeCounty && !hasParcelMap(freeCounty))) {
        freeCounty = null;
        delete document.body.dataset.landSearchCounty;
      }
      if (!freeSnapshotPinned) {
        freeRows = null;
        freeCoverage = null;
      }
      updateFinder();
      return;
    }
    const point = freeBrowseLookPoint(viewer);
    const url = freeBrowseCountyUrl({ lat: point.latitude, lon: point.longitude });
    if (!url) return;
    freeRequest?.abort();
    freeRequest = new AbortController();
    const signal = freeRequest.signal;
    const token = ++freeSequence;
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error('Census lookup HTTP ' + response.status);
      const county = countyFromFreeBrowseResponse(await response.json());
      if (signal.aborted || destroyed || current || token !== freeSequence
          || !shouldDiscoverFreeParcels(cameraHeightMeters(viewer))) return;
      if (!county) {
        delete document.body.dataset.landSearchCounty;
        freeRows = null;
        freeCounty = null;
        freeCoverage = null;
        updateFinder();
        return;
      }
      document.body.dataset.landSearchCounty = county;
      if (county !== freeCounty) {
        freeRows = [];
        freeCoverage = { count: null, complete: false,
          message: 'Checking county GIS parcel coverage at this camera view…' };
        freeSnapshotPinned = false;
        freeCounty = county;
        updateFinder();
      }
      if (!hasParcelMap(county)) return;
      // Calls exactly the existing guarded DataLayerManager. The manager
      // refreshes the same enabled layer on each camera move, and the county
      // adapter enforces viewport bounds, source caps and 2.4km visibility.
      window.dispatchEvent(new CustomEvent('land:discovery-enable-county', {
        detail: { county, mode: 'free-browse' },
      }));
    } catch (error) {
      if (signal.aborted || destroyed || current || token !== freeSequence) return;
      console.warn('Free-browse Census county identification unavailable:', error);
    }
  }
  const onFreeCameraStop = () => { void activateFreeParcelDiscovery(); };
  const unlistenFreeCamera = viewer.camera?.moveEnd?.addEventListener?.(onFreeCameraStop);

  const onParcelViewport = (event) => {
    const { county, complete, parcels, reason, coverage } = event?.detail || {};
    if (typeof county !== 'string') return;
    if (reason === 'not-complete' && lookupResults[0]?.county === county) {
      lookupResults = [];
      renderCandidateMarkers();
    }
    viewportByCounty.set(county, {
      county,
      complete: complete === true,
      reason: reason || 'not-complete',
      parcels: complete && Array.isArray(parcels) ? parcels : [],
    });
    if (!current && !destroyed && county === freeCounty) {
      if (reason === 'focused-search') {
        // Keep the list while the selected parcel intelligence card opens.
        // Do not mislabel that list as the newly rendered entire viewport.
        freeSnapshotPinned = true;
        updateFinder();
      } else if (reason === 'complete' || reason === 'partial') {
        freeCoverage = freeBrowseVisibleParcels({county, parcels, complete, reason, coverage});
        freeRows = freeCoverage.rows;
        freeSnapshotPinned = false;
        updateFinder();
      } else if (['loading','zoom-in','over-limit','error'].includes(reason)) {
        freeRows = [];
        freeCoverage = {
          count: null, complete: false,
          message: reason === 'loading'
            ? 'Loading real county parcel polygons for this map view…'
            : reason === 'over-limit'
              ? 'The county GIS is too dense to map a complete source window here. Try panning to a less dense area or zoom closer; parcel coverage remains UNKNOWN.'
              : reason === 'error'
                ? 'County GIS service unavailable. Parcel coverage is UNKNOWN; retry or browse another area.'
                : 'County GIS viewport exceeds the safe spatial range. Zoom closer or adjust the view.',
        };
        freeSnapshotPinned = false;
        updateFinder();
      }
      return;
    }
    if (!current || destroyed) return;
    renderCandidateMarkers();
    if (boundaryAvailable) {
      status('The outline and radius show the search geography. Select a parcel pin to open its county record.', {
        withRadius: current.radiusMiles > 0,
        withNearby: neighborsVisible,
      });
    }
  };
  window.addEventListener('land:parcel-viewport', onParcelViewport);

  updateFinder();
  status('Choose a county to display public geographic reference boundaries.');
  void setCriteria(initialCriteria);

  return Object.freeze({
    setCriteria,
    destroy() {
      destroyed = true;
      controller?.abort();
      sequence++;
      sourceScan?.abort();
      labelsScan?.abort();
      freeRequest?.abort();
      freeSequence++;
      if (typeof unlistenFreeCamera === 'function') unlistenFreeCamera();
      clearNavigationLabels();
      altimeter.destroy();
      recordBoundary.destroy();
      window.removeEventListener('land:parcel-selected', rememberSelection);
      window.removeEventListener('land:parcel-selection-cleared', clearDetailMarkers);
      window.removeEventListener('land:parcel-dismissed', clearDetailMarkers);
      window.removeEventListener('bdp:land-search', onLookupStarted);
      window.removeEventListener('bdp:land-search-result', onLookupFinished);
      window.removeEventListener('land:parcel-viewport', onParcelViewport);
      window.removeEventListener('land:discovery-layer-result', onLayerResult);
      click.destroy();
      clearCandidateMarkers();
      void erase();
      browseLayersButton.remove();
      sidebar.remove();
      delete document.body.dataset.landProfile;
      delete document.body.dataset.landLayers;
      delete document.body.dataset.landBrowseResults;
    },
  });
}
