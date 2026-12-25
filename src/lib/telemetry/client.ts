/**
 * Optional PostHog Free telemetry.
 * Events + sanitised error tracking only. Autocapture and session replay stay off.
 * If VITE_POSTHOG_KEY is unset, every call is a silent no-op.
 */

import {
  currentRoutePath,
  detectDeviceType,
  sanitizeErrorPayload,
  sanitizeEventProperties,
} from './sanitize.ts';

type PostHogLike = {
  init: (key: string, options: Record<string, unknown>) => void;
  capture: (event: string, properties?: Record<string, unknown>) => void;
};

const DEFAULT_HOST = 'https://us.i.posthog.com';
const APP_VERSION = 'v2.4.2';

let initialized = false;
let enabled = false;
let client: PostHogLike | null = null;
let initPromise: Promise<boolean> | null = null;

function readEnv(name: 'VITE_POSTHOG_KEY' | 'VITE_POSTHOG_HOST'): string {
  try {
    const viteEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
    const fromVite = viteEnv?.[name];
    if (typeof fromVite === 'string' && fromVite.trim()) return fromVite.trim();
  } catch {
    /* node tests */
  }
  if (typeof process !== 'undefined' && process.env?.[name]) {
    return String(process.env[name]).trim();
  }
  return '';
}

export function getPostHogKey(): string {
  return readEnv('VITE_POSTHOG_KEY');
}

export function getPostHogHost(): string {
  return readEnv('VITE_POSTHOG_HOST') || DEFAULT_HOST;
}

export function isTelemetryConfigured(): boolean {
  return Boolean(getPostHogKey());
}

export function isTelemetryReady(): boolean {
  return enabled && Boolean(client);
}

async function loadPostHog(): Promise<PostHogLike | null> {
  try {
    const mod = await import('posthog-js');
    return (mod.default || mod) as unknown as PostHogLike;
  } catch {
    return null;
  }
}

export async function initOptionalTelemetry(): Promise<boolean> {
  if (initialized) return enabled;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    initialized = true;
    const key = getPostHogKey();
    if (!key) {
      enabled = false;
      client = null;
      return false;
    }

    if (typeof window === 'undefined') {
      enabled = false;
      return false;
    }

    const posthog = await loadPostHog();
    if (!posthog) {
      enabled = false;
      return false;
    }

    try {
      posthog.init(key, {
        api_host: getPostHogHost(),
        autocapture: false,
        capture_pageview: false,
        capture_pageleave: false,
        disable_session_recording: true,
        disable_surveys: true,
        persistence: 'memory',
        persistence_name: 'presences_ph_mem',
        respect_dnt: true,
        ip: false,
        property_blacklist: ['$ip', '$initial_referrer', '$referrer'],
        loaded: (ph: { opt_out_capturing?: () => void }) => {
          void ph;
        },
      });
      client = posthog;
      enabled = true;
      return true;
    } catch {
      client = null;
      enabled = false;
      return false;
    }
  })();

  return initPromise;
}

function baseProperties(): Record<string, string> {
  return {
    route: currentRoutePath(),
    platform: detectDeviceType({
      capacitorPlatform:
        typeof window !== 'undefined'
          ? (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.() || null
          : null,
      isNative:
        typeof window !== 'undefined'
          ? Boolean((window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.())
          : false,
    }),
    app_version: APP_VERSION,
  };
}

export function captureTelemetryEvent(
  event: string,
  properties?: Record<string, unknown>,
): boolean {
  if (!isTelemetryConfigured()) return false;
  if (!enabled || !client) {
    void initOptionalTelemetry().then((ok) => {
      if (ok) captureTelemetryEvent(event, properties);
    });
    return false;
  }

  try {
    client.capture(event, {
      ...baseProperties(),
      ...sanitizeEventProperties(properties),
    });
    return true;
  } catch {
    return false;
  }
}

export function captureSanitizedCrash(error: unknown, extra?: Record<string, unknown>): boolean {
  const sanitised = sanitizeErrorPayload(error);
  return captureTelemetryEvent('ui_crash_captured', {
    ...sanitised,
    ...extra,
  });
}

/** Test-only reset so unit tests can re-evaluate env + init state. */
export function resetTelemetryForTests(): void {
  initialized = false;
  enabled = false;
  client = null;
  initPromise = null;
}
