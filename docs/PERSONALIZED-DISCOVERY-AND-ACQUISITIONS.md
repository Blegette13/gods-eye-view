# Phase 2: Personalized Land Discovery and Acquisition Workspace

The map preview stores its shortlist in the open tab. On a pilot-enabled map, **Acquisition board** opens the member's private Bexar board, where saved parcels, acquisition stages, dated follow-ups and decision reasons survive sign-out. **Needs attention** lists active follow-ups due in Bexar County. **Map shortlist** opens the temporary map workflow described below. [Signed-in acquisition board](STEP-40C-62D-C14B2C3M-PILOT-SAVED-PARCELS.md)

The Bexar collaboration pilot adds shared projects, accountable owners and a supervisor decision queue. [Collaborative acquisition boards](STEP-40C-62D-C14-PROJECT-ACQUISITION-BOARDS.md)


## Guided search on the Texas map

Choose any of the 254 Texas counties. In a county with a connected parcel map, enter the acreage or ZIP you want to check. The map requests a bounded sample from the selected county GIS service. A radius uses the Census county center. A 10-mile search opens at about 100 km with selectable pins and a property list. Larger search areas adjust to fit the screen. **Load more county source records** continues the sample, up to 320 source rows. Each green pin and list entry opens the same county parcel ID. A parcel or owner lookup uses the selected county unless you name a different one. Its blue pins and county label identify the lookup independently of the guided match count.

Bexar and Dallas draw each page from areas around the Census county center and across the rest of the selected geography. Each area continues from its own last record when you load more. Dallas also reads an explicitly labelled tract acreage from the DCAD parcel description when the stated-area field is blank. The search preserves letters and leading zeroes in DCAD parcel IDs.

The eight connected parcel maps cover Bexar, Brewster, Dallas, El Paso, Harris, Hays, Travis and Williamson counties. Search a specific property with a county prefix such as `El Paso parcel: 641186`. Acreage and ZIP depend on what each county publishes. Hays uses a historical parcel copy. A search with only a county, budget, or purpose shows mapped parcels for exploration. Asking price, sale status, and permitted use require separate evidence.

For the other 246 counties, the search panel opens the official Texas Comptroller directory for the selected county. Look up the parcel in the listed appraisal district, choose **Add from county record**, then enter its parcel or account ID, source and date checked. This opens the same local parcel workspace for screening, contacts, diligence, deal terms, notes and multi-parcel packets. The board also offers county record entry when a map source is unavailable.

A record can be saved without coordinates. Attach a single parcel polygon in WGS84 GeoJSON to view its supplied boundary and run the available parcel GIS checks. Unchecked constraints and unavailable source results remain unknown. Statewide local work survives refresh in the current tab. The signed-in team pilot is scoped to Bexar.

**View Texas** returns to the state overview. **Map layers** opens the layer panel on demand in guided and free browsing.

## Customer journey

1. **Pre-map discovery.** Before `application.start()` constructs Cesium or initializes live feeds, the user receives a full-screen, accessible intake with optional land purpose, maximum purchase budget, five-digit ZIP, minimum acres and maximum acres. There is a prominent **Explore without criteria** action. All input is validated; no assumption is substituted for missing preferences.
2. **Map Explorer.** Upon continuing, the original Cesium/Google/Earth geospatial workspace and existing land-source/data manager initialize unchanged. A new navigation switch offers Map Explorer, Acquisition Board, and Edit Criteria.
3. **Property evaluation.** Open a parcel from a pin or result to view its county record. Closing the card, deselecting the parcel or pressing Escape returns to the preceding aerial view. Save a parcel to open its acquisition board.
4. **Acquisition board.** Identified, Screening, Due Diligence, Deal and Acquired organize the parcels. Open a parcel workspace to review mapped constraints, document contacts and diligence, record offers and signed terms, calculate costs and add notes. Group parcels into a named acquisition packet to compare the combined acreage and cost against a project budget.
5. **Criteria evidence.** The board compares source-reported acreage, situs ZIP and a dated, documented asking price with the buyer's criteria. GIS checks report mapping coverage. Allowed uses, seller intentions and legal obligations require independent supporting evidence.

## State and security boundary

The local preview stores parcel work and packets in the current tab's session storage when available. The board indicates when only in-memory storage is available. Search preferences belong to the active map session. Shared Bexar project work uses authenticated project membership, database-backed notes and packet records. The signed-in pilot's separate map shortlist uses memory.

The onboarding gate **blocks actual application startup** until submitted or skipped and the HTML initially conceals all upstream UI; this prevents a tactical map or other tools flashing in before the questionnaire.

We keep the original repo, `bdp-development` branch, PR #1, module names / `bdp:land-search` events, Cesium globe, registered county GIS layers, PostGIS/data-access protocols, and upstream attribution.

## Release architecture / not yet implemented

A commercial release needs a **real user/account/organization model**, server-owned project membership, role-based authenticated operations, audit trails and PostgreSQL row-level security bound to validated sessions on a pinned connection, as already required in Step 51. Proposed entities (subject to architecture review): `buyer_search_profiles`, `acquisition_projects`, `acquisition_candidates`, `candidate_stage_history`, `candidate_notes`, `candidate_evidence_snapshots` (source URL, timestamp, verification level, basis). All operations must enforce tenant authorization on the server, not merely UI filters. Do not silently migrate session mock data as authenticated records.

Production discovery then needs **bounded, county-by-county parcel candidate search with proven coverage, completeness and pagination**, provenance-aware filtering, verified asking/listing prices from appropriately licensed sources, address/ZIP and acreage spatial checks with confidence/unknown states, and explainable preference rankings. The GIS platform cannot assert asking prices or allowed uses without corroborating source records. Show *Unknown* rather than overfiltering. Do not conflate an investor's declared target budget with an offer recommendation.

## Manual acceptance

