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
  sanitizeOpenAiMessages,
  stripTrailingAssistantReply,
} from './preset-assembler.js';

export { sanitizeOpenAiMessages };
import { applyModelReasoningGuard, normalizeReasoningEffort } from './reasoning.js';
import {
  SAMPLER_PROFILE_META,
  applySamplerOverridesToPayload,
  computeSlotSamplerSpice,
} from './sampler-spice.js';
import {
  dedupeArenaSlots,
  normalizePresetName,
  normalizeSamplerProfile,
  normalizeSamplerSpiceMode,
  recordArenaResult,
  saveExtensionSettings,
} from './settings.js';
import { classifyGenerationError, readChatCompletionResponse } from './sse-parser.js';
import { sharedWakeLock } from './wake-lock.js';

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
        if (source === 'nanogpt' && (tier === 'sub' || tier === 'payg')) {
          generateData.nanogpt_payg_override = tier === 'payg';
        }
        return {
          generateData,
          stream: Boolean(params.stream ?? generateData.stream ?? true),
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
}) {
  const successful = candidates.filter(
    (c) => c.status === 'done' && typeof c.content === 'string' && c.content.trim().length > 0,
  );
  if (successful.length === 0) {
    throw new Error('No completed candidate responses available to save.');
  }

  let chosenIndex = successful.findIndex((c) => c.id === chosenCandidateId);
  if (chosenIndex < 0) chosenIndex = 0;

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
      });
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
 * Commit the chosen winner + all successful candidates as native swipes in `context.chat`,
 * persist via `await context.saveChat()`, update the UI cleanly without touching `#chat`
 * directly, record Arena leaderboard stats (model + combo), and optionally auto-adopt
 * the winning preset in SillyTavern / TauriTavern.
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
  const { message, chosenIndex, winner, successful } = await buildSwipeCommitData({
    candidates: runState.candidates,
    chosenCandidateId,
    source: runState.source,
    characterName: context?.name2 || 'Assistant',
    regexTransform,
  });

  if (Array.isArray(context?.chat)) {
    const lastIdx = context.chat.length - 1;
    const lastMsg = lastIdx >= 0 ? context.chat[lastIdx] : null;
    const replacingAssistant =
      !runState.submittedUserMessage && lastMsg && !lastMsg.is_user && !lastMsg.is_system;

    if (replacingAssistant) {
      // Preserve prior swipes on regeneration by appending Arena candidates as new swipes
      const existingSwipes = Array.isArray(lastMsg.swipes) && lastMsg.swipes.length > 0
        ? [...lastMsg.swipes]
        : [lastMsg.mes || ''];
      const existingSwipeInfo = Array.isArray(lastMsg.swipe_info)
        ? [...lastMsg.swipe_info]
        : existingSwipes.map(() => ({ send_date: lastMsg.send_date || new Date().toISOString(), extra: {} }));

      const baseOffset = existingSwipes.length;
      lastMsg.swipes = [...existingSwipes, ...message.swipes];
      lastMsg.swipe_info = [...existingSwipeInfo, ...message.swipe_info];
      lastMsg.swipe_id = baseOffset + chosenIndex;
      lastMsg.mes = message.mes;
      lastMsg.send_date = message.send_date;
      lastMsg.extra = { ...(lastMsg.extra || {}), ...message.extra };

      if (typeof context.saveChat === 'function') {
        await context.saveChat();
      }
      if (typeof context.reloadCurrentChat === 'function') {
        await context.reloadCurrentChat();
      }
      if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_SWIPED) {
        await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, lastIdx);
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

  // Auto-Adopt Winning Preset if enabled and winner used a different preset than active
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

  return {
    winner,
    chosenIndex,
    otherCount: Math.max(0, successful.length - 1),
    message,
    adoptedPreset,
  };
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
  wakeGraceMs = 6000,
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

  // Detect automatic Reroll when chat bar was empty and the latest message is an AI reply
  const liveChat = Array.isArray(context?.chat) ? context.chat : [];
  const nonSystemChat = liveChat.filter((m) => m && !m.is_system);
  const lastLiveMsg = nonSystemChat.length > 0 ? nonSystemChat[nonSystemChat.length - 1] : null;
  const isReroll = Boolean(
    !userSubmit.submitted &&
      lastLiveMsg &&
      !lastLiveMsg.is_user &&
      nonSystemChat.length >= 2,
  );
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
    const tier = meta?.tier || (source === 'nanogpt' ? 'payg' : 'external');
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
      tier,
      priceShort: meta?.priceShort || '',
      contextLabel: meta?.contextLabel || '',
      status: 'streaming', // 'streaming' | 'done' | 'error' | 'aborted'
      partial: false,
      partialNotice: '',
      content: '',
      reasoning: '',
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
    generationType,
    submittedUserMessage: userSubmit.submitted,
    userPromptPreview: userSubmit.text,
    wasBlind: Boolean(settings?.blindMode),
    revealed: !settings?.blindMode,
    pickedCandidateId: null,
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

  const headers =
    typeof context?.getRequestHeaders === 'function'
      ? context.getRequestHeaders()
      : { 'Content-Type': 'application/json' };

  const wakeToken = runState.id;
  void sharedWakeLock.acquire(wakeToken);

  function syncWakeLockForRun() {
    const anyStreaming = candidates.some((c) => c.status === 'streaming');
    if (anyStreaming) {
      void sharedWakeLock.acquire(wakeToken);
    } else {
      void sharedWakeLock.release(wakeToken);
    }
  }

  async function executeSingleCandidate(cand) {
    cand.startedAt = Date.now();
    cand.finishedAt = null;
    cand.elapsedMs = 0;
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
        generationType,
        excludeLastAssistant: isReroll,
      });

      if (compiled.presetObj && !cand.presetObj) {
        cand.presetObj = compiled.presetObj;
      }

      const modelMeta = catalogMap?.get(cand.modelId) || null;
      let payload = compiled.generateData;

      // Apply model-aware coupled Sampler Spice or Sampler Arena profile if active
      const spiceResult = computeSlotSamplerSpice({
        modelId: cand.modelId,
        modelMeta,
        baseSettings: compiled.slotSettings || baseOai,
        spiceMode,
        samplerProfile: cand.samplerProfile,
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
      }

      // Apply per-slot reasoning choice & Reasoning-Required safety clamp (after Spice unless Spice set explicit effort)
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
      });
      payload = reasoningGuard.generateData;
      cand.effectiveReasoningEffort = reasoningGuard.effectiveEffort || null;
      cand.reasoningLabel = reasoningGuard.appliedLabel || '';

      const response = await fetchImpl('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: cand.abortController.signal,
      });

      const result = await readChatCompletionResponse(response, {
        signal: cand.abortController.signal,
        chunkTimeoutMs,
        wakeGraceMs,
        doc,
        onDelta({ content, reasoning }) {
          cand.content = content;
          cand.reasoning = reasoning;
          cand.wordCount = countWords(content);
          cand.elapsedMs = Date.now() - cand.startedAt;
          onUpdate?.(runState);
        },
      });

      cand.content = result.content;
      cand.reasoning = result.reasoning;
      cand.wordCount = countWords(result.content);
      cand.finishedAt = Date.now();
      cand.elapsedMs = cand.finishedAt - cand.startedAt;
      cand.partial = false;
      cand.partialNotice = '';
      cand.error = null;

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
      } else {
        cand.partial = false;
        cand.partialNotice = '';
        cand.status = classified.aborted ? 'aborted' : 'error';
        cand.error = classified;
      }
    } finally {
      syncWakeLockForRun();
      onUpdate?.(runState);
    }
  }

  runState.retryCandidate = async (candId) => {
    const target = candidates.find((c) => c.id === candId);
    if (!target || target.status === 'streaming') return null;
    target.status = 'streaming';
    target.partial = false;
    target.partialNotice = '';
    target.error = null;
    target.content = '';
    target.reasoning = '';
    target.wordCount = 0;
    target.abortController = new AbortController();
    syncWakeLockForRun();
    onUpdate?.(runState);
    await executeSingleCandidate(target);
    return target;
  };

  onUpdate?.(runState);

  // Step 4: Fire all slot requests simultaneously via Promise.allSettled
  const promises = candidates.map((cand) => executeSingleCandidate(cand));

  const completionPromise = Promise.allSettled(promises).then(() => {
    runState.finishedAt = Date.now();
    syncWakeLockForRun();
    onUpdate?.(runState);
    return runState;
  });

  return {
    runState,
    completionPromise,
  };
}
