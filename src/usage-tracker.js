import {
  NANOGPT_CHECK_BALANCE_URL,
  NANOGPT_SUB_USAGE_FALLBACK_URL,
  NANOGPT_SUB_USAGE_URL,
  USAGE_API_KEY_STORAGE_KEY,
} from './constants.js';
import { getOaiSettings } from './curator-sync.js';

const MAX_RECENT_TURNS = 10;
const DEFAULT_POLL_THROTTLE_MS = 4000;
const DEFAULT_MAX_CONTEXT_TOKENS = 64000;

function toFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toFiniteNonNeg(val) {
  const n = toFiniteNumber(val);
  return n !== null && n >= 0 ? n : null;
}

function toFinitePositive(val) {
  const n = toFiniteNumber(val);
  return n !== null && n > 0 ? n : null;
}

/**
 * Estimate token count cleanly from plain text when exact `usage` tokens are unavailable.
 * Returns `0` for empty strings, otherwise `Math.max(1, Math.ceil(length / 3.8))`.
 */
export function estimateTokensFromText(text) {
  const str = String(text || '');
  if (!str.length) return 0;
  return Math.max(1, Math.ceil(str.length / 3.8));
}

/**
 * Flatten an OpenAI-format `messages` array into text for fallback prompt token estimation.
 */
export function messagesToText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const parts = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string') {
      if (m.content) parts.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === 'string' && part) parts.push(part);
        else if (typeof part?.text === 'string' && part.text) parts.push(part.text);
      }
    }
  }
  return parts.join('\n');
}

/**
 * Normalize NanoGPT catalog model pricing into USD per 1M tokens (or per-request USD).
 */
export function normalizeModelPricing(pricing) {
  if (!pricing || typeof pricing !== 'object') {
    return {
      hasPricing: false,
      isPerRequest: false,
      requestUsd: null,
      promptPerMillion: null,
      completionPerMillion: null,
      cachedPromptPerMillion: null,
    };
  }

  if (pricing.note === 'per_request') {
    const reqVal = toFiniteNonNeg(pricing.request);
    if (reqVal !== null) {
      return {
        hasPricing: true,
        isPerRequest: true,
        requestUsd: reqVal,
        promptPerMillion: null,
        completionPerMillion: null,
        cachedPromptPerMillion: null,
      };
    }
  }

  const unit = String(pricing.unit || 'per_million_tokens').toLowerCase().trim();
  let multiplier = 1;
  if (unit === 'per_token') multiplier = 1_000_000;
  else if (unit === 'per_1k_tokens' || unit === 'per_thousand_tokens') multiplier = 1_000;

  const rawPrompt = toFiniteNonNeg(pricing.prompt);
  const rawCompletion = toFiniteNonNeg(pricing.completion);
  const rawCached = toFiniteNonNeg(pricing.cached_prompt ?? pricing.input_cache_read);

  const promptPerMillion = rawPrompt !== null ? rawPrompt * multiplier : null;
  const completionPerMillion = rawCompletion !== null ? rawCompletion * multiplier : null;
  const cachedPromptPerMillion = rawCached !== null ? rawCached * multiplier : null;

  return {
    hasPricing: promptPerMillion !== null || completionPerMillion !== null,
    isPerRequest: false,
    requestUsd: null,
    promptPerMillion,
    completionPerMillion,
    cachedPromptPerMillion,
  };
}

/**
 * Calculate exact or estimated USD cost & Subscription PAYG-equivalent savings for a generation.
 */
