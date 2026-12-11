import { appraisalDirectoryUrl } from '../config/texasCounties.js';
import { countyRecordForm } from './countyRecordForm.js';
import { parcelFromCountyRecord } from '../acquisition/countyRecord.js';
import {
  createAcquisitionSession, reviewLandCriteria,
} from '../acquisition/session.js';
import { BOARD_PHASES, boardPhase, caseMetrics, DILIGENCE } from '../acquisition/casework.js';
import { parcelWorkbook, packetPanel, usd } from '../acquisition/workbook.js';
import { fetchBdpParcelIntelligence } from '../intelligence/client.js';
import { showLandDiscoveryGate } from './discoveryGate.js';
import { ratePreferenceEvidence } from '../acquisition/preferenceRating.js';

const make = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
};
function button(label, className, callback) {
  const element = make('button', className, label);
  element.type = 'button';
  element.addEventListener('click', callback);
  return element;
}
function externalLink(label, href, className) {
  const link = make('a', className, label);
  link.setAttribute('href', href);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
  link.setAttribute('aria-label', label + ' (opens in a new tab)');
  return link;
}
function formatCriteria(criteria) {
  if (!criteria) return ['No preferences set'];
  const labels = [];
  if (criteria.county) labels.push(`${criteria.county} County`);
  if (criteria.radiusMiles > 0) labels.push(`${criteria.radiusMiles}-mile radius · Census center`);
  if (criteria.purpose) labels.push(criteria.purpose);
  if (criteria.zip) labels.push(`ZIP ${criteria.zip}`);
  if (criteria.budgetMax !== null) labels.push(`Budget ≤ $${criteria.budgetMax.toLocaleString('en-US')}`);
  if (criteria.acresMin !== null || criteria.acresMax !== null) {
    labels.push(`Acres ${criteria.acresMin ?? 'any'} – ${criteria.acresMax ?? 'any'}`);
  }
  return labels.length ? labels : ['No preferences set'];
}

/**
 * Separate screen and interactive session pipeline. The Cesium/parcel manager
 * remains mounted for returning to Map Explorer, but its UI is hidden and
 * cannot receive pointer events while the acquisition screen is active.
 *
 * The map preview belongs to one browser tab. Signed-in projects use their own service.
 */
