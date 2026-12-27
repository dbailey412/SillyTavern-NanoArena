import { sharedOverlayDismiss } from './overlay-dismiss.js';
import { detectStitchMixedFormatWarning } from './preset-assembler.js';
import {
  JOINER_LABELS,
  buildDonorsFromMessageSwipes,
  commitSwipesStitchedResult,
  createStitchSession,
  findLatestAssistantMessage,
} from './stitch-engine.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Mount a reusable, mobile-first Stitch workspace inside any container
 * (used both inside the Arena Drawer `🧬 Stitch` tab AND the standalone
 * Latest Swipes mobile sheet).
 */
export function mountStitchWorkspace({
  container,
  session,
  onCommit,
  onCommitCleanup = null,
  commitLabel = '✓ Commit Stitched Response',
  showCleanupButton = false,
  doc = globalThis.document,
}) {
  let openSwapBlockIdx = null;
  let insertTrayOpen = false;
  let committing = false;

  const root = doc.createElement('div');
  root.className = 'sna-stitch-workspace';
  root.setAttribute('data-sna-component', 'stitch-workspace');
  container.innerHTML = '';
  container.appendChild(root);

  function render() {
    const st = session.getState();
    const donors = session.getDonors();
    const blocks = session.getBlocks();
    const wordCount = session.getWordCount();
    const canUndo = session.canUndo();
    const undoDepth = session.undoDepth();
    const isEmpty = session.getAssembledText().trim().length === 0;
    const mixedFormatTip = detectStitchMixedFormatWarning(donors);

    const granularityTabs = [
      { id: 'paragraphs', label: '¶ Paragraphs' },
      { id: 'dialogue', label: '💬 Dialogue' },
      { id: 'sentences', label: '📝 Sentences' },
    ];

    const donorBarHtml = donors
      .map(
        (d) => `
        <button
          type="button"
          class="sna-btn sna-btn-sm sna-stitch-source-pill sna-donor-${d.colorIndex} ${st.baseDonorId === d.id ? 'sna-stitch-source-active' : ''}"
          data-sna-stitch-action="use-base"
          data-sna-donor-id="${escapeHtml(d.id)}"
          title="Use ${escapeHtml(d.label)} as base"
        >
          <span class="sna-donor-badge sna-donor-${d.colorIndex}">${escapeHtml(d.shortBadge)}</span>
          <span class="sna-stitch-source-label">${escapeHtml(d.label)}</span>
        </button>
      `,
      )
      .join('');

    let insertTrayHtml = '';
    if (insertTrayOpen && !st.rawMode) {
      const insertItems = [];
      for (const d of donors) {
        const dBlocks = session.getDonorBlocks(d.id);
        for (const blk of dBlocks) {
          insertItems.push(blk);
        }
      }
      insertTrayHtml = `
        <div class="sna-stitch-tray" data-sna-role="insert-tray">
          <div class="sna-stitch-tray-head">
            <span>Tap a block to append to draft:</span>
            <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-stitch-action="toggle-insert">✕</button>
          </div>
          <div class="sna-stitch-tray-list">
            ${insertItems
              .map(
                (blk) => `
              <button
                type="button"
                class="sna-stitch-tray-item"
                data-sna-stitch-action="insert-block"
                data-sna-donor-id="${escapeHtml(blk.donorId)}"
                data-sna-donor-block-idx="${blk.index}"
              >
                <span class="sna-donor-badge sna-donor-${blk.donorColorIndex}">${escapeHtml(blk.donorBadge)}</span>
                <span class="sna-stitch-tray-text">${escapeHtml(blk.text.slice(0, 160))}${blk.text.length > 160 ? '…' : ''}</span>
              </button>
            `,
              )
              .join('')}
          </div>
        </div>
      `;
    }

    let bodyHtml = '';
    if (st.rawMode) {
      bodyHtml = `
        <div class="sna-stitch-raw-wrap">
          <textarea
            class="sna-stitch-raw-textarea"
            data-sna-role="raw-textarea"
            rows="12"
            placeholder="Edit stitched response text directly…"
          >${escapeHtml(st.rawText)}</textarea>
        </div>
      `;
    } else if (blocks.length === 0) {
      bodyHtml = `
        <div class="sna-empty-state">
          Draft is empty. Tap a donor pill above to load it as base, or tap <strong>+ Insert</strong>.
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="sna-stitch-blocks" data-sna-role="blocks">
          ${blocks
            .map((blk, idx) => {
              const isLast = idx === blocks.length - 1;
              const isSwapOpen = openSwapBlockIdx === idx;
              const joinerLabel = JOINER_LABELS[blk.joiner] || '¶';
              const kindBadge =
                st.granularity === 'dialogue'
                  ? `<span class="sna-chip">${blk.kind === 'dialogue' ? '💬 Dialogue' : '📖 Narration'}</span>`
                  : '';

              let swapTrayHtml = '';
              if (isSwapOpen) {
                const candidates = session.getSwapCandidatesForBlock(idx);
                swapTrayHtml = `
                  <div class="sna-stitch-tray sna-stitch-swap-tray" data-sna-role="swap-tray" data-sna-block-idx="${idx}">
                    <div class="sna-stitch-tray-head">
                      <span>Replace block #${idx + 1} with:</span>
                      <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-stitch-action="close-swap">✕</button>
                    </div>
                    <div class="sna-stitch-tray-list">
                      ${
                        candidates.length === 0
                          ? `<div class="sna-muted">No alternate blocks available from other donors.</div>`
                          : candidates
                              .map(
                                (cand) => `
                              <button
                                type="button"
                                class="sna-stitch-tray-item"
                                data-sna-stitch-action="apply-swap"
                                data-sna-block-idx="${idx}"
                                data-sna-donor-id="${escapeHtml(cand.donorId)}"
                                data-sna-donor-block-idx="${cand.index}"
                              >
                                <span class="sna-donor-badge sna-donor-${cand.donorColorIndex}">${escapeHtml(cand.donorBadge)}</span>
                                <span class="sna-stitch-tray-text">${escapeHtml(cand.text.slice(0, 180))}${cand.text.length > 180 ? '…' : ''}</span>
                              </button>
                            `,
                              )
                              .join('')
                      }
                    </div>
                  </div>
                `;
              }

              return `
                <div class="sna-stitch-block-card" data-sna-stitch-block="${idx}">
                  <div class="sna-stitch-block-top">
                    <div class="sna-stitch-block-meta">
                      <span class="sna-donor-badge sna-donor-${blk.donorColorIndex}">${escapeHtml(blk.donorBadge)}</span>
                      <span class="sna-muted">#${idx + 1}</span>
                      ${kindBadge}
                    </div>
                    <div class="sna-stitch-block-controls">
                      <button
                        type="button"
                        class="sna-btn sna-btn-sm ${isSwapOpen ? 'sna-btn-accent' : ''}"
                        data-sna-stitch-action="toggle-swap"
                        data-sna-block-idx="${idx}"
                        title="Swap this block with another donor"
                      >🔄 Swap</button>
                      <button
                        type="button"
                        class="sna-btn sna-btn-icon sna-stitch-mini-btn"
                        data-sna-stitch-action="move-up"
                        data-sna-block-idx="${idx}"
                        ${idx === 0 ? 'disabled' : ''}
                        aria-label="Move block up"
                        title="Move up"
                      >↑</button>
                      <button
                        type="button"
                        class="sna-btn sna-btn-icon sna-stitch-mini-btn"
                        data-sna-stitch-action="move-down"
                        data-sna-block-idx="${idx}"
                        ${isLast ? 'disabled' : ''}
                        aria-label="Move block down"
                        title="Move down"
                      >↓</button>
                      ${
                        !isLast
                          ? `<button
                              type="button"
                              class="sna-btn sna-btn-sm sna-stitch-joiner-btn"
                              data-sna-stitch-action="cycle-joiner"
                              data-sna-block-idx="${idx}"
                              title="Cycle joiner (¶ paragraph / ↵ newline / ␣ space)"
                            >${joinerLabel}</button>`
                          : ''
                      }
                      <button
                        type="button"
                        class="sna-btn sna-btn-icon sna-btn-danger sna-stitch-mini-btn"
                        data-sna-stitch-action="delete-block"
                        data-sna-block-idx="${idx}"
                        aria-label="Delete block"
                        title="Delete block"
                      >×</button>
                    </div>
                  </div>
                  <div class="sna-stitch-block-text">${escapeHtml(blk.text)}</div>
                  ${swapTrayHtml}
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }

    root.innerHTML = `
      <div class="sna-stitch-controls-bar">
        <div class="sna-stitch-granularity" role="tablist" aria-label="Split granularity">
          ${granularityTabs
            .map(
              (t) => `
            <button
              type="button"
              class="sna-pill ${st.granularity === t.id ? 'sna-pill-active' : ''}"
              data-sna-stitch-action="granularity"
              data-sna-granularity="${t.id}"
              aria-pressed="${st.granularity === t.id ? 'true' : 'false'}"
            >${t.label}</button>
          `,
            )
            .join('')}
        </div>

        <div class="sna-stitch-source-bar" aria-label="Use donor as base">
          <span class="sna-muted sna-stitch-source-prefix">Base:</span>
          ${donorBarHtml}
        </div>

        <div class="sna-stitch-toolbar">
          <button
            type="button"
            class="sna-btn sna-btn-sm ${st.rawMode ? 'sna-btn-accent' : ''}"
            data-sna-stitch-action="toggle-raw"
          >✏️ ${st.rawMode ? 'Blocks View' : 'Raw Text'}</button>
          ${
            !st.rawMode
              ? `<button
                  type="button"
                  class="sna-btn sna-btn-sm ${insertTrayOpen ? 'sna-btn-accent' : ''}"
                  data-sna-stitch-action="toggle-insert"
                >+ Insert</button>`
              : ''
          }
          <button
            type="button"
            class="sna-btn sna-btn-sm sna-btn-ghost"
            data-sna-stitch-action="undo"
            ${canUndo ? '' : 'disabled'}
          >↩ Undo${undoDepth > 0 ? ` (${undoDepth})` : ''}</button>
          <span class="sna-chip sna-stitch-wordcount" data-sna-role="wordcount">${wordCount}w</span>
        </div>
      </div>

      ${
        mixedFormatTip
          ? `<div class="sna-stitch-tip-banner" data-sna-role="stitch-mixed-tip">${escapeHtml(mixedFormatTip)}</div>`
          : ''
      }

      ${insertTrayHtml}

      <div class="sna-stitch-body">
        ${bodyHtml}
      </div>

      <div class="sna-stitch-footer">
        <button
          type="button"
          class="sna-btn sna-btn-primary sna-stitch-commit-btn"
          data-sna-stitch-action="commit"
          ${isEmpty || committing ? 'disabled' : ''}
        >${escapeHtml(commitLabel)}</button>
        ${
          showCleanupButton
            ? `<button
                type="button"
                class="sna-btn sna-btn-accent"
                data-sna-stitch-action="commit-cleanup"
                ${isEmpty || committing ? 'disabled' : ''}
              >🧹 Save &amp; Clean Up</button>`
            : ''
        }
      </div>
    `;
  }

  let rawUndoTimer = null;

  root.addEventListener('input', (event) => {
    if (event.target?.matches?.('[data-sna-role="raw-textarea"]')) {
      const nextVal = event.target.value;
      session.setRawText(nextVal);
      const wc = root.querySelector('[data-sna-role="wordcount"]');
      if (wc) wc.textContent = `${session.getWordCount()}w`;
      const isEmptyNow = nextVal.trim().length === 0;
      for (const action of ['commit', 'commit-cleanup']) {
        const btn = root.querySelector(`button[data-sna-stitch-action="${action}"]`);
        if (btn) btn.disabled = isEmptyNow || committing;
      }
      clearTimeout(rawUndoTimer);
      rawUndoTimer = setTimeout(() => {
        session.commitRawTextEdit(nextVal);
      }, 650);
    }
  });

  root.addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-sna-stitch-action]');
    if (!btn) return;
    event.preventDefault();
    const action = btn.dataset.snaStitchAction;

    if (action === 'granularity') {
      session.setGranularity(btn.dataset.snaGranularity);
      openSwapBlockIdx = null;
      render();
      return;
    }
    if (action === 'use-base') {
      session.useAsBase(btn.dataset.snaDonorId);
      openSwapBlockIdx = null;
      insertTrayOpen = false;
      render();
      return;
    }
    if (action === 'toggle-raw') {
      session.toggleRawMode();
      openSwapBlockIdx = null;
      insertTrayOpen = false;
      render();
      return;
    }
    if (action === 'toggle-insert') {
      insertTrayOpen = !insertTrayOpen;
      openSwapBlockIdx = null;
      render();
      return;
    }
    if (action === 'insert-block') {
      const donorId = btn.dataset.snaDonorId;
      const dIdx = Number(btn.dataset.snaDonorBlockIdx);
      session.insertBlock(session.getBlocks().length - 1, donorId, dIdx);
      insertTrayOpen = false;
      render();
      return;
    }
    if (action === 'toggle-swap') {
      const idx = Number(btn.dataset.snaBlockIdx);
      openSwapBlockIdx = openSwapBlockIdx === idx ? null : idx;
      insertTrayOpen = false;
      render();
      return;
    }
    if (action === 'close-swap') {
      openSwapBlockIdx = null;
      render();
      return;
    }
    if (action === 'apply-swap') {
      const idx = Number(btn.dataset.snaBlockIdx);
      const donorId = btn.dataset.snaDonorId;
      const dIdx = Number(btn.dataset.snaDonorBlockIdx);
      session.swapBlock(idx, donorId, dIdx);
      openSwapBlockIdx = null;
      render();
      return;
    }
    if (action === 'move-up') {
      const idx = Number(btn.dataset.snaBlockIdx);
      if (session.moveBlock(idx, -1)) {
        if (openSwapBlockIdx === idx) openSwapBlockIdx = idx - 1;
        render();
      }
      return;
    }
    if (action === 'move-down') {
      const idx = Number(btn.dataset.snaBlockIdx);
      if (session.moveBlock(idx, 1)) {
        if (openSwapBlockIdx === idx) openSwapBlockIdx = idx + 1;
        render();
      }
      return;
    }
    if (action === 'delete-block') {
      const idx = Number(btn.dataset.snaBlockIdx);
      session.deleteBlock(idx);
      openSwapBlockIdx = null;
      render();
      return;
    }
    if (action === 'cycle-joiner') {
      const idx = Number(btn.dataset.snaBlockIdx);
      session.cycleJoiner(idx);
      render();
      return;
    }
    if (action === 'undo') {
      if (session.undo()) {
        openSwapBlockIdx = null;
        render();
      }
      return;
    }
    if ((action === 'commit' || action === 'commit-cleanup') && !committing) {
      committing = true;
      render();
      try {
        const text = session.getAssembledText();
        const donors = session.getUsedDonorModelIds();
        if (action === 'commit-cleanup' && typeof onCommitCleanup === 'function') {
          await onCommitCleanup({ text, donors });
        } else {
          await onCommit?.({ text, donors });
        }
      } finally {
        committing = false;
        if (root.isConnected) render();
      }
    }
  });

  render();

  return {
    render,
    getSession: () => session,
  };
}

