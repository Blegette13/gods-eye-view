import * as Cesium from 'cesium';
import {
  beginParcelView,
  endParcelView,
  ownsParcelView,
} from './parcelReturnView.js';
import { countyEnvelope } from './discoveryGeography.js';

export function mountCountyRecordBoundary(viewer) {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'ldos-record-boundary-return';
  control.hidden = true;
  document.body.append(control);
  let source = null;
  let generation = 0;
  const layer = { hideCard: () => clear(false) };
  function clear(restore) {
    generation++;
    if (source) viewer.dataSources.remove(source, true);
    source = null;
    control.hidden = true;
    endParcelView(viewer, layer, restore);
    viewer.scene.requestRender?.();
  }
  const dismiss = () => clear(true);
  const reset = () => clear(false);
  const escape = (event) => {
    if (
      !control.hidden &&
      event.key === 'Escape' &&
      document.body.dataset.landView !== 'acquisitions'
    )
      dismiss();
  };
  async function show({ detail: entry }) {
    const geometry = entry?.countyRecord?.geometry;
    if (!geometry) return;
    const token = ++generation;
    try {
      const shape = await Cesium.GeoJsonDataSource.load(
        { type: 'Feature', properties: {}, geometry },
        {
          clampToGround: true,
          stroke: Cesium.Color.fromCssColorString('#ffbd65'),
          fill: Cesium.Color.fromCssColorString('#ffbd65').withAlpha(0.38),
          strokeWidth: 3,
        },
      );
      if (token !== generation) return;
      await viewer.dataSources.add(shape);
      if (token !== generation) {
        viewer.dataSources.remove(shape, true);
        return;
      }
      beginParcelView(viewer, layer);
      if (source) viewer.dataSources.remove(source, true);
      source = shape;
      const b = countyEnvelope({ geometry });
      const pad = Math.max(
        0.001,
        (b.east - b.west) * 0.15,
        (b.north - b.south) * 0.15,
      );
      viewer.camera.flyTo({
        destination: Cesium.Rectangle.fromDegrees(
          b.west - pad,
          b.south - pad,
          b.east + pad,
          b.north + pad,
        ),
        duration: 0.9,
      });
      control.textContent =
        entry.county +
        ' · ' +
        entry.parcelId +
        ' · Supplied boundary · Return to aerial view';
      control.hidden = false;
      viewer.scene.requestRender?.();
    } catch {
      if (token !== generation) return;
      clear(true);
      control.textContent = 'Boundary could not be drawn · Dismiss';
      control.hidden = false;
    }
  }
  control.addEventListener('click', dismiss);
  window.addEventListener('land:record-boundary', show);
  window.addEventListener('land:parcel-clear', dismiss);
  window.addEventListener('land:discovery-county-changed', reset);
  window.addEventListener('keydown', escape);
  return {
    onMapClick(entity) {
      if (
        !control.hidden &&
        ownsParcelView(viewer, layer) &&
        !entity?.properties?.bdpParcelId &&
        !String(entity?.id).startsWith('ldos-candidate:')
      )
        dismiss();
    },
    destroy() {
      reset();
      window.removeEventListener('land:record-boundary', show);
      window.removeEventListener('land:parcel-clear', dismiss);
      window.removeEventListener('land:discovery-county-changed', reset);
      window.removeEventListener('keydown', escape);
      control.remove();
    },
  };
}
