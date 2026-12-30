import { sharedOverlayDismiss } from './overlay-dismiss.js';
import {
  appendSequentialGreetingToChat,
  buildDefaultSceneTransitionText,
  ensureActiveCharacterHydrated,
  getFreshContext,
  inspectChatGreetingProgress,
  undoLastInsertedGreeting,
} from './sequential-greetings.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Body-level mobile sheet for `📖 Sequential Greetings / Scenes` (continuous ongoing memory).
 * Strictly attaches to `document.body` (NEVER `#chat` or `#sheld`).
 */
export function createGreetingsSheetController({
  getState,
  onChanged = null,
  onToast = null,
  doc = globalThis.document,
}) {
  let backdropEl = null;
  let isOpen = false;
  let targetChatId = null;
  let insertTransition = true;
  let customTransitionText = '';
  let expandedIndices = new Set();
  let busy = false;

  function ensureSheet() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;

    backdropEl = doc.createElement('div');
    backdropEl.className = 'sna-sheet-backdrop sna-hidden';
    backdropEl.setAttribute('data-sna-component', 'greetings-sheet');
    backdropEl.setAttribute('role', 'dialog');
    backdropEl.setAttribute('aria-modal', 'true');
    backdropEl.setAttribute('aria-label', 'Character Sequential Greetings and Scenes');

    backdropEl.innerHTML = `
      <div class="sna-sheet-shell sna-greetings-sheet-shell">
        <header class="sna-sheet-header">
          <div class="sna-greetings-header-title">
            <strong data-sna-role="greetings-sheet-title">📖 Sequential Scenes</strong>
            <span class="sna-muted" data-sna-role="greetings-sheet-subtitle"></span>
          </div>
          <button type="button" class="sna-btn sna-btn-icon" data-sna-greet-action="close" aria-label="Close Scenes">✕</button>
        </header>
        <div class="sna-sheet-body sna-greetings-sheet-body" data-sna-slot="greetings-body"></div>
      </div>
    `;

    doc.body.appendChild(backdropEl);

    backdropEl.addEventListener('click', async (event) => {
      if (event.target === backdropEl) {
        close();
        return;
      }
      const btn = event.target.closest('button[data-sna-greet-action]');
      if (!btn) return;
      event.preventDefault();
      await handleAction(btn);
    });

    backdropEl.addEventListener('change', (event) => {
      if (event.target?.matches?.('[data-sna-role="greet-transition-toggle"]')) {
        insertTransition = Boolean(event.target.checked);
        const inputEl = backdropEl.querySelector('[data-sna-role="greet-transition-input"]');
        if (inputEl) {
          inputEl.disabled = !insertTransition && !customTransitionText.trim();
        }
      }
    });

    backdropEl.addEventListener('input', (event) => {
      if (event.target?.matches?.('[data-sna-role="greet-transition-input"]')) {
        // Update state silently in-place without re-rendering DOM (preserves Gboard focus!)
        customTransitionText = event.target.value;
      }
    });

    return backdropEl;
  }

  async function handleAction(btn) {
    if (busy) return;
    const action = btn.dataset.snaGreetAction;
    const { context } = getState();

    if (action === 'close') {
      close();
      return;
    }

    if (action === 'toggle-preview') {
      const idx = Number(btn.dataset.snaGreetIndex);
      if (Number.isInteger(idx)) {
        if (expandedIndices.has(idx)) {
          expandedIndices.delete(idx);
        } else {
          expandedIndices.add(idx);
        }
        render();
      }
      return;
    }

    if (action === 'start-scene') {
      const idx = Number(btn.dataset.snaGreetIndex);
      if (!Number.isInteger(idx)) return;
      busy = true;
      try {
        const res = await appendSequentialGreetingToChat({
          context,
          greetingIndex: idx,
          insertTransition,
          customTransitionText,
          expectedChatId: targetChatId,
        });
        customTransitionText = '';
        close();
        onChanged?.();
        onToast?.(
          `📖 Started Scene ${res.sceneNumber}/${res.totalCount} — full chat history & memory preserved.`,
        );
      } catch (err) {
        onToast?.(`Scene start failed: ${err?.message || err}`);
        render();
      } finally {
        busy = false;
      }
      return;
    }

    if (action === 'undo-last-scene') {
      busy = true;
      try {
        const res = await undoLastInsertedGreeting(context);
        if (res.undone) {
          onChanged?.();
          onToast?.(
            res.sceneNumber
              ? `↩ Removed inserted Scene ${res.sceneNumber}.`
              : '↩ Removed last inserted scene.',
          );
          render();
        } else {
          onToast?.('Nothing to undo (only the latest inserted scene can be undone).');
        }
      } catch (err) {
        onToast?.(`Undo failed: ${err?.message || err}`);
      } finally {
        busy = false;
      }
    }
  }

  function render() {
    if (!isOpen || !backdropEl) return;
    const { context } = getState();
    const progress = inspectChatGreetingProgress(context);

    const titleEl = backdropEl.querySelector('[data-sna-role="greetings-sheet-title"]');
    const subtitleEl = backdropEl.querySelector('[data-sna-role="greetings-sheet-subtitle"]');
    const bodyEl = backdropEl.querySelector('[data-sna-slot="greetings-body"]');
    if (!bodyEl) return;

    if (titleEl) {
      titleEl.textContent = `📖 Scenes · ${progress.characterName}`;
    }
    if (subtitleEl) {
      subtitleEl.textContent = progress.hasMultipleGreetings
        ? `${progress.playedCount}/${progress.totalCount} played · Continuous Memory`
        : 'Single greeting card';
    }

    if (!progress.hasMultipleGreetings) {
      bodyEl.innerHTML = `
        <div class="sna-empty-state">
          This character card only has 1 greeting (no sequential alternate greetings).
        </div>
      `;
      return;
    }

    const nextHintPlaceholder = progress.nextGreeting
      ? buildDefaultSceneTransitionText(
          progress.nextGreeting.sceneNumber,
          progress.nextGreeting.title,
        )
      : '*[Scene Transition — Ongoing memories carry forward.]*';

    const undoBannerHtml = progress.canUndoLastInsert
      ? `
        <div class="sna-greet-undo-bar" data-sna-role="greet-undo-bar">
          <span>Scene ${progress.lastInsertedSceneNumber || ''} was just added to the end of chat.</span>
          <button
            type="button"
            class="sna-btn sna-btn-xs sna-btn-ghost"
            data-sna-greet-action="undo-last-scene"
          >↩ Undo Last Scene</button>
        </div>
      `
      : '';

    const cardsHtml = progress.greetings
      .map((g) => {
        const isExpanded = expandedIndices.has(g.greetingIndex) || g.isNextRecommended;
        const snippet =
          !isExpanded && g.previewText.length > 320
            ? `${g.previewText.slice(0, 320).trimEnd()}…`
            : g.previewText;
        const canToggleExpand = g.previewText.length > 320;

        const statusBadge = g.isNextRecommended
          ? '<span class="sna-badge sna-badge-active" data-sna-role="scene-next-badge">★ Next Up</span>'
          : g.isPlayed
            ? '<span class="sna-badge sna-badge-sub" data-sna-role="scene-played-badge">✓ Played</span>'
            : '<span class="sna-badge sna-badge-muted">Upcoming</span>';

        const actionLabel = g.isNextRecommended
          ? `▶ Start Scene ${g.sceneNumber} (Keep Memory)`
          : g.isPlayed
            ? `↻ Insert Scene ${g.sceneNumber} Again`
            : `▶ Jump to Scene ${g.sceneNumber} (Keep Memory)`;

        return `
          <article
            class="sna-greet-card ${g.isNextRecommended ? 'sna-greet-card-next' : ''} ${g.isPlayed ? 'sna-greet-card-played' : ''}"
            data-sna-greet-card="${g.greetingIndex}"
          >
            <div class="sna-greet-card-top">
              <div class="sna-greet-card-heading">
                <span class="sna-letter-pill">${g.sceneNumber}</span>
                <strong>Scene ${g.sceneNumber}${g.isOpening ? ' (Opening)' : ''}</strong>
                ${statusBadge}
                <span class="sna-chip">${g.wordCount}w</span>
              </div>
              <div class="sna-greet-card-title">${escapeHtml(g.title)}</div>
            </div>

            <div class="sna-greet-preview" data-sna-role="scene-preview-text">${escapeHtml(snippet)}</div>

            <div class="sna-greet-card-actions">
              <button
                type="button"
                class="sna-btn sna-btn-sm ${g.isNextRecommended ? 'sna-btn-primary' : g.isPlayed ? 'sna-btn-ghost' : 'sna-btn-accent'}"
                data-sna-greet-action="start-scene"
                data-sna-greet-index="${g.greetingIndex}"
              >${escapeHtml(actionLabel)}</button>
              ${
                canToggleExpand
                  ? `<button
                      type="button"
                      class="sna-btn sna-btn-xs sna-btn-ghost"
                      data-sna-greet-action="toggle-preview"
                      data-sna-greet-index="${g.greetingIndex}"
                    >${isExpanded ? '▴ Collapse' : '▾ Read Full Greeting'}</button>`
                  : ''
              }
            </div>
          </article>
        `;
      })
      .join('');

    bodyEl.innerHTML = `
      <div class="sna-greet-controls">
        <div class="sna-callout sna-callout-info">
          Appends the chosen greeting as a new chapter at the bottom of <strong>this chat</strong> so your full history, Summaryception summaries, and trackers carry straight into the next scene.
        </div>
        <label class="sna-chip-check sna-greet-bridge-toggle">
          <input
            type="checkbox"
            data-sna-role="greet-transition-toggle"
            ${insertTransition ? 'checked' : ''}
          />
          <span>Insert scene-transition bridge beat (keeps strict role alternation &amp; clean memory boundary)</span>
        </label>
        <input
          type="text"
          class="sna-steer-note-input"
          data-sna-role="greet-transition-input"
          value="${escapeHtml(customTransitionText)}"
          placeholder="Optional time-skip note (default: ${escapeHtml(nextHintPlaceholder)})"
          autocomplete="off"
        />
      </div>

      ${undoBannerHtml}

      <div class="sna-greet-list" data-sna-role="greet-list">
        ${cardsHtml}
      </div>
    `;
  }

  function open() {
    const context = getFreshContext(getState().context);
    ensureSheet();
    targetChatId = context?.chatId ?? null;
    expandedIndices = new Set();
    isOpen = true;
    backdropEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('greetings-sheet', () => close());
    render();
    void ensureActiveCharacterHydrated(context).then((changed) => {
      if (changed && isOpen) {
        render();
      }
    });
    // Scroll recommended next scene into view smoothly if below fold
    const nextCard = backdropEl.querySelector('.sna-greet-card-next');
    if (nextCard && typeof nextCard.scrollIntoView === 'function') {
      try {
        nextCard.scrollIntoView({ block: 'nearest' });
      } catch {
        // Ignore
      }
    }
  }

  function close() {
    isOpen = false;
    sharedOverlayDismiss.remove('greetings-sheet');
    backdropEl?.classList.add('sna-hidden');
  }

  return {
    open,
    close,
    render,
    isOpen: () => isOpen,
  };
}
