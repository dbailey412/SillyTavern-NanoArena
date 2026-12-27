import { createArenaDrawerController } from './src/arena-drawer.js';
import { commitArenaWinner, launchParallelArenaRun } from './src/arena-runner.js';
import { fetchNanoGptCatalog } from './src/catalog.js';
import { createCuratorModalController } from './src/curator-modal.js';
import {
  applyAutoPaygGuard,
  createCuratorToolbarController,
  getOaiSettings,
  rebuildNanoGptSelect,
  selectNanoGptModel,
  syncOpenAiModelList,
} from './src/curator-sync.js';
import { createDirectorNoteStore } from './src/director-note.js';
import { cleanupLegacyGuidedGenerations } from './src/legacy-cleanup.js';
import { getActivePresetName } from './src/preset-assembler.js';
import { createReviseSheetController } from './src/revise-ui.js';
import { applySamplersToActiveSettings, buildSamplerArenaSlots } from './src/sampler-spice.js';
import { checkAndUpdateNanoArena, healPresetAutoGuardGit } from './src/self-update.js';
import { createSettingsUiController } from './src/settings-panel.js';
import { getArenaSlots, getExtensionSettings, saveExtensionSettings } from './src/settings.js';
import { createSteeringBarController } from './src/steering-bar.js';
import { commitArenaStitchedResult } from './src/stitch-engine.js';
import { createStitchSheetController } from './src/stitch-ui.js';

const state = {
  initialized: false,
  context: null,
  openaiMod: null,
  settings: null,
  catalogModels: [],
  catalogMap: new Map(),
  isLoading: false,
  lastError: null,
  fetchedAt: 0,
  isSyncingSelect: false,
  activeArenaRun: null,
  lastLegacyCleanupResult: null,
  isCheckingUpdate: false,
  lastSelfUpdateResult: null,
  lastPresetAutoGuardHealResult: null,
};

let toolbarCtrl = null;
let modalCtrl = null;
let drawerCtrl = null;
let settingsUiCtrl = null;
let directorNoteStore = null;
let steeringBarCtrl = null;
let stitchSheetCtrl = null;
let reviseSheetCtrl = null;

function getState() {
  return state;
}

function rebuildCatalogMap(models) {
  const map = new Map();
  for (const m of models) {
    if (m?.id) map.set(m.id, m);
  }
  state.catalogMap = map;
}

function syncSelectAndGuard({ rebuildSelect = true, runGuard = true } = {}) {
  const doc = globalThis.document;
  const oai = getOaiSettings(state.context, state.openaiMod);
  const selectEl = doc?.getElementById?.('model_nanogpt_select');
  const activeModelId = oai?.nanogpt_model || selectEl?.value || '';

  if (state.catalogModels.length > 0 && state.openaiMod) {
    syncOpenAiModelList(state.openaiMod, state.catalogModels);
  }

  if (rebuildSelect && selectEl && state.catalogModels.length > 0) {
    state.isSyncingSelect = true;
    try {
      rebuildNanoGptSelect({
        selectEl,
        catalogModels: state.catalogModels,
        catalogMap: state.catalogMap,
        settings: state.settings,
        activeModelId,
      });
    } finally {
      state.isSyncingSelect = false;
    }
  }

  if (runGuard && activeModelId) {
    applyAutoPaygGuard({
      modelId: activeModelId,
      catalogMap: state.catalogMap,
      settings: state.settings,
      context: state.context,
      openaiMod: state.openaiMod,
      doc,
    });
  }

  toolbarCtrl?.render();
  settingsUiCtrl?.render();
  steeringBarCtrl?.render();
  if (modalCtrl?.isOpen()) {
    modalCtrl.render();
  }
}

async function refreshCatalog(forceRefresh = false) {
  if (state.isLoading) return;
  state.isLoading = true;
  state.lastError = null;
  toolbarCtrl?.render();

  try {
    const result = await fetchNanoGptCatalog({ forceRefresh });
    state.catalogModels = result.models;
    state.fetchedAt = result.fetchedAt;
    state.lastError = result.error;
    rebuildCatalogMap(result.models);
  } catch (err) {
    state.lastError = err?.message || String(err);
  } finally {
    state.isLoading = false;
    syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
  }
}