1. Pull branch, run targeted onboarding/board model tests, full `npm.cmd test`, and `npm.cmd run build`.
2. Hard refresh. The questionnaire must appear **before the Cesium map**. Try invalid ZIP and reversed acreage range; they should stay in the form with clear errors. Try skip.
3. Complete a sample profile; the map and native search must load. The navigation bar must not hide search, provider credit or panel controls.
4. Find a supported county parcel through its real GIS provider; inspect source/UNKNOWN fields and save it. The **Acquisition Board** must take over the viewport.
5. Move the saved card from Identified to Screening or Due Diligence; verify it appears under the new stage. Save it twice; verify no duplicate and no overwritten stage.
6. Open saved parcel back on map. Confirm the county-specific source lookup, blue outline and expandable evidence still work, including closing the card.
7. Reload. Criteria and shortlist should clear intentionally in this preview, without implying records are safely saved.
8. Inspect keyboard navigation, screen reader dialog title, small displays and all map/data attribution.

**No claim of a complete commercial discovery algorithm, user account persistence, secure saved portfolios or backend filters can be made until their own implementation and release gates are complete.**


## Next iteration — county/radius-guided discovery and fit ratings (October 29, 2026)

The intake now requires one of the **six implemented Texas pilot counties** for a guided search (Bexar, Travis, Williamson, Hays, Dallas, Harris). The radius menu allows **county only**, 5, 10, 25, or 50 miles. A separate **Browse map without a search profile** option remains; it is not a guided search and shows no selected county. Changing preferences pre-fills the previous selections and refreshes the geographic overlay.

### Authoritative county and radius map

The map uses a **live U.S. Census Bureau TIGERweb State_County/MapServer/1 County 2026-vintage GeoJSON service** rather than a guessed Texas county bounding rectangle. The selected county is identified by known five-digit Census GEOID, a blue county outline displays when the source responds, and neighboring county outlines appear in slate for nonzero radius where geographic data can be fetched. The search radius is a **geodesic circle centered at the Census county internal point (INTPT)**, drawn in orange; it is not a radius from every point on the county boundary or ZIP centroid. On map load, Cesium fits the selected county. If the Census source is unavailable or incomplete, the system reports this and does not manufacture county lines or suggest county lookup was successful.

**Radius does not imply parcel adapter coverage.** A 25-mile ring can cross jurisdictions without data adapters. The six pilot county adapters retain their own viewport limits, incompleteness and source-currency caveats. The board can save source parcels without claiming an exhaustive radius search.

### Provisional source-field candidate pins

When a customer zooms into a **successfully completed bounded GIS viewport** and enables a county parcel layer, that layer emits a minimal internal viewport event containing its actual fetched normalized source parcels. The map projects up to **24 tentative green pins** only for geometries with at least one **reported ZIP or positive acreage field** matching the profile, no reported conflicting field, and a county/radius geography that fits the selected configuration. Pins are based on approximate centers of the **GIS polygon bounding boxes**, not surveyed centroids, and selecting a pin routes to the original exact parcel lookup. Over-limit, failed and disabled county layers clear their candidate hints. Missing price/use data are **UNKNOWN**; the pins are **not** listing inventory, clearance, entitlement, verified property matches or a complete countywide search. No candidate pin is shown for an unsupported property claim or budget-only/purpose-only profile.

The source-based rating on the Acquisition Board is likewise **not a suitability score**: it displays a provisional label (*Possible profile match*, *Source-reported mismatch*, or *Not rated*), the count of sourced field matches/conflicts and unknown fields, with the numeric investment/development score deliberately withheld until enough corroborated business-use, asking-price and regulatory evidence is available. The user's stated intended use is an explicit **unverified factor** and cannot be inferred from GIS alone. This is a transparent step toward scoring without falsely suggesting a property is investment-grade.

### Hazard and infrastructure markers — next integration gate

Existing map overlays (FEMA flood hazard, wetlands, EPA cleanup sites, TXDOT access, energy/utilities and zoning) remain available in the Map Layers panel. Future **source-specific contextual icons** may summarize verified/qualified GIS map evidence *only* when the relevant provider, county, time range, confidence and geometry are known. Icons cannot stand in for legal flood determinations, buildability, utility capacity or environmental clearance. Sensitive facilities will not be spotlighted as speculative location pins.

### Required local acceptance

- Pull the new code, run `node --test src/bdp/acquisition/session.test.mjs src/bdp/acquisition/preferenceRating.test.mjs src/bdp/map/discoveryGeography.test.mjs src/bdp/map/candidateHints.test.mjs src/bdp/ui/acquisitionWorkspace.test.mjs`.
- Run `npm.cmd test` and `npm.cmd run build`, then `npm.cmd run dev`.
- Refresh: county is mandatory for guided entry. Verify missing county is rejected; selecting Travis + 10 miles displays a **sourced blue county line**, **orange radius**, and **slate nearby county boundaries** where Census fetch works.
- Verify the globe flies to Travis County and all original property search, layer toggles, provenance and credits work; source outage produces clear error instead of guessed geography.
- Zoom into Travis and enable Travis Parcels. With positive acreage/ZIP filters, green **possible match** pins may appear for records in the *current complete viewport only*. Search a pin or normal parcel, save it and inspect the board rating/caveats.
- Change radius in Edit criteria; the Census overlay and pins should refresh without needing page reload, and saved board stages stay unchanged.
- Test loading/failed/truncated viewports; candidate pins must disappear rather than imply completed coverage, and county-only must not include other counties.
- Observe mobile map layout and Safari/Chrome event compatibility; test source GeoJSON fetch CORS and API availability separately. Release acceptance is pending local browser verification.

**Known current limitations:** no countrywide county inventory, no reliable commercial asking/listing price source, no verified land-use suitability scoring, no full-server search over unvisited counties, no authenticated persisted acquisition profiles or pipelines, and no county GIS search completeness guarantee. The requirements for these functions belong in the account-authentication/PostGIS service phase, not browser-only heuristics.


## Guided map UX refinement — focused search, count semantics and on-demand layers (2026-10-30)

