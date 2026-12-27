/**
 * Model reasoning capability classification, per-slot UI option builders,
 * and outbound payload guardrails for NanoGPT / OpenAI-compatible models.
 */

export const ORDERED_REASONING_EFFORTS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const POSITIVE_EFFORTS = ORDERED_REASONING_EFFORTS.filter((e) => e !== 'none');

export const VALID_SLOT_REASONING_MODES = new Set([
  'auto',
  'on',
  ...ORDERED_REASONING_EFFORTS,
]);

const EFFORT_LABELS = Object.freeze({
  none: 'Off',
  on: 'On',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
});

const THINKING_LOCKED_ID_RE =
  /(?:(?:[:\-_])thinking\b|(?:^|[\/\-_])(deepseek-r1|qwq|o1|o3|o4)(?:$|[\/\-_.:]))/i;
const TOGGLEABLE_WITHOUT_NONE_ENUM_RE =
  /^(?:anthropic\/claude|google\/gemini|gemini-)/i;
const OPENAI_EFFORT_ID_RE = /(?:^|\/)(?:o1|o3|o4|gpt-5|gpt-6)/i;

/**
 * Normalize a raw reasoning effort string (handling SillyTavern aliases like `'min'`, `'off'`, or `'on'`).
 */
export function normalizeReasoningEffort(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'auto' || clean === 'default') return null;
  if (clean === 'min') return 'minimal';
  if (clean === 'off' || clean === 'disabled' || clean === 'false') return 'none';
  if (clean === 'on' || clean === 'enabled' || clean === 'true') return 'on';
  return ORDERED_REASONING_EFFORTS.includes(clean) ? clean : null;
}

/**
 * Compact raw NanoGPT `reasoning` & `reasoning_efforts` fields for catalog storage.
 */
