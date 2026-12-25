import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  bucketFps,
  bucketLighting,
  bucketRowCount,
  detectDeviceType,
  sanitizeErrorPayload,
  sanitizeEventProperties,
  sanitizeTelemetryText,
} from './sanitize.ts';
import {
  captureTelemetryEvent,
  initOptionalTelemetry,
  isTelemetryConfigured,
  resetTelemetryForTests,
} from './client.ts';
import { trackKioskFaceAttempt, resetTelemetryEventThrottlesForTests } from './events.ts';

const ORIGINAL_KEY = process.env.VITE_POSTHOG_KEY;
const ORIGINAL_HOST = process.env.VITE_POSTHOG_HOST;

describe('telemetry sanitisation', () => {
  it('strips emails, ids, photos, phones, and named student fields', () => {
    const cleaned = sanitizeTelemetryText(
      'Crash for student_name: Asha Rao user 123e4567-e89b-12d3-a456-426614174000 email parent@school.test phone +91 98765 43210 photo data:image/jpeg;base64,abcd1234==',
    );
    assert.equal(cleaned.includes('Asha Rao'), false);
    assert.equal(cleaned.includes('123e4567-e89b-12d3-a456-426614174000'), false);
    assert.equal(cleaned.includes('parent@school.test'), false);
    assert.equal(cleaned.includes('98765'), false);
    assert.equal(cleaned.includes('data:image'), false);
    assert.match(cleaned, /\[name\]|\[id\]|\[email\]|\[phone\]|\[image\]/);
  });

  it('drops blocked PII property keys from event payloads', () => {
    const cleaned = sanitizeEventProperties({
      outcome: 'matched',
      student_name: 'Asha Rao',
      user_id: '123e4567-e89b-12d3-a456-426614174000',
      image_url: 'https://cdn.example/face.jpg',
      queue_depth: 4,
    });
    assert.deepEqual(cleaned, { outcome: 'matched', queue_depth: 4 });
  });

  it('sanitises crash payloads without keeping raw stacks of identifiers', () => {
    const error = new Error('Failed for student_id: KV-1022 and asha@school.test');
    error.stack = `${error.message}\n    at mark (https://presences.dev/kiosk?student=Asha)`;
    const payload = sanitizeErrorPayload(error);
    assert.equal(payload.error_message.includes('asha@school.test'), false);
    assert.equal(payload.error_stack.includes('student=Asha'), false);
  });

  it('buckets fps, lighting, and export row counts coarsely', () => {
    assert.equal(bucketFps(8), 'low');
    assert.equal(bucketFps(22), 'medium');
    assert.equal(bucketFps(40), 'high');
    assert.equal(bucketLighting(20), 'low');
    assert.equal(bucketRowCount(0), '0');
    assert.equal(bucketRowCount(12), '11-50');
    assert.equal(bucketRowCount(1500), '1000+');
  });

  it('classifies device type without using student identity', () => {
    assert.equal(detectDeviceType({ userAgent: 'Mozilla/5.0 (Linux; Android 14)' }), 'android');
    assert.equal(detectDeviceType({ userAgent: 'Mozilla/5.0 Raspberry Pi' }), 'rpi');
    assert.equal(detectDeviceType({ userAgent: 'Mozilla/5.0 (Windows NT 10.0)' }), 'web');
  });
});

describe('optional PostHog no-op', () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    fetchCalls = 0;
    resetTelemetryForTests();
    resetTelemetryEventThrottlesForTests();
    delete process.env.VITE_POSTHOG_KEY;
    delete process.env.VITE_POSTHOG_HOST;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    resetTelemetryForTests();
    if (ORIGINAL_KEY === undefined) delete process.env.VITE_POSTHOG_KEY;
    else process.env.VITE_POSTHOG_KEY = ORIGINAL_KEY;
    if (ORIGINAL_HOST === undefined) delete process.env.VITE_POSTHOG_HOST;
    else process.env.VITE_POSTHOG_HOST = ORIGINAL_HOST;
    globalThis.fetch = originalFetch;
  });

  it('does not initialise, capture, or call the network when the key is missing', async () => {
    const warnings: unknown[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    console.log = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      assert.equal(isTelemetryConfigured(), false);
      assert.equal(await initOptionalTelemetry(), false);
      assert.equal(captureTelemetryEvent('kiosk_face_attempt', { outcome: 'matched' }), false);
      trackKioskFaceAttempt({ outcome: 'unmatched' });
      assert.equal(fetchCalls, 0);
      assert.equal(warnings.length, 0);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });
});