function handleModelSelectionChange(newModelId) {
  if (state.isSyncingSelect) return;
  const oai = getOaiSettings(state.context, state.openaiMod);
  const selectEl = globalThis.document?.getElementById?.('model_nanogpt_select');
  const modelId = newModelId || selectEl?.value || oai?.nanogpt_model || '';

  if (oai && modelId) {
    oai.nanogpt_model = modelId;
  }

  applyAutoPaygGuard({
    modelId,
    catalogMap: state.catalogMap,
    settings: state.settings,
    context: state.context,
    openaiMod: state.openaiMod,
    doc: globalThis.document,
  });

  toolbarCtrl?.render();
  if (modalCtrl?.isOpen()) {
    modalCtrl.render();
  }
}

function handleSelectModelFromUi(modelId) {
  state.isSyncingSelect = true;
  try {
    selectNanoGptModel({
      modelId,
      catalogMap: state.catalogMap,
      settings: state.settings,
      context: state.context,
      openaiMod: state.openaiMod,
      doc: globalThis.document,
    });
  } finally {
    state.isSyncingSelect = false;
  }
  syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
}

async function handleLaunchArena(customLineup = null, options = {}) {
  const activePreset = getActivePresetName(state.context, state.openaiMod, globalThis.document);
  const lineup =
    Array.isArray(customLineup) && customLineup.length >= 2
      ? customLineup
      : getArenaSlots(state.settings, activePreset);

  if (!Array.isArray(lineup) || lineup.length < 2) {
    drawerCtrl?.showToast('Pick 2–4 Arena slots in NanoGPT Curator to run Parallel Arena.');
    modalCtrl?.open();
    return null;
  }

  try {
    const { runState, completionPromise } = await launchParallelArenaRun({
      slots: lineup,
      catalogMap: state.catalogMap,
      settings: state.settings,
      context: state.context,
      openaiMod: state.openaiMod,
      doc: globalThis.document,
      consumeDirectorNote: () => directorNoteStore?.consume() || '',
      skipUserSubmit: Boolean(options?.skipUserSubmit),
      onUpdate(updated) {
        drawerCtrl?.updateRun(updated);
      },
    });
    state.activeArenaRun = runState;
    drawerCtrl?.openRun(runState);
    steeringBarCtrl?.closeSubrows();
    return { runState, completionPromise };
  } catch (err) {
    drawerCtrl?.showToast(`Arena error: ${err?.message || err}`);
    return null;
  }
}

async function handleRemoveLegacyGuidedGenerations(force = false) {
  try {
    const res = await cleanupLegacyGuidedGenerations({
      context: state.context,
      settings: state.settings,
      doc: globalThis.document,
      force,
      onToast(msg) {
        drawerCtrl?.showToast(msg);
      },
    });
    state.lastLegacyCleanupResult = res;
    settingsUiCtrl?.render();
    if (force && !res.found && res.message) {
      drawerCtrl?.showToast(res.message);
    }
    return res;
  } catch (err) {
    const fallback = { skipped: false, found: false, deleted: false, error: err?.message || String(err) };
    state.lastLegacyCleanupResult = fallback;
    if (force) {
      drawerCtrl?.showToast(`Legacy cleanup error: ${fallback.error}`);
    }
    return fallback;
  }
}

async function handleSelfUpdate(options = {}) {
  if (state.isCheckingUpdate) return state.lastSelfUpdateResult;
  state.isCheckingUpdate = true;
  settingsUiCtrl?.render();
  if (modalCtrl?.isOpen()) modalCtrl.render();

  try {
    const res = await checkAndUpdateNanoArena({
      context: state.context,
      onToast(msg) {
        drawerCtrl?.showToast(msg);
      },
      ...options,
    });
    state.lastSelfUpdateResult = res;
    return res;
  } catch (err) {
    const fallback = { ok: false, error: err?.message || String(err) };
    state.lastSelfUpdateResult = fallback;
    drawerCtrl?.showToast(`NanoArena update error: ${fallback.error}`);
    return fallback;
  } finally {
    state.isCheckingUpdate = false;
    settingsUiCtrl?.render();
    if (modalCtrl?.isOpen()) modalCtrl.render();
  }
}

async function handleHealPresetAutoGuard(force = false) {
  try {
    const res = await healPresetAutoGuardGit({
      context: state.context,
      settings: state.settings,
      force,
      onToast(msg) {
        drawerCtrl?.showToast(msg);
      },
    });
    state.lastPresetAutoGuardHealResult = res;
    settingsUiCtrl?.render();
    return res;
  } catch (err) {
    const fallback = { skipped: false, found: false, healed: false, error: err?.message || String(err) };
    state.lastPresetAutoGuardHealResult = fallback;
    if (force) {
      drawerCtrl?.showToast(`Preset-Auto-Guard repair error: ${fallback.error}`);
    }
    return fallback;
  }
}

