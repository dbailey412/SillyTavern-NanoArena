import { CANDIDATE_LETTERS, MAX_ARENA_MODELS, MIN_ARENA_MODELS } from './constants.js';
import { getOaiSettings } from './curator-sync.js';
import {
  adoptWinningPreset,
  analyzeLineupPresets,
  applyPresetOutputRegexes,
  compileSlotGenerationRequest,
  getActivePresetName,
  getPresetObject,
  getTrailingAssistantChatText,
  sanitizeMessagesMediaForModel,
  sanitizeOpenAiMessages,
  stripTrailingAssistantReply,
} from './preset-assembler.js';

export { sanitizeOpenAiMessages };
import { applyModelReasoningGuard, normalizeReasoningEffort } from './reasoning.js';
import {
  SAMPLER_PROFILE_META,
  applySamplerOverridesToPayload,
  computeSlotSamplerSpice,
  formatSamplerSummary,
  sanitizeOutboundSamplersForModel,
} from './sampler-spice.js';
import {
  dedupeArenaSlots,
  normalizePresetName,
  normalizeSamplerProfile,
  normalizeSamplerSpiceMode,
  recordArenaResult,
  saveExtensionSettings,
  updateArenaSlotModel,
} from './settings.js';
import {
  classifyGenerationError,
  fetchWithWatchdog,
  readChatCompletionResponse,
} from './sse-parser.js';
import { calculateGenerationCost, messagesToText } from './usage-tracker.js';
import { sharedWakeLock } from './wake-lock.js';

let costAttemptSeq = 1;

/**
 * Mapping from SillyTavern `chat_completion_source` to its corresponding
 * model key on `oai_settings`.
 */
export const SOURCE_MODEL_KEYS = {
  nanogpt: 'nanogpt_model',
  openai: 'openai_model',
  claude: 'claude_model',
  openrouter: 'openrouter_model',
  makersuite: 'google_model',
  vertexai: 'vertexai_model',
  mistralai: 'mistralai_model',
  groq: 'groq_model',
  deepseek: 'deepseek_model',
  cohere: 'cohere_model',
  perplexity: 'perplexity_model',
  xai: 'xai_model',
  ai21: 'ai21_model',
  custom: 'custom_model',
  aimlapi: 'aimlapi_model',
  pollinations: 'pollinations_model',
  moonshot: 'moonshot_model',
  fireworks: 'fireworks_model',
  cometapi: 'cometapi_model',
  chutes: 'chutes_model',
  siliconflow: 'siliconflow_model',
  electronhub: 'electronhub_model',
};

export function getModelKeyForSource(source) {
  return SOURCE_MODEL_KEYS[source] || `${source}_model`;
}

export function countWords(text) {
  const cleaned = String(text || '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

/**
 * Apply SillyTavern's AI_OUTPUT regex scripts if the regex extension engine is available.
 */
export async function applyAiOutputRegex(text, importImpl = (spec) => import(spec)) {
  if (typeof text !== 'string' || !text) return text || '';
  try {
    const regexMod = await importImpl('/scripts/extensions/regex/engine.js');
    if (
      typeof regexMod?.getRegexedString === 'function' &&
      regexMod?.regex_placement?.AI_OUTPUT !== undefined
    ) {
      return regexMod.getRegexedString(text, regexMod.regex_placement.AI_OUTPUT, {
        isMarkdown: false,
        isPrompt: false,
      });
    }
  } catch {
    // Regex extension not installed or unavailable in test environment
  }
  return text;
}

/**
 * Submit non-empty user message text from `#send_textarea` using SillyTavern's
 * native user message flow without inserting any custom DOM into `#chat`.
 */
export async function submitUserTextareaIfNeeded(context, doc = globalThis.document) {
  const textarea = doc?.getElementById?.('send_textarea');
  const rawText = textarea ? textarea.value : '';
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { submitted: false, text: '' };
  }

  // Clear textarea immediately (mirroring native send behavior)
  if (textarea) {
    textarea.value = '';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Preferred native helper if exposed on SillyTavern context
  if (typeof context?.sendMessageAsUser === 'function') {
    await context.sendMessageAsUser(trimmed, '');
    return { submitted: true, text: trimmed };
  }

  // Fallback: standard chat message object + addOneMessage + USER_MESSAGE_RENDERED + saveChat
  const userName = context?.name1 || 'User';
  const sendDate = new Date().toISOString();
  const userMsg = {
    name: userName,
    is_user: true,
    is_system: false,
    send_date: sendDate,
    mes: trimmed,
    extra: {},
  };

  if (Array.isArray(context?.chat)) {
    context.chat.push(userMsg);
    const msgId = context.chat.length - 1;
    if (typeof context.addOneMessage === 'function') {
      context.addOneMessage(userMsg);
    }
    if (context?.eventSource?.emit && context?.eventTypes?.USER_MESSAGE_RENDERED) {
      await context.eventSource.emit(context.eventTypes.USER_MESSAGE_RENDERED, msgId);
    }
    if (typeof context.saveChat === 'function') {
      await context.saveChat();
    }
  }

  return { submitted: true, text: trimmed };
}

/**
 * Capture the exact fully assembled Chat Completion `messages` array
 * (including preset prompt order, character card, persona, World Info,
 * WTracker/Summaryception injections, macros, and regexes) via dryRun.
 */
export async function captureAssembledMessages({
  context,
  openaiMod,
  timeoutMs = 15000,
  generationType = 'normal',
  excludeLastAssistant = false,
}) {
  const trailingText = excludeLastAssistant ? getTrailingAssistantChatText(context) : '';
  const eventSource = context?.eventSource;
  const promptReadyEvent =
    context?.eventTypes?.CHAT_COMPLETION_PROMPT_READY ||
    context?.event_types?.CHAT_COMPLETION_PROMPT_READY ||
    'chat_completion_prompt_ready';
  const generateFn =
    typeof context?.generate === 'function'
      ? context.generate
      : typeof context?.Generate === 'function'
        ? context.Generate
        : null;

  let captured = null;

  if (eventSource && promptReadyEvent && generateFn) {
    const capturePromise = new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          eventSource.removeListener?.(promptReadyEvent, handler);
          resolve(null);
        }
      }, timeoutMs);

      function handler(eventData) {
        if (settled) return;
        const rawMsgs = Array.isArray(eventData?.chat)
          ? eventData.chat
          : Array.isArray(eventData?.messages)
            ? eventData.messages
            : null;
        const sanitized = sanitizeOpenAiMessages(rawMsgs);
        if (sanitized.length > 0) {
          settled = true;
          clearTimeout(timer);
          eventSource.removeListener?.(promptReadyEvent, handler);
          resolve(structuredClone(sanitized));
        }
      }

      if (typeof eventSource.once === 'function') {
        eventSource.once(promptReadyEvent, handler);
      } else if (typeof eventSource.on === 'function') {
        eventSource.on(promptReadyEvent, handler);
      }
    });

    try {
      // Pass `{ dryRun: true }` as arg 2 (for mock hosts) AND `true` as arg 3 (SillyTavern/TauriTavern positional dryRun!)
      await generateFn.call(context, generationType, { dryRun: true }, true);
    } catch {
      // Some forks abort dryRun via internal signal; listener may still have captured prompt
    }

    captured = await capturePromise;
  }

  if (Array.isArray(captured) && captured.length > 0) {
    return excludeLastAssistant && trailingText
      ? stripTrailingAssistantReply(captured, trailingText, context?.name2 || '')
      : captured;
  }

  // Fallback 1: call openaiMod.prepareOpenAIMessages directly if available
  // Note: `prepareOpenAIMessages` returns `[chat, tokenCounts, toolData, assembly]`!
  if (typeof openaiMod?.prepareOpenAIMessages === 'function') {
    try {
      const prepared = await openaiMod.prepareOpenAIMessages(
        {
          name2: context?.name2 || 'Assistant',
          charDescription: '',
          charPersonality: '',
          scenario: '',
          Scenario: '',
          worldInfoBefore: '',
          worldInfoAfter: '',
          bias: '',
          type: generationType,
          quietPrompt: '',
          quietImage: null,
          cyclePrompt: '',
          extensionPrompts: context?.extensionPrompts || {},
        },
        true,
      );
      let unwrapped = sanitizeOpenAiMessages(prepared);
      if (unwrapped.length > 0) {
        if (excludeLastAssistant && trailingText) {
          unwrapped = stripTrailingAssistantReply(unwrapped, trailingText, context?.name2 || '');
        }
        if (unwrapped.length > 0) {
          return structuredClone(unwrapped);
        }
      }
    } catch {
      // Proceed to minimal fallback
    }
  }

  // Fallback 2: construct basic chat history directly from context.chat
  const rawChat = Array.isArray(context?.chat) ? context.chat : [];
  const nonSystem = rawChat.filter(
    (m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim(),
  );
  const sliced =
    excludeLastAssistant &&
    nonSystem.length >= 2 &&
    !nonSystem[nonSystem.length - 1].is_user
      ? nonSystem.slice(0, -1)
      : nonSystem;

  const fallback = sliced.map((m) => ({
    role: m.is_user ? 'user' : 'assistant',
    content: m.mes,
  }));

  if (fallback.length === 0) {
    throw new Error('Open a character chat (or type a message) before running Parallel Arena.');
  }
  return fallback;
}

