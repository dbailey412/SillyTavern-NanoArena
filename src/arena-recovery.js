import { ARENA_RECOVERY_STORAGE_KEY } from './constants.js';
import { getPresetObject } from './preset-assembler.js';

const RECOVERY_SCHEMA_VERSION = 1;
const MAX_STORED_CHATS = 5;

export function resolveRecoveryChatKey(chatId) {
  if (chatId === null || chatId === undefined) return '__default__';
  const trimmed = String(chatId).trim();
  return trimmed || '__default__';
}

/**
 * Serialize an active Arena `runState` into a JSON-safe snapshot suitable for `localStorage`.
 */
export function serializeArenaRun(runState) {
  if (!runState || !Array.isArray(runState.candidates) || runState.candidates.length === 0) {
    return null;
  }

  const chatKey = resolveRecoveryChatKey(runState.chatId);
  return {
    version: RECOVERY_SCHEMA_VERSION,
    savedAt: Date.now(),
    id: String(runState.id || `arena-${Date.now().toString(36)}`),
    chatId: runState.chatId ?? null,
    chatKey,
    source: runState.source || 'nanogpt',
    activePresetName: runState.activePresetName || '',
    spiceMode: runState.spiceMode || 'off',
    hasSamplerSpice: Boolean(runState.hasSamplerSpice),
    hasSamplerProfiles: Boolean(runState.hasSamplerProfiles),
    hasMixedPresets: Boolean(runState.hasMixedPresets),
    hasCustomPreset: Boolean(runState.hasCustomPreset),
    showDisplayRegexInfo: Boolean(runState.showDisplayRegexInfo),
    companionWarnings: Array.isArray(runState.companionWarnings)
      ? runState.companionWarnings.map((w) => ({ ...w }))
      : [],
    startedAt: Number(runState.startedAt) || Date.now(),
    finishedAt: Number.isFinite(runState.finishedAt) ? runState.finishedAt : null,
    isReroll: Boolean(runState.isReroll),
    replaceMessageIndex: Number.isInteger(runState.replaceMessageIndex)
      ? runState.replaceMessageIndex
      : null,
    replaceMessageText: String(runState.replaceMessageText || ''),
    generationType: runState.generationType || 'normal',
    submittedUserMessage: Boolean(runState.submittedUserMessage),
    userPromptPreview: String(runState.userPromptPreview || ''),
    wasBlind: Boolean(runState.wasBlind),
    revealed: Boolean(runState.revealed),
    activeCardIndex: Number.isInteger(runState.activeCardIndex) ? runState.activeCardIndex : 0,
    baselineMessages: Array.isArray(runState.baselineMessages)
      ? runState.baselineMessages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.name ? { name: m.name } : {}),
        }))
      : null,
    directorNote: String(runState.directorNote || ''),
    candidates: runState.candidates.map((c) => ({
      id: c.id,
      slotId: c.slotId,
      letter: c.letter,
      modelId: c.modelId,
      modelName: c.modelName || c.modelId,
      presetName: c.presetName ?? null,
      effectivePresetName: c.effectivePresetName || '',
      usesCustomPreset: Boolean(c.usesCustomPreset),
      reasoningEffort: c.reasoningEffort ?? null,
      effectiveReasoningEffort: c.effectiveReasoningEffort ?? null,
      reasoningLabel: c.reasoningLabel || '',
      samplerProfile: c.samplerProfile ?? null,
      samplerProfileLabel: c.samplerProfileLabel || '',
      samplerRegime: c.samplerRegime || '',
      samplerSummary: c.samplerSummary || '',
      samplerOverrides:
        c.samplerOverrides && typeof c.samplerOverrides === 'object'
          ? { ...c.samplerOverrides }
          : {},
      isSamplerBaseline: Boolean(c.isSamplerBaseline),
      companionWarning: c.companionWarning ? { ...c.companionWarning } : null,
      missingPresetWarning: c.missingPresetWarning || '',
      tier: c.tier || 'unknown',
      priceShort: c.priceShort || '',
      contextLabel: c.contextLabel || '',
      status: c.status || 'error',
      partial: Boolean(c.partial),
      partialNotice: c.partialNotice || '',
      content: String(c.content || ''),
      reasoning: String(c.reasoning || ''),
      usage: c.usage && typeof c.usage === 'object' ? { ...c.usage } : null,
      costInfo: c.costInfo && typeof c.costInfo === 'object' ? { ...c.costInfo } : null,
      wordCount: Number(c.wordCount) || 0,
      startedAt: Number(c.startedAt) || Date.now(),
      finishedAt: Number.isFinite(c.finishedAt) ? c.finishedAt : null,
      elapsedMs: Number(c.elapsedMs) || 0,
      error: c.error && typeof c.error === 'object' ? { ...c.error } : null,
      ...(typeof c.originalContent === 'string' ? { originalContent: c.originalContent } : {}),
      ...(typeof c.revisedContent === 'string' ? { revisedContent: c.revisedContent } : {}),
      ...(typeof c.isShowingRevised === 'boolean'
        ? { isShowingRevised: c.isShowingRevised }
        : {}),
      ...(c.revisionFeedback ? { revisionFeedback: c.revisionFeedback } : {}),
      ...(c.revisionModelId ? { revisionModelId: c.revisionModelId } : {}),
    })),
  };
}

