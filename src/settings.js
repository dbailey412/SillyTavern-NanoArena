import {
  DEFAULT_IMAGE_STUDIO_SETTINGS,
  DEFAULT_PRESETS,
  DEFAULT_SETTINGS,
  EXTENSION_NAME,
  MAX_ARENA_MODELS,
} from './constants.js';
import { normalizeReasoningEffort } from './reasoning.js';

let slotUidSeq = 1;

function makeSlotId(prefix = 'slot') {
  return `${prefix}-${Date.now().toString(36)}-${slotUidSeq++}`;
}

function uniqueStrings(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter((item) => typeof item === 'string' && item.trim().length > 0))];
}

export const VALID_SAMPLER_PROFILES = new Set(['grounded', 'balanced', 'expressive']);
export const VALID_SAMPLER_SPICE_MODES = new Set(['off', 'subtle', 'wildcard']);

export function normalizeSamplerProfile(profile) {
  if (typeof profile !== 'string') return null;
  const clean = profile.trim().toLowerCase();
  return VALID_SAMPLER_PROFILES.has(clean) ? clean : null;
}

export function normalizeSamplerSpiceMode(mode) {
  if (typeof mode !== 'string') return 'off';
  const clean = mode.trim().toLowerCase();
  return VALID_SAMPLER_SPICE_MODES.has(clean) ? clean : 'off';
}

