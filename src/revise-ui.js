import { DEFAULT_REVISE_HELPER_MODEL_ID } from './constants.js';
import { getOaiSettings } from './curator-sync.js';
import { sharedOverlayDismiss } from './overlay-dismiss.js';
import {
  commitRevisedSwipe,
  resolveHelperTarget,
  runSurgicalRevise,
} from './revise-runner.js';
import { saveExtensionSettings } from './settings.js';
import { findLatestAssistantMessage } from './stitch-engine.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Body-level mobile sheet for `✏️ Revise Last Reply`.
 * Attaches strictly to `document.body` (NEVER `#chat`).
 */
export function createReviseSheetController({
  getState,
  onCommitted,
  onHelperUsage = null,
  onToast,
  doc = globalThis.document,
}) {
  let backdropEl = null;
  let isOpen = false;
  let targetChatId = null;
  let targetMessageIndex = -1;
  let targetMessageRef = null;
  let originalText = '';
  let feedbackText = '';
  let revisedText = '';
  let lastRunMeta = null;
  let isStreaming = false;
  let errorMsg = '';
  let abortController = null;

  function ensureSheet() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;

    backdropEl = doc.createElement('div');
    backdropEl.className = 'sna-sheet-backdrop sna-hidden';
    backdropEl.setAttribute('data-sna-component', 'revise-sheet');
    backdropEl.setAttribute('role', 'dialog');
    backdropEl.setAttribute('aria-modal', 'true');
    backdropEl.setAttribute('aria-label', 'Revise Last Reply');

    backdropEl.innerHTML = `
      <div class="sna-sheet-shell">
        <header class="sna-sheet-header">
          <strong>✏️ Revise Last Reply</strong>
          <button type="button" class="sna-btn sna-btn-icon" data-sna-revise-action="close" aria-label="Close Revise">✕</button>
        </header>
        <div class="sna-sheet-body sna-revise-sheet-body" data-sna-slot="revise-body"></div>
      </div>
    `;

    doc.body.appendChild(backdropEl);

    backdropEl.addEventListener('click', async (event) => {
      if (event.target === backdropEl) {
        close();
        return;
      }
      const btn = event.target.closest('button[data-sna-revise-action]');
      if (!btn) return;
      event.preventDefault();
      await handleAction(btn);
    });

    backdropEl.addEventListener('input', (event) => {
      if (event.target?.matches?.('[data-sna-role="revise-feedback"]')) {
        feedbackText = event.target.value;
        const runBtn = backdropEl.querySelector('[data-sna-revise-action="run"]');
        if (runBtn) runBtn.disabled = isStreaming || !feedbackText.trim();
      } else if (event.target?.matches?.('[data-sna-role="revise-helper-model"]')) {
        const { settings, context } = getState();
        const val = event.target.value.trim();
        if (val) {
          settings.reviseHelperModelId = val;
          saveExtensionSettings(context);
        }
      }
    });

    backdropEl.addEventListener('change', (event) => {
      if (event.target?.matches?.('[data-sna-role="revise-helper-model"]')) {
        const { settings, context } = getState();
        const val = event.target.value.trim();
        if (val) {
          settings.reviseHelperModelId = val;
          saveExtensionSettings(context);
        }
      }
    });

    return backdropEl;
  }

  async function handleAction(btn) {
    const action = btn.dataset.snaReviseAction;
    const { settings, context, catalogMap, openaiMod } = getState();

    if (action === 'close') {
      abortController?.abort();
      close();
      return;
    }

    if (action === 'set-mode') {
      const mode = btn.dataset.snaReviseMode === 'active' ? 'active' : 'sub_helper';
      settings.reviseModelMode = mode;
      saveExtensionSettings(context);
      render();
      return;
    }

    if (action === 'stop') {
      abortController?.abort();
      return;
    }

    if (action === 'run') {
      if (isStreaming || !feedbackText.trim()) return;
      const baseOai = getOaiSettings(context, openaiMod) || {};
      // Resolve target metadata BEFORE streaming so stopping mid-stream still attributes the right model/tier!
      const resolvedTarget = resolveHelperTarget({
        settings,
        catalogMap,
        baseOaiSettings: baseOai,
      });
      isStreaming = true;
      errorMsg = '';
      revisedText = '';
      lastRunMeta = {
        modelId: resolvedTarget.modelId,
        tier: resolvedTarget.tier,
        mode: resolvedTarget.mode,
        source: resolvedTarget.source,
      };
      abortController = new AbortController();
      render();

      try {
        const res = await runSurgicalRevise({
          originalText,
          feedback: feedbackText,
          catalogMap,
          settings,
          context,
          openaiMod,
          signal: abortController.signal,
          onDelta({ content }) {
            // Ignore reasoning-only deltas
            if (!content) return;
            revisedText = content;
            const previewEl = backdropEl?.querySelector?.('[data-sna-role="revise-preview"]');
            if (previewEl) {
              previewEl.textContent = content;
            }
          },
        });
        revisedText = res.content;
        lastRunMeta = res;
        if (res?.costInfo) {
          onHelperUsage?.({
            helperAction: 'revise',
            modelId: res.modelId,
            costInfo: res.costInfo,
          });
        }
      } catch (err) {
        if (err?.name !== 'AbortError') {
          errorMsg = err?.message || String(err);
        }
      } finally {
        isStreaming = false;
        abortController = null;
        render();
      }
      return;
    }

    if (action === 'save-swipe') {
      if (!revisedText.trim() || isStreaming) return;
      try {
        const res = await commitRevisedSwipe({
          messageIndex: targetMessageIndex,
          revisedText,
          feedback: feedbackText,
          modelId: lastRunMeta?.modelId || settings.reviseHelperModelId,
          tier: lastRunMeta?.tier || 'sub',
          source: lastRunMeta?.source || 'nanogpt',
          context,
          expectedChatId: targetChatId,
          expectedMessageRef: targetMessageRef,
        });
        close();
        onCommitted?.(res);
        onToast?.(`Saved revised reply as Swipe #${res.swipeId + 1}!`);
      } catch (err) {
        errorMsg = err?.message || String(err);
        render();
      }
    }
  }

  function render() {
    if (!backdropEl) return;
    const body = backdropEl.querySelector('[data-sna-slot="revise-body"]');
    if (!body) return;

    const { settings, catalogModels, context, openaiMod } = getState();
    const oai = getOaiSettings(context, openaiMod);
    const activeModel = oai?.nanogpt_model || 'Active Model';
    const mode = settings.reviseModelMode === 'active' ? 'active' : 'sub_helper';
    const helperModelId = settings.reviseHelperModelId || DEFAULT_REVISE_HELPER_MODEL_ID;
    const subModels = (catalogModels || []).filter((m) => m.tier === 'sub' && !m.isNonRpUtility);

    body.innerHTML = `
      <details class="sna-revise-original-box" open>
        <summary>Original Reply (${originalText.trim().split(/\s+/).filter(Boolean).length}w)</summary>
        <div class="sna-revise-original-text">${escapeHtml(originalText)}</div>
      </details>

      <div class="sna-revise-mode-row">
        <button
          type="button"
          class="sna-pill ${mode === 'sub_helper' ? 'sna-pill-active' : ''}"
          data-sna-revise-action="set-mode"
          data-sna-revise-mode="sub_helper"
        >🟢 Sub Helper ($0)</button>
        <button
          type="button"
          class="sna-pill ${mode === 'active' ? 'sna-pill-active' : ''}"
          data-sna-revise-action="set-mode"
          data-sna-revise-mode="active"
        >Active Model (${escapeHtml(activeModel.split('/').pop())})</button>
      </div>

      ${
        mode === 'sub_helper'
          ? `
        <div class="sna-revise-helper-row">
          <label class="sna-muted" for="sna_revise_helper_input">Sub Helper Model:</label>
          <input
            id="sna_revise_helper_input"
            type="text"
            class="sna-search-input sna-revise-helper-input"
            list="sna_sub_helper_datalist"
            data-sna-role="revise-helper-model"
            value="${escapeHtml(helperModelId)}"
          />
          <datalist id="sna_sub_helper_datalist">
            ${subModels.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join('')}
          </datalist>
        </div>
      `
          : ''
      }

      <label class="sna-muted" for="sna_revise_feedback_input">What should change? (untouched paragraphs stay verbatim)</label>
      <textarea
        id="sna_revise_feedback_input"
        class="sna-revise-textarea"
        data-sna-role="revise-feedback"
        rows="3"
        placeholder="Keep everything, just make her dialogue warmer and remove the last sentence…"
      >${escapeHtml(feedbackText)}</textarea>

      <div class="sna-revise-actions">
        ${
          isStreaming
            ? `<button type="button" class="sna-btn sna-btn-danger sna-btn-block" data-sna-revise-action="stop">■ Stop Streaming</button>`
            : `<button type="button" class="sna-btn sna-btn-primary sna-btn-block" data-sna-revise-action="run" ${feedbackText.trim() ? '' : 'disabled'}>✏️ Run Revise</button>`
        }
      </div>

      ${errorMsg ? `<div class="sna-card-error">${escapeHtml(errorMsg)}</div>` : ''}

      <div class="sna-revise-preview-wrap ${revisedText || isStreaming ? '' : 'sna-hidden'}">
        <div class="sna-revise-preview-head">
          <strong>${isStreaming ? '⏳ Streaming Revision…' : '✓ Revised Preview'}</strong>
          ${lastRunMeta ? `<span class="sna-badge ${lastRunMeta.mode === 'sub_helper' ? 'sna-badge-sub' : 'sna-badge-muted'}">${lastRunMeta.mode === 'sub_helper' ? '🟢 $0 Sub Helper' : escapeHtml(lastRunMeta.modelId)}</span>` : ''}
        </div>
        <div class="sna-revise-preview-box" data-sna-role="revise-preview">${escapeHtml(revisedText)}</div>
        <button
          type="button"
          class="sna-btn sna-btn-primary sna-btn-block"
          data-sna-revise-action="save-swipe"
          ${isStreaming || !revisedText.trim() ? 'disabled' : ''}
        >✓ Save as New Swipe</button>
      </div>
    `;
  }

  function open() {
    const { context } = getState();
    const found = findLatestAssistantMessage(context?.chat, { minSwipes: 1 });
    if (!found || !String(found.message?.mes || '').trim()) {
      onToast?.('No assistant reply found to revise.');
      return false;
    }

    targetChatId = context?.chatId ?? null;
    targetMessageIndex = found.index;
    targetMessageRef = found.message;
    originalText = String(found.message.mes || '');
    feedbackText = '';
    revisedText = '';
    lastRunMeta = null;
    errorMsg = '';
    isStreaming = false;

    ensureSheet();
    isOpen = true;
    backdropEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('revise-sheet', () => close());
    render();
    return true;
  }

  function close() {
    isOpen = false;
    sharedOverlayDismiss.remove('revise-sheet');
    abortController?.abort();
    abortController = null;
    isStreaming = false;
    targetChatId = null;
    targetMessageRef = null;
    backdropEl?.classList.add('sna-hidden');
  }

  return {
    open,
    close,
    isOpen: () => isOpen,
  };
}