/**
 * Build per-model request payload for `/api/backends/chat-completions/generate`.
 */
export async function buildModelGenerationRequest({
  modelId,
  tier,
  messages,
  baseOaiSettings,
  openaiMod,
}) {
  const cloned = structuredClone(baseOaiSettings || {});
  const source = cloned.chat_completion_source || 'nanogpt';
  const modelKey = getModelKeyForSource(source);
  cloned[modelKey] = modelId;

  if (source === 'nanogpt') {
    cloned.nanogpt_model = modelId;
    if (tier === 'sub' || tier === 'payg') {
      cloned.nanogpt_payg_override = tier === 'payg';
    }
  }

  const clonedMessages = sanitizeOpenAiMessages(structuredClone(messages));
  if (clonedMessages.length === 0) {
    throw new Error('Open a character chat (or type a message) before running Parallel Arena.');
  }

  if (typeof openaiMod?.createGenerationParameters === 'function') {
    try {
      const params = await openaiMod.createGenerationParameters(
        cloned,
        modelId,
        'normal',
        clonedMessages,
        {
          allowToolCalls: false,
        },
      );
      if (params?.generate_data) {
        const generateData = { ...params.generate_data };
        generateData.messages = sanitizeOpenAiMessages(generateData.messages || clonedMessages);
        // Ensure model & NanoGPT PAYG override are set accurately on the outbound payload
        generateData.model = modelId;
        generateData.chat_completion_source = source;
        const effectiveStream = Boolean(params.stream ?? generateData.stream ?? true);
        if (source === 'nanogpt' && (tier === 'sub' || tier === 'payg')) {
          generateData.nanogpt_payg_override = tier === 'payg';
        }
        if (source === 'nanogpt' && effectiveStream && !generateData.stream_options) {
          generateData.stream_options = { include_usage: true };
        }
        return {
          generateData,
          stream: effectiveStream,
          source,
        };
      }
    } catch {
      // Fall through to clean fallback payload builder
    }
  }

  // Clean fallback payload compatible with SillyTavern / TauriTavern backend route
  const stream = cloned.stream_openai !== false;
  const generateData = {
    messages: clonedMessages,
    model: modelId,
    temperature: typeof cloned.temp_openai === 'number' ? cloned.temp_openai : 1.0,
    max_tokens:
      typeof cloned.openai_max_tokens === 'number' && cloned.openai_max_tokens > 0
        ? cloned.openai_max_tokens
        : 1024,
    stream,
    chat_completion_source: source,
    ...(typeof cloned.top_p_openai === 'number' ? { top_p: cloned.top_p_openai } : {}),
    ...(typeof cloned.top_k_openai === 'number' && cloned.top_k_openai > 0
      ? { top_k: cloned.top_k_openai }
      : {}),
    ...(typeof cloned.min_p_openai === 'number' && cloned.min_p_openai > 0
      ? { min_p: cloned.min_p_openai }
      : {}),
    ...(typeof cloned.repetition_penalty_openai === 'number' &&
    cloned.repetition_penalty_openai !== 1
      ? { repetition_penalty: cloned.repetition_penalty_openai }
      : {}),
    ...(typeof cloned.frequency_penalty_openai === 'number' &&
    cloned.frequency_penalty_openai !== 0
      ? { frequency_penalty: cloned.frequency_penalty_openai }
      : {}),
    ...(typeof cloned.presence_penalty_openai === 'number' &&
    cloned.presence_penalty_openai !== 0
      ? { presence_penalty: cloned.presence_penalty_openai }
      : {}),
    ...(source === 'nanogpt'
      ? {
          nanogpt_provider: cloned.nanogpt_provider || '',
          nanogpt_payg_override:
            tier === 'sub' || tier === 'payg'
              ? tier === 'payg'
              : Boolean(cloned.nanogpt_payg_override),
          ...(stream ? { stream_options: { include_usage: true } } : {}),
        }
      : {}),
  };

  return { generateData, stream, source };
}

/**
 * Construct native SillyTavern `swipes` + `swipe_info` fields for the winning Arena response.
 * Every successful candidate is preserved as a native swipe, with `swipe_id` pointing
 * to the chosen winner. Applies each custom preset's permanent AI_OUTPUT regexes when present,
 * falling back to global `applyAiOutputRegex` for active-preset slots.
 */
