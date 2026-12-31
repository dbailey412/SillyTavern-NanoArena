import { getOaiSettings } from './curator-sync.js';
import { injectDirectorNoteIntoMessages } from './director-note.js';
import { normalizePresetName } from './settings.js';

const AI_OUTPUT_PLACEMENT = 2;

export const MEGUMIN_WARNING_TEXT =
  '⚠️ Megumin Suite uses its Chomusuke companion extension before generation. Set Megumin as your Active Preset if you need fresh Chomusuke world/NPC tracking on this turn.';

export const WEEP_V4_WARNING_TEXT =
  '⚠️ Weep v4.x relies on the NoAss extension flattening chat history globally. Mixing it with standard presets in one parallel burst can mismatch turn formatting (Weep v3.1 mixes freely).';

export const DISPLAY_REGEX_INFO_TEXT =
  'Display-only styling regexes (quote colors, collapsible HUDs) follow TauriTavern\'s active preset in main chat.';

export const STITCH_MIXED_FORMAT_TIP_TEXT =
  '💡 Mixed preset formats detected: skip collapsible HUD/tracker blocks when stitching pure prose paragraphs across different presets.';

const HUD_TAG_RE = /<(details|summary|status|tracker|hud|stats|inventory|thought|thinking|ooc)\b/i;

const VALID_MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool', 'developer']);

/**
 * Unwrap tuple/envelope return shapes (such as TauriTavern's `[chat, counts, toolData, assembly]`
 * from `prepareOpenAIMessages`) and guarantee every element is a valid `{ role, content }` object.
 */
export function sanitizeOpenAiMessages(raw) {
  let candidate = raw;
  if (candidate && !Array.isArray(candidate) && typeof candidate === 'object') {
    if (Array.isArray(candidate.messages)) candidate = candidate.messages;
    else if (Array.isArray(candidate.chat)) candidate = candidate.chat;
  }
  if (
    Array.isArray(candidate) &&
    candidate.length > 0 &&
    Array.isArray(candidate[0]) &&
    (candidate.length === 1 || !candidate[1] || typeof candidate[1]?.role !== 'string')
  ) {
    candidate = candidate[0];
  }
  if (!Array.isArray(candidate)) return [];

  const cleaned = [];
  for (const item of candidate) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawRole = typeof item.role === 'string' ? item.role.trim().toLowerCase() : '';
    if (!VALID_MESSAGE_ROLES.has(rawRole)) continue;

    let content = item.content;
    if (typeof content === 'string') {
      if (!content.trim() && !item.tool_calls) continue;
    } else if (Array.isArray(content)) {
      if (content.length === 0) continue;
    } else if (typeof item.mes === 'string' && item.mes.trim()) {
      content = item.mes;
    } else if (content === null || content === undefined) {
      if (!item.tool_calls) continue;
      content = '';
    } else {
      content = String(content);
      if (!content.trim()) continue;
    }

    const msg = { role: rawRole, content };
    if (typeof item.name === 'string' && item.name.trim()) {
      msg.name = item.name.trim();
    }
    cleaned.push(msg);
  }
  return cleaned;
}

const IMAGE_PART_TYPES = new Set(['image_url', 'input_image', 'image']);
const VIDEO_PART_TYPES = new Set(['video_url', 'input_video', 'video']);
const AUDIO_PART_TYPES = new Set(['input_audio', 'audio_url', 'audio']);

/**
 * Strip unsupported multimodal content blocks (`image_url`, `video_url`, `input_audio`)
 * per Arena slot so mixed Vision + Non-Vision lineups work seamlessly when "Send inline media"
 * is enabled (and `Retry Same` / `Swap` immediately honor live `media_inlining` toggles).
 * Also fixes SillyTavern's upstream DeepSeek filter (which missed `v4.1-flash`) by stripping
 * `image_url` parts from `system`/`assistant` turns on all DeepSeek models.
 */
