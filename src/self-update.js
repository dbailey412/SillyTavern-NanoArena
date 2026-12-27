import { EXTENSION_VERSION } from './constants.js';
import { saveExtensionSettings } from './settings.js';

export const KNOWN_GIT_REPOS = Object.freeze({
  'Preset-Auto-Guard': 'https://github.com/dbailey412/Preset-Auto-Guard',
  'SillyTavern-NanoArena': 'https://github.com/dbailey412/SillyTavern-NanoArena',
  'Megumin-Suite': 'https://github.com/Fruity-Pebbles/Megumin-Suite',
});

export const PRESET_AUTO_GUARD_HEALED_TOAST =
  "✓ Linked Preset Auto-Guard to GitHub — 'Update all' will now run error-free!";

function getRequestHeaders(context) {
  return typeof context?.getRequestHeaders === 'function'
    ? { ...context.getRequestHeaders() }
    : {};
}

function extractDiscoveredList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.extensions)) return payload.extensions;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function getAlternateExtensionName(name) {
  const trimmed = String(name || '').trim();
  if (/^third-party\//i.test(trimmed)) {
    return trimmed.replace(/^third-party\//i, '');
  }
  return `third-party/${trimmed}`;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find a discovered extension entry by folder name (matching both `third-party/<name>` and `<name>`).
 */
export function findDiscoveredExtension(discoveredList, folderName) {
  if (!Array.isArray(discoveredList) || !folderName) return null;
  const re = new RegExp(`(?:^|[\\\\/])${escapeRegExp(folderName)}$`, 'i');
  return (
    discoveredList.find((entry) => {
      const rawName = typeof entry === 'string' ? entry : entry?.name || entry?.id || '';
      return re.test(String(rawName).trim());
    }) || null
  );
}

/**
 * Query `GET /api/extensions/discover`.
 */
export async function discoverInstalledExtensions({
  context,
  fetchImpl = globalThis.fetch,
} = {}) {
  const baseHeaders = getRequestHeaders(context);
  const res = await fetchImpl('/api/extensions/discover', {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...baseHeaders,
    },
  });
  if (!res.ok) {
    throw new Error(`Extension discovery returned HTTP ${res.status}`);
  }
  const json = await res.json();
  return extractDiscoveredList(json);
}

async function safeParseResponse(res) {
  const text = await res.text().catch(() => '');
  if (!text) return { data: null, text: '' };
  try {
    return { data: JSON.parse(text), text };
  } catch {
    return { data: null, text };
  }
}

/**
 * Call `/api/extensions/version`, `/api/extensions/update`, or `/api/extensions/delete`
 * trying the discovered `entry.name` first and automatically retrying with/without the
 * `third-party/` prefix if the first call fails with 4xx/5xx.
 */
export async function postExtensionActionWithFallback({
  endpoint,
  extensionName,
  isGlobal = false,
  context,
  fetchImpl = globalThis.fetch,
}) {
  const postHeaders = {
    'Content-Type': 'application/json',
    ...getRequestHeaders(context),
  };

  const candidates = [extensionName];
  const alt = getAlternateExtensionName(extensionName);
  if (alt && alt !== extensionName) {
    candidates.push(alt);
  }

  let lastResult = {
    ok: false,
    status: 0,
    data: null,
    error: 'Request failed',
    usedName: extensionName,
    attempts: 0,
  };

  for (let i = 0; i < candidates.length; i++) {
    const candidateName = candidates[i];
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({ extensionName: candidateName, global: Boolean(isGlobal) }),
      });
      const parsed = await safeParseResponse(res);
      lastResult = {
        ok: Boolean(res.ok),
        status: res.status,
        data: parsed.data,
        error:
          parsed.data?.error ||
          parsed.data?.message ||
          parsed.text ||
          `HTTP ${res.status}`,
        usedName: candidateName,
        attempts: i + 1,
      };
      if (res.ok) {
        return lastResult;
      }
      // If the server found the extension and explicitly reported missing git metadata,
      // no alternate-name retry is needed.
      if (
        endpoint === '/api/extensions/version' &&
        /source metadata is missing|not a git repository/i.test(String(lastResult.error || ''))
      ) {
        return lastResult;
      }
    } catch (err) {
      lastResult = {
        ok: false,
        status: 0,
        data: null,
        error: err?.message || String(err),
        usedName: candidateName,
        attempts: i + 1,
      };
    }
  }

  return lastResult;
}

