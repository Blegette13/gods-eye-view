import { Cartesian3 } from 'cesium';

const active = new WeakMap();
const returning = new WeakMap();

// All county layers share the camera. Switching parcels keeps the first overview.
export function beginParcelView(viewer, layer) {
  const previous = active.get(viewer);
  if (previous?.layer === layer) return;
  const camera = viewer.camera;
  const flight = returning.get(viewer);
  if (flight) camera.cancelFlight();
  const overview =
    previous?.overview ??
    flight?.overview ??
    (camera?.positionWC && {
      destination: Cartesian3.clone(camera.positionWC),
      orientation: {
        direction: Cartesian3.clone(camera.directionWC),
        up: Cartesian3.clone(camera.upWC),
      },
    });
  active.set(viewer, { layer, overview });
  previous?.layer.hideCard();
}

export function ownsParcelView(viewer, layer) {
  return active.get(viewer)?.layer === layer;
}

export function endParcelView(viewer, layer, restore = false) {
  const selection = active.get(viewer);
  if (selection?.layer !== layer) return;
  active.delete(viewer);
  if (restore && selection.overview) {
    viewer.camera.cancelFlight();
    returning.set(viewer, selection);
    const finish = () => {
      if (returning.get(viewer) === selection) returning.delete(viewer);
    };
    viewer.camera.flyTo({
      ...selection.overview,
      duration: 0.85,
      complete: finish,
      cancel: finish,
    });
    viewer.scene.requestRender();
  }
}

export function cancelParcelReturn(viewer) {
  if (returning.has(viewer)) {
    returning.delete(viewer);
    viewer.camera.cancelFlight();
  }
}