function bindHostListeners() {
  const doc = globalThis.document;
  const selectEl = doc?.getElementById?.('model_nanogpt_select');

  if (selectEl && !selectEl.dataset.snaBound) {
    selectEl.dataset.snaBound = '1';
    selectEl.addEventListener('change', () => {
      handleModelSelectionChange(selectEl.value);
    });
    if (typeof globalThis.jQuery === 'function') {
      try {
        globalThis.jQuery(selectEl).on('select2:select', () => {
          handleModelSelectionChange(selectEl.value);
        });
      } catch {
        // Ignore when Select2 isn't loaded
      }
    }
  }

  const paygCheckbox = doc?.getElementById?.('nanogpt_payg_override');
  if (paygCheckbox && !paygCheckbox.dataset.snaBound) {
    paygCheckbox.dataset.snaBound = '1';
    paygCheckbox.addEventListener('change', () => {
      const oai = getOaiSettings(state.context, state.openaiMod);
      if (oai) {
        oai.nanogpt_payg_override = Boolean(paygCheckbox.checked);
      }
      toolbarCtrl?.render();
    });
  }

  const presetSelect = doc?.getElementById?.('settings_preset_openai');
  if (presetSelect && !presetSelect.dataset.snaBound) {
    presetSelect.dataset.snaBound = '1';
    presetSelect.addEventListener('change', () => {
      settingsUiCtrl?.render();
      if (modalCtrl?.isOpen()) modalCtrl.render();
    });
  }

  // Listen to SillyTavern lifecycle / profile switch / chat events
  const eventSource = state.context?.eventSource;
  const eventTypes = state.context?.eventTypes || {};
  if (eventSource && typeof eventSource.on === 'function') {
    const syncEvents = [
      eventTypes.SETTINGS_UPDATED,
      eventTypes.CHAT_COMPLETION_SETTINGS_READY,
      eventTypes.CONNECTION_PROFILE_LOADED,
      'connection_profile_loaded',
      'oai_preset_changed_after',
    ].filter(Boolean);

    for (const evt of new Set(syncEvents)) {
      eventSource.on(evt, () => {
        syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
      });
    }

    const chatUiEvents = [
      eventTypes.MESSAGE_RECEIVED,
      eventTypes.MESSAGE_SWIPED,
      eventTypes.USER_MESSAGE_RENDERED,
      eventTypes.CHAT_CHANGED,
      'chat_id_changed',
    ].filter(Boolean);

    for (const evt of new Set(chatUiEvents)) {
      eventSource.on(evt, () => {
        steeringBarCtrl?.render();
      });
    }
  }
}