The operator supplied a ~32-second real-browser recording showing a clean full-viewport Travis County overview with blue sourced county borders and the orange 50-mile Census-centered search circle, but **no green property pins** despite a selected residential-development purpose, $600,000 budget, and 10–60-acre preference. The original Property Search box occupied the top center and the geographic legend overlapped the main map center. The full Map Layers registry remained open on the left even though a personalized search was active.

**Cause supported by architecture:** the existing parcel adapters intentionally do **not** download a full county when the camera is at county scale. They load bounded source parcels **only once the user zooms to a small enough viewport**; before that no complete parcel coverage is available. A budget and preferred business use also cannot match candidate records without asking-price or verified entitlement sources. Therefore **no pins does not establish zero matches** and must never trigger a countywide “no properties fit” claim.

**New guided map composition:** the original property search stays centered, but becomes narrower, substantially shorter and higher on the screen; native Cesium map actions move below it. The Census legend moves into a compact **top-right** key below workspace navigation and hides when the property card needs the same area. The left primary interface is now a **Your Land Search** summary showing selected county/radius and provisional match counts, with **Enable [county] parcels** and **Map layers** actions. In guided mode the full registry starts **hidden**, and can be opened whenever the user needs flood, environmental, road and utility overlays. In unprofiled **Browse map** mode the familiar Map Layers panel is retained. Registry IDs, source ownership and normal layer guards are unchanged.

**One-click activation:** the summary fires a scoped event that uses the existing DataLayerManager `setEnabled(id, true, { origin: 'user' })` and the six explicitly supported county IDs. It does not bypass provider responses, suppress guards, invent GIS data, activate military/OSINT feeds or promise countywide search. When the map is too far away the panel explains that the operator should **zoom into a neighborhood** before source parcels can be evaluated.

**Count integrity:** only **completed bounded source viewport snapshots** can contribute to green pins or counts. An incomplete/over-limit response, failed provider, map zoom-out, disabled layer, or a focused single-property lookup invalidates the viewport match cache. The UI distinguishes `Not evaluated yet` from **`0 preliminary matches among N loaded map-view parcels`** and **`M possible matches among N loaded map-view parcels`**. It counts more than 24 matching records accurately while limiting map clutter to 24 candidate pins. A missing Census radius center similarly prevents a false-zero result, and county-only searches exclude complete snapshots from other counties. A matching acreage/ZIP is still source-report based; all missing and unverified land-use, price, access, buildability and environmental evidence stays UNKNOWN.

**Important scope:** the new counter is **not a complete county or search-radius inventory**. Fully automatic discovery across unvisited parcels will require a bounded, complete, indexed PostGIS candidate service with source freshness and permissions. We should never advertise “X properties fit your criteria” without the explicit evidence and area denominator.

**QA gate:** pull latest `bdp-development` and run
`node --test src/bdp/map/discoveryFeedback.test.mjs src/bdp/map/candidateHints.test.mjs src/bdp/ui/acquisitionWorkspace.test.mjs`, then `npm.cmd test` and `npm.cmd run build`. A source-derived stub run has already verified the UI flow (map layers initially hidden, sourced county/radius render, `Not evaluated yet` first, enable action, 29 source matches with 24 visible pins, and clearing markers/count after zoom-out); **real-browser appearance and provider behavior require operator verification**. Confirm the legend no longer overlaps the map center, the search leaves enough space for globe controls, the Map Layers toggle works, and the counter changes only after fully loaded county GIS records. Do not mistake the browser screenshot for a legally verified inventory.


## Phase 2 discovery usability: independent county-source preview and result list (2026-10-30)

The operator provided a 90.5-second browser recording: with Travis County selected, the operator could see 2 provisional matches **only after manually flying/zooming into a small neighborhood**. The guided panel displayed a count but no property list, making direct comparison and acquisition investigation frustrating. The map imagery also lacked source city/highway labels, complicating orientation.

**Completed work in `bdp-development`:**

* **Bypass the profile:** the entry questionnaire's explicit *Browse map without a search profile* button bypasses county validation; the workspace navigation additionally offers *Browse freely*, clearing the search profile without deleting the session acquisition shortlist. The native map layer registry remains available in browse mode.
* **High-vantage Travis discovery preview:** independent of the viewer camera, a direct **Travis County GIS/TCAD ArcGIS query** requests up to 80 + 1 records at a time from the REAL source with bounded `resultRecordCount`, stable `OBJECTID` ordering, numeric acre filtering where supplied, and a WGS84 bounding envelope if a radius was selected. The retrieved source polygons are normalized by the **existing Travis CAD adapter**; any invalid/unidentifiable record is excluded, never replaced with fake data. The 25- or 50-mile circle is still centered at the Census county internal point, with client-side geodetic-radius refinement of candidate geometry. Additional pages may be requested using bounded server-side `resultOffset` up to a maximum of 320 sampled records. A truncated response or empty sample is explicitly **not** a countywide zero/failure claim.
* **Transparency of coverage:** this is a **limited source sample, not an exhaustive county or radius inventory**. An ArcGIS acreage predicate can omit polygons whose source acreage is missing (even if other indicators might qualify); a radius passing into neighboring counties does not give the Travis layer authority outside Travis. The other five pilot counties continue to rely on the already working bounded camera-view loaders, until independently verified high-altitude indexing and provider-specific paging are implemented. A production-grade complete result count requires trustworthy county-by-county PostGIS ingestion, indexed source geometry, coverage/completeness tests and permissioned endpoint querying.
* **Persistent shortlist on the left:** the focused search panel now includes a scrollable list of candidate address, county, exact external parcel ID, reported acreage or UNKNOWN, and a clearly preliminary call-to-action. The panel stays mounted while clicking a row triggers the existing guarded county parcel lookup, centers the selected GIS polygon using a 2.3× bounded camera distance to retain some surrounding context, and opens the original property intelligence panel on the right. Candidate cards, map pins and direct lookup remain linked by exact source county+parcel ID; the source warning/evidence restrictions are unchanged.
* **Map reference names:** public **U.S. Census TIGERweb incorporated-place internal points** and the existing **TxDOT GIS roadway source** provide bounded, optional Cesium label entities for town/city names and highways, even where Google photorealistic 3D tiles hide ordinary globe imagery reference layers. City and highway label appearance is provider/zoom/data dependent; the UI discloses actual load counts or source outage, and offers a toggle. These are *navigation hints only*, not confirmed road frontage, traffic access, legal roads, surveys or mapping warranties. Provider license and attribution requirements must be verified before commercial release. The underlying native Cesium/Google/Esri map credit display remains unchanged.

