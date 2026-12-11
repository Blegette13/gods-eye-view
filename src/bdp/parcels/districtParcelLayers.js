import { createCountyParcelLayer } from './bexarParcelLayer.js';
import {
  brewsterCadAdapter,
  elPasoCadAdapter,
} from '../cad/districtParcelMaps.js';

function parcelLayer(adapter) {
  return createCountyParcelLayer({
    adapter,
    id: 'bdp-' + adapter.county.toLowerCase().replaceAll(' ', '-') + '-parcels',
    name: 'BDP · ' + adapter.county + ' Parcels',
    source: adapter.source,
  });
}
export const brewsterParcelLayer = parcelLayer(brewsterCadAdapter);
export const elPasoParcelLayer = parcelLayer(elPasoCadAdapter);
