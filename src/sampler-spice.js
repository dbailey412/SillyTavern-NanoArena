import { getOaiSettings } from './curator-sync.js';
import { classifyModelReasoning, normalizeReasoningEffort } from './reasoning.js';
import { normalizePresetName, normalizeSamplerProfile, normalizeSamplerSpiceMode, saveExtensionSettings } from './settings.js';

export const SAMPLER_PROFILE_META = Object.freeze({
  grounded: {
    id: 'grounded',
    label: 'Grounded / Crisp',
    shortLabel: '❄️ Grounded',
    badge: '❄️ Grounded',
  },
  balanced: {
    id: 'balanced',
    label: 'Preset Baseline',
    shortLabel: '⚖️ Baseline',
    badge: '⚖️ Baseline',
  },
  expressive: {
    id: 'expressive',
    label: 'Expressive / Coupled-Hot',
    shortLabel: '🔥 Expressive',
    badge: '🔥 Expressive',
  },
});

const CLAUDE_RE = /^(?:anthropic\/)?claude-/i;
const OPENAI_REASONING_RE = /(^|\/)(o1|o3|o4|gpt-5|gpt-6)/i;
const CHAT_LATEST_RE = /chat-latest/i;
const THINKING_RE = /(?:[:\-_])thinking\b/i;
const THINKING_VARIANT_RE = /(?:^|[\/\-_])(thinking|deepseek-r1|qwq)(?:$|[\/\-_.:])/i;
const STRICT_PROPRIETARY_RE = /^(openai|anthropic|google)\//i;