export async function buildSwipeCommitData({
  candidates,
  chosenCandidateId,
  source,
  characterName = 'Assistant',
  regexTransform = null,
  context = null,
}) {
  const successful = candidates.filter(
    (c) => c.status === 'done' && typeof c.content === 'string' && c.content.trim().length > 0,
  );
  if (successful.length === 0) {
    throw new Error('No completed candidate responses available to save.');
  }

  let chosenIndex = successful.findIndex((c) => c.id === chosenCandidateId);
  if (chosenIndex < 0) chosenIndex = 0;

  const substituteParams =
    typeof context?.substituteParams === 'function'
      ? (s) => context.substituteParams(s)
      : null;

  const swipes = [];
  const swipeInfo = [];

  for (const cand of successful) {
    let processed;
    if (typeof regexTransform === 'function') {
      processed = await regexTransform(cand.content, cand);
    } else if (
      cand.usesCustomPreset &&
      Array.isArray(cand.presetObj?.extensions?.regex_scripts) &&
      cand.presetObj.extensions.regex_scripts.length > 0
    ) {
      processed = applyPresetOutputRegexes(cand.content, {
        presetObj: cand.presetObj,
        forDisplayOnly: false,
        substituteParams,
      });
      // Chain global/character AI_OUTPUT regexes after custom preset permanent scripts
      processed = await applyAiOutputRegex(processed);
    } else {
      processed = await applyAiOutputRegex(cand.content);
    }

    const sendDate = new Date(cand.finishedAt || Date.now()).toISOString();
    const effectivePreset = normalizePresetName(cand.effectivePresetName || cand.presetName) || '';
    const hasOverrides =
      cand.samplerOverrides &&
      typeof cand.samplerOverrides === 'object' &&
      Object.keys(cand.samplerOverrides).length > 0;
    swipes.push(processed);
    swipeInfo.push({
      send_date: sendDate,
      gen_started: new Date(cand.startedAt || Date.now()).toISOString(),
      gen_finished: sendDate,
      extra: {
        api: source,
        arena: true,
        model: cand.modelId,
        reasoning: cand.reasoning || '',
        arena_tier: cand.tier || 'unknown',
        ...(effectivePreset ? { preset: effectivePreset } : {}),
        ...(cand.effectiveReasoningEffort ? { reasoning_effort: cand.effectiveReasoningEffort } : {}),
        ...(cand.partial ? { partial: true } : {}),
        ...(cand.samplerProfile ? { sampler_profile: cand.samplerProfile } : {}),
        ...(cand.samplerSummary ? { sampler_summary: cand.samplerSummary } : {}),
        ...(hasOverrides ? { sampler_overrides: { ...cand.samplerOverrides } } : {}),
      },
    });
  }

  const winner = successful[chosenIndex];
  const winnerSwipeInfo = swipeInfo[chosenIndex];
  const winnerPreset = normalizePresetName(winner.effectivePresetName || winner.presetName) || '';
  const winnerHasOverrides =
    winner.samplerOverrides &&
    typeof winner.samplerOverrides === 'object' &&
    Object.keys(winner.samplerOverrides).length > 0;

  const message = {
    name: characterName,
    is_user: false,
    is_system: false,
    send_date: winnerSwipeInfo.send_date,
    mes: swipes[chosenIndex],
    swipe_id: chosenIndex,
    swipes,
    swipe_info: swipeInfo,
    extra: {
      api: source,
      arena: true,
      model: winner.modelId,
      reasoning: winner.reasoning || '',
      arena_tier: winner.tier || 'unknown',
      ...(winnerPreset ? { preset: winnerPreset } : {}),
      ...(winner.samplerProfile ? { sampler_profile: winner.samplerProfile } : {}),
      ...(winner.samplerSummary ? { sampler_summary: winner.samplerSummary } : {}),
      ...(winnerHasOverrides ? { sampler_overrides: { ...winner.samplerOverrides } } : {}),
    },
  };

  return {
    message,
    chosenIndex,
    winner,
    successful,
  };
}

/**
 * Resolve the exact assistant message index in `chat` to append swipes onto during a reroll,
 * or `-1` when committing as a brand-new message (NEVER overwrites a 1-message character greeting
 * or a user/system message, and cleanly locates the target assistant turn behind trailing `is_system`).
 */
export function resolveArenaReplaceMessageIndex(chat, runState) {
  if (!Array.isArray(chat) || chat.length === 0) return -1;

  // Explicit false -> ALWAYS push a new assistant message (protects chat[0] greeting!)
  if (runState?.isReroll === false) return -1;

  if (runState?.isReroll === true) {
    if (runState.replaceMessageRef) {
      if (
        Number.isInteger(runState.replaceMessageIndex) &&
        chat[runState.replaceMessageIndex] === runState.replaceMessageRef &&
        !runState.replaceMessageRef.is_user &&
        !runState.replaceMessageRef.is_system
      ) {
        return runState.replaceMessageIndex;
      }
      const refIdx = chat.indexOf(runState.replaceMessageRef);
      if (refIdx >= 0 && !chat[refIdx]?.is_user && !chat[refIdx]?.is_system) {
        return refIdx;
      }
    }
    if (
      Number.isInteger(runState.replaceMessageIndex) &&
      runState.replaceMessageIndex >= 0 &&
      runState.replaceMessageIndex < chat.length
    ) {
      const target = chat[runState.replaceMessageIndex];
      if (target && !target.is_user && !target.is_system) {
        return runState.replaceMessageIndex;
      }
    }
  }

  // Legacy fallback when runState didn't set explicit boolean `isReroll`
  if (runState?.isReroll === undefined && runState?.submittedUserMessage) {
    return -1;
  }

  let nonSystemCount = 0;
  let lastNonSystemIdx = -1;
  for (let i = 0; i < chat.length; i++) {
    if (chat[i] && !chat[i].is_system) {
      nonSystemCount += 1;
      lastNonSystemIdx = i;
    }
  }
  if (
    nonSystemCount >= 2 &&
    lastNonSystemIdx >= 0 &&
    !chat[lastNonSystemIdx].is_user
  ) {
    return lastNonSystemIdx;
  }
  return -1;
}

/**
 * Commit the chosen winner + all successful candidates as native swipes in `context.chat`,
 * adopt the winning preset BEFORE rendering so display-only regexes match immediately,
 * persist via `await context.saveChat()`, emit `CHARACTER_MESSAGE_RENDERED`, and record stats.
 */