**Acceptance gate:** local `node --test src/bdp/ui/acquisitionWorkspace.test.mjs src/bdp/map/discoveryMapUi.test.mjs src/bdp/map/highAltitudeDiscovery.test.mjs src/bdp/map/geographicLabels.test.mjs src/bdp/map/discoveryFeedback.test.mjs`, then `npm.cmd test`, `npm.cmd run build`, and a real-browser check of (1) direct skip to map without county; (2) Travis search with 10-60 source acres without zoom; (3) scroll results and click one while keeping left list mounted and right property evidence visible; (4) map fly-to preserving surrounding context; (5) visible real place/TxDOT route names and toggle; (6) empty, over-limit, source-outage, out-of-radius and profile-switch conditions. All new GIS sources are preliminary and should fail **UNKNOWN**, not claim a verified full-county inventory. User/browser and network testing remain pending.


## Step 31 — Free Explorer, camera height and docked geography (2026-10-30)

The browser review revealed a prominent red county-validation message even for a customer seeking free exploration, a low camera viewing angle after leaving a focused parcel, a property-search input starting below the masthead, and a geography legend overlapping the right-side property-intelligence/map area.

**Free exploration is county-independent.** The welcome explicitly says customers may browse freely. Clicking **Browse map without a search profile** always resolves the entry gate with `null`, and submitting the entirely empty questionnaire now also enters Free Explorer rather than displaying a county-validation error. If a customer enters **actual guided preferences** without a county, validation remains required so their constraints are not silently discarded. In-map **Browse freely** clears the current criteria while retaining the session shortlist and opens the original data layers; no county or permissioned search is required.

**Free-explorer camera framing:** on first free entry or a transition from Guided Discovery, Cesium flies to approximately **14 km camera height** (WGS84 ellipsoid), only when the existing local camera is outside a 10.5–26 km medium-view band or not in the Texas pilot region. If a previously guided view has the camera displaced by pitch, the system uses the **screen-center globe intersection** (where available) before geographic camera location to retain what the operator was actually viewing. It does **not** reset the camera on routine pan/zoom. When the viewer has no usable Texas location, it uses a publicly configured **Texas pilot map center**, not private user geolocation. Natural zooming remains fully interactive.

**Context boundaries:** Free Explorer can display **slate regional county-border lines** queried from the Census TIGERweb source around the viewed location, without inventing a selected county or matching candidate inventory. They are geographic context; parcel boundaries only display if the corresponding county GIS parcel layer is enabled and the provider covers the map scale. Missing boundary service does not block free browsing.

**Altimeter:** a compact, read-only camera-height badge updates on Cesium camera movement and when a flight ends. It explicitly represents **height above WGS84 ellipsoid**, not AGL, MSL, a parcel elevation, or aircraft altitude. The badge is hidden on the separate Acquisition Board and disposed with the Cesium workspace.

**Map layout:** the compact Property & Location Search now begins at the same top-screen level as the LAND DEVELOPMENT masthead. The workspace navigation moves to a separate row below, followed by the globe action controls. A dedicated flex left rail keeps **Your Land Search** (independently scrollable results) over **Search geography** (compact, independently visible county/radius color key), with bottom padding reserved for Cesium/Esri/Google provider credits. The old right-side geography overlay is eliminated. During Free Explorer, the guided-results panel disappears and the original layer panel is accessible; free regional county-reference lines can retain a small geography legend. Responsive rules preserve the layout on narrower screens.

**Required QA:** use `node --test src/bdp/ui/acquisitionWorkspace.test.mjs src/bdp/map/cameraAltitude.test.mjs src/bdp/map/discoveryMapUi.test.mjs`, full `npm.cmd test`, `npm.cmd run build` and real-browser verification. Try both the skip button and an entirely blank form submission, then a guided form with acreage entered but **no** county (should still reject it), then in-map Browse freely from a tall radius overview and from a close parcel. Expect a district-height free view with a live camera-height readout, no required county, separate rows for search/navigation, and Search Geography directly under Your Land Search. Guided county/radius workflow, existing county sources, property card, acquisition board and original Cesium credits must remain functional. Full browser checks and package tests have not yet been performed in the model environment.


## Step 32 — Header alignment and clean Free Explorer (2026-10-30)

A live customer screenshot revealed that the *Search geography* card appeared on top of the **Map Layers** registry after choosing county-free browsing. The card had been made visible by a successful optional Census county-context response even though the main guided-results panel was already hidden. The map-side county lines were correct; the extra overlay was not.

The Free Explorer now **keeps the actual sourced county context lines on the map** but **never displays the Search geography card** over Map Layers. Both JavaScript lifecycle and profile-scoped CSS enforce that rule. Guided Discovery still stacks *Your Land Search* above *Search geography*, preserving independent scrolling and provider credits.

For the usual wide desktop view (>=1420px), the **Map Explorer / Acquisition Board / Edit criteria / optional Browse freely navigation buttons** move to the **same top horizontal row as Property & Location Search**. The three separate native globe-action buttons occupy the unused space immediately to the **left** of the search bar, while the live camera-height badge sits directly below the right-side navigation. For smaller desktop sizes, the navigation retains a second row to avoid overlapping the centered search; phones use a stacked layout. Original event handlers, dataset meanings, Cesium controls, category layers, and property-intelligence panel are unchanged.