export function calculateGenerationCost({
  modelId = '',
  catalogMap = null,
  isPaygBilled = false,
  usage = null,
  fallbackPromptText = '',
  fallbackCompletionText = '',
  fallbackReasoningText = '',
  overridePromptTokens = null,
  overrideCompletionTokens = null,
} = {}) {
  const meta = catalogMap?.get?.(modelId) || null;
  const pricing = normalizeModelPricing(meta?.pricing || null);

  const uPrompt = toFiniteNonNeg(usage?.promptTokens);
  const uCompletion = toFiniteNonNeg(usage?.completionTokens);
  const uReasoning = toFiniteNonNeg(usage?.reasoningTokens) ?? 0;
  const uCached = toFiniteNonNeg(usage?.cachedTokens) ?? 0;
  const uTotal = toFiniteNonNeg(usage?.totalTokens);
  const rawCost = toFiniteNonNeg(usage?.rawCost);

  const hasExactPrompt = uPrompt !== null && uPrompt > 0;
  const hasExactCompletion = uCompletion !== null && uCompletion > 0;
  const hasExactTotal = uTotal !== null && uTotal > 0;
  const hasExactUsage = Boolean(usage && (hasExactPrompt || hasExactCompletion || hasExactTotal));

  let promptTokens = 0;
  let billableOutputTokens = 0;
  let reasoningTokens = 0;
  let cachedTokens = 0;
  let isExactTokens = false;

  if (hasExactUsage) {
    if (uPrompt !== null && (uPrompt > 0 || !fallbackPromptText)) {
      promptTokens = uPrompt;
    } else if (hasExactTotal && uCompletion !== null) {
      promptTokens = Math.max(0, uTotal - uCompletion);
    } else {
      promptTokens = estimateTokensFromText(fallbackPromptText);
    }

    const baseCompletion =
      uCompletion !== null
        ? uCompletion
        : hasExactTotal
          ? Math.max(0, uTotal - promptTokens)
          : estimateTokensFromText(fallbackCompletionText);

    reasoningTokens = uReasoning;
    cachedTokens = uCached;

    // OpenAI `completion_tokens` already includes `completion_tokens_details.reasoning_tokens`,
    // whereas top-level NanoGPT `reasoning_tokens` may be separate when
    // `total_tokens >= prompt_tokens + completion_tokens + reasoning_tokens` (or when completion < reasoning).
    if (reasoningTokens > 0) {
      const reasoningSeparate =
        (uTotal !== null && uTotal > 0 && uTotal >= promptTokens + baseCompletion + reasoningTokens) ||
        baseCompletion < reasoningTokens;
      billableOutputTokens = reasoningSeparate ? baseCompletion + reasoningTokens : baseCompletion;
    } else {
      billableOutputTokens = baseCompletion;
    }

    isExactTokens =
      (uPrompt !== null && (uPrompt > 0 || !fallbackPromptText)) &&
      (uCompletion !== null || hasExactTotal);
  } else {
    promptTokens =
      toFiniteNonNeg(overridePromptTokens) !== null
        ? toFiniteNonNeg(overridePromptTokens)
        : estimateTokensFromText(fallbackPromptText);
    reasoningTokens = estimateTokensFromText(fallbackReasoningText);
    const ovComp = toFinitePositive(overrideCompletionTokens);
    billableOutputTokens =
      ovComp !== null
        ? ovComp
        : estimateTokensFromText(fallbackCompletionText) + reasoningTokens;
    cachedTokens = 0;
    isExactTokens = false;
  }

  const effectiveCached = Math.min(Math.max(0, cachedTokens), promptTokens);
  const uncachedPrompt = Math.max(0, promptTokens - effectiveCached);

  let paygEquivalentUsd = 0;
  if (pricing.isPerRequest && pricing.requestUsd !== null) {
    paygEquivalentUsd = pricing.requestUsd;
  } else if (pricing.hasPricing) {
    const promptRate = pricing.promptPerMillion ?? 0;
    const completionRate = pricing.completionPerMillion ?? 0;
    const cachedRate =
      pricing.cachedPromptPerMillion !== null ? pricing.cachedPromptPerMillion : promptRate;
    paygEquivalentUsd =
      (uncachedPrompt * promptRate +
        effectiveCached * cachedRate +
        billableOutputTokens * completionRate) /
      1_000_000;
  } else if (rawCost !== null) {
    paygEquivalentUsd = rawCost;
  }

  const billingMode = isPaygBilled ? 'payg' : 'sub';
  const billedUsd = isPaygBilled ? (rawCost !== null ? rawCost : paygEquivalentUsd) : 0;
  const isExactCost = billingMode === 'sub' ? true : Boolean(isExactTokens && rawCost !== null);

  return {
    modelId,
    modelName: meta?.name || modelId,
    billingMode,
    isPaygBilled: Boolean(isPaygBilled),
    isExactTokens,
    isExactCost,
    hasRawCost: rawCost !== null,
    rawCost,
    hasPricing: pricing.hasPricing,
    promptTokens,
    completionTokens: billableOutputTokens,
    reasoningTokens,
    cachedTokens: effectiveCached,
    totalTokens: promptTokens + billableOutputTokens,
    paygEquivalentUsd,
    billedUsd,
    subSavedUsd: billingMode === 'sub' ? paygEquivalentUsd : 0,
  };
}

/**
 * Format compact token counts: `48.2M` (>= 1M), `840K` (>= 1K), or exact integer (< 1K).
 */
export function formatCompactTokens(value) {
  const n = toFiniteNonNeg(value);
  if (n === null) return '?';
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    if (n >= 100_000) {
      return `${Math.round(n / 1_000)}K`;
    }
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return `${Math.round(n)}`;
}

/**
 * Format USD balance cleanly (e.g. `129.46956147` -> `$129.47`, `0.45` -> `$0.45`).
 */
export function formatUsdBalance(value) {
  const n = toFiniteNumber(value);
  if (n === null) return '?';
  return `$${n.toFixed(2)}`;
}

/**
 * Format a compact USD cost for the NanoBar pill.
 */
export function formatPillTurnCost(turn, { standalone = false } = {}) {
  if (!turn) return '';
  if (turn.billingMode === 'sub' && (turn.billedUsd || 0) === 0) {
    return standalone ? '$0 Sub' : '$0';
  }
  const v = Math.max(0, Number(turn.billedUsd) || 0);
  const tilde = turn.isExactCost ? '' : '~';
  if (v === 0) return `${tilde}$0`;
  if (v >= 1) return `${tilde}$${v.toFixed(2)}`;
  if (v >= 0.01) return `${tilde}$${v.toFixed(3).replace(/0$/, '')}`;
  if (v >= 0.0005) return `${tilde}$${v.toFixed(3)}`;
  return `${tilde}$${v.toFixed(4)}`;
}