export async function commitArenaWinner({
  runState,
  chosenCandidateId,
  context,
  settings,
  openaiMod = null,
  doc = globalThis.document,
  regexTransform = null,
  adoptPresetImpl = adoptWinningPreset,
}) {
  // Cross-chat safety guard: refuse to write Character A's Arena result into Character B's chat
  if (
    runState?.chatId !== null &&
    runState?.chatId !== undefined &&
    context?.chatId !== null &&
    context?.chatId !== undefined &&
    String(runState.chatId) !== String(context.chatId)
  ) {
    throw new Error(
      'Active chat changed since this Arena run started. Switch back to that chat to commit.',
    );
  }

  const { message, chosenIndex, winner, successful } = await buildSwipeCommitData({
    candidates: runState.candidates,
    chosenCandidateId,
    source: runState.source,
    characterName: context?.name2 || 'Assistant',
    regexTransform,
    context,
  });

  // Auto-Adopt Winning Preset BEFORE rendering (`addOneMessage` / `reloadCurrentChat`) so
  // the newly rendered message immediately uses the winner's display-only styling regexes!
  const winnerPreset = normalizePresetName(winner.effectivePresetName || winner.presetName) || '';
  const activeBefore =
    normalizePresetName(runState.activePresetName) || getActivePresetName(context, openaiMod, doc);
  let adoptedPreset = null;
  if (
    settings?.autoAdoptWinningPreset !== false &&
    winnerPreset &&
    winnerPreset !== activeBefore &&
    typeof adoptPresetImpl === 'function'
  ) {
    const adoptRes = await adoptPresetImpl(winnerPreset, { context, openaiMod, doc });
    if (adoptRes?.adopted) {
      adoptedPreset = winnerPreset;
    }
  }

  if (Array.isArray(context?.chat)) {
    const replaceIdx = resolveArenaReplaceMessageIndex(context.chat, runState);

    if (replaceIdx >= 0) {
      const targetMsg = context.chat[replaceIdx];
      // Preserve prior swipes on regeneration by appending Arena candidates as new swipes
      const existingSwipes =
        Array.isArray(targetMsg.swipes) && targetMsg.swipes.length > 0
          ? [...targetMsg.swipes]
          : [targetMsg.mes || ''];
      const existingSwipeInfo = Array.isArray(targetMsg.swipe_info)
        ? [...targetMsg.swipe_info]
        : existingSwipes.map(() => ({
            send_date: targetMsg.send_date || new Date().toISOString(),
            extra: {},
          }));

      const baseOffset = existingSwipes.length;
      targetMsg.swipes = [...existingSwipes, ...message.swipes];
      targetMsg.swipe_info = [...existingSwipeInfo, ...message.swipe_info];
      targetMsg.swipe_id = baseOffset + chosenIndex;
      targetMsg.mes = message.mes;
      targetMsg.send_date = message.send_date;
      targetMsg.extra = { ...(targetMsg.extra || {}), ...message.extra };

      if (typeof context.saveChat === 'function') {
        await context.saveChat();
      }
      if (typeof context.reloadCurrentChat === 'function') {
        await context.reloadCurrentChat();
      }
      if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_SWIPED) {
        await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, replaceIdx);
      }
      if (context?.eventSource?.emit && context?.eventTypes?.CHARACTER_MESSAGE_RENDERED) {
        await context.eventSource.emit(context.eventTypes.CHARACTER_MESSAGE_RENDERED, replaceIdx);
      }
    } else {
      context.chat.push(message);
      const newIdx = context.chat.length - 1;
      if (typeof context.saveChat === 'function') {
        await context.saveChat();
      }
      if (typeof context.addOneMessage === 'function') {
        context.addOneMessage(message);
      } else if (typeof context.reloadCurrentChat === 'function') {
        await context.reloadCurrentChat();
      }
      if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_RECEIVED) {
        await context.eventSource.emit(context.eventTypes.MESSAGE_RECEIVED, newIdx);
      }
      if (context?.eventSource?.emit && context?.eventTypes?.CHARACTER_MESSAGE_RENDERED) {
        await context.eventSource.emit(context.eventTypes.CHARACTER_MESSAGE_RENDERED, newIdx);
      }
    }
  } else if (typeof context?.saveChat === 'function') {
    await context.saveChat();
  }

  // Record Arena Leaderboard stats (both Model and Model+Preset combo)
  recordArenaResult(
    settings,
    successful.map((c) => ({
      modelId: c.modelId,
      presetName: normalizePresetName(c.effectivePresetName || c.presetName) || '',
    })),
    {
      modelId: winner.modelId,
      presetName: normalizePresetName(winner.effectivePresetName || winner.presetName) || '',
    },
    Boolean(runState.wasBlind),
  );
  saveExtensionSettings(context);

  return {
    winner,
    chosenIndex,
    otherCount: Math.max(0, successful.length - 1),
    message,
    adoptedPreset,
  };
}

/**
 * Execute a single Arena candidate slot (used both for initial parallel launch AND
 * single-card `🔄 Retry` on live or localStorage-recovered Arena runs).
 */