Verification includes fake DOM/Cesium source checks in which a county-free browse displays an actual Census county-reference data source, leaves the Map Layers registry enabled, and hides the geography card. Updated `src/bdp/map/discoveryMapUi.test.mjs` explicitly asserts this. Full Node suite, production bundler and a real-browser screenshot still require local QA.


## Step 33 — 1.3 km Free Explorer parcel reveal and contextual neighborhood list (2026-10-30)

The operator approved the current discovery, map labels and click-to-Property-Intelligence behavior, then asked for: (1) free-map parcels to reveal by **1.3 km camera height** rather than requiring rooftop zoom, (2) a scrollable list of each currently mapped identifiable parcel on the left, without forcing individual clicks for basic context, (3) Property Intelligence horizontally aligned with Your Land Search and stopped above Provider Settings.

**1.3 km threshold:** the existing county layer remains registered through the original guarded DataLayerManager. When an unprofiled Free Explorer stops navigating and the Cesium camera is at or below **1,300 meters above WGS84 ellipsoid** (the same reference as the altimeter), the map queries the actual Census county polygon **containing the viewed geographic point**. Only six currently supported county FIPS IDs can automatically activate a county parcel source. Unknown, ambiguous, unsupported, non-Texas or unavailable county data do not produce a guessed county. An active county layer is refreshed on camera movement using DataLayerManager's existing `refreshLayer` API and the existing bounded county adapter. The source adapter must still pass viewport-area and GIS response-size/completeness checks; **1.3 km is the activation threshold, not a guarantee that a dense neighborhood's source returns complete coverage**. On rising above the threshold, ambient free-browse polygons and the neighborhood list are hidden using a managed refresh. Explicitly selected parcel geometry remains visible during its detail-view flight even if that flight ends above 1.3 km.

**Neighborhood browser:** once the real county parcel layer reports a successfully rendered bounded viewport snapshot, Free Explorer shows **Your Land Search → Nearby [County] County** with exact source parcel IDs, addresses (or parcel-ID fallback), and reported acreage or UNKNOWN for **all distinct identifiable polygons in that loaded response (up to 1,000, the largest current bounded source-render batch limit)**. Each row remains clickable through the existing exact-county parcel lookup; it does **not** treat a CAD observation as land for sale or as eligible for intended use. Complete loaded batches and partial-but-identifiable batches are clearly distinguished; over-limit, failed, disabled, zoomed-out and not-yet-loaded map views are **unknown**, not zero eligible properties. A selected property retains the last neighborhood list while its right-side intelligence opens, with a *previous neighborhood snapshot* disclosure until the map refreshes. The original Map Layers tool remains available via the left panel's **Map layers** action and resumes normal Free Explorer behavior above the threshold.

**Panel alignment:** on the desktop, Property Intelligence now begins at **169 px**, the same vertical edge as Your Land Search, and reserves **84 px at the bottom** so Provider Settings and provider imagery credits remain visible. The property intelligence report continues scrolling inside its own card. Smaller screens use separate safe offsets.

**Validated through source-derived fake-Cesium smoke checks:** county-independent browsing and 1.3 km threshold activation, Census FIPS-derived Travis county selection, exact source parcel lists, leading-zero IDs, clicking and retaining the left list during selection, hiding the ambient list when ascending, and camera listener cleanup. Added formal Node regression tests in `src/bdp/map/freeBrowseParcels.test.mjs`, extended `src/bdp/map/discoveryMapUi.test.mjs` and `src/bdp/parcels/focusedLookup.test.mjs`. **Local full npm tests, Vite build and live Census/county-network integration remain to be verified.** A source over-limit at 1.3 km still requires a smaller viewport rather than fabricating GIS coverage; full countywide inventory and more robust tiled loading remain planned improvements.


## Step 35 — Dense Travis neighborhoods: bounded adaptive GIS tile recovery (2026-10-30)

The latest real-browser screenshot confirmed **Free Explorer successfully identifies Travis County at 1.1 km**, but the live county GIS source refused a single viewport request because it exceeded the provider transfer limit. The UI correctly showed **Not evaluated yet / INCOMPLETE COVERAGE** rather than inventing property outlines or a count. The customer also demonstrated the build succeeding and a separate 13-test run passing. This is a real provider-capacity limitation, not a CSS/panel defect.

The Travis CAD adapter now retries **only a provider-truncated viewport** with spatially subdivided ArcGIS envelope queries. First it requests the original bounded screen region. On an explicit `exceededTransferLimit` or a page above its hard limit, it divides the current geographic rectangle into **four non-overlapping query envelopes**; an overloaded quarter can be divided **once more** into four child envelopes. This is capped at **20 additional sequential GIS requests** plus the first and **1,000 distinct identifiable parcels** per loaded screen (not per county). Duplicate parcel IDs caused by intersecting tile boundaries are deduplicated using the exact county source ID only when their complete geometry agrees. Conflicting geometry, malformed response, hard cap, exhausted tile depth, service errors, stale/aborted requests, or nonidentifiable polygons do not become falsely certified complete results. A final exhausted result retains its **overLimit** status and zero rendered parcels, with the actual tile-attempt count disclosed. When all tiles are complete, normal parcel rendering and **Your Land Search** list receive the same reconciled county-source polygons; omitted parcels with invalid IDs remain an explicit **PARTIAL** coverage warning.

The changes are deliberately isolated to **Travis viewport discovery** and do not change exact parcel/owner searches, the county-search preview, the property intelligence evidence policy, other county adapters, PostGIS, the open-source God’s Eye/Cesium base or original attribution. No more than 1,000 simultaneous map entities/rows are allowed by this pilot strategy, and county GIS service quotas/availability still apply. If a city-block screen contains too many records even after these bounded retries, customers will still see a **reliable UNKNOWN/incomplete state** and can zoom closer or use an exact parcel lookup. This is a safe incremental step toward future indexed PostGIS tiling.

