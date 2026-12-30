import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { estimatePitch, estimateYaw } from './FaceQualityGate.ts';

function landmarks(overrides: Record<number, { x: number; y: number }> = {}) {
  const pts = Array.from({ length: 68 }, (_, i) => ({ x: 50 + (i % 10), y: 50 + Math.floor(i / 10) }));
  // Frontal defaults: eyes level, nose centered, chin below.
  for (let i = 36; i <= 41; i++) pts[i] = { x: 40, y: 40 };
  for (let i = 42; i <= 47; i++) pts[i] = { x: 70, y: 40 };
  pts[30] = { x: 55, y: 58 };
  pts[8] = { x: 55, y: 90 };
  pts[36] = { x: 36, y: 40 };
  pts[45] = { x: 74, y: 40 };
  for (const [idx, pt] of Object.entries(overrides)) pts[Number(idx)] = pt;
  return pts;
}

describe('estimateYaw', () => {
  it('is near zero for a frontal face', () => {
    assert.ok(estimateYaw(landmarks()) < 8);
  });

  it('increases when the nose sits closer to one eye', () => {
    const turned = landmarks({ 30: { x: 40, y: 58 } });
    assert.ok(estimateYaw(turned) > estimateYaw(landmarks()));
  });
});

describe('estimatePitch', () => {
  it('stays low for a typical webcam frontal pose', () => {
    assert.ok(estimatePitch(landmarks()) < 12);
  });
});