export function mountLandWorkspaces({ initialCriteria = null, onCriteriaChange = null, pilotInvitationsEnabled = false } = {}) {
  let storage = null;
  try { if (!pilotInvitationsEnabled) storage = window.sessionStorage; } catch { /* Storage can be disabled. */ }
  const acquisitions = createAcquisitionSession(storage);
  const sourceParcels = new Map();
  let openedKey = null;
  let criteria = initialCriteria;
  let current = 'map';
  const localBoardName = pilotInvitationsEnabled ? 'Map shortlist' : 'Acquisition board';

  const nav = make('nav', 'ldos-workspace-nav');
  nav.id = 'land-workspace-nav';
  nav.setAttribute('aria-label', 'Land development workspace');
  const mapButton = button('Map explorer', 'ldos-nav-button', () => open('map'));
  const boardButton = button(localBoardName, 'ldos-nav-button', () => open('acquisitions'));
  const browseButton = button('Browse freely', 'ldos-nav-button ldos-nav-minor', () => {
    criteria = null;
    onCriteriaChange?.(null);
    renderBoard();
    open('map');
  });
  const refineButton = button('Edit criteria', 'ldos-nav-button ldos-nav-minor', async () => {
    const edited = await showLandDiscoveryGate({ initialCriteria: criteria });
    criteria = edited;
    onCriteriaChange?.(criteria);
    renderBoard();
  });
  nav.append(mapButton);
  if (pilotInvitationsEnabled) {
    nav.append(externalLink('Acquisition board', '/pilot/workspace#saved-panel', 'ldos-nav-button'));
  }
  nav.append(boardButton, refineButton, browseButton);

  const board = make('main', 'ldos-acquisition-screen');
  board.id = 'land-acquisition-board';
  board.hidden = true;
  board.setAttribute('aria-label', localBoardName);
  // Keep native select, button and keyboard controls working here while
  // stopping upstream map shortcuts attached at document/window bubble phase.
  board.addEventListener('keydown', (event) => event.stopPropagation());
  nav.addEventListener('keydown', (event) => event.stopPropagation());
  const header = make('div', 'ldos-board-header');
  const headingBlock = make('div', '');
  headingBlock.append(
    make('p', 'ldos-board-eyebrow', 'ACQUISITIONS · TEXAS'),
    make('h1', '', localBoardName),
    make('p', 'ldos-board-lede', 'Screen a property, document diligence and price the deal. Group parcels into a packet to review the combined cost.'),
  );
  if (pilotInvitationsEnabled) {
    headingBlock.append(externalLink('Pilot invitations', '/pilot/invitations', 'ldos-board-invitations'));
  }
  header.append(headingBlock, button('Back to map →', 'ldos-board-back', () => open('map')));
  const sessionNotice = make('p', 'ldos-board-session-notice');
  const workArea = make('section', 'ldos-board-workarea');
  const packetArea = make('section', 'ldos-board-packetarea');
  const boardStatus = make('p', 'ldos-board-status');
  boardStatus.setAttribute('role','status');
  const criteriaBlock = make('section', 'ldos-board-criteria');
  const lanes = make('div', 'ldos-board-lanes');
  lanes.setAttribute('aria-label', 'Acquisition pipeline stages');
  const intake = countyRecordForm({
    getCounty: () => criteria?.county,
    save(input, editingKey) {
      const entry = acquisitions.saveCountyRecord(input, editingKey);
      boardStatus.textContent = 'County record opened on the board.';
      openWorkbook(entry);
    },
  });
  board.append(header, sessionNotice, boardStatus, workArea, intake.panel, criteriaBlock, packetArea, lanes);

  function open(view, { focusParcel = false } = {}) {
    if (current === 'acquisitions' && view === 'map' && !focusParcel)
      window.dispatchEvent(new CustomEvent('land:parcel-clear'));
    current = view === 'acquisitions' ? 'acquisitions' : 'map';
    document.body.dataset.landView = current;
    board.hidden = current !== 'acquisitions';
    mapButton.setAttribute('aria-current', current === 'map' ? 'page' : 'false');
    browseButton.hidden = criteria === null;
    boardButton.setAttribute('aria-current', current === 'acquisitions' ? 'page' : 'false');
    if (current === 'acquisitions') {
      renderBoard();
      board.scrollTop = 0;
      board.querySelector('h1')?.focus?.();
    } else {
      document.getElementById('location-search')?.focus?.();
    }
  }

  async function screenParcel(entry) {
    let parcel = entry.countyRecord ? parcelFromCountyRecord(entry) : sourceParcels.get(entry.key);
    if (!parcel?.property?.geometry) {
      const adapters = import.meta.glob('../cad/*Adapter.js');
      let adapter;
      if (entry.county === 'Brewster' || entry.county === 'El Paso') {
        const {brewsterCadAdapter, elPasoCadAdapter} = await import('../cad/districtParcelMaps.js');
        adapter = entry.county === 'Brewster' ? brewsterCadAdapter : elPasoCadAdapter;
      } else {
        const load = adapters['../cad/' + entry.county.toLowerCase() + 'Adapter.js'];
        if (!load) throw Error('County source unavailable');
        adapter = (await load()).default;
      }
      parcel = await adapter.fetchParcel(entry.parcelId);
    }
    if (!parcel || parcel.parcelId !== entry.parcelId || parcel.county !== entry.county) throw Error('Parcel source changed');
    return fetchBdpParcelIntelligence(parcel);
  }
  function openWorkbook(entry) {
    openedKey = entry.key;
    workArea.replaceChildren();
    const back = button('← Back to acquisition board', 'ldos-board-link', () => {
      openedKey = null; renderBoard();
    });
    const findings = reviewLandCriteria(criteria, entry).map(({field,status}) => [field,
      status === 'reported-match' ? 'Source indicates match' : status === 'reported-outside' ? 'Source indicates outside' : 'Unknown']);
    workArea.append(back, make('h2', '', entry.address), make('p', '', entry.county + ' County · Parcel ' + entry.parcelId),
      parcelWorkbook({entry, criteria, findings, districtUrl: appraisalDirectoryUrl(entry.county),
        getScreening: entry.countyRecord && !entry.countyRecord.geometry ? null : () => screenParcel(entry),
        save(section,value) { const ok = acquisitions.saveWork(entry.key,section,value); renderBoard(); return ok; },
        addNote(note) { const ok = acquisitions.addNote(entry.key,note); renderBoard(); return ok; },
        readNotes: () => ({ notes: acquisitions.all().find(e => e.key === entry.key)?.notes || [], next: null }),
      }));
    const record = entry.countyRecord || entry.originalCountyRecord;
    if (record) {
      const source = make('p', '', 'County record · ');
      const address = URL.canParse(record.reference) ? new URL(record.reference) : null;
      const label = address && ['https:', 'http:'].includes(address.protocol)
        ? externalLink('Open recorded source', address.href, 'ldos-board-link') : record.reference;
      source.append(label, ' · Checked ' + record.checkedOn);
      workArea.append(source);
    }
    if (entry.countyRecord) workArea.append(button('Edit county record or boundary', 'ldos-board-link',
      () => openIntake(entry.county, entry.parcelId, entry)));
    renderBoard(); board.scrollTop = 0; back.focus?.();
  }
  function renderBoard() {
    const entries = acquisitions.all();
    workArea.hidden = openedKey === null;
    intake.panel.hidden = criteriaBlock.hidden = packetArea.hidden = lanes.hidden = !workArea.hidden;
    sessionNotice.textContent = acquisitions.survivesReload()
      ? 'Private tab preview. Parcels, notes and packets survive a refresh in this tab. Closing the tab ends this workspace.'
      : 'Private session preview. Parcels, notes and packets are held in memory until this tab reloads or closes.';
    packetArea.replaceChildren(packetPanel({ entries, packets: acquisitions.packets(), purchaseBudget: criteria?.budgetMax,
      save(input) { acquisitions.savePacket(input); boardStatus.textContent = 'Packet saved.'; renderBoard(); },
      dissolve(packet) { acquisitions.dissolvePacket(packet.id); boardStatus.textContent = 'Packet dissolved.'; renderBoard(); },
    }));
    boardButton.textContent = `${localBoardName} · ${entries.length}`;
    browseButton.hidden = criteria === null;
    criteriaBlock.replaceChildren();
    const top = make('div', 'ldos-board-criteria-top');
    top.append(make('h2', '', 'Your search criteria'), button('Update', 'ldos-board-link', async () => {
      const edited = await showLandDiscoveryGate({ initialCriteria: criteria });
      criteria = edited;
      onCriteriaChange?.(criteria);
      renderBoard();
    }));
    const tags = make('div', 'ldos-board-criteria-tags');
    for (const label of formatCriteria(criteria)) tags.append(make('span', 'ldos-criteria-tag', label));
    const help = make('p', 'ldos-board-criteria-note',
      'These are preferences, not automatic qualification. GIS acreage and situs ZIPs are provisional; asking prices and legally permitted uses may be unknown.');
    criteriaBlock.append(top, tags, help);

    lanes.replaceChildren();
    for (const [stage, purpose] of BOARD_PHASES) {
      const items = entries.filter((entry) => boardPhase(entry.stage) === stage);
      const lane = make('section', 'ldos-board-lane');
      lane.setAttribute('aria-label', stage);
      const laneHeader = make('div', 'ldos-board-lane-title');
      laneHeader.append(make('h2', '', stage), make('span', 'ldos-stage-count', items.length));
      lane.append(laneHeader, make('p','ldos-stage-purpose',purpose));
      if (items.length === 0) {
        lane.append(make('p', 'ldos-board-lane-empty', 'No parcels in this stage.'));
      }
      for (const entry of items) {
        const card = make('article', 'ldos-acquisition-card');
        card.append(
          make('div', 'ldos-acquisition-county', `${entry.county} County · ${entry.countyRecord ? 'Entered from county record' : 'Mapped parcel'}`),
          make('h3', '', entry.address),
          make('p', 'ldos-acquisition-id', `Parcel ID: ${entry.parcelId}`),
          make('p', 'ldos-acquisition-owner', `CAD-listed owner: ${entry.ownerReported}`),
          make('p', 'ldos-acquisition-acres', `Reported acres: ${entry.acresReported ?? 'UNKNOWN'}`),
          make('p', 'ldos-acquisition-provider', `Source: ${entry.provider || 'UNKNOWN'}`),
          make('p', 'ldos-acquisition-unknown', `Source currency: ${entry.recordCurrency.toUpperCase()} · Not a listing or title verification`),
        );
        const fit = ratePreferenceEvidence(criteria, entry);
        const rating = make('div', 'ldos-property-fit-rating');
        rating.dataset.fit = fit.label === 'Source-reported mismatch' ? 'outside'
          : fit.label === 'Possible profile match' ? 'possible' : 'unknown';
        rating.append(
          make('strong', '', `Profile fit · ${fit.label}`),
          make('span', '', fit.configured
            ? `${fit.matched} reported matches · ${fit.outside} outside · ${fit.unknown} unknown (${fit.configured} criteria)`
            : 'No profile criteria to compare'),
          make('small', '', 'Use-specific suitability and purchase value are NOT SCORED. Verify zoning, allowed business use, price and site constraints.'),
        );
        const review = button('Open parcel workspace', 'ldos-board-work-button', () => openWorkbook(entry));
        if (entry.work || entry.notes?.length) {
          const work = entry.work || {}, summary = make('div','ldos-card-work-summary');
          if (work.sale?.status) summary.append(make('p','',work.sale.status + (work.sale.askingPrice ? ' · ' + usd(Number(work.sale.askingPrice)) : '')));
          const tasks = DILIGENCE.map(task => ({...task, ...work['task-' + task.id]}));
          const reviewed = tasks.filter(t => t.status === 'Reviewed').length;
          if (stage === 'Due Diligence' || reviewed) summary.append(make('p','',reviewed + ' of ' + tasks.length + ' diligence checks reviewed'));
          const next = tasks.filter(t => t.due && t.status !== 'Reviewed').sort((a,b) => a.due.localeCompare(b.due))[0];
          if (next) summary.append(make('p','','Next follow-up · ' + next.due + ' · ' + next.label));
          if (work.costs) summary.append(make('p','','Total acquisition cost · ' + usd(caseMetrics(entry).total)));
          if (work.terms?.closing) summary.append(make('p','','Target closing · ' + work.terms.closing));
          if (entry.notes?.length) summary.append(make('p','','Latest note · ' + entry.notes[0].text));
          card.append(summary);
        }
        card.append(review, rating);
        if (stage === 'Deal') card.append(make('p', '', 'Deal phase · ' + entry.stage));
        const findings = reviewLandCriteria(criteria, entry);
        if (findings.length) {
          const matches = make('div', 'ldos-acquisition-findings');
          for (const finding of findings) {
            const text = finding.status === 'reported-match'
              ? 'Source indicates match'
              : finding.status === 'reported-outside'
                ? 'Source indicates outside'
                : 'Unknown';
            const badge = make('span', 'ldos-finding', `${finding.field}: ${text}`);
            badge.dataset.finding = finding.status;
            matches.append(badge);
          }
          card.append(matches);
        }
        const stageLabel = make('label', 'ldos-board-stage-field');
        stageLabel.append(make('span', '', 'Pipeline stage'));
        const select = document.createElement('select');
        select.setAttribute('aria-label', `Pipeline stage for ${entry.address}`);
        for (const [optionName] of BOARD_PHASES) {
          const option = make('option', '', optionName);
          option.value = optionName;
          option.selected = optionName === boardPhase(entry.stage);
          select.append(option);
        }
        select.addEventListener('change', () => {
          acquisitions.move(entry.key, select.value === 'Deal' ? 'Negotiation' : select.value);
          if (select.value === 'Deal') openWorkbook(acquisitions.all().find(row => row.key === entry.key));
          else renderBoard();
        });
        stageLabel.append(select);
        const actions = make('div', 'ldos-board-card-actions');
        if (pilotInvitationsEnabled && entry.memberBoardPath)
          actions.append(externalLink('Review in my signed-in board', entry.memberBoardPath, 'ldos-board-link'));
        if (entry.countyRecord) {
          actions.append(button('Edit county record', 'ldos-board-link', () => openIntake(entry.county, entry.parcelId, entry)));
          if (entry.countyRecord.geometry) actions.append(button('View supplied boundary', 'ldos-board-link', () => {
            open('map', { focusParcel: true });
            window.dispatchEvent(new CustomEvent('land:record-boundary', {detail: entry}));
          }));
        } else actions.append(
          button('View on map', 'ldos-board-link', () => {
            open('map', { focusParcel: true });
            const input = document.getElementById('location-search');
            if (input) input.value = `${entry.county} parcel: ${entry.parcelId}`;
            window.dispatchEvent(new CustomEvent('bdp:land-search', {
              detail: { kind: 'parcel', county: entry.county, value: entry.parcelId },
            }));
          }),
        );
        actions.append(
          button('Remove', 'ldos-board-remove', () => {
            if (!acquisitions.remove(entry.key)) boardStatus.textContent = 'This parcel belongs to a packet. Edit or dissolve the packet first.';
            else { sourceParcels.delete(entry.key); boardStatus.textContent = 'Parcel removed.'; }
            renderBoard();
          }),
        );
        card.append(stageLabel, actions);
        lane.append(card);
      }
      lanes.append(lane);
    }
  }

  function openIntake(county, id = '', entry = null) {
    openedKey = null;
    open('acquisitions');
    intake.open(county, id, entry);
    intake.panel.scrollIntoView?.({block:'nearest'});
  }
  const onRecordEntry = event => openIntake(event.detail?.county, event.detail?.parcelId);
  window.addEventListener('land:county-record-entry', onRecordEntry);
  const onSave = (event) => {
    const added = acquisitions.add(event?.detail?.parcel);
    if (!added) return;
    sourceParcels.set(added.key, event.detail.parcel);
    openedKey = null; boardStatus.textContent = '';
    renderBoard();
    open('acquisitions');
  };
  window.addEventListener('land:acquisition-add', onSave);
  document.body.append(nav, board);
  renderBoard();
  open('map');

  return Object.freeze({
    open, getCriteria: () => criteria, entries: acquisitions.all,
    destroy() {
      window.removeEventListener('land:county-record-entry', onRecordEntry);
      window.removeEventListener('land:acquisition-add', onSave);
      nav.remove(); board.remove();
      delete document.body.dataset.landView;
    },
  });
}
