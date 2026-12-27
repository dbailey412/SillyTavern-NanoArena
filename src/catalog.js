import {
  CATALOG_CACHE_KEY,
  CATALOG_CACHE_TTL_MS,
  NANOGPT_DETAILED_URL,
  NANOGPT_SUB_URL,
} from './constants.js';
import { classifyModelReasoning, compactModelReasoningRaw } from './reasoning.js';

/**
 * Regex matching dated snapshot tokens inside model IDs:
 * - YYYY-MM-DD / YYYY_MM_DD (e.g. -2024-11-20, -2025-11-13)
 * - YYYYMMDD (e.g. -20250514, -20260423)
 * - YYYY-MM / YYYY_MM (e.g. -2025-05)
 * - MMDD (e.g. -0528, -1017, -1214, -0910)
 * - YYMM (e.g. -2507, -2512, -2603, -2407)
 * Matched either at end of string or right before a delimiter (-, _, :, @).
 */
const DATE_TOKEN_RE =
  /[-_@](20\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01])|20\d{2}[-_](?:0[1-9]|1[0-2])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:2[3-9])(?:0[1-9]|1[0-2]))(?=$|[-_:])/g;

/**
 * Patterns identifying non-RP utility models (embeddings, rerankers, ASR/Whisper,
 * TTS, OCR, safety guardrails, pure math/provers, and code-only completion models).
 * Uses specific safety/guardrail terms so community creative finetunes (e.g. AssGuard)
 * are NOT false-positived.
 */
const UTILITY_ID_RE =
  /(?:^|[\/\-_.:])(embed(?:ding|s)?|bge-|e5-|rerank(?:er)?|whisper|tts|text-to-speech|speech-to-text|transcrib(?:e|er)|audio-[\d.]*-understanding|ocr|lightonocr|got-ocr|safeguard|llama-?guard|shieldgemma|qwen\d*guard|aegis|moderat(?:e|ion)|guardrail|prover|math-?\d|mathstral|codestral|devstral|starcoder|codellama|codex|coder|sqlcoder|deepseek-coder|qwen[\d.]*-coder)(?:$|[\/\-_.:0-9])/i;

const UTILITY_CATEGORY_RE = /^(embedding|embeddings|rerank|audio|tts|stt|ocr|moderation|code)$/i;

/**
 * Derive a clean human display name from a raw model ID when `name` is absent.
 */
export function deriveDisplayName(id) {
  if (!id || typeof id !== 'string') return 'Unknown Model';
  const tail = id.includes('/') ? id.split('/').slice(1).join('/') : id;
  return tail
    .replace(/[-_]+/g, ' ')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

/**
 * Format a USD numeric amount cleanly without floating-point noise.
 */
export function formatUsdAmount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value === 0) return '$0';
  if (value >= 0.1) return `$${value.toFixed(2)}`;
  if (value >= 0.001) return `$${Number(value.toFixed(4))}`;
  return `$${Number(value.toFixed(5))}`;
}

/**
 * Normalize NanoGPT pricing fields (verified live: `unit: "per_million_tokens"`,
 * plus edge cases `note: "per_request"` and `note: "varies_by_modality"`).
 */
export function formatModelPricing(pricing, tier) {
  const hasPrompt = typeof pricing?.prompt === 'number' && Number.isFinite(pricing.prompt);
  const hasCompletion =
    typeof pricing?.completion === 'number' && Number.isFinite(pricing.completion);

  let paygLabel = 'PAYG';
  if (hasPrompt || hasCompletion) {
    // Convert if unit ever says per_token or per_1k_tokens, else default per_million_tokens
    let multiplier = 1;
    const unit = String(pricing?.unit || 'per_million_tokens').toLowerCase();
    if (unit === 'per_token') multiplier = 1_000_000;
    else if (unit === 'per_1k_tokens' || unit === 'per_thousand_tokens') multiplier = 1_000;

    const pVal = hasPrompt ? pricing.prompt * multiplier : 0;
    const cVal = hasCompletion ? pricing.completion * multiplier : 0;
    const pStr = formatUsdAmount(pVal);
    const cStr = formatUsdAmount(cVal);
    paygLabel = `${pStr} / ${cStr} per 1M`;
  } else if (pricing?.note === 'per_request' && typeof pricing?.request === 'number') {
    paygLabel = `${formatUsdAmount(pricing.request)} / req`;
  } else if (pricing?.note === 'varies_by_modality') {
    paygLabel = 'Varies by modality';
  } else if (pricing?.note) {
    paygLabel = String(pricing.note).replace(/_/g, ' ');
  }

  if (tier === 'sub') {
    return {
      shortLabel: 'SUB · Included',
      detailLabel: hasPrompt || hasCompletion ? `SUB · Included (PAYG ref: ${paygLabel})` : 'SUB · Included',
      paygLabel,
    };
  }

  return {
    shortLabel: paygLabel,
    detailLabel: `PAYG · ${paygLabel}`,
    paygLabel,
  };
}

