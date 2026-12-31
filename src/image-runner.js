import { buildModelGenerationRequest } from './arena-runner.js';
import {
  CARD_VISUAL_SHEETS_KEY,
  DEFAULT_REVISE_HELPER_MODEL_ID,
  NANOGPT_DIRECT_IMAGES_URL,
  NANOGPT_OPENAI_IMAGES_URL,
} from './constants.js';
import { getOaiSettings } from './curator-sync.js';
import {
  getDefaultImageGenerationParams,
  recordImageFilterHit,
  snapResolutionForModel,
  trimPromptToModelLimit,
} from './image-catalog.js';
import { applyModelReasoningGuard } from './reasoning.js';
import { sanitizeOutboundSamplersForModel } from './sampler-spice.js';
import { getFreshContext, resolveActiveCharacter } from './sequential-greetings.js';
import { fetchWithWatchdog, readChatCompletionResponse } from './sse-parser.js';
import { findLatestAssistantMessage } from './stitch-engine.js';
import { sharedWakeLock } from './wake-lock.js';

const MAX_DISCOVERED_CARD_IMAGES = 12;
const MAX_CACHED_VISUAL_SHEETS = 40;
const CARD_VISUAL_SHEETS_VERSION = 1;
const SUB_HELPER_TIMEOUT_MS = 15000;

export const STYLE_PRESETS = Object.freeze({
  match_card: {
    id: 'match_card',
    label: 'Match Card',
    promptSuffix: 'match the character card art style, consistent brushwork, rendering, and color palette',
  },
  anime: {
    id: 'anime',
    label: 'Anime',
    promptSuffix: 'high-quality anime illustration, crisp lineart, vibrant cel-shaded lighting, detailed background',
  },
  semi_real: {
    id: 'semi_real',
    label: 'Semi-Real',
    promptSuffix: 'semi-realistic digital painting, rich painterly brushwork, soft atmospheric shading, intricate details',
  },
  photoreal: {
    id: 'photoreal',
    label: 'Photoreal',
    promptSuffix: 'photorealistic cinematic photograph, natural textures, 35mm lens depth of field, authentic lighting',
  },
  cinematic: {
    id: 'cinematic',
    label: 'Cinematic',
    promptSuffix: 'cinematic film still, dramatic rim lighting, wide atmospheric composition, rich color grading',
  },
  dark_fantasy: {
    id: 'dark_fantasy',
    label: 'Dark Fantasy',
    promptSuffix: 'dark fantasy oil painting, dramatic chiaroscuro shadows, gothic atmosphere, richly textured illustration',
  },
});

const MODERATION_REFUSAL_RE =
  /(?:moderat(?:ed|ion)|safety(?:\s+system|\s+filter|\s+check|\s+policy)?|content\s*(?:policy|filter|violation|blocked)|nsfw|inappropriate|prohibited|rejected\s+by\s+safety|unsafe\s+prompt|explicit\s+content)/i;

function stripMarkupForPrompt(raw) {
  return String(raw || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<think[\s\S]*?<\/think>/gi, ' ')
    .replace(/<details[\s\S]*?<\/details>/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/<img[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\{\{[^}]+\}\}/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`~#>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeImageUrlCandidate(rawUrl) {
  const s = String(rawUrl || '').trim().replace(/^["'(<]+|["')>]+$/g, '');
  if (!s) return '';
  if (/^(?:javascript|vbscript|file):/i.test(s)) return '';
  if (/^(?:https?:\/\/|data:image\/|\/)/i.test(s)) return s;
  // Relative SillyTavern asset path like `user/images/foo.png` or `characters/foo.png`
  if (/^[a-z0-9._\-\/%]+(?:\.(?:png|jpe?g|webp|gif|avif))(?:\?[^\s]*)?$/i.test(s)) {
    return `/${s.replace(/^\/+/, '')}`;
  }
  return '';
}

function extractInlineImageUrlsFromText(text, sourceLabel) {
  const str = String(text || '');
  if (!str) return [];
  const found = [];

  // Markdown: ![alt](url "optional title")
  const mdRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = mdRe.exec(str)) !== null) {
    const cleanUrl = sanitizeImageUrlCandidate(m[2]);
    if (cleanUrl) {
      const alt = String(m[1] || '').trim();
      found.push({ url: cleanUrl, label: alt || sourceLabel });
    }
  }

  // HTML: <img ... src="url" ...>
  const imgTagRe = /<img\b[^>]*>/gi;
  let tagMatch;
  while ((tagMatch = imgTagRe.exec(str)) !== null) {
    const tag = tagMatch[0];
    const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    if (!srcMatch) continue;
    const cleanUrl = sanitizeImageUrlCandidate(srcMatch[1] || srcMatch[2] || srcMatch[3]);
    if (!cleanUrl) continue;
    const altMatch = tag.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const alt = String(altMatch?.[1] || altMatch?.[2] || '').trim();
    found.push({ url: cleanUrl, label: alt || sourceLabel });
  }

  return found;
}

/**
 * Auto-discover the active character card's main portrait plus any inline Markdown/HTML
 * images embedded in `first_mes`, `alternate_greetings`, `description`, or `mes_example`
 * (deduplicated, up to 12 items).
 */
export function discoverCharacterReferenceImages(rawContext) {
  const context = getFreshContext(rawContext);
  const char = resolveActiveCharacter(context);
  if (!char) return [];

  const results = [];
  const seen = new Set();

  function addCandidate(url, label, isAvatar = false) {
    if (results.length >= MAX_DISCOVERED_CARD_IMAGES) return;
    const clean = sanitizeImageUrlCandidate(url);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    results.push({
      id: `ref-${results.length}`,
      url: clean,
      label: String(label || 'Card Image').slice(0, 48),
      isAvatar: Boolean(isAvatar),
    });
  }

  // 1. Main character portrait
  let avatarUrl = '';
  if (
    typeof context?.getCharacterAvatar === 'function' &&
    context.characterId !== undefined &&
    context.characterId !== null &&
    context.characterId !== ''
  ) {
    try {
      avatarUrl = String(context.getCharacterAvatar(context.characterId) || '').trim();
    } catch {
      avatarUrl = '';
    }
  }
  if (!avatarUrl && typeof char.avatar === 'string' && char.avatar.trim()) {
    const rawAv = char.avatar.trim();
    avatarUrl = /^(?:https?:\/\/|data:image\/|\/)/i.test(rawAv)
      ? rawAv
      : `/characters/${encodeURIComponent(rawAv)}`;
  }
  if (avatarUrl) {
    addCandidate(avatarUrl, `${char.name || 'Card'} Portrait`, true);
  }

  // 2. Embedded Markdown / HTML images across greetings, description & examples
  const firstMes = char.first_mes || char.data?.first_mes || '';
  for (const item of extractInlineImageUrlsFromText(firstMes, 'Greeting Art')) {
    addCandidate(item.url, item.label, false);
  }

  const altGreetings = Array.isArray(char.data?.alternate_greetings)
    ? char.data.alternate_greetings
    : Array.isArray(char.alternate_greetings)
      ? char.alternate_greetings
      : [];
  altGreetings.forEach((greet, idx) => {
    for (const item of extractInlineImageUrlsFromText(greet, `Alt Greeting #${idx + 1}`)) {
      addCandidate(item.url, item.label, false);
    }
  });

  const desc = char.description || char.data?.description || '';
  for (const item of extractInlineImageUrlsFromText(desc, 'Card Description Art')) {
    addCandidate(item.url, item.label, false);
  }

  const mesExample = char.mes_example || char.data?.mes_example || '';
  for (const item of extractInlineImageUrlsFromText(mesExample, 'Example Art')) {
    addCandidate(item.url, item.label, false);
  }

  return results;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return globalThis.btoa(binary);
}