export async function initNanoArena() {
  if (state.initialized) return state;

  const context = globalThis.SillyTavern?.getContext?.();
  if (!context) {
    console.warn('[NanoArena] SillyTavern.getContext() unavailable; delaying init.');
    return null;
  }

  state.initialized = true;
  state.context = context;
  state.settings = getExtensionSettings(context);

  try {
    state.openaiMod = await import('/scripts/openai.js');
  } catch (err) {
    console.warn('[NanoArena] Could not import /scripts/openai.js:', err?.message || err);
    state.openaiMod = null;
  }

  directorNoteStore = createDirectorNoteStore({
    onChange() {
      steeringBarCtrl?.render();
    },
  });
  directorNoteStore.bindPromptReadyListener(state.context, () => state.settings);

  toolbarCtrl = createCuratorToolbarController({
    getState,
    onFilterChange(tier) {
      state.settings.activeTierFilter = tier;
      saveExtensionSettings(state.context);
      syncSelectAndGuard({ rebuildSelect: true, runGuard: false });
    },
    onOpenCurator() {
      modalCtrl?.open();
    },
    onRefreshCatalog() {
      refreshCatalog(true);
    },
  });

  modalCtrl = createCuratorModalController({
    getState,
    onSelectModel: handleSelectModelFromUi,
    onSettingsChanged() {
      syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
    },
    onRefreshCatalog() {
      refreshCatalog(true);
    },
    onLaunchArena() {
      handleLaunchArena();
    },
    onSelfUpdate() {
      return handleSelfUpdate();
    },
  });

  drawerCtrl = createArenaDrawerController({
    getState,
    async onPickWinner(runState, candId) {
      const result = await commitArenaWinner({
        runState,
        chosenCandidateId: candId,
        context: state.context,
        settings: state.settings,
        openaiMod: state.openaiMod,
        doc: globalThis.document,
      });
      state.activeArenaRun = null;
      settingsUiCtrl?.render();
      steeringBarCtrl?.render();
      if (modalCtrl?.isOpen()) modalCtrl.render();
      return result;
    },
    async onCommitStitched(runState, { text, donors }) {
      const result = await commitArenaStitchedResult({
        runState,
        stitchedText: text,
        donorIds: donors,
        context: state.context,
      });
      state.activeArenaRun = null;
      settingsUiCtrl?.render();
      steeringBarCtrl?.render();
      return result;
    },
    onOpenCurator() {
      modalCtrl?.open();
    },
  });

  stitchSheetCtrl = createStitchSheetController({
    getState,
    onCommitted() {
      steeringBarCtrl?.render();
    },
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  reviseSheetCtrl = createReviseSheetController({
    getState,
    onCommitted() {
      steeringBarCtrl?.render();
    },
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  steeringBarCtrl = createSteeringBarController({
    getState,
    directorNoteStore,
    onLaunchArenaRegen() {
      return handleLaunchArena(null, { skipUserSubmit: true });
    },
    onOpenRevise() {
      reviseSheetCtrl?.open();
    },
    onOpenStitch() {
      stitchSheetCtrl?.open();
    },
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  settingsUiCtrl = createSettingsUiController({
    getState,
    onSettingsChanged() {
      syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
    },
    onOpenCurator(tab) {
      modalCtrl?.open(tab || null);
    },
    onLaunchArena() {
      handleLaunchArena();
    },
    onRefreshCatalog() {
      refreshCatalog(true);
    },
    onOpenRevise() {
      reviseSheetCtrl?.open();
    },
    onOpenStitch() {
      stitchSheetCtrl?.open();
    },
    onRemoveLegacyGuidedGenerations(force) {
      return handleRemoveLegacyGuidedGenerations(force);
    },
    onSelfUpdate() {
      return handleSelfUpdate();
    },
    onHealPresetAutoGuard(force) {
      return handleHealPresetAutoGuard(force);
    },
  });

  toolbarCtrl.render();
  settingsUiCtrl.render();
  steeringBarCtrl.render();
  bindHostListeners();

  // Expose safe public API for debugging, slash macros, and Playwright verification
  globalThis.SillyTavernNanoArena = {
    getState,
    refreshCatalog,
    openCurator: (tab) => modalCtrl?.open(tab || null),
    closeCurator: () => modalCtrl?.close(),
    selectModel: handleSelectModelFromUi,
    launchArena: handleLaunchArena,
    syncSelectAndGuard,
    openRevise: () => reviseSheetCtrl?.open(),
    openStitch: () => stitchSheetCtrl?.open(),
    getDirectorNote: () => directorNoteStore?.get() || '',
    setDirectorNote: (val) => directorNoteStore?.set(val),
    removeLegacyGuidedGenerations: (force = true) => handleRemoveLegacyGuidedGenerations(force),
    checkSelfUpdate: (opts) => handleSelfUpdate(opts),
    healPresetAutoGuard: (force = true) => handleHealPresetAutoGuard(force),
    buildSamplerArenaSlots,
    applySamplersToActiveSettings: (overrides) =>
      applySamplersToActiveSettings(overrides, {
        context: state.context,
        openaiMod: state.openaiMod,
        doc: globalThis.document,
      }),
  };

  // Automatic one-time legacy GuidedGenerations removal (non-blocking)
  if (
    state.settings.autoRemoveGuidedGenerations !== false &&
    !state.settings.guidedGenerationsRemoved
  ) {
    void handleRemoveLegacyGuidedGenerations(false);
  }

  // Automatic one-time Preset-Auto-Guard Git source metadata healer (non-blocking)
  if (
    state.settings.autoHealPresetAutoGuard !== false &&
    !state.settings.presetAutoGuardGitHealed
  ) {
    void handleHealPresetAutoGuard(false);
  }

  // Load dual NanoGPT catalog asynchronously
  await refreshCatalog(false);
  return state;
}

function bootstrap() {
  const ctx = globalThis.SillyTavern?.getContext?.();
  const eventSource = ctx?.eventSource;
  const appReadyEvt = ctx?.eventTypes?.APP_READY;

  if (eventSource && appReadyEvt && typeof eventSource.on === 'function') {
    eventSource.on(appReadyEvt, () => {
      initNanoArena();
    });
  }

  if (globalThis.document?.readyState === 'loading') {
    globalThis.document.addEventListener('DOMContentLoaded', () => {
      if (!state.initialized && globalThis.SillyTavern?.getContext) {
        initNanoArena();
      }
    });
  } else if (globalThis.SillyTavern?.getContext) {
    queueMicrotask(() => {
      if (!state.initialized) {
        initNanoArena();
      }
    });
  }
}

bootstrap();