const SAMPLING_KEY_NAMES = new Set([
  'temperature',
  'top_p',
  'min_p',
  'top_k',
  'top_a',
  'presence_penalty',
  'frequency_penalty',
  'repetition_penalty',
]);

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function roundTo(val, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function jitter(min, max, rng = Math.random) {
  return min + rng() * (max - min);
}

function finiteNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

/**
 * Inspect NanoGPT catalog entry (`supported_parameters` & `sampling_parameters`)
 * and build a unified set of supported parameter names.
 * On `automatic_routes` (when `nanogpt_provider` is Auto/empty), avoids unioning
 * incompatible sub-provider parameters so Auto routing never sends unsupported samplers.
 */
export function extractSupportedParameterInfo(modelMeta, { provider = '' } = {}) {
  const topParams = new Set();
  const samplingParams = new Set();
  const providerParams = new Set();

  if (Array.isArray(modelMeta?.supported_parameters)) {
    for (const p of modelMeta.supported_parameters) {
      if (typeof p === 'string') topParams.add(p);
    }
  }

  const sp = modelMeta?.sampling_parameters;
  if (sp && typeof sp === 'object') {
    if (Array.isArray(sp.supported_parameters)) {
      for (const p of sp.supported_parameters) {
        if (typeof p === 'string') samplingParams.add(p);
      }
    }
    if (Array.isArray(sp.provider_supported_parameters)) {
      for (const p of sp.provider_supported_parameters) {
        if (typeof p === 'string') providerParams.add(p);
      }
    }
    if (Array.isArray(sp.providers)) {
      for (const prov of sp.providers) {
        if (Array.isArray(prov?.supported_parameters)) {
          for (const p of prov.supported_parameters) {
            if (typeof p === 'string') providerParams.add(p);
          }
        }
      }
    }
  }

  const hasPinnedProvider = Boolean(String(provider || '').trim());
  const isAutoRoutes = sp?.scope === 'automatic_routes' && !hasPinnedProvider;
  const includeProviderUnion = hasPinnedProvider && !isAutoRoutes;
  const spStatus = typeof sp?.status === 'string' ? sp.status : '';
  const isPartial = spStatus === 'partial';
  const isUnknown = spStatus === 'unknown';

  // For `automatic_routes` with Auto provider, top-level `sampling_parameters.supported_parameters`
  // is the safe provider intersection; never pollute it with single-provider union keys.
  const allParams = isAutoRoutes && samplingParams.size > 0
    ? new Set([
        ...[...topParams].filter((p) => !SAMPLING_KEY_NAMES.has(p)),
        ...samplingParams,
      ])
    : new Set([
        ...topParams,
        ...samplingParams,
        ...(includeProviderUnion ? providerParams : []),
      ]);

  const hasAnyTopSampling = [...topParams].some((p) => SAMPLING_KEY_NAMES.has(p));
  const declaredSampling =
    !isPartial &&
    !isUnknown &&
    (spStatus === 'declared' || samplingParams.size > 0 || hasAnyTopSampling);

  return {
    topParams,
    samplingParams,
    providerParams,
    allParams,
    isPartial,
    isUnknown,
    isAutoRoutes,
    spStatus,
    declaredSampling,
    constraints: sp?.constraints && typeof sp.constraints === 'object' ? sp.constraints : null,
  };
}

/**
 * Classify a model into one of four safe sampler regimes:
 * - `'claude'`: vary `temperature` ONLY (`[0.65, 1.0]`, or `1.0` + `reasoning_effort` when thinking is active), never pair with `top_p` or penalties.
 * - `'openai_reasoning'`: vary `reasoning_effort` (`low | medium | high`), omit `temperature`/`top_p`.
 * - `'thinking'`: tight `temperature` band (`[0.65, 0.95]`) + light `presence_penalty` (`[0, 0.20]`).
 * - `'open_rp'`: coupled inverse tail-trimming (`temperature`, `min_p`, `top_p`, gentle penalties, capped `repetition_penalty <= 1.06`).
 */
export function classifySamplerRegime(modelId, modelMeta = null, options = {}) {
  const id = String(modelId || '').trim();
  const ownedBy = String(modelMeta?.owned_by || '').trim().toLowerCase();
  const paramInfo = extractSupportedParameterInfo(modelMeta, options);

  if (CLAUDE_RE.test(id) || ownedBy === 'anthropic') {
    return 'claude';
  }

  if (OPENAI_REASONING_RE.test(id) && !CHAT_LATEST_RE.test(id)) {
    return 'openai_reasoning';
  }

  const hasAnySamplingKey = [...paramInfo.allParams].some((p) => SAMPLING_KEY_NAMES.has(p));
  if (
    paramInfo.topParams.has('reasoning_effort') &&
    paramInfo.spStatus === 'declared' &&
    !hasAnySamplingKey
  ) {
    return 'openai_reasoning';
  }

  if (THINKING_RE.test(id) || THINKING_VARIANT_RE.test(id)) {
    return 'thinking';
  }

  return 'open_rp';
}

function isParamSupported(paramName, regime, modelId, paramInfo) {
  if (regime === 'claude') return paramName === 'temperature';
  if (regime === 'openai_reasoning') return paramName === 'reasoning_effort';

  const id = String(modelId || '').trim();
  const isStrictProprietary = STRICT_PROPRIETARY_RE.test(id);

  if (regime === 'thinking') {
    if (paramName === 'temperature') return true;
    if (paramName === 'presence_penalty') {
      if (paramInfo.allParams.has('presence_penalty')) return true;
      return !paramInfo.declaredSampling;
    }
    return false;
  }

  // open_rp
  if (paramName === 'temperature') return true;
  if (paramName === 'top_p') {
    if (paramInfo.allParams.has('top_p')) return true;
    return !paramInfo.declaredSampling;
  }
  if (paramName === 'min_p') {
    if (paramInfo.allParams.has('min_p')) return true;
    return !paramInfo.declaredSampling && !isStrictProprietary;
  }
  if (paramName === 'presence_penalty' || paramName === 'frequency_penalty') {
    if (paramInfo.allParams.has(paramName)) return true;
    return !paramInfo.declaredSampling;
  }
  if (paramName === 'repetition_penalty') {
    if (paramInfo.allParams.has('repetition_penalty')) return true;
    return !paramInfo.declaredSampling && !isStrictProprietary;
  }

  return false;
}

/**
 * Format a compact human-readable sampler recipe string for Arena cards & swipe metadata.
 */
export function formatSamplerSummary(overrides, { regime = 'open_rp', isBaseline = false } = {}) {
  if (!overrides || typeof overrides !== 'object') return isBaseline ? 'Preset Baseline' : '';

  if (regime === 'openai_reasoning' && overrides.reasoning_effort) {
    return `effort:${overrides.reasoning_effort}`;
  }

  const parts = [];
  if (typeof overrides.temperature === 'number') {
    parts.push(`T:${overrides.temperature.toFixed(2)}`);
  }
  if (typeof overrides.top_p === 'number') {
    parts.push(`topP:${overrides.top_p.toFixed(2)}`);
  }
  if (typeof overrides.min_p === 'number') {
    parts.push(`minP:${overrides.min_p.toFixed(2)}`);
  }
  if (typeof overrides.presence_penalty === 'number' && overrides.presence_penalty > 0) {
    parts.push(`pres:${overrides.presence_penalty.toFixed(2)}`);
  }
  if (typeof overrides.frequency_penalty === 'number' && overrides.frequency_penalty > 0) {
    parts.push(`freq:${overrides.frequency_penalty.toFixed(2)}`);
  }
  if (typeof overrides.repetition_penalty === 'number' && overrides.repetition_penalty > 1) {
    parts.push(`rep:${overrides.repetition_penalty.toFixed(2)}`);
  }
  if (overrides.reasoning_effort) {
    parts.push(`effort:${overrides.reasoning_effort}`);
  }

  const core = parts.join(' · ');
  if (regime === 'claude') {
    const label = core ? `${core} (Claude-safe)` : 'Claude-safe';
    return isBaseline ? `Preset Baseline · ${label}` : label;
  }
  if (regime === 'thinking') {
    const label = core ? `${core} (Thinking-safe)` : 'Thinking-safe';
    return isBaseline ? `Preset Baseline · ${label}` : label;
  }
  if (isBaseline) {
    return core ? `Preset Baseline (${core})` : 'Preset Baseline';
  }
  return core;
}

function pickEffortFromList(allowedEfforts, profile, rng = Math.random) {
  const list =
    Array.isArray(allowedEfforts) && allowedEfforts.length > 0
      ? allowedEfforts
      : ['low', 'medium', 'high'];
  if (profile === 'grounded') return list[0];
  if (profile === 'expressive') return list[list.length - 1];
  if (profile === 'balanced') {
    if (list.includes('medium')) return 'medium';
    return list[Math.floor((list.length - 1) / 2)];
  }
  return list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
}

function buildUnsupportedStripKeys(regime, modelId, paramInfo) {
  const keys = ['top_a'];
  for (const key of SAMPLING_KEY_NAMES) {
    if (!isParamSupported(key, regime, modelId, paramInfo) && !keys.includes(key)) {
      keys.push(key);
    }
  }
  return keys;
}

function getConstraintBounds(constraints, key) {
  if (!constraints || typeof constraints !== 'object') return null;
  const entry = constraints[key];
  if (entry && typeof entry === 'object') {
    const min = finiteNumber(entry.min ?? entry.minimum);
    const max = finiteNumber(entry.max ?? entry.maximum);
    if (min !== null || max !== null) return { min, max };
  }
  const minFlat = finiteNumber(constraints[`min_${key}`]);
  const maxFlat = finiteNumber(constraints[`max_${key}`]);
  if (minFlat !== null || maxFlat !== null) return { min: minFlat, max: maxFlat };
  return null;
}

function clampByConstraints(value, key, constraints) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  const bounds = getConstraintBounds(constraints, key);
  if (!bounds) return value;
  let next = value;
  if (bounds.min !== null && next < bounds.min) next = bounds.min;
  if (bounds.max !== null && next > bounds.max) next = bounds.max;
  return next;
}

