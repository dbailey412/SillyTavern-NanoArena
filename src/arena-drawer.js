import { countWords } from './arena-runner.js';
import {
  DISPLAY_REGEX_INFO_TEXT,
  applyPresetOutputRegexes,
} from './preset-assembler.js';
import { runSurgicalRevise } from './revise-runner.js';
import {
  SAMPLER_PROFILE_META,
  applySamplersToActiveSettings,
} from './sampler-spice.js';
import { normalizeSamplerSpiceMode, saveExtensionSettings } from './settings.js';
import { buildDonorsFromArenaRun, createStitchSession } from './stitch-engine.js';
import { mountStitchWorkspace } from './stitch-ui.js';
import { sharedWakeLock } from './wake-lock.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const RICH_HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?>/;

const PURIFY_CONFIG = {
  FORCE_BODY: true,
  ADD_TAGS: [
    'style',
    'details',
    'summary',
    'svg',
    'path',
    'ellipse',
    'circle',
    'rect',
    'line',
    'polyline',
    'polygon',
    'g',
    'defs',
    'linearGradient',
    'radialGradient',
    'stop',
    'clipPath',
    'mask',
    'use',
    'text',
    'tspan',
    'q',
  ],
  ADD_ATTR: [
    'open',
    'target',
    'viewBox',
    'fill',
    'fill-opacity',
    'fill-rule',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'stroke-dasharray',
    'stroke-dashoffset',
    'stroke-opacity',
    'd',
    'cx',
    'cy',
    'r',
    'rx',
    'ry',
    'x',
    'y',
    'x1',
    'y1',
    'x2',
    'y2',
    'points',
    'width',
    'height',
    'opacity',
    'transform',
    'offset',
    'stop-color',
    'stop-opacity',
    'gradientUnits',
    'gradientTransform',
    'clip-path',
    'mask',
    'preserveAspectRatio',
    'aria-hidden',
    'aria-label',
    'role',
    'markdown',
  ],
};

/**
 * Sanitize rich HTML preview output (preserving preset `<style>`, `<details>`, `<summary>`,
 * `<svg>`, and `data-*` HUD attributes while stripping `<script>`, `<iframe>`, `on*=` handlers,
 * and `javascript:` URLs even when `DOMPurify` is absent in unit tests).
 */
export function sanitizeRichPreviewHtml(html) {
  let cleaned = String(html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(/\son[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\s(href|src|xlink:href)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi,
      '',
    );

  if (typeof globalThis.DOMPurify?.sanitize === 'function') {
    try {
      cleaned = globalThis.DOMPurify.sanitize(cleaned, PURIFY_CONFIG);
    } catch {
      // Fallback regex sanitizer above already stripped executable constructs
    }
  }
  return cleaned;
}

function formatInlineMarkdownChunk(escaped) {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em class="sna-rp-em">$2</em>')
    .replace(/&quot;([^&\n]+?)&quot;/g, '<q class="sna-rp-quote">&quot;$1&quot;</q>')
    .replace(/“([^”\n]+?)”/g, '<q class="sna-rp-quote">“$1”</q>');
}

/**
 * HTML-aware RP response formatter for Arena comparison cards:
 * - Plain prose: formats paragraphs, quoted dialogue, bold (**text**), and italics (*text*).
 * - Regex/HUD HTML (`DEUS EX MACHINA V5`, Nemo, Sola, etc.): preserves `<style>`, `<svg>`,
 *   `<details>`, and HTML tag attributes untouched while formatting Markdown and quotes
 *   inside prose text nodes, then sanitizes via `sanitizeRichPreviewHtml`.
 */
export function formatRpHtml(rawText) {
  if (!rawText) return '';
  const source = String(rawText);

  if (!RICH_HTML_TAG_RE.test(source)) {
    const escaped = escapeHtml(source);
    const paragraphs = escaped.split(/\n{2,}/);
    return paragraphs
      .map((para) => {
        const html = formatInlineMarkdownChunk(para).replace(/\n/g, '<br>');
        return `<p class="sna-rp-p">${html}</p>`;
      })
      .join('');
  }

  // Strip dangerous executable blocks before placeholder extraction
  let working = source
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '');

  const protectedBlocks = [];
  const stashBlock = (match) => {
    const idx = protectedBlocks.length;
    protectedBlocks.push(match);
    return `\uE000SNA${idx}\uE001`;
  };

  // Protect raw CSS, SVG, pre/code, and comments from Markdown/quote mutations
  working = working
    .replace(/<!--[\s\S]*?-->/g, stashBlock)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, stashBlock)
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, stashBlock)
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, stashBlock)
    .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, stashBlock);

  const tokens = working.split(/(<[^>]+>|\uE000SNA\d+\uE001)/g);
  const blockCloseRe =
    /^<\/(?:details|summary|div|section|article|aside|header|footer|table|thead|tbody|tr|td|th|ul|ol|li|blockquote|p|h[1-6])>$/i;
  let prevWasBlockOrStyle = true;

  const formattedTokens = tokens.map((tok) => {
    if (!tok) return '';
    if (/^\uE000SNA\d+\uE001$/.test(tok)) {
      prevWasBlockOrStyle = true;
      return tok;
    }
    if (tok.startsWith('<') && tok.endsWith('>')) {
      prevWasBlockOrStyle = blockCloseRe.test(tok) || /^<(?:details|div|section|p|ul|ol|table|blockquote)\b/i.test(tok);
      return tok;
    }

    if (!/\S/.test(tok)) {
      return prevWasBlockOrStyle ? '' : ' ';
    }

    let textChunk = tok;
    if (prevWasBlockOrStyle) {
      textChunk = textChunk.replace(/^\s*\n+/, '');
    }
    prevWasBlockOrStyle = false;

    const escaped = escapeHtml(textChunk);
    return formatInlineMarkdownChunk(escaped)
      .replace(/\n{2,}/g, '<br><br>')
      .replace(/\n/g, '<br>');
  });

  const rehydrated = formattedTokens
    .join('')
    .replace(/\uE000SNA(\d+)\uE001/g, (_, idxStr) => protectedBlocks[Number(idxStr)] || '');

  return sanitizeRichPreviewHtml(rehydrated);
}