/**
 * Standalone body-level mobile sheet for `🧬 Stitch Latest Swipes`
 * (loads `swipes[]` from the latest multi-swipe assistant message in `context.chat`).
 */
export function createStitchSheetController({
  getState,
  onCommitted,
  onToast,
  doc = globalThis.document,
}) {
  let backdropEl = null;
  let isOpen = false;

  function ensureSheet() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;
    backdropEl = doc.createElement('div');
    backdropEl.className = 'sna-sheet-backdrop sna-hidden';
    backdropEl.setAttribute('data-sna-component', 'stitch-sheet');
    backdropEl.setAttribute('role', 'dialog');
    backdropEl.setAttribute('aria-modal', 'true');
    backdropEl.setAttribute('aria-label', 'Stitch Latest Swipes');

    backdropEl.innerHTML = `
      <div class="sna-sheet-shell">
        <header class="sna-sheet-header">
          <strong>🧬 Stitch Latest Swipes</strong>
          <button type="button" class="sna-btn sna-btn-icon" data-sna-sheet-close="1" aria-label="Close Stitch Sheet">✕</button>
        </header>
        <div class="sna-sheet-body" data-sna-slot="stitch-body"></div>
      </div>
    `;

    // Attach to document.body (NEVER #chat!)
    doc.body.appendChild(backdropEl);

    backdropEl.addEventListener('click', (event) => {
      if (event.target === backdropEl || event.target.closest('[data-sna-sheet-close]')) {
        event.preventDefault();
        close();
      }
    });

    return backdropEl;
  }

  function open() {
    const { context } = getState();
    const targetChatId = context?.chatId ?? null;
    const found = findLatestAssistantMessage(context?.chat, { minSwipes: 2 });
    if (!found) {
      onToast?.('Latest assistant reply needs at least 2 swipes to stitch.');
      return false;
    }

    const donors = buildDonorsFromMessageSwipes(found.message);
    if (donors.length < 2) {
      onToast?.('Need at least 2 non-empty swipes to stitch.');
      return false;
    }

    const targetMessageRef = found.message;
    ensureSheet();
    const bodySlot = backdropEl.querySelector('[data-sna-slot="stitch-body"]');
    const initialBaseIdx = Math.min(
      Math.max(0, Number(found.message.swipe_id) || 0),
      donors.length - 1,
    );
    const session = createStitchSession({
      donors,
      granularity: 'paragraphs',
      initialBaseIndex: initialBaseIdx,
    });

    mountStitchWorkspace({
      container: bodySlot,
      session,
      commitLabel: '✓ Save as New Swipe',
      showCleanupButton: true,
      doc,
      async onCommit({ text, donors: usedDonors }) {
        try {
          const result = await commitSwipesStitchedResult({
            messageIndex: found.index,
            stitchedText: text,
            donorIds: usedDonors,
            cleanupUnused: false,
            context,
            expectedChatId: targetChatId,
            expectedMessageRef: targetMessageRef,
          });
          close();
          onCommitted?.(result);
          onToast?.(`Saved stitched reply as Swipe #${result.swipeId + 1}!`);
        } catch (err) {
          onToast?.(`Stitch save failed: ${err?.message || err}`);
        }
      },
      async onCommitCleanup({ text, donors: usedDonors }) {
        try {
          const result = await commitSwipesStitchedResult({
            messageIndex: found.index,
            stitchedText: text,
            donorIds: usedDonors,
            cleanupUnused: true,
            context,
            expectedChatId: targetChatId,
            expectedMessageRef: targetMessageRef,
          });
          close();
          onCommitted?.(result);
          onToast?.('Saved stitched reply and cleaned up unused swipes!');
        } catch (err) {
          onToast?.(`Stitch cleanup failed: ${err?.message || err}`);
        }
      },
    });

    isOpen = true;
    backdropEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('stitch-sheet', () => close());
    return true;
  }

  function close() {
    isOpen = false;
    sharedOverlayDismiss.remove('stitch-sheet');
    backdropEl?.classList.add('sna-hidden');
  }

  return {
    open,
    close,
    isOpen: () => isOpen,
  };
}