/**
 * Compute model-aware coupled sampler overrides for a single Arena slot.
 *
 * When `samplerProfile` is specified (`'grounded' | 'balanced' | 'expressive'`), uses
 * deterministic-band profiles for `🎲 Sampler Arena`. Otherwise uses `spiceMode`
 * (`'off' | 'subtle' | 'wildcard'`).
 */
export function computeSlotSamplerSpice({
  modelId,
  modelMeta = null,
  baseSettings = {},
  spiceMode = 'off',
  samplerProfile = null,
  slotReasoningEffort = null,
  rng = Math.random,
} = {}) {
  const mode = normalizeSamplerSpiceMode(spiceMode);
  const profile = normalizeSamplerProfile(samplerProfile);
  const provider = baseSettings?.nanogpt_provider || '';
  const paramInfo = extractSupportedParameterInfo(modelMeta, { provider });
  const regime = classifySamplerRegime(modelId, modelMeta, { provider });
  const reasoningInfo = classifyModelReasoning(modelMeta, modelId);
  const profileMeta = profile ? SAMPLER_PROFILE_META[profile] : null;

  if (!profile && mode === 'off') {
    return {
      active: false,
      regime,
      samplerProfile: null,
      samplerProfileLabel: '',
      isBaseline: false,
      samplerOverrides: {},
      stripKeys: [],
      samplerSummary: '',
    };
  }

  const baseTemp = finiteNumber(baseSettings?.temp_openai) ?? 0.95;
  const baseTopP = finiteNumber(baseSettings?.top_p_openai) ?? 0.95;
  const baseMinP = finiteNumber(baseSettings?.min_p_openai);
  const basePres = finiteNumber(baseSettings?.presence_penalty_openai);
  const baseFreq = finiteNumber(baseSettings?.frequency_penalty_openai);
  const baseRep = finiteNumber(baseSettings?.repetition_penalty_openai);

  // 1. OpenAI Reasoning models (o1/o3/o4/gpt-5/gpt-6 non-chat-latest or declared reasoning_effort-only catalog)
  if (regime === 'openai_reasoning') {
    const stripKeys = [
      'temperature',
      'top_p',
      'min_p',
      'top_k',
      'top_a',
      'repetition_penalty',
      'frequency_penalty',
      'presence_penalty',
    ];
    const effort = pickEffortFromList(reasoningInfo.positiveEfforts, profile, rng);
    const samplerOverrides = { reasoning_effort: effort };
    return {
      active: true,
      regime,
      samplerProfile: profile,
      samplerProfileLabel: profileMeta?.label || '',
      isBaseline: profile === 'balanced',
      samplerOverrides,
      stripKeys,
      samplerSummary: formatSamplerSummary(samplerOverrides, { regime }),
    };
  }

  // 2. Claude family: strictly omit top_p & all other samplers.
  //    When Claude thinking is required or active, temperature MUST be 1.0 (vary reasoning_effort instead!).
  if (regime === 'claude') {
    const stripKeys = [
      'top_p',
      'min_p',
      'top_k',
      'top_a',
      'repetition_penalty',
      'frequency_penalty',
      'presence_penalty',
    ];
    const explicitEffort = normalizeReasoningEffort(slotReasoningEffort);
    const presetEffort = normalizeReasoningEffort(
      baseSettings?.reasoning_effort ?? baseSettings?.openai_reasoning_effort ?? null,
    );
    const effectiveEffort = explicitEffort ?? presetEffort;
    const claudeThinkingActive = Boolean(
      reasoningInfo.required ||
        (reasoningInfo.capable && effectiveEffort && effectiveEffort !== 'none'),
    );
    const isBaseline = profile === 'balanced';

    if (claudeThinkingActive) {
      const samplerOverrides = { temperature: 1.0 };
      if (reasoningInfo.acceptsEffortParam) {
        samplerOverrides.reasoning_effort = pickEffortFromList(
          reasoningInfo.positiveEfforts,
          profile,
          rng,
        );
      }
      return {
        active: true,
        regime,
        samplerProfile: profile,
        samplerProfileLabel: profileMeta?.label || '',
        isBaseline,
        samplerOverrides,
        stripKeys,
        samplerSummary: formatSamplerSummary(samplerOverrides, { regime, isBaseline }),
      };
    }

    let temp;
    if (profile === 'grounded') {
      temp = 0.74;
    } else if (profile === 'balanced') {
      temp = clamp(roundTo(baseTemp, 2), 0.65, 1.0);
    } else if (profile === 'expressive') {
      temp = 0.98;
    } else if (mode === 'subtle') {
      const anchor = clamp(baseTemp, 0.72, 1.0);
      temp = clamp(roundTo(anchor + jitter(-0.08, 0.08, rng), 2), 0.72, 1.0);
    } else {
      temp = clamp(roundTo(0.72 + rng() * (1.0 - 0.72), 2), 0.65, 1.0);
    }
    temp = roundTo(clampByConstraints(temp, 'temperature', paramInfo.constraints), 2);

    const samplerOverrides = { temperature: temp };
    return {
      active: true,
      regime,
      samplerProfile: profile,
      samplerProfileLabel: profileMeta?.label || '',
      isBaseline,
      samplerOverrides,
      stripKeys,
      samplerSummary: formatSamplerSummary(samplerOverrides, { regime, isBaseline }),
    };
  }

  // 3. Thinking / reasoning-locked variants that still accept temperature
  if (regime === 'thinking') {
    const stripKeys = buildUnsupportedStripKeys(regime, modelId, paramInfo);
    const supportsPres = isParamSupported('presence_penalty', regime, modelId, paramInfo);
    const isBaseline = profile === 'balanced';
    const samplerOverrides = {};

    if (profile === 'grounded') {
      samplerOverrides.temperature = 0.68;
      if (supportsPres) samplerOverrides.presence_penalty = 0;
    } else if (profile === 'balanced') {
      samplerOverrides.temperature = clamp(roundTo(baseTemp, 2), 0.65, 0.95);
      if (supportsPres && basePres !== null && basePres > 0) {
        samplerOverrides.presence_penalty = clamp(roundTo(basePres, 2), 0, 0.2);
      }
    } else if (profile === 'expressive') {
      samplerOverrides.temperature = 0.92;
      if (supportsPres) samplerOverrides.presence_penalty = 0.16;
    } else if (mode === 'subtle') {
      const anchor = clamp(baseTemp, 0.65, 0.95);
      samplerOverrides.temperature = clamp(roundTo(anchor + jitter(-0.07, 0.07, rng), 2), 0.65, 0.95);
      if (supportsPres) {
        const presAnchor = clamp(basePres ?? 0.05, 0, 0.2);
        samplerOverrides.presence_penalty = clamp(
          roundTo(presAnchor + jitter(-0.04, 0.05, rng), 2),
          0,
          0.2,
        );
      }
    } else {
      samplerOverrides.temperature = clamp(roundTo(0.65 + rng() * 0.3, 2), 0.65, 0.95);
      if (supportsPres) {
        samplerOverrides.presence_penalty = clamp(roundTo(rng() * 0.2, 2), 0, 0.2);
      }
    }

    if (typeof samplerOverrides.temperature === 'number') {
      samplerOverrides.temperature = roundTo(
        clampByConstraints(samplerOverrides.temperature, 'temperature', paramInfo.constraints),
        2,
      );
    }

    return {
      active: true,
      regime,
      samplerProfile: profile,
      samplerProfileLabel: profileMeta?.label || '',
      isBaseline,
      samplerOverrides,
      stripKeys,
      samplerSummary: formatSamplerSummary(samplerOverrides, { regime, isBaseline }),
    };
  }

  // 4. Open RP family (DeepSeek, GLM, Kimi, Qwen, Gemma, Llama, Mistral, MiniMax, Grok, etc.)
  const stripKeys = buildUnsupportedStripKeys(regime, modelId, paramInfo);
  const supportsTopP = isParamSupported('top_p', regime, modelId, paramInfo);
  const supportsMinP = isParamSupported('min_p', regime, modelId, paramInfo);
  const supportsPres = isParamSupported('presence_penalty', regime, modelId, paramInfo);
  const supportsFreq = isParamSupported('frequency_penalty', regime, modelId, paramInfo);
  const supportsRep = isParamSupported('repetition_penalty', regime, modelId, paramInfo);

  // Preset Baseline profile: exact unmodified preset samplers (still strips declared-unsupported keys)
  if (profile === 'balanced') {
    const baselineSnapshot = {
      temperature: roundTo(clampByConstraints(baseTemp, 'temperature', paramInfo.constraints), 2),
      ...(supportsTopP ? { top_p: roundTo(clampByConstraints(baseTopP, 'top_p', paramInfo.constraints), 2) } : {}),
      ...(supportsMinP && baseMinP !== null && baseMinP > 0 ? { min_p: roundTo(baseMinP, 3) } : {}),
      ...(supportsPres && basePres !== null && basePres !== 0
        ? { presence_penalty: roundTo(basePres, 2) }
        : {}),
      ...(supportsFreq && baseFreq !== null && baseFreq !== 0
        ? { frequency_penalty: roundTo(baseFreq, 2) }
        : {}),
      ...(supportsRep && baseRep !== null && baseRep !== 1
        ? { repetition_penalty: roundTo(baseRep, 2) }
        : {}),
    };
    return {
      active: true,
      regime,
      samplerProfile: 'balanced',
      samplerProfileLabel: profileMeta.label,
      isBaseline: true,
      samplerOverrides: {}, // Do not alter supported preset samplers on wire!
      baselineSnapshot,
      stripKeys,
      samplerSummary: formatSamplerSummary(baselineSnapshot, { regime, isBaseline: true }),
    };
  }

  if (profile === 'grounded') {
    const samplerOverrides = {
      temperature: 0.78,
      ...(supportsTopP ? { top_p: 0.92 } : {}),
      ...(supportsMinP ? { min_p: 0.04 } : {}),
      ...(supportsPres ? { presence_penalty: 0 } : {}),
      ...(supportsFreq ? { frequency_penalty: 0 } : {}),
      ...(supportsRep ? { repetition_penalty: 1.0 } : {}),
    };
    return {
      active: true,
      regime,
      samplerProfile: 'grounded',
      samplerProfileLabel: profileMeta.label,
      isBaseline: false,
      samplerOverrides,
      stripKeys,
      samplerSummary: formatSamplerSummary(samplerOverrides, { regime }),
    };
  }

  if (profile === 'expressive') {
    const temp = 1.2;
    const samplerOverrides = {
      temperature: temp,
      ...(supportsTopP ? { top_p: 0.89 } : {}),
      ...(supportsMinP ? { min_p: 0.09 } : {}),
      ...(supportsPres ? { presence_penalty: 0.22 } : {}),
      ...(supportsFreq ? { frequency_penalty: 0.12 } : {}),
      ...(supportsRep ? { repetition_penalty: 1.04 } : {}),
    };
    return {
      active: true,
      regime,
      samplerProfile: 'expressive',
      samplerProfileLabel: profileMeta.label,
      isBaseline: false,
      samplerOverrides,
      stripKeys,
      samplerSummary: formatSamplerSummary(samplerOverrides, { regime }),
    };
  }

  // Random coupled roll: Subtle (±0.10) or Wildcard Safe-Band ([0.75, 1.26])
  let temp;
  if (mode === 'subtle') {
    const anchor = clamp(baseTemp, 0.72, 1.18);
    temp = clamp(roundTo(anchor + jitter(-0.1, 0.1, rng), 2), 0.72, 1.18);
  } else {
    temp = clamp(roundTo(0.75 + rng() * (1.26 - 0.75), 2), 0.75, 1.26);
  }

  // Inverse Tail-Coupling Rule (Anti-Word-Soup Math)
  const h = clamp((temp - 0.85) / 0.4, 0, 1);

  const samplerOverrides = { temperature: temp };

  if (supportsMinP) {
    samplerOverrides.min_p = clamp(
      roundTo(0.03 + 0.07 * h + jitter(-0.01, 0.015, rng), 3),
      0.02,
      0.12,
    );
  }

  if (supportsTopP) {
    samplerOverrides.top_p = clamp(
      roundTo(0.96 - 0.07 * h + jitter(-0.02, 0.02, rng), 2),
      0.86,
      0.98,
    );
  }

  if (supportsPres) {
    samplerOverrides.presence_penalty = clamp(
      roundTo(0.04 + 0.22 * h + jitter(-0.04, 0.04, rng), 2),
      0.0,
      0.3,
    );
  }

  if (supportsFreq) {
    samplerOverrides.frequency_penalty = clamp(
      roundTo(0.02 + 0.18 * h + jitter(-0.02, 0.05, rng), 2),
      0.0,
      0.25,
    );
  }

  if (supportsRep) {
    samplerOverrides.repetition_penalty = clamp(
      roundTo(1.0 + 0.04 * h + jitter(0, 0.02, rng), 2),
      1.0,
      1.06,
    );
  }

  return {
    active: true,
    regime,
    samplerProfile: null,
    samplerProfileLabel: '',
    isBaseline: false,
    samplerOverrides,
    stripKeys,
    samplerSummary: formatSamplerSummary(samplerOverrides, { regime }),
  };
}