/**
 * Convert local/relative character card image URLs (`/characters/...`, `http://127.0.0.1/...`)
 * into `data:image/...;base64,...` so cloud NanoGPT Vision / Direct Reference endpoints can read them;
 * keeps public `https://` URLs and existing `data:image/...` strings untouched.
 */
export async function resolveImageUrlForNanoGpt(url, { fetchImpl = globalThis.fetch, signal } = {}) {
  const clean = String(url || '').trim();
  if (!clean) return '';
  if (/^data:image\//i.test(clean)) return clean;

  const isPublicHttps =
    /^https:\/\//i.test(clean) &&
    !/^https:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(clean);
  if (isPublicHttps) return clean;

  if (typeof fetchImpl !== 'function') return clean;
  try {
    const res = await fetchImpl(clean, { method: 'GET', signal });
    if (!res.ok) return clean;
    const contentType = res.headers?.get?.('content-type') || '';
    const mime = contentType.split(';')[0].trim().startsWith('image/')
      ? contentType.split(';')[0].trim()
      : /\.jpe?g(?:\?|$)/i.test(clean)
        ? 'image/jpeg'
        : /\.webp(?:\?|$)/i.test(clean)
          ? 'image/webp'
          : 'image/png';
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength === 0) return clean;
    return `data:${mime};base64,${arrayBufferToBase64(buf)}`;
  } catch {
    return clean;
  }
}

function readVisualSheetCache(storage = globalThis.localStorage) {
  try {
    if (!storage) return { version: CARD_VISUAL_SHEETS_VERSION, entries: {} };
    const raw = storage.getItem(CARD_VISUAL_SHEETS_KEY);
    if (!raw) return { version: CARD_VISUAL_SHEETS_VERSION, entries: {} };
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.version !== CARD_VISUAL_SHEETS_VERSION ||
      !parsed.entries ||
      typeof parsed.entries !== 'object'
    ) {
      return { version: CARD_VISUAL_SHEETS_VERSION, entries: {} };
    }
    return parsed;
  } catch {
    return { version: CARD_VISUAL_SHEETS_VERSION, entries: {} };
  }
}

