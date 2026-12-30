import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFaceTracker, iou } from './FaceTrackerService.ts';

describe('iou', () => {
  it('returns 1 for identical boxes and 0 for disjoint boxes', () => {
    const a = { x: 0, y: 0, width: 10, height: 10 };
    assert.equal(iou(a, a), 1);
    assert.equal(iou(a, { x: 40, y: 40, width: 10, height: 10 }), 0);
  });
});

describe('createFaceTracker', () => {
  it('keeps a stable id while a face stays in view', () => {
    const tracker = createFaceTracker();
    const first = tracker.update([{ x: 10, y: 10, width: 80, height: 80 }], 1000);
    const second = tracker.update([{ x: 14, y: 12, width: 80, height: 80 }], 1100);
    assert.equal(first[0].id, second[0].id);
    assert.equal(second[0].hits, 2);
  });

  it('does not keep re-queueing a verified identity every detection pass', () => {
    const tracker = createFaceTracker({ identityTtlMs: 3500 });
    tracker.update([{ x: 10, y: 10, width: 80, height: 80 }], 1000);
    const id = tracker.getTracks()[0].id;
    tracker.assignIdentity(id, {
      userId: 'alice',
      name: 'Alice',
      confidence: 0.92,
      recognizedAt: 1000,
      verified: true,
    });
    tracker.update([{ x: 12, y: 11, width: 80, height: 80 }], 1600);
    assert.equal(tracker.pendingRecognition().length, 0);
  });

  it('retries a face after failed recognition attempts cool down', () => {
    const tracker = createFaceTracker({ maxFailedAttempts: 3 });
    tracker.update([{ x: 10, y: 10, width: 80, height: 80 }], 1000);
    const id = tracker.getTracks()[0].id;

    tracker.assignIdentity(id, null, 1000);
    tracker.assignIdentity(id, null, 1100);
    tracker.assignIdentity(id, null, 1200);
    assert.equal(tracker.pendingRecognition(1, 1300).length, 0);

    tracker.update([{ x: 11, y: 10, width: 80, height: 80 }], 2200);
    const pending = tracker.pendingRecognition(1, 2200);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, id);
  });
});
