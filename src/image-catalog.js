import {
  CATALOG_CACHE_TTL_MS,
  IMAGE_CATALOG_CACHE_KEY,
  IMAGE_FILTER_HITS_KEY,
  NANOGPT_IMAGE_MODELS_URL,
  NANOGPT_SUB_IMAGE_URL,
} from './constants.js';
import { deriveDisplayName } from './catalog.js';

const IMAGE_CATALOG_CACHE_VERSION = 2;

const UTILITY_NON_GEN_RE =
  /(?:^|[\/\-_.:])(upscale|upscaler|rmbg|remove-?bg|background-?remov(?:al|er)?|remove-?text|birefnet|sam-?[23]|sam[23]|segment(?:er|ation)?|depth-?pro|depth-?anything|marigold|denoise|denoiser|super-?focus|restore|restoration|layer-?decomposition|image-?to-?material|image-?sr|super-?res(?:olution)?|cropper|matting|remove-?watermark|dewatermark|ocr|captioner|vectoriz(?:e|er)|coloriz(?:e|er))(?:$|[\/\-_.:0-9])/i;

const UTILITY_TAG_SET = new Set([
  'upscale',
  'upscaler',
  'background-removal',
  'rmbg',
  'segmentation',
  'depth',
  'denoise',
  'restore',
  'restoration',
  'matting',
  'ocr',
  'super-resolution',
  'crop',
]);

const CREATIVE_REF_MODEL_RE =
  /(?:flux-?pulid|pulid|ideogram-?character|flux-?kontext|qwen-?edit|flux-?3(?:\.\d+)?|gpt-?image|seedream|nano-?banana|instant-?id|(?:^|[\/\-_])edit(?:$|[\/\-_]))/i;

const CLASSIC_IMG2IMG_ONLY_RE =
  /(?:^|[\/\-_.:])(pony|illustrious|sdxl|animagine|aniflatmix|juggernaut|realvis|pixelwave|atomix|cyberrealistic|crystal-?clear|hassaku|artiwaifu|miusmius|stable-?diffusion|custom-?civitai|z-?image-?base|z-?image-?turbo-?image-?to-?image|flux-?dev-?image-?to-?image|flux-?lora\/inpainting)(?:$|[\/\-_.:0-9])|^persona:/i;

const REQUIRES_REF_MODEL_RE =
  /(?:flux-?pulid|pulid|ideogram-?character|qwen-?edit|image-to-image|img2img|instant-?id|face-?swap)/i;

const UNCENSORED_RE =
  /(?:^|[\/\-_.:])(chroma|uncensored|lustify|anima|morgana|illustrious|noob(?:ai)?|pony(?:diffusion)?|wai-?nsfw|hassaku|nsfw)(?:$|[\/\-_.:0-9])/i;

const STRICT_MODEL_RE =
  /^(?:openai\/|google\/|bria\/|ideogram(?:\/|-ai\/)|recraft(?:\/|-)|bytedance\/|kling(?:\/|-)|kwaivgi\/|luma(?:\/|-))|(?:^|[\/\-_.:])(gpt-?image|dall-?e|dalle|imagen|nano-?banana|bria|ideogram|recraft|seedream|kling|kwaivgi|luma|midjourney|firefly)(?:$|[\/\-_.:0-9])/i;

const STRICT_OWNERS = new Set([
  'openai',
  'google',
  'bria',
  'ideogram',
  'recraft',
  'bytedance',
  'kling',
  'kwaivgi',
  'luma',
]);