function writeVisualSheetCache(cacheObj, storage = globalThis.localStorage) {
  try {
    if (!storage) return;
    const entries = cacheObj.entries || {};
    const keys = Object.keys(entries);
    if (keys.length > MAX_CACHED_VISUAL_SHEETS) {
      keys.sort((a, b) => (entries[a]?.updatedAt || 0) - (entries[b]?.updatedAt || 0));
      const toEvict = keys.slice(0, keys.length - MAX_CACHED_VISUAL_SHEETS);
      for (const k of toEvict) delete entries[k];
    }
    storage.setItem(
      CARD_VISUAL_SHEETS_KEY,
      JSON.stringify({ version: CARD_VISUAL_SHEETS_VERSION, entries }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function clampWords(text, maxWords = 85) {
  const words = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return words.slice(0, maxWords).join(' ').replace(/[,;:\s]+$/, '');
}

/**
 * Select the best `$0` Subscription Vision chat model (`tier === 'sub'` with vision input).
 * Prefers `minimax/minimax-m3.1-flash`, never picking a PAYG model.
 */
export function selectSubVisionModel(catalogModels) {
  const list = Array.isArray(catalogModels) ? catalogModels : [];
  const subVision = list.filter(
    (m) =>
      m &&
      m.tier === 'sub' &&
      (m.capabilities?.vision === true ||
        (Array.isArray(m.architecture?.input_modalities) &&
          m.architecture.input_modalities.includes('image'))),
  );
  if (subVision.length === 0) return null;
  const preferred =
    subVision.find((m) => m.id === 'minimax/minimax-m3.1-flash') ||
    subVision.find((m) => /minimax.*flash/i.test(m.id)) ||
    subVision.find((m) => /flash|mini|vl/i.test(m.id)) ||
    subVision[0];
  return preferred;
}

function buildFallbackVisualDescription(char) {
  const desc = stripMarkupForPrompt(char?.description || char?.data?.description || '');
  const personality = stripMarkupForPrompt(char?.personality || char?.data?.personality || '');
  const combined = desc || personality || '';
  if (!combined) return '';
  return clampWords(combined, 60);
}

/**
 * Path A: Extract (or read from 40-entry LRU cache) a <=85-word character visual & art-style
 * anchor sheet using a `$0` Sub Vision chat model (`nanogpt_payg_override: false`).
 * Falls back gracefully to cleaned `char.description` if no Sub Vision model is available or fails.
 */
export async function extractOrGetCachedCardVisualSheet({
  context,
  refImageUrl,
  catalogModels = [],
  openaiMod = null,
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch,
  forceRefresh = false,
  signal,
} = {}) {
  const freshCtx = getFreshContext(context);
  const char = resolveActiveCharacter(freshCtx);
  const cleanUrl = String(refImageUrl || '').trim();
  const charKey = String(char?.avatar || char?.name || freshCtx?.name2 || 'char').trim();
  const cacheKey = `${charKey}::${cleanUrl}`;

  if (!cleanUrl) {
    return {
      sheetText: buildFallbackVisualDescription(char),
      fromCache: false,
      usedVision: false,
      modelId: null,
    };
  }

  const cache = readVisualSheetCache(storage);
  if (!forceRefresh && cache.entries[cacheKey]?.sheetText) {
    cache.entries[cacheKey].updatedAt = Date.now();
    writeVisualSheetCache(cache, storage);
    return {
      sheetText: cache.entries[cacheKey].sheetText,
      fromCache: true,
      usedVision: Boolean(cache.entries[cacheKey].usedVision),
      modelId: cache.entries[cacheKey].modelId || null,
    };
  }

  const visionModel = selectSubVisionModel(catalogModels);
  if (!visionModel) {
    return {
      sheetText: buildFallbackVisualDescription(char),
      fromCache: false,
      usedVision: false,
      modelId: null,
    };
  }

  try {
    const resolvedImage = await resolveImageUrlForNanoGpt(cleanUrl, { fetchImpl, signal });
    const baseOai = getOaiSettings(freshCtx, openaiMod) || {};
    const messages = [
      {
        role: 'system',
        content: [
          'You extract concise visual reference sheets for image generation.',
          'Describe ONLY visual traits visible in the image: art medium/style, brushwork/rendering, color palette, hair color/style, eye color, face/expression, build, outfit, and key accessories.',
          'Return one dense comma-separated paragraph of <= 85 words. Zero commentary, zero bullet points, zero markdown.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Extract a concise visual & art-style anchor sheet (<=85 words) for ${char?.name || freshCtx?.name2 || 'this character'}:`,
          },
          {
            type: 'image_url',
            image_url: { url: resolvedImage },
          },
        ],
      },
    ];

    const built = await buildModelGenerationRequest({
      modelId: visionModel.id,
      tier: 'sub',
      messages,
      baseOaiSettings: {
        ...baseOai,
        chat_completion_source: 'nanogpt',
        stream_openai: false,
      },
      openaiMod,
    });

    const guarded = applyModelReasoningGuard(
      {
        ...built.generateData,
        stream: false,
        temperature: 0.3,
        max_tokens: 450,
        nanogpt_payg_override: false,
      },
      {
        modelId: visionModel.id,
        modelMeta: visionModel,
        baseSettings: baseOai,
      },
    );

    const payload = sanitizeOutboundSamplersForModel(guarded.generateData, {
      modelId: visionModel.id,
      modelMeta: visionModel,
      baseSettings: baseOai,
      reasoningInfo: guarded.info,
    });
    payload.stream = false;
    payload.nanogpt_payg_override = false;

    const headers =
      typeof freshCtx?.getRequestHeaders === 'function'
        ? freshCtx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    const res = await fetchWithWatchdog(
      fetchImpl,
      '/api/backends/chat-completions/generate',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      },
      { signal },
    );

    const parsed = await readChatCompletionResponse(res, { signal });
    const sheetText = clampWords(stripMarkupForPrompt(parsed.content), 85);
    if (sheetText) {
      cache.entries[cacheKey] = {
        sheetText,
        usedVision: true,
        modelId: visionModel.id,
        updatedAt: Date.now(),
      };
      writeVisualSheetCache(cache, storage);
      return {
        sheetText,
        fromCache: false,
        usedVision: true,
        modelId: visionModel.id,
      };
    }
  } catch {
    // Fall through gracefully to card text description
  }

  return {
    sheetText: buildFallbackVisualDescription(char),
    fromCache: false,
    usedVision: false,
    modelId: null,
  };
}

/**
 * Deterministic zero-cost scene-to-image prompt builder (used when Sub Helper is off or fails).
 */
export function buildDeterministicScenePrompt({
  context,
  stylePreset = 'match_card',
  cardVisualSheet = '',
  targetMessageIndex = null,
} = {}) {
  const freshCtx = getFreshContext(context);
  const char = resolveActiveCharacter(freshCtx);
  const chat = Array.isArray(freshCtx?.chat) ? freshCtx.chat : [];

  let targetMsg = null;
  if (Number.isInteger(targetMessageIndex) && chat[targetMessageIndex] && !chat[targetMessageIndex].is_system) {
    targetMsg = chat[targetMessageIndex];
  } else {
    const latestAssistant = findLatestAssistantMessage(chat, { minSwipes: 1 });
    targetMsg = latestAssistant?.message || [...chat].reverse().find((m) => m && !m.is_system) || null;
  }

  const charName = char?.name || freshCtx?.name2 || 'the character';
  const appearance = String(cardVisualSheet || '').trim() || buildFallbackVisualDescription(char);
  const sceneRaw = stripMarkupForPrompt(targetMsg?.mes || '');
  const sceneSnippet = clampWords(sceneRaw, 65);
  const style = STYLE_PRESETS[stylePreset] || STYLE_PRESETS.match_card;

  const parts = [];
  if (appearance) {
    parts.push(`${charName}, ${appearance}`);
  } else {
    parts.push(`${charName}`);
  }
  if (sceneSnippet) {
    parts.push(`Scene moment: ${sceneSnippet}`);
  }
  parts.push(style.promptSuffix);

  return parts.join('. ').replace(/\.\s*\./g, '.').trim();
}

/**
 * Build an image generation prompt from the latest chat scene + character appearance /
 * cached Card Visual Sheet + Style preset using `$0` Sub Helper (`nanogpt_payg_override: false`),
 * falling back deterministically if the helper fails or times out (NEVER calling a PAYG model).
 */
export async function buildImageScenePrompt({
  context,
  catalogModels = [],
  settings = null,
  openaiMod = null,
  stylePreset = 'match_card',
  cardVisualSheet = '',
  useSubHelper = true,
  targetMessageIndex = null,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const freshCtx = getFreshContext(context);
  const fallbackPrompt = buildDeterministicScenePrompt({
    context: freshCtx,
    stylePreset,
    cardVisualSheet,
    targetMessageIndex,
  });

  if (!useSubHelper) {
    return { prompt: fallbackPrompt, usedHelper: false };
  }

  const char = resolveActiveCharacter(freshCtx);
  const chat = Array.isArray(freshCtx?.chat) ? freshCtx.chat : [];
  let targetIdx = Number.isInteger(targetMessageIndex) ? targetMessageIndex : -1;
  if (targetIdx < 0 || targetIdx >= chat.length) {
    const latestAssistant = findLatestAssistantMessage(chat, { minSwipes: 1 });
    targetIdx = latestAssistant
      ? latestAssistant.index
      : chat.reduce((acc, m, i) => (m && !m.is_system ? i : acc), -1);
  }
  if (targetIdx < 0) {
    return { prompt: fallbackPrompt, usedHelper: false };
  }

  const recentMsgs = chat
    .slice(Math.max(0, targetIdx - 2), targetIdx + 1)
    .filter((m) => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim())
    .map((m) => `${m.is_user ? freshCtx?.name1 || 'User' : m.name || freshCtx?.name2 || 'Character'}: ${stripMarkupForPrompt(m.mes).slice(0, 650)}`)
    .join('\n\n');

  const style = STYLE_PRESETS[stylePreset] || STYLE_PRESETS.match_card;
  const charAppearance =
    String(cardVisualSheet || '').trim() || buildFallbackVisualDescription(char);
  const catalogList = Array.isArray(catalogModels) ? catalogModels : [];
  const preferredHelperId =
    settings?.reviseHelperModelId || DEFAULT_REVISE_HELPER_MODEL_ID;
  const helperMeta =
    catalogList.find((m) => m?.id === preferredHelperId && m.tier === 'sub') ||
    catalogList.find((m) => m?.id === DEFAULT_REVISE_HELPER_MODEL_ID) ||
    catalogList.find((m) => m?.tier === 'sub' && !m.isNonRpUtility) ||
    null;
  const helperModelId = helperMeta?.id || DEFAULT_REVISE_HELPER_MODEL_ID;

  const baseOai = getOaiSettings(freshCtx, openaiMod) || {};
  const messages = [
    {
      role: 'system',
      content: [
        'You write concise, vivid visual prompts for AI image generation from roleplay scenes.',
        'Rules:',
        '1. Describe ONE single visual frame depicting the latest scene: subject appearance, pose, facial expression, clothing, environment, lighting, camera framing, and atmosphere.',
        '2. Include ONLY the character(s) actually present in LATEST SCENE — if CHARACTER VISUAL ANCHOR mentions extra characters from a multi-person card cover who are not in the scene, omit those extra characters completely.',
        '3. Keep under 95 words in a single dense paragraph.',
        '4. Output ONLY the image prompt — no labels, no quotes, no preamble, no explanations.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `CHARACTER VISUAL ANCHOR (${char?.name || freshCtx?.name2 || 'Character'}):`,
        charAppearance || 'Use context clues from the scene.',
        '',
        `TARGET ART STYLE: ${style.label} — ${style.promptSuffix}`,
        '',
        'LATEST SCENE:',
        recentMsgs,
        '',
        'Write the single-frame visual image prompt:',
      ].join('\n'),
    },
  ];

  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), SUB_HELPER_TIMEOUT_MS);
  const onParentAbort = () => timeoutCtrl.abort();
  signal?.addEventListener?.('abort', onParentAbort, { once: true });

  try {
    const built = await buildModelGenerationRequest({
      modelId: helperModelId,
      tier: 'sub',
      messages,
      baseOaiSettings: {
        ...baseOai,
        chat_completion_source: 'nanogpt',
        stream_openai: false,
      },
      openaiMod,
    });

    const guarded = applyModelReasoningGuard(
      {
        ...built.generateData,
        stream: false,
        temperature: 0.5,
        max_tokens: 550,
        nanogpt_payg_override: false,
      },
      {
        modelId: helperModelId,
        modelMeta: helperMeta,
        baseSettings: baseOai,
      },
    );

    const payload = sanitizeOutboundSamplersForModel(guarded.generateData, {
      modelId: helperModelId,
      modelMeta: helperMeta,
      baseSettings: baseOai,
      reasoningInfo: guarded.info,
    });
    payload.stream = false;
    payload.nanogpt_payg_override = false;

    const headers =
      typeof freshCtx?.getRequestHeaders === 'function'
        ? freshCtx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    const res = await fetchWithWatchdog(
      fetchImpl,
      '/api/backends/chat-completions/generate',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: timeoutCtrl.signal,
      },
      { signal: timeoutCtrl.signal },
    );

    const result = await readChatCompletionResponse(res, { signal: timeoutCtrl.signal });
    const cleaned = String(result.content || '')
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (cleaned) {
      return { prompt: cleaned, usedHelper: true, modelId: helperModelId };
    }
  } catch {
    // Deterministically fall back without ever billing PAYG
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onParentAbort);
  }

  return { prompt: fallbackPrompt, usedHelper: false };
}

