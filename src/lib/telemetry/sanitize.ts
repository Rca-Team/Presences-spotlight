/**
 * Privacy-safe telemetry helpers.
 * Strips student PII, photos, and identifiers before any crash or reliability event leaves the device.
 */

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const DATA_URL_RE = /data:[a-z0-9.+/-]+;base64,[a-z0-9+/=\s]+/gi;
const BEARER_RE = /\b(bearer\s+)[a-z0-9._\-+=/]+/gi;
const LONG_TOKEN_RE = /\b[a-z0-9_-]{24,}\b/gi;
const PHONE_RE = /\b(?:\+?\d[\d\s-]{8,}\d)\b/g;
const ADMISSION_RE = /\b(?:adm(?:ission)?(?:[_\s-]?no)?|roll(?:[_\s-]?no)?|student[_\s-]?id|employee[_\s-]?id)[:#\s-]*[a-z0-9/-]{2,}\b/gi;
const NAMED_FIELD_RE = /\b(?:student[_\s-]?name|full[_\s-]?name|display[_\s-]?name|parent[_\s-]?name|name)\s*[:=]\s*["']?[^"',}\n]+/gi;
const URL_QUERY_RE = /(https?:\/\/[^\s"'?]+)\?[^\s"']+/gi;

const MAX_MESSAGE_LEN = 280;
const MAX_STACK_LEN = 1200;

export type DeviceType = 'web' | 'android' | 'rpi';
export type FaceAttemptOutcome = 'matched' | 'unmatched' | 'low_confidence';
export type CoarseBucket = 'low' | 'medium' | 'high' | 'unknown';
export type RowCountBucket = '0' | '1-10' | '11-50' | '51-200' | '201-1000' | '1000+';

export function sanitizeTelemetryText(input: unknown, maxLen = MAX_MESSAGE_LEN): string {
  let text = String(input ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  text = text
    .replace(DATA_URL_RE, '[image]')
    .replace(EMAIL_RE, '[email]')
    .replace(UUID_RE, '[id]')
    .replace(BEARER_RE, '$1[token]')
    .replace(PHONE_RE, '[phone]')
    .replace(ADMISSION_RE, '[student-ref]')
    .replace(NAMED_FIELD_RE, '[name]')
    .replace(URL_QUERY_RE, '$1')
    .replace(LONG_TOKEN_RE, '[token]');

  if (text.length > maxLen) {
    return `${text.slice(0, maxLen - 1)}…`;
  }
  return text;
}

export function sanitizeErrorPayload(error: unknown, stack?: string | null): {
  error_name: string;
  error_message: string;
  error_stack: string;
} {
  const err = error instanceof Error ? error : null;
  const name = sanitizeTelemetryText(err?.name || (error as { name?: string })?.name || 'Error', 64) || 'Error';
  const message = sanitizeTelemetryText(err?.message || error || 'Unknown error');
  const rawStack = stack || err?.stack || '';
  return {
    error_name: name,
    error_message: message,
    error_stack: sanitizeTelemetryText(rawStack, MAX_STACK_LEN),
  };
}

export function bucketFps(fps?: number | null): CoarseBucket {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) return 'unknown';
  if (fps < 15) return 'low';
  if (fps < 28) return 'medium';
  return 'high';
}

export function bucketLighting(luma?: number | null): CoarseBucket {
  if (typeof luma !== 'number' || !Number.isFinite(luma)) return 'unknown';
  if (luma < 50) return 'low';
  if (luma < 140) return 'medium';
  return 'high';
}

export function bucketRowCount(count?: number | null): RowCountBucket {
  const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (n <= 0) return '0';
  if (n <= 10) return '1-10';
  if (n <= 50) return '11-50';
  if (n <= 200) return '51-200';
  if (n <= 1000) return '201-1000';
  return '1000+';
}

export function detectDeviceType(input?: {
  userAgent?: string;
  capacitorPlatform?: string | null;
  isNative?: boolean;
}): DeviceType {
  const ua = (input?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')).toLowerCase();
  const platform = (input?.capacitorPlatform ?? '').toLowerCase();

  if (
    ua.includes('raspberry') ||
    ua.includes('rpi') ||
    ua.includes('raspbian') ||
    (typeof window !== 'undefined' && Boolean((window as { __PRESENCES_RPI__?: boolean }).__PRESENCES_RPI__))
  ) {
    return 'rpi';
  }

  if (platform === 'android' || (input?.isNative && ua.includes('android')) || ua.includes('android')) {
    return 'android';
  }

  return 'web';
}

export function currentRoutePath(): string {
  if (typeof window === 'undefined') return '/';
  try {
    return window.location.pathname || '/';
  } catch {
    return '/';
  }
}

const BLOCKED_PROPERTY_KEYS = new Set([
  'name',
  'student_name',
  'studentName',
  'full_name',
  'fullName',
  'display_name',
  'email',
  'phone',
  'parent_name',
  'parent_phone',
  'parent_email',
  'user_id',
  'userId',
  'student_id',
  'studentId',
  'employee_id',
  'employeeId',
  'admission_number',
  'photo',
  'image',
  'image_url',
  'imageUrl',
  'avatar',
  'avatar_url',
  'descriptor',
  'face',
]);

export function sanitizeEventProperties(
  properties: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!properties) return out;

  for (const [key, value] of Object.entries(properties)) {
    if (BLOCKED_PROPERTY_KEYS.has(key)) continue;
    if (value == null) continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
      continue;
    }
    if (typeof value === 'boolean') {
      out[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      const cleaned = sanitizeTelemetryText(value, 160);
      if (cleaned) out[key] = cleaned;
    }
  }
  return out;
}