/**
 * Apply computed sampler overrides onto an outbound `generateData` payload,
 * strictly stripping unsupported/conflicting keys for that model's regime.
 */
export function applySamplerOverridesToPayload(generateData, spiceResult) {
  if (!generateData || typeof generateData !== 'object' || !spiceResult?.active) {
    return generateData;
  }

  const next = { ...generateData };

  if (Array.isArray(spiceResult.stripKeys)) {
    for (const key of spiceResult.stripKeys) {
      delete next[key];
    }
  }

  if (spiceResult.samplerOverrides && typeof spiceResult.samplerOverrides === 'object') {
    for (const [key, val] of Object.entries(spiceResult.samplerOverrides)) {
      if (val !== undefined && val !== null) {
        next[key] = val;
      }
    }
  }

  return next;
}

/**
 * Build the 3 deterministic-band Arena slots for 1-Tap `🎲 Sampler Arena (3 Coupled Vibes)`.
 */
export function buildSamplerArenaSlots({ modelId, presetName = null } = {}) {
  const cleanModel = typeof modelId === 'string' ? modelId.trim() : '';
  if (!cleanModel) return [];
  const cleanPreset = normalizePresetName(presetName);
  const stamp = Date.now().toString(36);
  return [
    {
      id: `sa-grounded-${stamp}`,
      modelId: cleanModel,
      presetName: cleanPreset,
      samplerProfile: 'grounded',
    },
    {
      id: `sa-balanced-${stamp}`,
      modelId: cleanModel,
      presetName: cleanPreset,
      samplerProfile: 'balanced',
    },
    {
      id: `sa-expressive-${stamp}`,
      modelId: cleanModel,
      presetName: cleanPreset,
      samplerProfile: 'expressive',
    },
  ];
}

