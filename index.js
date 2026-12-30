import { createArenaDrawerController } from './src/arena-drawer.js';
import {
  createArenaRecoveryStore,
  rehydrateArenaRunSnapshot,
  resolveRecoveryChatKey,
} from './src/arena-recovery.js';
import {
  commitArenaWinner,
  findPendingLineupSwaps,
  launchParallelArenaRun,
  reconcileSwappedLineupSlots,
  retryArenaCandidate,
  swapAndRetryArenaCandidate,
} from './src/arena-runner.js';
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
import { createGreetingsSheetController } from './src/greetings-ui.js';
import {
  applyFilterHitsToImageCatalog,
  fetchNanoGptImageCatalog,
} from './src/image-catalog.js';
import { createAutoIllustrateCoordinator } from './src/image-runner.js';
import { createImageStudioSheetController } from './src/image-ui.js';
import { getActivePresetName } from './src/preset-assembler.js';
import { createReviseSheetController } from './src/revise-ui.js';
import { applySamplersToActiveSettings, buildSamplerArenaSlots } from './src/sampler-spice.js';
import { checkAndUpdateNanoArena, healPresetAutoGuardGit } from './src/self-update.js';
import { ensureActiveCharacterHydrated } from './src/sequential-greetings.js';
import { createSettingsUiController } from './src/settings-panel.js';
import { getArenaSlots, getExtensionSettings, saveExtensionSettings } from './src/settings.js';
import { createSteeringBarController } from './src/steering-bar.js';
import { commitArenaStitchedResult } from './src/stitch-engine.js';
import { createStitchSheetController } from './src/stitch-ui.js';
import { createUsageTracker } from './src/usage-tracker.js';
import { createUsageSheetController } from './src/usage-ui.js';
import { sharedWakeLock } from './src/wake-lock.js';

const state = {
  initialized: false,
  eventsBound: false,
  context: null,
  openaiMod: null,
  settings: null,
  catalogModels: [],
  catalogMap: new Map(),
  isLoading: false,
  isLaunchingArena: false,
  lastError: null,
  fetchedAt: 0,
  isSyncingSelect: false,
  activeArenaRun: null,
  isCheckingUpdate: false,
  lastSelfUpdateResult: null,
  lastPresetAutoGuardHealResult: null,
};

let catalogRefreshPromise = null;
let imageCatalogRefreshPromise = null;
const arenaRecovery = createArenaRecoveryStore();

const imageState = {
  imageCatalogModels: [],
  imageCatalogMap: new Map(),
  isLoadingImageCatalog: false,
  imageCatalogFetchedAt: 0,
  imageCatalogError: null,
  selectedRefImageUrl: '',
};

let toolbarCtrl = null;
let modalCtrl = null;
let drawerCtrl = null;
let settingsUiCtrl = null;
let directorNoteStore = null;
let steeringBarCtrl = null;
let stitchSheetCtrl = null;
let reviseSheetCtrl = null;
let greetingsSheetCtrl = null;
let usageSheetCtrl = null;
let imageSheetCtrl = null;
let autoIllustrateCtrl = null;

const usageTracker = createUsageTracker({
  onChange() {
    steeringBarCtrl?.render();
    if (usageSheetCtrl?.isOpen()) {
      usageSheetCtrl.render();
    }
    if (imageSheetCtrl?.isOpen()) {
      imageSheetCtrl.render();
    }
  },
});

function getImageState() {
  return imageState;
}

function rebuildImageCatalogMap(models) {
  const map = new Map();
  for (const m of models) {
    if (m?.id) map.set(m.id, m);
  }
  imageState.imageCatalogMap = map;
}

function syncImageFilterHitsIntoMemory() {
  if (imageState.imageCatalogModels.length === 0) return;
  imageState.imageCatalogModels = applyFilterHitsToImageCatalog(imageState.imageCatalogModels);
  rebuildImageCatalogMap(imageState.imageCatalogModels);
}

