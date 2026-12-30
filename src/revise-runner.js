import {
  applyAiOutputRegex,
  buildModelGenerationRequest,
  getModelKeyForSource,
} from './arena-runner.js';
import { DEFAULT_REVISE_HELPER_MODEL_ID } from './constants.js';
import { getOaiSettings } from './curator-sync.js';
import { applyModelReasoningGuard } from './reasoning.js';
import { sanitizeOutboundSamplersForModel } from './sampler-spice.js';
import { fetchWithWatchdog, readChatCompletionResponse } from './sse-parser.js';
import { findLatestAssistantMessage } from './stitch-engine.js';
import { calculateGenerationCost, messagesToText } from './usage-tracker.js';
import { sharedWakeLock } from './wake-lock.js';

function applyCleanEditorPayloadDefaults(generateData, { modelId, modelMeta, baseOai }) {
  const next = { ...generateData };
  next.temperature = 0.7;
  const baseMax =
    typeof next.max_tokens === 'number' && Number.isFinite(next.max_tokens) && next.max_tokens > 0
      ? next.max_tokens
      : 0;
  next.max_tokens = Math.max(baseMax, 2048);
  next.stop = [];
  delete next.stopping_strings;
  delete next.min_p;
  delete next.top_k;
  delete next.top_a;
  delete next.repetition_penalty;
  delete next.frequency_penalty;
  delete next.presence_penalty;

  const guarded = applyModelReasoningGuard(next, {
    modelId,
    modelMeta,
    baseSettings: baseOai,
  });
  return sanitizeOutboundSamplersForModel(guarded.generateData, {
    modelId,
    modelMeta,
    baseSettings: baseOai,
    reasoningInfo: guarded.info,
  });
}

/**
 * Build surgical revision system + user messages.
 * Instructs the model to apply ONLY the requested edit while preserving character voice,
 * POV, tense, formatting, and untouched paragraphs verbatim, and strictly NEVER continuing
 * the story past the original ending or adding meta commentary.
 */
export function buildReviseMessages({
  originalText,
  feedback,
  characterName = 'Assistant',
  userName = 'User',
}) {
  const cleanOriginal = String(originalText || '').trim();
  const cleanFeedback = String(feedback || '').trim();
  if (!cleanOriginal) {
    throw new Error('Cannot revise an empty response.');
  }
  if (!cleanFeedback) {
    throw new Error('Enter revision feedback before running Revise.');
  }

  const systemPrompt = [
    'You are a surgical prose editor for an interactive roleplay.',
    `Characters: ${characterName} (assistant) and ${userName} (user).`,
    'Rules:',
    '1. Apply ONLY the specific edits requested in REVISION REQUEST.',
    '2. Preserve character voice, POV, tense, markdown/dialogue formatting, and every untouched paragraph verbatim.',
    '3. STRICTLY NEVER continue the story past the original ending.',
    '4. Output ONLY the revised response text with zero preamble, zero commentary, and no code fences.',
  ].join('\n');

  const userPrompt = [
    'ORIGINAL RESPONSE:',
    cleanOriginal,
    '',
    'REVISION REQUEST:',
    cleanFeedback,
    '',
    'Return ONLY the revised response text:',
  ].join('\n');

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

/**
 * Build messages for Composer Steering Bar's `✍️ Expand` (Expand Outline) feature
 * supporting `1st`, `2nd`, or `3rd` person POV.
 */
export function buildExpandOutlineMessages({
  outlineText = '',
  pov = '1st',
  recentChat = [],
  characterName = 'Assistant',
  userName = 'User',
}) {
  const validPov = ['1st', '2nd', '3rd'].includes(pov) ? pov : '1st';
  const povInstruction =
    validPov === '1st'
      ? 'Write in first-person POV ("I", "my") from the user character perspective.'
      : validPov === '2nd'
        ? 'Write in second-person POV ("you", "your") describing the user character actions and dialogue.'
        : `Write in third-person POV referring to the user character as ${userName}.`;

  const recentSnippet = Array.isArray(recentChat)
    ? recentChat
        .slice(-4)
        .filter((m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim())
        .map((m) => `${m.is_user ? userName : m.name || characterName}: ${m.mes.trim().slice(0, 500)}`)
        .join('\n\n')
    : '';

  const trimmedOutline = String(outlineText || '').trim();

  const systemPrompt = [
    `You are expanding a user roleplay turn for ${userName} interacting with ${characterName}.`,
    povInstruction,
    'Rules:',
    '1. Write ONLY the user character actions, thoughts, and dialogue — NEVER write dialogue or actions for the AI character.',
    '2. Keep the prose vivid, grounded, concise (1–3 short paragraphs), and natural.',
    '3. Output ONLY the finished user message text with zero preamble or meta commentary.',
  ].join('\n');

  const userParts = [];
  if (recentSnippet) {
    userParts.push('RECENT SCENE CONTEXT:', recentSnippet, '');
  }
  if (trimmedOutline) {
    userParts.push('SHORTHAND OUTLINE TO EXPAND:', trimmedOutline);
  } else {
    userParts.push(
      `No outline provided. Write a natural, engaging next user beat for ${userName} responding to the latest scene.`,
    );
  }

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userParts.join('\n') },
  ];
}