const OVERRIDE_TO_OAI_MAP = [
  { payloadKey: 'temperature', oaiKey: 'temp_openai', domId: 'temp_openai' },
  { payloadKey: 'top_p', oaiKey: 'top_p_openai', domId: 'top_p_openai' },
  { payloadKey: 'min_p', oaiKey: 'min_p_openai', domId: 'min_p_openai' },
  { payloadKey: 'presence_penalty', oaiKey: 'presence_penalty_openai', domId: 'presence_penalty_openai' },
  { payloadKey: 'frequency_penalty', oaiKey: 'frequency_penalty_openai', domId: 'frequency_penalty_openai' },
  { payloadKey: 'repetition_penalty', oaiKey: 'repetition_penalty_openai', domId: 'repetition_penalty_openai' },
  { payloadKey: 'reasoning_effort', oaiKey: 'reasoning_effort', domId: 'openai_reasoning_effort' },
];

/**
 * Always-on outbound sampler sanitizer (runs even when `spiceMode === 'off'`):
 * - Anthropic Claude: always strips `top_p`/`min_p`/`top_k`/`top_a`/penalties, clamps `temperature <= 1.0`,
 *   and forces `temperature = 1.0` whenever Claude thinking is required or active!
 * - OpenAI Reasoning: strips unsupported sampling parameters when sending to o1/o3/o4/gpt-5/gpt-6.
 * - Strict / declared routes: strips unsupported samplers from preset payloads.
 * - Honors `sampling_parameters.constraints` (`temperature`, `top_p`, `max_tokens`, etc.) and `max_output_tokens`.
 */