export async function executeArenaCandidateSlot({
  runState,
  cand,
  baselineMessages,
  baseOai,
  activeDirectorNote = '',
  catalogMap,
  settings,
  context,
  openaiMod,
  fetchImpl = globalThis.fetch,
  doc = globalThis.document,
  onUpdate = null,
  rng = Math.random,
  chunkTimeoutMs = 75000,
  wakeGraceMs = 10000,
  minHiddenForWakeMs = undefined,
  nowFn = Date.now,
}) {
  const source = runState.source || baseOai?.chat_completion_source || 'nanogpt';
  const headers =
    typeof context?.getRequestHeaders === 'function'
      ? context.getRequestHeaders()
      : { 'Content-Type': 'application/json' };
  const wakeToken = runState.id;

  const syncWakeLock = () => {
    const anyStreaming = runState.candidates.some((c) => c.status === 'streaming');
    if (anyStreaming) {
      void sharedWakeLock.acquire(wakeToken);
    } else {
      void sharedWakeLock.release(wakeToken);
    }
  };

  cand.startedAt = Date.now();
  cand.finishedAt = null;
  cand.elapsedMs = 0;
  let lastCompiledPayload = null;

  try {
    const compiled = await compileSlotGenerationRequest({
      slot: { id: cand.slotId, modelId: cand.modelId, presetName: cand.presetName },
      modelId: cand.modelId,
      tier: cand.tier,
      baselineMessages,
      baseOaiSettings: baseOai,
      context,
      openaiMod,
      buildRequestImpl: buildModelGenerationRequest,
      doc,
      directorNote: activeDirectorNote,
      directorNoteRole: settings?.directorNoteRole || 'system',
      directorNoteDepth: settings?.directorNoteDepth ?? 0,
      generationType: runState.generationType || 'normal',
      excludeLastAssistant: Boolean(runState.isReroll),
    });

    cand.effectivePresetName = compiled.effectivePresetName;
    cand.usesCustomPreset = Boolean(compiled.usesCustomPreset);
    if (compiled.presetObj) {
      cand.presetObj = compiled.presetObj;
    }
    cand.missingPresetWarning = compiled.missingRequestedPreset
      ? `Preset "${compiled.missingRequestedPreset}" was deleted/renamed — ran with ${compiled.effectivePresetName || 'Active Preset'}.`
      : '';

    const modelMeta = catalogMap?.get(cand.modelId) || null;
    let payload = compiled.generateData;

    // Apply model-aware coupled Sampler Spice or Sampler Arena profile if active
    const spiceResult = computeSlotSamplerSpice({
      modelId: cand.modelId,
      modelMeta,
      baseSettings: compiled.slotSettings || baseOai,
      spiceMode: runState.spiceMode || 'off',
      samplerProfile: cand.samplerProfile,
      slotReasoningEffort: cand.reasoningEffort,
      rng,
    });
    if (spiceResult.active) {
      payload = applySamplerOverridesToPayload(payload, spiceResult);
      cand.samplerRegime = spiceResult.regime;
      cand.samplerProfileLabel = spiceResult.samplerProfileLabel || cand.samplerProfileLabel;
      cand.samplerSummary = spiceResult.samplerSummary;
      cand.isSamplerBaseline = Boolean(spiceResult.isBaseline);
      cand.samplerOverrides = spiceResult.isBaseline
        ? { ...(spiceResult.baselineSnapshot || {}) }
        : { ...(spiceResult.samplerOverrides || {}) };
    } else {
      cand.samplerRegime = spiceResult.regime;
    }

    // Apply per-slot reasoning choice & Reasoning-Required safety clamp
    const effectiveSlotEffort =
      cand.reasoningEffort ||
      (spiceResult.active && spiceResult.samplerOverrides?.reasoning_effort
        ? spiceResult.samplerOverrides.reasoning_effort
        : null);
    const reasoningGuard = applyModelReasoningGuard(payload, {
      modelId: cand.modelId,
      modelMeta,
      slotReasoningEffort: effectiveSlotEffort,
      baseSettings: compiled.slotSettings || baseOai,
      source: runState.source || baseOai.chat_completion_source || 'nanogpt',
    });
    payload = reasoningGuard.generateData;
    cand.effectiveReasoningEffort = reasoningGuard.effectiveEffort || null;
    cand.reasoningLabel = reasoningGuard.appliedLabel || '';

    // Always-on outbound sampler sanitizer (Claude thinking temp=1 & no top_p even when spiceMode='off',
    // strict declared-route stripping, and sampling_parameters.constraints / max_output_tokens clamping!)
    payload = sanitizeOutboundSamplersForModel(payload, {
      modelId: cand.modelId,
      modelMeta,
      baseSettings: compiled.slotSettings || baseOai,
      reasoningInfo: reasoningGuard.info,
    });
    if (Array.isArray(payload?.messages)) {
      const mediaSafeMessages = sanitizeMessagesMediaForModel(payload.messages, {
        modelId: cand.modelId,
        modelMeta,
        baseSettings: compiled.slotSettings || baseOai,
      });
      if (mediaSafeMessages !== payload.messages && mediaSafeMessages.length > 0) {
        payload = { ...payload, messages: mediaSafeMessages };
      }
    }
    lastCompiledPayload = payload;

    // Keep displayed sampler badge/overrides strictly synchronized with post-guard wire payload!
    if (spiceResult.active && cand.samplerOverrides && typeof cand.samplerOverrides === 'object') {
      let overridesChanged = false;
      if (
        'reasoning_effort' in cand.samplerOverrides &&
        payload.reasoning_effort &&
        cand.samplerOverrides.reasoning_effort !== payload.reasoning_effort
      ) {
        cand.samplerOverrides.reasoning_effort = payload.reasoning_effort;
        overridesChanged = true;
      }
      if (
        'temperature' in cand.samplerOverrides &&
        typeof payload.temperature === 'number' &&
        cand.samplerOverrides.temperature !== payload.temperature
      ) {
        cand.samplerOverrides.temperature = payload.temperature;
        overridesChanged = true;
      }
      if (overridesChanged) {
        cand.samplerSummary = formatSamplerSummary(cand.samplerOverrides, {
          regime: cand.samplerRegime || 'open_rp',
          isBaseline: cand.isSamplerBaseline,
        });
      }
    }

    const response = await fetchWithWatchdog(
      fetchImpl,
      '/api/backends/chat-completions/generate',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: cand.abortController.signal,
      },
      {
        signal: cand.abortController.signal,
        chunkTimeoutMs,
        wakeGraceMs,
        minHiddenForWakeMs,
        doc,
        nowFn,
      },
    );

    const result = await readChatCompletionResponse(response, {
      signal: cand.abortController.signal,
      chunkTimeoutMs,
      wakeGraceMs,
      minHiddenForWakeMs,
      doc,
      nowFn,
      onDelta({ content, reasoning }) {
        cand.content = content;
        cand.reasoning = reasoning;
        cand.wordCount = countWords(content);
        cand.elapsedMs = Date.now() - cand.startedAt;
        onUpdate?.(runState, { immediate: false });
      },
    });

    cand.content = result.content;
    cand.reasoning = result.reasoning;
    cand.usage = result.usage || null;
    cand.wordCount = countWords(result.content);
    cand.finishedAt = Date.now();
    cand.elapsedMs = cand.finishedAt - cand.startedAt;
    cand.partial = false;
    cand.partialNotice = '';
    cand.error = null;

    const isPaygBilled =
      source === 'nanogpt'
        ? typeof payload?.nanogpt_payg_override === 'boolean'
          ? payload.nanogpt_payg_override
          : cand.tier === 'payg'
        : true;
    cand.costInfo = {
      ...calculateGenerationCost({
        modelId: cand.modelId,
        catalogMap,
        isPaygBilled,
        usage: result.usage || null,
        fallbackPromptText: messagesToText(payload?.messages || baselineMessages),
        fallbackCompletionText: cand.content,
        fallbackReasoningText: cand.reasoning,
      }),
      attemptId: `${cand.id}-${Date.now().toString(36)}-${costAttemptSeq++}`,
    };

    if (!cand.content.trim()) {
      cand.status = 'error';
      cand.error = {
        title: 'Empty Response',
        message: 'Model completed with no output text.',
        hint: '',
        aborted: false,
      };
    } else {
      cand.status = 'done';
    }
  } catch (err) {
    cand.finishedAt = Date.now();
    cand.elapsedMs = cand.finishedAt - cand.startedAt;
    const classified = classifyGenerationError(err, { tier: cand.tier, source });

    // Salvage partial prose whenever non-empty text was already streamed!
    if (typeof cand.content === 'string' && cand.content.trim().length > 0) {
      cand.wordCount = countWords(cand.content);
      cand.status = 'done';
      cand.partial = true;
      cand.error = null;
      cand.partialNotice = classified.aborted
        ? 'Stopped early — partial draft preserved (choose, revise, or retry).'
        : classified.stalled
          ? 'Stream interrupted while screen was off — partial draft preserved.'
          : `Stream interrupted (${classified.title}) — partial draft preserved.`;
      const isPaygBilled =
        source === 'nanogpt'
          ? typeof lastCompiledPayload?.nanogpt_payg_override === 'boolean'
            ? lastCompiledPayload.nanogpt_payg_override
            : cand.tier === 'payg'
          : true;
      cand.costInfo = {
        ...calculateGenerationCost({
          modelId: cand.modelId,
          catalogMap,
          isPaygBilled,
          usage: cand.usage || null,
          fallbackPromptText: messagesToText(lastCompiledPayload?.messages || baselineMessages),
          fallbackCompletionText: cand.content,
          fallbackReasoningText: cand.reasoning,
        }),
        attemptId: `${cand.id}-${Date.now().toString(36)}-${costAttemptSeq++}`,
      };
    } else {
      cand.partial = false;
      cand.partialNotice = '';
      cand.status = classified.aborted ? 'aborted' : 'error';
      cand.error = classified;
    }
  } finally {
    syncWakeLock();
    onUpdate?.(runState, { immediate: true, candidateFinished: cand });
  }
}

/**
 * Mutate a single Arena candidate slot in-place to use a newly swapped model (and optional
 * slot/preset/reasoning/sampler settings), refreshing catalog tier/pricing and lineup warnings.
 */
export function applyModelSwapToCandidate({
  runState,
  cand,
  newModelId,
  newSlotId = undefined,
  presetName = undefined,
  reasoningEffort = undefined,
  samplerProfile = undefined,
  catalogMap = null,
  openaiMod = null,
  source = null,
}) {
  const cleanModel = typeof newModelId === 'string' ? newModelId.trim() : '';
  if (!cand || !cleanModel) return cand;

  const effectiveSource = source || runState?.source || 'nanogpt';
  const meta = catalogMap?.get?.(cleanModel) || null;
  const modelChanged = cand.modelId !== cleanModel;

  if (newSlotId !== undefined && newSlotId) {
    cand.slotId = newSlotId;
  }
  cand.modelId = cleanModel;
  cand.modelName = meta?.name || cleanModel;
  cand.tier = meta?.tier || (effectiveSource === 'nanogpt' ? 'unknown' : 'external');
  cand.priceShort = meta?.priceShort || '';
  cand.contextLabel = meta?.contextLabel || '';

  if (presetName !== undefined) {
    const requestedPreset = normalizePresetName(presetName);
    const activePresetName = runState?.activePresetName || '';
    const effectivePresetName = requestedPreset || activePresetName || '';
    cand.presetName = requestedPreset;
    cand.effectivePresetName = effectivePresetName;
    cand.usesCustomPreset = Boolean(requestedPreset && requestedPreset !== activePresetName);
    cand.presetObj = effectivePresetName ? getPresetObject(effectivePresetName, openaiMod) : null;
  }

  if (reasoningEffort !== undefined) {
    cand.reasoningEffort = normalizeReasoningEffort(reasoningEffort);
  } else if (modelChanged) {
    cand.reasoningEffort = null;
  }
  cand.effectiveReasoningEffort = null;
  cand.reasoningLabel = '';

  if (samplerProfile !== undefined) {
    const cleanProfile = normalizeSamplerProfile(samplerProfile);
    cand.samplerProfile = cleanProfile;
    cand.samplerProfileLabel = cleanProfile ? SAMPLER_PROFILE_META[cleanProfile]?.label || '' : '';
  }
  if (modelChanged) {
    cand.samplerRegime = '';
    cand.samplerSummary = '';
    cand.samplerOverrides = {};
  }

  if (runState && Array.isArray(runState.candidates)) {
    const pseudoSlots = runState.candidates.map((c) => ({
      id: c.slotId || c.id,
      modelId: c.modelId,
      presetName: c.presetName ?? null,
    }));
    const analysis = analyzeLineupPresets(pseudoSlots, runState.activePresetName || '');
    runState.hasMixedPresets = analysis.hasMixedPresets;
    runState.hasCustomPreset = analysis.hasCustomOverride;
    runState.showDisplayRegexInfo = analysis.showDisplayRegexInfo;
    runState.companionWarnings = analysis.companionWarnings;
    for (const c of runState.candidates) {
      c.companionWarning = analysis.slotWarnings.get(c.slotId || c.id) || null;
    }
  }

  return cand;
}