async function refreshImageCatalog(forceRefresh = false) {
  if (imageState.isLoadingImageCatalog && imageCatalogRefreshPromise) {
    return imageCatalogRefreshPromise;
  }
  imageState.isLoadingImageCatalog = true;
  imageState.imageCatalogError = null;
  if (imageSheetCtrl?.isOpen()) imageSheetCtrl.render();

  imageCatalogRefreshPromise = (async () => {
    try {
      const result = await fetchNanoGptImageCatalog({ forceRefresh });
      imageState.imageCatalogModels = result.models;
      imageState.imageCatalogFetchedAt = result.fetchedAt;
      imageState.imageCatalogError = result.error;
      rebuildImageCatalogMap(result.models);
      return result;
    } catch (err) {
      imageState.imageCatalogError = err?.message || String(err);
      return null;
    } finally {
      imageState.isLoadingImageCatalog = false;
      imageCatalogRefreshPromise = null;
      if (imageSheetCtrl?.isOpen()) imageSheetCtrl.render();
    }
  })();

  return imageCatalogRefreshPromise;
}

function openImageStudio() {
  imageSheetCtrl?.open();
}

function handleArenaUsageUpdate(runState, opts = {}) {
  if (!runState) return;
  if (opts?.candidateFinished?.costInfo) {
    usageTracker.recordArenaRun(runState);
    void usageTracker.refreshAccountUsage({ force: false });
  } else if (opts?.immediate && runState.candidates?.some((c) => c?.costInfo)) {
    usageTracker.recordArenaRun(runState);
  }
}

function handleHelperUsage(info) {
  if (!info?.costInfo) return;
  usageTracker.recordHelperGeneration(info);
  void usageTracker.refreshAccountUsage({ force: false });
}

function handleArenaHelperUsage(info) {
  if (!info?.costInfo) return;
  usageTracker.recordHelperGeneration({ ...info, foldIntoOpenArena: true });
  void usageTracker.refreshAccountUsage({ force: false });
}

function refreshLiveContext() {
  const fresh = globalThis.SillyTavern?.getContext?.();
  if (fresh) {
    state.context = fresh;
  }
  return state.context;
}

function hydrateCurrentCharacterAndRender() {
  const ctx = refreshLiveContext();
  if (!ctx) return;
  void ensureActiveCharacterHydrated(ctx).then((changed) => {
    if (changed) {
      refreshLiveContext();
      steeringBarCtrl?.render();
      if (greetingsSheetCtrl?.isOpen()) {
        greetingsSheetCtrl.render();
      }
    }
  });
}

function getState() {
  refreshLiveContext();
  return state;
}

function getCurrentChatId() {
  const ctx = refreshLiveContext();
  if (!ctx) return null;
  if (ctx.chatId !== undefined && ctx.chatId !== null) return ctx.chatId;
  if (typeof ctx.getCurrentChatId === 'function') {
    return ctx.getCurrentChatId() ?? null;
  }
  return null;
}

function getResumableArenaSummary() {
  const chatId = getCurrentChatId();
  const base = arenaRecovery.getSummary(chatId, state.activeArenaRun);
  if (!base?.hasResumable) return base;

  const chatKey = resolveRecoveryChatKey(chatId);
  const runOrSnap =
    state.activeArenaRun && resolveRecoveryChatKey(state.activeArenaRun.chatId) === chatKey
      ? state.activeArenaRun
      : arenaRecovery.load(chatId);
  const pendingSwaps = runOrSnap
    ? findPendingLineupSwaps(runOrSnap, state.settings, state.catalogMap)
    : [];
  return {
    ...base,
    pendingSwaps,
  };
}

function persistRunSnapshot(runState, { immediate = false } = {}) {
  if (!runState) return;
  arenaRecovery.save(runState, { immediate });
}

function clearSavedArenaForChat(chatId = getCurrentChatId()) {
  arenaRecovery.clear(chatId);
}