export function sanitizeOutboundSamplersForModel(
  generateData,
  {
    modelId = '',
    modelMeta = null,
    baseSettings = null,
    reasoningInfo = null,
  } = {},
) {
  if (!generateData || typeof generateData !== 'object') return generateData;
  const next = { ...generateData };
  const provider = next.nanogpt_provider || baseSettings?.nanogpt_provider || '';
  const paramInfo = extractSupportedParameterInfo(modelMeta, { provider });
  const regime = classifySamplerRegime(modelId, modelMeta, { provider });
  const rInfo = reasoningInfo || classifyModelReasoning(modelMeta, modelId);

  if (regime === 'claude') {
    for (const forbidden of [
      'top_p',
      'min_p',
      'top_k',
      'top_a',
      'repetition_penalty',
      'frequency_penalty',
      'presence_penalty',
    ]) {
      delete next[forbidden];
    }
    const thinkingActive = Boolean(
      rInfo.required ||
        (typeof next.reasoning_effort === 'string' && next.reasoning_effort !== 'none') ||
        next.include_reasoning === true ||
        (next.thinking && typeof next.thinking === 'object' && next.thinking.type !== 'disabled'),
    );
    if (thinkingActive) {
      next.temperature = 1.0;
    } else if (typeof next.temperature === 'number' && Number.isFinite(next.temperature)) {
      next.temperature = roundTo(clamp(next.temperature, 0, 1.0), 3);
    }
  } else if (regime === 'openai_reasoning') {
    for (const forbidden of SAMPLING_KEY_NAMES) {
      delete next[forbidden];
    }
  } else if (paramInfo.declaredSampling) {
    for (const key of SAMPLING_KEY_NAMES) {
      if (key in next && !isParamSupported(key, regime, modelId, paramInfo)) {
        delete next[key];
      }
    }
  }

  // Enforce declared `sampling_parameters.constraints`
  if (paramInfo.constraints) {
    for (const key of [...SAMPLING_KEY_NAMES, 'max_tokens']) {
      if (typeof next[key] === 'number' && Number.isFinite(next[key])) {
        const clamped = clampByConstraints(next[key], key, paramInfo.constraints);
        next[key] = key === 'max_tokens' || key === 'top_k' ? Math.round(clamped) : roundTo(clamped, 3);
      }
    }
  }

  // Enforce `max_output_tokens` ceiling when catalog declares it
  if (
    typeof modelMeta?.max_output_tokens === 'number' &&
    modelMeta.max_output_tokens > 0 &&
    typeof next.max_tokens === 'number' &&
    next.max_tokens > modelMeta.max_output_tokens
  ) {
    next.max_tokens = Math.floor(modelMeta.max_output_tokens);
  }

  return next;
}