/**
 * Inspect an uncommitted `runState` (or persisted snapshot) against `settings.arenaSlots`
 * to detect failed/aborted/empty candidate cards whose lineup slot was replaced with a new model
 * (e.g., user hit `✕`, removed a 503 model from Lineup, added a replacement model, and resumed).
 */
export function findPendingLineupSwaps(runOrSnapshot, settings, catalogMap = null) {
  const cands = Array.isArray(runOrSnapshot?.candidates) ? runOrSnapshot.candidates : [];
  const slots = Array.isArray(settings?.arenaSlots) ? settings.arenaSlots : [];
  if (cands.length === 0 || slots.length === 0) return [];

  const isReplaceable = (c) =>
    c &&
    c.status !== 'streaming' &&
    (c.status === 'error' ||
      c.status === 'aborted' ||
      !String(c.content || '').trim());

  const claimedSlotIds = new Set();
  const matchedCandIds = new Set();
  const directSwaps = [];

  // Pass 1: exact slotId matches
  for (const cand of cands) {
    if (!cand?.slotId) continue;
    const slot = slots.find((s) => s && s.id === cand.slotId);
    if (!slot) continue;
    claimedSlotIds.add(slot.id);
    matchedCandIds.add(cand.id);
    if (slot.modelId && slot.modelId !== cand.modelId && isReplaceable(cand)) {
      const meta = catalogMap?.get?.(slot.modelId) || null;
      directSwaps.push({
        candId: cand.id,
        letter: cand.letter,
        oldModelId: cand.modelId,
        oldModelName: cand.modelName || cand.modelId,
        newSlot: slot,
        newModelId: slot.modelId,
        newModelName: meta?.name || slot.modelId,
      });
    }
  }

  // Pass 2: relink candidates whose slotId changed if an unclaimed slot still has the same modelId
  for (const cand of cands) {
    if (!cand || matchedCandIds.has(cand.id)) continue;
    const sameModelSlot = slots.find(
      (s) => s && !claimedSlotIds.has(s.id) && s.modelId === cand.modelId,
    );
    if (sameModelSlot) {
      claimedSlotIds.add(sameModelSlot.id);
      matchedCandIds.add(cand.id);
    }
  }

  // Pass 3: pair orphaned replaceable (error/aborted/empty) candidates with newly added unclaimed slots
  const unclaimedSlots = slots.filter((s) => s && s.modelId && !claimedSlotIds.has(s.id));
  const orphanReplaceableCands = cands.filter(
    (c) => c && !matchedCandIds.has(c.id) && isReplaceable(c),
  );

  const pairCount = Math.min(orphanReplaceableCands.length, unclaimedSlots.length);
  for (let i = 0; i < pairCount; i++) {
    const cand = orphanReplaceableCands[i];
    const slot = unclaimedSlots[i];
    const meta = catalogMap?.get?.(slot.modelId) || null;
    directSwaps.push({
      candId: cand.id,
      letter: cand.letter,
      oldModelId: cand.modelId,
      oldModelName: cand.modelName || cand.modelId,
      newSlot: slot,
      newModelId: slot.modelId,
      newModelName: meta?.name || slot.modelId,
    });
  }

  return directSwaps;
}

/**
 * Apply any pending lineup model replacements onto failed/aborted/empty candidates in `runState`
 * and return the list of swapped candidate descriptors ready to regenerate.
 */
export function reconcileSwappedLineupSlots({
  runState,
  settings,
  catalogMap = null,
  openaiMod = null,
}) {
  const swaps = findPendingLineupSwaps(runState, settings, catalogMap);
  if (swaps.length === 0) return [];

  for (const swap of swaps) {
    const cand = runState.candidates.find((c) => c.id === swap.candId);
    if (!cand) continue;
    applyModelSwapToCandidate({
      runState,
      cand,
      newModelId: swap.newSlot.modelId,
      newSlotId: swap.newSlot.id,
      presetName: swap.newSlot.presetName ?? cand.presetName ?? null,
      reasoningEffort: swap.newSlot.reasoningEffort ?? null,
      samplerProfile: swap.newSlot.samplerProfile ?? cand.samplerProfile ?? null,
      catalogMap,
      openaiMod,
      source: runState.source || 'nanogpt',
    });
  }

  return swaps;
}

/**
 * Swap a single Arena candidate card to `newModelId` (syncing `settings.arenaSlots` as well)
 * and immediately regenerate ONLY that candidate slot while leaving all sibling cards untouched.
 */
export async function swapAndRetryArenaCandidate({
  runState,
  candId,
  newModelId,
  newSlotId = undefined,
  presetName = undefined,
  reasoningEffort = undefined,
  syncLineup = true,
  catalogMap,
  settings,
  context,
  openaiMod,
  fetchImpl = globalThis.fetch,
  doc = globalThis.document,
  onUpdate = null,
  rng = Math.random,
  chunkTimeoutMs = 75000,
  wakeGraceMs = 10000,
  minHiddenForWakeMs = undefined,
  nowFn = Date.now,
}) {
  const target = runState?.candidates?.find?.((c) => c.id === candId);
  const cleanModel = typeof newModelId === 'string' ? newModelId.trim() : '';
  if (!target || !cleanModel) return null;

  if (target.status === 'streaming') {
    try {
      target.abortController?.abort();
    } catch {
      // Ignore
    }
    target.status = 'aborted';
  }

  const oldModelId = target.modelId;

  // Keep armed `settings.arenaSlots` synchronized with the card swap
  if (syncLineup && settings && Array.isArray(settings.arenaSlots)) {
    let slotToUpdate = target.slotId
      ? settings.arenaSlots.find((s) => s && s.id === target.slotId)
      : null;
    if (!slotToUpdate) {
      const byOldModel = settings.arenaSlots.filter((s) => s && s.modelId === oldModelId);
      if (byOldModel.length === 1) slotToUpdate = byOldModel[0];
    }
    if (slotToUpdate) {
      const upd = updateArenaSlotModel(
        settings,
        slotToUpdate.id,
        cleanModel,
        runState.activePresetName || null,
      );
      if (upd.updated) {
        target.slotId = upd.slot.id;
        saveExtensionSettings(context);
      }
    }
  }

  applyModelSwapToCandidate({
    runState,
    cand: target,
    newModelId: cleanModel,
    newSlotId,
    presetName,
    reasoningEffort: reasoningEffort !== undefined ? reasoningEffort : null,
    catalogMap,
    openaiMod,
    source: runState.source || 'nanogpt',
  });

  return retryArenaCandidate({
    runState,
    candId,
    catalogMap,
    settings,
    context,
    openaiMod,
    fetchImpl,
    doc,
    onUpdate,
    rng,
    chunkTimeoutMs,
    wakeGraceMs,
    minHiddenForWakeMs,
    nowFn,
    reasoningEffortOverride: target.reasoningEffort,
  });
}