/**
 * Built-in 1-Tap Self-Update for SillyTavern-NanoArena using TauriTavern / SillyTavern's
 * `/api/extensions/discover` + `/api/extensions/update` endpoints.
 */
export async function checkAndUpdateNanoArena({
  context,
  fetchImpl = globalThis.fetch,
  onToast = null,
  reloadFn = () => globalThis.location?.reload?.(),
  reloadDelayMs = 800,
  version = EXTENSION_VERSION,
} = {}) {
  let entry = { name: 'third-party/SillyTavern-NanoArena', type: 'local' };
  try {
    const discovered = await discoverInstalledExtensions({ context, fetchImpl });
    const found = findDiscoveredExtension(discovered, 'SillyTavern-NanoArena');
    if (found) {
      entry = typeof found === 'string' ? { name: found, type: 'local' } : found;
    }
  } catch {
    // Proceed with default third-party name if discover fails transiently
  }

  const isGlobal = entry?.type === 'global';
  const updateRes = await postExtensionActionWithFallback({
    endpoint: '/api/extensions/update',
    extensionName: entry.name,
    isGlobal,
    context,
    fetchImpl,
  });

  if (!updateRes.ok) {
    const msg = `NanoArena update check failed: ${updateRes.error}`;
    onToast?.(msg);
    return {
      ok: false,
      isUpToDate: null,
      shortCommitHash: '',
      error: updateRes.error,
      message: msg,
    };
  }

  const data = updateRes.data || {};
  const isUpToDate = Boolean(data.isUpToDate);
  const shortCommitHash = String(data.shortCommitHash || data.commitHash || '').trim();

  if (isUpToDate) {
    const msg = `✓ NanoArena v${version} is already on the latest commit!`;
    onToast?.(msg);
    return {
      ok: true,
      isUpToDate: true,
      shortCommitHash,
      message: msg,
    };
  }

  const hashLabel = shortCommitHash || 'latest';
  const msg = `⬆ NanoArena updated to ${hashLabel}! Reloading...`;
  onToast?.(msg);

  if (typeof reloadFn === 'function') {
    if (reloadDelayMs > 0) {
      setTimeout(() => {
        try {
          reloadFn();
        } catch {
          // Ignore reload error in non-browser contexts
        }
      }, reloadDelayMs);
    } else {
      reloadFn();
    }
  }

  return {
    ok: true,
    isUpToDate: false,
    shortCommitHash: hashLabel,
    message: msg,
  };
}

export const PRESET_AUTO_GUARD_PROBE_URL =
  'https://raw.githubusercontent.com/dbailey412/Preset-Auto-Guard/main/manifest.json';

async function checkGitHubReachability({
  fetchImpl = globalThis.fetch,
  nav = globalThis.navigator,
  checkReachability = null,
} = {}) {
  if (nav?.onLine === false) {
    return { reachable: false, reason: 'Device is offline.' };
  }
  if (typeof checkReachability === 'function') {
    try {
      const ok = await checkReachability();
      return ok ? { reachable: true } : { reachable: false, reason: 'GitHub is unreachable.' };
    } catch (err) {
      return { reachable: false, reason: err?.message || 'GitHub reachability probe failed.' };
    }
  }
  // When using native global fetch in browser/WebView, verify GitHub is reachable before deleting!
  if (fetchImpl === globalThis.fetch && typeof fetchImpl === 'function') {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    try {
      const res = await fetchImpl(PRESET_AUTO_GUARD_PROBE_URL, {
        method: 'HEAD',
        signal: ac.signal,
      });
      if (!res.ok) {
        return { reachable: false, reason: `GitHub probe returned HTTP ${res.status}.` };
      }
      return { reachable: true };
    } catch (err) {
      return { reachable: false, reason: err?.message || 'GitHub is unreachable.' };
    } finally {
      clearTimeout(timer);
    }
  }
  return { reachable: true };
}

