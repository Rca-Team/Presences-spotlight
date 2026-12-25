import { captureTelemetryEvent } from './client.ts';
import {
  bucketFps,
  bucketLighting,
  bucketRowCount,
  detectDeviceType,
  type FaceAttemptOutcome,
} from './sanitize.ts';

const FACE_ATTEMPT_THROTTLE_MS = 2500;
const lastFaceAttemptAt = new Map<FaceAttemptOutcome, number>();

export function trackKioskFaceAttempt(input: {
  outcome: FaceAttemptOutcome;
  fps?: number | null;
  lighting?: number | null;
}): void {
  const now = Date.now();
  const previous = lastFaceAttemptAt.get(input.outcome) ?? 0;
  if (now - previous < FACE_ATTEMPT_THROTTLE_MS) return;
  lastFaceAttemptAt.set(input.outcome, now);

  captureTelemetryEvent('kiosk_face_attempt', {
    outcome: input.outcome,
    fps_bucket: bucketFps(input.fps),
    lighting_bucket: bucketLighting(input.lighting),
    device_type: detectDeviceType(),
  });
}

export function trackAttendanceOfflineQueued(queueDepth: number): void {
  captureTelemetryEvent('attendance_offline_queued', {
    queue_depth: Math.max(0, Math.floor(queueDepth || 0)),
    device_type: detectDeviceType(),
  });
}

export function trackAttendanceSyncFailed(input: {
  queueDepth: number;
  errorCode?: string | number | null;
}): void {
  const rawCode = input.errorCode == null ? 'unknown' : String(input.errorCode);
  const errorCode = rawCode.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 48) || 'unknown';
  captureTelemetryEvent('attendance_sync_failed', {
    queue_depth: Math.max(0, Math.floor(input.queueDepth || 0)),
    error_code: errorCode,
    device_type: detectDeviceType(),
  });
}

export function reportSamagraExportResult(input: {
  status: 'ok' | 'failed';
  durationMs: number;
  rowCount: number;
}): void {
  captureTelemetryEvent('samagra_export_result', {
    status: input.status,
    duration_ms: Math.max(0, Math.round(input.durationMs || 0)),
    row_count_bucket: bucketRowCount(input.rowCount),
  });
}

export async function trackSamagraExportResult<T>(
  rowCount: number,
  run: () => Promise<T> | T,
): Promise<T> {
  const started = Date.now();
  try {
    const result = await run();
    reportSamagraExportResult({
      status: 'ok',
      durationMs: Date.now() - started,
      rowCount,
    });
    return result;
  } catch (error) {
    reportSamagraExportResult({
      status: 'failed',
      durationMs: Date.now() - started,
      rowCount,
    });
    throw error;
  }
}

export function resetTelemetryEventThrottlesForTests(): void {
  lastFaceAttemptAt.clear();
}
