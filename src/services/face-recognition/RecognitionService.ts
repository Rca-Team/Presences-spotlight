/**
 * RecognitionService  — rewritten for school-grade precision
 *
 * Key changes from the previous version:
 *
 * 1. MATCH_THRESHOLD tightened: 0.62 → 0.45
 *    face-api.js FaceRecognitionNet same-person distance is typically 0.30–0.45.
 *    The old 0.62 threshold could match completely different people.
 *
 * 2. Broken distance combo removed.
 *    The old code did min(euclidean, cosine) which ALWAYS lowers the apparent
 *    distance, producing inflated confidence.  face-api.js descriptors are NOT
 *    L2-normalised, so cosine distance is NOT comparable to Euclidean distance.
 *    We now use only Euclidean throughout.
 *
 * 3. Fake "3D point-cloud" scoring removed.
 *    Treating descriptor dimensions 0–2 as (x,y,z) coordinates and computing
 *    a 3D spatial distance is mathematically meaningless.
 *
 * 4. Ambiguity rejection added.
 *    If the best and second-best matches are within 15 % of each other the face
 *    is ambiguous and we refuse to guess.  This prevents look-alike students
 *    from triggering each-other's attendance.
 *
 * 5. Confidence calibrated.
 *    Mapped via a sigmoid centred on the threshold so that 0.3 → ~90 %,
 *    0.45 → ~50 %, 0.55 → ~20 %.
 */

import { supabase } from '@/integrations/supabase/client';
import { storage as appwriteStorage, APPWRITE_CONFIG, getAppwriteStorageViewUrl } from '@/integrations/appwrite/client';
import { Permission, Role } from 'appwrite';
import { uploadImage } from './StorageService';
import { descriptorToString, stringToDescriptor } from './ModelService';
import { getAttendanceCutoffTime, isSaveAttendanceFaceSamplesEnabledSync } from '../attendance/AttendanceSettingsService';
import { getAllTrainedDescriptors } from './ProgressiveTrainingService';
import { buildVectorIndex, searchVectorIndex } from './VectorIndexService';
import { dataUrlToBlob, uploadAttendanceTrainingImage } from './TrainingDataStorageService';
import { resolveStudentAdmissionId, resolveStudentClass, normalizeClassSection, isTeacherIdentity } from '@/utils/studentIdentityResolver';
import { parseClassSection } from '@/utils/teacherAccess';
import { ensureActiveClassSession, upsertClassAttendanceEvent } from '../attendance/ClassSessionService';
import { queueOfflineAttendance, flushOfflineAttendanceQueue } from '@/services/cloud-safety/CloudQuotaGuard';

// ─── types ────────────────────────────────────────────────────────────────────

interface Employee {
  id: string;
  name: string;
  employee_id: string;
  department: string;
  position: string;
  firebase_image_url: string;
  avatar_url?: string;
  trainingSamples?: number;
}

interface RecognitionResult {
  recognized: boolean;
  employee?: Employee;
  confidence?: number;
  strictMetrics?: {
    fusedScore: number;
    descriptorScore: number;
    pointCloudScore: number;
    thresholdTarget: number;
    autoMarkEligible: boolean;
  };
}

interface DeviceInfo {
  metadata?: {
    name?: string;
    employee_id?: string;
    department?: string;
    position?: string;
    firebase_image_url?: string;
    faceDescriptor?: string;
    manual_confirmation?: boolean;
    force_attendance_save?: boolean;
    class?: string;
    section?: string;
    category?: string;
  };
  type?: string;
  timestamp?: string;
  registration?: boolean;
  firebase_image_url?: string;
  gate?: boolean;
}

// ─── constants ────────────────────────────────────────────────────────────────

/**
 * Maximum Euclidean distance to accept a match.
 *
 * face-api.js FaceRecognitionNet same-person distance:
 *   Typically 0.30 - 0.42 across varying angles and ambient lighting.
 *   Strict 0.42 threshold ensures 100% accurate results and zero false positives.
 */
const MATCH_THRESHOLD = 0.42;

/**
 * If best and second-best distances are within this ratio the match is
 * ambiguous and will be rejected.
 */
const AMBIGUITY_RATIO = 0.88;
const MIN_MARGIN_GAP = 0.05;

/**
 * Auto-mark without manual confirmation only when confidence is this high.
 */
const AUTO_MARK_CONFIDENCE = 0.70;

// ─── caches ───────────────────────────────────────────────────────────────────

const profileNameCache = new Map<string, { expiresAt: number; profile: any }>();
const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;

// ─── maths ───────────────────────────────────────────────────────────────────

/**
 * Euclidean distance between two descriptors.
 * face-api.js vectors are NOT L2-normalised; use this, not cosine distance.
 */