function inferImageFormat(base64OrDataUrl, fallback = 'png') {
  const s = String(base64OrDataUrl || '').trim();
  const dataMatch = s.match(/^data:image\/([a-z0-9+.-]+);base64,/i);
  if (dataMatch) {
    const ext = dataMatch[1].toLowerCase();
    return ext === 'jpg' ? 'jpeg' : ext;
  }
  if (s.startsWith('iVBOR')) return 'png';
  if (s.startsWith('/9j/')) return 'jpeg';
  if (s.startsWith('UklGR')) return 'webp';
  if (s.startsWith('R0lGOD')) return 'gif';
  return fallback;
}

function stripDataUrlPrefix(base64OrDataUrl) {
  return String(base64OrDataUrl || '')
    .trim()
    .replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '');
}

async function parseErrorResponse(res) {
  let raw = '';
  try {
    raw = await res.text();
  } catch {
    raw = '';
  }
  try {
    const parsed = JSON.parse(raw);
    const msg =
      parsed?.error?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      parsed?.message ||
      parsed?.detail ||
      raw;
    return String(msg || `HTTP ${res.status}`).trim();
  } catch {
    return String(raw || `HTTP ${res.status}`).trim();
  }
}

function isModerationHttpFailure(status, errMsg) {
  if (status === 400 || status === 422 || status === 403 || status === 451) {
    return MODERATION_REFUSAL_RE.test(String(errMsg || ''));
  }
  return false;
}

function extractImageResultPayload(json) {
  if (!json || typeof json !== 'object') {
    return { base64Data: '', imageUrl: '', format: 'png' };
  }

  // Standard NanoGPT / OpenAI `data: [{ b64_json | url }]`
  const firstData = Array.isArray(json.data) ? json.data[0] : null;
  if (firstData && typeof firstData === 'object') {
    if (typeof firstData.b64_json === 'string' && firstData.b64_json.trim()) {
      const format = inferImageFormat(firstData.b64_json);
      return {
        base64Data: stripDataUrlPrefix(firstData.b64_json),
        imageUrl: '',
        format,
      };
    }
    if (typeof firstData.url === 'string' && firstData.url.trim()) {
      if (/^data:image\//i.test(firstData.url)) {
        return {
          base64Data: stripDataUrlPrefix(firstData.url),
          imageUrl: '',
          format: inferImageFormat(firstData.url),
        };
      }
      return {
        base64Data: '',
        imageUrl: firstData.url.trim(),
        format: inferImageFormat(firstData.url),
      };
    }
  }

  // TauriTavern / SillyTavern `/api/sd/nanogpt/generate` -> `{ image: "<base64>" }`
  if (typeof json.image === 'string' && json.image.trim()) {
    if (/^https?:\/\//i.test(json.image.trim())) {
      return { base64Data: '', imageUrl: json.image.trim(), format: 'png' };
    }
    const format = inferImageFormat(json.image);
    return {
      base64Data: stripDataUrlPrefix(json.image),
      imageUrl: '',
      format,
    };
  }

  if (Array.isArray(json.images) && typeof json.images[0] === 'string' && json.images[0].trim()) {
    const img0 = json.images[0].trim();
    if (/^https?:\/\//i.test(img0)) {
      return { base64Data: '', imageUrl: img0, format: 'png' };
    }
    return {
      base64Data: stripDataUrlPrefix(img0),
      imageUrl: '',
      format: inferImageFormat(img0),
    };
  }

  return { base64Data: '', imageUrl: '', format: 'png' };
}

/**
 * Generate a single NanoGPT image via either:
 * - Path B (`POST https://nano-gpt.com/api/v1/images` with `input_references`) when running a `[📸 Ref]`
 *   model with `useCardArtReference` ON (or `requiresReferenceImage`) and a device-local key; OR
 * - Path A (`POST /api/sd/nanogpt/generate`, with fallback to `POST https://nano-gpt.com/api/v1/images/generations`
 *   on 404 when a device-local key is saved).
 */