export function sanitizeMessagesMediaForModel(
  messages,
  { modelId = '', modelMeta = null, baseSettings = null } = {},
) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  const mediaInliningOff = baseSettings?.media_inlining === false;
  const caps =
    modelMeta?.capabilities && typeof modelMeta.capabilities === 'object'
      ? modelMeta.capabilities
      : null;

  const visionUnsupported = mediaInliningOff || caps?.vision === false;
  const videoUnsupported = mediaInliningOff || caps?.video_input === false;
  const audioUnsupported = mediaInliningOff || caps?.audio_input === false;
  const isDeepSeekModel = /deepseek/i.test(String(modelId || ''));

  if (!visionUnsupported && !videoUnsupported && !audioUnsupported && !isDeepSeekModel) {
    return messages;
  }

  let mutated = false;
  const out = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || !Array.isArray(msg.content)) {
      out.push(msg);
      continue;
    }

    const stripImagesHere =
      visionUnsupported ||
      (isDeepSeekModel && (msg.role === 'system' || msg.role === 'assistant'));

    let droppedAny = false;
    const kept = [];
    for (const part of msg.content) {
      const pType = typeof part?.type === 'string' ? part.type.toLowerCase() : '';
      if (
        (stripImagesHere && IMAGE_PART_TYPES.has(pType)) ||
        (videoUnsupported && VIDEO_PART_TYPES.has(pType)) ||
        (audioUnsupported && AUDIO_PART_TYPES.has(pType))
      ) {
        droppedAny = true;
        continue;
      }
      kept.push(part);
    }

    if (!droppedAny) {
      out.push(msg);
      continue;
    }

    mutated = true;
    if (kept.length === 0) {
      if (msg.tool_calls) {
        out.push({ ...msg, content: '' });
      }
      continue;
    }

    const allPlainTextParts = kept.every(
      (part) =>
        typeof part === 'string' ||
        (part &&
          typeof part === 'object' &&
          part.type === 'text' &&
          typeof part.text === 'string'),
    );

    if (allPlainTextParts) {
      const joined = kept
        .map((part) => (typeof part === 'string' ? part : part.text))
        .join('\n');
      if (!joined.trim() && !msg.tool_calls) {
        continue;
      }
      out.push({ ...msg, content: joined });
    } else {
      out.push({ ...msg, content: kept });
    }
  }

  return mutated && out.length > 0 ? out : mutated ? [] : messages;
}

/**
 * Resolve the text of the trailing non-system assistant message in `context.chat` when rerolling.
 */