/**
 * Resolve model ID, NanoGPT billing tier, and effective mode (`sub_helper` vs `active`)
 * for Surgical Revise or Expand Outline.
 * When `mode === 'sub_helper'` on NanoGPT, forces `tier = 'sub'` (`nanogpt_payg_override: false`)
 * so surgical fixes cost $0.00 even when revising a PAYG draft.
 */
export function resolveHelperTarget({
  settings,
  catalogMap,
  baseOaiSettings,
  modeOverride = null,
  helperModelIdOverride = null,
}) {
  const source = baseOaiSettings?.chat_completion_source || 'nanogpt';
  const requestedMode = modeOverride || settings?.reviseModelMode || 'sub_helper';
  const useSubHelper = requestedMode === 'sub_helper' && source === 'nanogpt';

  if (useSubHelper) {
    const modelId =
      String(
        helperModelIdOverride || settings?.reviseHelperModelId || DEFAULT_REVISE_HELPER_MODEL_ID,
      ).trim() || DEFAULT_REVISE_HELPER_MODEL_ID;
    return {
      source,
      mode: 'sub_helper',
      modelId,
      tier: 'sub',
      forcePaygOff: true,
    };
  }

  const modelKey = getModelKeyForSource(source);
  const activeModelId =
    baseOaiSettings?.[modelKey] ||
    baseOaiSettings?.nanogpt_model ||
    settings?.reviseHelperModelId ||
    DEFAULT_REVISE_HELPER_MODEL_ID;
  const meta = catalogMap?.get?.(activeModelId) || null;
  const tier = meta?.tier || (source === 'nanogpt' ? (baseOaiSettings?.nanogpt_payg_override ? 'payg' : 'sub') : 'external');

  return {
    source,
    mode: 'active',
    modelId: activeModelId,
    tier,
    forcePaygOff: false,
  };
}

/**
 * Execute a live-streamed Surgical Revise request directly against
 * `/api/backends/chat-completions/generate`.
 */