export async function generateSingleNanoGptImage({
  modelId,
  modelMeta = null,
  prompt,
  negativePrompt = '',
  resolutionSpec = null,
  steps = null,
  scale = null,
  useCardArtReference = false,
  refImageUrl = '',
  usageApiKey = '',
  context = null,
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const cleanModelId = String(modelId || modelMeta?.id || '').trim();
  if (!cleanModelId) {
    throw new Error('No NanoGPT image model selected.');
  }

  const meta = modelMeta || { id: cleanModelId };
  const rawPrompt = String(prompt || '').trim();
  if (!rawPrompt) {
    throw new Error('Image prompt is empty.');
  }

  const resSpec =
    resolutionSpec || snapResolutionForModel(meta, { preferredOrientation: 'portrait' });
  const defaults = getDefaultImageGenerationParams(cleanModelId, meta);
  const numSteps = Number.isFinite(steps) && steps > 0 ? steps : defaults.num_steps;
  const cfgScale = Number.isFinite(scale) && scale > 0 ? scale : defaults.scale;

  const cleanKey = String(usageApiKey || '').trim();
  const cleanRef = String(refImageUrl || '').trim();
  const supportsRef = Boolean(meta.supportsReferenceImage);
  const requiresRef = Boolean(meta.requiresReferenceImage);

  if (requiresRef && !cleanRef) {
    throw new Error(
      `${meta.name || cleanModelId} requires a Card Art reference image. Enable 🖼️ Use Card Art or pick a text-to-image model.`,
    );
  }
  if (requiresRef && !cleanKey) {
    throw new Error(
      `${meta.name || cleanModelId} requires direct reference upload — save your device-local NanoGPT API key in ⚡ Usage & Quota first.`,
    );
  }

  const wantsDirectRef = Boolean(
    cleanRef && cleanKey && ((useCardArtReference && supportsRef) || requiresRef),
  );

  // Apply Pony / Illustrious quality headers & default negatives on Text-to-Image checkpoints
  // so SDXL anime checkpoints lock onto high-aesthetic weights and obey the prompt.
  const modelLabel = `${cleanModelId} ${meta.name || ''}`;
  let decoratedPrompt = rawPrompt;
  let effectiveNegative = String(negativePrompt || '').trim();
  if (!wantsDirectRef) {
    if (/\bpony\b/i.test(modelLabel)) {
      if (!/\bscore_9\b/i.test(decoratedPrompt)) {
        decoratedPrompt = `score_9, score_8_up, score_7_up, ${decoratedPrompt}`;
      }
      if (!effectiveNegative) {
        effectiveNegative = 'score_4, score_5, score_6, lowres, bad anatomy, bad hands, extra digits';
      }
    } else if (/\b(?:illustrious|animagine|noob(?:ai)?|zuki\s+anime\s+ill|nova\s+anime\s+xl)\b/i.test(modelLabel)) {
      if (!/\b(?:masterpiece|best quality)\b/i.test(decoratedPrompt)) {
        decoratedPrompt = `masterpiece, best quality, very aesthetic, ${decoratedPrompt}`;
      }
      if (!effectiveNegative) {
        effectiveNegative = 'lowres, worst quality, low quality, bad anatomy, bad hands, extra digits';
      }
    }
  }

  const trimmedPrompt = trimPromptToModelLimit(decoratedPrompt, meta);

  const startedAt = Date.now();
  let json = null;

  if (wantsDirectRef) {
    const resolvedRef = await resolveImageUrlForNanoGpt(cleanRef, { fetchImpl, signal });
    const directPayload = {
      model: cleanModelId,
      prompt: trimmedPrompt,
      input_references: [resolvedRef],
      size: resSpec.wireValue || `${resSpec.width}x${resSpec.height}`,
      n: 1,
    };
    if (effectiveNegative) {
      directPayload.negative_prompt = effectiveNegative;
    }

    const res = await fetchImpl(NANOGPT_DIRECT_IMAGES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${cleanKey}`,
        'x-api-key': cleanKey,
      },
      body: JSON.stringify(directPayload),
      signal,
    });

    if (!res.ok) {
      const errMsg = await parseErrorResponse(res);
      if (isModerationHttpFailure(res.status, errMsg)) {
        recordImageFilterHit(cleanModelId, storage, errMsg);
        const err = new Error(`Filtered by model safety policy (${res.status}): ${errMsg}`);
        err.isModerationRefusal = true;
        throw err;
      }
      throw new Error(`NanoGPT Direct Image API HTTP ${res.status}: ${errMsg}`);
    }
    json = await res.json();
  } else {
    const freshCtx = getFreshContext(context);
    const headers = {
      'Content-Type': 'application/json',
      ...(typeof freshCtx?.getRequestHeaders === 'function' ? freshCtx.getRequestHeaders() : {}),
    };

    const sdPayload = {
      model: cleanModelId,
      prompt: trimmedPrompt,
      negative_prompt: effectiveNegative,
      num_steps: numSteps,
      scale: cfgScale,
      width: resSpec.width,
      height: resSpec.height,
      resolution: `${resSpec.width}x${resSpec.height}`,
      showExplicitContent: true,
      nImages: 1,
    };

    let res = await fetchImpl('/api/sd/nanogpt/generate', {
      method: 'POST',
      headers,
      body: JSON.stringify(sdPayload),
      signal,
    });

    // Fallback to OpenAI-compatible NanoGPT images endpoint if host lacks `/api/sd/nanogpt/generate`
    // (e.g. TauriTavern Android returns HTTP 501: "Cloud provider endpoints are not implemented in this build.")
    const proxyUnsupported = res.status === 404 || res.status === 405 || res.status === 501;
    if (proxyUnsupported && cleanKey) {
      const openAiPayload = {
        model: cleanModelId,
        prompt: trimmedPrompt,
        size: resSpec.wireValue || `${resSpec.width}x${resSpec.height}`,
        n: 1,
        response_format: 'b64_json',
      };
      if (effectiveNegative) {
        openAiPayload.negative_prompt = effectiveNegative;
      }
      res = await fetchImpl(NANOGPT_OPENAI_IMAGES_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${cleanKey}`,
          'x-api-key': cleanKey,
        },
        body: JSON.stringify(openAiPayload),
        signal,
      });
    } else if (proxyUnsupported && !cleanKey) {
      throw new Error(
        `This host does not implement /api/sd/nanogpt/generate (HTTP ${res.status}). Save your device-local NanoGPT API key in ⚡ Usage & Quota to generate images directly via NanoGPT.`,
      );
    }

    if (!res.ok) {
      const errMsg = await parseErrorResponse(res);
      if (isModerationHttpFailure(res.status, errMsg)) {
        recordImageFilterHit(cleanModelId, storage, errMsg);
        const err = new Error(`Filtered by model safety policy (${res.status}): ${errMsg}`);
        err.isModerationRefusal = true;
        throw err;
      }
      throw new Error(`Image generation failed (HTTP ${res.status}): ${errMsg}`);
    }
    json = await res.json();
  }

  const extracted = extractImageResultPayload(json);
  if (!extracted.base64Data && !extracted.imageUrl) {
    throw new Error(`No image returned by ${meta.name || cleanModelId}.`);
  }

  const tier = meta.tier === 'sub' ? 'sub' : 'payg';
  const paygEquivalentUsd =
    typeof resSpec?.priceUsd === 'number' && Number.isFinite(resSpec.priceUsd)
      ? resSpec.priceUsd
      : typeof meta.minPaygUsd === 'number' && Number.isFinite(meta.minPaygUsd)
        ? meta.minPaygUsd
        : 0;
  const billedUsd = tier === 'sub' ? 0 : paygEquivalentUsd;
  const subSavedUsd = tier === 'sub' ? paygEquivalentUsd : 0;

  return {
    modelId: cleanModelId,
    modelName: meta.name || cleanModelId,
    format: extracted.format || 'png',
    base64Data: extracted.base64Data,
    imageUrl: extracted.imageUrl,
    previewSrc: extracted.base64Data
      ? `data:image/${extracted.format || 'png'};base64,${extracted.base64Data}`
      : extracted.imageUrl,
    width: resSpec.width,
    height: resSpec.height,
    wireResolution: resSpec.wireValue || `${resSpec.width}x${resSpec.height}`,
    tier,
    billedUsd,
    paygEquivalentUsd,
    subSavedUsd,
    usedDirectReference: wantsDirectRef,
    promptUsed: trimmedPrompt,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Execute 2–4 NanoGPT image models in parallel with per-model resolution snapping,
 * mixed Path A (Text+Vision Sheet) & Path B (`input_references`) routing, and per-slot retry.
 */
export async function runParallelImageArena({
  modelIds,
  imageCatalogMap = new Map(),
  prompt,
  negativePrompt = '',
  preferredOrientation = 'portrait',
  selectedResolutions = {},
  useCardArtReference = false,
  refImageUrl = '',
  cardVisualSheet = '',
  promptAlreadyIncludesCardSheet = false,
  usageApiKey = '',
  context = null,
  targetChatId = null,
  targetMessageIndex = null,
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch,
  signal = null,
  onUpdate = null,
} = {}) {
  const uniqueIds = [...new Set((Array.isArray(modelIds) ? modelIds : []).filter(Boolean))].slice(0, 4);
  if (uniqueIds.length === 0) {
    throw new Error('Select at least 1 image model to run.');
  }

  const runId = `img-arena-${Date.now().toString(36)}`;
  const controllers = new Map();

  const slots = uniqueIds.map((modelId, idx) => {
    const meta = imageCatalogMap?.get?.(modelId) || { id: modelId };
    const resSpec = snapResolutionForModel(meta, {
      preferredWireValue: selectedResolutions?.[modelId] || null,
      preferredOrientation,
    });
    return {
      id: `img-slot-${idx}`,
      index: idx,
      modelId,
      modelName: meta.name || modelId,
      tier: meta.tier === 'sub' ? 'sub' : 'payg',
      moderationBadge: meta.moderationBadge || '',
      supportsReferenceImage: Boolean(meta.supportsReferenceImage),
      resolutionSpec: resSpec,
      status: 'running', // 'running' | 'done' | 'error'
      result: null,
      error: null,
      isModerationRefusal: false,
      attached: false,
    };
  });

  const runState = {
    id: runId,
    isArena: uniqueIds.length >= 2,
    prompt,
    negativePrompt,
    preferredOrientation,
    useCardArtReference: Boolean(useCardArtReference),
    refImageUrl: String(refImageUrl || ''),
    cardVisualSheet: String(cardVisualSheet || ''),
    promptAlreadyIncludesCardSheet: Boolean(promptAlreadyIncludesCardSheet),
    targetChatId,
    targetMessageIndex,
    startedAt: Date.now(),
    finishedAt: null,
    slots,
    abortAll() {
      for (const ctrl of controllers.values()) {
        try {
          ctrl.abort();
        } catch {
          // Ignore
        }
      }
      controllers.clear();
    },
    retrySlot: null,
  };

  if (signal) {
    signal.addEventListener('abort', () => runState.abortAll(), { once: true });
  }

  async function executeSlot(slot) {
    const ctrl = new AbortController();
    controllers.set(slot.id, ctrl);
    slot.status = 'running';
    slot.error = null;
    slot.isModerationRefusal = false;
    onUpdate?.(runState, { slot });

    try {
      const meta = imageCatalogMap?.get?.(slot.modelId) || { id: slot.modelId };
      const willUseDirectRef = Boolean(
        runState.refImageUrl &&
          String(usageApiKey || '').trim() &&
          ((runState.useCardArtReference && meta.supportsReferenceImage) ||
            meta.requiresReferenceImage),
      );
      const sheetSnippet = runState.cardVisualSheet.trim();
      const slotPrompt =
        !willUseDirectRef &&
        runState.useCardArtReference &&
        !runState.promptAlreadyIncludesCardSheet &&
        sheetSnippet &&
        !runState.prompt.toLowerCase().includes(sheetSnippet.slice(0, 28).toLowerCase())
          ? `${runState.prompt}. Visual reference: ${sheetSnippet}`
          : runState.prompt;
      const result = await generateSingleNanoGptImage({
        modelId: slot.modelId,
        modelMeta: meta,
        prompt: slotPrompt,
        negativePrompt: runState.negativePrompt,
        resolutionSpec: slot.resolutionSpec,
        useCardArtReference: runState.useCardArtReference,
        refImageUrl: runState.refImageUrl,
        usageApiKey,
        context,
        storage,
        fetchImpl,
        signal: ctrl.signal,
      });
      slot.status = 'done';
      slot.result = result;
      slot.error = null;
      onUpdate?.(runState, { slot, finishedSlot: slot });
      return result;
    } catch (err) {
      slot.status = 'error';
      slot.error = err?.name === 'AbortError' ? 'Cancelled' : err?.message || String(err);
      slot.isModerationRefusal = Boolean(err?.isModerationRefusal);
      onUpdate?.(runState, { slot, failedSlot: slot });
      return null;
    } finally {
      controllers.delete(slot.id);
    }
  }

  runState.retrySlot = async (slotId) => {
    const slot = runState.slots.find((s) => s.id === slotId);
    if (!slot) return null;
    const wakeToken = `${runId}-retry-${slotId}`;
    void sharedWakeLock.acquire(wakeToken);
    try {
      return await executeSlot(slot);
    } finally {
      void sharedWakeLock.release(wakeToken);
    }
  };

  void sharedWakeLock.acquire(runId);
  onUpdate?.(runState, { immediate: true });
  try {
    await Promise.allSettled(slots.map((slot) => executeSlot(slot)));
    runState.finishedAt = Date.now();
    onUpdate?.(runState, { immediate: true, completed: true });
    return runState;
  } finally {
    void sharedWakeLock.release(runId);
  }
}

async function persistSingleImageToServer({
  image,
  subFolder,
  fileName,
  context,
  saveBase64Impl = null,
  fetchImpl = globalThis.fetch,
}) {
  // If we only received a clean non-data URL (e.g. from direct API), keep it or download+upload
  if (!image.base64Data && image.imageUrl && !/^data:/i.test(image.imageUrl)) {
    return image.imageUrl;
  }

  const base64 = stripDataUrlPrefix(image.base64Data || image.imageUrl || '');
  const format = image.format || inferImageFormat(base64, 'png');
  if (!base64) {
    throw new Error('Generated image has no data to save.');
  }

  // 1. Prefer SillyTavern/TauriTavern native `saveBase64AsFile`
  let saver = saveBase64Impl;
  if (typeof saver !== 'function') {
    try {
      const utilsMod = await import('/scripts/utils.js');
      if (typeof utilsMod?.saveBase64AsFile === 'function') {
        saver = utilsMod.saveBase64AsFile;
      }
    } catch {
      saver = null;
    }
  }

  if (typeof saver === 'function') {
    try {
      const savedUrl = await saver(base64, subFolder, fileName, format);
      if (typeof savedUrl === 'string' && savedUrl.trim()) {
        return savedUrl.trim();
      }
    } catch {
      // Fall through to `/api/images/upload`
    }
  }

  // 2. Fallback: native SillyTavern `POST /api/images/upload`
  const headers = {
    'Content-Type': 'application/json',
    ...(typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : {}),
  };
  const res = await fetchImpl('/api/images/upload', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      image: base64,
      format,
      ch_name: subFolder,
      filename: fileName,
    }),
  });
  if (!res.ok) {
    const errMsg = await parseErrorResponse(res);
    throw new Error(`Failed to upload generated image (HTTP ${res.status}): ${errMsg}`);
  }
  const data = await res.json();
  const pathUrl = data?.path || data?.url || data?.imageUrl || '';
  if (!pathUrl) {
    throw new Error('/api/images/upload did not return a saved image path.');
  }
  return String(pathUrl).trim();
}

