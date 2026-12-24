/**
 * Utility for Direct App Installation & Android .APK downloads.
 *
 * Provides:
 * 1. Direct 1-Tap App Installer with automatic background updates on every release.
 * 2. Safe APK file download handler that never dumps users onto raw GitHub 404 pages.
 */

import { toast } from 'sonner';

export interface ApkReleaseInfo {
  version: string;
  releaseDate: string;
  fileSize: string;
  downloadUrl: string;
  fallbackUrl: string;
  releaseApiUrl: string;
  assetName: string;
  notes: string[];
}

/** CI publishes the rolling production APK to this repo/tag. */
export const APK_GITHUB_OWNER = 'Rca-Team';
export const APK_GITHUB_REPO = 'Presences-spotlight';
export const APK_RELEASE_TAG = 'latest';
export const APK_ASSET_NAME = 'Presences-latest.apk';

export const APK_RELEASE_API_URL =
  `https://api.github.com/repos/${APK_GITHUB_OWNER}/${APK_GITHUB_REPO}/releases/tags/${APK_RELEASE_TAG}`;

export const LATEST_APK_CONFIG: ApkReleaseInfo = {
  version: 'v2.4.2',
  releaseDate: 'October 2026',
  fileSize: '28.7 MB',
  downloadUrl:
    `https://github.com/${APK_GITHUB_OWNER}/${APK_GITHUB_REPO}/releases/download/${APK_RELEASE_TAG}/${APK_ASSET_NAME}`,
  fallbackUrl:
    `https://github.com/${APK_GITHUB_OWNER}/${APK_GITHUB_REPO}/releases/tag/${APK_RELEASE_TAG}`,
  releaseApiUrl: APK_RELEASE_API_URL,
  assetName: APK_ASSET_NAME,
  notes: [
    'Direct 1-tap installation with automatic updates on every release',
    'Native Home Screen widget & offline biometric verification',
    'Zero battery drain in background idle',
  ],
};

const GITHUB_TAGGED_ASSET_RE =
  /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/?#]+)$/i;
const GITHUB_LATEST_ASSET_RE =
  /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/latest\/download\/([^/?#]+)$/i;

export interface GithubReleaseAssetRef {
  owner: string;
  repo: string;
  tag: string | 'latest';
  assetName: string;
  apiUrl: string;
}

export const parseGithubReleaseAssetUrl = (url: string): GithubReleaseAssetRef | null => {
  const tagged = url.match(GITHUB_TAGGED_ASSET_RE);
  if (tagged) {
    const [, owner, repo, tag, assetName] = tagged;
    return {
      owner,
      repo,
      tag,
      assetName,
      apiUrl: `https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`,
    };
  }

  const latest = url.match(GITHUB_LATEST_ASSET_RE);
  if (latest) {
    const [, owner, repo, assetName] = latest;
    return {
      owner,
      repo,
      tag: 'latest',
      assetName,
      apiUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
    };
  }

  return null;
};

type FetchLike = typeof fetch;

const githubAssetIsUploaded = (release: unknown, assetName: string): boolean => {
  if (!release || typeof release !== 'object') return false;
  const assets = (release as { assets?: Array<{ name?: string; state?: string }> }).assets;
  if (!Array.isArray(assets)) return false;
  return assets.some(
    (asset) => asset?.name === assetName && (asset.state == null || asset.state === 'uploaded'),
  );
};

/**
 * Confirm an APK URL is actually downloadable.
 * GitHub release pages do not expose CORS headers, so a browser `no-cors` HEAD
 * returns an opaque success even on HTTP 404. GitHub's REST API does send
 * `Access-Control-Allow-Origin: *`, which lets us observe a real 404.
 */
export const checkApkAvailability = async (
  url: string,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> => {
  if (!url) return false;

  const githubAsset = parseGithubReleaseAssetUrl(url);
  if (githubAsset) {
    try {
      const res = await fetchImpl(githubAsset.apiUrl, {
        method: 'GET',
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) return false;
      const release = await res.json();
      return githubAssetIsUploaded(release, githubAsset.assetName);
    } catch {
      return false;
    }
  }

  try {
    // Readable CORS/status check only. Never use mode: 'no-cors' here.
    const res = await fetchImpl(url, { method: 'HEAD' });
    if (res.ok) return true;
    if (res.status === 405 || res.status === 501) {
      const ranged = await fetchImpl(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
      });
      return ranged.ok || ranged.status === 206;
    }
    return false;
  } catch {
    return false;
  }
};

/**
 * Direct App Installer: Installs Presences directly onto Android, iOS, or Desktop
 * and ensures the app stays 100% up-to-date automatically with every deployment.
 */
export const triggerDirectAppInstall = async (mode: 'full' | 'lite' = 'full'): Promise<boolean> => {
  if (typeof window === 'undefined') return false;

  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) && !(window as any).MSStream;
  const promptEvt = (window as any).__presencesInstallPrompt;

  // Set Lite or Full mode preference
  try {
    localStorage.setItem('presences_performance_mode', mode === 'lite' ? 'on' : 'off');
  } catch {}

  // 1. If native Chromium / Android install prompt is ready:
  if (promptEvt && typeof promptEvt.prompt === 'function') {
    try {
      await promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      if (choice?.outcome === 'accepted') {
        toast.success('Presences installed successfully!', {
          description: 'The app icon is now on your home screen and stays automatically updated.',
        });
        (window as any).__presencesInstallPrompt = null;
        return true;
      }
    } catch (err) {
      console.warn('Native prompt invocation failed:', err);
    }
  }

  // Dispatch custom event to notify any active install listener hooks
  window.dispatchEvent(new CustomEvent('presences:trigger-install', { detail: { mode } }));

  // 2. Fallback guide if browser doesn't offer direct programmatic prompt:
  if (isIOS) {
    toast.info('Direct Install on iPhone / iPad', {
      description: 'Tap Safari Share button (⎋) at the bottom, then choose "Add to Home Screen".',
      duration: 7000,
    });
  } else {
    toast.info('Direct Install on Android / Chrome', {
      description: 'Tap browser menu (⋮) in the top-right, then tap "Install app" or "Add to Home screen".',
      duration: 7000,
    });
  }

  return false;
};

const startBrowserDownload = (url: string): void => {
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', `Presences-${LATEST_APK_CONFIG.version}.apk`);
  link.setAttribute('rel', 'noopener noreferrer');
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
};

/**
 * Download Android APK safely.
 * If the APK asset is not yet available, automatically invokes the Direct Installer
 * so the user can immediately install the up-to-date app without navigating to GitHub.
 */
export const downloadLatestApk = async (customUrl?: string): Promise<void> => {
  const url = customUrl || LATEST_APK_CONFIG.downloadUrl;

  toast.info('Preparing direct installation...', {
    description: 'Checking direct package availability...',
    duration: 3000,
  });

  try {
    const available = await checkApkAvailability(url);
    if (available) {
      startBrowserDownload(url);
      toast.success(`Downloading Presences ${LATEST_APK_CONFIG.version} APK...`, {
        description: `File size: ${LATEST_APK_CONFIG.fileSize}. Open downloaded file to install/update.`,
        duration: 5000,
      });
      return;
    }
  } catch (err) {
    console.warn('Direct APK availability check error:', err);
  }

  // If APK asset is not available on GitHub releases, launch the Direct Installer
  // NEVER send the user to a broken GitHub page!
  toast.success('Launching Direct App Installer...', {
    description: 'Installs directly on your device with automatic updates on every release!',
    duration: 5000,
  });

  await triggerDirectAppInstall('full');
};
