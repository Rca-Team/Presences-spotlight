/**
 * RealtimeRecognitionEngine
 *
 * 3-thread architecture with temporal hold verification and session-level
 * deduplication.
 *
 *  1. Thread 1 (Capture loop)  — rAF at display rate, only gates detection.
 *  2. Thread 2 (detectPass)    — Throttled TinyFaceDetector on a downscaled
 *     frame. Updates the IoU tracker and queues NEW / unverified faces.
 *  3. Thread 3 (pumpQueue → recognizeTrack) — Bounded concurrency. Each job
 *     crops at full resolution with padding, preserving aspect ratio, then
 *     runs SSD+landmarks+descriptor and a strict Euclidean gallery match.
 *
 * Accuracy rules:
 *  • Detection stays separate from recognition.
 *  • Each face is recognised on its own crop canvas (no pixel bleed).
 *  • A short hold requires two consistent matches before attendance fires.
 *  • Ambiguous or low-quality frames are rejected; the student can retry.
 */

import * as faceapi from 'face-api.js';
import { loadModels, areModelsLoaded } from './ModelService';
import { loadNet } from './NetLoaderService';
import { getAllTrainedDescriptors } from './ProgressiveTrainingService';
import { buildVectorIndex, getVectorIndexStats } from './VectorIndexService';
import { createFaceTracker, type FaceTrack, type Box } from './FaceTrackerService';
import { embedFaceOnnx, initializeOnnxEmbedder, isOnnxEmbedderReady } from './OnnxEmbeddingService';
import { recordAttendance } from './RecognitionService';
import { analyzeCanvasTexture, estimateYaw, estimatePitch } from './FaceQualityGate';
import { matchAgainstGallery, type GalleryPerson } from './galleryMatch';
import { fitCropSize, paddedFaceCrop } from './cropGeometry';

export interface EngineOptions {
  /** Recognition/detection passes per second (camera preview stays full fps) */
  detectFps?: number;
  /** Max width of the downscaled detection frame */
  detectionWidth?: number;
  /** TinyFaceDetector input dimension (e.g. 320 for sub-50ms instant detection) */
  inputSize?: number;
  /** Euclidean match threshold (face-api descriptors) */
  matchThreshold?: number;
  /** Candidates pulled from the vector index before exact re-scoring */
  shortlist?: number;
  /** Concurrent embedding jobs */
  maxConcurrentJobs?: number;
  /** How long a track keeps its identity before re-verifying (ms) */
  identityTtlMs?: number;
  /** Detection passes a track may be missing before it is dropped */
  maxMissed?: number;
  /** Required continuous hold duration before confirming identity (ms) */
  requiredHoldMs?: number;
  /** Called on every detection pass with the current tracks */
  onTracks?: (tracks: FaceTrack[]) => void;
  /** Called once per newly identified person */
  onIdentified?: (result: IdentifiedFace) => void;
  /**
   * Optional persistence handler. When provided the engine calls it once per
   * verified person; the camera loop never waits for the network.
   */
  markAttendance?: (result: IdentifiedFace) => Promise<void>;
  /** Called with latency/throughput telemetry */
  onStats?: (stats: EngineStats) => void;
}

export interface IdentifiedFace {
  trackId: number;
  userId: string;
  name: string;
  confidence: number;
  distance: number;
  box: Box;
  descriptor: Float32Array;
}

export interface EngineStats {
  detectFps: number;
  detectMs: number;
  embedMs: number;
  matchMs: number;
  tracked: number;
  identified: number;
  galleryPeople: number;
  indexedVectors: number;
  queueDepth: number;
  skippedFrames: number;
}

type GalleryEntry = {
  descriptors: Float32Array[];
  averagedDescriptor: Float32Array;
  userName: string;
  sampleCount: number;
  studentId?: string;
  userId?: string;
};

let gallery: Map<string, GalleryEntry> = new Map();
let galleryLoadedAt = 0;
let gallerySignature = '';
const GALLERY_TTL_MS = 120_000;

const cropCanvasPool: HTMLCanvasElement[] = [];

function acquireCropCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = cropCanvasPool.pop() ?? document.createElement('canvas');
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  return canvas;
}

function releaseCropCanvas(canvas: HTMLCanvasElement) {
  if (cropCanvasPool.length < 8) {
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    cropCanvasPool.push(canvas);
  }
}

function galleryPeople(): GalleryPerson[] {
  const people: GalleryPerson[] = [];
  for (const [userId, entry] of gallery.entries()) {
    if (!entry) continue;
    people.push({
      userId: (entry as GalleryEntry).userId || userId,
      name: entry.userName,
      descriptors: entry.descriptors,
      averagedDescriptor: entry.averagedDescriptor,
    });
  }
  return people;
}

/** Load the gallery and (re)build the vector index. Safe to call repeatedly. */
export async function ensureGalleryIndex(force = false): Promise<void> {
  if (!force && gallery.size > 0 && Date.now() - galleryLoadedAt < GALLERY_TTL_MS) return;

  const trained = (await getAllTrainedDescriptors()) as unknown as Map<string, GalleryEntry>;
  gallery = trained;
  galleryLoadedAt = Date.now();

  const vectors: Array<{ ownerId: string; vector: Float32Array }> = [];
  let samples = 0;
  for (const [userId, entry] of trained) {
    vectors.push({ ownerId: userId, vector: entry.averagedDescriptor });
    for (const d of entry.descriptors) {
      vectors.push({ ownerId: userId, vector: d });
      samples++;
    }
  }
  gallerySignature = `${trained.size}:${samples}:${galleryLoadedAt}`;
  buildVectorIndex(vectors, gallerySignature);
}

/**
 * Match a descriptor against the gallery using minimum sample distance.
 *
 * Scores every registered person so the look-alike runner-up cannot be hidden
 * by an approximate shortlist. Ambiguous matches are rejected.
 */
export async function matchDescriptorIndexed(
  descriptor: Float32Array,
  matchThreshold = 0.41,
  _shortlist = 64,
): Promise<{ userId: string; name: string; distance: number; confidence: number } | null> {
  await ensureGalleryIndex();
  if (gallery.size === 0) return null;

  const result = matchAgainstGallery(descriptor, galleryPeople(), {
    matchThreshold,
    ambiguityRatio: 0.8,
  });

  if (result.ambiguous) {
    const best = result.ranked[0];
    const second = result.ranked.find(
      (row) => row.userId !== best?.userId && row.name.trim().toLowerCase() !== best?.name.trim().toLowerCase(),
    );
    if (best && second) {
      console.log(
        `Rejecting ambiguous match: best=${best.name} (${best.distance.toFixed(3)}) ` +
          `vs second=${second.name} (${second.distance.toFixed(3)})`,
      );
    }
    return null;
  }

  return result.match;
}

// ─── engine ──────────────────────────────────────────────────────────────────

export interface RecognitionEngine {
  start: () => void;
  stop: () => void;
  isRunning: () => boolean;
  getTracks: () => FaceTrack[];
  refreshGallery: () => Promise<void>;
  getStats: () => EngineStats;
}