/**
 * ChatSurface-safe gallery media attachment:
 * - Guards against cross-chat leakage (`targetChatId`).
 * - Saves base64 to disk via `saveBase64AsFile` or `/api/images/upload` (never storing multi-MB base64 in chat).
 * - Appends onto `message.extra.media` (preserving all prior image swipes!) and updates `media_index`.
 * - Calls native `appendMediaToMessage(..., SCROLL_BEHAVIOR.KEEP)` (ZERO custom `#chat`/`#sheld` mutations)
 *   and awaits `context.saveChat()`.
 */
export async function attachGeneratedImagesToChatMessage({
  images,
  context,
  targetChatId = null,
  targetMessageIndex = null,
  doc = globalThis.document,
  saveBase64Impl = null,
  appendMediaImpl = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const freshCtx = getFreshContext(context);
  const list = (Array.isArray(images) ? images : [images]).filter(Boolean);
  if (list.length === 0) {
    return { attachedCount: 0, urls: [], messageIndex: -1 };
  }

  if (
    targetChatId !== null &&
    targetChatId !== undefined &&
    freshCtx?.chatId !== null &&
    freshCtx?.chatId !== undefined &&
    String(targetChatId) !== String(freshCtx.chatId)
  ) {
    throw new Error('Active chat changed since image generation started. Switch back before attaching.');
  }

  const chat = Array.isArray(freshCtx?.chat) ? freshCtx.chat : null;
  if (!chat || chat.length === 0) {
    throw new Error('No chat message available to attach image.');
  }

  let idx =
    Number.isInteger(targetMessageIndex) &&
    targetMessageIndex >= 0 &&
    targetMessageIndex < chat.length &&
    chat[targetMessageIndex] &&
    !chat[targetMessageIndex].is_system
      ? targetMessageIndex
      : -1;

  if (idx < 0) {
    const latestAssistant = findLatestAssistantMessage(chat, { minSwipes: 1 });
    idx = latestAssistant
      ? latestAssistant.index
      : chat.reduce((acc, m, i) => (m && !m.is_system ? i : acc), -1);
  }

  if (idx < 0 || !chat[idx]) {
    throw new Error('No assistant or scene message found to attach image.');
  }

  const msg = chat[idx];
  const subFolder = String(freshCtx?.name2 || msg.name || 'NanoArena')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 48) || 'NanoArena';

  const savedUrls = [];
  if (!msg.extra || typeof msg.extra !== 'object') {
    msg.extra = {};
  }
  if (!Array.isArray(msg.extra.media)) {
    msg.extra.media = [];
  }
  msg.extra.media_display = msg.extra.media_display || 'gallery';

  const stamp = Date.now().toString(36);
  for (let i = 0; i < list.length; i++) {
    const img = list[i];
    const safeModel = String(img.modelId || 'image')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 32);
    const fileName = `nanoarena_${safeModel}_${stamp}_${i}`;
    const url = await persistSingleImageToServer({
      image: img,
      subFolder,
      fileName,
      context: freshCtx,
      saveBase64Impl,
      fetchImpl,
    });
    savedUrls.push(url);
    msg.extra.media.push({
      url,
      type: 'image',
      title: img.promptUsed || img.modelName || 'NanoGPT Image',
      source: 'generated',
      nanogpt_model: img.modelId || '',
    });
    msg.extra.media_index = msg.extra.media.length - 1;
  }

  // Trigger native SillyTavern media gallery update without custom `#chat` mutations
  const allMesEls = doc?.querySelectorAll?.('#chat .mes') || [];
  const mesEl =
    doc?.querySelector?.(`#chat .mes[mesid="${idx}"]`) ||
    allMesEls[idx] ||
    (idx === chat.length - 1 && allMesEls.length > 0 ? allMesEls[allMesEls.length - 1] : null);

  if (typeof appendMediaImpl === 'function') {
    try {
      await appendMediaImpl(msg, mesEl);
    } catch {
      // Ignore host DOM render quirks in headless environments
    }
  } else if (mesEl) {
    try {
      const scriptMod = await import('/script.js');
      if (typeof scriptMod?.appendMediaToMessage === 'function') {
        scriptMod.appendMediaToMessage(msg, mesEl, scriptMod.SCROLL_BEHAVIOR?.KEEP);
      }
    } catch {
      // Not fatal in mock hosts without /script.js
    }
  }

  if (typeof freshCtx?.saveChat === 'function') {
    await freshCtx.saveChat();
  }

  return {
    attachedCount: savedUrls.length,
    urls: savedUrls,
    messageIndex: idx,
  };
}