/**
 * Compute visible candidate display header respecting Blind Taste-Test Mode.
 * In Blind Mode, model name, preset name, AND sampler recipe/profile labels are ALL
 * masked until revealed or picked!
 */
export function getCandidateDisplayMeta(cand, isBlindMasked) {
  if (isBlindMasked) {
    const hasSampler = Boolean(cand?.samplerSummary || cand?.samplerProfile);
    return {
      title: `Candidate ${cand.letter}`,
      subtitle: hasSampler
        ? 'Blind Taste-Test · Model, preset & samplers hidden'
        : 'Blind Taste-Test · Model & preset hidden',
      tierBadge: '<span class="sna-badge sna-badge-muted">🙈 Blind</span>',
      presetBadge: '',
      reasoningBadge: '',
      profileBadge: '',
      samplerBadge: '',
    };
  }

  const tierBadge =
    cand.tier === 'sub'
      ? '<span class="sna-badge sna-badge-sub">🟢 SUB</span>'
      : cand.tier === 'payg'
        ? `<span class="sna-badge sna-badge-payg">🟡 PAYG${cand.priceShort ? ` · ${escapeHtml(cand.priceShort)}` : ''}</span>`
        : '<span class="sna-badge sna-badge-muted">API</span>';

  const effectivePreset = cand.effectivePresetName || cand.presetName || '';
  const warnTitle = cand.companionWarning?.message
    ? ` title="${escapeHtml(cand.companionWarning.message)}"`
    : '';
  const warnSuffix = cand.companionWarning ? ' ⚠️' : '';
  const presetBadge = effectivePreset
    ? `<span class="sna-badge sna-badge-preset${cand.companionWarning ? ' sna-badge-warn' : ''}" data-sna-role="candidate-preset-badge"${warnTitle}>Preset: ${escapeHtml(effectivePreset)}${warnSuffix}</span>`
    : '';

  const reasoningBadge = cand.reasoningLabel
    ? `<span class="sna-badge ${cand.reasoningLabel.startsWith('🔒') ? 'sna-badge-reasoning-req' : 'sna-badge-muted'}" data-sna-role="candidate-reasoning-badge">${escapeHtml(cand.reasoningLabel)}</span>`
    : '';

  const profileInfo = cand.samplerProfile ? SAMPLER_PROFILE_META[cand.samplerProfile] : null;
  const profileBadge = profileInfo
    ? `<span class="sna-badge sna-badge-sampler-profile" data-sna-role="candidate-profile-badge" title="${escapeHtml(profileInfo.label)}">${escapeHtml(profileInfo.badge)}</span>`
    : '';

  const samplerBadge = cand.samplerSummary
    ? `<span class="sna-badge sna-badge-sampler" data-sna-role="candidate-sampler-badge" title="Coupled sampler recipe for this roll">🎲 ${escapeHtml(cand.samplerSummary)}</span>`
    : '';

  return {
    title: cand.modelName || cand.modelId,
    subtitle: cand.modelId,
    tierBadge,
    presetBadge,
    reasoningBadge,
    profileBadge,
    samplerBadge,
  };
}

function getCandidatePreviewText(cand, context = null) {
  if (!cand?.content) return '';
  const substituteParams =
    typeof context?.substituteParams === 'function'
      ? (str) => context.substituteParams(str)
      : null;
  if (
    cand.presetObj &&
    Array.isArray(cand.presetObj?.extensions?.regex_scripts) &&
    cand.presetObj.extensions.regex_scripts.length > 0
  ) {
    return applyPresetOutputRegexes(cand.content, {
      presetObj: cand.presetObj,
      forDisplayOnly: true,
      depth: 0,
      substituteParams,
    });
  }
  return cand.content;
}

/**
 * Render chat-accurate rich HTML preview for an Arena candidate card:
 * - Active-preset completed cards route through TauriTavern / SillyTavern's native
 *   `context.messageFormatting()` + sanitizer when available.
 * - Custom-preset slots (or streaming deltas / standalone hosts) apply scoped preset
 *   output regexes followed by HTML-safe Markdown + sanitizer.
 */
export function renderCandidatePreviewHtml(cand, context = null) {
  if (!cand?.content) return '';

  if (
    !cand.usesCustomPreset &&
    cand.status !== 'streaming' &&
    typeof context?.messageFormatting === 'function'
  ) {
    try {
      const formatted = context.messageFormatting(
        cand.content,
        context?.name2 || '',
        false,
        false,
      );
      if (typeof formatted === 'string' && formatted.trim()) {
        return sanitizeRichPreviewHtml(formatted);
      }
    } catch {
      // Fall back cleanly to scoped regex + HTML-safe rich formatter
    }
  }

  const previewText = getCandidatePreviewText(cand, context);
  return formatRpHtml(previewText);
}