/**
 * Count ready vs streaming candidates on either a live `runState` or a persisted snapshot.
 */
export function countResumableCandidates(runOrSnapshot, { isPersisted = false } = {}) {
  const list = Array.isArray(runOrSnapshot?.candidates) ? runOrSnapshot.candidates : [];
  let readyCount = 0;
  let streamingCount = 0;
  for (const c of list) {
    const hasText = typeof c?.content === 'string' && c.content.trim().length > 0;
    if (c?.status === 'done' && hasText) {
      readyCount += 1;
    } else if (c?.status === 'streaming') {
      if (isPersisted) {
        if (hasText) readyCount += 1;
      } else {
        streamingCount += 1;
      }
    }
  }
  return {
    totalCount: list.length,
    readyCount,
    streamingCount,
  };
}

/**
 * Rehydrate a persisted `localStorage` snapshot into an interactive Arena `runState`
 * (converting any mid-stream cards from before a WebView reload into salvaged partial drafts
 * or retryable error cards, re-attaching `presetObj`, and wiring `retryCandidate`).
 */
export function rehydrateArenaRunSnapshot(
  snapshot,
  { openaiMod = null, retryCandidateImpl = null, swapCandidateModelImpl = null } = {},
) {
  if (!snapshot || !Array.isArray(snapshot.candidates) || snapshot.candidates.length === 0) {
    return null;
  }

  const candidates = snapshot.candidates.map((c) => {
    const hasText = typeof c.content === 'string' && c.content.trim().length > 0;
    const wasStreaming = c.status === 'streaming';
    const effectivePresetName = c.effectivePresetName || c.presetName || '';
    const presetObj = effectivePresetName ? getPresetObject(effectivePresetName, openaiMod) : null;

    let status = c.status || 'error';
    let partial = Boolean(c.partial);
    let partialNotice = c.partialNotice || '';
    let error = c.error ? { ...c.error } : null;

    if (wasStreaming) {
      if (hasText) {
        status = 'done';
        partial = true;
        partialNotice =
          'Recovered partial draft after reload — choose, revise, or tap 🔄 Retry.';
        error = null;
      } else {
        status = 'error';
        partial = false;
        partialNotice = '';
        error = {
          title: 'Interrupted by Reload',
          message: 'Stream was interrupted when the app reloaded.',
          hint: 'Tap 🔄 Retry on this card to regenerate it.',
          aborted: false,
          stalled: true,
        };
      }
    }

    return {
      ...c,
      presetObj,
      status,
      partial,
      partialNotice,
      error,
      samplerOverrides: c.samplerOverrides ? { ...c.samplerOverrides } : {},
      abortController: new AbortController(),
    };
  });

  const runState = {
    ...snapshot,
    restoredFromStorage: true,
    pickedCandidateId: null,
    candidates,
    abortAll() {
      for (const c of candidates) {
        if (c.status === 'streaming') {
          try {
            c.abortController?.abort();
          } catch {
            // Ignore
          }
        }
      }
    },
    abortCandidate(candId) {
      const target = candidates.find((c) => c.id === candId);
      if (target && target.status === 'streaming') {
        try {
          target.abortController?.abort();
        } catch {
          // Ignore
        }
      }
    },
  };

  if (typeof retryCandidateImpl === 'function') {
    runState.retryCandidate = (candId) => retryCandidateImpl(runState, candId);
  }
  if (typeof swapCandidateModelImpl === 'function') {
    runState.swapCandidateModel = (candId, newModelId, opts) =>
      swapCandidateModelImpl(runState, candId, newModelId, opts);
  }

  return runState;
}

/**
 * Throttled `localStorage` persistence manager for active Arena runs keyed by `chatId`.
 */
