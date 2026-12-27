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

/**
 * SillyTavern's `/api/backends/chat-completions/generate` for `chat_completion_source === 'nanogpt'`
 * shifts `reasoning_effort` down by one tier and throws `Unsupported NanoGPT reasoning_effort: <val>`
 * for any value outside `min | low | medium | high | max`:
 *   ST 'min'    -> NanoGPT 'none'
 *   ST 'low'    -> NanoGPT 'minimal'
 *   ST 'medium' -> NanoGPT 'low'
 *   ST 'high'   -> NanoGPT 'medium'
 *   ST 'max'    -> NanoGPT 'high'
 */
export const ST_TO_NANOGPT_WIRE_EFFORT = Object.freeze({
  min: 'none',
  low: 'minimal',
  medium: 'low',
  high: 'medium',
  max: 'high',
});

export const NANOGPT_WIRE_TO_ST_EFFORT = Object.freeze({
  none: 'min',
  minimal: 'low',
  low: 'medium',
  medium: 'high',
  high: 'max',
});

const NANOGPT_REACHABLE_POSITIVE_EFFORTS = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
]);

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
 * Decode a SillyTavern preset `reasoning_effort` string (`min|low|medium|high|max`)
 * into the actual NanoGPT wire effort (`none|minimal|low|medium|high`) that ST's NanoGPT
 * backend maps it to.
 */
export function decodeSillyTavernNanoGptEffort(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'auto' || clean === 'default') return null;
  if (Object.prototype.hasOwnProperty.call(ST_TO_NANOGPT_WIRE_EFFORT, clean)) {
    return ST_TO_NANOGPT_WIRE_EFFORT[clean];
  }
  return normalizeReasoningEffort(clean);
}

/**
 * Encode a desired canonical NanoGPT wire effort (`none|minimal|low|medium|high|xhigh|max`)
 * into the `payload.reasoning_effort` token accepted by SillyTavern's backend for `source`.
 * For `source === 'nanogpt'`, NEVER emits `'none'`, `'minimal'`, or `'xhigh'` (which ST rejects
 * with `Unsupported NanoGPT reasoning_effort: ...`).
 */
