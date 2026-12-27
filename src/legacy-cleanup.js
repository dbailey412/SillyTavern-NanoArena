import { saveExtensionSettings } from './settings.js';
export { KNOWN_GIT_REPOS, PRESET_AUTO_GUARD_HEALED_TOAST, healPresetAutoGuardGit } from './self-update.js';

export const LEGACY_GG_DISABLED_ID = 'third-party/GuidedGenerations-Extension';
export const LEGACY_GG_TOAST =
  'Removed legacy GuidedGenerations — replaced by NanoArena v2.0 Steering & Revise.';

const GG_SUFFIX_RE = /(?:^|[\\/])guidedgenerations-extension$/i;

/**
 * Determine if an entry from `/api/extensions/discover` represents `GuidedGenerations-Extension`.
 */
export function isGuidedGenerationsEntry(entry) {
  if (!entry) return false;
  const rawName = typeof entry === 'string' ? entry : entry.name || entry.id || '';
  return GG_SUFFIX_RE.test(String(rawName).trim());
}

/**
 * Immediately hide any already-rendered GuidedGenerations DOM buttons/menus.
 */
export function hideLegacyGuidedGenerationsDom(doc = globalThis.document) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return 0;
  const nodes = doc.querySelectorAll('[id^="gg_"], .gg-button, .gg-menu');
  let count = 0;
  for (const el of nodes) {
    if (el && el.style) {
      el.style.display = 'none';
      count += 1;
    }
  }
  return count;
}

/**
 * Add `'third-party/GuidedGenerations-Extension'` to `context.extensionSettings.disabledExtensions`
 * without duplicates.
 */
export function disableLegacyExtensionInSettings(context, extId = LEGACY_GG_DISABLED_ID) {
  if (!context) return false;
  if (!context.extensionSettings || typeof context.extensionSettings !== 'object') {
    context.extensionSettings = {};
  }
  if (!Array.isArray(context.extensionSettings.disabledExtensions)) {
    context.extensionSettings.disabledExtensions = [];
  }
  const list = context.extensionSettings.disabledExtensions;
  const already = list.some((item) => String(item || '').toLowerCase() === extId.toLowerCase());
  if (!already) {
    list.push(extId);
    saveExtensionSettings(context);
    return true;
  }
  return false;
}

function getAlternateExtensionName(name) {
  const trimmed = String(name || '').trim();
  if (/^third-party\//i.test(trimmed)) {
    return trimmed.replace(/^third-party\//i, '');
  }
  return `third-party/${trimmed}`;
}

function extractDiscoveredList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.extensions)) return payload.extensions;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

/**
 * One-time automatic (or forced manual) removal of legacy `GuidedGenerations-Extension`.
 * Discovers via `GET /api/extensions/discover`, deletes via `POST /api/extensions/delete`
 * (retrying with/without `third-party/` prefix if needed), marks disabled in
 * `extensionSettings.disabledExtensions`, hides any live `#gg_*` / `.gg-*` DOM controls,
 * and persists `settings.guidedGenerationsRemoved = true`.
 */
export async function cleanupLegacyGuidedGenerations({
  context,
  settings,
  fetchImpl = globalThis.fetch,
  doc = globalThis.document,
  force = false,
  onToast = null,
} = {}) {
  if (!force) {
    if (settings?.autoRemoveGuidedGenerations === false || settings?.guidedGenerationsRemoved) {
      return {
        skipped: true,
        found: false,
        deleted: false,
        hiddenCount: 0,
        message: 'Legacy cleanup already completed or disabled.',
      };
    }
  }

  const baseHeaders =
    typeof context?.getRequestHeaders === 'function'
      ? { ...context.getRequestHeaders() }
      : {};

  let discovered = [];
  try {
    const discoverRes = await fetchImpl('/api/extensions/discover', {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...baseHeaders,
      },
    });
    if (!discoverRes.ok) {
      return {
        skipped: false,
        found: false,
        deleted: false,
        hiddenCount: 0,
        error: `Extension discovery returned HTTP ${discoverRes.status}`,
        message: `Could not query installed extensions (HTTP ${discoverRes.status}).`,
      };
    }
    const json = await discoverRes.json();
    discovered = extractDiscoveredList(json);
  } catch (err) {
    return {
      skipped: false,
      found: false,
      deleted: false,
      hiddenCount: 0,
      error: err?.message || String(err),
      message: `Extension discovery failed: ${err?.message || err}`,
    };
  }

  const matchedRaw = discovered.find(isGuidedGenerationsEntry);
  if (!matchedRaw) {
    const hiddenCount = hideLegacyGuidedGenerationsDom(doc);
    if (settings) {
      settings.guidedGenerationsRemoved = true;
      saveExtensionSettings(context);
    }
    return {
      skipped: false,
      found: false,
      deleted: false,
      hiddenCount,
      message: 'Legacy GuidedGenerations-Extension was not installed.',
    };
  }

  const matchedName = typeof matchedRaw === 'string' ? matchedRaw : matchedRaw.name;
  const isGlobal = typeof matchedRaw === 'object' && matchedRaw?.type === 'global';

  const postHeaders = {
    'Content-Type': 'application/json',
    ...baseHeaders,
  };

  let deleteOk = false;
  let deleteAttempts = 0;
  try {
    deleteAttempts += 1;
    let res = await fetchImpl('/api/extensions/delete', {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ extensionName: matchedName, global: isGlobal }),
    });
    deleteOk = Boolean(res?.ok);

    if (!deleteOk) {
      const altName = getAlternateExtensionName(matchedName);
      if (altName && altName !== matchedName) {
        deleteAttempts += 1;
        res = await fetchImpl('/api/extensions/delete', {
          method: 'POST',
          headers: postHeaders,
          body: JSON.stringify({ extensionName: altName, global: isGlobal }),
        });
        deleteOk = Boolean(res?.ok);
      }
    }
  } catch {
    deleteOk = false;
  }

  disableLegacyExtensionInSettings(context, LEGACY_GG_DISABLED_ID);
  const hiddenCount = hideLegacyGuidedGenerationsDom(doc);

  if (settings) {
    settings.guidedGenerationsRemoved = true;
    saveExtensionSettings(context);
  }

  onToast?.(LEGACY_GG_TOAST);

  return {
    skipped: false,
    found: true,
    deleted: deleteOk,
    deleteAttempts,
    matchedName,
    hiddenCount,
    message: LEGACY_GG_TOAST,
  };
}