export function createArenaDrawerController({
  getState,
  onPickWinner,
  onCommitStitched,
  onOpenCurator,
  doc = globalThis.document,
}) {
  let drawerEl = null;
  let toastEl = null;
  let currentRun = null;
  let activeCardIndex = 0;
  let stitchModeActive = false;
  let stitchSession = null;
  let stitchWorkspace = null;
  let stitchDonorSignature = '';
  let timerId = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let picking = false;

  // Per-candidate inline Revise UI state (keyed by cand.id)
  const reviseUiState = new Map();

  function getCandReviseState(candId) {
    if (!reviseUiState.has(candId)) {
      const { settings } = getState();
      reviseUiState.set(candId, {
        open: false,
        feedback: '',
        mode: settings?.reviseModelMode === 'active' ? 'active' : 'sub_helper',
        streaming: false,
        error: '',
        abortController: null,
      });
    }
    return reviseUiState.get(candId);
  }

  function abortAllRevises() {
    for (const st of reviseUiState.values()) {
      try {
        st.abortController?.abort();
      } catch {
        // Ignore
      }
    }
    reviseUiState.clear();
  }

  function ensureDrawer() {
    if (drawerEl && drawerEl.isConnected) return drawerEl;

    drawerEl = doc.createElement('div');
    drawerEl.className = 'sna-arena-drawer sna-hidden';
    drawerEl.setAttribute('data-sna-component', 'arena-drawer');
    drawerEl.setAttribute('role', 'dialog');
    drawerEl.setAttribute('aria-modal', 'true');
    drawerEl.setAttribute('aria-label', 'Parallel Multi-Model Arena');

    drawerEl.innerHTML = `
      <div class="sna-arena-shell">
        <header class="sna-arena-header" data-sna-slot="header"></header>
        <nav class="sna-arena-mobile-tabs" data-sna-slot="mobile-tabs" role="tablist"></nav>
        <main class="sna-arena-cards" data-sna-slot="cards"></main>
        <section class="sna-arena-stitch-panel sna-hidden" data-sna-slot="stitch-panel"></section>
        <footer class="sna-arena-drawer-footer sna-hidden" data-sna-slot="drawer-footer"></footer>
      </div>
    `;

    // Attach to document.body (NEVER #chat!)
    doc.body.appendChild(drawerEl);

    drawerEl.addEventListener('click', async (event) => {
      const btn = event.target.closest('button[data-sna-arena-action]');
      if (!btn) return;
      event.preventDefault();
      await handleAction(btn);
    });

    drawerEl.addEventListener('change', (event) => {
      const spiceSel = event.target.closest('select[data-sna-arena-select="samplerSpiceMode"]');
      if (spiceSel) {
        const { settings, context } = getState();
        settings.samplerSpiceMode = normalizeSamplerSpiceMode(spiceSel.value);
        saveExtensionSettings(context);
        showToast(
          settings.samplerSpiceMode === 'off'
            ? '🎲 Sampler Spice set to Off for future runs.'
            : `🎲 Sampler Spice set to ${settings.samplerSpiceMode === 'subtle' ? 'Subtle (±10%)' : 'Wildcard (Coupled Safe-Band)'} for next run.`,
        );
        return;
      }
      const toggle = event.target.closest('input[data-sna-arena-toggle]');
      if (!toggle) return;
      const { settings, context } = getState();
      if (toggle.dataset.snaArenaToggle === 'autoAdoptWinningPreset') {
        settings.autoAdoptWinningPreset = Boolean(toggle.checked);
        saveExtensionSettings(context);
      }
    });

    drawerEl.addEventListener('input', (event) => {
      const input = event.target.closest('[data-sna-card-revise-input]');
      if (!input) return;
      const candId = input.dataset.snaCardReviseInput;
      const rst = getCandReviseState(candId);
      rst.feedback = input.value;
      const runBtn = drawerEl.querySelector(
        `button[data-sna-arena-action="revise-run"][data-sna-cand-id="${candId}"]`,
      );
      if (runBtn) runBtn.disabled = rst.streaming || !rst.feedback.trim();
    });

    // Touch swipe left/right on mobile tabs mode
    const cardsContainer = drawerEl.querySelector('[data-sna-slot="cards"]');
    cardsContainer?.addEventListener(
      'touchstart',
      (e) => {
        if (!e.touches || e.touches.length !== 1) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      },
      { passive: true },
    );

    cardsContainer?.addEventListener(
      'touchend',
      (e) => {
        if (!currentRun || stitchModeActive || !e.changedTouches || e.changedTouches.length !== 1) return;
        const { settings } = getState();
        if (settings.mobileArenaLayout === 'stack') return;
        const dx = e.changedTouches[0].clientX - touchStartX;
        const dy = e.changedTouches[0].clientY - touchStartY;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          if (dx < 0 && activeCardIndex < currentRun.candidates.length - 1) {
            activeCardIndex += 1;
            render();
          } else if (dx > 0 && activeCardIndex > 0) {
            activeCardIndex -= 1;
            render();
          }
        }
      },
      { passive: true },
    );

    return drawerEl;
  }

  function showToast(message) {
    if (!doc?.body) return;
    if (!toastEl || !toastEl.isConnected) {
      toastEl = doc.createElement('div');
      toastEl.className = 'sna-toast';
      toastEl.setAttribute('data-sna-component', 'toast');
      doc.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.classList.add('sna-toast-visible');
    clearTimeout(toastEl._hideTimer);
    toastEl._hideTimer = setTimeout(() => {
      toastEl?.classList.remove('sna-toast-visible');
    }, 4500);
  }

  function ensureStitchMounted() {
    if (!drawerEl || !currentRun) return;
    const panel = drawerEl.querySelector('[data-sna-slot="stitch-panel"]');
    if (!panel) return;

    const donors = buildDonorsFromArenaRun(currentRun);
    if (donors.length < 2) return;

    const signature = donors.map((d) => `${d.id}:${d.text.length}`).join('|');
    if (!stitchSession || stitchDonorSignature !== signature) {
      stitchDonorSignature = signature;
      stitchSession = createStitchSession({
        donors,
        granularity: 'paragraphs',
        initialBaseIndex: 0,
      });
      stitchWorkspace = mountStitchWorkspace({
        container: panel,
        session: stitchSession,
        commitLabel: '✓ Commit Stitched Response',
        showCleanupButton: false,
        doc,
        async onCommit({ text, donors: usedDonors }) {
          if (picking) return;
          picking = true;
          try {
            currentRun.abortAll();
            abortAllRevises();
            currentRun.revealed = true;
            const res = await onCommitStitched?.(currentRun, {
              text,
              donors: usedDonors,
            });
            close();
            if (res) {
              showToast(
                `Committed stitched response (${res.candidateCount} candidates also saved as swipes)!`,
              );
            }
          } catch (err) {
            showToast(`Failed to save stitched response: ${err?.message || err}`);
          } finally {
            picking = false;
          }
        },
      });
    } else {
      // Sync labels (e.g. after Reveal Models) without resetting draft
      stitchSession.updateDonorLabels(donors);
      stitchWorkspace?.render();
    }
  }

  async function runCandidateRevise(candId) {
    if (!currentRun) return;
    const cand = currentRun.candidates.find((c) => c.id === candId);
    if (!cand || cand.status !== 'done') return;

    const rst = getCandReviseState(candId);
    if (rst.streaming || !rst.feedback.trim()) return;

    const { settings, context, catalogMap, openaiMod } = getState();
    const baseText = cand.content;
    if (typeof cand.originalContent !== 'string') {
      cand.originalContent = baseText;
    }

    rst.streaming = true;
    rst.error = '';
    rst.abortController = new AbortController();
    render();

    try {
      const res = await runSurgicalRevise({
        originalText: baseText,
        feedback: rst.feedback,
        modeOverride: rst.mode,
        catalogMap,
        settings,
        context,
        openaiMod,
        signal: rst.abortController.signal,
        onDelta({ content }) {
          cand.content = content;
          const previewDuringStream = getCandidatePreviewText(cand, context);
          cand.wordCount = countWords(previewDuringStream || content);
          const cardEl = drawerEl?.querySelector?.(`[data-sna-card-id="${cand.id}"]`);
          const contentEl = cardEl?.querySelector?.('.sna-rp-content');
          if (contentEl) {
            contentEl.innerHTML = formatRpHtml(previewDuringStream || content);
          }
          const wcEl = cardEl?.querySelector?.('[data-sna-wordcount]');
          if (wcEl) wcEl.textContent = `${cand.wordCount}w`;
        },
      });
      if (res.content.trim()) {
        cand.content = res.content;
        cand.revisedContent = res.content;
        cand.isShowingRevised = true;
        cand.revisionFeedback = rst.feedback.trim();
        cand.revisionModelId = res.modelId;
        cand.wordCount = countWords(res.content);
        rst.open = false;
        rst.feedback = '';
        // Invalidate cached stitch session so Stitch sees revised text if opened next
        stitchDonorSignature = '';
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        rst.error = err?.message || String(err);
      }
    } finally {
      rst.streaming = false;
      rst.abortController = null;
      render();
    }
  }

  async function handleAction(btn) {
    const action = btn.dataset.snaArenaAction;
    if (!currentRun && action !== 'close') return;
    const { settings, context } = getState();

    if (action === 'close') {
      currentRun?.abortAll();
      abortAllRevises();
      close();
      return;
    }
    if (action === 'cancel-all') {
      currentRun.abortAll();
      render();
      return;
    }
    if (action === 'abort-card') {
      const candId = btn.dataset.snaCandId;
      currentRun.abortCandidate(candId);
      render();
      return;
    }
    if (action === 'retry-card') {
      const candId = btn.dataset.snaCandId;
      if (typeof currentRun?.retryCandidate === 'function') {
        stitchDonorSignature = '';
        void currentRun.retryCandidate(candId);
        render();
        startTicker();
      }
      return;
    }
    if (action === 'reveal') {
      currentRun.revealed = true;
      if (stitchModeActive) ensureStitchMounted();
      render();
      return;
    }
    if (action === 'toggle-layout') {
      settings.mobileArenaLayout = settings.mobileArenaLayout === 'stack' ? 'tabs' : 'stack';
      saveExtensionSettings(context);
      render();
      return;
    }
    if (action === 'select-tab') {
      const idx = Number(btn.dataset.snaIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < currentRun.candidates.length) {
        stitchModeActive = false;
        activeCardIndex = idx;
        render();
      }
      return;
    }
    if (action === 'open-stitch-tab') {
      const doneCount = currentRun.candidates.filter(
        (c) => c.status === 'done' && c.content.trim(),
      ).length;
      if (doneCount < 2) return;
      stitchModeActive = !stitchModeActive || btn.dataset.snaForceOpen === '1';
      if (stitchModeActive) {
        ensureStitchMounted();
      }
      render();
      return;
    }
    if (action === 'edit-lineup') {
      currentRun?.abortAll();
      abortAllRevises();
      close();
      onOpenCurator?.();
      return;
    }
    if (action === 'revise-toggle') {
      const candId = btn.dataset.snaCandId;
      const rst = getCandReviseState(candId);
      rst.open = !rst.open;
      rst.error = '';
      render();
      if (rst.open) {
        drawerEl
          ?.querySelector?.(`[data-sna-card-revise-input="${candId}"]`)
          ?.focus?.();
      }
      return;
    }
    if (action === 'revise-mode') {
      const candId = btn.dataset.snaCandId;
      const rst = getCandReviseState(candId);
      rst.mode = btn.dataset.snaReviseMode === 'active' ? 'active' : 'sub_helper';
      render();
      return;
    }
    if (action === 'revise-run') {
      await runCandidateRevise(btn.dataset.snaCandId);
      return;
    }
    if (action === 'revise-stop') {
      const rst = getCandReviseState(btn.dataset.snaCandId);
      rst.abortController?.abort();
      return;
    }
    if (action === 'revise-revert') {
      const candId = btn.dataset.snaCandId;
      const cand = currentRun.candidates.find((c) => c.id === candId);
      if (!cand || typeof cand.originalContent !== 'string') return;
      if (cand.isShowingRevised) {
        cand.content = cand.originalContent;
        cand.isShowingRevised = false;
      } else if (typeof cand.revisedContent === 'string') {
        cand.content = cand.revisedContent;
        cand.isShowingRevised = true;
      }
      cand.wordCount = countWords(cand.content);
      stitchDonorSignature = '';
      render();
      return;
    }
    if (action === 'apply-samplers') {
      const candId = btn.dataset.snaCandId;
      const cand = currentRun.candidates.find((c) => c.id === candId);
      if (!cand || !cand.samplerOverrides || Object.keys(cand.samplerOverrides).length === 0) return;
      const { context: ctx, openaiMod } = getState();
      const res = applySamplersToActiveSettings(cand.samplerOverrides, {
        context: ctx,
        openaiMod,
        doc,
      });
      if (res.applied) {
        showToast(`🎛 Applied samplers to active settings: ${cand.samplerSummary || res.summary}`);
      } else {
        showToast('No sampler overrides available to apply.');
      }
      return;
    }
    if (action === 'pick') {
      if (picking) return;
      const candId = btn.dataset.snaCandId;
      picking = true;
      try {
        currentRun.abortAll();
        abortAllRevises();
        currentRun.revealed = true;
        currentRun.pickedCandidateId = candId;
        const result = await onPickWinner?.(currentRun, candId);
        close();
        if (result?.winner) {
          const tierTag =
            result.winner.tier === 'sub'
              ? 'SUB'
              : result.winner.tier === 'payg'
                ? 'PAYG'
                : 'API';
          const swipeNote =
            result.otherCount > 0
              ? ` — ${result.otherCount} other response${result.otherCount === 1 ? '' : 's'} saved as swipes!`
              : '!';
          const presetNote = result.adoptedPreset
            ? ` · Active preset switched to ${result.adoptedPreset}`
            : result.winner.effectivePresetName && currentRun?.hasMixedPresets
              ? ` · Preset: ${result.winner.effectivePresetName}`
              : '';
          showToast(
            `Picked ${result.winner.modelName || result.winner.modelId} (${tierTag})${presetNote}${swipeNote}`,
          );
        }
      } catch (err) {
        showToast(`Failed to save response: ${err?.message || err}`);
      } finally {
        picking = false;
      }
    }
  }

  function startTicker() {
    stopTicker();
    timerId = setInterval(() => {
      if (!currentRun) {
        stopTicker();
        return;
      }
      const anyStreaming = currentRun.candidates.some((c) => c.status === 'streaming');
      if (!anyStreaming) {
        stopTicker();
        return;
      }
      const now = Date.now();
      for (const c of currentRun.candidates) {
        if (c.status === 'streaming') {
          c.elapsedMs = now - c.startedAt;
        }
      }
      renderHeaderAndBadgesOnly();
    }, 200);
  }

  function stopTicker() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function renderHeaderAndBadgesOnly() {
    if (!drawerEl || !currentRun) return;
    for (const cand of currentRun.candidates) {
      const el = drawerEl.querySelector(`[data-sna-timer="${cand.id}"]`);
      if (el) {
        el.textContent = `${(cand.elapsedMs / 1000).toFixed(1)}s`;
      }
    }
  }

  function render() {
    if (!drawerEl || !currentRun) return;
    const { settings, context } = getState();
    const layout = settings.mobileArenaLayout === 'stack' ? 'stack' : 'tabs';
    const isBlindMasked = Boolean(currentRun.wasBlind && !currentRun.revealed);
    const anyStreaming = currentRun.candidates.some((c) => c.status === 'streaming');
    const doneCount = currentRun.candidates.filter(
      (c) => c.status === 'done' && c.content.trim().length > 0,
    ).length;
    const canStitch = doneCount >= 2;

    const headerSlot = drawerEl.querySelector('[data-sna-slot="header"]');
    if (headerSlot) {
      const presetHeaderPill =
        currentRun.hasMixedPresets || currentRun.hasCustomPreset
          ? isBlindMasked
            ? '<span class="sna-chip">🎭 Blind Preset Test</span>'
            : '<span class="sna-chip">🎭 Preset Arena</span>'
          : '';
      const samplerHeaderPill = currentRun.hasSamplerSpice
        ? isBlindMasked
          ? '<span class="sna-chip">🎲 Blind Sampler Test</span>'
          : currentRun.hasSamplerProfiles
            ? '<span class="sna-chip">🎲 Sampler Arena</span>'
            : '<span class="sna-chip">🎲 Spice On</span>'
        : '';
      const rerollPill = currentRun.isReroll
        ? '<span class="sna-chip" data-sna-role="reroll-pill" title="Empty chat bar: rerolling the latest AI reply as new swipes">🔄 Reroll</span>'
        : '';
      const curSpice = normalizeSamplerSpiceMode(settings.samplerSpiceMode);
      headerSlot.innerHTML = `
        <div class="sna-arena-header-left">
          <strong class="sna-arena-heading">⚔️ Parallel Arena</strong>
          <span class="sna-arena-progress">${doneCount}/${currentRun.candidates.length} ready</span>
          ${rerollPill}
          ${presetHeaderPill}
          ${samplerHeaderPill}
        </div>
        <div class="sna-arena-header-actions">
          <select
            class="sna-select-compact sna-spice-select"
            data-sna-arena-select="samplerSpiceMode"
            title="Sampler Spice mode for next Arena run"
            aria-label="Sampler Spice mode"
          >
            <option value="off" ${curSpice === 'off' ? 'selected' : ''}>🎲 Spice: Off</option>
            <option value="subtle" ${curSpice === 'subtle' ? 'selected' : ''}>🎲 Subtle (±10%)</option>
            <option value="wildcard" ${curSpice === 'wildcard' ? 'selected' : ''}>🎲 Wildcard</option>
          </select>
          ${
            canStitch
              ? `<button type="button" class="sna-btn sna-btn-sm ${stitchModeActive ? 'sna-btn-primary' : 'sna-btn-accent'}" data-sna-arena-action="open-stitch-tab">${stitchModeActive ? '← Cards' : '🧬 Stitch'}</button>`
              : ''
          }
          ${
            isBlindMasked
              ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-accent" data-sna-arena-action="reveal">👁 Reveal Models</button>`
              : ''
          }
          ${
            !stitchModeActive
              ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost sna-mobile-only" data-sna-arena-action="toggle-layout">
                  ${layout === 'stack' ? '▤ Tabs View' : '☰ Stack View'}
                </button>`
              : ''
          }
          ${
            anyStreaming
              ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-danger" data-sna-arena-action="cancel-all">■ Cancel All</button>`
              : `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="edit-lineup">⚙ Lineup</button>`
          }
          <button type="button" class="sna-btn sna-btn-icon" data-sna-arena-action="close" aria-label="Close Arena">✕</button>
        </div>
      `;
    }

    const tabsSlot = drawerEl.querySelector('[data-sna-slot="mobile-tabs"]');
    if (tabsSlot) {
      tabsSlot.classList.toggle('sna-hidden', layout === 'stack' && !stitchModeActive);
      const candTabs = currentRun.candidates
        .map((cand, idx) => {
          const meta = getCandidateDisplayMeta(cand, isBlindMasked);
          const statusDot =
            cand.status === 'streaming'
              ? '⏳'
              : cand.status === 'done'
                ? '✓'
                : cand.status === 'aborted'
                  ? '■'
                  : '⚠';
          const profileShort =
            cand.samplerProfile && SAMPLER_PROFILE_META[cand.samplerProfile]
              ? SAMPLER_PROFILE_META[cand.samplerProfile].shortLabel
              : '';
          const fullLabel = isBlindMasked
            ? `${statusDot} Candidate ${cand.letter}`
            : currentRun.hasSamplerProfiles && profileShort
              ? `${statusDot} ${cand.letter}: ${profileShort}`
              : currentRun.hasMixedPresets && cand.effectivePresetName
                ? `${statusDot} ${cand.letter}: ${cand.effectivePresetName}`
                : `${statusDot} ${cand.letter}: ${meta.title}`;
          const shortLabel = isBlindMasked
            ? `${statusDot} ${cand.letter}`
            : currentRun.hasSamplerProfiles && profileShort
              ? `${statusDot} ${cand.letter}: ${profileShort}`
              : currentRun.hasMixedPresets && cand.effectivePresetName
                ? `${statusDot} ${cand.letter}: ${cand.effectivePresetName}`
                : `${statusDot} ${cand.letter}: ${meta.title}`;
          const isActive = !stitchModeActive && idx === activeCardIndex;
          return `
            <button
              type="button"
              class="sna-arena-tab ${isActive ? 'sna-arena-tab-active' : ''}"
              data-sna-arena-action="select-tab"
              data-sna-index="${idx}"
              title="${escapeHtml(fullLabel)}"
              role="tab"
              aria-selected="${isActive ? 'true' : 'false'}"
            >${escapeHtml(shortLabel)}</button>
          `;
        })
        .join('');

      const stitchTab = canStitch
        ? `
          <button
            type="button"
            class="sna-arena-tab sna-arena-tab-stitch ${stitchModeActive ? 'sna-arena-tab-active' : ''}"
            data-sna-arena-action="open-stitch-tab"
            data-sna-force-open="1"
            role="tab"
            aria-selected="${stitchModeActive ? 'true' : 'false'}"
          >🧬 Stitch</button>
        `
        : '';

      tabsSlot.innerHTML = candTabs + stitchTab;
    }

    const cardsSlot = drawerEl.querySelector('[data-sna-slot="cards"]');
    const stitchPanel = drawerEl.querySelector('[data-sna-slot="stitch-panel"]');
    const footerSlot = drawerEl.querySelector('[data-sna-slot="drawer-footer"]');

    if (footerSlot) {
      const showPresetFooter = Boolean(
        !stitchModeActive && (currentRun.hasMixedPresets || currentRun.hasCustomPreset),
      );
      footerSlot.classList.toggle('sna-hidden', !showPresetFooter);
      if (showPresetFooter) {
        footerSlot.innerHTML = `
          <label class="sna-arena-adopt-toggle" title="${escapeHtml(DISPLAY_REGEX_INFO_TEXT)}">
            <input
              type="checkbox"
              data-sna-arena-toggle="autoAdoptWinningPreset"
              ${settings.autoAdoptWinningPreset !== false ? 'checked' : ''}
            />
            <span>Switch active preset to winner</span>
          </label>
          <span class="sna-arena-footer-note" data-sna-role="display-regex-note">${escapeHtml(DISPLAY_REGEX_INFO_TEXT)}</span>
        `;
      }
    }

    if (stitchPanel) {
      stitchPanel.classList.toggle('sna-hidden', !stitchModeActive);
    }
    if (cardsSlot) {
      cardsSlot.classList.toggle('sna-hidden', stitchModeActive);
    }

    if (stitchModeActive) {
      ensureStitchMounted();
      return;
    }

    if (cardsSlot) {
      cardsSlot.className = `sna-arena-cards sna-layout-${layout} sna-cols-${currentRun.candidates.length}`;
      cardsSlot.innerHTML = currentRun.candidates
        .map((cand, idx) => {
          const meta = getCandidateDisplayMeta(cand, isBlindMasked);
          const isMobileActive = idx === activeCardIndex;
          const elapsedStr = `${(cand.elapsedMs / 1000).toFixed(1)}s`;
          const canPick = cand.status === 'done' && cand.content.trim().length > 0;
          const rst = getCandReviseState(cand.id);
          const hasOriginal = typeof cand.originalContent === 'string';
          const renderedPreviewHtml =
            cand.status === 'error' || cand.status === 'aborted'
              ? ''
              : renderCandidatePreviewHtml(cand, context);
          const displayWordCount = renderedPreviewHtml
            ? countWords(renderedPreviewHtml)
            : cand.wordCount;

          let bodyHtml = '';
          if (cand.status === 'error' || cand.status === 'aborted') {
            bodyHtml = `
              <div class="sna-card-error">
                <strong>${escapeHtml(cand.error?.title || 'Error')}</strong>
                <p>${escapeHtml(cand.error?.message || 'Generation failed.')}</p>
                ${cand.error?.hint ? `<p class="sna-card-hint">💡 ${escapeHtml(cand.error.hint)}</p>` : ''}
              </div>
            `;
          } else {
            const reasoningHtml = cand.reasoning
              ? `
                <details class="sna-reasoning-box">
                  <summary>🧠 Reasoning (${cand.reasoning.length} chars)</summary>
                  <div class="sna-reasoning-text">${escapeHtml(cand.reasoning)}</div>
                </details>
              `
              : '';
            const revisedBanner =
              hasOriginal && cand.isShowingRevised
                ? `<div class="sna-revised-banner">✏️ Revised${cand.revisionFeedback ? `: "${escapeHtml(cand.revisionFeedback)}"` : ''}</div>`
                : '';
            const partialBanner =
              cand.partial && cand.partialNotice
                ? `<div class="sna-callout sna-callout-warn sna-partial-banner" data-sna-role="partial-banner">⚠️ ${escapeHtml(cand.partialNotice)}</div>`
                : '';
            const contentHtml = renderedPreviewHtml
              ? renderedPreviewHtml
              : `<div class="sna-streaming-placeholder">Generating response…</div>`;
            bodyHtml = `${reasoningHtml}${partialBanner}${revisedBanner}<div class="sna-rp-content mes_text">${contentHtml}</div>`;
          }

          const inlineReviseHtml =
            canPick && rst.open
              ? `
                <div class="sna-inline-revise-box" data-sna-role="card-revise-panel">
                  <div class="sna-inline-revise-modes">
                    <button
                      type="button"
                      class="sna-pill ${rst.mode === 'sub_helper' ? 'sna-pill-active' : ''}"
                      data-sna-arena-action="revise-mode"
                      data-sna-cand-id="${escapeHtml(cand.id)}"
                      data-sna-revise-mode="sub_helper"
                    >🟢 Sub Helper ($0)</button>
                    <button
                      type="button"
                      class="sna-pill ${rst.mode === 'active' ? 'sna-pill-active' : ''}"
                      data-sna-arena-action="revise-mode"
                      data-sna-cand-id="${escapeHtml(cand.id)}"
                      data-sna-revise-mode="active"
                    >Active Model</button>
                  </div>
                  <input
                    type="text"
                    class="sna-steer-note-input"
                    data-sna-card-revise-input="${escapeHtml(cand.id)}"
                    value="${escapeHtml(rst.feedback)}"
                    placeholder="Keep everything, just…"
                  />
                  ${rst.error ? `<div class="sna-card-error">${escapeHtml(rst.error)}</div>` : ''}
                  <div class="sna-inline-revise-actions">
                    ${
                      rst.streaming
                        ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-danger" data-sna-arena-action="revise-stop" data-sna-cand-id="${escapeHtml(cand.id)}">■ Stop</button>`
                        : `<button type="button" class="sna-btn sna-btn-sm sna-btn-primary" data-sna-arena-action="revise-run" data-sna-cand-id="${escapeHtml(cand.id)}" ${rst.feedback.trim() ? '' : 'disabled'}>▶ Run Revise</button>`
                    }
                    <button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="revise-toggle" data-sna-cand-id="${escapeHtml(cand.id)}">Cancel</button>
                  </div>
                </div>
              `
              : '';

          return `
            <article
              class="sna-arena-card ${isMobileActive ? 'sna-arena-card-active' : ''} sna-status-${cand.status}"
              data-sna-card-id="${escapeHtml(cand.id)}"
              data-sna-card-letter="${escapeHtml(cand.letter)}"
            >
              <div class="sna-card-header">
                <div class="sna-card-identity">
                  <div class="sna-card-title-row">
                    <span class="sna-letter-pill">${escapeHtml(cand.letter)}</span>
                    <span class="sna-card-title">${escapeHtml(meta.title)}</span>
                  </div>
                  <div class="sna-card-subtitle">${escapeHtml(meta.subtitle)}</div>
                </div>
                <div class="sna-card-badges">
                  ${meta.tierBadge}
                  ${meta.presetBadge}
                  ${meta.reasoningBadge}
                  ${meta.profileBadge}
                  ${meta.samplerBadge}
                  <span class="sna-chip" data-sna-timer="${escapeHtml(cand.id)}">${elapsedStr}</span>
                  <span class="sna-chip" data-sna-wordcount="${escapeHtml(cand.id)}">${displayWordCount}w</span>
                </div>
              </div>

              <div class="sna-card-body">
                ${bodyHtml}
              </div>

              ${inlineReviseHtml}

              <div class="sna-card-footer">
                ${
                  cand.status === 'streaming'
                    ? `<button type="button" class="sna-btn sna-btn-danger sna-btn-block" data-sna-arena-action="abort-card" data-sna-cand-id="${escapeHtml(cand.id)}">${cand.content && cand.content.trim().length > 0 ? '■ Stop &amp; Keep Draft' : '■ Abort'}</button>`
                    : `
                      <div class="sna-card-footer-row">
                        <button type="button" class="sna-btn sna-btn-primary sna-card-pick-btn" data-sna-arena-action="pick" data-sna-cand-id="${escapeHtml(cand.id)}" ${canPick && !rst.streaming ? '' : 'disabled'}>✓ Choose</button>
                        <button type="button" class="sna-btn sna-btn-sm ${rst.open ? 'sna-btn-accent' : ''}" data-sna-arena-action="revise-toggle" data-sna-cand-id="${escapeHtml(cand.id)}" ${canPick ? '' : 'disabled'}>✏️ Revise</button>
                        ${
                          typeof currentRun?.retryCandidate === 'function'
                            ? `<button type="button" class="sna-btn sna-btn-sm ${cand.partial || cand.status === 'error' || cand.status === 'aborted' ? 'sna-btn-accent' : 'sna-btn-ghost'}" data-sna-arena-action="retry-card" data-sna-cand-id="${escapeHtml(cand.id)}" title="Re-run just this candidate slot">🔄 Retry</button>`
                            : ''
                        }
                        ${
                          canPick &&
                          !isBlindMasked &&
                          cand.samplerOverrides &&
                          Object.keys(cand.samplerOverrides).length > 0
                            ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="apply-samplers" data-sna-cand-id="${escapeHtml(cand.id)}" title="Apply Samplers to Active Settings">🎛 Apply Samplers</button>`
                            : ''
                        }
                        ${
                          hasOriginal
                            ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="revise-revert" data-sna-cand-id="${escapeHtml(cand.id)}" title="Toggle between original and revised version">${cand.isShowingRevised ? '↩ Original' : '↪ Revised'}</button>`
                            : ''
                        }
                      </div>
                    `
                }
              </div>
            </article>
          `;
        })
        .join('');
    }
  }

  function openRun(runState) {
    ensureDrawer();
    currentRun = runState;
    activeCardIndex = 0;
    stitchModeActive = false;
    stitchSession = null;
    stitchWorkspace = null;
    stitchDonorSignature = '';
    abortAllRevises();
    picking = false;
    drawerEl.classList.remove('sna-hidden');
    render();
    startTicker();
  }

  function updateRun(runState) {
    if (!currentRun || currentRun.id !== runState.id) return;
    currentRun = runState;
    // Avoid re-rendering Stitch panel mid-edit if user is already in Stitch mode
    if (!stitchModeActive) {
      render();
    }
  }

  function close() {
    stopTicker();
    abortAllRevises();
    if (currentRun?.id) {
      void sharedWakeLock.release(currentRun.id);
    }
    currentRun = null;
    stitchModeActive = false;
    stitchSession = null;
    stitchWorkspace = null;
    stitchDonorSignature = '';
    drawerEl?.classList.add('sna-hidden');
  }

  return {
    openRun,
    updateRun,
    close,
    showToast,
    isOpen: () => Boolean(currentRun && drawerEl && !drawerEl.classList.contains('sna-hidden')),
  };
}