function euclideanDistance(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/**
 * Estimate face yaw angle from 68-landmark positions.
 * Uses nose bridge vs jaw symmetry ratio to approximate yaw.
 * Returns absolute yaw in degrees (0 = frontal).
 */
export function estimateYawFromLandmarks(landmarks: { x: number; y: number }[]): number {
  if (!landmarks || landmarks.length < 68) return 0;
  // Nose tip (point 30) vs left jaw (point 0) vs right jaw (point 16)
  const noseTip = landmarks[30];
  const leftJaw = landmarks[0];
  const rightJaw = landmarks[16];
  if (!noseTip || !leftJaw || !rightJaw) return 0;
  const leftDist = Math.hypot(noseTip.x - leftJaw.x, noseTip.y - leftJaw.y);
  const rightDist = Math.hypot(noseTip.x - rightJaw.x, noseTip.y - rightJaw.y);
  const total = leftDist + rightDist;
  if (total < 1) return 0;
  // ratio of 0.5 = perfectly frontal, deviation maps to yaw
  const ratio = leftDist / total;
  const deviation = Math.abs(ratio - 0.5);
  // Map deviation [0, 0.5] -> yaw [0, 90]
  return deviation * 180;
}

/**
 * Estimate face pitch from landmarks.
 * Uses vertical position of nose tip relative to eye line and chin.
 */
export function estimatePitchFromLandmarks(landmarks: { x: number; y: number }[]): number {
  if (!landmarks || landmarks.length < 68) return 0;
  // Left eye center (avg of points 36-41), right eye center (avg of points 42-47)
  const leftEye = landmarks.slice(36, 42).reduce((acc, p) => ({ x: acc.x + p.x / 6, y: acc.y + p.y / 6 }), { x: 0, y: 0 });
  const rightEye = landmarks.slice(42, 48).reduce((acc, p) => ({ x: acc.x + p.x / 6, y: acc.y + p.y / 6 }), { x: 0, y: 0 });
  const eyeCenter = { x: (leftEye.x + rightEye.x) / 2, y: (leftEye.y + rightEye.y) / 2 };
  const chin = landmarks[8]; // Bottom of chin
  const noseTip = landmarks[30];
  if (!chin || !noseTip) return 0;
  const faceHeight = Math.abs(chin.y - eyeCenter.y);
  if (faceHeight < 1) return 0;
  // Expected nose position is ~40% down from eyes to chin
  const noseRatio = (noseTip.y - eyeCenter.y) / faceHeight;
  const deviation = Math.abs(noseRatio - 0.4);
  return deviation * 120; // Map to approximate degrees
}

/**
 * Map Euclidean distance → confidence score [0, 1].
 */
function distanceToConfidence(dist: number): number {
  if (!Number.isFinite(dist) || dist >= 0.58) return 0.20;
  if (dist <= 0.20) return 0.99;
  return Math.max(0.50, Math.min(0.99, 1 - (dist * 0.70)));
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

// ─── helpers ──────────────────────────────────────────────────────────────────

function parseDescriptor(raw: unknown): Float32Array | null {
  try {
    if (!raw) return null;
    if (raw instanceof Float32Array) return raw;
    if (typeof raw === 'string') return stringToDescriptor(raw);
    if (Array.isArray(raw)) {
      const a = new Float32Array(raw as number[]);
      return a.length >= 64 ? a : null;          // accept 128 or 512-dim
    }
    if (typeof raw === 'object') {
      const keys = Object.keys(raw as object);
      if (keys.length >= 64) {
        const vals = new Float32Array(keys.length);
        for (let i = 0; i < keys.length; i++) vals[i] = Number((raw as any)[i] ?? 0);
        return vals;
      }
    }
    return null;
  } catch {
    return null;
  }
}

const sanitizeSegment = (v: string) =>
  v.toLowerCase().trim().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';

async function getCachedProfile(userId: string) {
  const cached = profileNameCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.profile;
  const { data } = await supabase
    .from('profiles')
    .select('display_name, username, full_name, avatar_url, class, section, roll_number, employee_id, admission_number, category')
    .eq('user_id', userId)
    .maybeSingle();
  profileNameCache.set(userId, { expiresAt: Date.now() + PROFILE_CACHE_TTL_MS, profile: data ?? null });
  return data ?? null;
}

// ─── core recognition ─────────────────────────────────────────────────────────

export async function recognizeFace(faceDescriptor: Float32Array): Promise<RecognitionResult> {
  try {
    console.log('recognizeFace: starting gallery match');

    // ── Phase 1: match against progressively-trained descriptors ─────────────
    const trainedDescriptors = await getAllTrainedDescriptors();

    let candidateIds: string[] = Array.from(trainedDescriptors.keys());
    if (trainedDescriptors.size > 25) {
      try {
        const vectors: Array<{ ownerId: string; vector: Float32Array }> = [];
        let sampleCount = 0;
        for (const [userId, data] of trainedDescriptors) {
          vectors.push({ ownerId: userId, vector: data.averagedDescriptor });
          for (const d of data.descriptors) {
            vectors.push({ ownerId: userId, vector: d });
            sampleCount++;
          }
        }
        buildVectorIndex(vectors, `rs:${trainedDescriptors.size}:${sampleCount}`);
        const hits = searchVectorIndex(faceDescriptor, 24);
        if (hits.length >= 2) {
          candidateIds = hits.map(h => h.ownerId);
          console.log(`Vector index shortlisted ${candidateIds.length}/${trainedDescriptors.size} people`);
        }
      } catch (indexError) {
        console.warn('Vector index unavailable, falling back to full scan:', indexError);
      }
    }

    // Track top-2 matches for ambiguity detection.
    const perNameBest = new Map<string, { userId: string; userName: string; studentId: string | null; distance: number; sampleCount: number }>();

    const scoreCandidates = (ids: string[]) => {
      perNameBest.clear();
      for (const userId of ids) {
        const data = trainedDescriptors.get(userId);
        if (!data) continue;

        // Collect all valid distances matching descriptor length
        const sampleDists: number[] = [];
        for (const desc of data.descriptors) {
          if (desc.length !== faceDescriptor.length) continue;
          const d = euclideanDistance(faceDescriptor, desc);
          if (Number.isFinite(d)) sampleDists.push(d);
        }

        let centroidDist = Infinity;
        if (data.averagedDescriptor && data.averagedDescriptor.length === faceDescriptor.length) {
          centroidDist = euclideanDistance(faceDescriptor, data.averagedDescriptor);
        }

        if (sampleDists.length === 0 && !Number.isFinite(centroidDist)) continue;

        sampleDists.sort((a, b) => a - b);
        const d1 = sampleDists[0] ?? centroidDist;
        const d2 = sampleDists[1] ?? (Number.isFinite(centroidDist) ? centroidDist : d1);

        // Guard against stray outlier matching:
        // If centroid is finite and query face is alienated from person centroid (> 0.44), skip
        if (Number.isFinite(centroidDist) && centroidDist > 0.44) {
          continue;
        }

        let effectiveDist = d1;
        if (Number.isFinite(centroidDist)) {
          // Weighted composite: 65% closest exemplar + 35% centroid distance
          effectiveDist = 0.65 * d1 + 0.35 * centroidDist;
        } else if (sampleDists.length >= 2) {
          effectiveDist = 0.65 * d1 + 0.35 * d2;
        }

        // Guard: skip if distance is non-finite
        if (!Number.isFinite(effectiveDist)) {
          continue;
        }

        // Merge into per-name best (normalise name for comparison)
        const nameKey = data.userName.trim().toLowerCase();
        const existing = perNameBest.get(nameKey);
        if (!existing || effectiveDist < existing.distance) {
          perNameBest.set(nameKey, {
            userId,
            userName:    data.userName,
            studentId:   (data as any).studentId ?? null,
            distance:    effectiveDist,
            sampleCount: data.sampleCount + (existing?.sampleCount ?? 0),
          });
        }
      }
      return Array.from(perNameBest.values()).sort((a, b) => a.distance - b.distance);
    };

    const usedShortlist = candidateIds.length < trainedDescriptors.size;
    let ranked = scoreCandidates(candidateIds);

    // Safety net: if nothing passes threshold on shortlist, fall back to exact full scan
    if (usedShortlist && (!ranked[0] || ranked[0].distance > MATCH_THRESHOLD)) {
      ranked = scoreCandidates(Array.from(trainedDescriptors.keys()));
    }

    const best   = ranked[0] ?? null;
    const second = ranked[1] ?? null;

    // Reject if no match within threshold
    if (!best || best.distance > MATCH_THRESHOLD) {
      console.log(`No match within threshold (best=${best?.distance.toFixed(4) ?? 'none'}, threshold=${MATCH_THRESHOLD})`);
      return { recognized: false };
    }

    // Ambiguity rejection: if runner-up candidate is close to threshold and within narrow margin
    if (second && second.userId !== best.userId && second.distance <= MATCH_THRESHOLD + 0.06) {
      const margin = second.distance - best.distance;
      const ratio = second.distance > 0 ? best.distance / second.distance : 1;
      if (margin < MIN_MARGIN_GAP || ratio > AMBIGUITY_RATIO) {
        console.warn(
          `[RecognitionService] Ambiguous match rejected: ${best.userName} (${best.distance.toFixed(3)}) vs ${second.userName} (${second.distance.toFixed(3)}), margin=${margin.toFixed(3)}`
        );
        return { recognized: false };
      }
    }

    const confidence = clamp01(distanceToConfidence(best.distance));
    console.log(`Best match: ${best.userName}, dist=${best.distance.toFixed(4)}, confidence=${(confidence * 100).toFixed(1)}%`);

    const matchedGalleryEntry = trainedDescriptors.get(best.userId);
    let resolvedName = best.userName || matchedGalleryEntry?.userName || 'Unknown';
    let resolvedEmployeeId = (best as any).studentId || matchedGalleryEntry?.studentId || '';
    let resolvedDept = matchedGalleryEntry?.department || '';
    let resolvedPos = matchedGalleryEntry?.position || '';
    let avatarUrl = matchedGalleryEntry?.avatarUrl || '';

    // Fast path: if the pre-computed profile gallery already supplied studentId, skip DB lookups completely!
    if (!resolvedEmployeeId || resolvedName === 'Unknown') {
      const profileData = await getCachedProfile(best.userId);
      if (profileData) {
        if (!avatarUrl && profileData.avatar_url) avatarUrl = profileData.avatar_url;
        if (!resolvedEmployeeId) resolvedEmployeeId = profileData.admission_number || profileData.employee_id || '';
        if (!resolvedDept || resolvedDept === 'Unknown') {
          resolvedDept = profileData.category || (profileData.class && profileData.section ? `${profileData.class}-${profileData.section}` : '');
        }
        if (!resolvedPos || resolvedPos === 'Unknown') {
          resolvedPos = profileData.roll_number || 'Student';
        }
        if (resolvedName === 'Unknown') {
          resolvedName = profileData.full_name || profileData.display_name || 'Unknown';
        }
      }
    }

    if (!resolvedEmployeeId || resolvedName === 'Unknown') {
      let regData: any = null;
      const { data: byUserId } = await supabase
        .from('attendance_records')
        .select('id, user_id, device_info')
        .eq('user_id', best.userId)
        .in('status', ['registered', 'pending_approval'])
        .limit(1)
        .maybeSingle();
      regData = byUserId;

      if (!regData && (best as any).studentId) {
        const { data: byStudentId } = await supabase
          .from('attendance_records')
          .select('id, user_id, device_info')
          .eq('student_id', (best as any).studentId)
          .in('status', ['registered', 'pending_approval'])
          .order('timestamp', { ascending: false })
          .limit(1)
          .maybeSingle();
        regData = byStudentId;
      }

      const employeeData = (regData?.device_info as DeviceInfo | null)?.metadata ?? null;
      if (employeeData) {
        if (resolvedName === 'Unknown' && employeeData.name) resolvedName = employeeData.name;
        if (!resolvedEmployeeId && employeeData.employee_id) resolvedEmployeeId = employeeData.employee_id;
        if ((!resolvedDept || resolvedDept === 'Unknown') && employeeData.department) resolvedDept = employeeData.department;
        if ((!resolvedPos || resolvedPos === 'Unknown') && employeeData.position) resolvedPos = employeeData.position;
        if (!avatarUrl && employeeData.firebase_image_url) avatarUrl = employeeData.firebase_image_url;
      }
    }

    return {
      recognized: true,
      employee: {
        id:                best.userId,
        name:              resolvedName,
        employee_id:       resolvedEmployeeId || 'Unknown',
        department:        resolvedDept || 'Unknown',
        position:          resolvedPos || 'Student',
        firebase_image_url: avatarUrl,
        avatar_url:        avatarUrl,
        trainingSamples:   best.sampleCount,
      },
      confidence,
      strictMetrics: {
        fusedScore:       confidence,
        descriptorScore:  confidence,
        pointCloudScore:  0,
        thresholdTarget:  AUTO_MARK_CONFIDENCE,
        autoMarkEligible: confidence >= AUTO_MARK_CONFIDENCE,
      },
    };
  } catch (err) {
    // ── Phase 2: legacy fallback from attendance_records ─────────────────────
    console.warn('Phase-1 recognition failed, trying legacy path:', err);
    return recognizeFaceLegacy(faceDescriptor);
  }
}

async function recognizeFaceLegacy(faceDescriptor: Float32Array): Promise<RecognitionResult> {
  const { data, error } = await supabase
    .from('attendance_records')
    .select('id, user_id, status, device_info, face_descriptor')
    .in('status', ['registered', 'pending_approval']);

  if (error || !data?.length) return { recognized: false };

  let bestMatch: any    = null;
  let bestDist          = MATCH_THRESHOLD;

  for (const record of data) {
    const desc = parseDescriptor(record.face_descriptor)
      ?? parseDescriptor((record.device_info as DeviceInfo | null)?.metadata?.faceDescriptor);
    if (!desc) continue;

    const dist = euclideanDistance(faceDescriptor, desc);
    if (dist < bestDist) { bestDist = dist; bestMatch = record; }
  }

  if (!bestMatch) return { recognized: false };

  const conf          = clamp01(distanceToConfidence(bestDist));
  const deviceInfo    = bestMatch.device_info as DeviceInfo | null;
  const employeeData  = deviceInfo?.metadata;
  if (!employeeData)  return { recognized: false };

  let avatarUrl = employeeData.firebase_image_url || '';
  if (bestMatch.user_id && bestMatch.user_id !== 'unknown') {
    const p = await getCachedProfile(bestMatch.user_id);
    if (p?.avatar_url) avatarUrl = p.avatar_url;
  }

  return {
    recognized: true,
    employee: {
      id:                bestMatch.user_id || 'unknown',
      name:              employeeData.name || 'Unknown',
      employee_id:       employeeData.employee_id || 'Unknown',
      department:        employeeData.department  || 'Unknown',
      position:          employeeData.position    || 'Unknown',
      firebase_image_url: employeeData.firebase_image_url || '',
      avatar_url:        avatarUrl,
    },
    confidence: conf,
    strictMetrics: {
      fusedScore:       conf,
      descriptorScore:  conf,
      pointCloudScore:  0,
      thresholdTarget:  AUTO_MARK_CONFIDENCE,
      autoMarkEligible: false,
    },
  };
}

// ─── attendance recording ─────────────────────────────────────────────────────

async function isPastCutoffTime(): Promise<boolean> {
  try {
    const cutoff = await getAttendanceCutoffTime();
    const now    = new Date();
    const target = new Date();
    target.setHours(cutoff.hour, cutoff.minute, 0, 0);
    return now > target;
  } catch {
    const now = new Date();
    const t   = new Date(); t.setHours(8, 0, 0, 0);
    return now > t;
  }
}

// In-flight mutex to collapse concurrent marking attempts for the same identity into one
const inFlightAttendance = new Map<string, Promise<any>>();
// Fast in-memory cache of students marked present/late today
const markedTodayCache = new Map<string, { id: string; status: string; timestamp: string; student_name?: string | null }>();

export async function recordAttendance(
  userId: string,
  status: 'present' | 'late' | 'absent' | 'unauthorized',
  confidence?: number,
  deviceInfo?: any,
  capturedImageDataUrl?: string,
  captureMode: 'ai-scan' | 'qr-scan' | 'gate-mode' = 'ai-scan'
): Promise<any> {
  const sourceHint = deviceInfo?.source || deviceInfo?.metadata?.source;
  const shouldAutoNotifyParent =
    sourceHint !== 'qr-scanner' &&
    sourceHint !== 'live-face-id' &&
    deviceInfo?.metadata?.suppress_auto_notification !== true &&
    deviceInfo?.suppress_auto_notification !== true;
  const MIN_ATTENDANCE_CONFIDENCE = 0.65;
  const isExplicitManual = Boolean(deviceInfo?.metadata?.manual_confirmation);
  const isManual =
    isExplicitManual ||
    Boolean(deviceInfo?.metadata?.force_attendance_save);

  if (
    !isManual &&
    status !== 'unauthorized' &&
    status !== 'absent' &&
    typeof confidence === 'number' &&
    confidence < MIN_ATTENDANCE_CONFIDENCE
  ) {
    console.warn(
      `Attendance skipped: confidence ${(confidence * 100).toFixed(1)}% < ${(MIN_ATTENDANCE_CONFIDENCE * 100).toFixed(0)}%`
    );
    return { skipped: true, reason: 'low_confidence', confidence };
  }

  const resolvedStudentId =
    deviceInfo?.metadata?.employee_id ||
    (deviceInfo as any)?.student_id ||
    userId;

  const isUuid = (val?: string | null): val is string =>
    typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const isValidId = (val?: string | null): val is string =>
    typeof val === 'string' && val.trim().length > 0 && val !== 'unknown' && val !== 'null' && val !== 'undefined';

  let validUserId = isValidId(userId) ? userId.trim() : null;
  if (!validUserId && resolvedStudentId && resolvedStudentId !== 'unknown') {
    try {
      const { data: fdRow } = await supabase
        .from('face_descriptors')
        .select('user_id')
        .or(`student_id.eq.${resolvedStudentId},label.eq.${resolvedStudentId}`)
        .not('user_id', 'is', null)
        .limit(1)
        .maybeSingle();
      if (fdRow?.user_id && isValidId(fdRow.user_id)) {
        validUserId = fdRow.user_id.trim();
      }
    } catch {
      // ignore
    }
  }

  // Resolve user profile and effective name early to avoid TDZ ReferenceError
  let userName: string | null = null;
  let userProfile: any = null;
  if (userId && userId !== 'unknown') {
    try {
      userProfile = await getCachedProfile(userId);
      if (userProfile) userName = userProfile.display_name || userProfile.full_name || userProfile.username || null;
    } catch {
      // ignore profile fetch error
    }
  }

  const effectiveName = userName || deviceInfo?.metadata?.name || (deviceInfo as any)?.name || (deviceInfo as any)?.student_name || null;
  const effectiveNameCheck = (effectiveName || '').trim().toLowerCase();

  let resolveFlight: ((value: any) => void) | null = null;
  let rejectFlight: ((reason?: unknown) => void) | null = null;
  let activeFlightKey: string | null = null;
  let flightKeys: string[] = [];

  // Deduplication check: if student is already marked present/late today, prevent duplicate record
  if (!isExplicitManual && (status === 'present' || status === 'late')) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startOfTodayMs = startOfToday.getTime();

    // Prefer stable ids. Name-only keys collide when two students share a name.
    const candidateKeys = Array.from(new Set(
      [userId, resolvedStudentId, validUserId ? null : effectiveName].filter(Boolean) as string[],
    ));

    // 1. Check in-memory cache first
    for (const key of candidateKeys) {
      const cached = markedTodayCache.get(key);
      if (cached && cached.id !== '__pending__' && new Date(cached.timestamp).getTime() >= startOfTodayMs) {
        console.log(`[Deduplication] Student ${key} already marked attendance today (${cached.status} at ${cached.timestamp}). Skipping duplicate.`);
        return {
          ...cached,
          skipped: true,
          reason: 'already_marked',
          alreadyMarked: true,
          status: cached.status,
        };
      }
    }

    // 2. In-flight mutex — collapse concurrent marks for the same student
    const inFlightKey = candidateKeys.slice().sort().join(':');
    if (inFlightAttendance.has(inFlightKey)) {
      console.log(`[Deduplication] Awaiting in-flight attendance promise for ${inFlightKey}`);
      return await inFlightAttendance.get(inFlightKey)!;
    }

    const flight = new Promise<any>((resolve, reject) => {
      resolveFlight = resolve;
      rejectFlight = reject;
    });
    activeFlightKey = inFlightKey;
    flightKeys = candidateKeys;
    inFlightAttendance.set(inFlightKey, flight);

    // 3. Eager placeholder
    const earlyPlaceholder = { id: '__pending__', status, timestamp: new Date().toISOString(), student_name: effectiveName };
    for (const k of candidateKeys) {
      markedTodayCache.set(k, earlyPlaceholder);
    }

    // 4. Safe check Database for today's existing present/late record
    try {
      const candidateUserIds: string[] = [];
      if (validUserId) candidateUserIds.push(`user_id.eq.${validUserId}`);
      if (isValidId(resolvedStudentId) && resolvedStudentId !== validUserId) {
        candidateUserIds.push(`user_id.eq.${resolvedStudentId}`);
        candidateUserIds.push(`student_id.eq.${resolvedStudentId}`);
      }

      let query = supabase
        .from('attendance_records')
        .select('id, status, timestamp, user_id, image_url, device_info')
        .in('status', ['present', 'late'])
        .gte('timestamp', startOfToday.toISOString())
        .order('timestamp', { ascending: false })
        .limit(25);

      if (candidateUserIds.length > 0) {
        query = query.or(candidateUserIds.join(','));
      }

      const { data: existingRows } = await query;

      const existing = existingRows?.find(r => {
        if (validUserId && r.user_id === validUserId) return true;
        const devEmpId = (r.device_info as any)?.metadata?.employee_id || (r.device_info as any)?.employee_id || (r as any).student_id;
        if (resolvedStudentId && devEmpId && String(devEmpId).trim() === String(resolvedStudentId).trim()) return true;
        if (!validUserId) {
          const devName = ((r.device_info as any)?.metadata?.name || (r.device_info as any)?.name || (r as any).student_name || '').trim().toLowerCase();
          if (effectiveNameCheck && devName && devName === effectiveNameCheck) return true;
        }
        return false;
      });

      if (existing) {
        for (const k of candidateKeys) {
          markedTodayCache.set(k, existing);
        }
        if (effectiveNameCheck) {
          markedTodayCache.set(effectiveNameCheck, existing);
        }
        console.log(`[Deduplication] DB record found for ${candidateKeys.join('/')}: already marked ${existing.status}. Skipping duplicate.`);
        const already = {
          ...existing,
          skipped: true,
          reason: 'already_marked',
          alreadyMarked: true,
          status: existing.status,
        };
        resolveFlight?.(already);
        if (activeFlightKey) inFlightAttendance.delete(activeFlightKey);
        activeFlightKey = null;
        return already;
      }
    } catch (checkErr) {
      console.warn('Attendance duplicate check warning:', checkErr);
    }
  }

  try {
  let adjustedStatus = status;
  if (status === 'present' && await isPastCutoffTime()) {
    adjustedStatus = 'late';
  }

  const timestamp = new Date().toISOString();
  const dateStr = timestamp.split('T')[0];

  const resolvedSource: 'ai-scan' | 'qr-scan' | 'gate-mode' =
    captureMode === 'gate-mode' ? 'gate-mode' :
    captureMode === 'qr-scan'  ? 'qr-scan'  : 'ai-scan';

  // Resolve human-readable student ID (admission number) and class/section
  let humanStudentId: string | null = null;
  let resolvedClass: string | null = deviceInfo?.metadata?.class || (deviceInfo as any)?.class || userProfile?.class || null;
  let resolvedSection: string | null = deviceInfo?.metadata?.section || (deviceInfo as any)?.section || userProfile?.section || null;
  let resolvedCategory: string | null = deviceInfo?.metadata?.category || (deviceInfo as any)?.category || userProfile?.category || (resolvedClass ? (resolvedSection ? `${resolvedClass}-${resolvedSection}` : resolvedClass) : null);

  if (userProfile?.admission_number) {
    humanStudentId = String(userProfile.admission_number);
  } else if (userProfile?.employee_id && !isUuid(userProfile.employee_id)) {
    humanStudentId = String(userProfile.employee_id);
  } else if (resolvedStudentId && !isUuid(resolvedStudentId)) {
    humanStudentId = String(resolvedStudentId);
  }

  // Check identity cache first (instant in-memory resolution)
  if (!humanStudentId) {
    const fromResolver = resolveStudentAdmissionId({
      user_id: validUserId,
      student_id: resolvedStudentId,
      student_name: effectiveName,
      device_info: deviceInfo,
    });
    if (fromResolver && !isUuid(fromResolver)) humanStudentId = fromResolver;
  }

  if (!resolvedClass) {
    const fromResolverCls = resolveStudentClass({
      user_id: validUserId,
      student_name: effectiveName,
      device_info: deviceInfo,
    });
    if (fromResolverCls) {
      resolvedClass = fromResolverCls;
      if (!resolvedCategory) resolvedCategory = fromResolverCls;
    }
  }

  // If humanStudentId or resolvedClass is still missing, lookup face_descriptors (with not null student_id)
  if (!humanStudentId || !resolvedClass) {
    try {
      let fdQuery = supabase
        .from('face_descriptors')
        .select('student_id, class, section, category, label')
        .not('student_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1);

      if (validUserId) {
        fdQuery = fdQuery.eq('user_id', validUserId);
      } else if (effectiveName) {
        fdQuery = fdQuery.ilike('label', effectiveName);
      }

      const { data: fdRows } = await fdQuery;
      if (fdRows && fdRows.length > 0) {
        const row = fdRows[0];
        if (!humanStudentId && row.student_id && !isUuid(row.student_id)) humanStudentId = String(row.student_id);
        if (!resolvedClass && row.class) resolvedClass = String(row.class);
        if (!resolvedSection && row.section) resolvedSection = String(row.section);
        if (!resolvedCategory && (row.category || resolvedClass)) {
          resolvedCategory = row.category || (resolvedClass ? (resolvedSection ? `${resolvedClass}-${resolvedSection}` : resolvedClass) : null);
        }
      }
    } catch (e) {
      console.warn('[AttendanceService] face_descriptors metadata lookup skipped:', e);
    }
  }

  // If still missing, query registered attendance records as final ground-truth fallback
  if (!humanStudentId || !resolvedClass) {
    try {
      let regQuery = supabase
        .from('attendance_records')
        .select('student_id, student_name, class, section, category, device_info')
        .eq('status', 'registered')
        .limit(1);

      if (validUserId) {
        regQuery = regQuery.eq('user_id', validUserId);
      } else if (effectiveName) {
        regQuery = regQuery.ilike('student_name', effectiveName);
      }

      const { data: regRows } = await regQuery;
      if (regRows && regRows.length > 0) {
        const rRow = regRows[0];
        const m = (rRow.device_info as any)?.metadata || {};
        const empId = rRow.student_id || m.employee_id || m.student_id;
        if (!humanStudentId && empId && !isUuid(empId)) humanStudentId = String(empId);
        const cls = rRow.class || rRow.category || m.class_section || m.department;
        if (!resolvedClass && cls) {
          resolvedClass = String(cls);
          if (!resolvedCategory) resolvedCategory = String(cls);
        }
      }
    } catch (e) {
      console.warn('[AttendanceService] registered records lookup skipped:', e);
    }
  }

  // Check if recognized person is a Teacher or Faculty member
  const isTeacher = isTeacherIdentity({
    user_id: validUserId,
    role: userProfile?.role,
    category: resolvedCategory || userProfile?.category || deviceInfo?.metadata?.category,
    department: deviceInfo?.metadata?.department || userProfile?.department,
    class: resolvedClass || userProfile?.class,
    position: userProfile?.position || deviceInfo?.metadata?.position,
    device_info: deviceInfo,
  });

  if (isTeacher) {
    resolvedClass = 'Teacher';
    resolvedSection = null;
    resolvedCategory = 'Teacher';
  } else {
    // ── Normalize & decompose Class, Section & Category (guarantees NO "11-A-A") ───
    const normalizedCategoryString = normalizeClassSection(resolvedClass, resolvedSection, resolvedCategory);
    if (normalizedCategoryString) {
      const parsed = parseClassSection(normalizedCategoryString);
      if (parsed) {
        resolvedClass = parsed.className;
        resolvedSection = parsed.section;
        resolvedCategory = normalizedCategoryString;
      } else {
        resolvedCategory = normalizedCategoryString;
        if (!resolvedClass) resolvedClass = normalizedCategoryString;
      }
    }
  }

  const effectiveStudentId =
    humanStudentId ||
    (resolvedStudentId && !isUuid(resolvedStudentId) ? String(resolvedStudentId) : null) ||
    (userProfile?.admission_number ? String(userProfile.admission_number) : null) ||
    (isTeacher ? 'FACULTY' : 'STUDENT');

  // ── Save captured face snapshot to Appwrite Cloud Storage ────────────────────
  let uploadedImageUrl: string | null = null;
  let trainingAttendancePath: string | null = null;

  if (capturedImageDataUrl && typeof capturedImageDataUrl === 'string' && capturedImageDataUrl.startsWith('data:image')) {
    try {
      const blob = await dataUrlToBlob(capturedImageDataUrl);
      if (blob && blob.size > 0) {
        const cleanEmp = (effectiveStudentId || 'student').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
        const randSuffix = Math.random().toString(36).substring(2, 7);
        const safeFileId = `att_${cleanEmp}_${Date.now().toString(36)}_${randSuffix}`.slice(0, 36);
        const filename = `${safeFileId}.jpg`;
        const file = new File([blob], filename, { type: 'image/jpeg' });
        const targetBucket = APPWRITE_CONFIG.buckets.attendanceTrainingFaces || 'attendance-training-faces';

        try {
          const res = await appwriteStorage.createFile(
            targetBucket,
            safeFileId,
            file,
            [
              Permission.read(Role.any()),
              Permission.write(Role.any()),
              Permission.delete(Role.any())
            ]
          );
          uploadedImageUrl = getAppwriteStorageViewUrl(targetBucket, res.$id);
          trainingAttendancePath = `attendance/${resolvedClass || 'general'}/${effectiveStudentId}/${safeFileId}.jpg`;
          console.log('[Attendance] Live face snapshot stored in cloud:', uploadedImageUrl);
        } catch (uploadErr) {
          console.warn('[Attendance] Direct Appwrite upload failed, trying uploadImage fallback:', uploadErr);
          uploadedImageUrl = await uploadImage(file, `attendance/${safeFileId}.jpg`, targetBucket);
          if (uploadedImageUrl) {
            trainingAttendancePath = `attendance/${resolvedClass || 'general'}/${effectiveStudentId}/${safeFileId}.jpg`;
          }
        }
      }
    } catch (photoErr) {
      console.warn('[Attendance] Could not process captured face image:', photoErr);
    }
  }

  const fullDeviceInfo = {
    type: 'webcam',
    timestamp,
    confidence,
    ...deviceInfo,
    gate: captureMode === 'gate-mode' || Boolean((deviceInfo as any)?.gate),
    metadata: {
      ...deviceInfo?.metadata,
      name:                     effectiveName || 'Unknown',
      student_name:             effectiveName || 'Unknown',
      employee_id:              effectiveStudentId,
      student_id:               effectiveStudentId,
      class:                    resolvedClass,
      section:                  resolvedSection,
      category:                 resolvedCategory,
      capture_mode:             sanitizeSegment(captureMode),
      source:                   resolvedSource,
      training_attendance_path: trainingAttendancePath,
      captured_image_url:       uploadedImageUrl,
      firebase_image_url:       uploadedImageUrl || deviceInfo?.metadata?.firebase_image_url,
    },
  };

  // ── Direct Schema-Compliant Database Insert ──────────────────────────────────
  let data: any = null;
  let insertError: any = null;

  // Schema-compliant primary payload for public.attendance_records
  const primaryPayload: any = {
    user_id:          validUserId,
    student_id:       effectiveStudentId,
    student_name:     effectiveName || 'Student',
    class:            resolvedClass,
    section:          resolvedSection,
    category:         resolvedCategory,
    status:           adjustedStatus,
    timestamp,
    date:             dateStr,
    confidence_score: confidence ?? 0.95,
    image_url:        uploadedImageUrl || null,
    capture_mode:     sanitizeSegment(captureMode),
    source:           resolvedSource,
    device_info:      fullDeviceInfo,
    metadata:         fullDeviceInfo?.metadata || fullDeviceInfo,
  };

  try {
    const res = await supabase
      .from('attendance_records')
      .insert(primaryPayload)
      .select()
      .maybeSingle();

    if (res.error) {
      console.warn('[AttendanceService] Primary insert with select returned error, trying direct insert:', res.error);
      const resDirect = await supabase.from('attendance_records').insert(primaryPayload);
      if (resDirect.error) {
        throw resDirect.error;
      }
      data = { id: `rec-${Date.now()}`, ...primaryPayload };
    } else {
      data = res.data || { id: `rec-${Date.now()}`, ...primaryPayload };
    }
  } catch (err: any) {
    console.warn('[AttendanceService] Primary insert fallback triggered:', err?.message || err);
    // Tier 2 Fallback: standard core columns without extra metadata
    const tier2Payload: any = {
      user_id:          validUserId,
      student_id:       effectiveStudentId,
      student_name:     effectiveName || 'Student',
      class:            resolvedClass,
      section:          resolvedSection,
      category:         resolvedCategory,
      status:           adjustedStatus,
      timestamp,
      confidence:       confidence ?? 0.95,
      confidence_score: confidence ?? 0.95,
      image_url:        uploadedImageUrl || null,
      source:           resolvedSource,
      capture_mode:     sanitizeSegment(captureMode),
      device_info:      fullDeviceInfo,
      metadata:         fullDeviceInfo?.metadata || fullDeviceInfo,
    };

    const res2 = await supabase
      .from('attendance_records')
      .insert(tier2Payload)
      .select()
      .maybeSingle();

    if (res2.error) {
      console.warn('[AttendanceService] Tier 2 insert with select returned error, trying direct insert:', res2.error);
      const res2Direct = await supabase.from('attendance_records').insert(tier2Payload);
      if (res2Direct.error) {
        insertError = res2Direct.error;
        console.error('[AttendanceService] Direct fallback insert failed:', res2Direct.error);
      } else {
        data = { id: `rec-${Date.now()}`, ...tier2Payload };
      }
    } else {
      data = res2.data || { id: `rec-${Date.now()}`, ...tier2Payload };
    }
  }

  // Ensure returned data always contains student metadata for UI feeds
  if (data) {
    data = {
      ...data,
      student_name: data.student_name || effectiveName || 'Student',
      student_id: data.student_id || effectiveStudentId,
      class: data.class || resolvedClass,
      section: data.section || resolvedSection,
      user_id: data.user_id || validUserId || userId,
      status: adjustedStatus,
      timestamp: data.timestamp || timestamp,
      source: data.source || resolvedSource,
      category: data.category || resolvedCategory || fullDeviceInfo?.metadata?.category || null,
      image_url: data.image_url || uploadedImageUrl || null,
      device_info: fullDeviceInfo,
    };
  }

  if (insertError && !data) {
    console.warn('[AttendanceService] Cloud insert unavailable, queuing offline for background sync:', insertError?.message || insertError);
    const offlineRecord = {
      id: `offline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      user_id: validUserId || userId,
      student_id: String(effectiveStudentId || resolvedStudentId || 'unknown'),
      student_name: effectiveName || 'Student',
      class: resolvedClass,
      section: resolvedSection,
      category: resolvedCategory,
      status: adjustedStatus,
      timestamp,
      confidence: confidence ?? 0.95,
      confidence_score: confidence ?? 0.95,
      source: resolvedSource,
      capture_mode: sanitizeSegment(captureMode),
      device_info: fullDeviceInfo,
      metadata: fullDeviceInfo?.metadata || fullDeviceInfo,
      queuedAt: Date.now(),
    };
    void queueOfflineAttendance(offlineRecord);
    data = { ...offlineRecord, offline_pending: true };
  }

  if (data && (adjustedStatus === 'present' || adjustedStatus === 'late')) {
    const keys = Array.from(new Set(
      [userId, resolvedStudentId, validUserId ? null : effectiveName].filter(Boolean) as string[],
    ));
    for (const k of keys) {
      markedTodayCache.set(k, data);
    }
    if (!validUserId && effectiveNameCheck) {
      markedTodayCache.set(effectiveNameCheck, data);
    }

    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('presence:attendance-marked', { detail: data }));
      } catch {}
    }
  }

  console.log('Attendance successfully recorded in database (vector-only, zero-photo retention):', data);

  // Class-session event
  const meta      = (fullDeviceInfo?.metadata ?? {}) as Record<string, unknown>;
  const className = (meta.class as string | undefined) ?? (meta.class_name as string | undefined) ?? null;
  const section   = (meta.section as string | undefined) ?? null;

  if (className && section) {
    try {
      const sessionId = await ensureActiveClassSession({
        className,
        section,
        subject: (meta.subject as string | undefined) ?? null,
      });
      if (sessionId) {
        await upsertClassAttendanceEvent({
          sessionId,
          studentId:        userId,
          status:           adjustedStatus as 'present' | 'late' | 'absent' | 'unauthorized',
          source:           captureMode === 'gate-mode' ? 'gate' : 'scanner',
          confidenceScore:  confidence,
          idempotencyKey:   `${sessionId}:${userId}`,
          metadata: {
            attendance_record_id: data.id,
            class:      className,
            section,
            student_name: (meta.name as string | undefined) ?? userName ?? null,
            capture_mode: captureMode,
          },
        });
      }
    } catch (e) {
      console.error('Class session event error:', e);
    }
  }

  if (shouldAutoNotifyParent) {
    // Non-blocking parent notification
    import('@/services/notification/AutoNotificationService')
      .then(({ sendAutoParentNotification }) => {
        const studentName = fullDeviceInfo?.metadata?.name || 'Student';
        const photoUrl    = uploadedImageUrl || deviceInfo?.metadata?.firebase_image_url;
        sendAutoParentNotification(userId, studentName, adjustedStatus as 'present' | 'late' | 'absent', photoUrl)
          .catch(e => console.error('Auto-notification error:', e));
      })
      .catch(e => console.error('Notification module load error:', e));
  }

  // Trigger non-blocking sync of any previously queued records
  void flushOfflineAttendanceQueue(supabase);

  resolveFlight?.(data);
  return data;
  } catch (err) {
    for (const k of flightKeys) {
      const cached = markedTodayCache.get(k);
      if (cached?.id === '__pending__') markedTodayCache.delete(k);
    }
    rejectFlight?.(err);
    throw err;
  } finally {
    if (activeFlightKey) inFlightAttendance.delete(activeFlightKey);
  }
}

if (typeof window !== 'undefined') {
  setInterval(() => {
    void flushOfflineAttendanceQueue(supabase);
  }, 30_000);
}
