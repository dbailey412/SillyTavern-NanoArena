import {
  DEFAULT_PRESETS,
  DEFAULT_SETTINGS,
  EXTENSION_NAME,
  MAX_ARENA_MODELS,
} from './constants.js';

function uniqueStrings(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter((item) => typeof item === 'string' && item.trim().length > 0))];
}

function normalizePresets(presets) {
  if (!Array.isArray(presets) || presets.length === 0) {
    return DEFAULT_PRESETS.map((p) => ({ ...p, models: [...p.models] }));
  }
  const seen = new Set();
  const out = [];
  for (const p of presets) {
    if (!p || typeof p !== 'object') continue;
    const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `preset-${out.length + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id,
      models: uniqueStrings(p.models).slice(0, MAX_ARENA_MODELS),
    });
  }
  return out.length > 0 ? out : DEFAULT_PRESETS.map((p) => ({ ...p, models: [...p.models] }));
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
    };
  }
  return out;
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sf = src.smartFilters && typeof src.smartFilters === 'object' ? src.smartFilters : {};
  const validFilters = new Set(['all', 'sub', 'payg', 'favorites']);
  const presets = normalizePresets(src.arenaPresets);
  const activePresetId = presets.some((p) => p.id === src.activePresetId)
    ? src.activePresetId
    : presets[0].id;

  return {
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
    arenaModels: uniqueStrings(src.arenaModels).slice(0, MAX_ARENA_MODELS),
    activePresetId,
    arenaPresets: presets,
    leaderboard: normalizeLeaderboard(src.leaderboard),
    autoRemoveGuidedGenerations:
      typeof src.autoRemoveGuidedGenerations === 'boolean'
        ? src.autoRemoveGuidedGenerations
        : DEFAULT_SETTINGS.autoRemoveGuidedGenerations,
    guidedGenerationsRemoved:
      typeof src.guidedGenerationsRemoved === 'boolean'
        ? src.guidedGenerationsRemoved
        : DEFAULT_SETTINGS.guidedGenerationsRemoved,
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

export function toggleArenaModel(settings, modelId) {
  if (!modelId) return { added: false, reason: 'invalid' };
  const idx = settings.arenaModels.indexOf(modelId);
  if (idx >= 0) {
    settings.arenaModels.splice(idx, 1);
    return { added: false, reason: 'removed' };
  }
  if (settings.arenaModels.length >= MAX_ARENA_MODELS) {
    return { added: false, reason: 'full' };
  }
  settings.arenaModels.push(modelId);
  return { added: true, reason: 'added' };
}

export function saveArenaPreset(settings, name, models = settings.arenaModels) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return null;
  const cleanModels = uniqueStrings(models).slice(0, MAX_ARENA_MODELS);
  const existing = settings.arenaPresets.find(
    (p) => p.name.toLowerCase() === trimmed.toLowerCase(),
  );
  if (existing) {
    existing.name = trimmed;
    existing.models = cleanModels;
    settings.activePresetId = existing.id;
    return existing;
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const id = `${slug || 'preset'}-${Date.now().toString(36)}`;
  const created = { id, name: trimmed, models: cleanModels };
  settings.arenaPresets.push(created);
  settings.activePresetId = id;
  return created;
}

export function applyArenaPreset(settings, presetId) {
  const preset = settings.arenaPresets.find((p) => p.id === presetId);
  if (!preset) return null;
  settings.activePresetId = preset.id;
  settings.arenaModels = [...preset.models].slice(0, MAX_ARENA_MODELS);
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

export function recordArenaResult(settings, participantModelIds, winnerModelId, wasBlind = false) {
  if (!settings.leaderboard || typeof settings.leaderboard !== 'object') {
    settings.leaderboard = {};
  }
  const uniqueParticipants = uniqueStrings(participantModelIds);
  const now = Date.now();
  for (const modelId of uniqueParticipants) {
    if (!settings.leaderboard[modelId]) {
      settings.leaderboard[modelId] = {
        wins: 0,
        appearances: 0,
        blindWins: 0,
        lastWinAt: 0,
      };
    }
    settings.leaderboard[modelId].appearances += 1;
    if (modelId === winnerModelId) {
      settings.leaderboard[modelId].wins += 1;
      if (wasBlind) settings.leaderboard[modelId].blindWins += 1;
      settings.leaderboard[modelId].lastWinAt = now;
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
      };
    })
    .filter((row) => row.appearances > 0)
    .sort((a, b) => b.wins - a.wins || b.winRate - a.winRate || b.lastWinAt - a.lastWinAt);
}