/**
 * Copy a candidate's winning `samplerOverrides` directly into SillyTavern's active
 * `oai_settings` (and corresponding DOM inputs when present) in 1 tap!
 * Neutralizes conflicting samplers when applying `'claude'` or `'openai_reasoning'` recipes.
 */
export function applySamplersToActiveSettings(
  samplerOverrides,
  { context, openaiMod, doc = globalThis.document, regime = null } = {},
) {
  if (!samplerOverrides || typeof samplerOverrides !== 'object') {
    return { applied: false, appliedKeys: [], summary: '' };
  }
  const oai = getOaiSettings(context, openaiMod);
  if (!oai) {
    return { applied: false, appliedKeys: [], summary: '' };
  }

  const syncDomInput = (domId, val) => {
    const inputEl = doc?.getElementById?.(domId);
    if (inputEl && 'value' in inputEl) {
      inputEl.value = String(val);
      try {
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      } catch {
        // Safe fallback in minimal DOMs
      }
    }
  };

  const appliedKeys = [];
  for (const { payloadKey, oaiKey, domId } of OVERRIDE_TO_OAI_MAP) {
    if (!(payloadKey in samplerOverrides)) continue;
    const val = samplerOverrides[payloadKey];
    if (val === undefined || val === null) continue;

    oai[oaiKey] = val;
    appliedKeys.push(oaiKey);
    syncDomInput(domId, val);
  }

  if (regime === 'claude' || regime === 'openai_reasoning') {
    const neutralConflicting = [
      { oaiKey: 'top_p_openai', domId: 'top_p_openai', neutral: 1 },
      { oaiKey: 'min_p_openai', domId: 'min_p_openai', neutral: 0 },
      { oaiKey: 'top_k_openai', domId: 'top_k_openai', neutral: 0 },
      { oaiKey: 'presence_penalty_openai', domId: 'presence_penalty_openai', neutral: 0 },
      { oaiKey: 'frequency_penalty_openai', domId: 'frequency_penalty_openai', neutral: 0 },
      { oaiKey: 'repetition_penalty_openai', domId: 'repetition_penalty_openai', neutral: 1 },
    ];
    for (const { oaiKey, domId, neutral } of neutralConflicting) {
      oai[oaiKey] = neutral;
      if (!appliedKeys.includes(oaiKey)) appliedKeys.push(oaiKey);
      syncDomInput(domId, neutral);
    }
  }

  if (appliedKeys.length > 0) {
    saveExtensionSettings(context);
  }

  return {
    applied: appliedKeys.length > 0,
    appliedKeys,
    summary: formatSamplerSummary(samplerOverrides, { regime: regime || 'open_rp' }),
  };
}