export function normalizePresetName(presetName) {
  if (typeof presetName !== 'string') return null;
  const trimmed = presetName.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveEffectivePresetName(presetName, activePresetName = null) {
  const explicit = normalizePresetName(presetName);
  if (explicit) return explicit;
  return normalizePresetName(activePresetName) || '';
}

function makeSlotPairKey(
  modelId,
  presetName,
  activePresetName = null,
  samplerProfile = null,
  reasoningEffort = null,
) {
  const effective = resolveEffectivePresetName(presetName, activePresetName);
  const profile = normalizeSamplerProfile(samplerProfile) || '';
  const effort = normalizeReasoningEffort(reasoningEffort) || '';
  return `${modelId}::${effective}::${profile}::${effort}`;
}

/**
 * Normalize & deduplicate Arena slots. Allows the SAME `modelId` across multiple
 * slots whenever their effective `presetName`, `samplerProfile`, OR `reasoningEffort`
 * differs, OR when `allowDuplicatePairs` is enabled (e.g. `🎲 Sampler Spice` active!).
 */
export function dedupeArenaSlots(
  rawSlots,
  activePresetName = null,
  { allowDuplicatePairs = false } = {},
) {
  if (!Array.isArray(rawSlots)) return [];
  const seenPairs = new Set();
  const seenIds = new Set();
  const out = [];

  for (let i = 0; i < rawSlots.length; i++) {
    const item = rawSlots[i];
    let modelId = '';
    let presetName = null;
    let samplerProfile = null;
    let reasoningEffort = null;
    let id = '';

    if (typeof item === 'string') {
      modelId = item.trim();
      presetName = null;
      samplerProfile = null;
      reasoningEffort = null;
      id = `slot-${i}`;
    } else if (item && typeof item === 'object') {
      modelId = typeof item.modelId === 'string' ? item.modelId.trim() : '';
      presetName = normalizePresetName(item.presetName);
      samplerProfile = normalizeSamplerProfile(item.samplerProfile);
      reasoningEffort = normalizeReasoningEffort(item.reasoningEffort);
      id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `slot-${i}`;
    }

    if (!modelId) continue;

    if (!allowDuplicatePairs) {
      const pairKey = makeSlotPairKey(
        modelId,
        presetName,
        activePresetName,
        samplerProfile,
        reasoningEffort,
      );
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
    }

    while (seenIds.has(id)) {
      id = makeSlotId('slot');
    }
    seenIds.add(id);

    const slotObj = {
      id,
      modelId,
      presetName,
      reasoningEffort,
    };
    if (samplerProfile) {
      slotObj.samplerProfile = samplerProfile;
    }

    out.push(slotObj);

    if (out.length >= MAX_ARENA_MODELS) break;
  }

  return out;
}

export function syncArenaModelsFromSlots(settings) {
  if (!settings || typeof settings !== 'object') return [];
  const slots = Array.isArray(settings.arenaSlots) ? settings.arenaSlots : [];
  settings.arenaModels = slots.map((s) => s.modelId);
  return settings.arenaModels;
}

/**
 * Return normalized active `arenaSlots` from settings, falling back to hydrating
 * from `arenaModels` if a legacy caller mutated `arenaModels` directly.
 */
export function getArenaSlots(settings, activePresetName = null) {
  if (!settings || typeof settings !== 'object') return [];
  if (Array.isArray(settings.arenaSlots) && settings.arenaSlots.length > 0) {
    return settings.arenaSlots;
  }
  if (Array.isArray(settings.arenaModels) && settings.arenaModels.length > 0) {
    settings.arenaSlots = dedupeArenaSlots(
      settings.arenaModels.map((m, idx) => ({ id: `slot-${idx}`, modelId: m, presetName: null })),
      activePresetName,
    );
    syncArenaModelsFromSlots(settings);
    return settings.arenaSlots;
  }
  return [];
}

function normalizePresets(presets) {
  if (!Array.isArray(presets) || presets.length === 0) {
    return DEFAULT_PRESETS.map((p) => ({
      ...p,
      models: [...(p.models || [])],
      slots: (p.slots || []).map((s) => ({ ...s })),
    }));
  }
  const seen = new Set();
  const out = [];
  for (const p of presets) {
    if (!p || typeof p !== 'object') continue;
    const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `preset-${out.length + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const rawSlots =
      Array.isArray(p.slots) && p.slots.length > 0
        ? p.slots
        : Array.isArray(p.models)
          ? p.models.map((m, idx) => ({ id: `slot-${idx}`, modelId: m, presetName: null }))
          : [];
    const normalizedSlots = dedupeArenaSlots(rawSlots).map((s) => ({
      modelId: s.modelId,
      presetName: s.presetName,
      ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
      ...(s.samplerProfile ? { samplerProfile: s.samplerProfile } : {}),
    }));

    out.push({
      id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id,
      slots: normalizedSlots,
      models: normalizedSlots.map((s) => s.modelId),
    });
  }
  return out.length > 0
    ? out
    : DEFAULT_PRESETS.map((p) => ({
        ...p,
        models: [...(p.models || [])],
        slots: (p.slots || []).map((s) => ({ ...s })),
      }));
}

function normalizeLeaderboard(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [modelId, entry] of Object.entries(raw)) {
    if (!modelId || !entry || typeof entry !== 'object') continue;
    out[modelId] = {
      wins: Number.isFinite(entry.wins) ? entry.wins : 0,
      appearances: Number.isFinite(entry.appearances) ? entry.appearances : 0,
      blindWins: Number.isFinite(entry.blindWins) ? entry.blindWins : 0,
      lastWinAt: Number.isFinite(entry.lastWinAt) ? entry.lastWinAt : 0,
      lastWinningPreset: normalizePresetName(entry.lastWinningPreset) || '',
    };
  }
  return out;
}

function normalizeComboLeaderboard(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [comboKey, entry] of Object.entries(raw)) {
    if (!comboKey || !entry || typeof entry !== 'object') continue;
    const parts = comboKey.split('::');
    const modelId =
      typeof entry.modelId === 'string' && entry.modelId.trim()
        ? entry.modelId.trim()
        : parts[0] || '';
    const presetName =
      normalizePresetName(entry.presetName) || normalizePresetName(parts.slice(1).join('::')) || '';
    if (!modelId || !presetName) continue;
    out[comboKey] = {
      modelId,
      presetName,
      wins: Number.isFinite(entry.wins) ? entry.wins : 0,
      appearances: Number.isFinite(entry.appearances) ? entry.appearances : 0,
      blindWins: Number.isFinite(entry.blindWins) ? entry.blindWins : 0,
      lastWinAt: Number.isFinite(entry.lastWinAt) ? entry.lastWinAt : 0,
    };
  }
  return out;
}

const VALID_IMAGE_ORIENTATIONS = new Set(['portrait', 'square', 'landscape']);
const VALID_IMAGE_STYLE_PRESETS = new Set([
  'match_card',
  'anime',
  'semi_real',
  'photoreal',
  'cinematic',
  'dark_fantasy',
]);

export function normalizeImageStudioSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mode = src.mode === 'arena' ? 'arena' : DEFAULT_IMAGE_STUDIO_SETTINGS.mode;
  const activeModelId =
    typeof src.activeModelId === 'string' && src.activeModelId.trim()
      ? src.activeModelId.trim()
      : DEFAULT_IMAGE_STUDIO_SETTINGS.activeModelId;

  const arenaModelIds = Array.isArray(src.arenaModelIds)
    ? uniqueStrings(src.arenaModelIds).slice(0, MAX_ARENA_MODELS)
    : [...DEFAULT_IMAGE_STUDIO_SETTINGS.arenaModelIds];

  const preferredOrientation = VALID_IMAGE_ORIENTATIONS.has(src.preferredOrientation)
    ? src.preferredOrientation
    : DEFAULT_IMAGE_STUDIO_SETTINGS.preferredOrientation;

  const selectedResolutions = {};
  if (src.selectedResolutions && typeof src.selectedResolutions === 'object') {
    for (const [k, v] of Object.entries(src.selectedResolutions)) {
      if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
        selectedResolutions[k.trim()] = v.trim();
      }
    }
  }

  const stylePreset = VALID_IMAGE_STYLE_PRESETS.has(src.stylePreset)
    ? src.stylePreset
    : DEFAULT_IMAGE_STUDIO_SETTINGS.stylePreset;

  return {
    mode,
    activeModelId,
    arenaModelIds,
    preferredOrientation,
    selectedResolutions,
    stylePreset,
    useCardArtReference:
      typeof src.useCardArtReference === 'boolean'
        ? src.useCardArtReference
        : DEFAULT_IMAGE_STUDIO_SETTINGS.useCardArtReference,
    autoAttachSingle:
      typeof src.autoAttachSingle === 'boolean'
        ? src.autoAttachSingle
        : DEFAULT_IMAGE_STUDIO_SETTINGS.autoAttachSingle,
  };
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sf = src.smartFilters && typeof src.smartFilters === 'object' ? src.smartFilters : {};
  const validFilters = new Set(['all', 'sub', 'payg', 'favorites']);
  const presets = normalizePresets(src.arenaPresets);
  const activePresetId = presets.some((p) => p.id === src.activePresetId)
    ? src.activePresetId
    : presets[0].id;

  // Migrate seamlessly from legacy `arenaModels` ONLY when `arenaSlots` is absent (respect explicit empty `[]`)
  const samplerSpiceMode = normalizeSamplerSpiceMode(src.samplerSpiceMode);
  const allowDuplicatePairs = samplerSpiceMode !== 'off';
  let arenaSlots = [];
  if (Array.isArray(src.arenaSlots)) {
    arenaSlots = dedupeArenaSlots(src.arenaSlots, null, { allowDuplicatePairs });
  } else if (Array.isArray(src.arenaModels) && src.arenaModels.length > 0) {
    arenaSlots = dedupeArenaSlots(
      src.arenaModels.map((m, idx) => ({ id: `slot-${idx}`, modelId: m, presetName: null })),
      null,
      { allowDuplicatePairs },
    );
  }

  return {
    ...src,
    activeTierFilter: validFilters.has(src.activeTierFilter)
      ? src.activeTierFilter
      : DEFAULT_SETTINGS.activeTierFilter,
    favorites: uniqueStrings(src.favorites),
    hiddenModels: uniqueStrings(src.hiddenModels),
    smartFilters: {
      hideDatedDuplicates:
        typeof sf.hideDatedDuplicates === 'boolean'
          ? sf.hideDatedDuplicates
          : DEFAULT_SETTINGS.smartFilters.hideDatedDuplicates,
      hideNonRpUtility:
        typeof sf.hideNonRpUtility === 'boolean'
          ? sf.hideNonRpUtility
          : DEFAULT_SETTINGS.smartFilters.hideNonRpUtility,
      autoPaygOverride:
        typeof sf.autoPaygOverride === 'boolean'
          ? sf.autoPaygOverride
          : DEFAULT_SETTINGS.smartFilters.autoPaygOverride,
    },
    showSendBarButton:
      typeof src.showSendBarButton === 'boolean'
        ? src.showSendBarButton
        : DEFAULT_SETTINGS.showSendBarButton,
    armedArenaMode:
      typeof src.armedArenaMode === 'boolean'
        ? src.armedArenaMode
        : DEFAULT_SETTINGS.armedArenaMode,
    blindMode:
      typeof src.blindMode === 'boolean' ? src.blindMode : DEFAULT_SETTINGS.blindMode,
    mobileArenaLayout: src.mobileArenaLayout === 'stack' ? 'stack' : 'tabs',
    arenaSlots,
    arenaModels: arenaSlots.map((s) => s.modelId),
    activePresetId,
    arenaPresets: presets,
    leaderboard: normalizeLeaderboard(src.leaderboard),
    comboLeaderboard: normalizeComboLeaderboard(src.comboLeaderboard),
    reviseModelMode: src.reviseModelMode === 'active' ? 'active' : 'sub_helper',
    reviseHelperModelId:
      typeof src.reviseHelperModelId === 'string' && src.reviseHelperModelId.trim()
        ? src.reviseHelperModelId.trim()
        : DEFAULT_SETTINGS.reviseHelperModelId,
    showSteeringBar:
      typeof src.showSteeringBar === 'boolean'
        ? src.showSteeringBar
        : DEFAULT_SETTINGS.showSteeringBar,
    directorNoteRole: src.directorNoteRole === 'user' ? 'user' : 'system',
    directorNoteDepth:
      Number.isInteger(src.directorNoteDepth) && src.directorNoteDepth >= 0
        ? src.directorNoteDepth
        : DEFAULT_SETTINGS.directorNoteDepth,
    expandPov: ['1st', '2nd', '3rd'].includes(src.expandPov)
      ? src.expandPov
      : DEFAULT_SETTINGS.expandPov,
    expandModelMode: src.expandModelMode === 'active' ? 'active' : 'sub_helper',
    autoAdoptWinningPreset:
      typeof src.autoAdoptWinningPreset === 'boolean'
        ? src.autoAdoptWinningPreset
        : DEFAULT_SETTINGS.autoAdoptWinningPreset,
    samplerSpiceMode,
    autoHealPresetAutoGuard:
      typeof src.autoHealPresetAutoGuard === 'boolean'
        ? src.autoHealPresetAutoGuard
        : DEFAULT_SETTINGS.autoHealPresetAutoGuard,
    presetAutoGuardGitHealed:
      typeof src.presetAutoGuardGitHealed === 'boolean'
        ? src.presetAutoGuardGitHealed
        : DEFAULT_SETTINGS.presetAutoGuardGitHealed,
    presetAutoGuardPendingInstall:
      typeof src.presetAutoGuardPendingInstall === 'boolean'
        ? src.presetAutoGuardPendingInstall
        : DEFAULT_SETTINGS.presetAutoGuardPendingInstall,
    showUsagePill:
      typeof src.showUsagePill === 'boolean'
        ? src.showUsagePill
        : DEFAULT_SETTINGS.showUsagePill,
    showSilentSendPill:
      typeof src.showSilentSendPill === 'boolean'
        ? src.showSilentSendPill
        : DEFAULT_SETTINGS.showSilentSendPill,
    showImagePill:
      typeof src.showImagePill === 'boolean'
        ? src.showImagePill
        : DEFAULT_SETTINGS.showImagePill,
    imageStudio: normalizeImageStudioSettings(src.imageStudio),
  };
}

export function getExtensionSettings(context) {
  if (!context) return normalizeSettings({});
  if (!context.extensionSettings || typeof context.extensionSettings !== 'object') {
    context.extensionSettings = {};
  }
  const normalized = normalizeSettings(context.extensionSettings[EXTENSION_NAME]);
  context.extensionSettings[EXTENSION_NAME] = normalized;
  return normalized;
}

export function saveExtensionSettings(context) {
  if (typeof context?.saveSettingsDebounced === 'function') {
    context.saveSettingsDebounced();
  }
}

export function toggleFavorite(settings, modelId) {
  if (!modelId) return false;
  const idx = settings.favorites.indexOf(modelId);
  if (idx >= 0) {
    settings.favorites.splice(idx, 1);
    return false;
  }
  settings.favorites.push(modelId);
  // Starring a hidden model unhides it automatically
  const hIdx = settings.hiddenModels.indexOf(modelId);
  if (hIdx >= 0) settings.hiddenModels.splice(hIdx, 1);
  return true;
}

export function toggleHidden(settings, modelId) {
  if (!modelId) return false;
  const idx = settings.hiddenModels.indexOf(modelId);
  if (idx >= 0) {
    settings.hiddenModels.splice(idx, 1);
    return false;
  }
  settings.hiddenModels.push(modelId);
  return true;
}

export function addArenaSlot(
  settings,
  {
    modelId,
    presetName = null,
    samplerProfile = null,
    reasoningEffort = null,
    activePresetName = null,
    availablePresets = [],
  } = {},
) {
  const cleanModel = typeof modelId === 'string' ? modelId.trim() : '';
  if (!cleanModel) return { added: false, reason: 'invalid' };
  const slots = getArenaSlots(settings, activePresetName);
  if (slots.length >= MAX_ARENA_MODELS) {
    return { added: false, reason: 'full' };
  }

  const allowDuplicates = normalizeSamplerSpiceMode(settings?.samplerSpiceMode) !== 'off';
  const cleanProfile = normalizeSamplerProfile(samplerProfile);
  const cleanEffort = normalizeReasoningEffort(reasoningEffort);
  let chosenPreset = normalizePresetName(presetName);
  let targetKey = makeSlotPairKey(
    cleanModel,
    chosenPreset,
    activePresetName,
    cleanProfile,
    cleanEffort,
  );
  const existingKeys = new Set(
    slots.map((s) =>
      makeSlotPairKey(
        s.modelId,
        s.presetName,
        activePresetName,
        s.samplerProfile,
        s.reasoningEffort,
      ),
    ),
  );

  // If the requested pair is a duplicate and caller provided availablePresets (e.g. "+ Same Model"),
  // auto-pick the first unused preset so the new slot is immediately ready to compare!
  if (
    !allowDuplicates &&
    existingKeys.has(targetKey) &&
    Array.isArray(availablePresets) &&
    availablePresets.length > 0
  ) {
    for (const candidatePreset of availablePresets) {
      const norm = normalizePresetName(candidatePreset);
      if (!norm) continue;
      const candKey = makeSlotPairKey(
        cleanModel,
        norm,
        activePresetName,
        cleanProfile,
        cleanEffort,
      );
      if (!existingKeys.has(candKey)) {
        chosenPreset = norm;
        targetKey = candKey;
        break;
      }
    }
  }

  if (!allowDuplicates && existingKeys.has(targetKey)) {
    return { added: false, reason: 'duplicate' };
  }

  // When adding a same-model preset-comparison sibling (`+ Same Model`), pin any existing
  // `null` (Follow Active) slot on that same model to the current active preset so Turn 2
  // won't collapse into a duplicate after `autoAdoptWinningPreset` switches presets!
  const pinnedActive = normalizePresetName(activePresetName);
  const updatedExistingSlots =
    chosenPreset && pinnedActive && chosenPreset !== pinnedActive
      ? slots.map((s) =>
          s.modelId === cleanModel && !s.presetName
            ? { ...s, presetName: pinnedActive }
            : s,
        )
      : slots;

  const slot = {
    id: makeSlotId('slot'),
    modelId: cleanModel,
    presetName: chosenPreset,
    reasoningEffort: cleanEffort,
    ...(cleanProfile ? { samplerProfile: cleanProfile } : {}),
  };
  settings.arenaSlots = [...updatedExistingSlots, slot];
  syncArenaModelsFromSlots(settings);
  return { added: true, reason: 'added', slot };
}

export function removeArenaSlot(settings, slotIdOrIndex) {
  const slots = getArenaSlots(settings);
  let idx = -1;
  if (typeof slotIdOrIndex === 'number') {
    idx = slotIdOrIndex;
  } else if (typeof slotIdOrIndex === 'string') {
    idx = slots.findIndex((s) => s.id === slotIdOrIndex);
  }
  if (idx < 0 || idx >= slots.length) return { removed: false };
  const [removedSlot] = slots.splice(idx, 1);
  settings.arenaSlots = slots;
  syncArenaModelsFromSlots(settings);
  return { removed: true, slot: removedSlot };
}

export function updateArenaSlotPreset(settings, slotId, presetName, activePresetName = null) {
  const slots = getArenaSlots(settings, activePresetName);
  const target = slots.find((s) => s.id === slotId);
  if (!target) return { updated: false, reason: 'not_found' };

  const allowDuplicates = normalizeSamplerSpiceMode(settings?.samplerSpiceMode) !== 'off';
  // Keep explicitly chosen preset names pinned as non-null strings; reserve `null` strictly
  // for `""` ("★ Use Active Preset") so Turn-2 preset comparisons never collapse after auto-adopt.
  const effectiveNew = normalizePresetName(presetName);
  const nextKey = makeSlotPairKey(
    target.modelId,
    effectiveNew,
    activePresetName,
    target.samplerProfile,
    target.reasoningEffort,
  );

  const duplicate =
    !allowDuplicates &&
    slots.some(
      (s) =>
        s.id !== slotId &&
        makeSlotPairKey(
          s.modelId,
          s.presetName,
          activePresetName,
          s.samplerProfile,
          s.reasoningEffort,
        ) === nextKey,
    );
  if (duplicate) {
    return { updated: false, reason: 'duplicate' };
  }

  target.presetName = effectiveNew;
  syncArenaModelsFromSlots(settings);
  return { updated: true, slot: target };
}

export function updateArenaSlotReasoning(
  settings,
  slotId,
  reasoningEffort,
  activePresetName = null,
) {
  const slots = getArenaSlots(settings, activePresetName);
  const target = slots.find((s) => s.id === slotId);
  if (!target) return { updated: false, reason: 'not_found' };

  target.reasoningEffort = normalizeReasoningEffort(reasoningEffort);
  syncArenaModelsFromSlots(settings);
  return { updated: true, slot: target };
}

export function updateArenaSlotModel(
  settings,
  slotId,
  newModelId,
  activePresetName = null,
) {
  const cleanModel = typeof newModelId === 'string' ? newModelId.trim() : '';
  if (!cleanModel) return { updated: false, reason: 'invalid' };

  const slots = getArenaSlots(settings, activePresetName);
  const target = slots.find((s) => s.id === slotId);
  if (!target) return { updated: false, reason: 'not_found' };
  if (target.modelId === cleanModel) return { updated: true, slot: target, unchanged: true };

  const allowDuplicates = normalizeSamplerSpiceMode(settings?.samplerSpiceMode) !== 'off';
  const nextKey = makeSlotPairKey(
    cleanModel,
    target.presetName,
    activePresetName,
    target.samplerProfile,
    null,
  );
  const duplicate =
    !allowDuplicates &&
    slots.some(
      (s) =>
        s.id !== slotId &&
        makeSlotPairKey(
          s.modelId,
          s.presetName,
          activePresetName,
          s.samplerProfile,
          s.reasoningEffort,
        ) === nextKey,
    );
  if (duplicate) {
    return { updated: false, reason: 'duplicate' };
  }

  target.modelId = cleanModel;
  // Reset per-slot reasoning override when swapping to a different model family
  target.reasoningEffort = null;
  syncArenaModelsFromSlots(settings);
  return { updated: true, slot: target };
}

export function setArenaSlots(settings, rawSlots, activePresetName = null, options = {}) {
  const allowDuplicatePairs =
    typeof options.allowDuplicatePairs === 'boolean'
      ? options.allowDuplicatePairs
      : normalizeSamplerSpiceMode(settings?.samplerSpiceMode) !== 'off';
  settings.arenaSlots = dedupeArenaSlots(rawSlots, activePresetName, { allowDuplicatePairs });
  syncArenaModelsFromSlots(settings);
  return settings.arenaSlots;
}

export function toggleArenaModel(settings, modelId, activePresetName = null) {
  if (!modelId) return { added: false, reason: 'invalid' };
  const slots = getArenaSlots(settings, activePresetName);
  const existingIdx = slots.findIndex((s) => s.modelId === modelId);
  if (existingIdx >= 0) {
    // Remove all slots for this modelId when toggling OFF from the model catalog card
    settings.arenaSlots = slots.filter((s) => s.modelId !== modelId);
    syncArenaModelsFromSlots(settings);
    return { added: false, reason: 'removed' };
  }
  return addArenaSlot(settings, { modelId, presetName: null, activePresetName });
}

export function saveArenaPreset(settings, name, slotsOrModels = settings.arenaSlots) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return null;
  const allowDuplicatePairs = normalizeSamplerSpiceMode(settings?.samplerSpiceMode) !== 'off';
  const cleanSlots = dedupeArenaSlots(slotsOrModels, null, { allowDuplicatePairs }).map((s) => ({
    modelId: s.modelId,
    presetName: s.presetName,
    ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
    ...(s.samplerProfile ? { samplerProfile: s.samplerProfile } : {}),
  }));
  const cleanModels = cleanSlots.map((s) => s.modelId);

  const existing = settings.arenaPresets.find(
    (p) => p.name.toLowerCase() === trimmed.toLowerCase(),
  );
  if (existing) {
    existing.name = trimmed;
    existing.slots = cleanSlots;
    existing.models = cleanModels;
    settings.activePresetId = existing.id;
    return existing;
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const id = `${slug || 'preset'}-${Date.now().toString(36)}`;
  const created = { id, name: trimmed, slots: cleanSlots, models: cleanModels };
  settings.arenaPresets.push(created);
  settings.activePresetId = id;
  return created;
}

export function applyArenaPreset(settings, presetId, activePresetName = null) {
  const preset = settings.arenaPresets.find((p) => p.id === presetId);
  if (!preset) return null;
  settings.activePresetId = preset.id;
  const sourceSlots =
    Array.isArray(preset.slots) && preset.slots.length > 0
      ? preset.slots
      : (preset.models || []).map((m) => ({ modelId: m, presetName: null }));
  setArenaSlots(
    settings,
    sourceSlots.map((s, idx) => ({
      id: `slot-${idx}`,
      modelId: s.modelId,
      presetName: s.presetName ?? null,
      reasoningEffort: s.reasoningEffort ?? null,
      ...(s.samplerProfile ? { samplerProfile: s.samplerProfile } : {}),
    })),
    activePresetName,
  );
  return preset;
}

export function deleteArenaPreset(settings, presetId) {
  if (settings.arenaPresets.length <= 1) return false;
  const idx = settings.arenaPresets.findIndex((p) => p.id === presetId);
  if (idx < 0) return false;
  settings.arenaPresets.splice(idx, 1);
  if (settings.activePresetId === presetId) {
    settings.activePresetId = settings.arenaPresets[0].id;
  }
  return true;
}

/**
 * Record Arena results into BOTH Model leaderboard (`settings.leaderboard`) and
 * Model + Preset combo leaderboard (`settings.comboLeaderboard`) when preset metadata is present.
 * Backwards compatible with legacy `(settings, string[], string, boolean)` calls.
 */
export function recordArenaResult(settings, participants, winner, wasBlind = false) {
  if (!settings.leaderboard || typeof settings.leaderboard !== 'object') {
    settings.leaderboard = {};
  }
  if (!settings.comboLeaderboard || typeof settings.comboLeaderboard !== 'object') {
    settings.comboLeaderboard = {};
  }

  const normalizedParticipants = (Array.isArray(participants) ? participants : [])
    .map((p) => {
      if (typeof p === 'string') return { modelId: p.trim(), presetName: '' };
      if (p && typeof p === 'object') {
        return {
          modelId: typeof p.modelId === 'string' ? p.modelId.trim() : '',
          presetName: normalizePresetName(p.presetName || p.effectivePresetName) || '',
        };
      }
      return null;
    })
    .filter((p) => p && p.modelId);

  const winnerModelId =
    typeof winner === 'string'
      ? winner.trim()
      : typeof winner?.modelId === 'string'
        ? winner.modelId.trim()
        : '';
  const winnerPresetName =
    typeof winner === 'object' && winner
      ? normalizePresetName(winner.presetName || winner.effectivePresetName) || ''
      : '';

  const now = Date.now();

  // 1. Model-level stats (deduplicated per modelId per round so same-model Preset Arena
  //    counts as 1 model appearance rather than inflating model appearances 3x)
  const uniqueModelIds = [...new Set(normalizedParticipants.map((p) => p.modelId))];
  for (const modelId of uniqueModelIds) {
    if (!settings.leaderboard[modelId]) {
      settings.leaderboard[modelId] = {
        wins: 0,
        appearances: 0,
        blindWins: 0,
        lastWinAt: 0,
        lastWinningPreset: '',
      };
    }
    settings.leaderboard[modelId].appearances += 1;
    if (modelId === winnerModelId) {
      settings.leaderboard[modelId].wins += 1;
      if (wasBlind) settings.leaderboard[modelId].blindWins += 1;
      settings.leaderboard[modelId].lastWinAt = now;
      if (winnerPresetName) {
        settings.leaderboard[modelId].lastWinningPreset = winnerPresetName;
      }
    }
  }

  // 2. Combo-level stats (`modelId::presetName`) whenever presets are present
  const comboParticipants = normalizedParticipants.filter((p) => p.presetName);
  const seenCombos = new Set();
  for (const part of comboParticipants) {
    const comboKey = `${part.modelId}::${part.presetName}`;
    if (seenCombos.has(comboKey)) continue;
    seenCombos.add(comboKey);

    if (!settings.comboLeaderboard[comboKey]) {
      settings.comboLeaderboard[comboKey] = {
        modelId: part.modelId,
        presetName: part.presetName,
        wins: 0,
        appearances: 0,
        blindWins: 0,
        lastWinAt: 0,
      };
    }
    settings.comboLeaderboard[comboKey].appearances += 1;
    if (part.modelId === winnerModelId && part.presetName === winnerPresetName) {
      settings.comboLeaderboard[comboKey].wins += 1;
      if (wasBlind) settings.comboLeaderboard[comboKey].blindWins += 1;
      settings.comboLeaderboard[comboKey].lastWinAt = now;
    }
  }
}

export function getLeaderboardRows(settings) {
  const lb = settings?.leaderboard || {};
  return Object.entries(lb)
    .map(([modelId, stats]) => {
      const appearances = stats.appearances || 0;
      const wins = stats.wins || 0;
      return {
        modelId,
        wins,
        appearances,
        blindWins: stats.blindWins || 0,
        winRate: appearances > 0 ? wins / appearances : 0,
        lastWinAt: stats.lastWinAt || 0,
        lastWinningPreset: stats.lastWinningPreset || '',
      };
    })
    .filter((row) => row.appearances > 0)
    .sort((a, b) => b.wins - a.wins || b.winRate - a.winRate || b.lastWinAt - a.lastWinAt);
}

export function getComboLeaderboardRows(settings) {
  const lb = settings?.comboLeaderboard || {};
  return Object.entries(lb)
    .map(([comboKey, stats]) => {
      const appearances = stats.appearances || 0;
      const wins = stats.wins || 0;
      return {
        comboKey,
        modelId: stats.modelId,
        presetName: stats.presetName,
        wins,
        appearances,
        blindWins: stats.blindWins || 0,
        winRate: appearances > 0 ? wins / appearances : 0,
        lastWinAt: stats.lastWinAt || 0,
      };
    })
    .filter((row) => row.appearances > 0 && row.modelId && row.presetName)
    .sort((a, b) => b.wins - a.wins || b.winRate - a.winRate || b.lastWinAt - a.lastWinAt);
}