const NAMED_RESOLUTIONS = Object.freeze({
  auto: { width: 1024, height: 1024, orientation: 'square', shortLabel: 'Auto' },
  '1k': { width: 1024, height: 1024, orientation: 'square', shortLabel: '1K Square' },
  '2k': { width: 2048, height: 2048, orientation: 'square', shortLabel: '2K Square' },
  '4k': { width: 4096, height: 4096, orientation: 'square', shortLabel: '4K Square' },
  square: { width: 1024, height: 1024, orientation: 'square', shortLabel: 'Square' },
  square_hd: { width: 1024, height: 1024, orientation: 'square', shortLabel: 'Square HD' },
  portrait: { width: 768, height: 1024, orientation: 'portrait', shortLabel: 'Portrait' },
  portrait_4_3: { width: 768, height: 1024, orientation: 'portrait', shortLabel: 'Portrait 3:4' },
  portrait_3_4: { width: 768, height: 1024, orientation: 'portrait', shortLabel: 'Portrait 3:4' },
  portrait_16_9: { width: 576, height: 1024, orientation: 'portrait', shortLabel: 'Portrait 9:16' },
  portrait_9_16: { width: 576, height: 1024, orientation: 'portrait', shortLabel: 'Portrait 9:16' },
  landscape: { width: 1024, height: 768, orientation: 'landscape', shortLabel: 'Landscape' },
  landscape_4_3: { width: 1024, height: 768, orientation: 'landscape', shortLabel: 'Landscape 4:3' },
  landscape_16_9: { width: 1024, height: 576, orientation: 'landscape', shortLabel: 'Landscape 16:9' },
});

const RATIO_RESOLUTIONS = Object.freeze({
  '1:1': { width: 1024, height: 1024, orientation: 'square' },
  '2:3': { width: 768, height: 1152, orientation: 'portrait' },
  '3:4': { width: 768, height: 1024, orientation: 'portrait' },
  '4:5': { width: 832, height: 1040, orientation: 'portrait' },
  '9:16': { width: 576, height: 1024, orientation: 'portrait' },
  '3:2': { width: 1152, height: 768, orientation: 'landscape' },
  '4:3': { width: 1024, height: 768, orientation: 'landscape' },
  '5:4': { width: 1040, height: 832, orientation: 'landscape' },
  '16:9': { width: 1024, height: 576, orientation: 'landscape' },
});