/**
 * Format a subtle per-card cost chip for Arena candidate cards (e.g. `$0 Sub` or `~$0.0042`).
 */
export function formatCardCostChip(costInfo) {
  if (!costInfo || typeof costInfo !== 'object') return '';
  if (costInfo.billingMode === 'sub' && (costInfo.billedUsd || 0) === 0) {
    return '$0 Sub';
  }
  const v = Math.max(0, Number(costInfo.billedUsd) || 0);
  const tilde = costInfo.isExactCost ? '' : '~';
  if (v === 0) return `${tilde}$0`;
  if (v >= 1) return `${tilde}$${v.toFixed(2)}`;
  if (v >= 0.01) return `${tilde}$${v.toFixed(3)}`;
  if (v >= 0.0001) return `${tilde}$${v.toFixed(4)}`;
  return `${tilde}$${v.toFixed(5)}`;
}

/**
 * Format USD amounts in the Usage Sheet (totals / savings / rows).
 */
export function formatSheetUsd(value, { prefixTilde = false } = {}) {
  const v = toFiniteNonNeg(value);
  if (v === null) return '$0.00';
  const tilde = prefixTilde && v > 0 ? '~' : '';
  if (v === 0) return '$0.00';
  if (v >= 0.1) return `${tilde}$${v.toFixed(2)}`;
  if (v >= 0.001) return `${tilde}$${v.toFixed(4)}`;
  return `${tilde}$${v.toFixed(5)}`;
}

/**
 * Format a human-readable countdown to a bucket reset timestamp (ISO string or epoch).
 */
