import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bestPersonDistance,
  euclideanDistance,
  matchAgainstGallery,
  type GalleryPerson,
} from './galleryMatch.ts';

function vec(seed: number, dim = 128): Float32Array {
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    out[i] = Math.sin(seed * 12.9898 + i * 0.173) * 0.08;
  }
  // Unique spike so different seeds stay far apart in Euclidean space.
  out[Math.abs(seed) % dim] += 1.25;
  out[(Math.abs(seed) * 7 + 3) % dim] -= 0.85;
  return out;
}

function jitter(base: Float32Array, amount: number): Float32Array {
  const out = new Float32Array(base.length);
  for (let i = 0; i < base.length; i++) out[i] = base[i] + amount;
  return out;
}

function person(userId: string, name: string, descriptor: Float32Array): GalleryPerson {
  return {
    userId,
    name,
    descriptors: [descriptor],
    averagedDescriptor: descriptor,
  };
}

describe('euclideanDistance', () => {
  it('returns 0 for identical vectors and Infinity for length mismatch', () => {
    const a = vec(1);
    assert.equal(euclideanDistance(a, a), 0);
    assert.equal(euclideanDistance(a, vec(1, 64)), Number.POSITIVE_INFINITY);
  });
});

describe('matchAgainstGallery', () => {
  const alice = vec(1);
  const bob = vec(2);
  const gallery = [person('alice', 'Alice', alice), person('bob', 'Bob', bob)];

  it('accepts a close same-person probe under the strict threshold', () => {
    const probe = jitter(alice, 0.01);
    const { match, ambiguous } = matchAgainstGallery(probe, gallery, {
      matchThreshold: 0.41,
      ambiguityRatio: 0.8,
    });
    assert.equal(ambiguous, false);
    assert.ok(match);
    assert.equal(match?.userId, 'alice');
    assert.ok((match?.distance ?? 1) < 0.41);
  });

  it('rejects a probe that is farther than the threshold', () => {
    const stranger = vec(99);
    const { match } = matchAgainstGallery(stranger, gallery, { matchThreshold: 0.41 });
    assert.equal(match, null);
  });

  it('rejects look-alike ambiguity instead of guessing', () => {
    const twinA = vec(3);
    const twinB = jitter(twinA, 0.002);
    const twins = [person('a', 'Twin A', twinA), person('b', 'Twin B', twinB)];
    const probe = jitter(twinA, 0.001);
    const { match, ambiguous } = matchAgainstGallery(probe, twins, {
      matchThreshold: 0.41,
      ambiguityRatio: 0.8,
    });
    assert.equal(ambiguous, true);
    assert.equal(match, null);
  });

  it('does not treat a shortlist miss as a final reject when the true owner was omitted', () => {
    const probe = jitter(alice, 0.01);
    const shortlist = matchAgainstGallery(probe, gallery, {
      matchThreshold: 0.41,
      candidateIds: ['bob'],
    });
    assert.equal(shortlist.match, null);

    const full = matchAgainstGallery(probe, gallery, { matchThreshold: 0.41 });
    assert.equal(full.match?.userId, 'alice');
  });

  it('uses the closest stored sample, not only the centroid', () => {
    const sample = jitter(alice, 0.05);
    const entry: GalleryPerson = {
      userId: 'alice',
      name: 'Alice',
      descriptors: [sample],
      averagedDescriptor: jitter(alice, 0.2),
    };
    const dist = bestPersonDistance(sample, entry);
    assert.ok(dist < 1e-6);
  });
});

describe('gallery match throughput', () => {
  it('full-scans a 400-student gallery quickly enough for live recognition', () => {
    const gallery: GalleryPerson[] = [];
    for (let i = 0; i < 400; i++) {
      const centroid = vec(i + 10);
      gallery.push({
        userId: `u${i}`,
        name: `Student ${i}`,
        averagedDescriptor: centroid,
        descriptors: [centroid, jitter(centroid, 0.01), jitter(centroid, -0.008)],
      });
    }
    const probe = jitter(gallery[17].averagedDescriptor, 0.005);

    const t0 = performance.now();
    let last = matchAgainstGallery(probe, gallery, { matchThreshold: 0.41, ambiguityRatio: 0.8 });
    for (let n = 0; n < 40; n++) {
      last = matchAgainstGallery(probe, gallery, { matchThreshold: 0.41, ambiguityRatio: 0.8 });
    }
    const elapsed = performance.now() - t0;
    const perMatch = elapsed / 41;

    assert.equal(last.match?.userId, 'u17');
    // Soft ceiling: matching must stay well under a camera frame budget.
    assert.ok(perMatch < 25, `expected <25ms per 400-person match, got ${perMatch.toFixed(2)}ms`);
    console.log(`gallery match: ${perMatch.toFixed(3)} ms/probe over 400 people × 4 vectors`);
  });
});