Added source-level tests: `src/bdp/cad/travisViewportTiles.test.mjs` verifies tile geometry, overlapped parcel deduplication, conditional subdivision, strict per-source/data caps, cancellation and malformed result handling. Added integration regression coverage to `src/bdp/cad/travisAdapter.test.mjs` proving a simulated provider-truncated initial query can be recovered from real-format bounded child response features, while still failing closed when every child is truncated.

**Required Windows QA:**
```powershell
git pull --ff-only origin bdp-development
node --test src/bdp/cad/travisViewportTiles.test.mjs src/bdp/cad/travisAdapter.test.mjs src/bdp/parcels/focusedLookup.test.mjs src/bdp/map/freeBrowseParcels.test.mjs src/bdp/map/discoveryMapUi.test.mjs
npm.cmd test
npm.cmd run build
```
Then restart `npm.cmd run dev`, select *Browse map without a search profile*, visit the same Travis neighborhood, and compare at **1.3 km → 1.1 km → lower**. Expect recoverable truncated viewports to display parcel borders and matching source-list rows; hard-cap/exhausted viewports must show an explicit incomplete-coverage warning rather than fabricated parcels. Confirm that clicking one list row opens Property Intelligence on the right without covering Provider Settings and that selecting an exact parcel ID still works. Model-side source inspection does not substitute for live official GIS/provider behavior and the full Windows Node suite.


## Step 36 — Source-bounded central parcel discovery at ~1.3 km (2026-10-31)

Customer screenshots verified the preceding adaptive Travis tiling works at **~705–780 metres** (the camera widget shows **m**, not km) and loads **995 source-parcel polygons with matching left-list records**, but at **1.3 km and 1.1 km** the citywide camera viewport remains above the strict 1,000-parcel map/entity safeguard. Thus the **1.3 km trigger was working**; full-viewport data could not safely be called complete at that higher altitude. Simply increasing the hard entity cap to several thousand risks sluggish Cesium redraws, unnecessary county GIS traffic, and misleading full-map counts.

Step 36 adds an alternative **source-bounded central focus footprint**, *only for automatically activated Free Explorer Travis GIS viewports*. When the full viewport is explicitly provider-capped, it queries the **central half of its width and height (25% of the visible map area)** using a real ArcGIS envelope, and applies the same bounded adaptive 2x2/4x4 tile fetch if that focal envelope is still too dense. The focal query remains subject to **at most 20 extra sequential tile requests** and **1,000 distinct parcel geometries**. If even the focal window cannot be completed, the view stays **NOT EVALUATED/UNKNOWN**. No guessed tract geometry, sale inventory, title/ownership, buildability, or county suitability is introduced.

If the focal GIS query completes, its exact source-backed parcels appear as pickable boundary lines plus the left-side property list **without forcing rooftop zoom**. A **distinct warm-orange geographic outline** marks the query's actual bounds, separating the **mapped center** from the **unsearched rest of the visible screen**. The left side explicitly labels **PARTIAL MAP COVERAGE** and states that the area outside the outline was not searched. Parcel source notes and data-layer status also disclose the central-only coverage; a full viewport is never claimed. The map row list keeps exact source parcel IDs and preliminary GIS caveats. Customers can pan to investigate the next neighborhood. At closer heights where a full viewport query succeeds (as shown in the 705 m screenshot), the system continues displaying **full bounded viewport coverage**, with no orange partial footprint.

This is a performance-conscious intermediate stage, **not a finished tiled parcel streaming system** or a claim that all visible parcels are covered at 1.3 km. In cities with >1,000 identifiable records inside even the central focus, still further zoom or an indexed PostGIS vector-tile backend will be required. County source quotas and latency still apply; other pilot counties' adapters remain unchanged. The original Cesium/God's Eye viewer, property intelligence, acquisition board, RLS, evidence rules and source links are retained.

**Regression testing:** new cases exercise central-footprint bounds, exact ArcGIS fallback URL, source coverage metadata, hard-cap failure semantics, unique non-parcel query-outline identifier, focal partial status in the shared county renderer, and accurate left-panel disclosure. Model-side parser/source simulations passed for a capped full viewport recovering source parcels in a smaller center, its distinct orange footprint, and partial list disclosure. **Full Node tests/build and the live Travis County service remain to be verified locally.**

Suggested local smoke check:
```powershell
git pull --ff-only origin bdp-development
node --test src/bdp/cad/travisAdapter.test.mjs src/bdp/cad/travisViewportTiles.test.mjs src/bdp/parcels/parcelGeojson.test.mjs src/bdp/parcels/focusedLookup.test.mjs src/bdp/map/freeBrowseParcels.test.mjs
npm.cmd test
npm.cmd run build
```
Restart `npm.cmd run dev`, refresh Chrome, and revisit the same Travis area at ~**1.3 km**, then **1.1 km**, then **700 m**. At higher heights expect a **clearly outlined PARTIAL central footprint** with sourced parcel rows when the center is within limits; at ~700 m expect the original complete screen snapshot, with no focal outline. In both cases, parcel click must open the right-side Property Intelligence and preserve Source/UNKNOWN disclaimers. If an entire focal window is still capped, expect the unchanged explicit incomplete coverage message; do not advertise zero matches.


## Step 37 — Progressive parcel cache and neighborhood list navigation (2026-10-31)

The operator's live 1.3 km / 1.1 km / 700 m screenshots confirmed the source-backed **orange central search window** and distinct parcel lists (408, 334 and 183 real GIS source records). The next improvement aims to make the map fluid across consecutive pans without weakening coverage/evidence controls. **This is an initial in-tab cache and source-list interface, not a production vector-tile streaming engine.**

### Progressive GIS windows