/**
 * Inspect `usageTracker.getSummary()` to check whether live `dailyImages` quota is exhausted (`0` left).
 */
export function getDailyImagesQuotaStatus(usageSummary) {
  const buckets = Array.isArray(usageSummary?.account?.buckets) ? usageSummary.account.buckets : [];
  const bucket = buckets.find((b) => b && b.key === 'dailyImages') || null;
  if (!bucket || bucket.degraded || bucket.remaining === null || bucket.remaining === undefined) {
    return { known: false, exhausted: false, remaining: null, limit: bucket?.limit ?? null };
  }
  const rem = Number(bucket.remaining);
  return {
    known: Number.isFinite(rem),
    exhausted: Number.isFinite(rem) && rem <= 0,
    remaining: Number.isFinite(rem) ? rem : null,
    limit: bucket.limit ?? null,
  };
}

/**
 * Session-scoped `Auto`-Illustrate coordinator (always defaults OFF on page load).
 * - Always generates strictly 1 image with `settings.imageStudio.activeModelId` (never 4-model Arena).
 * - Deduplicates by `chatId + messageIndex + swipe_id`.
 * - Skips `greeting_chapter` and uncommitted Text Arena streams; runs once after Text Arena commit.
 * - Guards against PAYG silent billing and pauses automatically when `dailyImages.remaining === 0`.
 */