function discardArenaRun({ chatId = getCurrentChatId(), quiet = false } = {}) {
  const targetKey = resolveRecoveryChatKey(chatId);
  if (state.activeArenaRun) {
    const activeKey = resolveRecoveryChatKey(state.activeArenaRun.chatId);
    if (activeKey === targetKey) {
      const oldRun = state.activeArenaRun;
      state.activeArenaRun = null;
      try {
        oldRun.abortAll?.();
      } catch {
        // Ignore
      }
      if (oldRun.id) {
        void sharedWakeLock.release(oldRun.id);
      }
      drawerCtrl?.discardRun?.();
    }
  }
  clearSavedArenaForChat(chatId);
  settingsUiCtrl?.render();
  if (modalCtrl?.isOpen()) modalCtrl.render();
  if (!quiet) {
    drawerCtrl?.showToast('Discarded uncommitted Arena results.');
  }
}

function applyAndRunPendingLineupSwaps(runState) {
  const swaps = reconcileSwappedLineupSlots({
    runState,
    settings: state.settings,
    catalogMap: state.catalogMap,
    openaiMod: state.openaiMod,
  });
  if (swaps.length > 0) {
    const firstIdx = runState.candidates.findIndex((c) => c.id === swaps[0].candId);
    if (firstIdx >= 0) {
      runState.activeCardIndex = firstIdx;
    }
    persistRunSnapshot(runState, { immediate: true });
    for (const sw of swaps) {
      void runState.retryCandidate?.(sw.candId);
    }
  }
  return swaps;
}

function resumeLastArena({ focusCardIndex = null, skipAutoSwap = false } = {}) {
  const chatId = getCurrentChatId();
  const chatKey = resolveRecoveryChatKey(chatId);

  // 1. Live in-memory run for this chat (including background in-flight streams!)
  if (
    state.activeArenaRun &&
    resolveRecoveryChatKey(state.activeArenaRun.chatId) === chatKey
  ) {
    const swaps = skipAutoSwap ? [] : applyAndRunPendingLineupSwaps(state.activeArenaRun);
    modalCtrl?.close({ skipSwapCancel: true });
    drawerCtrl?.resumeRun(state.activeArenaRun, {
      focusCardIndex:
        focusCardIndex !== null
          ? focusCardIndex
          : swaps.length > 0
            ? state.activeArenaRun.activeCardIndex
            : null,
    });
    if (swaps.length > 0) {
      drawerCtrl?.showToast(
        swaps.length === 1
          ? `⇄ Swapped Card ${swaps[0].letter} to ${swaps[0].newModelName} — regenerating…`
          : `⇄ Swapped ${swaps.length} failed cards to your updated Lineup — regenerating…`,
      );
    }
    return state.activeArenaRun;
  }

  // 2. Restore persisted snapshot from localStorage (survives full TauriTavern WebView reload!)
  const snap = arenaRecovery.load(chatId);
  if (!snap) {
    drawerCtrl?.showToast('No saved Arena results available for this chat.');
    return null;
  }

  const restored = rehydrateArenaRunSnapshot(snap, {
    openaiMod: state.openaiMod,
    retryCandidateImpl(runState, candId) {
      return retryArenaCandidate({
        runState,
        candId,
        catalogMap: state.catalogMap,
        settings: state.settings,
        context: state.context,
        openaiMod: state.openaiMod,
        doc: globalThis.document,
        onUpdate(updated, opts) {
          handleArenaUsageUpdate(updated, opts);
          persistRunSnapshot(updated, { immediate: Boolean(opts?.immediate) });
          drawerCtrl?.updateRun(updated, opts);
        },
      });
    },
    swapCandidateModelImpl(runState, candId, newModelId, opts = {}) {
      return swapAndRetryArenaCandidate({
        runState,
        candId,
        newModelId,
        ...opts,
        catalogMap: state.catalogMap,
        settings: state.settings,
        context: state.context,
        openaiMod: state.openaiMod,
        doc: globalThis.document,
        onUpdate(updated, updOpts) {
          handleArenaUsageUpdate(updated, updOpts);
          persistRunSnapshot(updated, { immediate: Boolean(updOpts?.immediate) });
          drawerCtrl?.updateRun(updated, updOpts);
        },
      });
    },
  });

  if (!restored) return null;

  state.activeArenaRun = restored;
  const swaps = skipAutoSwap ? [] : applyAndRunPendingLineupSwaps(restored);
  persistRunSnapshot(restored, { immediate: true });
  modalCtrl?.close({ skipSwapCancel: true });
  drawerCtrl?.openRun(restored, {
    initialCardIndex:
      focusCardIndex !== null
        ? focusCardIndex
        : Number.isInteger(restored.activeCardIndex)
          ? restored.activeCardIndex
          : 0,
  });
  if (swaps.length > 0) {
    drawerCtrl?.showToast(
      swaps.length === 1
        ? `⇄ Swapped Card ${swaps[0].letter} to ${swaps[0].newModelName} — regenerating…`
        : `⇄ Swapped ${swaps.length} failed cards to your updated Lineup — regenerating…`,
    );
  }
  settingsUiCtrl?.render();
  return restored;
}