export async function runSurgicalRevise({
  originalText,
  feedback,
  modeOverride = null,
  helperModelIdOverride = null,
  catalogMap,
  settings,
  context,
  openaiMod,
  fetchImpl = globalThis.fetch,
  signal,
  onDelta,
}) {
  const baseOai = getOaiSettings(context, openaiMod) || {};
  const target = resolveHelperTarget({
    settings,
    catalogMap,
    baseOaiSettings: baseOai,
    modeOverride,
    helperModelIdOverride,
  });

  const messages = buildReviseMessages({
    originalText,
    feedback,
    characterName: context?.name2 || 'Assistant',
    userName: context?.name1 || 'User',
  });

  const built = await buildModelGenerationRequest({
    modelId: target.modelId,
    tier: target.tier,
    messages,
    baseOaiSettings: baseOai,
    openaiMod,
  });

  const modelMeta = catalogMap?.get?.(target.modelId) || null;
  const generateData = applyCleanEditorPayloadDefaults(built.generateData, {
    modelId: target.modelId,
    modelMeta,
    baseOai,
  });

  if (target.forcePaygOff && target.source === 'nanogpt') {
    generateData.nanogpt_payg_override = false;
  }

  const headers =
    typeof context?.getRequestHeaders === 'function'
      ? context.getRequestHeaders()
      : { 'Content-Type': 'application/json' };

  const wakeToken = `revise-${Date.now().toString(36)}`;
  void sharedWakeLock.acquire(wakeToken);
  try {
    const response = await fetchWithWatchdog(
      fetchImpl,
      '/api/backends/chat-completions/generate',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(generateData),
        signal,
      },
      { signal },
    );

    const result = await readChatCompletionResponse(response, { onDelta, signal });
    const isPaygBilled =
      target.source === 'nanogpt' ? Boolean(generateData.nanogpt_payg_override) : true;
    const costInfo = calculateGenerationCost({
      modelId: target.modelId,
      catalogMap,
      isPaygBilled,
      usage: result.usage || null,
      fallbackPromptText: messagesToText(messages),
      fallbackCompletionText: result.content,
      fallbackReasoningText: result.reasoning,
    });
    return {
      content: result.content,
      reasoning: result.reasoning,
      usage: result.usage || null,
      costInfo,
      modelId: target.modelId,
      tier: target.tier,
      mode: target.mode,
      source: target.source,
      generateData,
    };
  } finally {
    void sharedWakeLock.release(wakeToken);
  }
}

/**
 * Execute a live-streamed Expand Outline request directly against
 * `/api/backends/chat-completions/generate`, streaming into the composer textarea.
 */
export async function runExpandOutline({
  outlineText = '',
  pov = null,
  modeOverride = null,
  helperModelIdOverride = null,
  catalogMap,
  settings,
  context,
  openaiMod,
  fetchImpl = globalThis.fetch,
  signal,
  onDelta,
}) {
  const baseOai = getOaiSettings(context, openaiMod) || {};
  const effectiveMode = modeOverride || settings?.expandModelMode || settings?.reviseModelMode || 'sub_helper';
  const target = resolveHelperTarget({
    settings,
    catalogMap,
    baseOaiSettings: baseOai,
    modeOverride: effectiveMode,
    helperModelIdOverride,
  });

  const messages = buildExpandOutlineMessages({
    outlineText,
    pov: pov || settings?.expandPov || '1st',
    recentChat: context?.chat || [],
    characterName: context?.name2 || 'Assistant',
    userName: context?.name1 || 'User',
  });

  const built = await buildModelGenerationRequest({
    modelId: target.modelId,
    tier: target.tier,
    messages,
    baseOaiSettings: baseOai,
    openaiMod,
  });

  const modelMeta = catalogMap?.get?.(target.modelId) || null;
  const generateData = applyCleanEditorPayloadDefaults(built.generateData, {
    modelId: target.modelId,
    modelMeta,
    baseOai,
  });

  if (target.forcePaygOff && target.source === 'nanogpt') {
    generateData.nanogpt_payg_override = false;
  }

  const headers =
    typeof context?.getRequestHeaders === 'function'
      ? context.getRequestHeaders()
      : { 'Content-Type': 'application/json' };

  const wakeToken = `expand-${Date.now().toString(36)}`;
  void sharedWakeLock.acquire(wakeToken);
  try {
    const response = await fetchWithWatchdog(
      fetchImpl,
      '/api/backends/chat-completions/generate',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(generateData),
        signal,
      },
      { signal },
    );

    const result = await readChatCompletionResponse(response, { onDelta, signal });
    const isPaygBilled =
      target.source === 'nanogpt' ? Boolean(generateData.nanogpt_payg_override) : true;
    const costInfo = calculateGenerationCost({
      modelId: target.modelId,
      catalogMap,
      isPaygBilled,
      usage: result.usage || null,
      fallbackPromptText: messagesToText(messages),
      fallbackCompletionText: result.content,
      fallbackReasoningText: result.reasoning,
    });
    return {
      content: result.content,
      reasoning: result.reasoning,
      usage: result.usage || null,
      costInfo,
      modelId: target.modelId,
      tier: target.tier,
      mode: target.mode,
      source: target.source,
      generateData,
    };
  } finally {
    void sharedWakeLock.release(wakeToken);
  }
}