export function encodeEffortForSillyTavernSource(
  wireEffort,
  source = 'nanogpt',
  { allowedEfforts = [] } = {},
) {
  if (!wireEffort) return { stValue: null, wireEffort: null };
  const cleanSource = String(source || 'nanogpt').trim().toLowerCase();
  if (cleanSource !== 'nanogpt') {
    return { stValue: wireEffort, wireEffort };
  }

  if (Object.prototype.hasOwnProperty.call(NANOGPT_WIRE_TO_ST_EFFORT, wireEffort)) {
    return {
      stValue: NANOGPT_WIRE_TO_ST_EFFORT[wireEffort],
      wireEffort,
    };
  }

  // 'xhigh' / 'max' exceed ST's 5-tier NanoGPT map (tops out at ST 'max' -> NanoGPT 'high')
  const allowed = Array.isArray(allowedEfforts) ? allowedEfforts : [];
  for (const fallback of ['high', 'medium', 'low', 'minimal']) {
    if (allowed.length === 0 || allowed.includes(fallback)) {
      return {
        stValue: NANOGPT_WIRE_TO_ST_EFFORT[fallback],
        wireEffort: fallback,
      };
    }
  }
  return { stValue: null, wireEffort: null };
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
 * Build dropdown `<option>` descriptors for a slot's per-model reasoning selector in Arena Lineup
 * and in-card Arena retry controls.
 */
export function getSlotReasoningSelectSpec(
  modelMeta,
  fallbackModelId = '',
  currentValue = null,
  { source = 'nanogpt' } = {},
) {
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

  const cleanSource = String(source || 'nanogpt').trim().toLowerCase();
  const reachablePositives =
    cleanSource === 'nanogpt'
      ? info.positiveEfforts.filter((e) => NANOGPT_REACHABLE_POSITIVE_EFFORTS.includes(e))
      : info.positiveEfforts;
  const selectablePositives =
    reachablePositives.length > 0 ? reachablePositives : info.positiveEfforts;

  const normalizedCur = normalizeReasoningEffort(currentValue);
  const options = [];

  if (info.required) {
    const lowestReachable = selectablePositives[0] || info.lowestPositiveEffort;
    const autoHint = lowestReachable
      ? `🔒 Auto (${EFFORT_LABELS[lowestReachable] || lowestReachable})`
      : '🔒 Auto';
    options.push({ value: '', label: autoHint });
    for (const eff of selectablePositives) {
      options.push({
        value: eff,
        label: `🔒 ${EFFORT_LABELS[eff] || eff}`,
      });
    }
  } else {
    options.push({ value: '', label: '🧠 Auto' });
    options.push({ value: 'none', label: '🧠 Off' });
    if (!info.acceptsEffortParam && info.supportsIncludeReasoning && selectablePositives.length === 0) {
      options.push({ value: 'on', label: '🧠 On' });
    } else {
      for (const eff of selectablePositives) {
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
 * Reasoning Off/Min, and SillyTavern's NanoGPT effort shift (`min->none`, `low->minimal`, `medium->low`,
 * `high->medium`, `max->high`) is encoded accurately without ever sending invalid strings like
 * `'minimal'`, `'none'`, or `'xhigh'` to ST's NanoGPT backend.
 */
export function applyModelReasoningGuard(
  generateData,
  {
    modelId = '',
    modelMeta = null,
    slotReasoningEffort = null,
    baseSettings = null,
    source = null,
  } = {},
) {
  if (!generateData || typeof generateData !== 'object') {
    return { generateData, appliedLabel: '', info: classifyModelReasoning(modelMeta, modelId) };
  }

  const next = { ...generateData };
  const info = classifyModelReasoning(modelMeta, modelId);
  const resolvedSource = String(
    source || next.chat_completion_source || baseSettings?.chat_completion_source || 'nanogpt',
  )
    .trim()
    .toLowerCase();

  if (!info.capable) {
    delete next.reasoning_effort;
    delete next.reasoning;
    delete next.thinking;
    delete next.include_reasoning;
    return { generateData: next, appliedLabel: '', effectiveEffort: null, info };
  }

  // Slot overrides from NanoArena UI are already in canonical NanoGPT wire terms.
  // Preset/host `reasoning_effort` values come from SillyTavern's shifted NanoGPT enum!
  const explicitEffort = normalizeReasoningEffort(slotReasoningEffort);
  const presetRaw =
    next.reasoning_effort ??
    baseSettings?.reasoning_effort ??
    baseSettings?.openai_reasoning_effort ??
    null;
  const presetEffort =
    typeof presetRaw === 'string'
      ? resolvedSource === 'nanogpt'
        ? decodeSillyTavernNanoGptEffort(presetRaw)
        : normalizeReasoningEffort(presetRaw)
      : null;
  const showThoughtsOff = baseSettings?.show_thoughts === false;

  // Reachable positive efforts for this source (on NanoGPT via ST, prefer minimal..high first)
  const reachablePositives =
    resolvedSource === 'nanogpt'
      ? info.positiveEfforts.filter((e) => NANOGPT_REACHABLE_POSITIVE_EFFORTS.includes(e))
      : info.positiveEfforts;
  const effectivePositives =
    reachablePositives.length > 0 ? reachablePositives : info.positiveEfforts;
  const lowestReachablePositive = effectivePositives[0] || info.lowestPositiveEffort || 'low';

  // 1. Reasoning-Required models: NEVER allow 'none' or disabled thinking flags!
  if (info.required) {
    // Always clear stale `reasoning` object (e.g. `{ effort: 'minimal' }` or `{ enabled: false }`)
    delete next.reasoning;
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
      targetEffort = snapPositiveEffort(explicitEffort, effectivePositives);
    } else if (explicitEffort === 'on') {
      targetEffort =
        (info.defaultEffort && effectivePositives.includes(info.defaultEffort) && info.defaultEffort) ||
        lowestReachablePositive;
    } else if (!presetEffort || presetEffort === 'none' || (presetEffort === 'minimal' && showThoughtsOff)) {
      // User runs with Reasoning Off -> clamp to lightest valid reachable effort so it never 400s!
      targetEffort = lowestReachablePositive;
    } else if (presetEffort === 'on') {
      targetEffort =
        (info.defaultEffort && effectivePositives.includes(info.defaultEffort) && info.defaultEffort) ||
        lowestReachablePositive;
    } else {
      targetEffort = snapPositiveEffort(presetEffort, effectivePositives);
    }

    const encoded = encodeEffortForSillyTavernSource(targetEffort, resolvedSource, {
      allowedEfforts: info.supportedEfforts,
    });
    if (encoded.stValue) {
      next.reasoning_effort = encoded.stValue;
    } else {
      delete next.reasoning_effort;
    }
    if (info.supportsIncludeReasoning && explicitEffort && explicitEffort !== 'none') {
      next.include_reasoning = true;
    }

    const finalWireEffort = encoded.wireEffort || targetEffort;
    return {
      generateData: next,
      appliedLabel: encoded.wireEffort
        ? `🔒 ${EFFORT_LABELS[encoded.wireEffort] || encoded.wireEffort}`
        : '🔒 Required',
      effectiveEffort: finalWireEffort,
      info,
    };
  }

  // 2. Optional / Toggleable reasoning models
  const effectiveChoice = explicitEffort ?? presetEffort;

  if (effectiveChoice === 'none') {
    delete next.thinking;
    delete next.reasoning;
    if (info.supportedEfforts.includes('none')) {
      const encodedOff = encodeEffortForSillyTavernSource('none', resolvedSource, {
        allowedEfforts: info.supportedEfforts,
      });
      if (encodedOff.stValue) {
        next.reasoning_effort = encodedOff.stValue;
      } else {
        delete next.reasoning_effort;
      }
    } else {
      // e.g. base Claude / Gemini / Kimi where omitting reasoning_effort turns thinking OFF
      delete next.reasoning_effort;
    }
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
    delete next.reasoning;
    if (info.acceptsEffortParam) {
      const snapped =
        effectiveChoice === 'on'
          ? (info.defaultEffort && effectivePositives.includes(info.defaultEffort) && info.defaultEffort) ||
            lowestReachablePositive
          : snapPositiveEffort(effectiveChoice, effectivePositives);
      const encoded = encodeEffortForSillyTavernSource(snapped, resolvedSource, {
        allowedEfforts: info.supportedEfforts,
      });
      if (encoded.stValue) {
        next.reasoning_effort = encoded.stValue;
      } else {
        delete next.reasoning_effort;
      }
      if (info.supportsIncludeReasoning && explicitEffort) {
        next.include_reasoning = true;
      }
      const finalWireEffort = encoded.wireEffort || snapped;
      return {
        generateData: next,
        appliedLabel: explicitEffort
          ? `🧠 ${EFFORT_LABELS[finalWireEffort] || finalWireEffort}`
          : '',
        effectiveEffort: finalWireEffort,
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