- The existing **Travis County Free Explorer only** may retain at most **six** fully identifiable GIS central-query windows for **two minutes**. No client disk, account or shared database persistence is involved; the cache is cleared if the source layer is disabled or destroyed.
- On moving the map, a fresh central query window can be merged with previously sourced windows that intersect the current viewport. Separate orange query-footprint outlines identify what portions were actually queried. Source parcels are deduplicated by their exact county GIS ID, and only actual recorded geometries are used. Records outside the current viewport are not included in the list.
- A near-identical camera position can reuse a recent source window **only when that known, completed source envelope contains the new central query footprint**; a mosaic of adjacent areas is not mistaken for seamless coverage. Cached windows can be at most two minutes old and are explicitly labeled as such.
- At most **1,000 unique polygons** are displayed in the combined viewport. A previously loaded source window is either fully admitted or excluded: the cache never silently chops a known-complete window and represents the chopped portion as covered. Conflicting geometry under one source ID causes that older window to be skipped. Over-limit, truncated, unidentifiable or partially identified responses are never cached as complete.
- When the whole visible viewport is sourced and complete, regular county parcel presentation remains available. When central windows are used, the entire screen is **PARTIAL MAP COVERAGE**; no assessment is inferred outside the orange outlines. Parcel sale, entitlement, ownership/title status and developability remain UNKNOWN absent independent sources.

### Your Land Search: compact source list navigation

Once the real bounded GIS parcel snapshot is available, customers can **search by reported address or parcel ID**, optionally filter on a **minimum or maximum source-reported acreage**, and sort by **street address / acreage ascending / acreage descending**. Counts distinguish **all mapped source parcels** from **the filtered display subset**. Missing or zero source acreage remains UNKNOWN (excluded from numeric acreage filters; sorted last) rather than treated as zero developable acreage. List filters do **not** apply legal, business, asking-price, availability, title, or entitlement clearance, and they do **not** alter underlying map geometry. Property selection continues to use exact existing county/parcel lookup and the Property Intelligence card.

### Required verification

```powershell
git pull --ff-only origin bdp-development
node --test src/bdp/parcels/progressiveParcelCache.test.mjs src/bdp/map/parcelListView.test.mjs src/bdp/parcels/parcelGeojson.test.mjs src/bdp/parcels/focusedLookup.test.mjs src/bdp/map/discoveryMapUi.test.mjs
npm.cmd test
npm.cmd run build
```

Restart `npm.cmd run dev`, refresh Chrome and enter Free Explorer in Travis County. At **1.3 km**, confirm the real source window, property list and filters; pan moderately to a neighboring area while remaining at/under 1.3 km. Where previous windows intersect the current view, they should remain separately outlined alongside newly retrieved windows, subject to the 1,000-record limit. The exact number of orange windows depends on how much their actual source envelopes overlap the current camera view. Pan back into a recent fully queried center and confirm a rapid cached view; after expiry or leaving supported coverage, new records must require a new successful GIS request. Test sorting and acreage range controls, verify that a filtered count does **not** alter the total mapped count or map footprints, and open one parcel's Property Intelligence without losing the results list. Confirm Provider Settings and Cesium credits remain unobstructed.

**Testing status:** new pure Node tests cover TTL, hard source-count and source-window caps, no cross-county reuse, deduplication, UNKNOWN acreage semantics and list order. A map-level UI regression checks that list filters never change mapped source totals. Preliminary source-derived JavaScript parsing/simulations passed, but full Node suite, Vite build, real-browser responsiveness and live county service request volume still require local confirmation. The backend/vector-tile layer, distributed caching, countywide indexing and automated performance profiling remain separate planned stages.


## Step 38 — 2.4 km Free Explorer parcel reveal and adaptive dense-neighborhood recovery (2026-10-31)

The customer verified Step 37’s visual and automated tests but reported that **Travis County free browsing remained NOT EVALUATED until roughly 300 m** in some dense neighborhoods. The requested parcel-reveal altitude has been increased from **1.3 km to 2.4 km** camera height (WGS84 ellipsoid referenced, as shown by the altimeter). This changes the trigger, but **does not relax source-service limits, count constraints or the rule that UNKNOWN does not mean cleared**.

At 2.4 km, a single urban viewport can include far more than 1,000 parcels, and even the former 50%-width/height central query can exceed Travis County’s GIS response caps. The Travis-only Free Explorer adapter now sizes its *source-query* central envelope relative to current camera height (at 2,400 m, ~27% of the view width/height); when the actual county GIS reports a truncated result, it retries successively smaller source envelopes (~19%, ~14% of view dimensions). When necessary it applies the existing capped 20-subquery tile partition to the *smallest* center. At higher camera heights (>1.6 km) it avoids repeatedly requesting the known-overflow full viewport; at lower heights it first tries the full bounded viewport so that complete close-up coverage is still possible. The system never constructs legal parcel boundaries, asserts data for the unqueried region or fabricates eligible/free-for-sale inventory.

The previous **six-window/two-minute progressive cache** now accounts for the true altitude-scaled center during reuse; a window is reusable only when one fully completed source envelope contains the new central query region. If the county service still cannot return a complete bounded area, the app retains an explicit **NOT EVALUATED / UNKNOWN** result and advises panning or zooming closer. We have not removed the GIS provider’s rate/transfer limits or guaranteed every dense neighborhood will load at 2.4 km. Future server-side PostGIS indexing/vector tiling is still needed for reliably complete visible coverage at regional scale.

**Compact navigation:** Free Explorer retains its always-visible source/missing-data coverage banner, but moves the repeated generic legal/financial disclaimers into a keyboard-accessible collapsed **Source limitations and verification** disclosure. This gives the searchable, sortable parcel list more space without hiding the specific PARTIAL MAP COVERAGE or UNKNOWN status.

**Regression verification:** Tests now exercise exact threshold at 2,400 m and hiding at 2,401 m, altitude-sized source envelopes, high-altitude retry success/failure within bounded request budgets, cache reuse only for correctly covered centers, and unchanged manually enabled county-layer behavior. Code parsing and source-derived fake-fetch scenarios passed. Full Node tests, build, live Travis GIS performance and browser layout remain unverified in this environment.

