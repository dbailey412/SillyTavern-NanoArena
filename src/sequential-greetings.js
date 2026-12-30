import { applyAiOutputRegex, countWords } from './arena-runner.js';

const SETVAR_STRIP_RE =
  /\{\{(?:setvar|setglobalvar|addvar|addglobalvar|incvar|incglobalvar|decvar|decglobalvar)::[\s\S]*?\}\}/gi;

/**
 * Resolve the active single character object from SillyTavern / TauriTavern context.
 * Returns `null` when no character is open or when inside a multi-character group chat.
 */
export function resolveActiveCharacter(context) {
  if (!context || context.groupId) return null;
  const charId = context.characterId;
  if (charId === undefined || charId === null || charId === '') return null;
  const chars = context.characters;
  if (!chars || typeof chars !== 'object') return null;
  return chars[charId] || null;
}

/**
 * Safe read-only macro expansion for previewing greetings in the Scenes sheet
 * WITHOUT executing state-mutating `{{setvar}}` / `{{roll}}` macros prematurely.
 */
export function formatGreetingPreviewText(rawText, { userName = 'User', charName = 'Character' } = {}) {
  return String(rawText ?? '')
    .replace(SETVAR_STRIP_RE, '')
    .replace(/\{\{user\}\}/gi, userName)
    .replace(/\{\{char\}\}/gi, charName)
    .trim();
}

/**
 * Extract a short, readable scene label from the first meaningful line of a greeting.
 */