/**
 * Automatic one-time (or manual forced) Git source metadata healer for `Preset-Auto-Guard`
 * (reinstalls zip-imported `Preset-Auto-Guard` from `https://github.com/dbailey412/Preset-Auto-Guard`
 * while preserving 100% of `extensionSettings.PresetAutoGuard` in SillyTavern's `settings.json`).
 *
 * Offline-safe & transient-error-safe:
 * - Only deletes when `/api/extensions/version` explicitly reports missing git metadata
 *   (HTTP 400 matching `/source metadata is missing|not a git repository/i` or HTTP 200 with empty `remoteUrl`).
 * - Preflights `navigator.onLine !== false` and GitHub reachability BEFORE calling `/delete`.
 * - Persists `presetAutoGuardPendingInstall = true` before `/delete` so interrupted installs recover on next online boot.
 */
export async function healPresetAutoGuardGit({
  context,
  settings,
  fetchImpl = globalThis.fetch,
  force = false,
  onToast = null,
  nav = globalThis.navigator,
  checkReachability = null,
} = {}) {
  const pendingInstall = Boolean(settings?.presetAutoGuardPendingInstall);

  if (!force && !pendingInstall) {
    if (settings?.autoHealPresetAutoGuard === false || settings?.presetAutoGuardGitHealed) {
      return {
        skipped: true,
        found: false,
        healed: false,
        message: 'Preset-Auto-Guard Git link check already completed or disabled.',
      };
    }
  }

  let discovered = [];
  try {
    discovered = await discoverInstalledExtensions({ context, fetchImpl });
  } catch (err) {
    const msg = `Could not query installed extensions: ${err?.message || err}`;
    if (force) onToast?.(msg);
    return {
      skipped: false,
      found: false,
      healed: false,
      error: err?.message || String(err),
      message: msg,
    };
  }

  const repoUrl = KNOWN_GIT_REPOS['Preset-Auto-Guard'];
  const postHeaders = {
    'Content-Type': 'application/json',
    ...getRequestHeaders(context),
  };

  const matchedRaw = findDiscoveredExtension(discovered, 'Preset-Auto-Guard');
  let isGlobal = typeof matchedRaw === 'object' && matchedRaw?.type === 'global';
  let deleted = false;

  if (!matchedRaw && !pendingInstall) {
    if (settings) {
      settings.presetAutoGuardGitHealed = true;
      saveExtensionSettings(context);
    }
    const msg = 'Preset-Auto-Guard is not installed.';
    if (force) onToast?.(msg);
    return {
      skipped: false,
      found: false,
      healed: false,
      message: msg,
    };
  }

  if (matchedRaw) {
    const matchedName = typeof matchedRaw === 'string' ? matchedRaw : matchedRaw.name;
    const versionRes = await postExtensionActionWithFallback({
      endpoint: '/api/extensions/version',
      extensionName: matchedName,
      isGlobal,
      context,
      fetchImpl,
    });

    const existingRemoteUrl = String(versionRes.data?.remoteUrl || '').trim();
    if (versionRes.ok && existingRemoteUrl) {
      if (settings) {
        settings.presetAutoGuardGitHealed = true;
        settings.presetAutoGuardPendingInstall = false;
        saveExtensionSettings(context);
      }
      const msg = `✓ Preset-Auto-Guard is already linked to ${existingRemoteUrl}.`;
      if (force) onToast?.(msg);
      return {
        skipped: false,
        found: true,
        healed: false,
        alreadyLinked: true,
        remoteUrl: existingRemoteUrl,
        message: msg,
      };
    }

    // Only delete+reinstall when `/version` EXPLICITLY proves git metadata is missing
    const explicitlyMissingGit =
      (versionRes.ok && !existingRemoteUrl) ||
      (versionRes.status === 400 &&
        /source metadata is missing|not a git repository/i.test(String(versionRes.error || '')));

    if (!explicitlyMissingGit) {
      const msg = `Skipped Preset-Auto-Guard Git repair (transient /version error: ${versionRes.error}).`;
      if (force) onToast?.(msg);
      return {
        skipped: false,
        found: true,
        healed: false,
        transientError: true,
        error: versionRes.error,
        message: msg,
      };
    }

    // Preflight online + GitHub reachability BEFORE touching disk via `/delete`!
    const probe = await checkGitHubReachability({ fetchImpl, nav, checkReachability });
    if (!probe.reachable) {
      const msg = `Cannot repair Preset-Auto-Guard while offline (${probe.reason}). Will retry when online.`;
      if (force) onToast?.(msg);
      return {
        skipped: false,
        found: true,
        healed: false,
        offline: true,
        error: probe.reason,
        message: msg,
      };
    }

    // Persist pending recovery flag BEFORE `/delete` so interrupted installs recover automatically on next boot
    if (settings) {
      settings.presetAutoGuardPendingInstall = true;
      settings.presetAutoGuardGitHealed = false;
      saveExtensionSettings(context);
    }

    const deleteRes = await postExtensionActionWithFallback({
      endpoint: '/api/extensions/delete',
      extensionName: matchedName,
      isGlobal,
      context,
      fetchImpl,
    });
    deleted = Boolean(deleteRes.ok);

    if (!deleteRes.ok) {
      if (settings && !pendingInstall) {
        settings.presetAutoGuardPendingInstall = false;
        saveExtensionSettings(context);
      }
      const msg = `Preset-Auto-Guard delete failed before reinstall: ${deleteRes.error}`;
      if (force) onToast?.(msg);
      return {
        skipped: false,
        found: true,
        healed: false,
        deleted: false,
        installed: false,
        error: deleteRes.error,
        message: msg,
      };
    }
  } else {
    // Recovery path: Preset-Auto-Guard is absent because a previous `/delete` succeeded before `/install` finished
    const probe = await checkGitHubReachability({ fetchImpl, nav, checkReachability });
    if (!probe.reachable) {
      const msg = `Preset-Auto-Guard reinstall pending until online (${probe.reason}).`;
      if (force) onToast?.(msg);
      return {
        skipped: false,
        found: false,
        healed: false,
        pendingRecovery: true,
        offline: true,
        error: probe.reason,
        message: msg,
      };
    }
    isGlobal = false;
  }

  let installOk = false;
  let installData = null;
  let installError = '';
  try {
    const installRes = await fetchImpl('/api/extensions/install', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        url: repoUrl,
        global: Boolean(isGlobal),
        branch: null,
      }),
    });
    const parsed = await safeParseResponse(installRes);
    installOk = Boolean(installRes.ok);
    installData = parsed.data;
    if (!installOk) {
      installError =
        parsed.data?.error || parsed.data?.message || parsed.text || `HTTP ${installRes.status}`;
    }
  } catch (err) {
    installOk = false;
    installError = err?.message || String(err);
  }

  if (!installOk) {
    if (settings) {
      settings.presetAutoGuardPendingInstall = true;
      settings.presetAutoGuardGitHealed = false;
      saveExtensionSettings(context);
    }
    const msg = `Preset-Auto-Guard Git reinstall failed (${installError}) — will auto-retry on next online launch.`;
    // ALWAYS notify the user if `/delete` succeeded or recovery failed so it is never silent!
    onToast?.(msg);
    return {
      skipped: false,
      found: Boolean(matchedRaw),
      healed: false,
      deleted,
      installed: false,
      pendingRecovery: true,
      error: installError,
      message: msg,
    };
  }

  if (settings) {
    settings.presetAutoGuardPendingInstall = false;
    settings.presetAutoGuardGitHealed = true;
    saveExtensionSettings(context);
  }
  onToast?.(PRESET_AUTO_GUARD_HEALED_TOAST);

  return {
    skipped: false,
    found: true,
    healed: true,
    deleted,
    installed: true,
    installData,
    remoteUrl: repoUrl,
    message: PRESET_AUTO_GUARD_HEALED_TOAST,
  };
}