/**
 * Format context window size cleanly (e.g. 262144 -> "256K", 1048576 -> "1M", 128000 -> "128K").
 */
export function formatContextLength(ctx) {
  if (typeof ctx !== 'number' || !Number.isFinite(ctx) || ctx <= 0) return '';
  if (ctx >= 1_000_000) {
    const m = ctx / 1_048_576;
    if (Math.abs(m - Math.round(m)) < 0.06) return `${Math.round(m)}M`;
    return `${(ctx / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (ctx >= 1024) {
    const kBinary = ctx / 1024;
    if (Number.isInteger(kBinary) && kBinary % 4 === 0) return `${kBinary}K`;
    return `${Math.round(ctx / 1000)}K`;
  }
  return `${ctx}`;
}

/**
 * Parse a sortable numeric date key from a date token found in a model ID.
 * Returns e.g. 20250514 for full dates, or normalized YYYYMMDD for shorter tokens.
 */
export function parseDateTokenScore(token, createdTs = 0) {
  const digits = String(token || '').replace(/[^0-9]/g, '');
  if (digits.length === 8) {
    // YYYYMMDD
    return Number(digits);
  }
  if (digits.length === 6) {
    // YYYYMM
    return Number(`${digits}00`);
  }
  if (digits.length === 4) {
    const firstTwo = Number(digits.slice(0, 2));
    const lastTwo = Number(digits.slice(2, 4));
    // YYMM (e.g. 2507, 2512, 2603)
    if (firstTwo >= 23 && firstTwo <= 35 && lastTwo >= 1 && lastTwo <= 12) {
      return Number(`20${digits}00`);
    }
    // MMDD (e.g. 0528, 1017, 1214) — infer year from created timestamp if available
    const year = createdTs > 0 ? new Date(createdTs * 1000).getUTCFullYear() : 2025;
    return Number(`${year}${digits}`);
  }
  return 0;
}

/**
 * Extract dated-family base ID and date score from a model ID.
 */
export function extractDateFamily(id, createdTs = 0) {
  const lower = String(id || '').toLowerCase();
  let lastToken = null;
  DATE_TOKEN_RE.lastIndex = 0;
  const base = lower.replace(DATE_TOKEN_RE, (_match, token) => {
    lastToken = token;
    return '';
  });
  return {
    isDated: lastToken !== null,
    baseId: base,
    dateToken: lastToken,
    dateScore: lastToken ? parseDateTokenScore(lastToken, createdTs) : 0,
  };
}

/**
 * Detect whether a model is a non-RP utility model (embeddings, OCR, audio ASR/TTS,
 * moderation guardrail, pure math prover, or dedicated coding model).
 */
export function isNonRpUtilityModel(model) {
  if (!model || typeof model !== 'object') return false;
  const id = String(model.id || '');
  const name = String(model.name || '');
  const category = String(model.category || '');

  if (UTILITY_CATEGORY_RE.test(category.trim())) return true;
  if (UTILITY_ID_RE.test(id) || UTILITY_ID_RE.test(name)) return true;

  // Non-text output modalities (e.g. embedding vectors, audio-only TTS)
  const outMods = model.architecture?.output_modalities;
  if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) {
    return true;
  }

  return false;
}

/**
 * Annotate every catalog model with `isDatedDuplicate` and `isNonRpUtility`.
 * A dated model is marked `isDatedDuplicate = true` ONLY when:
 * - An undated canonical model with the exact same `baseId` exists, OR
 * - A strictly newer dated sibling with the same `baseId` exists.
 */
export function annotateSmartFlags(models) {
  const families = new Map();

  for (const m of models) {
    const info = extractDateFamily(m.id, m.created || 0);
    m._dateFamily = info;
    if (!families.has(info.baseId)) {
      families.set(info.baseId, []);
    }
    families.get(info.baseId).push(m);
  }

  for (const members of families.values()) {
    const hasUndated = members.some((m) => !m._dateFamily.isDated);
    let maxDatedScore = 0;
    let maxCreated = 0;
    for (const m of members) {
      if (m._dateFamily.isDated) {
        if (m._dateFamily.dateScore > maxDatedScore) maxDatedScore = m._dateFamily.dateScore;
        if ((m.created || 0) > maxCreated) maxCreated = m.created || 0;
      }
    }

    for (const m of members) {
      const { isDated, dateScore } = m._dateFamily;
      if (!isDated) {
        m.isDatedDuplicate = false;
      } else if (hasUndated) {
        m.isDatedDuplicate = true;
      } else if (members.length > 1) {
        // Keep the newest dated snapshot in the family; hide older snapshots
        const isOlderByDate = dateScore > 0 && dateScore < maxDatedScore;
        const isOlderByCreated =
          dateScore === maxDatedScore && (m.created || 0) > 0 && (m.created || 0) < maxCreated;
        m.isDatedDuplicate = isOlderByDate || isOlderByCreated;
      } else {
        m.isDatedDuplicate = false;
      }
      m.isNonRpUtility = isNonRpUtilityModel(m);
      delete m._dateFamily;
    }
  }

  return models;
}

/**
 * Compact raw NanoGPT `sampling_parameters` so we retain declared parameter lists,
 * constraints, status, and the union of provider-declared sampling parameters without
 * bloating `localStorage` across 600+ models.
 */
function compactSamplingParameters(rawSp) {
  if (!rawSp || typeof rawSp !== 'object') return null;
  const out = {};
  if (typeof rawSp.status === 'string') out.status = rawSp.status;
  if (typeof rawSp.scope === 'string') out.scope = rawSp.scope;
  if (Array.isArray(rawSp.supported_parameters)) {
    out.supported_parameters = [...new Set(rawSp.supported_parameters.filter((p) => typeof p === 'string'))];
  }
  if (rawSp.constraints && typeof rawSp.constraints === 'object') {
    out.constraints = rawSp.constraints;
  }
  if (Array.isArray(rawSp.providers) && rawSp.providers.length > 0) {
    const union = new Set();
    for (const prov of rawSp.providers) {
      if (Array.isArray(prov?.supported_parameters)) {
        for (const p of prov.supported_parameters) {
          if (typeof p === 'string') union.add(p);
        }
      }
    }
    if (union.size > 0) {
      out.provider_supported_parameters = [...union];
    }
  } else if (Array.isArray(rawSp.provider_supported_parameters)) {
    out.provider_supported_parameters = [...new Set(rawSp.provider_supported_parameters)];
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Merge `/api/subscription/v1/models` and `/api/v1/models?detailed=true` into a unified,
 * normalized array of model records with `tier: 'sub' | 'payg'`, formatted pricing,
 * parameter metadata, and smart filter annotations.
 */
export function mergeNanoGptCatalogs(subResponse, detailedResponse) {
  const subList = Array.isArray(subResponse?.data) ? subResponse.data : [];
  const detList = Array.isArray(detailedResponse?.data) ? detailedResponse.data : [];

  const subIds = new Set(subList.map((m) => m?.id).filter(Boolean));
  const byId = new Map();

  for (const raw of detList) {
    if (!raw?.id) continue;
    const isSub = subIds.size > 0 ? subIds.has(raw.id) : Boolean(raw.subscription?.included);
    const tier = isSub ? 'sub' : 'payg';
    const priceInfo = formatModelPricing(raw.pricing, tier);
    const compactReasoning = compactModelReasoningRaw(raw);
    const supportedParams = Array.isArray(raw.supported_parameters)
      ? [...new Set(raw.supported_parameters.filter((p) => typeof p === 'string'))]
      : null;
    const compactSp = compactSamplingParameters(raw.sampling_parameters);
    const reasoningInfo = classifyModelReasoning(
      {
        id: raw.id,
        capabilities: raw.capabilities,
        reasoning: compactReasoning,
        supported_parameters: supportedParams,
        sampling_parameters: compactSp,
      },
      raw.id,
    );

    byId.set(raw.id, {
      id: raw.id,
      name: raw.name || deriveDisplayName(raw.id),
      description: raw.description || '',
      owned_by: raw.owned_by || '',
      category: raw.category || '',
      created: typeof raw.created === 'number' ? raw.created : 0,
      context_length: typeof raw.context_length === 'number' ? raw.context_length : null,
      max_output_tokens: typeof raw.max_output_tokens === 'number' ? raw.max_output_tokens : null,
      pricing: raw.pricing || null,
      capabilities: raw.capabilities || {},
      reasoning: compactReasoning,
      reasoningInfo,
      architecture: raw.architecture || null,
      subscription: raw.subscription || { included: isSub },
      supported_parameters: supportedParams,
      sampling_parameters: compactSp,
      icon_url: raw.icon_url || null,
      retirement_date: raw.retirement_date || null,
      tier,
      priceShort: priceInfo.shortLabel,
      priceDetail: priceInfo.detailLabel,
      paygPriceLabel: priceInfo.paygLabel,
      contextLabel: formatContextLength(raw.context_length),
      isDatedDuplicate: false,
      isNonRpUtility: false,
    });
  }

  // Include any models present in the subscription endpoint that aren't in detailed
  for (const raw of subList) {
    if (!raw?.id || byId.has(raw.id)) continue;
    const priceInfo = formatModelPricing(null, 'sub');
    const subReasoningInfo = classifyModelReasoning(raw, raw.id);
    byId.set(raw.id, {
      id: raw.id,
      name: raw.name || deriveDisplayName(raw.id),
      description: '',
      owned_by: raw.owned_by || '',
      category: '',
      created: typeof raw.created === 'number' ? raw.created : 0,
      context_length: null,
      max_output_tokens: null,
      pricing: null,
      capabilities: {},
      reasoning: null,
      reasoningInfo: subReasoningInfo,
      architecture: null,
      subscription: { included: true },
      supported_parameters: null,
      sampling_parameters: null,
      icon_url: null,
      retirement_date: null,
      tier: 'sub',
      priceShort: priceInfo.shortLabel,
      priceDetail: priceInfo.detailLabel,
      paygPriceLabel: priceInfo.paygLabel,
      contextLabel: '',
      isDatedDuplicate: false,
      isNonRpUtility: false,
    });
  }

  const merged = [...byId.values()];
  annotateSmartFlags(merged);

  // Sort: Sub first, then alphabetical by display name / id for predictable browsing
  merged.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === 'sub' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return merged;
}

/**
 * Determine whether a specific model is hidden under current curation settings.
 * Starred favorites and the currently selected model are NEVER smart-hidden.
 */
export function getHiddenReason(model, settings, selectedModelId = '') {
  if (!model) return null;
  const favSet = new Set(settings?.favorites || []);
  const hiddenSet = new Set(settings?.hiddenModels || []);
  const isFav = favSet.has(model.id);
  const isSelected = Boolean(selectedModelId && model.id === selectedModelId);

  if (hiddenSet.has(model.id)) return 'manual';
  if (isFav || isSelected) return null;

  if (settings?.smartFilters?.hideDatedDuplicates && model.isDatedDuplicate) {
    return 'dated';
  }
  if (settings?.smartFilters?.hideNonRpUtility && model.isNonRpUtility) {
    return 'utility';
  }
  return null;
}

/**
 * Filter catalog models for either the native dropdown or the Curator modal.
 */
export function filterCatalogModels(models, settings, options = {}) {
  const {
    tierFilter = settings?.activeTierFilter || 'all',
    search = '',
    selectedModelId = '',
    includeHidden = false,
    alwaysKeepSelected = false,
  } = options;

  const favSet = new Set(settings?.favorites || []);
  const query = String(search || '').trim().toLowerCase();

  return models.filter((model) => {
    const isSelected = Boolean(alwaysKeepSelected && selectedModelId && model.id === selectedModelId);
    const hiddenReason = getHiddenReason(model, settings, selectedModelId);

    if (tierFilter === 'hidden') {
      if (!hiddenReason) return false;
    } else if (!includeHidden && hiddenReason && !isSelected) {
      return false;
    }

    if (tierFilter === 'sub' && model.tier !== 'sub' && !isSelected) return false;
    if (tierFilter === 'payg' && model.tier !== 'payg' && !isSelected) return false;
    if (tierFilter === 'favorites' && !favSet.has(model.id) && !isSelected) return false;

    if (query) {
      const hay = `${model.id} ${model.name} ${model.owned_by} ${model.category} ${model.description}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }

    return true;
  });
}