export function createAutoIllustrateCoordinator({
  getState,
  getImageState,
  usageTracker,
  onStateChanged = null,
  onToast = null,
  fetchImpl = (...args) => globalThis.fetch(...args),
  storage = globalThis.localStorage,
  doc = globalThis.document,
  saveBase64Impl = null,
  appendMediaImpl = null,
} = {}) {
  let enabled = false;
  let isGenerating = false;
  const seenKeys = new Set();

  function buildMsgKey(chatId, idx, msg) {
    const swipeId = Number.isInteger(msg?.swipe_id) ? msg.swipe_id : 0;
    const len = typeof msg?.mes === 'string' ? msg.mes.length : 0;
    return `${String(chatId ?? '__default__')}::${idx}::${swipeId}::${len}`;
  }

  function seedExistingChat(context) {
    const freshCtx = getFreshContext(context);
    const chat = Array.isArray(freshCtx?.chat) ? freshCtx.chat : [];
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i];
      if (m && !m.is_user && !m.is_system) {
        seenKeys.add(buildMsgKey(freshCtx.chatId, i, m));
      }
    }
  }

  function setEnabled(nextEnabled, { confirmPayg = false, confirmFn = null } = {}) {
    if (!nextEnabled) {
      enabled = false;
      onStateChanged?.();
      return { enabled: false, reason: 'disabled' };
    }

    const { settings } = getState();
    const { imageCatalogMap } = getImageState();
    const activeModelId = settings?.imageStudio?.activeModelId || 'z-image-turbo';
    const meta = imageCatalogMap?.get?.(activeModelId) || null;
    const isSub = !meta || meta.tier === 'sub';

    if (isSub) {
      const quota = getDailyImagesQuotaStatus(usageTracker?.getSummary?.());
      if (quota.exhausted) {
        enabled = false;
        onToast?.(
          '⚠️ Daily Sub images exhausted (0 remaining) — Auto-Illustrate paused to prevent PAYG billing.',
        );
        onStateChanged?.();
        return { enabled: false, reason: 'daily_images_exhausted' };
      }
    } else if (!confirmPayg) {
      const snapped = snapResolutionForModel(meta, {
        preferredWireValue: settings?.imageStudio?.selectedResolutions?.[activeModelId] || null,
        preferredOrientation: settings?.imageStudio?.preferredOrientation || 'portrait',
      });
      const priceText =
        typeof snapped?.priceUsd === 'number' ? `$${snapped.priceUsd.toFixed(4)}/img` : 'PAYG rates';
      const promptMsg = `Enable Auto-Illustrate using PAYG model "${meta.name || activeModelId}" (${priceText} per reply)?`;
      const accepted = typeof confirmFn === 'function' ? Boolean(confirmFn(promptMsg)) : false;
      if (!accepted) {
        enabled = false;
        onStateChanged?.();
        return { enabled: false, reason: 'payg_confirmation_required', priceUsd: snapped?.priceUsd ?? null };
      }
    }

    enabled = true;
    seedExistingChat(getState()?.context);
    onStateChanged?.();
    return { enabled: true, reason: 'enabled' };
  }

  async function maybeIllustrateMessage({ messageIndex = null, source = 'single' } = {}) {
    if (!enabled) return { skipped: true, reason: 'disabled' };

    const mainState = getState();
    const freshCtx = getFreshContext(mainState?.context);
    const chat = Array.isArray(freshCtx?.chat) ? freshCtx.chat : [];
    if (chat.length === 0) return { skipped: true, reason: 'empty_chat' };

    // Never fire during an uncommitted Text Arena run on raw single-message events
    if (source === 'single' && mainState?.activeArenaRun) {
      return { skipped: true, reason: 'uncommitted_text_arena' };
    }

    let idx = Number.isInteger(messageIndex) ? messageIndex : -1;
    if (idx < 0 || idx >= chat.length) {
      const latest = findLatestAssistantMessage(chat, { minSwipes: 1 });
      idx = latest ? latest.index : -1;
    }
    if (idx < 0 || idx >= chat.length) return { skipped: true, reason: 'no_assistant_message' };

    const msg = chat[idx];
    if (!msg || msg.is_user || msg.is_system) {
      return { skipped: true, reason: 'not_assistant_message' };
    }
    if (typeof msg.mes !== 'string' || !msg.mes.trim()) {
      return { skipped: true, reason: 'empty_message' };
    }

    const activeSwipeExtra =
      Array.isArray(msg.swipe_info) && Number.isInteger(msg.swipe_id)
        ? msg.swipe_info[msg.swipe_id]?.extra || null
        : null;

    if (
      msg?.extra?.api === 'greeting_chapter' ||
      activeSwipeExtra?.api === 'greeting_chapter'
    ) {
      seenKeys.add(buildMsgKey(freshCtx.chatId, idx, msg));
      return { skipped: true, reason: 'greeting_chapter' };
    }

    if (
      source === 'single' &&
      (msg?.extra?.arena ||
        msg?.extra?.stitched ||
        activeSwipeExtra?.arena ||
        activeSwipeExtra?.stitched)
    ) {
      return { skipped: true, reason: 'handled_by_arena_commit' };
    }

    const dedupKey = buildMsgKey(freshCtx.chatId, idx, msg);
    if (seenKeys.has(dedupKey)) {
      return { skipped: true, reason: 'duplicate' };
    }
    seenKeys.add(dedupKey);
    if (seenKeys.size > 400) {
      const first = seenKeys.values().next().value;
      if (first !== undefined) seenKeys.delete(first);
    }

    const settings = mainState?.settings;
    const imgSettings = settings?.imageStudio || {};
    const { imageCatalogMap, selectedRefImageUrl } = getImageState();
    const activeModelId = imgSettings.activeModelId || 'z-image-turbo';
    const meta = imageCatalogMap?.get?.(activeModelId) || { id: activeModelId, tier: 'sub' };

    if (meta.tier === 'sub') {
      const quota = getDailyImagesQuotaStatus(usageTracker?.getSummary?.());
      if (quota.exhausted) {
        enabled = false;
        onToast?.(
          '⚠️ Daily Sub images exhausted (0 remaining) — Auto-Illustrate paused to prevent PAYG charges.',
        );
        onStateChanged?.();
        return { skipped: true, reason: 'daily_images_exhausted' };
      }
    }

    if (isGenerating) {
      return { skipped: true, reason: 'busy' };
    }

    isGenerating = true;
    const lockedChatId = freshCtx.chatId ?? null;
    try {
      const useCardArt = imgSettings.useCardArtReference !== false;
      const discoveredRefs = useCardArt ? discoverCharacterReferenceImages(freshCtx) : [];
      const refUrl =
        useCardArt
          ? selectedRefImageUrl || discoveredRefs[0]?.url || ''
          : '';

      let cardVisualSheet = '';
      if (useCardArt && refUrl) {
        const sheetRes = await extractOrGetCachedCardVisualSheet({
          context: freshCtx,
          refImageUrl: refUrl,
          catalogModels: mainState?.catalogModels || [],
          openaiMod: mainState?.openaiMod || null,
          storage,
          fetchImpl,
        });
        cardVisualSheet = sheetRes.sheetText || '';
      }

      const drafted = await buildImageScenePrompt({
        context: freshCtx,
        catalogModels: mainState?.catalogModels || [],
        settings,
        openaiMod: mainState?.openaiMod || null,
        stylePreset: imgSettings.stylePreset || 'match_card',
        cardVisualSheet,
        useSubHelper: true,
        targetMessageIndex: idx,
        fetchImpl,
      });

      const resSpec = snapResolutionForModel(meta, {
        preferredWireValue: imgSettings.selectedResolutions?.[activeModelId] || null,
        preferredOrientation: imgSettings.preferredOrientation || 'portrait',
      });

      const generated = await generateSingleNanoGptImage({
        modelId: activeModelId,
        modelMeta: meta,
        prompt: drafted.prompt,
        resolutionSpec: resSpec,
        useCardArtReference: useCardArt,
        refImageUrl: refUrl,
        usageApiKey: usageTracker?.getApiKey?.() || '',
        context: freshCtx,
        storage,
        fetchImpl,
      });

      usageTracker?.recordImageGeneration?.({
        models: [generated.modelId],
        imageCount: 1,
        billedUsd: generated.billedUsd,
        paygEquivalentUsd: generated.paygEquivalentUsd,
        subSavedUsd: generated.subSavedUsd,
        isArena: false,
      });
      void usageTracker?.refreshAccountUsage?.({ force: false });

      const attached = await attachGeneratedImagesToChatMessage({
        images: [generated],
        context: getFreshContext(mainState?.context),
        targetChatId: lockedChatId,
        targetMessageIndex: idx,
        doc,
        saveBase64Impl,
        appendMediaImpl,
        fetchImpl,
      });

      onToast?.(`🎨 Auto-illustrated reply with ${generated.modelName}.`);
      return {
        skipped: false,
        generated,
        attached,
      };
    } catch (err) {
      onToast?.(`🎨 Auto-Illustrate skipped: ${err?.message || err}`);
      return { skipped: true, reason: 'error', error: err?.message || String(err) };
    } finally {
      isGenerating = false;
      onStateChanged?.();
    }
  }

  return {
    isEnabled: () => enabled,
    isGenerating: () => isGenerating,
    setEnabled,
    seedExistingChat,
    maybeIllustrateMessage,
  };
}
