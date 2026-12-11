import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3 } from 'cesium';
import {
  beginParcelView,
  ownsParcelView,
  endParcelView,
} from './parcelReturnView.js';

test('switching properties retains the first camera position and orientation and restores once on deselect', () => {
  const returned = [];
  const viewer = {
    camera: {
      positionWC: new Cartesian3(1, 2, 3),
      directionWC: new Cartesian3(0, 0, -1),
      upWC: new Cartesian3(0, 1, 0),
      cancelFlight() {},
      flyTo(view) {
        returned.push(view);
      },
    },
    scene: { requestRender() {} },
  };
  const a = {
      hideCard() {
        endParcelView(viewer, a);
      },
    },
    b = {
      hideCard() {
        endParcelView(viewer, b);
      },
    };
  beginParcelView(viewer, a);
  viewer.camera.positionWC.x = 350;
  viewer.camera.upWC.y = 0.8;
  beginParcelView(viewer, b);
  assert.equal(ownsParcelView(viewer, a), false);
  endParcelView(viewer, a, true);
  assert.equal(returned.length, 0);
  endParcelView(viewer, b, true);
  endParcelView(viewer, b, true);
  assert.equal(returned.length, 1);
  assert.equal(returned[0].destination.x, 1);
  assert.equal(returned[0].orientation.up.y, 1);
  beginParcelView(viewer, a);
  endParcelView(viewer, a, true);
  assert.equal(
    returned[1].destination.x,
    1,
    'reselecting during the return keeps the same overview',
  );
  returned[1].complete();
  beginParcelView(viewer, b);
  endParcelView(viewer, b);
  assert.equal(returned.length, 2);
});