export function formatResetCountdown(resetAt, nowMs = Date.now()) {
  if (resetAt === null || resetAt === undefined || resetAt === '') return '';
  let targetMs = null;
  if (typeof resetAt === 'number' && Number.isFinite(resetAt)) {
    targetMs = resetAt < 1e12 ? resetAt * 1000 : resetAt;
  } else if (typeof resetAt === 'string') {
    const asNum = Number(resetAt);
    if (Number.isFinite(asNum) && resetAt.trim() !== '') {
      targetMs = asNum < 1e12 ? asNum * 1000 : asNum;
    } else {
      const parsed = Date.parse(resetAt);
      if (Number.isFinite(parsed)) targetMs = parsed;
    }
  }
  if (targetMs === null) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'Resets soon';
  const totalMins = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${mins}m`;
  return `Resets in ${Math.max(1, mins)}m`;
}

function parseQuotaBucket({ key, label, unit, raw, limitFallback, topDegraded }) {
  if (!raw || typeof raw !== 'object') return null;

  const limit = toFinitePositive(raw.limit ?? limitFallback);
  const used = toFiniteNonNeg(raw.used);
  const remainingRaw =
    raw.remaining === null || raw.remaining === undefined ? null : toFiniteNonNeg(raw.remaining);
  const degraded = Boolean(topDegraded || raw.degraded === true || raw.remaining === null);

  let remaining = null;
  if (!degraded) {
    if (remainingRaw !== null) {
      remaining = remainingRaw;
    } else if (limit !== null && used !== null) {
      remaining = Math.max(0, limit - used);
    }
  }

  let percent = null;
  if (!degraded) {
    if (used !== null && limit !== null && limit > 0) {
      percent = (used / limit) * 100;
    } else {
      const frac = toFiniteNonNeg(raw.percentUsed);
      if (frac !== null) {
        percent = frac * 100;
      }
    }
  }

  const resetAt = raw.resetAt ?? raw.resetsAt ?? null;

  return {
    key,
    label,
    unit,
    used,
    limit,
    remaining,
    percent,
    degraded,
    resetAt,
  };
}

/**
 * Parse official NanoGPT `/api/subscription/v1/usage` (and `/management/v1/subscription/usage`) response.
 */
export function parseSubscriptionUsageResponse(data) {
  if (!data || typeof data !== 'object') {
    return {
      active: false,
      state: 'unknown',
      degraded: false,
      buckets: [],
      byKey: {},
      primaryQuota: null,
    };
  }

  const topDegraded = data.degraded === true;
  const limits = data.limits && typeof data.limits === 'object' ? data.limits : {};
  const tokenLimits =
    data.tokenLimits && typeof data.tokenLimits === 'object' ? data.tokenLimits : {};
  const periodResetFallback = data.period?.currentPeriodEnd ?? data.resetAt ?? null;

  const specs = [
    {
      key: 'tokens',
      label: 'Monthly / Period Tokens',
      unit: 'tokens',
      raw: data.tokens,
      limitFallback: limits.tokens ?? tokenLimits.monthly ?? tokenLimits.period ?? null,
    },
    {
      key: 'weeklyInputTokens',
      label: 'Weekly Input Tokens',
      unit: 'tokens',
      raw: data.weeklyInputTokens,
      limitFallback: limits.weeklyInputTokens ?? tokenLimits.weekly ?? null,
    },
    {
      key: 'dailyInputTokens',
      label: 'Daily Input Tokens',
      unit: 'tokens',
      raw: data.dailyInputTokens,
      limitFallback: limits.dailyInputTokens ?? tokenLimits.daily ?? null,
    },
    {
      key: 'dailyImages',
      label: 'Daily Images',
      unit: 'images',
      raw: data.dailyImages,
      limitFallback: limits.dailyImages ?? null,
    },
  ];

  const buckets = [];
  const byKey = {};
  for (const spec of specs) {
    const parsed = parseQuotaBucket({ ...spec, topDegraded });
    if (parsed) {
      if (parsed.resetAt === null && spec.key === 'tokens' && periodResetFallback !== null) {
        parsed.resetAt = periodResetFallback;
      }
      buckets.push(parsed);
      byKey[spec.key] = parsed;
    }
  }

  // Primary pill quota bucket priority: tokens -> weeklyInputTokens -> dailyInputTokens
  const primaryQuota = byKey.tokens || byKey.weeklyInputTokens || byKey.dailyInputTokens || null;

  return {
    active: data.active !== false,
    state: typeof data.state === 'string' ? data.state : data.active === false ? 'inactive' : 'active',
    degraded: topDegraded || Boolean(primaryQuota?.degraded),
    buckets,
    byKey,
    primaryQuota,
  };
}

/**
 * Parse official NanoGPT `POST /api/check-balance` response (`usd_balance` string/number & `nano_balance`).
 */
export function parseBalanceResponse(data) {
  if (!data || typeof data !== 'object') {
    return { usdBalance: null, nanoBalance: null };
  }
  const usdBalance = toFiniteNumber(data.usd_balance);
  const nanoBalance = toFiniteNumber(data.nano_balance);
  return { usdBalance, nanoBalance };
}

/**
 * Format compact NanoBar pill text from a `usageTracker.getSummary()` object.
 */
export function formatUsagePillLabel(summary) {
  const lastTurn = summary?.lastTurn || null;
  const primaryQuota = summary?.account?.primaryQuota || null;
  const usdBalance = summary?.account?.usdBalance;

  const hasLiveQuota = Boolean(primaryQuota);
  const hasLiveBalance = typeof usdBalance === 'number' && Number.isFinite(usdBalance);
  const hasAccountData = hasLiveQuota || hasLiveBalance;

  const parts = [];
  if (lastTurn) {
    parts.push(formatPillTurnCost(lastTurn, { standalone: !hasAccountData }));
  }
  if (hasLiveQuota) {
    parts.push(
      primaryQuota.degraded || primaryQuota.remaining === null
        ? 'Quota ?'
        : formatCompactTokens(primaryQuota.remaining),
    );
  }
  if (hasLiveBalance) {
    parts.push(formatUsdBalance(usdBalance));
  }

  if (parts.length === 0) {
    return '⚡ Usage';
  }
  return `⚡ ${parts.join(' · ')}`;
}

/**
 * Create the stateful NanoGPT Usage, Pricing & Live Quota/Balance Tracker.
 * API key is stored STRICTLY in device-local `localStorage` under `sna_nanogpt_usage_key_v1`
 * (NEVER written to `extension_settings`).
 */
export function createUsageTracker({
  storage = globalThis.localStorage,
  fetchImpl = (...args) => globalThis.fetch(...args),
  nowFn = () => Date.now(),
  throttleMs = DEFAULT_POLL_THROTTLE_MS,
  onChange = null,
} = {}) {
  let lastTurn = null;
  let sessionBilledUsd = 0;
  let sessionSubSavedUsd = 0;
  let sessionTurns = 0;
  let recentTurns = [];

  // Map<runId, { turn, attempts: Map<attemptKey, costInfo>, chatKey: string }>
  const arenaRuns = new Map();
  let openUncommittedArenaEntry = null;
  let helperAttemptSeq = 0;

  // Deduplication for single-model chat replies (MESSAGE_RECEIVED + CHARACTER_MESSAGE_RENDERED)
  const seenMsgRefs = new WeakMap();
  const seenMsgSigs = new Set();

  // Live NanoGPT account state (populated only when device-local API key is set)
  let accountState = {
    isLoading: false,
    lastFetchedAt: 0,
    lastError: null,
    subscription: null,
    buckets: [],
    primaryQuota: null,
    usdBalance: null,
    nanoBalance: null,
  };
  let lastPollAttemptAt = 0;
  let inFlightRefresh = null;

  function readApiKey() {
    try {
      const raw = storage?.getItem?.(USAGE_API_KEY_STORAGE_KEY);
      return typeof raw === 'string' ? raw.trim() : '';
    } catch {
      return '';
    }
  }

  function hasApiKey() {
    return readApiKey().length > 0;
  }

  function clearAccountData() {
    accountState = {
      isLoading: false,
      lastFetchedAt: 0,
      lastError: null,
      subscription: null,
      buckets: [],
      primaryQuota: null,
      usdBalance: null,
      nanoBalance: null,
    };
    lastPollAttemptAt = 0;
  }

  function setApiKey(key) {
    const cleaned = String(key ?? '').trim();
    try {
      if (cleaned) {
        storage?.setItem?.(USAGE_API_KEY_STORAGE_KEY, cleaned);
      } else {
        storage?.removeItem?.(USAGE_API_KEY_STORAGE_KEY);
      }
    } catch {
      // Ignore restricted storage environments
    }
    if (!cleaned) {
      clearAccountData();
    } else {
      lastPollAttemptAt = 0;
      accountState.lastError = null;
    }
    notify();
    return Boolean(cleaned);
  }

  function clearApiKey() {
    return setApiKey('');
  }

  function notify() {
    try {
      onChange?.(getSummary());
    } catch {
      // Ignore listener errors
    }
  }

  function pushRecentTurn(turn) {
    recentTurns.unshift(turn);
    if (recentTurns.length > MAX_RECENT_TURNS) {
      recentTurns.length = MAX_RECENT_TURNS;
    }
    lastTurn = turn;
  }

  function buildMessageDedupSig(msg, index) {
    const sendDate = msg?.send_date ? String(msg.send_date) : '';
    const mesLen = typeof msg?.mes === 'string' ? msg.mes.length : 0;
    const swipeId = Number.isInteger(msg?.swipe_id) ? msg.swipe_id : 0;
    const head = typeof msg?.mes === 'string' ? msg.mes.slice(0, 48) : '';
    return {
      refSig: `${sendDate}|${mesLen}|${swipeId}`,
      globalSig: `${index}|${sendDate}|${mesLen}|${swipeId}|${head}`,
    };
  }

  function markMessageSeen(msg, index) {
    if (!msg || typeof msg !== 'object') return;
    const { refSig, globalSig } = buildMessageDedupSig(msg, index);
    let set = seenMsgRefs.get(msg);
    if (!set) {
      set = new Set();
      seenMsgRefs.set(msg, set);
    }
    set.add(refSig);
    seenMsgSigs.add(globalSig);
    if (seenMsgSigs.size > 400) {
      const first = seenMsgSigs.values().next().value;
      if (first !== undefined) seenMsgSigs.delete(first);
    }
  }

  function isMessageAlreadySeen(msg, index) {
    if (!msg || typeof msg !== 'object') return false;
    const { refSig, globalSig } = buildMessageDedupSig(msg, index);
    const refSet = seenMsgRefs.get(msg);
    if (refSet && refSet.has(refSig)) return true;
    return seenMsgSigs.has(globalSig);
  }

  /**
   * Mark all messages currently present in `context.chat` as already-seen so initial load
   * or `CHAT_CHANGED` re-renders never falsely record historical replies as new session turns.
   */
  function seedExistingChatMessages(context) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i];
      if (m && !m.is_user && !m.is_system) {
        markMessageSeen(m, i);
      }
    }
  }

  function recomputeArenaEntryTotals(entry) {
    const prevBilled = entry.turn.billedUsd;
    const prevSaved = entry.turn.subSavedUsd;

    let totalBilled = 0;
    let totalPaygEq = 0;
    let totalSubSaved = 0;
    let totalPrompt = 0;
    let totalCompletion = 0;
    let allExactTokens = true;
    let allExactPaygCost = true;
    let anyPayg = false;
    const modelSet = new Set();

    for (const ci of entry.attempts.values()) {
      totalBilled += Number(ci.billedUsd) || 0;
      totalPaygEq += Number(ci.paygEquivalentUsd) || 0;
      totalSubSaved += Number(ci.subSavedUsd) || 0;
      totalPrompt += Number(ci.promptTokens) || 0;
      totalCompletion += Number(ci.completionTokens) || 0;
      if (!ci.isExactTokens) allExactTokens = false;
      if (ci.billingMode === 'payg') {
        anyPayg = true;
        if (!ci.isExactCost) allExactPaygCost = false;
      }
      if (ci.modelId) modelSet.add(ci.modelId);
    }

    entry.turn.candidateCount = entry.attempts.size;
    entry.turn.billingMode = anyPayg || totalBilled > 0 ? 'payg' : 'sub';
    entry.turn.billedUsd = totalBilled;
    entry.turn.paygEquivalentUsd = totalPaygEq;
    entry.turn.subSavedUsd = totalSubSaved;
    entry.turn.promptTokens = totalPrompt;
    entry.turn.completionTokens = totalCompletion;
    entry.turn.isExactTokens = allExactTokens;
    entry.turn.isExactCost = entry.turn.billingMode === 'sub' ? true : allExactPaygCost;
    entry.turn.models = [...modelSet];
    entry.turn.timestamp = nowFn();

    sessionBilledUsd = Math.max(0, sessionBilledUsd + (totalBilled - prevBilled));
    sessionSubSavedUsd = Math.max(0, sessionSubSavedUsd + (totalSubSaved - prevSaved));

    const existingIdx = recentTurns.indexOf(entry.turn);
    if (existingIdx > 0) {
      recentTurns.splice(existingIdx, 1);
      recentTurns.unshift(entry.turn);
    } else if (existingIdx < 0) {
      pushRecentTurn(entry.turn);
    }
    lastTurn = entry.turn;

    notify();
    return entry.turn;
  }

  function finalizeOpenArenaTurn() {
    openUncommittedArenaEntry = null;
  }

  /**
   * Record or live-update an aggregated multi-card Parallel Arena turn from `runState`.
   * Accumulates ALL generations before the user picks a winner — including single-card
   * retries, single-card model swaps, in-Arena revisions, and full-lineup rerolls on
   * the same uncommitted turn!
   */
  function recordArenaRun(runState) {
    if (!runState || !Array.isArray(runState.candidates)) return null;
    const runId = String(runState.id || `arena-${runState.startedAt || nowFn()}`);
    const chatKey = String(runState.chatId ?? '__default__');

    const finishedWithCost = runState.candidates.filter(
      (c) => c && c.costInfo && typeof c.costInfo === 'object',
    );
    if (finishedWithCost.length === 0) return null;

    let entry = arenaRuns.get(runId);
    let isNewTurn = false;
    if (!entry) {
      if (
        !runState.submittedUserMessage &&
        openUncommittedArenaEntry &&
        openUncommittedArenaEntry.chatKey === chatKey
      ) {
        entry = openUncommittedArenaEntry;
        arenaRuns.set(runId, entry);
      } else {
        isNewTurn = true;
        const turn = {
          kind: 'arena',
          runId,
          candidateCount: 0,
          billingMode: 'sub',
          billedUsd: 0,
          paygEquivalentUsd: 0,
          subSavedUsd: 0,
          promptTokens: 0,
          completionTokens: 0,
          isExactTokens: true,
          isExactCost: true,
          models: [],
          timestamp: nowFn(),
        };
        entry = { turn, attempts: new Map(), chatKey };
        arenaRuns.set(runId, entry);
        openUncommittedArenaEntry = entry;
        sessionTurns += 1;
        pushRecentTurn(turn);
      }
    }

    let changed = isNewTurn;
    for (const cand of finishedWithCost) {
      const ci = cand.costInfo;
      const attemptKey =
        ci.attemptId || `${cand.id}:${cand.modelId}:${cand.finishedAt || cand.content?.length || 0}`;
      if (!entry.attempts.has(attemptKey)) {
        entry.attempts.set(attemptKey, {
          ...ci,
          candId: cand.id,
          modelId: cand.modelId,
          modelName: cand.modelName || cand.modelId,
        });
        changed = true;
      }
    }

    if (!changed) return entry.turn;
    return recomputeArenaEntryTotals(entry);
  }

  /**
   * Record a Revise or Expand helper generation turn (`kind: 'helper'`), or fold an
   * in-Arena candidate revision directly into the open uncommitted Arena turn total.
   */
  function recordHelperGeneration({
    helperAction = 'revise',
    modelId = '',
    modelName = '',
    costInfo = null,
    timestamp = nowFn(),
    foldIntoOpenArena = false,
  } = {}) {
    if (!costInfo || typeof costInfo !== 'object') return null;

    if (foldIntoOpenArena && openUncommittedArenaEntry) {
      helperAttemptSeq += 1;
      const resolvedModelId = modelId || costInfo.modelId || '';
      openUncommittedArenaEntry.attempts.set(`helper-${helperAction}-${nowFn()}-${helperAttemptSeq}`, {
        ...costInfo,
        modelId: resolvedModelId,
        modelName: modelName || costInfo.modelName || resolvedModelId,
      });
      return recomputeArenaEntryTotals(openUncommittedArenaEntry);
    }

    const turn = {
      kind: 'helper',
      helperAction,
      modelId: modelId || costInfo.modelId || '',
      modelName: modelName || costInfo.modelName || modelId || '',
      billingMode: costInfo.billingMode || 'sub',
      billedUsd: Number(costInfo.billedUsd) || 0,
      paygEquivalentUsd: Number(costInfo.paygEquivalentUsd) || 0,
      subSavedUsd: Number(costInfo.subSavedUsd) || 0,
      promptTokens: Number(costInfo.promptTokens) || 0,
      completionTokens: Number(costInfo.completionTokens) || 0,
      isExactTokens: Boolean(costInfo.isExactTokens),
      isExactCost: Boolean(costInfo.isExactCost),
      models: [modelId || costInfo.modelId].filter(Boolean),
      timestamp,
    };

    sessionTurns += 1;
    sessionBilledUsd += turn.billedUsd;
    sessionSubSavedUsd += turn.subSavedUsd;
    pushRecentTurn(turn);
    notify();
    return turn;
  }

  /**
   * Record a 1-Model or 2–4 Model Image Studio / Image Arena generation turn (`kind: 'image'`).
   */
  function recordImageGeneration({
    models = [],
    imageCount = 1,
    billedUsd = 0,
    paygEquivalentUsd = 0,
    subSavedUsd = 0,
    isArena = false,
    timestamp = nowFn(),
  } = {}) {
    const cleanModels = (Array.isArray(models) ? models : [models])
      .map((m) => String(m || '').trim())
      .filter(Boolean);
    const count = Math.max(1, Number(imageCount) || cleanModels.length || 1);
    const billed = Math.max(0, Number(billedUsd) || 0);
    const paygEq = Math.max(0, Number(paygEquivalentUsd) || billed);
    const saved = Math.max(0, Number(subSavedUsd) || (billed === 0 ? paygEq : 0));

    const turn = {
      kind: 'image',
      isArena: Boolean(isArena),
      imageCount: count,
      candidateCount: count,
      modelId: cleanModels[0] || '',
      modelName:
        cleanModels.length === 1
          ? cleanModels[0]
          : cleanModels.length > 1
            ? `${cleanModels.length} models`
            : 'Image Model',
      billingMode: billed > 0 ? 'payg' : 'sub',
      billedUsd: billed,
      paygEquivalentUsd: paygEq,
      subSavedUsd: saved,
      promptTokens: 0,
      completionTokens: 0,
      isExactTokens: true,
      isExactCost: true,
      models: cleanModels,
      timestamp,
    };

    sessionTurns += 1;
    sessionBilledUsd += turn.billedUsd;
    sessionSubSavedUsd += turn.subSavedUsd;
    pushRecentTurn(turn);
    notify();
    return turn;
  }

  /**
   * Track a single-model chat reply from SillyTavern's `MESSAGE_RECEIVED` /
   * `CHARACTER_MESSAGE_RENDERED` events with strict deduplication and skips for
   * `greeting_chapter`, `arena`, `stitched`, and `revision_feedback` commits.
   */
  function recordSingleModelChatMessage({
    context,
    messageIndex = null,
    catalogMap = null,
    openaiMod = null,
  } = {}) {
    const chat = Array.isArray(context?.chat) ? context.chat : null;
    if (!chat || chat.length === 0) return null;

    let idx = Number.isInteger(messageIndex) ? messageIndex : -1;
    if (idx < 0 || idx >= chat.length) {
      for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i] && !chat[i].is_user && !chat[i].is_system) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0 || idx >= chat.length) return null;

    const msg = chat[idx];
    if (!msg || msg.is_user || msg.is_system) return null;
    if (typeof msg.mes !== 'string' || !msg.mes.trim()) return null;

    const activeSwipeExtra =
      Array.isArray(msg.swipe_info) && Number.isInteger(msg.swipe_id)
        ? msg.swipe_info[msg.swipe_id]?.extra || null
        : null;

    if (
      msg?.extra?.api === 'greeting_chapter' ||
      activeSwipeExtra?.api === 'greeting_chapter'
    ) {
      markMessageSeen(msg, idx);
      return null;
    }

    const isArenaOrDerived = activeSwipeExtra
      ? Boolean(
          activeSwipeExtra.arena ||
            activeSwipeExtra.stitched ||
            activeSwipeExtra.revision_feedback,
        )
      : Boolean(msg?.extra?.arena || msg?.extra?.stitched || msg?.extra?.revision_feedback);

    if (isArenaOrDerived) {
      markMessageSeen(msg, idx);
      return null;
    }

    if (isMessageAlreadySeen(msg, idx)) {
      return null;
    }
    markMessageSeen(msg, idx);

    const oai = getOaiSettings(context, openaiMod) || {};
    const maxContextTokens =
      toFinitePositive(oai.openai_max_context) || DEFAULT_MAX_CONTEXT_TOKENS;

    let estimatedPromptTokens = 0;
    for (let i = 0; i < idx; i++) {
      const prev = chat[i];
      if (!prev || prev.is_system || typeof prev.mes !== 'string' || !prev.mes) continue;
      estimatedPromptTokens += estimateTokensFromText(prev.mes);
      if (estimatedPromptTokens >= maxContextTokens) {
        estimatedPromptTokens = maxContextTokens;
        break;
      }
    }

    const exactTokenCount = toFinitePositive(
      activeSwipeExtra?.token_count ?? msg?.extra?.token_count,
    );
    const reasoningText = activeSwipeExtra?.reasoning || msg?.extra?.reasoning || '';
    const estimatedCompTokens =
      exactTokenCount !== null
        ? exactTokenCount
        : estimateTokensFromText(msg.mes) + estimateTokensFromText(reasoningText);

    const modelId = activeSwipeExtra?.model || msg?.extra?.model || oai?.nanogpt_model || '';
    const meta = catalogMap?.get?.(modelId) || null;
    const isPaygBilled = Boolean(oai?.nanogpt_payg_override) || meta?.tier === 'payg';

    const costInfo = calculateGenerationCost({
      modelId,
      catalogMap,
      isPaygBilled,
      usage: null,
      overridePromptTokens: estimatedPromptTokens,
      overrideCompletionTokens: estimatedCompTokens,
    });

    const turn = {
      kind: 'chat',
      modelId,
      modelName: meta?.name || modelId || 'Chat Model',
      billingMode: costInfo.billingMode,
      billedUsd: costInfo.billedUsd,
      paygEquivalentUsd: costInfo.paygEquivalentUsd,
      subSavedUsd: costInfo.subSavedUsd,
      promptTokens: costInfo.promptTokens,
      completionTokens: costInfo.completionTokens,
      isExactTokens: false,
      isExactCost: costInfo.isExactCost,
      models: modelId ? [modelId] : [],
      timestamp: nowFn(),
    };

    openUncommittedArenaEntry = null;
    sessionTurns += 1;
    sessionBilledUsd += turn.billedUsd;
    sessionSubSavedUsd += turn.subSavedUsd;
    pushRecentTurn(turn);
    notify();
    return turn;
  }

  async function fetchSubscriptionUsage(apiKey) {
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'x-api-key': apiKey,
    };
    let res = await fetchImpl(NANOGPT_SUB_USAGE_URL, { method: 'GET', headers });
    if (res.status === 401 || res.status === 403) {
      res = await fetchImpl(NANOGPT_SUB_USAGE_FALLBACK_URL, { method: 'GET', headers });
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 140);
      } catch {
        // Ignore
      }
      throw new Error(`Quota HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    const json = await res.json();
    return parseSubscriptionUsageResponse(json);
  }

  async function fetchBalance(apiKey) {
    const res = await fetchImpl(NANOGPT_CHECK_BALANCE_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'x-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 140);
      } catch {
        // Ignore
      }
      throw new Error(`Balance HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    const json = await res.json();
    return parseBalanceResponse(json);
  }

  /**
   * Poll NanoGPT live Subscription Quota and USD Balance in parallel.
   * Cleanly skips when no device-local API key is stored and throttles automatic refreshes
   * to at most once every `4000ms` unless `force === true`. Zero background intervals!
   */
  async function refreshAccountUsage({ force = false } = {}) {
    const apiKey = readApiKey();
    if (!apiKey) {
      return { skipped: true, reason: 'no_key', summary: getSummary() };
    }

    const now = nowFn();
    if (!force && inFlightRefresh) {
      return inFlightRefresh;
    }
    if (!force && lastPollAttemptAt > 0 && now - lastPollAttemptAt < throttleMs) {
      return { skipped: true, reason: 'throttled', summary: getSummary() };
    }

    lastPollAttemptAt = now;
    accountState.isLoading = true;
    notify();

    const promise = (async () => {
      try {
        const [subRes, balRes] = await Promise.allSettled([
          fetchSubscriptionUsage(apiKey),
          fetchBalance(apiKey),
        ]);

        const errors = [];
        if (subRes.status === 'fulfilled') {
          accountState.subscription = subRes.value;
          accountState.buckets = subRes.value.buckets;
          accountState.primaryQuota = subRes.value.primaryQuota;
        } else {
          errors.push(subRes.reason?.message || String(subRes.reason || 'Quota fetch failed'));
        }

        if (balRes.status === 'fulfilled') {
          accountState.usdBalance = balRes.value.usdBalance;
          accountState.nanoBalance = balRes.value.nanoBalance;
        } else {
          errors.push(balRes.reason?.message || String(balRes.reason || 'Balance fetch failed'));
        }

        accountState.lastFetchedAt = nowFn();
        accountState.lastError = errors.length > 0 ? errors.join(' · ') : null;

        return {
          skipped: false,
          ok: errors.length === 0,
          partial: errors.length === 1,
          error: accountState.lastError,
          summary: getSummary(),
        };
      } finally {
        accountState.isLoading = false;
        inFlightRefresh = null;
        notify();
      }
    })();

    inFlightRefresh = promise;
    return promise;
  }

  function resetSession() {
    lastTurn = null;
    sessionBilledUsd = 0;
    sessionSubSavedUsd = 0;
    sessionTurns = 0;
    recentTurns = [];
    arenaRuns.clear();
    openUncommittedArenaEntry = null;
    notify();
  }

  function getSummary() {
    const account = {
      hasKey: hasApiKey(),
      isLoading: accountState.isLoading,
      lastFetchedAt: accountState.lastFetchedAt,
      lastError: accountState.lastError,
      subscription: accountState.subscription,
      buckets: accountState.buckets.map((b) => ({ ...b })),
      primaryQuota: accountState.primaryQuota ? { ...accountState.primaryQuota } : null,
      usdBalance: accountState.usdBalance,
      nanoBalance: accountState.nanoBalance,
    };
    const summary = {
      lastTurn: lastTurn ? { ...lastTurn, models: [...(lastTurn.models || [])] } : null,
      sessionBilledUsd,
      sessionSubSavedUsd,
      sessionTurns,
      recentTurns: recentTurns.map((t) => ({ ...t, models: [...(t.models || [])] })),
      account,
    };
    summary.pillLabel = formatUsagePillLabel(summary);
    return summary;
  }

  return {
    getApiKey: readApiKey,
    hasApiKey,
    setApiKey,
    clearApiKey,
    recordArenaRun,
    recordHelperGeneration,
    recordImageGeneration,
    recordSingleModelChatMessage,
    finalizeOpenArenaTurn,
    seedExistingChatMessages,
    refreshAccountUsage,
    resetSession,
    getSummary,
  };
}
