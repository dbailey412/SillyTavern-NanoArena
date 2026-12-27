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

function extractChatHistoryMessages(context, baselineMessages = []) {
  const chat = Array.isArray(context?.chat) ? context.chat : [];
  const fromChat = chat
    .filter((m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim().length > 0)
    .map((m) => ({
      role: m.is_user ? 'user' : 'assistant',
      content: m.mes,
    }));
  if (fromChat.length > 0) return fromChat;

  return (Array.isArray(baselineMessages) ? baselineMessages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content }));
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
  const chatHistory = extractChatHistoryMessages(context, baselineMessages);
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
}) {
  const activePresetName = getActivePresetName(context, openaiMod, doc);
  const requestedPreset = normalizePresetName(slot?.presetName);
  const effectivePresetName = requestedPreset || activePresetName || '';
  const usesCustomPreset = Boolean(requestedPreset && requestedPreset !== activePresetName);
  const source = baseOaiSettings?.chat_completion_source || 'nanogpt';

  const activePresetObj = activePresetName ? getPresetObject(activePresetName, openaiMod) : null;
  let presetObj = usesCustomPreset ? getPresetObject(requestedPreset, openaiMod) : activePresetObj;
  let slotSettings = structuredClone(baseOaiSettings || {});
  let slotMessages = null;

  if (usesCustomPreset && presetObj) {
    // Merge preset samplers & prompt settings while strictly preserving live connection/billing fields
    slotSettings = {
      ...structuredClone(baseOaiSettings || {}),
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
          Scenario: fields.scenario,
          mesExample: fields.mesExample,
          extensionPrompts: context?.extensionPrompts || {},
          type: 'normal',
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
          generationType: 'normal',
          promptInputs,
          macroContext,
          agentMode: false,
          contextKind: 'chat',
        });

        const extracted = Array.isArray(nativeRes)
          ? nativeRes
          : Array.isArray(nativeRes?.messages)
            ? nativeRes.messages
            : Array.isArray(nativeRes?.chat)
              ? nativeRes.chat
              : null;

        if (extracted && extracted.length > 0) {
          slotMessages = structuredClone(extracted);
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
      });
    }
  } else {
    slotMessages = structuredClone(Array.isArray(baselineMessages) ? baselineMessages : []);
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

/**
 * Apply scoped `AI_OUTPUT` (placement 2) regex scripts embedded inside a preset object's
 * `extensions.regex_scripts`.
 *
 * - `forDisplayOnly: true` (Arena card preview): runs non-disabled, non-`promptOnly` AI_OUTPUT scripts
 *   (including `markdownOnly` display scripts).
 * - `forDisplayOnly: false` (chat swipe commit): runs only permanent (`!markdownOnly && !promptOnly`)
 *   AI_OUTPUT scripts.
 */
export function applyPresetOutputRegexes(
  rawText,
  { presetObj = null, forDisplayOnly = false, regexMod = null } = {},
) {
  if (typeof rawText !== 'string' || !rawText) return rawText || '';

  const scripts = presetObj?.extensions?.regex_scripts;
  let result = rawText;

  if (Array.isArray(scripts) && scripts.length > 0) {
    for (const script of scripts) {
      if (!script || script.disabled) continue;
      if (script.promptOnly) continue;
      if (!forDisplayOnly && script.markdownOnly) continue;

      const placement = Array.isArray(script.placement) ? script.placement : [];
      if (!placement.includes(AI_OUTPUT_PLACEMENT)) continue;

      const re = compileRegexScriptPattern(script.findRegex);
      if (!re) continue;

      const replacement = String(script.replaceString ?? '').replace(/\{\{match\}\}/gi, '$&');
      try {
        result = result.replace(re, replacement);
      } catch {
        // Skip broken regex script safely
      }
    }
    return result;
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