/**
 * Compute live filter pill counts respecting current smart filters and manual hides.
 */
export function computeCatalogCounts(models, settings, selectedModelId = '') {
  const favSet = new Set(settings?.favorites || []);
  let all = 0;
  let sub = 0;
  let payg = 0;
  let favorites = 0;
  let hidden = 0;
  let totalSub = 0;
  let totalPayg = 0;

  for (const m of models) {
    if (m.tier === 'sub') totalSub += 1;
    else totalPayg += 1;

    const hiddenReason = getHiddenReason(m, settings, selectedModelId);
    if (hiddenReason) {
      hidden += 1;
      continue;
    }

    all += 1;
    if (m.tier === 'sub') sub += 1;
    else payg += 1;
    if (favSet.has(m.id)) favorites += 1;
  }

  return {
    all,
    sub,
    payg,
    favorites,
    hidden,
    total: models.length,
    totalSub,
    totalPayg,
  };
}

export function readCatalogCache(storage = globalThis.localStorage, now = Date.now()) {
  try {
    if (!storage) return null;
    const raw = storage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 3 || !Array.isArray(parsed.models) || typeof parsed.fetchedAt !== 'number') {
      return null;
    }
    const isFresh = now - parsed.fetchedAt < CATALOG_CACHE_TTL_MS;
    return { ...parsed, isFresh };
  } catch {
    return null;
  }
}