function toFinitePrice(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

export function formatImagePriceUsd(priceUsd) {
  const n = toFinitePrice(priceUsd);
  if (n === null) return null;
  if (n === 0) return '$0';
  if (n >= 0.1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${Number(n.toFixed(4))}`;
  return `$${Number(n.toFixed(5))}`;
}

export function formatImagePriceBadge(priceUsd, tier) {
  if (tier === 'sub') {
    return {
      label: '🟢 SUB · $0',
      tone: 'sub',
    };
  }
  const n = toFinitePrice(priceUsd);
  if (n === null) {
    return {
      label: '🟡 PAYG',
      tone: 'payg',
    };
  }
  const formatted = formatImagePriceUsd(n);
  if (n >= 0.1) {
    return {
      label: `🔴 ${formatted}/img`,
      tone: 'expensive',
    };
  }
  return {
    label: `🟡 ${formatted}/img`,
    tone: 'payg',
  };
}

/**
 * Read device-local runtime moderation refusal history (`sna_image_filter_hits_v1`).
 */
export function readImageFilterHits(storage = globalThis.localStorage) {
  try {
    if (!storage) return {};
    const raw = storage.getItem(IMAGE_FILTER_HITS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Record a runtime HTTP 400/422 moderation refusal for `modelId` in device-local storage.
 */
export function recordImageFilterHit(
  modelId,
  storage = globalThis.localStorage,
  reason = 'Content moderation refusal',
) {
  const cleanId = String(modelId || '').trim();
  if (!cleanId) return null;
  const map = readImageFilterHits(storage);
  const prev = map[cleanId] && typeof map[cleanId] === 'object' ? map[cleanId] : {};
  const next = {
    count: (Number.isFinite(prev.count) ? prev.count : 0) + 1,
    lastHitAt: Date.now(),
    reason: String(reason || '').slice(0, 180),
  };
  map[cleanId] = next;
  try {
    storage?.setItem?.(IMAGE_FILTER_HITS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
  return next;
}

/**
 * Detect whether a NanoGPT image model is a non-generative utility endpoint
 * (upscalers, background/text removers, segmenters, depth/matte/denoise tools)
 * that should be hidden from the creative Image Studio catalog.
 */
export function isUtilityNonGenImageModel(rawModel) {
  if (!rawModel || typeof rawModel !== 'object') return true;
  const id = String(rawModel.id || '').trim();
  if (!id) return true;
  const name = String(rawModel.name || '');
  const tags = Array.isArray(rawModel.tags)
    ? rawModel.tags.map((t) => String(t || '').toLowerCase().trim())
    : [];

  if (UTILITY_NON_GEN_RE.test(id) || UTILITY_NON_GEN_RE.test(name)) {
    return true;
  }

  if (tags.some((t) => UTILITY_TAG_SET.has(t))) {
    return true;
  }

  if (rawModel.supported_parameters?.prompt_length?.status === 'not_applicable') {
    return true;
  }

  const rawRes = rawModel.supported_parameters?.resolutions;
  if (
    Array.isArray(rawRes) &&
    rawRes.length > 0 &&
    rawRes.every((r) => /^(?:scale|factor|original|custom)$/i.test(String(r || '').trim()))
  ) {
    return true;
  }

  // Hide pure `image->image` utility transforms unless explicitly a creative reference model
  const modality = String(rawModel.architecture?.modality || '').toLowerCase().trim();
  const inMods = Array.isArray(rawModel.architecture?.input_modalities)
    ? rawModel.architecture.input_modalities.map((m) => String(m || '').toLowerCase())
    : [];
  const isPureImageOnlyInput =
    modality === 'image->image' ||
    (inMods.length > 0 && inMods.includes('image') && !inMods.includes('text'));
  if (isPureImageOnlyInput && !CREATIVE_REF_MODEL_RE.test(id)) {
    return true;
  }

  return false;
}

/**
 * Detect whether a model supports optional or required visual reference input (`📸 Ref`).
 */
export function detectReferenceCapability(rawModel) {
  if (!rawModel || typeof rawModel !== 'object') {
    return { supportsReferenceImage: false, requiresReferenceImage: false };
  }
  const id = String(rawModel.id || '').trim();
  const name = String(rawModel.name || '').trim();
  const tags = Array.isArray(rawModel.tags)
    ? rawModel.tags.map((t) => String(t || '').toLowerCase().trim())
    : [];
  const modality = String(rawModel.architecture?.modality || '').toLowerCase().trim();
  const maxInputImages = Number(rawModel.supported_parameters?.max_input_images || 0);

  // Classic SDXL / Pony / Illustrious checkpoints expose a single `seedImage` for old-school
  // pixel-denoising `img2img` (which traces the card portrait pose 1:1 instead of generating
  // a new scene). Route them through Path A ($0 Vision Sheet + Text-to-Image) instead!
  const isClassicImg2ImgOnly =
    (CLASSIC_IMG2IMG_ONLY_RE.test(id) || CLASSIC_IMG2IMG_ONLY_RE.test(name)) &&
    !CREATIVE_REF_MODEL_RE.test(id) &&
    !CREATIVE_REF_MODEL_RE.test(name);

  const supportsReferenceImage = Boolean(
    !isClassicImg2ImgOnly &&
      (maxInputImages >= 2 ||
        CREATIVE_REF_MODEL_RE.test(id) ||
        CREATIVE_REF_MODEL_RE.test(name) ||
        modality === 'image->image'),
  );

  if (!supportsReferenceImage) {
    return { supportsReferenceImage: false, requiresReferenceImage: false };
  }

  const hasTextToImageTag = tags.includes('text-to-image');
  const hasOnlyEditOrI2ITag =
    !hasTextToImageTag && (tags.includes('image-to-image') || tags.includes('image-edit'));
  const requiresReferenceImage = Boolean(
    modality === 'image->image' ||
      REQUIRES_REF_MODEL_RE.test(id) ||
      hasOnlyEditOrI2ITag,
  );

  return {
    supportsReferenceImage,
    requiresReferenceImage,
  };
}

/**
 * Classify a NanoGPT image model into 3 moderation tiers (`uncensored` | `permissive` | `strict`)
 * plus device-local `⚠️ Filtered once` runtime learning.
 */
export function classifyImageModerationTier(rawModel, filterHitsMap = null) {
  const id = String(rawModel?.id || '').trim();
  const name = String(rawModel?.name || '');
  const desc = String(rawModel?.description || '');
  const owner = String(rawModel?.owned_by || '').toLowerCase().trim();
  const tags = Array.isArray(rawModel?.tags)
    ? rawModel.tags.map((t) => String(t || '').toLowerCase().trim())
    : [];

  let hit = null;
  if (filterHitsMap instanceof Map) {
    hit = filterHitsMap.get(id);
  } else if (filterHitsMap && typeof filterHitsMap === 'object') {
    hit = filterHitsMap[id];
  }
  const filteredOnce = Boolean(
    hit === true ||
      (typeof hit === 'number' && hit > 0) ||
      (hit && typeof hit === 'object' && Number(hit.count) > 0),
  );

  let tier = 'permissive';
  if (
    rawModel?.capabilities?.nsfw === true ||
    tags.includes('nsfw') ||
    tags.includes('uncensored') ||
    UNCENSORED_RE.test(id) ||
    UNCENSORED_RE.test(name) ||
    /\buncensored\b/i.test(desc)
  ) {
    tier = 'uncensored';
  } else if (STRICT_OWNERS.has(owner) || STRICT_MODEL_RE.test(id) || STRICT_MODEL_RE.test(name)) {
    tier = 'strict';
  } else {
    tier = 'permissive';
  }

  const baseLabel =
    tier === 'uncensored'
      ? '🔓 Uncensored'
      : tier === 'strict'
        ? '🔒 Strict'
        : '🟠 Permissive';

  return {
    tier,
    baseLabel,
    badgeLabel: filteredOnce ? `${baseLabel} · ⚠️ Filtered once` : baseLabel,
    filteredOnce,
  };
}

function lookupPriceForResolution(wireValue, pricingObj) {
  if (!pricingObj || typeof pricingObj !== 'object') return null;
  const perImage = pricingObj.per_image;
  if (perImage && typeof perImage === 'object') {
    const key = String(wireValue || '').trim();
    if (key in perImage) {
      const exact = toFinitePrice(perImage[key]);
      if (exact !== null) return exact;
    }
    const lowerKey = key.toLowerCase();
    for (const [k, v] of Object.entries(perImage)) {
      if (k.toLowerCase() === lowerKey) {
        const p = toFinitePrice(v);
        if (p !== null) return p;
      }
    }
    // Check alternate delimiter (`*` <-> `x`)
    if (key.includes('*')) {
      const alt = key.replace('*', 'x');
      if (alt in perImage) {
        const p = toFinitePrice(perImage[alt]);
        if (p !== null) return p;
      }
    } else if (key.includes('x')) {
      const alt = key.replace('x', '*');
      if (alt in perImage) {
        const p = toFinitePrice(perImage[alt]);
        if (p !== null) return p;
      }
    }
    if ('auto' in perImage) {
      const p = toFinitePrice(perImage.auto);
      if (p !== null) return p;
    }
    const values = Object.values(perImage)
      .map(toFinitePrice)
      .filter((v) => v !== null);
    if (values.length > 0) {
      return Math.min(...values);
    }
  }
  const startingAt = toFinitePrice(pricingObj.starting_at ?? pricingObj.request);
  return startingAt;
}

function orientationTitle(orientation) {
  if (orientation === 'portrait') return 'Portrait';
  if (orientation === 'landscape') return 'Landscape';
  return 'Square';
}

/**
 * Parse a single resolution token (`"1024*1024"`, `"1024x1536"`, `"auto"`, `"1k"`, `"portrait_4_3"`, etc.)
 * into normalized integer `{ width, height, wireValue, orientation, label, priceUsd }`.
 */
export function parseResolutionOption(wireValue, pricingObj = null) {
  const raw = String(wireValue ?? '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const priceUsd = lookupPriceForResolution(raw, pricingObj);

  // Explicit numeric W*H or WxH
  const dimMatch = raw.match(/^(\d{2,5})\s*[*xX×]\s*(\d{2,5})$/);
  if (dimMatch) {
    const width = Number(dimMatch[1]);
    const height = Number(dimMatch[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 64 || height < 64) {
      return null;
    }
    const orientation =
      height > width ? 'portrait' : width > height ? 'landscape' : 'square';
    return {
      wireValue: raw,
      width,
      height,
      orientation,
      isAuto: false,
      label: `${orientationTitle(orientation)} · ${width}×${height}`,
      priceUsd,
    };
  }

  // Named presets (`auto`, `1k`, `2k`, `4k`, `square_hd`, `portrait_4_3`, ...)
  if (lower in NAMED_RESOLUTIONS) {
    const spec = NAMED_RESOLUTIONS[lower];
    return {
      wireValue: raw,
      width: spec.width,
      height: spec.height,
      orientation: spec.orientation,
      isAuto: lower === 'auto',
      label: `${spec.shortLabel} (${spec.width}×${spec.height})`,
      priceUsd,
    };
  }

  // Aspect ratios (`2:3`, `16:9`, etc.)
  if (lower in RATIO_RESOLUTIONS) {
    const spec = RATIO_RESOLUTIONS[lower];
    return {
      wireValue: raw,
      width: spec.width,
      height: spec.height,
      orientation: spec.orientation,
      isAuto: false,
      label: `${orientationTitle(spec.orientation)} ${raw} (${spec.width}×${spec.height})`,
      priceUsd,
    };
  }

  return null;
}

/**
 * Extract valid, deduplicated per-model resolutions strictly from `supported_parameters.resolutions`
 * (falling back to `pricing.per_image` keys, else `['1024x1024']`).
 */
export function parseModelResolutions(rawModel) {
  const pricing = rawModel?.pricing || null;
  const supported = Array.isArray(rawModel?.supported_parameters?.resolutions)
    ? rawModel.supported_parameters.resolutions
    : [];
  const priceKeys =
    pricing?.per_image && typeof pricing.per_image === 'object'
      ? Object.keys(pricing.per_image)
      : [];

  const sourceList = supported.length > 0 ? supported : priceKeys;
  const parsed = [];
  const seenWire = new Set();
  const seenDimWhenPriceFallback = new Set();
  const usingPriceFallback = supported.length === 0;

  for (const token of sourceList) {
    const opt = parseResolutionOption(token, pricing);
    if (!opt) continue;
    const wireKey = opt.wireValue.toLowerCase();
    if (seenWire.has(wireKey)) continue;

    // When falling back to pricing.per_image keys (which often list both `*` and `x`),
    // deduplicate identical pixel dimensions cleanly.
    if (usingPriceFallback && !opt.isAuto) {
      const dimKey = `${opt.width}x${opt.height}`;
      if (seenDimWhenPriceFallback.has(dimKey)) continue;
      seenDimWhenPriceFallback.add(dimKey);
    }

    seenWire.add(wireKey);
    parsed.push(opt);
  }

  if (parsed.length === 0) {
    const fallbackPrice = lookupPriceForResolution('1024x1024', pricing);
    return [
      {
        wireValue: '1024x1024',
        width: 1024,
        height: 1024,
        orientation: 'square',
        isAuto: false,
        label: 'Square · 1024×1024',
        priceUsd: fallbackPrice,
      },
    ];
  }

  return parsed;
}

function scoreResolutionCandidate(opt) {
  const geomMean = Math.sqrt(opt.width * opt.height);
  // Target crisp ~1024-1250px generation sweet spot (penalize tiny 256/512 or huge 4096)
  let penalty = Math.abs(geomMean - 1080);
  if (opt.width < 600 || opt.height < 600) penalty += 900;
  if (opt.width > 2200 || opt.height > 2200) penalty += 700;
  if (opt.isAuto) penalty += 250;
  return penalty;
}

/**
 * Error-proof per-model resolution snapper: guarantees every outbound request uses a valid
 * resolution declared by `modelMeta`, matching `preferredWireValue` or snapping cleanly to
 * the closest valid resolution for `preferredOrientation`.
 */
export function snapResolutionForModel(
  modelMeta,
  { preferredWireValue = null, preferredOrientation = 'portrait' } = {},
) {
  const options =
    Array.isArray(modelMeta?.resolutions) && modelMeta.resolutions.length > 0
      ? modelMeta.resolutions
      : parseModelResolutions(modelMeta);

  if (preferredWireValue) {
    const prefStr = String(preferredWireValue).trim().toLowerCase();
    const exact = options.find((o) => o.wireValue.toLowerCase() === prefStr);
    if (exact) return exact;

    const parsedPref = parseResolutionOption(preferredWireValue, null);
    if (parsedPref && !parsedPref.isAuto) {
      const sameDims = options.find(
        (o) => !o.isAuto && o.width === parsedPref.width && o.height === parsedPref.height,
      );
      if (sameDims) return sameDims;
    }
  }

  const targetOrientation = ['portrait', 'square', 'landscape'].includes(preferredOrientation)
    ? preferredOrientation
    : 'portrait';

  const matchingOrientation = options.filter((o) => o.orientation === targetOrientation);
  if (matchingOrientation.length > 0) {
    const explicit = matchingOrientation.filter((o) => !o.isAuto);
    const pool = explicit.length > 0 ? explicit : matchingOrientation;
    return [...pool].sort((a, b) => scoreResolutionCandidate(a) - scoreResolutionCandidate(b))[0];
  }

  // Fallback: prefer square / auto closest to 1024×1024
  const squarePool = options.filter((o) => o.orientation === 'square');
  if (squarePool.length > 0) {
    return [...squarePool].sort((a, b) => scoreResolutionCandidate(a) - scoreResolutionCandidate(b))[0];
  }

  return [...options].sort((a, b) => scoreResolutionCandidate(a) - scoreResolutionCandidate(b))[0];
}

/**
 * Trim an outbound image prompt to the model's `max_prompt_characters` limit on clean
 * sentence or clause boundaries so models like `z-image-turbo` (1200 chars) never HTTP 400.
 */
export function trimPromptToModelLimit(prompt, modelMeta) {
  const cleaned = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  const maxChars = Number(
    modelMeta?.maxPromptCharacters ?? modelMeta?.supported_parameters?.max_prompt_characters,
  );
  if (!Number.isFinite(maxChars) || maxChars <= 0 || cleaned.length <= maxChars) {
    return cleaned;
  }

  const slice = cleaned.slice(0, maxChars);
  const minBoundary = Math.floor(maxChars * 0.6);

  // Prefer sentence boundary first, then clause/comma, then whitespace
  const boundaryChecks = [
    Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? ')),
    Math.max(slice.lastIndexOf('; '), slice.lastIndexOf(', ')),
    slice.lastIndexOf(' '),
  ];

  for (const idx of boundaryChecks) {
    if (idx >= minBoundary) {
      const candidate = slice
        .slice(0, idx + (idx === boundaryChecks[0] ? 1 : 0))
        .replace(/[,;:\s]+$/, '')
        .trim();
      if (candidate.length > 0 && candidate.length <= maxChars) {
        return candidate;
      }
    }
  }

  return slice.replace(/[,;:\s]+$/, '').trim();
}

/**
 * Safe default steps / guidance scale per image model family.
 */
export function getDefaultImageGenerationParams(modelId, _modelMeta = null) {
  const lower = String(modelId || '').toLowerCase();
  if (lower.includes('z-image-turbo')) {
    return { num_steps: 9, scale: 1 };
  }
  if (lower.includes('schnell') || lower.includes('lightning') || lower.includes('turbo')) {
    return { num_steps: 8, scale: 1.5 };
  }
  if (lower.includes('chroma')) {
    return { num_steps: 28, scale: 4.5 };
  }
  if (lower.includes('hidream')) {
    return { num_steps: 28, scale: 5 };
  }
  return { num_steps: 24, scale: 5 };
}

function normalizeImageModelRecord(raw, isSub, filterHitsMap) {
  const tier = isSub ? 'sub' : 'payg';
  const resolutions = parseModelResolutions(raw);
  const defaultRes = snapResolutionForModel({ resolutions }, { preferredOrientation: 'square' });
  const moderation = classifyImageModerationTier(raw, filterHitsMap);
  const refCap = detectReferenceCapability(raw);

  const perImagePrices = resolutions
    .map((r) => r.priceUsd)
    .filter((p) => typeof p === 'number' && Number.isFinite(p));
  const minPaygUsd =
    perImagePrices.length > 0
      ? Math.min(...perImagePrices)
      : toFinitePrice(raw?.pricing?.starting_at ?? raw?.pricing?.request);

  const priceBadge = formatImagePriceBadge(defaultRes?.priceUsd ?? minPaygUsd, tier);
  const maxPromptCharacters =
    typeof raw?.supported_parameters?.max_prompt_characters === 'number' &&
    Number.isFinite(raw.supported_parameters.max_prompt_characters) &&
    raw.supported_parameters.max_prompt_characters > 0
      ? raw.supported_parameters.max_prompt_characters
      : null;

  return {
    id: raw.id,
    name: raw.name || deriveDisplayName(raw.id),
    description: raw.description || '',
    owned_by: raw.owned_by || '',
    category: raw.category || 'image',
    tags: Array.isArray(raw.tags) ? [...raw.tags] : [],
    capabilities: raw.capabilities || {},
    architecture: raw.architecture || null,
    pricing: raw.pricing || null,
    tier,
    moderationTier: moderation.tier,
    moderationBadge: moderation.badgeLabel,
    moderationBaseLabel: moderation.baseLabel,
    filteredOnce: moderation.filteredOnce,
    supportsReferenceImage: refCap.supportsReferenceImage,
    requiresReferenceImage: refCap.requiresReferenceImage,
    maxInputImages: Number(raw?.supported_parameters?.max_input_images || 0) || (refCap.supportsReferenceImage ? 1 : 0),
    maxPromptCharacters,
    resolutions,
    defaultResolution: defaultRes,
    minPaygUsd,
    priceBadgeLabel: priceBadge.label,
    priceBadgeTone: priceBadge.tone,
    defaultParams: getDefaultImageGenerationParams(raw.id, raw),
  };
}

/**
 * Merge `/api/subscription/v1/image-models` and `/api/v1/images/models`, filtering out
 * non-generative utility endpoints while preserving all text-to-image & creative reference models.
 */
export function mergeNanoGptImageCatalogs(subResponse, allResponse, filterHitsMap = null) {
  const subList = Array.isArray(subResponse?.data)
    ? subResponse.data
    : Array.isArray(subResponse)
      ? subResponse
      : [];
  const allList = Array.isArray(allResponse?.data)
    ? allResponse.data
    : Array.isArray(allResponse)
      ? allResponse
      : [];

  const subIds = new Set(subList.map((m) => m?.id).filter(Boolean));
  const byId = new Map();

  for (const raw of allList) {
    if (!raw?.id) continue;
    if (isUtilityNonGenImageModel(raw)) continue;
    const isSub = subIds.size > 0 ? subIds.has(raw.id) : Boolean(raw.subscription?.included);
    byId.set(raw.id, normalizeImageModelRecord(raw, isSub, filterHitsMap));
  }

  // Ensure any Sub image model absent from the full endpoint is still included
  for (const raw of subList) {
    if (!raw?.id || byId.has(raw.id)) continue;
    if (isUtilityNonGenImageModel(raw)) continue;
    byId.set(raw.id, normalizeImageModelRecord(raw, true, filterHitsMap));
  }

  const models = [...byId.values()];
  const subPriority = ['z-image-turbo', 'chroma', 'hidream', 'qwen-image'];
  models.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === 'sub' ? -1 : 1;
    if (a.tier === 'sub') {
      const ia = subPriority.indexOf(a.id);
      const ib = subPriority.indexOf(b.id);
      if (ia >= 0 || ib >= 0) {
        return (ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99);
      }
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return models;
}

/**
 * Re-apply device-local runtime filter hits onto cached catalog models.
 */
export function applyFilterHitsToImageCatalog(models, storage = globalThis.localStorage) {
  const hits = readImageFilterHits(storage);
  return (Array.isArray(models) ? models : []).map((m) => {
    const mod = classifyImageModerationTier(m, hits);
    return {
      ...m,
      moderationTier: mod.tier,
      moderationBadge: mod.badgeLabel,
      moderationBaseLabel: mod.baseLabel,
      filteredOnce: mod.filteredOnce,
    };
  });
}

export function filterImageCatalogModels(
  models,
  { tierFilter = 'all', moderationFilter = 'all', refOnly = false, search = '' } = {},
) {
  const q = String(search || '').trim().toLowerCase();
  return (Array.isArray(models) ? models : []).filter((m) => {
    if (tierFilter === 'sub' && m.tier !== 'sub') return false;
    if (tierFilter === 'payg' && m.tier !== 'payg') return false;
    if (moderationFilter !== 'all' && m.moderationTier !== moderationFilter) return false;
    if (refOnly && !m.supportsReferenceImage) return false;
    if (q) {
      const hay = `${m.id} ${m.name} ${m.owned_by} ${(m.tags || []).join(' ')} ${m.description}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function readImageCatalogCache(storage = globalThis.localStorage, now = Date.now()) {
  try {
    if (!storage) return null;
    const raw = storage.getItem(IMAGE_CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.version !== IMAGE_CATALOG_CACHE_VERSION ||
      !Array.isArray(parsed.models) ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return null;
    }
    const isFresh = now - parsed.fetchedAt < CATALOG_CACHE_TTL_MS;
    return {
      ...parsed,
      models: applyFilterHitsToImageCatalog(parsed.models, storage),
      isFresh,
    };
  } catch {
    return null;
  }
}

export function writeImageCatalogCache(models, storage = globalThis.localStorage, now = Date.now()) {
  try {
    if (!storage) return;
    storage.setItem(
      IMAGE_CATALOG_CACHE_KEY,
      JSON.stringify({
        version: IMAGE_CATALOG_CACHE_VERSION,
        fetchedAt: now,
        models,
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Fetch NanoGPT dual image catalogs (`/api/subscription/v1/image-models` + `/api/v1/images/models`)
 * with 6-hour localStorage caching and partial-outage protection.
 */
export async function fetchNanoGptImageCatalog({
  forceRefresh = false,
  fetchImpl = globalThis.fetch,
  storage = globalThis.localStorage,
  subUrl = NANOGPT_SUB_IMAGE_URL,
  modelsUrl = NANOGPT_IMAGE_MODELS_URL,
  now = Date.now(),
} = {}) {
  const cached = readImageCatalogCache(storage, now);
  if (!forceRefresh && cached?.isFresh && cached.models.length > 0) {
    return {
      models: cached.models,
      fetchedAt: cached.fetchedAt,
      fromCache: true,
      stale: false,
      error: null,
    };
  }

  try {
    const [subRes, allRes] = await Promise.all([
      fetchImpl(subUrl, { method: 'GET', headers: { Accept: 'application/json' } }),
      fetchImpl(modelsUrl, { method: 'GET', headers: { Accept: 'application/json' } }),
    ]);

    if (!subRes.ok && !allRes.ok) {
      throw new Error(
        `NanoGPT image catalog fetch failed (sub=${subRes.status}, models=${allRes.status})`,
      );
    }

    const partialOutage = !subRes.ok || !allRes.ok;
    const partialErr = partialOutage
      ? `Partial NanoGPT image catalog outage (sub=${subRes.status}, models=${allRes.status})`
      : null;

    if (partialOutage && cached?.models?.length > 0) {
      return {
        models: cached.models,
        fetchedAt: cached.fetchedAt,
        fromCache: true,
        stale: true,
        error: partialErr,
      };
    }

    const subJson = subRes.ok ? await subRes.json() : { data: [] };
    const allJson = allRes.ok ? await allRes.json() : { data: [] };
    const hits = readImageFilterHits(storage);
    const models = mergeNanoGptImageCatalogs(subJson, allJson, hits);

    if (models.length === 0) {
      throw new Error('NanoGPT returned an empty image model catalog');
    }

    if (!partialOutage) {
      writeImageCatalogCache(models, storage, now);
    }

    return {
      models,
      fetchedAt: now,
      fromCache: false,
      stale: false,
      error: partialErr,
    };
  } catch (err) {
    if (cached?.models?.length > 0) {
      return {
        models: cached.models,
        fetchedAt: cached.fetchedAt,
        fromCache: true,
        stale: true,
        error: err?.message || String(err),
      };
    }
    throw err;
  }
}