function rebuildCatalogMap(models) {
  const map = new Map();
  for (const m of models) {
    if (m?.id) map.set(m.id, m);
  }
  state.catalogMap = map;
}

function syncSelectAndGuard({ rebuildSelect = true, runGuard = true } = {}) {
  refreshLiveContext();
  const doc = globalThis.document;
  bindDomHostListeners();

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
  hydrateCurrentCharacterAndRender();
}

async function refreshCatalog(forceRefresh = false) {
  if (state.isLoading && catalogRefreshPromise) return catalogRefreshPromise;
  state.isLoading = true;
  state.lastError = null;
  toolbarCtrl?.render();

  catalogRefreshPromise = (async () => {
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
      catalogRefreshPromise = null;
      syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
    }
  })();

  return catalogRefreshPromise;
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
  if (state.isLaunchingArena) return null;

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

  state.isLaunchingArena = true;
  try {
    // On cold boot, briefly await in-flight catalog fetch so Sub vs PAYG tiers are known!
    if (state.isLoading && catalogRefreshPromise && state.catalogMap.size === 0) {
      await Promise.race([
        catalogRefreshPromise,
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }

    // Abort & clear any prior uncommitted Arena run for this chat when launching a fresh run
    const chatId = getCurrentChatId();
    if (state.activeArenaRun) {
      try {
        state.activeArenaRun.abortAll?.();
      } catch {
        // Ignore
      }
      if (state.activeArenaRun.id) {
        void sharedWakeLock.release(state.activeArenaRun.id);
      }
      state.activeArenaRun = null;
    }
    clearSavedArenaForChat(chatId);

    const { runState, completionPromise } = await launchParallelArenaRun({
      slots: lineup,
      catalogMap: state.catalogMap,
      settings: state.settings,
      context: state.context,
      openaiMod: state.openaiMod,
      doc: globalThis.document,
      consumeDirectorNote: () => directorNoteStore?.consume() || '',
      skipUserSubmit: Boolean(options?.skipUserSubmit),
      onUpdate(updated, updateOpts) {
        handleArenaUsageUpdate(updated, updateOpts);
        persistRunSnapshot(updated, { immediate: Boolean(updateOpts?.immediate) });
        drawerCtrl?.updateRun(updated, updateOpts);
        if (updateOpts?.immediate && modalCtrl?.isOpen()) {
          modalCtrl.render();
        }
        if (updateOpts?.immediate) {
          settingsUiCtrl?.render();
        }
      },
    });
    state.activeArenaRun = runState;
    persistRunSnapshot(runState, { immediate: true });
    if (runState.submittedUserMessage) {
      steeringBarCtrl?.clearRestoreOutline?.();
    }
    drawerCtrl?.openRun(runState);
    steeringBarCtrl?.closeSubrows();
    settingsUiCtrl?.render();
    return { runState, completionPromise };
  } catch (err) {
    drawerCtrl?.showToast(`Arena error: ${err?.message || err}`);
    return null;
  } finally {
    state.isLaunchingArena = false;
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

function handleChatChanged() {
  refreshLiveContext();
  // 1. Preserve any in-progress Arena run under its OWN old chatId, aborting active streams so
  //    nothing leaks into the newly opened chat (and switching back later lets you resume it!)
  if (state.activeArenaRun) {
    const oldRun = state.activeArenaRun;
    persistRunSnapshot(oldRun, { immediate: true });
    try {
      oldRun.abortAll?.();
    } catch {
      // Ignore
    }
    if (oldRun.id) {
      void sharedWakeLock.release(oldRun.id);
    }
    state.activeArenaRun = null;
    drawerCtrl?.discardRun?.();
  }

  // 2. Abort active Expand stream, close Revise/Stitch sheets, and clear ephemeral steering state
  steeringBarCtrl?.abortExpand?.();
  steeringBarCtrl?.clearRestoreOutline?.();
  steeringBarCtrl?.closeSubrows?.();
  directorNoteStore?.clear?.({ silent: true });
  reviseSheetCtrl?.close?.();
  stitchSheetCtrl?.close?.();
  greetingsSheetCtrl?.close?.();
  usageSheetCtrl?.close?.();
  imageSheetCtrl?.close?.();
  imageState.selectedRefImageUrl = '';
  usageTracker.finalizeOpenArenaTurn();
  usageTracker.seedExistingChatMessages(state.context);
  autoIllustrateCtrl?.seedExistingChat?.(state.context);

  steeringBarCtrl?.render();
  settingsUiCtrl?.render();
  if (modalCtrl?.isOpen()) {
    modalCtrl.render();
  }
  hydrateCurrentCharacterAndRender();
}

/**
 * Idempotent DOM listener binding (safe to call repeatedly on `APP_READY` & `syncSelectAndGuard`
 * so late-mounted SillyTavern/TauriTavern controls are always bound).
 */
function bindDomHostListeners() {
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
      if (paygCheckbox.dataset.snaSyncingPayg === '1') return;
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
}

/**
 * One-time SillyTavern `eventSource` listener registration (strictly guarded by `state.eventsBound`
 * so `SETTINGS_UPDATED` / `CHAT_CHANGED` never multiply recursively).
 */
function bindEventSourceListeners() {
  if (state.eventsBound) return;
  const eventSource = state.context?.eventSource;
  const eventTypes = state.context?.eventTypes || {};
  if (!eventSource || typeof eventSource.on !== 'function') return;

  state.eventsBound = true;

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

  const chatChangeEvents = [eventTypes.CHAT_CHANGED, 'chat_id_changed'].filter(Boolean);
  for (const evt of new Set(chatChangeEvents)) {
    eventSource.on(evt, () => {
      handleChatChanged();
    });
  }

  if (eventTypes.USER_MESSAGE_RENDERED) {
    eventSource.on(eventTypes.USER_MESSAGE_RENDERED, () => {
      usageTracker.finalizeOpenArenaTurn();
      steeringBarCtrl?.clearRestoreOutline?.();
      steeringBarCtrl?.render();
    });
  }

  const messageTrackEvents = [
    eventTypes.MESSAGE_RECEIVED,
    eventTypes.CHARACTER_MESSAGE_RENDERED,
    'character_message_rendered',
  ].filter(Boolean);
  for (const evt of new Set(messageTrackEvents)) {
    eventSource.on(evt, (messageIndex) => {
      refreshLiveContext();
      const idx = typeof messageIndex === 'number' ? messageIndex : null;
      const recorded = usageTracker.recordSingleModelChatMessage({
        context: state.context,
        messageIndex: idx,
        catalogMap: state.catalogMap,
        openaiMod: state.openaiMod,
      });
      if (recorded) {
        void usageTracker.refreshAccountUsage({ force: false });
      }
      if (
        evt === eventTypes.CHARACTER_MESSAGE_RENDERED ||
        evt === 'character_message_rendered'
      ) {
        void autoIllustrateCtrl?.maybeIllustrateMessage?.({
          messageIndex: idx,
          source: 'single',
        });
      }
      steeringBarCtrl?.render();
      hydrateCurrentCharacterAndRender();
    });
  }

  if (eventTypes.MESSAGE_SWIPED) {
    eventSource.on(eventTypes.MESSAGE_SWIPED, (messageIndex) => {
      refreshLiveContext();
      const idx = typeof messageIndex === 'number' ? messageIndex : null;
      void autoIllustrateCtrl?.maybeIllustrateMessage?.({
        messageIndex: idx,
        source: 'single',
      });
      steeringBarCtrl?.render();
      hydrateCurrentCharacterAndRender();
    });
  }
}

export async function initNanoArena() {
  if (state.initialized) {
    bindDomHostListeners();
    bindEventSourceListeners();
    syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
    return state;
  }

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
    getResumableArena: getResumableArenaSummary,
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
    onResumeArena() {
      resumeLastArena();
    },
    onDiscardSavedArena() {
      discardArenaRun();
    },
    onConfirmCandidateSwap(target, newModelId) {
      const run = resumeLastArena({
        focusCardIndex: Number.isInteger(target?.cardIndex) ? target.cardIndex : null,
        skipAutoSwap: true,
      });
      if (!run || !target?.candId) return;
      const candIdx = run.candidates.findIndex((c) => c.id === target.candId);
      if (candIdx >= 0) {
        run.activeCardIndex = candIdx;
        drawerCtrl?.resumeRun(run, { focusCardIndex: candIdx });
      }
      if (typeof run.swapCandidateModel === 'function') {
        void run.swapCandidateModel(target.candId, newModelId);
      } else {
        void swapAndRetryArenaCandidate({
          runState: run,
          candId: target.candId,
          newModelId,
          catalogMap: state.catalogMap,
          settings: state.settings,
          context: state.context,
          openaiMod: state.openaiMod,
          doc: globalThis.document,
          onUpdate(updated, opts) {
            handleArenaUsageUpdate(updated, opts);
            persistRunSnapshot(updated, { immediate: Boolean(opts?.immediate) });
            drawerCtrl?.updateRun(updated, opts);
          },
        });
      }
      syncSelectAndGuard({ rebuildSelect: false, runGuard: false });
      const meta = state.catalogMap.get(newModelId);
      drawerCtrl?.showToast(
        `⇄ Card ${target.letter}: regenerating with ${meta?.name || newModelId}…`,
      );
    },
    onCancelCandidateSwap(target) {
      resumeLastArena({
        focusCardIndex: Number.isInteger(target?.cardIndex) ? target.cardIndex : null,
        skipAutoSwap: true,
      });
    },
    onSelfUpdate() {
      return handleSelfUpdate();
    },
  });

  drawerCtrl = createArenaDrawerController({
    getState,
    onPersistRun(runState, opts) {
      persistRunSnapshot(runState, opts);
      settingsUiCtrl?.render();
      if (modalCtrl?.isOpen()) modalCtrl.render();
    },
    onMinimizeRun(runState) {
      persistRunSnapshot(runState, { immediate: true });
      settingsUiCtrl?.render();
      if (modalCtrl?.isOpen()) modalCtrl.render();
    },
    onDiscardRun(runState) {
      const chatId = runState?.chatId ?? getCurrentChatId();
      if (state.activeArenaRun && (!runState || state.activeArenaRun.id === runState.id)) {
        state.activeArenaRun = null;
      }
      clearSavedArenaForChat(chatId);
      settingsUiCtrl?.render();
      if (modalCtrl?.isOpen()) modalCtrl.render();
    },
    onHelperUsage: handleArenaHelperUsage,
    async onPickWinner(runState, candId) {
      const result = await commitArenaWinner({
        runState,
        chosenCandidateId: candId,
        context: state.context,
        settings: state.settings,
        openaiMod: state.openaiMod,
        doc: globalThis.document,
      });
      usageTracker.finalizeOpenArenaTurn();
      state.activeArenaRun = null;
      clearSavedArenaForChat(runState?.chatId ?? getCurrentChatId());
      settingsUiCtrl?.render();
      steeringBarCtrl?.render();
      if (modalCtrl?.isOpen()) modalCtrl.render();
      void autoIllustrateCtrl?.maybeIllustrateMessage?.({
        messageIndex: result?.messageIndex ?? null,
        source: 'arena_commit',
      });
      return result;
    },
    async onCommitStitched(runState, { text, donors }) {
      const result = await commitArenaStitchedResult({
        runState,
        stitchedText: text,
        donorIds: donors,
        context: state.context,
      });
      usageTracker.finalizeOpenArenaTurn();
      state.activeArenaRun = null;
      clearSavedArenaForChat(runState?.chatId ?? getCurrentChatId());
      settingsUiCtrl?.render();
      steeringBarCtrl?.render();
      if (modalCtrl?.isOpen()) modalCtrl.render();
      void autoIllustrateCtrl?.maybeIllustrateMessage?.({
        messageIndex: result?.messageIndex ?? null,
        source: 'arena_commit',
      });
      return result;
    },
    onOpenCurator() {
      modalCtrl?.open();
    },
    onRequestSwapCandidate(runState, cand) {
      const cardIndex = Array.isArray(runState?.candidates)
        ? runState.candidates.findIndex((c) => c.id === cand?.id)
        : -1;
      modalCtrl?.openForCandidateSwap({
        runId: runState?.id || '',
        candId: cand?.id || '',
        cardIndex: cardIndex >= 0 ? cardIndex : 0,
        letter: cand?.letter || '?',
        modelId: cand?.modelId || '',
        modelName: cand?.modelName || cand?.modelId || '',
        isBlindMasked: Boolean(runState?.wasBlind && !runState?.revealed),
      });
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
    onHelperUsage: handleHelperUsage,
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  greetingsSheetCtrl = createGreetingsSheetController({
    getState,
    onChanged() {
      steeringBarCtrl?.render();
    },
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  usageSheetCtrl = createUsageSheetController({
    usageTracker,
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  autoIllustrateCtrl = createAutoIllustrateCoordinator({
    getState,
    getImageState,
    usageTracker,
    onStateChanged() {
      steeringBarCtrl?.render();
      if (imageSheetCtrl?.isOpen()) {
        imageSheetCtrl.render();
      }
    },
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  imageSheetCtrl = createImageStudioSheetController({
    getState,
    getImageState,
    autoIllustrateCtrl,
    usageTracker,
    onRefreshImageCatalog: refreshImageCatalog,
    onFilterHitsUpdated: syncImageFilterHitsIntoMemory,
    onStateChanged() {
      steeringBarCtrl?.render();
      settingsUiCtrl?.render();
    },
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  steeringBarCtrl = createSteeringBarController({
    getState,
    directorNoteStore,
    getUsageSummary: () => usageTracker.getSummary(),
    isAutoImageEnabled: () => Boolean(autoIllustrateCtrl?.isEnabled?.()),
    onLaunchArenaRegen() {
      return handleLaunchArena(null, { skipUserSubmit: true });
    },
    onOpenRevise() {
      reviseSheetCtrl?.open();
    },
    onOpenStitch() {
      stitchSheetCtrl?.open();
    },
    onOpenGreetings() {
      greetingsSheetCtrl?.open();
    },
    onOpenUsage() {
      usageSheetCtrl?.open();
    },
    onOpenImage() {
      openImageStudio();
    },
    onHelperUsage: handleHelperUsage,
    onToast(msg) {
      drawerCtrl?.showToast(msg);
    },
  });

  settingsUiCtrl = createSettingsUiController({
    getState,
    getResumableArena: getResumableArenaSummary,
    onSettingsChanged() {
      syncSelectAndGuard({ rebuildSelect: true, runGuard: true });
    },
    onOpenCurator(tab) {
      modalCtrl?.open(tab || null);
    },
    onLaunchArena() {
      handleLaunchArena();
    },
    onResumeArena() {
      resumeLastArena();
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
    onOpenGreetings() {
      greetingsSheetCtrl?.open();
    },
    onOpenUsage() {
      usageSheetCtrl?.open();
    },
    onOpenImage() {
      openImageStudio();
    },
    onSelfUpdate() {
      return handleSelfUpdate();
    },
    onHealPresetAutoGuard(force) {
      return handleHealPresetAutoGuard(force);
    },
  });

  usageTracker.seedExistingChatMessages(state.context);
  autoIllustrateCtrl.seedExistingChat(state.context);
  toolbarCtrl.render();
  settingsUiCtrl.render();
  steeringBarCtrl.render();
  bindDomHostListeners();
  bindEventSourceListeners();
  hydrateCurrentCharacterAndRender();

  // Expose safe public API for debugging, slash macros, and Playwright verification
  globalThis.SillyTavernNanoArena = {
    getState,
    refreshCatalog,
    openCurator: (tab) => modalCtrl?.open(tab || null),
    closeCurator: () => modalCtrl?.close(),
    selectModel: handleSelectModelFromUi,
    launchArena: handleLaunchArena,
    resumeLastArena,
    discardArenaRun,
    getResumableArenaSummary,
    syncSelectAndGuard,
    openRevise: () => reviseSheetCtrl?.open(),
    openStitch: () => stitchSheetCtrl?.open(),
    openGreetings: () => greetingsSheetCtrl?.open(),
    getUsageSummary: () => usageTracker.getSummary(),
    openUsage: () => usageSheetCtrl?.open(),
    setUsageApiKey: (k) => usageTracker.setApiKey(k),
    refreshUsage: (opts) => usageTracker.refreshAccountUsage(opts),
    openImageStudio,
    closeImageStudio: () => imageSheetCtrl?.close?.(),
    refreshImageCatalog,
    setAutoIllustrate: (enabled, opts) => autoIllustrateCtrl?.setEnabled?.(enabled, opts),
    getImageStudioState: () => ({
      imageCatalogModels: imageState.imageCatalogModels,
      imageCatalogFetchedAt: imageState.imageCatalogFetchedAt,
      imageCatalogError: imageState.imageCatalogError,
      selectedRefImageUrl: imageState.selectedRefImageUrl,
      autoEnabled: Boolean(autoIllustrateCtrl?.isEnabled?.()),
      settings: state.settings?.imageStudio || null,
    }),
    getDirectorNote: () => directorNoteStore?.get() || '',
    setDirectorNote: (val) => directorNoteStore?.set(val),
    checkSelfUpdate: (opts) => handleSelfUpdate(opts),
    healPresetAutoGuard: (force = true) => handleHealPresetAutoGuard(force),
    buildSamplerArenaSlots,
    applySamplersToActiveSettings: (overrides, opts = {}) =>
      applySamplersToActiveSettings(overrides, {
        context: state.context,
        openaiMod: state.openaiMod,
        doc: globalThis.document,
        ...opts,
      }),
  };

  if (usageTracker.hasApiKey()) {
    void usageTracker.refreshAccountUsage({ force: true });
  }

  // Automatic one-time (or pending-recovery) Preset-Auto-Guard Git source metadata healer (non-blocking)
  if (
    state.settings.presetAutoGuardPendingInstall ||
    (state.settings.autoHealPresetAutoGuard !== false &&
      !state.settings.presetAutoGuardGitHealed)
  ) {
    void handleHealPresetAutoGuard(false);
  }

  // Load dual NanoGPT text catalog asynchronously, and warm image catalog non-blockingly
  await refreshCatalog(false);
  void refreshImageCatalog(false);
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