/**
 * Retry a single candidate on either a live or `localStorage`-restored Arena `runState`.
 */
export async function retryArenaCandidate({
  runState,
  candId,
  catalogMap,
  settings,
  context,
  openaiMod,
  fetchImpl = globalThis.fetch,
  doc = globalThis.document,
  onUpdate = null,
  rng = Math.random,
  chunkTimeoutMs = 75000,
  wakeGraceMs = 10000,
  minHiddenForWakeMs = undefined,
  nowFn = Date.now,
  reasoningEffortOverride = undefined,
}) {
  const target = runState?.candidates?.find?.((c) => c.id === candId);
  if (!target || target.status === 'streaming') return null;

  // Pick up any updated model, reasoning effort, or preset the user changed either directly
  // on the Arena card OR by backing out to Lineup before tapping Retry!
  if (reasoningEffortOverride !== undefined) {
    target.reasoningEffort = normalizeReasoningEffort(reasoningEffortOverride);
  } else if (Array.isArray(settings?.arenaSlots) && settings.arenaSlots.length > 0) {
    let byId = target.slotId
      ? settings.arenaSlots.find((s) => s && s.id === target.slotId)
      : null;
    if (!byId) {
      // Check if user removed this failed card's slot and added a replacement model in Lineup
      const pending = findPendingLineupSwaps(runState, settings, catalogMap).find(
        (sw) => sw.candId === target.id,
      );
      if (pending?.newSlot) {
        byId = pending.newSlot;
      }
    }
    const sameModelMatches = !byId
      ? settings.arenaSlots.filter((s) => s && s.modelId === target.modelId)
      : [];
    const liveSlot = byId || (sameModelMatches.length === 1 ? sameModelMatches[0] : null);
    if (liveSlot) {
      if (liveSlot.modelId && liveSlot.modelId !== target.modelId) {
        applyModelSwapToCandidate({
          runState,
          cand: target,
          newModelId: liveSlot.modelId,
          newSlotId: liveSlot.id,
          presetName: liveSlot.presetName ?? target.presetName ?? null,
          reasoningEffort: liveSlot.reasoningEffort ?? null,
          samplerProfile: liveSlot.samplerProfile ?? target.samplerProfile ?? null,
          catalogMap,
          openaiMod,
          source: runState.source || 'nanogpt',
        });
      } else {
        target.reasoningEffort = normalizeReasoningEffort(liveSlot.reasoningEffort);
        if (liveSlot.presetName !== undefined) {
          target.presetName = normalizePresetName(liveSlot.presetName);
        }
      }
    }
  }

  // Purge any prior revision/error/partial state cleanly before retrying
  target.status = 'streaming';
  target.partial = false;
  target.partialNotice = '';
  target.error = null;
  target.content = '';
  target.reasoning = '';
  target.usage = null;
  target.costInfo = null;
  target.wordCount = 0;
  target.missingPresetWarning = '';
  delete target.originalContent;
  delete target.revisedContent;
  delete target.isShowingRevised;
  delete target.revisionFeedback;
  delete target.revisionModelId;
  target.abortController = new AbortController();

  void sharedWakeLock.acquire(runState.id);
  onUpdate?.(runState, { immediate: true });

  const baseOai = getOaiSettings(context, openaiMod) || {};
  let baselineMessages =
    Array.isArray(runState.baselineMessages) && runState.baselineMessages.length > 0
      ? runState.baselineMessages
      : null;

  if (!baselineMessages) {
    try {
      baselineMessages = await captureAssembledMessages({
        context,
        openaiMod,
        generationType: runState.generationType || 'normal',
        excludeLastAssistant: Boolean(runState.isReroll),
      });
      runState.baselineMessages = baselineMessages;
    } catch (err) {
      target.status = 'error';
      target.finishedAt = Date.now();
      target.error = classifyGenerationError(err, { tier: target.tier, source: runState.source });
      onUpdate?.(runState, { immediate: true });
      return target;
    }
  }

  await executeArenaCandidateSlot({
    runState,
    cand: target,
    baselineMessages,
    baseOai,
    activeDirectorNote: runState.directorNote || '',
    catalogMap,
    settings,
    context,
    openaiMod,
    fetchImpl,
    doc,
    onUpdate,
    rng,
    chunkTimeoutMs,
    wakeGraceMs,
    minHiddenForWakeMs,
    nowFn,
  });

  return target;
}

/**
 * Create and launch a true parallel multi-model / multi-preset Arena run (`2-4` concurrent slots).
 * Supports both v2.1 `slots` (`[{ id, modelId, presetName }]`) and legacy `modelIds` (`string[]`).
 */
