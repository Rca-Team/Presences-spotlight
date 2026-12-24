import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import {
  APK_ASSET_NAME,
  APK_GITHUB_OWNER,
  APK_GITHUB_REPO,
  APK_RELEASE_API_URL,
  APK_RELEASE_TAG,
  checkApkAvailability,
  downloadLatestApk,
  LATEST_APK_CONFIG,
  parseGithubReleaseAssetUrl,
} from './apkDownload.ts';

const LIVE_DOWNLOAD_URL =
  'https://github.com/Rca-Team/Presences-spotlight/releases/download/latest/Presences-latest.apk';
const STALE_DOWNLOAD_URL =
  'https://github.com/Rca-Team/Presences-supabase/releases/latest/download/Presences-latest.apk';

type JsonResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};

const jsonResponse = (status: number, body: unknown): JsonResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('LATEST_APK_CONFIG', () => {
  it('points at the live Presences-spotlight rolling APK asset', () => {
    assert.equal(APK_GITHUB_OWNER, 'Rca-Team');
    assert.equal(APK_GITHUB_REPO, 'Presences-spotlight');
    assert.equal(APK_RELEASE_TAG, 'latest');
    assert.equal(APK_ASSET_NAME, 'Presences-latest.apk');
    assert.equal(LATEST_APK_CONFIG.downloadUrl, LIVE_DOWNLOAD_URL);
    assert.equal(
      LATEST_APK_CONFIG.fallbackUrl,
      'https://github.com/Rca-Team/Presences-spotlight/releases/tag/latest',
    );
    assert.equal(LATEST_APK_CONFIG.releaseApiUrl, APK_RELEASE_API_URL);
    assert.equal(
      APK_RELEASE_API_URL,
      'https://api.github.com/repos/Rca-Team/Presences-spotlight/releases/tags/latest',
    );
    assert.equal(LATEST_APK_CONFIG.assetName, 'Presences-latest.apk');
    assert.doesNotMatch(LATEST_APK_CONFIG.downloadUrl, /Presences-supabase/);
    assert.doesNotMatch(LATEST_APK_CONFIG.fallbackUrl, /Presences-supabase/);
    assert.doesNotMatch(APK_RELEASE_API_URL, /Presences-supabase/);
  });
});

describe('parseGithubReleaseAssetUrl', () => {
  it('parses tagged and latest GitHub download URLs', () => {
    assert.deepEqual(parseGithubReleaseAssetUrl(LIVE_DOWNLOAD_URL), {
      owner: 'Rca-Team',
      repo: 'Presences-spotlight',
      tag: 'latest',
      assetName: 'Presences-latest.apk',
      apiUrl: 'https://api.github.com/repos/Rca-Team/Presences-spotlight/releases/tags/latest',
    });

    assert.deepEqual(parseGithubReleaseAssetUrl(STALE_DOWNLOAD_URL), {
      owner: 'Rca-Team',
      repo: 'Presences-supabase',
      tag: 'latest',
      assetName: 'Presences-latest.apk',
      apiUrl: 'https://api.github.com/repos/Rca-Team/Presences-supabase/releases/latest',
    });
  });
});

describe('checkApkAvailability', () => {
  it('returns true when the GitHub release API lists the uploaded APK asset', async () => {
    const fetchImpl = mock.fn(async (input: RequestInfo | URL) => {
      assert.equal(String(input), APK_RELEASE_API_URL);
      return jsonResponse(200, {
        assets: [{ name: 'Presences-latest.apk', state: 'uploaded' }],
      }) as unknown as Response;
    });

    const available = await checkApkAvailability(LIVE_DOWNLOAD_URL, fetchImpl as unknown as typeof fetch);
    assert.equal(available, true);
    assert.equal(fetchImpl.mock.callCount(), 1);
  });

  it('returns false when the GitHub release or asset is missing (404)', async () => {
    const missingRelease = mock.fn(async () => jsonResponse(404, { message: 'Not Found' }) as unknown as Response);
    assert.equal(
      await checkApkAvailability(STALE_DOWNLOAD_URL, missingRelease as unknown as typeof fetch),
      false,
    );

    const missingAsset = mock.fn(async () =>
      jsonResponse(200, {
        assets: [{ name: 'Presences-release.apk', state: 'uploaded' }],
      }) as unknown as Response,
    );
    assert.equal(
      await checkApkAvailability(STALE_DOWNLOAD_URL, missingAsset as unknown as typeof fetch),
      false,
    );
  });

  it('does not treat an opaque no-cors style response as availability', async () => {
    const fetchImpl = mock.fn(async () => {
      return {
        ok: false,
        status: 0,
        type: 'opaque',
        json: async () => ({}),
      } as unknown as Response;
    });

    assert.equal(
      await checkApkAvailability('https://cdn.example.test/Presences-latest.apk', fetchImpl as unknown as typeof fetch),
      false,
    );
  });

  it('returns false when the availability request throws', async () => {
    const fetchImpl = mock.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    assert.equal(
      await checkApkAvailability(LIVE_DOWNLOAD_URL, fetchImpl as unknown as typeof fetch),
      false,
    );
  });
});

describe('downloadLatestApk', () => {
  const originalFetch = globalThis.fetch;
  const clicked: string[] = [];
  let installEvents = 0;

  beforeEach(() => {
    clicked.length = 0;
    installEvents = 0;

    const listeners = new Map<string, Set<EventListener>>();
    const defineGlobal = (name: string, value: unknown) => {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value,
      });
    };

    defineGlobal('window', {
      dispatchEvent: (event: Event) => {
        if (event.type === 'presences:trigger-install') installEvents += 1;
        listeners.get(event.type)?.forEach((listener) => listener(event));
        return true;
      },
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
    });
    defineGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14)' });
    defineGlobal('localStorage', {
      store: new Map<string, string>(),
      setItem(key: string, value: string) {
        this.store.set(key, value);
      },
      getItem(key: string) {
        return this.store.get(key) ?? null;
      },
    });
    defineGlobal('document', {
      createElement: () => {
        const link = {
          href: '',
          setAttribute(name: string, value: string) {
            if (name === 'href') link.href = value;
          },
          click() {
            clicked.push(link.href);
          },
        };
        return link;
      },
      body: {
        appendChild() {},
        removeChild() {},
      },
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('starts the APK download when the spotlight asset is available', async () => {
    globalThis.fetch = mock.fn(async () =>
      jsonResponse(200, {
        assets: [{ name: 'Presences-latest.apk', state: 'uploaded' }],
      }) as unknown as Response,
    ) as unknown as typeof fetch;

    await downloadLatestApk();

    assert.deepEqual(clicked, [LIVE_DOWNLOAD_URL]);
    assert.equal(installEvents, 0);
  });

  it('falls back to the PWA installer when the APK URL returns 404', async () => {
    globalThis.fetch = mock.fn(async () =>
      jsonResponse(404, { message: 'Not Found' }) as unknown as Response,
    ) as unknown as typeof fetch;

    await downloadLatestApk(STALE_DOWNLOAD_URL);

    assert.deepEqual(clicked, []);
    assert.equal(installEvents, 1);
  });

  it('falls back to the PWA installer when the named APK asset is absent', async () => {
    globalThis.fetch = mock.fn(async () =>
      jsonResponse(200, {
        assets: [{ name: 'Presences-release.apk', state: 'uploaded' }],
      }) as unknown as Response,
    ) as unknown as typeof fetch;

    await downloadLatestApk(STALE_DOWNLOAD_URL);

    assert.deepEqual(clicked, []);
    assert.equal(installEvents, 1);
  });
});