export function createRecognitionEngine(
  getVideo: () => HTMLVideoElement | null,
  options: EngineOptions = {},
): RecognitionEngine {
  const detectFps = options.detectFps ?? 12;
  const detectionWidth = options.detectionWidth ?? 480;
  const matchThreshold = options.matchThreshold ?? 0.41;
  const shortlist = options.shortlist ?? 16;
  const maxConcurrentJobs = options.maxConcurrentJobs ?? 2;
  const baseRequiredHoldMs = options.requiredHoldMs ?? 280;

  const tracker = createFaceTracker({
    identityTtlMs: options.identityTtlMs ?? 3500,
    maxMissed: options.maxMissed ?? 4,
  });
  const detectCanvas = document.createElement('canvas');

  let running = false;
  let modelsReady = false;
  let generation = 0;
  let rafId: number | null = null;
  let detecting = false;
  let lastDetectAt = 0;
  let detectCount = 0;
  let detectWindowStart = 0;
  let activeJobs = 0;
  let queue: number[] = [];
  /** trackId → userId that was last handed to markAttendance for that track */
  const markedByTrack = new Map<number, string>();
  /** Session-wide set of marked userIds and names to prevent cross-track duplicates */
  const markedIdentities = new Set<string>();

  const stats: EngineStats = {
    detectFps: 0,
    detectMs: 0,
    embedMs: 0,
    matchMs: 0,
    tracked: 0,
    identified: 0,
    galleryPeople: 0,
    indexedVectors: 0,
    queueDepth: 0,
    skippedFrames: 0,
  };

  function publishStats() {
    const idx = getVectorIndexStats();
    stats.galleryPeople = gallery.size;
    stats.indexedVectors = idx.vectors;
    stats.queueDepth = queue.length + activeJobs;
    options.onStats?.({ ...stats });
  }

  function isCurrent(gen: number) {
    return running && generation === gen;
  }

  // ─── Thread 2: FAST detection only ─────────────────────────────────────────
  async function detectPass(video: HTMLVideoElement, gen: number) {
    const t0 = performance.now();
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;

    const scale = Math.min(1, detectionWidth / vw);
    const targetW = Math.round(vw * scale);
    const targetH = Math.round(vh * scale);
    if (detectCanvas.width !== targetW || detectCanvas.height !== targetH) {
      detectCanvas.width = targetW;
      detectCanvas.height = targetH;
    }
    const ctx = detectCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, targetW, targetH);

    const detections = await faceapi.detectAllFaces(
      detectCanvas,
      new faceapi.TinyFaceDetectorOptions({ inputSize: options.inputSize ?? 320, scoreThreshold: 0.5 }),
    );
    if (!isCurrent(gen)) return;

    const boxes: Box[] = detections.map(d => ({
      x: d.box.x / scale,
      y: d.box.y / scale,
      width: d.box.width / scale,
      height: d.box.height / scale,
    }));

    const tracks = tracker.update(boxes);
    stats.detectMs = performance.now() - t0;
    stats.tracked = tracks.length;
    stats.identified = markedByTrack.size;

    detectCount++;
    const nowMs = performance.now();
    if (!detectWindowStart) detectWindowStart = nowMs;
    if (nowMs - detectWindowStart >= 1000) {
      stats.detectFps = Math.round((detectCount * 1000) / (nowMs - detectWindowStart));
      detectCount = 0;
      detectWindowStart = nowMs;
    }

    if (markedByTrack.size > 0) {
      const live = new Set(tracks.map(t => t.id));
      for (const id of markedByTrack.keys()) if (!live.has(id)) markedByTrack.delete(id);
    }

    options.onTracks?.(tracks.filter(t => t.missed === 0));

    for (const t of tracker.pendingRecognition()) {
      if (!queue.includes(t.id)) queue.push(t.id);
    }
    void pumpQueue(video, gen);
    publishStats();
  }

  // ─── Thread 3: bounded concurrency recognition ────────────────────────────
  async function pumpQueue(video: HTMLVideoElement, gen: number) {
    while (isCurrent(gen) && activeJobs < maxConcurrentJobs && queue.length > 0) {
      const trackId = queue.shift()!;
      const track = tracker.getTracks().find(t => t.id === trackId);
      if (!track || (track.identity?.verified && markedByTrack.has(track.id))) continue;
      activeJobs++;
      tracker.markPending(trackId, true);
      void recognizeTrack(video, track, gen).finally(() => {
        activeJobs--;
        tracker.markPending(trackId, false);
        if (isCurrent(gen) && queue.length > 0) void pumpQueue(video, gen);
      });
    }
  }

  // ─── Per-track recognition: full-res crop → embed → match → hold ──────────
  async function recognizeTrack(video: HTMLVideoElement, track: FaceTrack, gen: number) {
    let cropCanvas: HTMLCanvasElement | null = null;
    try {
      const crop = paddedFaceCrop(track.box, video.videoWidth, video.videoHeight, 0.28);
      if (!crop) {
        tracker.assignIdentity(track.id, null);
        return;
      }

      const fitted = fitCropSize(crop.sw, crop.sh, 224);
      cropCanvas = acquireCropCanvas(fitted.width, fitted.height);
      const cctx = cropCanvas.getContext('2d');
      if (!cctx) return;
      cctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, fitted.width, fitted.height);

      const tEmbed = performance.now();

      let onnxEmbedding: Float32Array | null = null;
      if (getVectorIndexStats().dimension === 512 && isOnnxEmbedderReady()) {
        onnxEmbedding = await embedFaceOnnx(cropCanvas);
      }

      const det = onnxEmbedding
        ? ({ descriptor: onnxEmbedding, landmarks: null } as {
            descriptor: Float32Array;
            landmarks: any;
          })
        : await faceapi
            .detectSingleFace(
              cropCanvas,
              new faceapi.SsdMobilenetv1Options({ minConfidence: 0.4 }),
            )
            .withFaceLandmarks()
            .withFaceDescriptor();
      stats.embedMs = performance.now() - tEmbed;

      if (!isCurrent(gen)) return;

      if (!det) {
        tracker.assignIdentity(track.id, null);
        return;
      }

      if (det.landmarks?.positions) {
        const yaw = estimateYaw(det.landmarks.positions);
        const pitch = estimatePitch(det.landmarks.positions);
        if (Math.abs(yaw) > 28 || Math.abs(pitch) > 22) {
          if (track.candidate && Date.now() - track.candidate.lastMatchedAt > 350) {
            track.candidate = null;
            track.holdingProgress = 0;
          }
          return;
        }
      }

      // Texture gates run only when the crop can actually be read. A canvas
      // security error must not freeze recognition for every student.
      const texture = analyzeCanvasTexture(cropCanvas);
      const textureReadable = texture.blurScore > 0 || texture.livenessScore > 0;
      if (textureReadable && (texture.blurScore < 5.5 || texture.livenessScore < 4.0)) {
        if (track.candidate && Date.now() - track.candidate.lastMatchedAt > 350) {
          track.candidate = null;
          track.holdingProgress = 0;
        }
        return;
      }

      const tMatch = performance.now();
      const match = await matchDescriptorIndexed(det.descriptor, matchThreshold, shortlist);
      stats.matchMs = performance.now() - tMatch;

      if (!isCurrent(gen)) return;

      const now = Date.now();

      if (!match) {
        if (track.candidate && now - track.candidate.lastMatchedAt > 350) {
          track.candidate = null;
          track.holdingProgress = 0;
          tracker.assignIdentity(track.id, null);
        }
        publishStats();
        return;
      }

      const prevCand = track.candidate;
      const isSamePerson = prevCand && prevCand.userId === match.userId;

      if (isSamePerson) {
        track.candidate!.lastMatchedAt = now;
        track.candidate!.continuousHoldMs = now - track.candidate!.firstMatchedAt;
        track.candidate!.matchCount = (track.candidate!.matchCount || 1) + 1;
        track.candidate!.confidence = Math.max(track.candidate!.confidence, match.confidence);
        track.candidate!.distance = Math.min(track.candidate!.distance, match.distance);
      } else {
        track.candidate = {
          userId: match.userId,
          name: match.name,
          confidence: match.confidence,
          distance: match.distance,
          firstMatchedAt: now,
          lastMatchedAt: now,
          continuousHoldMs: 0,
          matchCount: 1,
        };
      }

      const requiresHold = baseRequiredHoldMs > 0;
      const targetHoldMs = requiresHold ? (match.distance <= 0.36 ? 200 : baseRequiredHoldMs) : 0;
      const holdingProgress = requiresHold
        ? Math.min(1.0, track.candidate!.continuousHoldMs / Math.max(1, targetHoldMs))
        : 1.0;
      track.holdingProgress = holdingProgress;

      const holdComplete =
        !requiresHold ||
        (track.candidate!.continuousHoldMs >= targetHoldMs && (track.candidate!.matchCount ?? 0) >= 2);

      tracker.assignIdentity(track.id, {
        userId: match.userId,
        name: match.name,
        confidence: track.candidate!.confidence,
        recognizedAt: now,
        verified: holdComplete,
      });

      if (!holdComplete) {
        if (isCurrent(gen) && !queue.includes(track.id)) {
          queue.push(track.id);
          setTimeout(() => {
            if (isCurrent(gen) && queue.length > 0) void pumpQueue(video, gen);
          }, 25);
        }
        publishStats();
        return;
      }

      track.holdingProgress = 1.0;

      const normName = match.name.toLowerCase().trim();
      const isAlreadyMarkedInSession =
        markedIdentities.has(`uid:${match.userId}`) ||
        (normName !== 'unknown' && markedIdentities.has(`name:${normName}`));

      if (!isAlreadyMarkedInSession && !markedByTrack.has(track.id)) {
        markedByTrack.set(track.id, match.userId);
        markedIdentities.add(`uid:${match.userId}`);
        if (normName !== 'unknown') {
          markedIdentities.add(`name:${normName}`);
        }

        const identified: IdentifiedFace = {
          trackId: track.id,
          userId: match.userId,
          name: match.name,
          confidence: track.candidate!.confidence,
          distance: track.candidate!.distance,
          box: track.box,
          descriptor: det.descriptor,
        };

        options.onIdentified?.(identified);

        if (options.markAttendance) {
          options.markAttendance(identified).catch(err => {
            console.error('[RealtimeEngine] markAttendance handler error:', err);
          });
        } else {
          recordAttendance(
            match.userId,
            'present',
            track.candidate!.confidence,
            {
              metadata: {
                name: match.name,
                source: 'realtime-engine',
                trackId: track.id,
                matchDistance: track.candidate!.distance,
              },
            },
            undefined,
            'ai-scan',
          ).catch(err => {
            console.error('[RealtimeEngine] Direct cloud attendance write failed:', err);
          });
        }
      }

      publishStats();
    } catch (err) {
      console.warn('recognizeTrack failed:', err);
      if (isCurrent(gen)) tracker.assignIdentity(track.id, null);
    } finally {
      if (cropCanvas) releaseCropCanvas(cropCanvas);
    }
  }

  // ─── Thread 1: capture loop — runs at display rate, only gates detection ───
  function loop() {
    if (!running) return;
    rafId = requestAnimationFrame(loop);

    if (!modelsReady) return;

    const video = getVideo();
    if (!video || video.readyState < 2) return;

    const now = performance.now();
    const interval = 1000 / detectFps;
    if (detecting || now - lastDetectAt < interval) {
      stats.skippedFrames++;
      return;
    }
    lastDetectAt = now;
    detecting = true;
    const gen = generation;
    void detectPass(video, gen)
      .catch(err => {
        console.warn('[RealtimeEngine] detectPass failed:', err);
      })
      .finally(() => {
        detecting = false;
      });
  }

  return {
    start() {
      if (running) return;
      running = true;
      modelsReady = false;
      const gen = ++generation;
      void (async () => {
        try {
          if (!areModelsLoaded()) await loadModels();
          await loadNet('tinyFaceDetector');
          await loadNet('ssdMobilenetv1').catch(() => undefined);
          await ensureGalleryIndex().catch(() => undefined);
          if (generation === gen && running) {
            // ONNX is only needed when the gallery itself is 512-dim ArcFace.
            if (getVectorIndexStats().dimension === 512) {
              void initializeOnnxEmbedder().catch(() => undefined);
            }
            modelsReady = true;
            publishStats();
          }
        } catch (err) {
          console.error('[RealtimeEngine] failed to start recognition models:', err);
        }
      })();
      rafId = requestAnimationFrame(loop);
    },
    stop() {
      running = false;
      modelsReady = false;
      generation++;
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = null;
      queue = [];
      markedByTrack.clear();
      markedIdentities.clear();
      tracker.reset();
    },
    isRunning: () => running,
    getTracks: () => tracker.getTracks(),
    refreshGallery: () => ensureGalleryIndex(true),
    getStats: () => ({ ...stats }),
  };
}
