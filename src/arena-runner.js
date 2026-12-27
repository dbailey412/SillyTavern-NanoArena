import { CANDIDATE_LETTERS, MAX_ARENA_MODELS, MIN_ARENA_MODELS } from './constants.js';
import { getOaiSettings } from './curator-sync.js';
import { recordArenaResult, saveExtensionSettings } from './settings.js';
import { classifyGenerationError, readChatCompletionResponse } from './sse-parser.js';
import { injectDirectorNoteIntoMessages } from './director-note.js';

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
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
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
export async function captureAssembledMessages({ context, openaiMod, timeoutMs = 15000 }) {
  const eventSource = context?.eventSource;
  const promptReadyEvent = context?.eventTypes?.CHAT_COMPLETION_PROMPT_READY;

  let captured = null;

  if (eventSource && promptReadyEvent && typeof context?.Generate === 'function') {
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
        const msgs = Array.isArray(eventData?.chat)
          ? eventData.chat
          : Array.isArray(eventData?.messages)
            ? eventData.messages
            : null;
        if (msgs && msgs.length > 0) {
          settled = true;
          clearTimeout(timer);
          eventSource.removeListener?.(promptReadyEvent, handler);
          resolve(structuredClone(msgs));
        }
      }

      if (typeof eventSource.once === 'function') {
        eventSource.once(promptReadyEvent, handler);
      } else if (typeof eventSource.on === 'function') {
        eventSource.on(promptReadyEvent, handler);
      }
    });

    try {
      await context.Generate('normal', { dryRun: true });
    } catch {
      // Some forks abort dryRun via internal signal; listener may still have captured prompt
    }

    captured = await capturePromise;
  }

  if (Array.isArray(captured) && captured.length > 0) {
    return captured;
  }

  // Fallback 1: call openaiMod.prepareOpenAIMessages directly if available
  if (typeof openaiMod?.prepareOpenAIMessages === 'function') {
    try {
      const prepared = await openaiMod.prepareOpenAIMessages(
        {
          name2: context?.name2 || 'Assistant',
          charDescription: '',
          charPersonality: '',
          Scenario: '',
          worldInfoBefore: '',
          worldInfoAfter: '',
          bias: '',
          type: 'normal',
          quietPrompt: '',
          quietImage: null,
          cyclePrompt: '',
          extensionPrompts: context?.extensionPrompts || {},
        },
        false,
      );
      if (Array.isArray(prepared) && prepared.length > 0) {
        return structuredClone(prepared);
      }
    } catch {
      // Proceed to minimal fallback
    }
  }

  // Fallback 2: construct basic chat history directly from context.chat
  const chat = Array.isArray(context?.chat) ? context.chat : [];
  const fallback = chat
    .filter((m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim())
    .map((m) => ({
      role: m.is_user ? 'user' : 'assistant',
      content: m.mes,
    }));

  if (fallback.length === 0) {
    throw new Error('Could not assemble prompt messages — chat history is empty.');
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

  const clonedMessages = structuredClone(messages);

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
 * to the chosen winner.
 */
export async function buildSwipeCommitData({
  candidates,
  chosenCandidateId,
  source,
  characterName = 'Assistant',
  regexTransform = applyAiOutputRegex,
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
    const processed = await regexTransform(cand.content);
    const sendDate = new Date(cand.finishedAt || Date.now()).toISOString();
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
      },
    });
  }

  const winner = successful[chosenIndex];
  const winnerSwipeInfo = swipeInfo[chosenIndex];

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
 * directly, and record Arena leaderboard stats.
 */
