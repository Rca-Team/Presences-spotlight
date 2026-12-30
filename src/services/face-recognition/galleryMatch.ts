/**
 * Pure gallery matching for face-api.js 128-D descriptors.
 *
 * Euclidean only — descriptors are not L2-normalised, so cosine distance is
 * not comparable. Thresholds stay strict; this module never loosens a reject.
 */

export interface GalleryPerson {
  userId: string;
  name: string;
  descriptors: Float32Array[];
  averagedDescriptor: Float32Array;
}

export interface RankedMatch {
  userId: string;
  name: string;
  distance: number;
}

export interface GalleryMatch {
  userId: string;
  name: string;
  distance: number;
  confidence: number;
}

export interface MatchOptions {
  matchThreshold: number;
  /** Reject when best/second > this ratio for a different person. */
  ambiguityRatio?: number;
  /** Optional owner-id shortlist. Caller must full-scan if this misses. */
  candidateIds?: Iterable<string> | null;
}

export function euclideanDistance(a: Float32Array, b: Float32Array): number {
  if (!a || !b || a.length !== b.length) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export function distanceToConfidence(distance: number, threshold: number): number {
  const x = (threshold - distance) / 0.12;
  return 1 / (1 + Math.exp(-x));
}

/** Minimum Euclidean distance to a person's centroid and every stored sample. */
export function bestPersonDistance(query: Float32Array, person: GalleryPerson): number {
  let best = euclideanDistance(query, person.averagedDescriptor);
  for (const sample of person.descriptors) {
    if (sample.length !== query.length) continue;
    const dist = euclideanDistance(query, sample);
    if (dist < best) best = dist;
  }
  return best;
}

function namesEqual(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function rankGallery(
  query: Float32Array,
  people: GalleryPerson[],
  candidateIds?: Iterable<string> | null,
): RankedMatch[] {
  const allow = candidateIds ? new Set(candidateIds) : null;
  const ranked: RankedMatch[] = [];

  for (const person of people) {
    if (allow && !allow.has(person.userId)) continue;
    const distance = bestPersonDistance(query, person);
    if (!Number.isFinite(distance)) continue;
    ranked.push({ userId: person.userId, name: person.name, distance });
  }

  ranked.sort((a, b) => a.distance - b.distance);
  return ranked;
}

/**
 * Strict match: closest person under threshold, with look-alike rejection.
 * Returns null on miss or ambiguity — never a guessed identity.
 */
export function matchAgainstGallery(
  query: Float32Array,
  people: GalleryPerson[],
  options: MatchOptions,
): { match: GalleryMatch | null; ranked: RankedMatch[]; ambiguous: boolean } {
  const ranked = rankGallery(query, people, options.candidateIds);
  const best = ranked[0];
  if (!best || best.distance > options.matchThreshold) {
    return { match: null, ranked, ambiguous: false };
  }

  const ratioLimit = options.ambiguityRatio ?? 0.8;
  const second = ranked.find(
    (row) => row.userId !== best.userId && !namesEqual(row.name, best.name),
  );
  if (second && second.distance > 0 && best.distance / second.distance > ratioLimit) {
    return { match: null, ranked, ambiguous: true };
  }

  return {
    match: {
      userId: best.userId,
      name: best.name,
      distance: best.distance,
      confidence: distanceToConfidence(best.distance, options.matchThreshold),
    },
    ranked,
    ambiguous: false,
  };
}