export async function launchParallelArenaRun({
  slots = null,
  modelIds = null,
  catalogMap,
  settings,
  context,
  openaiMod,
  fetchImpl = globalThis.fetch,
  doc = globalThis.document,
  onUpdate,
  consumeDirectorNote = null,
  directorNote = '',
  skipUserSubmit = false,
  spiceModeOverride = null,
  rng = Math.random,
  chunkTimeoutMs = 75000,
  wakeGraceMs = 10000,
  minHiddenForWakeMs = undefined,
  nowFn = Date.now,
}) {
  const baseOai = getOaiSettings(context, openaiMod) || {};
  const source = baseOai.chat_completion_source || 'nanogpt';
  const activePresetName = getActivePresetName(context, openaiMod, doc);
  const spiceMode = normalizeSamplerSpiceMode(spiceModeOverride ?? settings?.samplerSpiceMode);

  const rawSlots =
    Array.isArray(slots) && slots.length > 0
      ? slots
      : Array.isArray(modelIds)
        ? modelIds.map((m, idx) =>
            typeof m === 'string'
              ? { id: `slot-${idx}`, modelId: m, presetName: null }
              : m,
          )
        : [];

  const resolvedSlots = dedupeArenaSlots(rawSlots, activePresetName, {
    allowDuplicatePairs: spiceMode !== 'off',
  }).slice(0, MAX_ARENA_MODELS);
  if (resolvedSlots.length < MIN_ARENA_MODELS) {
    throw new Error(`Select at least ${MIN_ARENA_MODELS} Arena slots to launch Parallel Arena.`);
  }

  // Step 1: Submit user textarea text cleanly if non-empty (unless skipped for Arena Regen)
  const userSubmit = skipUserSubmit
    ? { submitted: false, text: '' }
    : await submitUserTextareaIfNeeded(context, doc);

  // Detect automatic Reroll when chat bar was empty and the latest non-system message is an AI reply
  // (strictly requires >= 2 non-system messages so a 1-message character greeting is NEVER overwritten!)
  const liveChat = Array.isArray(context?.chat) ? context.chat : [];
  let nonSystemCount = 0;
  let lastNonSystemIndex = -1;
  for (let i = 0; i < liveChat.length; i++) {
    if (liveChat[i] && !liveChat[i].is_system) {
      nonSystemCount += 1;
      lastNonSystemIndex = i;
    }
  }
  const lastLiveMsg = lastNonSystemIndex >= 0 ? liveChat[lastNonSystemIndex] : null;
  const isReroll = Boolean(
    !userSubmit.submitted &&
      lastLiveMsg &&
      !lastLiveMsg.is_user &&
      nonSystemCount >= 2,
  );
  const replaceMessageIndex = isReroll ? lastNonSystemIndex : null;
  const replaceMessageRef = isReroll ? lastLiveMsg : null;
  const replaceMessageText = isReroll ? String(lastLiveMsg?.mes || '') : '';
  const generationType = isReroll ? 'swipe' : 'normal';

  // Step 2: Capture baseline assembled messages ONCE via dryRun (warms World Info & extensionPrompts)
  const baselineMessages = await captureAssembledMessages({
    context,
    openaiMod,
    generationType,
    excludeLastAssistant: isReroll,
  });

  // Step 2b: Consume ephemeral 1-turn Director Note once so it flows into EVERY slot
  const activeDirectorNote =
    typeof consumeDirectorNote === 'function'
      ? consumeDirectorNote()
      : String(directorNote || '').trim();

  // Step 3: Analyze lineup presets & initialize candidate state objects (shuffle in Blind Mode)
  const runStartedAt = Date.now();
  const lineupAnalysis = analyzeLineupPresets(resolvedSlots, activePresetName);

  let orderedSlots = [...resolvedSlots];
  if (settings?.blindMode) {
    // Fisher-Yates shuffle so slot A isn't always lineup index 0 in blind tests
    for (let i = orderedSlots.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [orderedSlots[i], orderedSlots[j]] = [orderedSlots[j], orderedSlots[i]];
    }
  }

  const candidates = orderedSlots.map((slot, idx) => {
    const modelId = slot.modelId;
    const meta = catalogMap?.get(modelId) || null;
    // Cold-boot / offline catalog miss MUST default to `'unknown'` (never `'payg'`),
    // preserving the user's existing `nanogpt_payg_override` instead of forcing paid billing!
    const tier = meta?.tier || (source === 'nanogpt' ? 'unknown' : 'external');
    const requestedPreset = normalizePresetName(slot.presetName);
    const effectivePresetName = requestedPreset || activePresetName || '';
    const usesCustomPreset = Boolean(requestedPreset && requestedPreset !== activePresetName);
    const presetObj = effectivePresetName ? getPresetObject(effectivePresetName, openaiMod) : null;
    const samplerProfile = normalizeSamplerProfile(slot.samplerProfile);
    const profileMeta = samplerProfile ? SAMPLER_PROFILE_META[samplerProfile] : null;
    const reasoningEffort = normalizeReasoningEffort(slot.reasoningEffort);

    return {
      id: `cand-${idx}-${Date.now().toString(36)}`,
      slotId: slot.id,
      letter: CANDIDATE_LETTERS[idx] || String(idx + 1),
      modelId,
      modelName: meta?.name || modelId,
      presetName: requestedPreset,
      effectivePresetName,
      usesCustomPreset,
      presetObj,
      reasoningEffort,
      effectiveReasoningEffort: null,
      reasoningLabel: '',
      samplerProfile,
      samplerProfileLabel: profileMeta?.label || '',
      samplerRegime: '',
      samplerSummary: '',
      samplerOverrides: {},
      isSamplerBaseline: false,
      companionWarning: lineupAnalysis.slotWarnings.get(slot.id) || null,
      missingPresetWarning: '',
      tier,
      priceShort: meta?.priceShort || '',
      contextLabel: meta?.contextLabel || '',
      status: 'streaming', // 'streaming' | 'done' | 'error' | 'aborted'
      partial: false,
      partialNotice: '',
      content: '',
      reasoning: '',
      usage: null,
      costInfo: null,
      wordCount: 0,
      startedAt: runStartedAt,
      finishedAt: null,
      elapsedMs: 0,
      error: null,
      abortController: new AbortController(),
    };
  });

  const hasSamplerProfiles = resolvedSlots.some((s) => Boolean(normalizeSamplerProfile(s.samplerProfile)));
  const hasSamplerSpice = spiceMode !== 'off' || hasSamplerProfiles;

  const runState = {
    id: `arena-${runStartedAt.toString(36)}`,
    chatId: context?.chatId ?? null,
    source,
    activePresetName,
    spiceMode,
    hasSamplerSpice,
    hasSamplerProfiles,
    hasMixedPresets: lineupAnalysis.hasMixedPresets,
    hasCustomPreset: lineupAnalysis.hasCustomOverride,
    showDisplayRegexInfo: lineupAnalysis.showDisplayRegexInfo,
    companionWarnings: lineupAnalysis.companionWarnings,
    startedAt: runStartedAt,
    finishedAt: null,
    isReroll,
    replaceMessageIndex,
    replaceMessageRef,
    replaceMessageText,
    generationType,
    submittedUserMessage: userSubmit.submitted,
    userPromptPreview: userSubmit.text,
    baselineMessages,
    directorNote: activeDirectorNote,
    wasBlind: Boolean(settings?.blindMode),
    revealed: !settings?.blindMode,
    pickedCandidateId: null,
    activeCardIndex: 0,
    candidates,
    abortAll() {
      for (const c of candidates) {
        if (c.status === 'streaming') {
          try {
            c.abortController.abort();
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
          target.abortController.abort();
        } catch {
          // Ignore
        }
      }
    },
  };

  const wakeToken = runState.id;
  void sharedWakeLock.acquire(wakeToken);

  runState.retryCandidate = (candId) =>
    retryArenaCandidate({
      runState,
      candId,
      catalogMap,
      settings,
      context,
      openaiMod,
      fetchImpl,
      doc,
      onUpdate,
      rng,
      chunkTimeoutMs,
      wakeGraceMs,
      minHiddenForWakeMs,
      nowFn,
    });

  runState.swapCandidateModel = (candId, newModelId, opts = {}) =>
    swapAndRetryArenaCandidate({
      runState,
      candId,
      newModelId,
      ...opts,
      catalogMap,
      settings,
      context,
      openaiMod,
      fetchImpl,
      doc,
      onUpdate,
      rng,
      chunkTimeoutMs,
      wakeGraceMs,
      minHiddenForWakeMs,
      nowFn,
    });

  onUpdate?.(runState, { immediate: true });

  // Step 4: Fire all slot requests simultaneously via Promise.allSettled
  const promises = candidates.map((cand) =>
    executeArenaCandidateSlot({
      runState,
      cand,
      baselineMessages,
      baseOai,
      activeDirectorNote,
      catalogMap,
      settings,
      context,
      openaiMod,
      fetchImpl,
      doc,
      onUpdate,
      rng,
      chunkTimeoutMs,
      wakeGraceMs,
      minHiddenForWakeMs,
      nowFn,
    }),
  );

  const completionPromise = Promise.allSettled(promises).then(() => {
    runState.finishedAt = Date.now();
    const anyStreaming = candidates.some((c) => c.status === 'streaming');
    if (!anyStreaming) {
      void sharedWakeLock.release(wakeToken);
    }
    onUpdate?.(runState, { immediate: true });
    return runState;
  });

  return {
    runState,
    completionPromise,
  };
}
