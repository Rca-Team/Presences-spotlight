import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fitCropSize, paddedFaceCrop } from './cropGeometry.ts';

describe('paddedFaceCrop', () => {
  it('pads the box and clamps to the video frame', () => {
    const crop = paddedFaceCrop({ x: 10, y: 10, width: 100, height: 120 }, 640, 480, 0.28);
    assert.ok(crop);
    assert.equal(crop?.sx, 0);
    assert.ok((crop?.sw ?? 0) > 100);
    assert.ok((crop?.sh ?? 0) > 120);
  });

  it('rejects crops that are too small to embed', () => {
    assert.equal(paddedFaceCrop({ x: 0, y: 0, width: 20, height: 20 }, 640, 480), null);
  });
});

describe('fitCropSize', () => {
  it('preserves aspect ratio instead of stretching to a square', () => {
    const fitted = fitCropSize(180, 240, 224);
    assert.equal(fitted.height, 224);
    assert.equal(fitted.width, 168);
    assert.ok(Math.abs(fitted.width / fitted.height - 180 / 240) < 0.01);
  });

  it('does not upscale a crop that already fits', () => {
    assert.deepEqual(fitCropSize(120, 90, 224), { width: 120, height: 90 });
  });
});