export function compactModelReasoningRaw(rawModel) {
  if (!rawModel || typeof rawModel !== 'object') return null;
  const r = rawModel.reasoning && typeof rawModel.reasoning === 'object' ? rawModel.reasoning : null;
  const rawList = Array.isArray(r?.supported_efforts)
    ? r.supported_efforts
    : Array.isArray(rawModel.reasoning_efforts)
      ? rawModel.reasoning_efforts
      : null;

  if (!r && !rawList) return null;

  const out = {};
  if (Array.isArray(rawList) && rawList.length > 0) {
    const cleaned = [];
    for (const item of rawList) {
      const norm = normalizeReasoningEffort(String(item || ''));
      if (norm && !cleaned.includes(norm)) cleaned.push(norm);
    }
    if (cleaned.length > 0) out.supported_efforts = cleaned;
  }
  if (typeof r?.toggleable === 'boolean') out.toggleable = r.toggleable;
  if (typeof r?.default_enabled === 'boolean') out.default_enabled = r.default_enabled;
  if (typeof r?.default_effort === 'string') {
    const defNorm = normalizeReasoningEffort(r.default_effort);
    if (defNorm) out.default_effort = defNorm;
  }
  if (typeof r?.supports_budget === 'boolean') out.supports_budget = r.supports_budget;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Classify a model's reasoning capabilities:
 * - `capable`: model supports thinking/reasoning
 * - `required`: reasoning CANNOT be disabled (`:thinking`, `r1`, `qwq`, `o1/o3/o4`, `toggleable: false`,
 *   or non-Claude/Gemini models whose `supported_efforts` omits `'none'`)
 * - `supportedEfforts`: ordered valid effort values for `reasoning_effort`
 * - `positiveEfforts`: ordered valid non-`'none'` effort values
 * - `acceptsEffortParam`: whether outbound payload accepts `reasoning_effort`
 * - `supportsIncludeReasoning`: whether outbound payload accepts `include_reasoning`
 * - `lowestPositiveEffort`: lightest valid thinking effort when auto-clamping Reasoning-Off presets
 */
export function classifyModelReasoning(modelMeta, fallbackModelId = '') {
  const id = String(modelMeta?.id || fallbackModelId || '').trim();
  const r =
    modelMeta?.reasoning && typeof modelMeta.reasoning === 'object'
      ? modelMeta.reasoning
      : compactModelReasoningRaw(modelMeta);

  const topParams = new Set(
    Array.isArray(modelMeta?.supported_parameters) ? modelMeta.supported_parameters : [],
  );
  const spParams = new Set(
    Array.isArray(modelMeta?.sampling_parameters?.supported_parameters)
      ? modelMeta.sampling_parameters.supported_parameters
      : [],
  );

  const isLockedVariant = THINKING_LOCKED_ID_RE.test(id);
  const rawEfforts = Array.isArray(r?.supported_efforts)
    ? r.supported_efforts
    : Array.isArray(modelMeta?.reasoning_efforts)
      ? modelMeta.reasoning_efforts
      : [];

  const normalizedEfforts = [];
  for (const eff of ORDERED_REASONING_EFFORTS) {
    if (rawEfforts.some((x) => normalizeReasoningEffort(String(x || '')) === eff)) {
      normalizedEfforts.push(eff);
    }
  }

  const capable = Boolean(
    modelMeta?.capabilities?.reasoning ||
      r ||
      normalizedEfforts.length > 0 ||
      isLockedVariant ||
      topParams.has('reasoning_effort') ||
      topParams.has('reasoning') ||
      topParams.has('thinking') ||
      topParams.has('include_reasoning') ||
      spParams.has('reasoning_effort') ||
      spParams.has('include_reasoning'),
  );

  if (!capable) {
    return {
      capable: false,
      required: false,
      toggleable: false,
      supportedEfforts: [],
      positiveEfforts: [],
      acceptsEffortParam: false,
      supportsIncludeReasoning: false,
      lowestPositiveEffort: null,
      defaultEffort: null,
    };
  }

  const isClaudeOrGeminiBase =
    !isLockedVariant && TOGGLEABLE_WITHOUT_NONE_ENUM_RE.test(id);

  const hasPositiveOnlyList =
    normalizedEfforts.length > 0 && !normalizedEfforts.includes('none');

  const required = Boolean(
    isLockedVariant ||
      r?.toggleable === false ||
      (hasPositiveOnlyList && r?.toggleable !== true && !isClaudeOrGeminiBase),
  );

  const effectiveEfforts = required
    ? normalizedEfforts.filter((e) => e !== 'none')
    : normalizedEfforts;

  const positiveEfforts = effectiveEfforts.filter((e) => e !== 'none');

  const hasDeclaredParams = topParams.size > 0 || spParams.size > 0;
  const acceptsEffortParam = Boolean(
    effectiveEfforts.length > 0 ||
      topParams.has('reasoning_effort') ||
      spParams.has('reasoning_effort') ||
      (!hasDeclaredParams && OPENAI_EFFORT_ID_RE.test(id)),
  );

  const supportsIncludeReasoning = Boolean(
    topParams.has('include_reasoning') || spParams.has('include_reasoning'),
  );

  const fallbackPositives =
    positiveEfforts.length > 0
      ? positiveEfforts
      : acceptsEffortParam
        ? ['low', 'medium', 'high']
        : [];

  const lowestPositiveEffort = fallbackPositives[0] || null;
  const defaultEffort =
    (r?.default_effort &&
      (!required || r.default_effort !== 'none') &&
      (effectiveEfforts.length === 0 || effectiveEfforts.includes(r.default_effort)) &&
      r.default_effort) ||
    lowestPositiveEffort;

  return {
    capable: true,
    required,
    toggleable: !required,
    supportedEfforts: effectiveEfforts,
    positiveEfforts: fallbackPositives,
    acceptsEffortParam,
    supportsIncludeReasoning,
    lowestPositiveEffort,
    defaultEffort,
  };
}

/**
 * Snap a desired positive reasoning effort (`minimal`..`max`) to the closest effort
 * supported by the target model.
 */
export function snapPositiveEffort(desiredEffort, allowedPositives = []) {
  if (!Array.isArray(allowedPositives) || allowedPositives.length === 0) {
    return desiredEffort && desiredEffort !== 'none' ? desiredEffort : 'low';
  }
  if (allowedPositives.includes(desiredEffort)) return desiredEffort;

  const desiredIdx = POSITIVE_EFFORTS.indexOf(desiredEffort);
  if (desiredIdx < 0) return allowedPositives[0];

  let best = allowedPositives[0];
  let bestDist = Infinity;
  for (const cand of allowedPositives) {
    const idx = POSITIVE_EFFORTS.indexOf(cand);
    const dist = Math.abs(idx - desiredIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

/**
 * Build dropdown `<option>` descriptors for a slot's per-model reasoning selector in Arena Lineup.
 */
export function getSlotReasoningSelectSpec(modelMeta, fallbackModelId = '', currentValue = null) {
  const info = classifyModelReasoning(modelMeta, fallbackModelId);
  if (!info.capable) {
    return { showSelect: false, lockedBadgeOnly: false, options: [], info };
  }

  // Fixed-thinking model with no effort levels (e.g. kimi-k2.5:thinking, deepseek-r1 without effort enum)
  if (info.required && !info.acceptsEffortParam && info.positiveEfforts.length === 0) {
    return {
      showSelect: false,
      lockedBadgeOnly: true,
      lockedLabel: '🔒 Reasoning On',
      options: [],
      info,
    };
  }

  const normalizedCur = normalizeReasoningEffort(currentValue);
  const options = [];

  if (info.required) {
    const autoHint = info.lowestPositiveEffort
      ? `🔒 Auto (${EFFORT_LABELS[info.lowestPositiveEffort] || info.lowestPositiveEffort})`
      : '🔒 Auto';
    options.push({ value: '', label: autoHint });
    for (const eff of info.positiveEfforts) {
      options.push({
        value: eff,
        label: `🔒 ${EFFORT_LABELS[eff] || eff}`,
      });
    }
  } else {
    options.push({ value: '', label: '🧠 Auto' });
    options.push({ value: 'none', label: '🧠 Off' });
    if (!info.acceptsEffortParam && info.supportsIncludeReasoning && info.positiveEfforts.length === 0) {
      options.push({ value: 'on', label: '🧠 On' });
    } else {
      for (const eff of info.positiveEfforts) {
        options.push({
          value: eff,
          label: `🧠 ${EFFORT_LABELS[eff] || eff}`,
        });
      }
    }
  }

  // Preserve an explicit value if somehow outside the discovered list (unless 'none' on required)
  if (
    normalizedCur &&
    !(info.required && normalizedCur === 'none') &&
    !options.some((o) => o.value === normalizedCur)
  ) {
    options.push({
      value: normalizedCur,
      label: `${info.required ? '🔒' : '🧠'} ${EFFORT_LABELS[normalizedCur] || normalizedCur}`,
    });
  }

  return {
    showSelect: true,
    lockedBadgeOnly: false,
    options,
    selectedValue:
      normalizedCur && !(info.required && normalizedCur === 'none') ? normalizedCur : '',
    info,
  };
}

/**
 * Sanitize and apply safe reasoning parameters onto an outbound `/api/backends/chat-completions/generate`
 * `generateData` payload so Reasoning-Required models NEVER fail with 400 when the user's preset has
 * Reasoning Off/Min, and models without `reasoning_effort` support never receive invalid enum keys.
 */
export function applyModelReasoningGuard(
  generateData,
  {
    modelId = '',
    modelMeta = null,
    slotReasoningEffort = null,
    baseSettings = null,
  } = {},
) {
  if (!generateData || typeof generateData !== 'object') {
    return { generateData, appliedLabel: '', info: classifyModelReasoning(modelMeta, modelId) };
  }

  const next = { ...generateData };
  const info = classifyModelReasoning(modelMeta, modelId);

  if (!info.capable) {
    delete next.reasoning_effort;
    delete next.reasoning;
    delete next.thinking;
    delete next.include_reasoning;
    return { generateData: next, appliedLabel: '', effectiveEffort: null, info };
  }

  const explicitEffort = normalizeReasoningEffort(slotReasoningEffort);
  const presetRaw =
    next.reasoning_effort ??
    baseSettings?.reasoning_effort ??
    baseSettings?.openai_reasoning_effort ??
    null;
  const presetEffort = normalizeReasoningEffort(
    typeof presetRaw === 'string' ? presetRaw : null,
  );
  const showThoughtsOff = baseSettings?.show_thoughts === false;

  // 1. Reasoning-Required models: NEVER allow 'none' or disabled thinking flags!
  if (info.required) {
    if (next.reasoning && typeof next.reasoning === 'object' && next.reasoning.enabled === false) {
      delete next.reasoning;
    }
    if (next.thinking && typeof next.thinking === 'object' && next.thinking.type === 'disabled') {
      delete next.thinking;
    }

    if (!info.acceptsEffortParam) {
      delete next.reasoning_effort;
      if (info.supportsIncludeReasoning && explicitEffort) {
        next.include_reasoning = true;
      }
      return {
        generateData: next,
        appliedLabel: '🔒 Required',
        effectiveEffort: 'required',
        info,
      };
    }

    let targetEffort;
    if (explicitEffort && explicitEffort !== 'none' && explicitEffort !== 'on') {
      targetEffort = snapPositiveEffort(explicitEffort, info.positiveEfforts);
    } else if (explicitEffort === 'on') {
      targetEffort = info.defaultEffort || info.lowestPositiveEffort || 'low';
    } else if (!presetEffort || presetEffort === 'none' || (presetEffort === 'minimal' && showThoughtsOff)) {
      // User runs with Reasoning Off -> clamp to lightest valid effort so it never throws HTTP 400!
      targetEffort = info.lowestPositiveEffort || info.defaultEffort || 'low';
    } else if (presetEffort === 'on') {
      targetEffort = info.defaultEffort || info.lowestPositiveEffort || 'low';
    } else {
      targetEffort = snapPositiveEffort(presetEffort, info.positiveEfforts);
    }

    next.reasoning_effort = targetEffort;
    if (info.supportsIncludeReasoning && explicitEffort && explicitEffort !== 'none') {
      next.include_reasoning = true;
    }

    return {
      generateData: next,
      appliedLabel: `🔒 ${EFFORT_LABELS[targetEffort] || targetEffort}`,
      effectiveEffort: targetEffort,
      info,
    };
  }

  // 2. Optional / Toggleable reasoning models
  const effectiveChoice = explicitEffort ?? presetEffort;

  if (effectiveChoice === 'none') {
    if (info.supportedEfforts.includes('none')) {
      next.reasoning_effort = 'none';
    } else {
      // e.g. base Claude / Gemini / Kimi where omitting reasoning_effort turns thinking OFF
      delete next.reasoning_effort;
    }
    delete next.thinking;
    delete next.reasoning;
    if (info.supportsIncludeReasoning) {
      next.include_reasoning = false;
    }
    return {
      generateData: next,
      appliedLabel: explicitEffort === 'none' ? '🧠 Off' : '',
      effectiveEffort: 'none',
      info,
    };
  }

  if (effectiveChoice) {
    if (info.acceptsEffortParam) {
      const snapped =
        effectiveChoice === 'on'
          ? info.defaultEffort || info.lowestPositiveEffort || 'medium'
          : snapPositiveEffort(effectiveChoice, info.positiveEfforts);
      next.reasoning_effort = snapped;
      if (info.supportsIncludeReasoning && explicitEffort) {
        next.include_reasoning = true;
      }
      return {
        generateData: next,
        appliedLabel: explicitEffort ? `🧠 ${EFFORT_LABELS[snapped] || snapped}` : '',
        effectiveEffort: snapped,
        info,
      };
    }
    delete next.reasoning_effort;
    if (info.supportsIncludeReasoning) {
      next.include_reasoning = true;
    }
    return {
      generateData: next,
      appliedLabel: explicitEffort ? '🧠 On' : '',
      effectiveEffort: 'on',
      info,
    };
  }

  // Auto with no explicit or preset effort override: leave provider default intact
  return {
    generateData: next,
    appliedLabel: '',
    effectiveEffort: null,
    info,
  };
}