export async function commitArenaWinner({
  runState,
  chosenCandidateId,
  context,
  settings,
  regexTransform = applyAiOutputRegex,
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

  // Record Arena Leaderboard stats
  recordArenaResult(
    settings,
    successful.map((c) => c.modelId),
    winner.modelId,
    Boolean(runState.wasBlind),
  );
  saveExtensionSettings(context);

  return {
    winner,
    chosenIndex,
    otherCount: Math.max(0, successful.length - 1),
    message,
  };
}

/**
 * Create and launch a true parallel multi-model Arena run (`2-4` concurrent models).
 */
export async function launchParallelArenaRun({
  modelIds,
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
}) {
  const uniqueModels = [...new Set((modelIds || []).filter(Boolean))].slice(0, MAX_ARENA_MODELS);
  if (uniqueModels.length < MIN_ARENA_MODELS) {
    throw new Error(`Select at least ${MIN_ARENA_MODELS} models for Parallel Arena.`);
  }

  const baseOai = getOaiSettings(context, openaiMod) || {};
  const source = baseOai.chat_completion_source || 'nanogpt';

  // Step 1: Submit user textarea text cleanly if non-empty (unless skipped for Arena Regen)
  const userSubmit = skipUserSubmit
    ? { submitted: false, text: '' }
    : await submitUserTextareaIfNeeded(context, doc);

  // Step 2: Capture exact assembled messages via dryRun (with fallback)
  let messages = await captureAssembledMessages({ context, openaiMod });

  // Step 2b: Inject ephemeral 1-turn Director Note if present, auto-clearing it after capture
  const activeDirectorNote =
    typeof consumeDirectorNote === 'function'
      ? consumeDirectorNote()
      : String(directorNote || '').trim();
  if (activeDirectorNote) {
    messages = injectDirectorNoteIntoMessages(messages, activeDirectorNote, {
      role: settings?.directorNoteRole || 'system',
      depth: settings?.directorNoteDepth ?? 0,
      mutate: false,
    });
  }

  // Step 3: Initialize candidate state objects (shuffle display order in Blind Mode)
  const runStartedAt = Date.now();
  let orderedModels = [...uniqueModels];
  if (settings?.blindMode) {
    // Fisher-Yates shuffle so slot A isn't always lineup index 0 in blind tests
    for (let i = orderedModels.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [orderedModels[i], orderedModels[j]] = [orderedModels[j], orderedModels[i]];
    }
  }

  const candidates = orderedModels.map((modelId, idx) => {
    const meta = catalogMap?.get(modelId) || null;
    const tier = meta?.tier || (source === 'nanogpt' ? 'payg' : 'external');
    return {
      id: `cand-${idx}-${Date.now().toString(36)}`,
      letter: CANDIDATE_LETTERS[idx] || String(idx + 1),
      modelId,
      modelName: meta?.name || modelId,
      tier,
      priceShort: meta?.priceShort || '',
      contextLabel: meta?.contextLabel || '',
      status: 'streaming', // 'streaming' | 'done' | 'error' | 'aborted'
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

  const runState = {
    id: `arena-${runStartedAt.toString(36)}`,
    source,
    startedAt: runStartedAt,
    finishedAt: null,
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

  onUpdate?.(runState);

  const headers =
    typeof context?.getRequestHeaders === 'function'
      ? context.getRequestHeaders()
      : { 'Content-Type': 'application/json' };

  // Step 4: Fire all model requests simultaneously via Promise.allSettled
  const promises = candidates.map(async (cand) => {
    cand.startedAt = Date.now();
    try {
      const { generateData } = await buildModelGenerationRequest({
        modelId: cand.modelId,
        tier: cand.tier,
        messages,
        baseOaiSettings: baseOai,
        openaiMod,
      });

      const response = await fetchImpl('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify(generateData),
        signal: cand.abortController.signal,
      });

      const result = await readChatCompletionResponse(response, {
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
      cand.status = classified.aborted ? 'aborted' : 'error';
      cand.error = classified;
    } finally {
      onUpdate?.(runState);
    }
  });

  const completionPromise = Promise.allSettled(promises).then(() => {
    runState.finishedAt = Date.now();
    onUpdate?.(runState);
    return runState;
  });

  return {
    runState,
    completionPromise,
  };
}