export function getTrailingAssistantChatText(context) {
  const chat = Array.isArray(context?.chat) ? context.chat : [];
  const nonSystem = chat.filter(
    (m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim().length > 0,
  );
  if (nonSystem.length < 2) return '';
  const last = nonSystem[nonSystem.length - 1];
  if (last.is_user) return '';
  return last.mes.trim();
}

/**
 * Strip at most one trailing assistant chat reply matching `trailingReplyText` from assembled
 * OpenAI messages while keeping any preset assistant prefill / post-history prompts intact.
 * Stops scanning backward at the first `user` turn so historical assistant replies are NEVER spliced.
 */
export function stripTrailingAssistantReply(messages, trailingReplyText, charName = '') {
  if (!Array.isArray(messages) || messages.length < 2) return messages;
  const target = String(trailingReplyText || '').trim();
  if (!target) return messages;

  const prefixed = charName ? `${String(charName).trim()}: ${target}` : '';
  const clone = structuredClone(messages);
  for (let i = clone.length - 1; i >= 0; i--) {
    const msg = clone[i];
    if (msg?.role === 'user') break;
    if (msg?.role !== 'assistant' || typeof msg.content !== 'string') continue;
    const trimmed = msg.content.trim();
    if (trimmed === target || (prefixed && trimmed === prefixed)) {
      if (clone.length > 1) {
        clone.splice(i, 1);
      }
      return clone;
    }
  }
  return clone;
}

/**
 * Discover all available Chat Completion presets from `openaiMod.openai_setting_names`
 * plus DOM fallback `#settings_preset_openai option` so all installed presets are listed.
 */
export function listAvailablePresets(openaiMod, doc = globalThis.document) {
  const names = new Set();

  if (openaiMod?.openai_setting_names && typeof openaiMod.openai_setting_names === 'object') {
    for (const name of Object.keys(openaiMod.openai_setting_names)) {
      const trimmed = String(name || '').trim();
      if (trimmed) names.add(trimmed);
    }
  }

  const selectEl = doc?.getElementById?.('settings_preset_openai');
  if (selectEl && selectEl.options) {
    for (const opt of selectEl.options) {
      const text = String(opt.textContent || opt.label || '').trim();
      const val = String(opt.value || '').trim();
      const candidate = text || val;
      if (candidate && !/^--/.test(candidate)) {
        names.add(candidate);
      }
    }
  }

  return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/**
 * Resolve the currently active OpenAI / Chat Completion preset name.
 */
export function getActivePresetName(context, openaiMod, doc = globalThis.document) {
  const oai = getOaiSettings(context, openaiMod);
  if (typeof oai?.preset_settings_openai === 'string' && oai.preset_settings_openai.trim()) {
    return oai.preset_settings_openai.trim();
  }

  const selectEl = doc?.getElementById?.('settings_preset_openai');
  if (selectEl) {
    const selectedOpt =
      selectEl.selectedOptions?.[0] ||
      (selectEl.selectedIndex >= 0 ? selectEl.options?.[selectEl.selectedIndex] : null);
    const label = String(selectedOpt?.textContent || selectEl.value || '').trim();
    if (label && !/^--/.test(label)) return label;
  }

  return '';
}

/**
 * Look up and clone a full Chat Completion preset object from `openaiMod`.
 */
export function getPresetObject(presetName, openaiMod) {
  const cleanName = normalizePresetName(presetName);
  if (!cleanName || !openaiMod) return null;

  const idx = openaiMod.openai_setting_names?.[cleanName];
  if (idx !== undefined && openaiMod.openai_settings?.[idx]) {
    return structuredClone(openaiMod.openai_settings[idx]);
  }

  // Fallback: if `openai_settings` is keyed by name or contains objects with `.name`
  if (openaiMod.openai_settings && typeof openaiMod.openai_settings === 'object') {
    if (!Array.isArray(openaiMod.openai_settings) && openaiMod.openai_settings[cleanName]) {
      return structuredClone(openaiMod.openai_settings[cleanName]);
    }
    if (Array.isArray(openaiMod.openai_settings)) {
      const byName = openaiMod.openai_settings.find((p) => p && p.name === cleanName);
      if (byName) return structuredClone(byName);
    }
  }

  return null;
}

/**
 * Expand basic `{{char}}` / `{{user}}` macros deterministically.
 */
export function expandBasicMacros(text, context) {
  if (typeof text !== 'string' || !text) return '';
  const charName = context?.name2 || 'Assistant';
  const userName = context?.name1 || 'User';
  return text
    .replace(/\{\{\s*char\s*\}\}/gi, charName)
    .replace(/\{\{\s*user\s*\}\}/gi, userName);
}

function extractActiveCharacterFields(context) {
  const charId = context?.characterId;
  const charObj =
    Array.isArray(context?.characters) && charId !== undefined && charId !== null
      ? context.characters[charId]
      : null;

  const description = charObj?.description || charObj?.data?.description || '';
  const personality = charObj?.personality || charObj?.data?.personality || '';
  const scenario = charObj?.scenario || charObj?.data?.scenario || '';
  const mesExample = charObj?.mes_example || charObj?.data?.mes_example || '';
  const personaDescription = context?.powerUserSettings?.persona_description || '';

  return {
    description: String(description || ''),
    personality: String(personality || ''),
    scenario: String(scenario || ''),
    mesExample: String(mesExample || ''),
    personaDescription: String(personaDescription || ''),
  };
}

function extractChatHistoryMessages(context, baselineMessages = [], { excludeLastAssistant = false } = {}) {
  const chat = Array.isArray(context?.chat) ? context.chat : [];
  const nonSystem = chat.filter(
    (m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim().length > 0,
  );
  const effectiveChat =
    excludeLastAssistant &&
    nonSystem.length >= 2 &&
    !nonSystem[nonSystem.length - 1].is_user
      ? nonSystem.slice(0, -1)
      : nonSystem;

  const fromChat = effectiveChat.map((m) => ({
    role: m.is_user ? 'user' : 'assistant',
    content: m.mes,
  }));
  if (fromChat.length > 0) return fromChat;

  const fromBaseline = (Array.isArray(baselineMessages) ? baselineMessages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content }));

  if (
    excludeLastAssistant &&
    fromBaseline.length >= 2 &&
    fromBaseline[fromBaseline.length - 1].role === 'assistant'
  ) {
    return fromBaseline.slice(0, -1);
  }
  return fromBaseline;
}

function selectPromptOrderList(presetObj, context) {
  const promptOrders = presetObj?.prompt_order;
  if (!Array.isArray(promptOrders) || promptOrders.length === 0) return null;

  // Prefer SillyTavern's standard global/dummy character_id 100001, then active characterId, then first entry
  const dummyEntry = promptOrders.find((e) => Number(e?.character_id) === 100001 && Array.isArray(e.order));
  if (dummyEntry) return dummyEntry.order;

  if (context?.characterId !== undefined && context?.characterId !== null) {
    const charEntry = promptOrders.find(
      (e) => String(e?.character_id) === String(context.characterId) && Array.isArray(e.order),
    );
    if (charEntry) return charEntry.order;
  }

  const firstValid = promptOrders.find((e) => Array.isArray(e?.order));
  return firstValid ? firstValid.order : null;
}

/**
 * Deterministic fallback prompt assembler for upstream SillyTavern & test hosts:
 * orders enabled prompts from `presetObj.prompt_order` + `presetObj.prompts`, injects
 * character/persona/worldInfo/chatHistory markers, expands basic `{{char}}`/`{{user}}`
 * macros, inserts in-chat depth prompts at their configured `injection_depth` & `role`,
 * and appends any active Director Note.
 */
export function assembleMessagesFromPresetObject({
  presetObj,
  context,
  baselineMessages = [],
  directorNote = '',
  directorNoteRole = 'system',
  directorNoteDepth = 0,
  excludeLastAssistant = false,
} = {}) {
  if (!presetObj || typeof presetObj !== 'object') {
    const fallback = structuredClone(Array.isArray(baselineMessages) ? baselineMessages : []);
    return directorNote
      ? injectDirectorNoteIntoMessages(fallback, directorNote, {
          role: directorNoteRole,
          depth: directorNoteDepth,
          mutate: false,
        })
      : fallback;
  }

  const promptsArr = Array.isArray(presetObj.prompts) ? presetObj.prompts : [];
  const promptById = new Map();
  for (const p of promptsArr) {
    if (p && typeof p.identifier === 'string') {
      promptById.set(p.identifier, p);
    }
  }

  const orderList = selectPromptOrderList(presetObj, context);
  const orderedIds = orderList
    ? orderList.filter((e) => e && e.enabled !== false && e.identifier).map((e) => e.identifier)
    : promptsArr.filter((p) => p && p.enabled !== false && p.identifier).map((p) => p.identifier);

  const fields = extractActiveCharacterFields(context);
  const chatHistory = extractChatHistoryMessages(context, baselineMessages, { excludeLastAssistant });
  const extPrompts = context?.extensionPrompts || {};

  const beforeChat = [];
  const afterChat = [];
  const inChatDepthInjections = [];
  let seenChatHistory = false;

  const pushToCurrentSegment = (msg) => {
    if (seenChatHistory) afterChat.push(msg);
    else beforeChat.push(msg);
  };

  for (const id of orderedIds) {
    const prompt = promptById.get(id);
    if (prompt && prompt.enabled === false) continue;

    // Handle markers
    if (prompt?.marker === true || id === 'chatHistory') {
      if (id === 'chatHistory') {
        seenChatHistory = true;
      } else if (id === 'charDescription' && fields.description.trim()) {
        pushToCurrentSegment({ role: 'system', content: expandBasicMacros(fields.description, context) });
      } else if (id === 'charPersonality' && fields.personality.trim()) {
        pushToCurrentSegment({ role: 'system', content: expandBasicMacros(fields.personality, context) });
      } else if (id === 'scenario' && fields.scenario.trim()) {
        pushToCurrentSegment({ role: 'system', content: expandBasicMacros(fields.scenario, context) });
      } else if (id === 'dialogueExamples' && fields.mesExample.trim()) {
        pushToCurrentSegment({ role: 'system', content: expandBasicMacros(fields.mesExample, context) });
      } else if (id === 'personaDescription' && fields.personaDescription.trim()) {
        pushToCurrentSegment({ role: 'system', content: expandBasicMacros(fields.personaDescription, context) });
      } else if (id === 'worldInfoBefore' && extPrompts.worldInfoBefore?.value) {
        pushToCurrentSegment({ role: 'system', content: expandBasicMacros(String(extPrompts.worldInfoBefore.value), context) });
      } else if (id === 'worldInfoAfter' && extPrompts.worldInfoAfter?.value) {
        pushToCurrentSegment({ role: 'system', content: expandBasicMacros(String(extPrompts.worldInfoAfter.value), context) });
      }
      continue;
    }

    if (!prompt || typeof prompt.content !== 'string' || !prompt.content.trim()) continue;

    const expanded = expandBasicMacros(prompt.content, context).trim();
    if (!expanded) continue;

    const role = ['system', 'user', 'assistant'].includes(prompt.role) ? prompt.role : 'system';

    if (Number(prompt.injection_position) === 1) {
      inChatDepthInjections.push({
        role,
        content: expanded,
        depth: Number.isInteger(prompt.injection_depth) && prompt.injection_depth >= 0
          ? prompt.injection_depth
          : 0,
        order: Number.isFinite(prompt.injection_order) ? prompt.injection_order : 100,
      });
    } else {
      pushToCurrentSegment({ role, content: expanded });
    }
  }

  // Apply in-chat depth injections onto a cloned chatHistory array
  const chatSegment = chatHistory.map((m) => ({ ...m }));
  // Sort higher depth first, then higher injection_order first, so insertions stay deterministic
  inChatDepthInjections.sort((a, b) => b.depth - a.depth || a.order - b.order);
  for (const inj of inChatDepthInjections) {
    const insertIdx = Math.max(0, chatSegment.length - inj.depth);
    chatSegment.splice(insertIdx, 0, { role: inj.role, content: inj.content });
  }

  let assembled = [...beforeChat, ...chatSegment, ...afterChat];
  if (assembled.length === 0) {
    assembled = structuredClone(Array.isArray(baselineMessages) ? baselineMessages : []);
  }

  if (directorNote && String(directorNote).trim()) {
    assembled = injectDirectorNoteIntoMessages(assembled, directorNote, {
      role: directorNoteRole,
      depth: directorNoteDepth,
      mutate: false,
    });
  }

  return assembled;
}

const NEUTRAL_CUSTOM_PRESET_DEFAULTS = Object.freeze({
  temp_openai: 1.0,
  top_p_openai: 1.0,
  top_k_openai: 0,
  top_a_openai: 0,
  min_p_openai: 0,
  repetition_penalty_openai: 1.0,
  frequency_penalty_openai: 0,
  presence_penalty_openai: 0,
  reasoning_effort: '',
  openai_reasoning_effort: '',
  show_thoughts: false,
  stop: [],
  stopping_strings: [],
});

/**
 * Compile a single Arena slot's prompt messages + sampler settings without ever mutating
 * global `oai_settings.preset_settings_openai`.
 *
 * Uses TauriTavern v2.5.1's native headless `assembleOpenAIChatCompletionPrompt` when
 * available, falling back cleanly to `assembleMessagesFromPresetObject`.
 */
export async function compileSlotGenerationRequest({
  slot,
  modelId,
  tier,
  baselineMessages,
  baseOaiSettings,
  context,
  openaiMod,
  buildRequestImpl,
  doc = globalThis.document,
  directorNote = '',
  directorNoteRole = 'system',
  directorNoteDepth = 0,
  generationType = 'normal',
  excludeLastAssistant = false,
}) {
  const activePresetName = getActivePresetName(context, openaiMod, doc);
  const requestedPreset = normalizePresetName(slot?.presetName);
  let effectivePresetName = requestedPreset || activePresetName || '';
  let usesCustomPreset = Boolean(requestedPreset && requestedPreset !== activePresetName);
  const source = baseOaiSettings?.chat_completion_source || 'nanogpt';

  const activePresetObj = activePresetName ? getPresetObject(activePresetName, openaiMod) : null;
  let presetObj = usesCustomPreset ? getPresetObject(requestedPreset, openaiMod) : activePresetObj;
  let missingRequestedPreset = '';
  let slotSettings = structuredClone(baseOaiSettings || {});
  let slotMessages = null;

  if (usesCustomPreset && !presetObj) {
    // Deleted or renamed preset: fall back transparently to Active Preset instead of masquerading!
    missingRequestedPreset = requestedPreset;
    effectivePresetName = activePresetName || '';
    usesCustomPreset = false;
    presetObj = activePresetObj;
  }

  if (usesCustomPreset && presetObj) {
    // Reset preset-controlled sampler/reasoning/stop keys to neutral defaults before overlaying `presetObj`
    // so keys omitted by minimal preset JSON never leak from the currently active preset.
    slotSettings = {
      ...structuredClone(baseOaiSettings || {}),
      ...structuredClone(NEUTRAL_CUSTOM_PRESET_DEFAULTS),
      ...structuredClone(presetObj),
      preset_settings_openai: requestedPreset,
      chat_completion_source: source,
    };

    // Preserve connection/provider fields from baseOaiSettings
    const preservedKeys = [
      'reverse_proxy',
      'proxy_password',
      'custom_url',
      'custom_include_body',
      'custom_exclude_body',
      'custom_include_headers',
      'nanogpt_provider',
    ];
    for (const key of preservedKeys) {
      if (baseOaiSettings && key in baseOaiSettings) {
        slotSettings[key] = structuredClone(baseOaiSettings[key]);
      }
    }
    if (source === 'nanogpt') {
      slotSettings.nanogpt_model = modelId;
      if (tier === 'sub' || tier === 'payg') {
        slotSettings.nanogpt_payg_override = tier === 'payg';
      }
    }

    // Primary Path: TauriTavern v2.5.1 native headless compiler
    if (typeof openaiMod?.assembleOpenAIChatCompletionPrompt === 'function') {
      try {
        const fields = extractActiveCharacterFields(context);
        const promptInputs = {
          name2: context?.name2 || 'Assistant',
          charDescription: fields.description,
          charPersonality: fields.personality,
          scenario: fields.scenario,
          Scenario: fields.scenario,
          mesExample: fields.mesExample,
          messageExamples: fields.mesExample ? [fields.mesExample] : [],
          extensionPrompts: context?.extensionPrompts || {},
          type: generationType,
        };
        const macroContext = {
          name1: context?.name1 || 'User',
          name2: context?.name2 || 'Assistant',
          characterId: context?.characterId,
          groupId: context?.groupId,
        };
        const nativeRes = await openaiMod.assembleOpenAIChatCompletionPrompt({
          settings: slotSettings,
          model: modelId,
          generationType,
          promptInputs,
          macroContext,
          agentMode: false,
          contextKind: 'chat',
        });

        const sanitized = sanitizeOpenAiMessages(nativeRes);
        if (sanitized.length > 0) {
          slotMessages = structuredClone(sanitized);
          if (excludeLastAssistant) {
            const trailingText = getTrailingAssistantChatText(context);
            slotMessages = stripTrailingAssistantReply(
              slotMessages,
              trailingText,
              context?.name2 || '',
            );
          }
          if (directorNote && String(directorNote).trim()) {
            slotMessages = injectDirectorNoteIntoMessages(slotMessages, directorNote, {
              role: directorNoteRole,
              depth: directorNoteDepth,
              mutate: false,
            });
          }
        }
      } catch {
        // Fall through to deterministic fallback assembler
      }
    }

    // Fallback Path: deterministic preset prompt assembler
    if (!slotMessages) {
      slotMessages = assembleMessagesFromPresetObject({
        presetObj,
        context,
        baselineMessages,
        directorNote,
        directorNoteRole,
        directorNoteDepth,
        excludeLastAssistant,
      });
    }
  } else {
    slotMessages = sanitizeOpenAiMessages(baselineMessages);
    if (directorNote && String(directorNote).trim()) {
      slotMessages = injectDirectorNoteIntoMessages(slotMessages, directorNote, {
        role: directorNoteRole,
        depth: directorNoteDepth,
        mutate: false,
      });
    }
  }

  const built = await buildRequestImpl({
    modelId,
    tier,
    messages: slotMessages,
    baseOaiSettings: slotSettings,
    openaiMod,
  });

  return {
    ...built,
    slotMessages,
    slotSettings,
    effectivePresetName,
    activePresetName,
    presetObj,
    usesCustomPreset,
    missingRequestedPreset,
  };
}

/**
 * Compile a SillyTavern regex script `findRegex` string (e.g. `/pattern/gis` or raw pattern).
 */
export function compileRegexScriptPattern(findRegex) {
  if (typeof findRegex !== 'string' || !findRegex.trim()) return null;
  const trimmed = findRegex.trim();
  const slashMatch = trimmed.match(/^\/([\s\S]*)\/([gimsuyd]*)$/);
  try {
    if (slashMatch) {
      const pattern = slashMatch[1];
      const flags = slashMatch[2] || 'g';
      return new RegExp(pattern, flags);
    }
    return new RegExp(trimmed, 'g');
  } catch {
    return null;
  }
}

const MUTATING_MACRO_RE =
  /\{\{\s*(?:setvar|setglobalvar|addvar|incvar|decvar|flushvar|flushglobalvar|roll)::[^{}]*\}\}/gi;

function applyRegexReplacementSafely(text, re, rawReplacement, { forDisplayOnly, substituteParams }) {
  return text.replace(re, (...args) => {
    const matchStr = args[0];
    const hasNamed =
      args.length >= 4 && typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
    const captures = hasNamed ? args.slice(1, -3) : args.slice(1, -2);

    let tpl = rawReplacement;
    if (tpl.includes('{{')) {
      // Protect `{{match}}` before evaluating macros ONLY on the replacement template (never on AI prose!)
      const MATCH_SENTINEL = '\uE010SNAMATCH\uE011';
      tpl = tpl.replace(/\{\{\s*match\s*\}\}/gi, MATCH_SENTINEL);
      if (forDisplayOnly) {
        tpl = tpl.replace(MUTATING_MACRO_RE, '');
      }
      if (typeof substituteParams === 'function') {
        try {
          tpl = String(substituteParams(tpl) ?? tpl);
        } catch {
          // Keep original template
        }
      } else if (forDisplayOnly && /\{\{#if\b/i.test(tpl)) {
        // Skip unresolved read-only macro conditionals (e.g. {{#if .preset_error}}...{{/if}})
        return matchStr;
      }
      if (forDisplayOnly) {
        tpl = tpl.replace(MUTATING_MACRO_RE, '');
      }
      // Expand regex capture references (`$$`, `$&`, `$1`..`$99`) and protected `{{match}}`
      return tpl
        .replace(/\$([&$]|\d{1,2})/g, (tok, ref) => {
          if (ref === '$') return '$';
          if (ref === '&') return matchStr;
          const idx = Number(ref) - 1;
          return idx >= 0 && idx < captures.length ? String(captures[idx] ?? '') : tok;
        })
        .replace(/\uE010SNAMATCH\uE011/g, matchStr);
    }

    return tpl.replace(/\$([&$]|\d{1,2})/g, (tok, ref) => {
      if (ref === '$') return '$';
      if (ref === '&') return matchStr;
      const idx = Number(ref) - 1;
      return idx >= 0 && idx < captures.length ? String(captures[idx] ?? '') : tok;
    });
  });
}

/**
 * Apply scoped `AI_OUTPUT` (placement 2) regex scripts embedded inside a preset object's
 * `extensions.regex_scripts`.
 *
 * - `forDisplayOnly: true` (Arena card preview): runs non-disabled, non-`promptOnly` AI_OUTPUT scripts
 *   (including `markdownOnly` display scripts), evaluating macros ONLY on replacement templates so
 *   `{{setvar}}`/`{{roll}}` emitted inside raw LLM output NEVER execute against live state!
 * - `forDisplayOnly: false` (chat swipe commit): runs permanent (`!markdownOnly && !promptOnly`)
 *   AI_OUTPUT scripts and then chains global/character `regexMod.getRegexedString` when provided.
 */
export function applyPresetOutputRegexes(
  rawText,
  {
    presetObj = null,
    forDisplayOnly = false,
    regexMod = null,
    depth = 0,
    substituteParams = null,
  } = {},
) {
  if (typeof rawText !== 'string' || !rawText) return rawText || '';

  const scripts = presetObj?.extensions?.regex_scripts;
  let result = rawText;

  if (Array.isArray(scripts) && scripts.length > 0) {
    for (const script of scripts) {
      if (!script || script.disabled) continue;
      if (script.promptOnly) continue;
      if (!forDisplayOnly && script.markdownOnly) continue;

      if (Number.isFinite(script.minDepth) && depth < script.minDepth) continue;
      if (Number.isFinite(script.maxDepth) && depth > script.maxDepth) continue;

      const placement = Array.isArray(script.placement) ? script.placement : [];
      if (!placement.includes(AI_OUTPUT_PLACEMENT)) continue;

      const rawReplacement = String(script.replaceString ?? '');
      // Avoid mutating global chat variables during read-only Arena card previews
      if (forDisplayOnly && MUTATING_MACRO_RE.test(rawReplacement)) {
        MUTATING_MACRO_RE.lastIndex = 0;
        continue;
      }
      MUTATING_MACRO_RE.lastIndex = 0;

      let findSource = String(script.findRegex ?? '');
      if (findSource.includes('{{')) {
        if (typeof substituteParams === 'function') {
          try {
            findSource = String(substituteParams(findSource) ?? findSource);
          } catch {
            // Keep original findSource
          }
        }
        // If macro conditionals remain unexpanded (no host macro engine), skip safely
        if (/\{\{#if\b/i.test(findSource)) continue;
      }

      const re = compileRegexScriptPattern(findSource);
      if (!re) continue;

      try {
        result = applyRegexReplacementSafely(result, re, rawReplacement, {
          forDisplayOnly,
          substituteParams,
        });
      } catch {
        // Skip broken regex script safely
      }
    }
  }

  if (
    !forDisplayOnly &&
    typeof regexMod?.getRegexedString === 'function' &&
    regexMod?.regex_placement?.AI_OUTPUT !== undefined
  ) {
    try {
      return regexMod.getRegexedString(result, regexMod.regex_placement.AI_OUTPUT, {
        isMarkdown: false,
        isPrompt: false,
      });
    } catch {
      return result;
    }
  }

  return result;
}

/**
 * Auto-adopt the winning candidate's preset in SillyTavern / TauriTavern so active
 * display-only regexes and Preset-Auto-Guard match the chosen reply.
 */
export async function adoptWinningPreset(
  presetName,
  {
    context,
    openaiMod,
    doc = globalThis.document,
    importImpl = (spec) => import(spec),
  } = {},
) {
  const cleanName = normalizePresetName(presetName);
  if (!cleanName) return { adopted: false, reason: 'empty' };

  const currentActive = getActivePresetName(context, openaiMod, doc);
  if (currentActive === cleanName) {
    return { adopted: false, reason: 'already_active', presetName: cleanName };
  }

  try {
    const pmMod = await importImpl('/scripts/preset-manager.js');
    const pm = typeof pmMod?.getPresetManager === 'function' ? pmMod.getPresetManager('openai') : null;
    if (pm && typeof pm.selectPreset === 'function') {
      await pm.selectPreset(cleanName);
      return { adopted: true, method: 'presetManager', presetName: cleanName };
    }
  } catch {
    // Fall through to DOM select fallback
  }

  const oai = getOaiSettings(context, openaiMod);
  const selectEl = doc?.getElementById?.('settings_preset_openai');
  if (selectEl && selectEl.options) {
    for (const opt of selectEl.options) {
      const optLabel = String(opt.textContent || opt.label || '').trim();
      const optVal = String(opt.value || '').trim();
      if (optVal === cleanName || optLabel === cleanName) {
        selectEl.value = opt.value;
        if (oai) oai.preset_settings_openai = cleanName;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        return { adopted: true, method: 'dom', presetName: cleanName };
      }
    }
  }

  if (oai) {
    oai.preset_settings_openai = cleanName;
    return { adopted: true, method: 'settings', presetName: cleanName };
  }

  return { adopted: false, reason: 'unavailable', presetName: cleanName };
}

/**
 * Detect companion-extension caveats for specific presets (`Megumin*` -> Chomusuke,
 * `weep-v4*` -> NoAss). Returns `null` when no warning applies (zero clutter!).
 */
export function detectPresetCompanionWarning(
  presetName,
  activePresetName = '',
  hasMixedPresets = false,
) {
  const name = normalizePresetName(presetName);
  if (!name) return null;
  const active = normalizePresetName(activePresetName) || '';

  if (/^megumin/i.test(name)) {
    const activeIsMegumin = /^megumin/i.test(active);
    if (!activeIsMegumin || hasMixedPresets) {
      return {
        kind: 'megumin',
        presetName: name,
        message: MEGUMIN_WARNING_TEXT,
      };
    }
    return null;
  }

  if (/^weep[-_ ]?v?4/i.test(name)) {
    const activeIsWeepV4 = /^weep[-_ ]?v?4/i.test(active);
    if (hasMixedPresets || !activeIsWeepV4) {
      return {
        kind: 'weep-v4',
        presetName: name,
        message: WEEP_V4_WARNING_TEXT,
      };
    }
    return null;
  }

  return null;
}

/**
 * Inspect an Arena slot lineup for mixed presets, custom overrides, and companion warnings.
 */
export function analyzeLineupPresets(slots = [], activePresetName = '') {
  const active = normalizePresetName(activePresetName) || '';
  const effectiveNames = [];
  let hasCustomOverride = false;

  for (const s of slots) {
    const explicit = normalizePresetName(s?.presetName);
    const effective = explicit || active;
    if (effective) effectiveNames.push(effective);
    if (explicit && explicit !== active) {
      hasCustomOverride = true;
    }
  }

  const distinctPresets = [...new Set(effectiveNames)];
  const hasMixedPresets = distinctPresets.length >= 2;

  const warningsByKind = new Map();
  const slotWarnings = new Map();

  for (const s of slots) {
    const effective = normalizePresetName(s?.presetName) || active;
    const warn = detectPresetCompanionWarning(effective, active, hasMixedPresets);
    if (warn) {
      if (s?.id) slotWarnings.set(s.id, warn);
      if (!warningsByKind.has(warn.kind)) {
        warningsByKind.set(warn.kind, warn);
      }
    }
  }

  return {
    activePresetName: active,
    distinctPresets,
    hasMixedPresets,
    hasCustomOverride,
    showDisplayRegexInfo: hasMixedPresets || hasCustomOverride,
    companionWarnings: [...warningsByKind.values()],
    slotWarnings,
  };
}

/**
 * Detect whether a Stitch session is combining donors across mixed presets or mismatched
 * collapsible HUD/XML tracker blocks. Returns `null` when not applicable.
 */
export function detectStitchMixedFormatWarning(donors = []) {
  if (!Array.isArray(donors) || donors.length < 2) return null;

  const distinctPresets = new Set(
    donors.map((d) => normalizePresetName(d?.presetName)).filter(Boolean),
  );
  if (distinctPresets.size >= 2) {
    return STITCH_MIXED_FORMAT_TIP_TEXT;
  }

  let hudCount = 0;
  for (const d of donors) {
    if (HUD_TAG_RE.test(String(d?.text || ''))) {
      hudCount += 1;
    }
  }
  if (hudCount > 0 && hudCount < donors.length) {
    return STITCH_MIXED_FORMAT_TIP_TEXT;
  }

  return null;
}
