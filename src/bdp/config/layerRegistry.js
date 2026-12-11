export const BDP_LAYER_STATE_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'bdp-bexar-parcels',
    token: 'p',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-travis-parcels',
    token: '3',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-williamson-parcels',
    token: '4',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-hays-parcels',
    token: '5',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-dallas-parcels',
    token: '6',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-harris-parcels',
    token: '7',
    disposition: 'enabled-only',
  }),
  Object.freeze({ id: 'bdp-el-paso-parcels', token: '8', disposition: 'enabled-only' }),
  Object.freeze({ id: 'bdp-brewster-parcels', token: '9', disposition: 'enabled-only' }),
  Object.freeze({
    id: 'bdp-fema-flood',
    token: 'h',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-rrc-energy',
    token: 'j',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-nwi-wetlands',
    token: 'k',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-ssurgo-soils',
    token: 'l',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-epa-cleanups',
    token: 'n',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-txdot-traffic',
    token: 'o',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-utilities-infrastructure',
    token: 'v',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-tceq-water-rights',
    token: 'y',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-tceq-msw',
    token: 'z',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-thc-cemeteries',
    token: '1',
    disposition: 'enabled-only',
  }),
  Object.freeze({
    id: 'bdp-san-antonio-entitlement',
    token: '2',
    disposition: 'enabled-only',
  }),
]);

/**
 * Extend the upstream God's Eye View production registry without modifying the
 * upstream share-link codec yet. BDP layer persistence will move into its own
 * workspace/state system as the land-intelligence product grows statewide.
 */
export function extendLayerStateRegistry(upstreamRegistry) {
  return Object.freeze([
    ...upstreamRegistry,
    ...BDP_LAYER_STATE_REGISTRY,
  ]);
}