export function extractGreetingTitle(previewText, sceneNumber) {
  const clean = String(previewText || '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .trim();

  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length > 0) {
    const first = lines[0]
      .replace(/^[#>*\-\s_`~\[\]()]+/, '')
      .replace(/[*_`~\[\]]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (first) {
      return first.length > 58 ? `${first.slice(0, 55).trimEnd()}…` : first;
    }
  }
  return sceneNumber === 1 ? 'Opening Greeting' : `Scene ${sceneNumber}`;
}

function normalizeMatchFingerprint(text, { userName = 'User', charName = 'Character' } = {}) {
  return formatGreetingPreviewText(text, { userName, charName })
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220)
    .toLowerCase();
}

/**
 * Extract all playable greetings (`[first_mes, ...alternate_greetings]`) from the active character card.
 */
export function getCharacterGreetings(context) {
  const char = resolveActiveCharacter(context);
  if (!char) return [];

  const userName = context?.name1 || 'User';
  const charName = char.name || char.data?.name || context?.name2 || 'Character';

  const primary = String(char.first_mes ?? char.data?.first_mes ?? '');
  const alternatesRaw = Array.isArray(char.data?.alternate_greetings)
    ? char.data.alternate_greetings
    : Array.isArray(char.alternate_greetings)
      ? char.alternate_greetings
      : [];

  const combined = [primary, ...alternatesRaw];
  const entries = [];

  for (let idx = 0; idx < combined.length; idx++) {
    const raw = typeof combined[idx] === 'string' ? combined[idx] : '';
    if (!raw.trim()) continue;
    const sceneNumber = entries.length + 1;
    const previewText = formatGreetingPreviewText(raw, { userName, charName });
    entries.push({
      greetingIndex: idx,
      sceneNumber,
      isOpening: idx === 0,
      rawText: raw,
      previewText,
      title: extractGreetingTitle(previewText, sceneNumber),
      wordCount: countWords(previewText),
      fingerprint: normalizeMatchFingerprint(raw, { userName, charName }),
    });
  }

  return entries;
}

/**
 * Inspect the active chat alongside the character's greetings to determine:
 * - whether this card has sequential/multiple greetings (`hasMultipleGreetings`),
 * - which scenes have already been played in this chat (`playedIndices`),
 * - which scene is up next (`nextGreeting`), and
 * - whether the trailing turn is an undoable scene insertion (`canUndoLastInsert`).
 */
export function inspectChatGreetingProgress(context) {
  const char = resolveActiveCharacter(context);
  const charName = char?.name || char?.data?.name || context?.name2 || 'Character';
  const userName = context?.name1 || 'User';
  const greetings = getCharacterGreetings(context);
  const chat = Array.isArray(context?.chat) ? context.chat : [];

  if (greetings.length < 2) {
    return {
      hasMultipleGreetings: false,
      characterName: charName,
      totalCount: greetings.length,
      greetings,
      playedIndices: [],
      playedCount: greetings.length === 1 && chat.length > 0 ? 1 : 0,
      currentSceneNumber: 1,
      nextGreeting: null,
      canUndoLastInsert: false,
      lastInsertedSceneNumber: null,
    };
  }

  const validIndices = new Set(greetings.map((g) => g.greetingIndex));
  const playedSet = new Set();

  // 1. Detect explicit chapter metadata on any chat message
  for (const msg of chat) {
    const tagged = msg?.extra?.sna_greeting_index;
    if (Number.isInteger(tagged) && validIndices.has(tagged)) {
      playedSet.add(tagged);
    }
  }

  // 2. Detect which greeting opened chat[0] (even on chats started before v2.3.0)
  const firstAssistant = chat.find((m) => m && !m.is_user && !m.is_system);
  if (firstAssistant) {
    const firstFp = normalizeMatchFingerprint(firstAssistant.mes || '', { userName, charName });
    let matchedOpening = null;
    if (firstFp) {
      matchedOpening = greetings.find((g) => g.fingerprint && g.fingerprint === firstFp) || null;
      if (!matchedOpening && firstFp.length >= 40) {
        const prefix = firstFp.slice(0, 80);
        matchedOpening = greetings.find((g) => g.fingerprint.startsWith(prefix)) || null;
      }
    }
    if (matchedOpening) {
      playedSet.add(matchedOpening.greetingIndex);
    } else if (
      Number.isInteger(firstAssistant.swipe_id) &&
      validIndices.has(firstAssistant.swipe_id)
    ) {
      playedSet.add(firstAssistant.swipe_id);
    } else if (greetings[0]) {
      playedSet.add(greetings[0].greetingIndex);
    }
  }

  // 3. Also check non-first assistant turns by fingerprint in case user manually pasted one earlier
  for (const msg of chat) {
    if (!msg || msg === firstAssistant || msg.is_user || msg.is_system) continue;
    if (Number.isInteger(msg?.extra?.sna_greeting_index)) continue;
    const fp = normalizeMatchFingerprint(msg.mes || '', { userName, charName });
    if (fp && fp.length >= 48) {
      const hit = greetings.find((g) => g.fingerprint === fp);
      if (hit) playedSet.add(hit.greetingIndex);
    }
  }

  const nextGreeting = greetings.find((g) => !playedSet.has(g.greetingIndex)) || null;

  // Determine current active scene number (highest/latest played scene, default 1)
  let currentSceneNumber = 1;
  for (let i = chat.length - 1; i >= 0; i--) {
    const taggedIdx = chat[i]?.extra?.sna_greeting_index;
    if (Number.isInteger(taggedIdx)) {
      const g = greetings.find((x) => x.greetingIndex === taggedIdx);
      if (g) {
        currentSceneNumber = g.sceneNumber;
        break;
      }
    }
  }
  if (currentSceneNumber === 1 && playedSet.size > 0) {
    const playedScenes = greetings
      .filter((g) => playedSet.has(g.greetingIndex))
      .map((g) => g.sceneNumber);
    if (playedScenes.length > 0) {
      currentSceneNumber = Math.max(...playedScenes);
    }
  }

  const tailMsg = chat.length > 0 ? chat[chat.length - 1] : null;
  const canUndoLastInsert = Boolean(tailMsg?.extra?.sna_chapter_insert_id);
  const lastInsertedSceneNumber = canUndoLastInsert
    ? tailMsg?.extra?.sna_scene_number || currentSceneNumber
    : null;

  return {
    hasMultipleGreetings: true,
    characterName: charName,
    totalCount: greetings.length,
    greetings: greetings.map((g) => ({
      ...g,
      isPlayed: playedSet.has(g.greetingIndex),
      isNextRecommended: nextGreeting?.greetingIndex === g.greetingIndex,
    })),
    playedIndices: [...playedSet],
    playedCount: playedSet.size,
    currentSceneNumber,
    nextGreeting,
    canUndoLastInsert,
    lastInsertedSceneNumber,
  };
}

/**
 * Default transition beat text bridging two sequential greetings so strict alternating-role
 * LLMs (Claude, Gemini, DeepSeek, Kimi) and Summaryception keep full ongoing memory cleanly.
 */
export function buildDefaultSceneTransitionText(sceneNumber, title = '') {
  const cleanTitle =
    title &&
    title !== 'Opening Greeting' &&
    !new RegExp(`^scene\\s+${sceneNumber}\\b`, 'i').test(title)
      ? ` — ${title}`
      : '';
  return `*[Scene Transition: Moving to Scene ${sceneNumber}${cleanTitle}. All prior events, relationships, and memories carry forward.]*`;
}

/**
 * Append a chosen character greeting (`greetingIndex`) to the bottom of the current chat
 * WITHOUT resetting chat history, WTracker state, or Summaryception memory!
 */
export async function appendSequentialGreetingToChat({
  context,
  greetingIndex,
  insertTransition = true,
  customTransitionText = '',
  expectedChatId = undefined,
  regexTransform = null,
}) {
  if (!context || !Array.isArray(context.chat)) {
    throw new Error('Open a character chat before starting the next scene.');
  }

  if (
    expectedChatId !== undefined &&
    expectedChatId !== null &&
    context.chatId !== undefined &&
    context.chatId !== null &&
    String(expectedChatId) !== String(context.chatId)
  ) {
    throw new Error('Active chat changed — reopen Scenes to insert into the current chat.');
  }

  const greetings = getCharacterGreetings(context);
  const target = greetings.find((g) => g.greetingIndex === Number(greetingIndex));
  if (!target) {
    throw new Error(`Greeting #${Number(greetingIndex) + 1} was not found on this character card.`);
  }

  const char = resolveActiveCharacter(context);
  const userName = context.name1 || 'User';
  const charName = char?.name || char?.data?.name || context.name2 || 'Assistant';
  const nowIso = new Date().toISOString();
  const insertId = `sna-chap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  // 1. Optional user/transition bridge message (preserves strict assistant -> user -> assistant
  // alternation and gives Summaryception a crisp chapter boundary!)
  let transitionMsg = null;
  const trimmedCustom = String(customTransitionText || '').trim();
  let lastNonSystem = null;
  for (let i = context.chat.length - 1; i >= 0; i--) {
    if (context.chat[i] && !context.chat[i].is_system) {
      lastNonSystem = context.chat[i];
      break;
    }
  }

  const shouldInsertTransition =
    Boolean(trimmedCustom) ||
    (insertTransition && context.chat.length > 0 && (!lastNonSystem || !lastNonSystem.is_user));

  if (shouldInsertTransition) {
    const bridgeText =
      trimmedCustom || buildDefaultSceneTransitionText(target.sceneNumber, target.title);
    transitionMsg = {
      name: userName,
      is_user: true,
      is_system: false,
      send_date: nowIso,
      mes: bridgeText,
      extra: {
        sna_chapter_insert_id: insertId,
        sna_chapter_transition: true,
        sna_greeting_index: target.greetingIndex,
        sna_scene_number: target.sceneNumber,
      },
    };
    context.chat.push(transitionMsg);
    const transIdx = context.chat.length - 1;
    if (typeof context.addOneMessage === 'function') {
      context.addOneMessage(transitionMsg);
    }
    if (context?.eventSource?.emit && context?.eventTypes?.USER_MESSAGE_RENDERED) {
      await context.eventSource.emit(context.eventTypes.USER_MESSAGE_RENDERED, transIdx);
    }
  }

  // 2. Evaluate macros on the greeting (just like SillyTavern does for chat[0])
  let evaluatedText;
  if (typeof context.substituteParams === 'function') {
    evaluatedText = String(context.substituteParams(target.rawText) ?? '');
  } else {
    evaluatedText = formatGreetingPreviewText(target.rawText, { userName, charName });
  }

  const cleanedText =
    typeof regexTransform === 'function'
      ? await regexTransform(evaluatedText)
      : await applyAiOutputRegex(evaluatedText);

  const greetingMsg = {
    name: charName,
    is_user: false,
    is_system: false,
    send_date: nowIso,
    mes: cleanedText,
    swipes: [cleanedText],
    swipe_id: 0,
    swipe_info: [
      {
        send_date: nowIso,
        extra: {
          api: 'greeting_chapter',
          model: `Scene ${target.sceneNumber}`,
          sna_greeting_index: target.greetingIndex,
          sna_scene_number: target.sceneNumber,
        },
      },
    ],
    extra: {
      api: 'greeting_chapter',
      model: `Scene ${target.sceneNumber}`,
      sna_chapter_insert_id: insertId,
      sna_greeting_index: target.greetingIndex,
      sna_scene_number: target.sceneNumber,
      sna_greeting_total: greetings.length,
    },
  };

  context.chat.push(greetingMsg);
  const newIdx = context.chat.length - 1;

  if (typeof context.saveChat === 'function') {
    await context.saveChat();
  }

  if (typeof context.addOneMessage === 'function') {
    context.addOneMessage(greetingMsg);
  } else if (typeof context.reloadCurrentChat === 'function') {
    await context.reloadCurrentChat();
  }

  if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_RECEIVED) {
    await context.eventSource.emit(context.eventTypes.MESSAGE_RECEIVED, newIdx);
  }
  if (context?.eventSource?.emit && context?.eventTypes?.CHARACTER_MESSAGE_RENDERED) {
    await context.eventSource.emit(context.eventTypes.CHARACTER_MESSAGE_RENDERED, newIdx);
  }

  return {
    inserted: true,
    insertId,
    sceneNumber: target.sceneNumber,
    greetingIndex: target.greetingIndex,
    totalCount: greetings.length,
    transitionInserted: Boolean(transitionMsg),
    messageIndex: newIdx,
    greetingMsg,
    transitionMsg,
  };
}

/**
 * Undo the most recently inserted sequential greeting (and its paired transition beat)
 * if it is still at the tail of `context.chat`.
 */
export async function undoLastInsertedGreeting(context) {
  if (!context || !Array.isArray(context.chat) || context.chat.length === 0) {
    return { undone: false, reason: 'empty_chat' };
  }

  const tail = context.chat[context.chat.length - 1];
  const insertId = tail?.extra?.sna_chapter_insert_id;
  if (!insertId) {
    return { undone: false, reason: 'not_latest' };
  }

  const sceneNumber = tail?.extra?.sna_scene_number || null;
  let removedCount = 0;
  while (
    context.chat.length > 0 &&
    context.chat[context.chat.length - 1]?.extra?.sna_chapter_insert_id === insertId
  ) {
    context.chat.pop();
    removedCount += 1;
  }

  if (typeof context.saveChat === 'function') {
    await context.saveChat();
  }
  if (typeof context.reloadCurrentChat === 'function') {
    await context.reloadCurrentChat();
  }

  return {
    undone: removedCount > 0,
    removedCount,
    sceneNumber,
  };
}