export function createArenaRecoveryStore({
  storage = globalThis.localStorage,
  storageKey = ARENA_RECOVERY_STORAGE_KEY,
  throttleMs = 600,
} = {}) {
  const pendingTimers = new Map();
  const pendingRuns = new Map();
  const lastWriteAt = new Map();

  function readAll() {
    try {
      if (!storage) return { version: RECOVERY_SCHEMA_VERSION, byChatId: {} };
      const raw = storage.getItem(storageKey);
      if (!raw) return { version: RECOVERY_SCHEMA_VERSION, byChatId: {} };
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        parsed.version !== RECOVERY_SCHEMA_VERSION ||
        !parsed.byChatId ||
        typeof parsed.byChatId !== 'object'
      ) {
        return { version: RECOVERY_SCHEMA_VERSION, byChatId: {} };
      }
      return parsed;
    } catch {
      return { version: RECOVERY_SCHEMA_VERSION, byChatId: {} };
    }
  }

  function writeAll(storeObj) {
    try {
      if (!storage) return false;
      // Prune oldest chats to avoid localStorage quota bloat
      const entries = Object.entries(storeObj.byChatId || {}).sort(
        (a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0),
      );
      const pruned = {};
      for (const [k, v] of entries.slice(0, MAX_STORED_CHATS)) {
        pruned[k] = v;
      }
      storage.setItem(
        storageKey,
        JSON.stringify({ version: RECOVERY_SCHEMA_VERSION, byChatId: pruned }),
      );
      return true;
    } catch {
      return false;
    }
  }

  function flushKey(chatKey) {
    const timer = pendingTimers.get(chatKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(chatKey);
    }
    const runState = pendingRuns.get(chatKey);
    pendingRuns.delete(chatKey);
    if (!runState) return false;
    const snap = serializeArenaRun(runState);
    if (!snap) return false;
    const data = readAll();
    data.byChatId[chatKey] = snap;
    lastWriteAt.set(chatKey, Date.now());
    return writeAll(data);
  }

  function save(runState, { immediate = false } = {}) {
    if (!runState || !Array.isArray(runState.candidates) || runState.candidates.length === 0) {
      return false;
    }
    const chatKey = resolveRecoveryChatKey(runState.chatId);
    pendingRuns.set(chatKey, runState);

    const now = Date.now();
    const last = lastWriteAt.get(chatKey) || 0;
    if (immediate || throttleMs <= 0 || now - last >= throttleMs) {
      return flushKey(chatKey);
    }

    if (!pendingTimers.has(chatKey)) {
      const delay = Math.max(16, throttleMs - (now - last));
      const t = setTimeout(() => {
        flushKey(chatKey);
      }, delay);
      pendingTimers.set(chatKey, t);
    }
    return true;
  }

  function load(chatId) {
    const chatKey = resolveRecoveryChatKey(chatId);
    const data = readAll();
    const snap = data.byChatId?.[chatKey] || null;
    if (!snap || !Array.isArray(snap.candidates) || snap.candidates.length === 0) {
      return null;
    }
    return snap;
  }

  function clear(chatId) {
    const chatKey = resolveRecoveryChatKey(chatId);
    const timer = pendingTimers.get(chatKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(chatKey);
    }
    pendingRuns.delete(chatKey);
    const data = readAll();
    if (data.byChatId && chatKey in data.byChatId) {
      delete data.byChatId[chatKey];
      writeAll(data);
    }
  }

  function getSummary(chatId, activeRun = null) {
    const chatKey = resolveRecoveryChatKey(chatId);
    if (
      activeRun &&
      Array.isArray(activeRun.candidates) &&
      activeRun.candidates.length > 0 &&
      resolveRecoveryChatKey(activeRun.chatId) === chatKey
    ) {
      const counts = countResumableCandidates(activeRun, { isPersisted: false });
      return {
        hasResumable: true,
        source: 'memory',
        runId: activeRun.id,
        chatKey,
        ...counts,
      };
    }

    const snap = load(chatId);
    if (snap) {
      const counts = countResumableCandidates(snap, { isPersisted: true });
      return {
        hasResumable: true,
        source: 'storage',
        runId: snap.id,
        chatKey,
        savedAt: snap.savedAt,
        ...counts,
      };
    }

    return {
      hasResumable: false,
      source: null,
      runId: null,
      chatKey,
      totalCount: 0,
      readyCount: 0,
      streamingCount: 0,
    };
  }

  return {
    save,
    load,
    clear,
    getSummary,
    flush(chatId) {
      return flushKey(resolveRecoveryChatKey(chatId));
    },
  };
}