**Local PowerShell QA (existing repository and `bdp-development` branch):**
```powershell
git pull --ff-only origin bdp-development
node --test src/bdp/map/freeBrowseParcels.test.mjs src/bdp/map/discoveryMapUi.test.mjs src/bdp/cad/travisViewportTiles.test.mjs src/bdp/cad/travisAdapter.test.mjs src/bdp/parcels/progressiveParcelCache.test.mjs src/bdp/parcels/focusedLookup.test.mjs
npm.cmd test
npm.cmd run build
```
Stop the current dev server first, then restart `npm.cmd run dev` in its usual PowerShell window and hard-refresh Chrome. Test Free Explorer **without a search county** in the same Travis neighborhood at **2.4 km → 2.2 km → 1.3 km → 700 m**. When the source completes, orange bounding windows and source-only property list entries should appear earlier. Inspect the UI’s actual height units (e.g. **300 m**, not 300 km). Pan to a neighboring area; preserved source windows must be visibly delineated and never imply countywide completeness. Open a property’s right-side intelligence, and confirm the compact source disclosure remains accessible. A service over-limit still displays UNKNOWN rather than a false zero/approval.


## Step 39 — clean parcel-discovery coverage outline (2026-10-31)

The customer's live screenshots now confirm **644 mapped GIS parcels at 2.4 km**, **562 at 1.6 km**, **562 at 1.1 km**, and **352 at 589 m**, alongside a working selected source polygon and the right-hand Property Intelligence panel. These are actual *rendered-source parcel counts in bounded queried GIS neighborhoods*, NOT properties for sale and NOT claims of complete visible-screen coverage.

The remaining visual problem: every overlapping recent GIS source window was independently drawn as a thick orange rectangle, creating distracting orange crossing lines on top of parcels. The renderer now derives the **exact planar union of up to 12 source-query axis-aligned envelopes**, renders only the **exterior perimeter and any interior unsearched holes**, and discards redundant internal seams. Disjoint windows remain disjoint, and tangent-only windows do not become a falsely connected contiguous polygon. The union does **not** change cache coverage logic, fetched parcel IDs, source list counts, GIS requests, recorded source geometry, selected property highlights, or unverified/partial coverage warnings. Orange boundaries are slightly thinner and more translucent. Region outlines remain explicitly *GIS search footprints*, not county borders, survey lines or legal property boundaries.

Unit tests validate single, overlapping, edge-adjacent, nested, disjoint and point-touching query windows, as well as unsearched interior holes and preservation of selectable GeoJSON parcel polygons. Additional deterministic source-derived randomized sampling checked 120 multi-window scenarios against their true geometric union without finding a mismatch. Full Node tests, build and real Cesium rendering must still be verified locally.

**Local QA**
```powershell
git pull --ff-only origin bdp-development
node --test src/bdp/parcels/sourceFootprintUnion.test.mjs src/bdp/parcels/parcelGeojson.test.mjs src/bdp/parcels/progressiveParcelCache.test.mjs src/bdp/parcels/focusedLookup.test.mjs
npm.cmd test
npm.cmd run build
```

Then restart the dev server and use Free Explorer at **2.4 km**, panning across nearby Travis neighborhoods: overlapping source areas should form **clean perimeter outlines instead of six stacked orange boxes**; parcels and orange outlines remain aligned. When coverage windows are separate, both perimeter loops should remain, without bridging unsurveyed areas. Select a property; verify the cyan source parcel highlight, acquisition action, original exact lookup, left source list and evidence caveats still operate.


## Step 39 — Operator acceptance and Step 40 handoff (2026-10-31)

**Operator-verified:** All local tests passed after the clean-source-outline change. Two browser screenshots at approximately **1.1 km camera height** show **345** and **354** source-mapped Travis County parcels respectively, crisp white parcel boundaries, visibly cleaner orange sourced-search perimeters (no busy internal overlap lattice), and the persistent left-side source-results/filter interface. The 354 count includes one property with explicitly **UNKNOWN acreage**; these source observations must not be interpreted as properties for sale or verified legal/buildable opportunities. This is a human local test report, not an independent automated CI run by the assistant. **Step 39 visual acceptance: PASS.**

### Step 40 — Next engineering objective: indexed source-backed geographic coverage

Proceed in independently testable increments. Do **not** bypass today's county source request caps, display-count limits or parcel provenance rules just to fill the map.

1. **Coverage and performance baseline.** Instrument GIS request count, completed source footprint area, cache reuse, response latency, viewport parcel count, Cesium entity count and cancellation behavior. Distinguish real source data, unavailable services and unqueried territory. Provide no sale or suitability claims.
2. **Server-side, source-verifiable parcel index.** Design an append/reconcile ingestion workflow for county-authorized parcel geometries into existing PostgreSQL/PostGIS infrastructure, using county + immutable source parcel IDs, source/version/retrieval timestamps, source license terms and invalidation. Unknown or obsolete data remains marked and is never silently considered current. Preserve security/session boundaries and existing RLS.
3. **Bounded geographic page/tile API.** Expose an indexed geographic query with stable cursor or tile IDs, backpressure, appropriate hard limits and honest per-tile completeness/coverage states. An incomplete tile never certifies the map outside or inside its unreturned records. Only use data for which provider rights and distribution permit the intended operation.
4. **Cesium incremental rendering.** Replace full-layer swaps with visibility-scoped incremental parcel updates, source record deduplication and eviction. Prioritize selected parcel/card continuity and a controlled geometry/CPU/memory budget; keep the proven 2.4 km free-browse experience as a regression baseline.
5. **User navigation and acquisition workflow.** Keep the concise search/filter panel, avoid UI overlap, preserve selection when panning and require source-backed evidence for every deal-screen metric or profile match.

No Step 40 infrastructure is claimed implemented by this acceptance note. A scoped implementation proposal and explicit data-provider constraints should precede introducing a new persistent ingestion endpoint.