/**
 * Append a surgically revised reply as a new native swipe on `context.chat[messageIndex]`,
 * storing `swipe_info[idx].extra.revision_feedback` and `model`, applying `AI_OUTPUT` regex,
 * calling `await context.saveChat()`, and refreshing cleanly.
 */
export async function commitRevisedSwipe({
  messageIndex = null,
  revisedText,
  feedback = '',
  modelId = '',
  tier = 'sub',
  source = 'nanogpt',
  context,
  expectedChatId = null,
  expectedMessageRef = null,
  regexTransform = applyAiOutputRegex,
}) {
  const cleanText = String(revisedText || '').trim();
  if (!cleanText) {
    throw new Error('Revised response is empty.');
  }

  if (
    expectedChatId !== null &&
    expectedChatId !== undefined &&
    context?.chatId !== null &&
    context?.chatId !== undefined &&
    String(expectedChatId) !== String(context.chatId)
  ) {
    throw new Error('Active chat changed since Revise opened. Switch back before saving.');
  }

  let targetIdx = messageIndex;
  if (expectedMessageRef && Array.isArray(context?.chat)) {
    if (
      typeof targetIdx === 'number' &&
      targetIdx >= 0 &&
      context.chat[targetIdx] === expectedMessageRef
    ) {
      // Exact match
    } else {
      const refIdx = context.chat.indexOf(expectedMessageRef);
      if (refIdx < 0) {
        throw new Error('Target assistant message no longer exists in the active chat.');
      }
      targetIdx = refIdx;
    }
  } else if (typeof targetIdx !== 'number' || targetIdx < 0) {
    const found = findLatestAssistantMessage(context?.chat, { minSwipes: 1 });
    if (!found) {
      throw new Error('No assistant reply found to revise.');
    }
    targetIdx = found.index;
  }

  const msg = context?.chat?.[targetIdx];
  if (!msg || msg.is_user || msg.is_system) {
    throw new Error('Target assistant message not found or is not an AI reply.');
  }

  const processed = await regexTransform(cleanText);
  const nowIso = new Date().toISOString();

  const existingSwipes =
    Array.isArray(msg.swipes) && msg.swipes.length > 0 ? [...msg.swipes] : [msg.mes || ''];
  const existingInfo = Array.isArray(msg.swipe_info)
    ? [...msg.swipe_info]
    : existingSwipes.map(() => ({
        send_date: msg.send_date || nowIso,
        extra: { ...(msg.extra || {}) },
      }));

  const newSwipeInfo = {
    send_date: nowIso,
    extra: {
      api: source,
      model: modelId,
      arena_tier: tier,
      revision_feedback: String(feedback || '').trim(),
    },
  };

  existingSwipes.push(processed);
  existingInfo.push(newSwipeInfo);

  const newIdx = existingSwipes.length - 1;
  msg.swipes = existingSwipes;
  msg.swipe_info = existingInfo;
  msg.swipe_id = newIdx;
  msg.mes = processed;
  msg.send_date = nowIso;
  msg.extra = {
    ...(msg.extra || {}),
    api: source,
    model: modelId,
    arena_tier: tier,
    revision_feedback: String(feedback || '').trim(),
  };

  if (typeof context.saveChat === 'function') {
    await context.saveChat();
  }
  if (typeof context.reloadCurrentChat === 'function') {
    await context.reloadCurrentChat();
  }
  if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_SWIPED) {
    await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, targetIdx);
  }

  return {
    messageIndex: targetIdx,
    swipeId: newIdx,
    swipeCount: existingSwipes.length,
    modelId,
    feedback: String(feedback || '').trim(),
  };
}