export function writeCatalogCache(models, storage = globalThis.localStorage, now = Date.now()) {
  try {
    if (!storage) return;
    const payload = {
      version: 3,
      fetchedAt: now,
      models,
    };
    storage.setItem(CATALOG_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors in restricted WebViews
  }
}

/**
 * Fetch live NanoGPT dual catalogs (with optional localStorage caching).
 */
export async function fetchNanoGptCatalog({
  forceRefresh = false,
  fetchImpl = globalThis.fetch,
  storage = globalThis.localStorage,
  subUrl = NANOGPT_SUB_URL,
  detailedUrl = NANOGPT_DETAILED_URL,
  now = Date.now(),
} = {}) {
  const cached = readCatalogCache(storage, now);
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
    const [subRes, detRes] = await Promise.all([
      fetchImpl(subUrl, { method: 'GET', headers: { Accept: 'application/json' } }),
      fetchImpl(detailedUrl, { method: 'GET', headers: { Accept: 'application/json' } }),
    ]);

    if (!subRes.ok && !detRes.ok) {
      throw new Error(`NanoGPT catalog fetch failed (sub=${subRes.status}, detailed=${detRes.status})`);
    }

    const partialOutage = !subRes.ok || !detRes.ok;
    const partialErr = partialOutage
      ? `Partial NanoGPT catalog outage (sub=${subRes.status}, detailed=${detRes.status})`
      : null;

    // Never poison localStorage cache on a partial dual-catalog outage
    if (partialOutage && cached?.models?.length > 0) {
      return {
        models: cached.models,
        fetchedAt: cached.fetchedAt,
        fromCache: true,
        stale: true,
        partial: false,
        error: partialErr,
      };
    }

    const subJson = subRes.ok ? await subRes.json() : { data: [] };
    const detJson = detRes.ok ? await detRes.json() : { data: [] };

    const models = mergeNanoGptCatalogs(subJson, detJson);
    if (models.length === 0) {
      throw new Error('NanoGPT returned an empty model catalog');
    }

    if (!partialOutage) {
      writeCatalogCache(models, storage, now);
    }
    return {
      models,
      fetchedAt: now,
      fromCache: false,
      stale: false,
      partial: partialOutage,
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
