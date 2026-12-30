import { submitUserTextareaIfNeeded } from './arena-runner.js';
import { MIN_ARENA_MODELS } from './constants.js';
import { createDirectorNoteStore, injectDirectorNoteIntoMessages } from './director-note.js';
import { runExpandOutline } from './revise-runner.js';
import { inspectChatGreetingProgress } from './sequential-greetings.js';
import { findLatestAssistantMessage } from './stitch-engine.js';

export { createDirectorNoteStore, injectDirectorNoteIntoMessages };

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const STEER_DRAG_THRESHOLD_PX = 8;
const swipeGuardedSendForms = new WeakSet();

/**
 * Compact collapsible Composer Steering Bar mounted cleanly inside `#send_form`
 * (strictly OUTSIDE `#chat` and without mutating `#sheld` siblings for TauriTavern safety).
 */
export function createSteeringBarController({
  getState,
  directorNoteStore,
  getUsageSummary = null,
  isAutoImageEnabled = null,
  onLaunchArenaRegen,
  onOpenRevise,
  onOpenStitch,
  onOpenGreetings = null,
  onOpenUsage = null,
  onOpenImage = null,
  onHelperUsage = null,
  onToast,
  doc = globalThis.document,
}) {
  let barEl = null;
  let noteDrawerOpen = false;
  let regenMenuOpen = false;
  let isExpanding = false;
  let expandAbortController = null;
  let savedOutlineForRestore = null;
  let touchStartX = null;
  let touchStartY = null;
  let didDragDuringTouch = false;
  let suppressClickUntil = 0;

  function bindSendFormSwipeShield(sendForm) {
    if (!sendForm || swipeGuardedSendForms.has(sendForm)) return;
    swipeGuardedSendForms.add(sendForm);
    // Block SillyTavern RossAscends-mods `swiped-left`/`swiped-right` from firing anywhere
    // inside `#send_form` (which lives inside `#sheld`), so message/greeting swipes require
    // swiping ABOVE the composer bar in `#chat`.
    for (const swipeEvt of ['swiped', 'swiped-left', 'swiped-right']) {
      sendForm.addEventListener(swipeEvt, (event) => {
        event.stopPropagation();
      });
    }
  }

  function ensureMounted() {
    const sendForm = doc?.getElementById?.('send_form');
    if (!sendForm) return null;

    // CRITICAL ChatSurface safety: NEVER mount inside #chat
    if (sendForm.id === 'chat' || sendForm.closest?.('#chat')) {
      return null;
    }

    bindSendFormSwipeShield(sendForm);

    const existing = sendForm.querySelector('[data-sna-component="steering-bar"]');
    if (existing) {
      barEl = existing;
      barEl.setAttribute('data-swipe-ignore', 'true');
      return barEl;
    }

    barEl = doc.createElement('div');
    barEl.className = 'sna-steering-bar';
    barEl.setAttribute('data-sna-component', 'steering-bar');
    barEl.setAttribute('data-swipe-ignore', 'true');

    // Mount cleanly at the top inside #send_form (zero #sheld / #chat sibling mutations!)
    sendForm.prepend(barEl);

    // Isolate horizontal NanoBar scrolling from SillyTavern's `swiped-events.js` (`document`
    // bubbling touch listeners) while keeping `{ passive: true }` so native scroll stays 60/120fps.
    barEl.addEventListener(
      'touchstart',
      (event) => {
        const t = event.touches?.[0] || event.changedTouches?.[0];
        touchStartX = t ? t.clientX : null;
        touchStartY = t ? t.clientY : null;
        didDragDuringTouch = false;
        event.stopPropagation();
      },
      { passive: true },
    );

    barEl.addEventListener(
      'touchmove',
      (event) => {
        const t = event.touches?.[0] || event.changedTouches?.[0];
        if (t && touchStartX !== null && touchStartY !== null) {
          const dist = Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY);
          if (dist > STEER_DRAG_THRESHOLD_PX) {
            didDragDuringTouch = true;
            suppressClickUntil = Date.now() + 400;
          }
        }
        event.stopPropagation();
      },
      { passive: true },
    );

    const onTouchFinish = (event) => {
      if (didDragDuringTouch) {
        suppressClickUntil = Date.now() + 400;
      }
      touchStartX = null;
      touchStartY = null;
      didDragDuringTouch = false;
      event.stopPropagation();
    };
    barEl.addEventListener('touchend', onTouchFinish, { passive: true });
    barEl.addEventListener('touchcancel', onTouchFinish, { passive: true });

    for (const swipeEvt of ['swiped', 'swiped-left', 'swiped-right', 'swiped-up', 'swiped-down']) {
      barEl.addEventListener(swipeEvt, (event) => {
        event.stopPropagation();
        event.stopImmediatePropagation();
      });
    }

    barEl.addEventListener('click', async (event) => {
      if (Date.now() < suppressClickUntil) {
        suppressClickUntil = 0;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const btn = event.target.closest('button[data-sna-steer-action]');
      if (!btn) return;
      event.preventDefault();
      await handleAction(btn);
    });

    barEl.addEventListener('input', (event) => {
      if (event.target?.matches?.('[data-sna-role="director-note-input"]')) {
        // Silent update prevents full innerHTML rebuild that would drop input focus & Gboard!
        directorNoteStore.set(event.target.value, { silent: true });
        updateNoteIndicator();
      }
    });

    return barEl;
  }

  function updateNoteIndicator() {
    if (!barEl) return;
    const hasNote = directorNoteStore.hasNote();
    const noteBtn = barEl.querySelector('button[data-sna-steer-action="toggle-note"]');
    if (noteBtn) {
      noteBtn.classList.toggle('sna-steer-pill-active', hasNote || noteDrawerOpen);
      let dot = noteBtn.querySelector('.sna-active-dot');
      if (hasNote && !dot) {
        dot = doc.createElement('span');
        dot.className = 'sna-active-dot';
        dot.setAttribute('aria-hidden', 'true');
        noteBtn.appendChild(dot);
      } else if (!hasNote && dot) {
        dot.remove();
      }
    }

    // Toggle inline `✕` clear button in place without touching the focused <input>!
    const noteRow = barEl.querySelector('[data-sna-role="director-note-row"]');
    if (noteRow) {
      const clearBtn = noteRow.querySelector('button[data-sna-steer-action="clear-note"]');
      if (hasNote && !clearBtn) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'sna-btn sna-btn-xs sna-btn-ghost';
        btn.setAttribute('data-sna-steer-action', 'clear-note');
        btn.setAttribute('aria-label', 'Clear Director Note');
        btn.textContent = '✕';
        noteRow.appendChild(btn);
      } else if (!hasNote && clearBtn) {
        clearBtn.remove();
      }
    }
  }

  function pullRegenGuidanceFromTextarea() {
    const textarea = doc?.getElementById?.('send_textarea');
    const raw = textarea ? String(textarea.value || '').trim() : '';
    if (raw) {
      directorNoteStore.set(raw);
      textarea.value = '';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  async function runSingleModelRegen() {
    const { context } = getState();
    pullRegenGuidanceFromTextarea();
    regenMenuOpen = false;
    render();
    const genFn =
      typeof context?.generate === 'function'
        ? context.generate
        : typeof context?.Generate === 'function'
          ? context.Generate
          : null;
    if (genFn) {
      try {
        await genFn.call(context, 'swipe');
      } catch (err) {
        onToast?.(`Regen error: ${err?.message || err}`);
      }
    } else {
      onToast?.('SillyTavern generate() is unavailable in this host.');
    }
  }

  async function runArenaRegen() {
    pullRegenGuidanceFromTextarea();
    regenMenuOpen = false;
    render();
    await onLaunchArenaRegen?.();
  }

  async function runExpand() {
    if (isExpanding) {
      expandAbortController?.abort();
      return;
    }

    const textarea = doc?.getElementById?.('send_textarea');
    if (!textarea) return;

    const { settings, context, catalogMap, openaiMod } = getState();
    const originalOutline = textarea.value || '';
    const startChatId = context?.chatId ?? null;
    savedOutlineForRestore = originalOutline;
    isExpanding = true;
    expandAbortController = new AbortController();
    render();

    let receivedProse = false;
    try {
      const res = await runExpandOutline({
        outlineText: originalOutline,
        pov: settings.expandPov || '1st',
        catalogMap,
        settings,
        context,
        openaiMod,
        signal: expandAbortController.signal,
        onDelta({ content }) {
          // Ignore reasoning-only SSE deltas so `#send_textarea` is NEVER blanked during thinking!
          if (!content) return;
          const liveChatId = getState().context?.chatId ?? null;
          if (startChatId !== null && liveChatId !== null && String(startChatId) !== String(liveChatId)) {
            return;
          }
          receivedProse = true;
          textarea.value = content;
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        },
      });
      const liveChatId = getState().context?.chatId ?? null;
      const sameChat =
        startChatId === null || liveChatId === null || String(startChatId) === String(liveChatId);
      if (res?.costInfo) {
        onHelperUsage?.({
          helperAction: 'expand',
          modelId: res.modelId,
          costInfo: res.costInfo,
        });
      }
      if (sameChat && res.content && res.content.trim()) {
        receivedProse = true;
        textarea.value = res.content;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (sameChat && !receivedProse) {
        // Restore original outline if reasoning exhausted tokens with zero prose
        textarea.value = originalOutline;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        if (!originalOutline) savedOutlineForRestore = null;
      }
    } catch (err) {
      const liveChatId = getState().context?.chatId ?? null;
      const sameChat =
        startChatId === null || liveChatId === null || String(startChatId) === String(liveChatId);
      if (err?.name !== 'AbortError') {
        onToast?.(`Expand failed: ${err?.message || err}`);
      }
      // Restore original outline cleanly when aborted/failed before receiving prose
      if (sameChat && !receivedProse) {
        textarea.value = originalOutline;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        if (!originalOutline) savedOutlineForRestore = null;
      }
    } finally {
      isExpanding = false;
      expandAbortController = null;
      render();
    }
  }

  async function handleAction(btn) {
    const action = btn.dataset.snaSteerAction;
    const { settings, context } = getState();

    if (action === 'toggle-note') {
      noteDrawerOpen = !noteDrawerOpen;
      regenMenuOpen = false;
      render();
      if (noteDrawerOpen) {
        barEl?.querySelector?.('[data-sna-role="director-note-input"]')?.focus?.();
      }
      return;
    }

    if (action === 'clear-note') {
      directorNoteStore.clear();
      render();
      return;
    }

    if (action === 'regen') {
      const hasArenaLineup = (settings.arenaModels?.length || 0) >= MIN_ARENA_MODELS;
      if (hasArenaLineup) {
        regenMenuOpen = !regenMenuOpen;
        noteDrawerOpen = false;
        render();
      } else {
        await runSingleModelRegen();
      }
      return;
    }

    if (action === 'regen-single') {
      await runSingleModelRegen();
      return;
    }

    if (action === 'regen-arena') {
      await runArenaRegen();
      return;
    }

    if (action === 'expand') {
      await runExpand();
      return;
    }

    if (action === 'restore-expand') {
      const textarea = doc?.getElementById?.('send_textarea');
      if (textarea && savedOutlineForRestore !== null) {
        textarea.value = savedOutlineForRestore;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        savedOutlineForRestore = null;
        render();
      }
      return;
    }

    if (action === 'silent-send') {
      const res = await submitUserTextareaIfNeeded(context, doc);
      if (!res.submitted) {
        onToast?.('Type a message first to Silent Send.');
      } else {
        savedOutlineForRestore = null;
        render();
      }
      return;
    }

    if (action === 'open-revise') {
      onOpenRevise?.();
      return;
    }

    if (action === 'open-stitch') {
      onOpenStitch?.();
      return;
    }

    if (action === 'open-greetings') {
      onOpenGreetings?.();
      return;
    }

    if (action === 'open-usage') {
      onOpenUsage?.();
      return;
    }

    if (action === 'open-image') {
      onOpenImage?.();
    }
  }

  function render() {
    const { settings, context } = getState();
    if (!settings?.showSteeringBar) {
      if (barEl && barEl.isConnected) {
        barEl.classList.add('sna-hidden');
      }
      return;
    }

    const root = ensureMounted();
    if (!root) return;
    root.classList.remove('sna-hidden');

    // Never tear down the DOM while the user is actively typing in Director Note!
    const activeEl = doc?.activeElement;
    if (
      activeEl &&
      root.contains(activeEl) &&
      activeEl.matches?.('[data-sna-role="director-note-input"]')
    ) {
      updateNoteIndicator();
      const usagePillEl = root.querySelector('[data-sna-role="steer-usage-pill"]');
      if (usagePillEl && typeof getUsageSummary === 'function') {
        const summary = getUsageSummary();
        usagePillEl.textContent = summary?.pillLabel || '⚡ Usage';
      }
      const imgPillEl = root.querySelector('[data-sna-role="steer-image-pill"]');
      if (imgPillEl) {
        const autoOn = typeof isAutoImageEnabled === 'function' && Boolean(isAutoImageEnabled());
        imgPillEl.textContent = autoOn ? '🎨 Auto ●' : '🎨 Img';
        imgPillEl.classList.toggle('sna-steer-pill-image-auto', autoOn);
      }
      return;
    }

    const noteVal = directorNoteStore.get();
    const hasNote = directorNoteStore.hasNote();
    const latestAssistant = findLatestAssistantMessage(context?.chat, { minSwipes: 1 });
    const hasMultiSwipe = Boolean(latestAssistant && latestAssistant.swipeCount >= 2);
    const hasAssistant = Boolean(latestAssistant);
    const arenaCount = settings.arenaModels?.length || 0;
    const greetProgress = inspectChatGreetingProgress(context);
    const showUsagePill = settings.showUsagePill !== false;
    const showImagePill = settings.showImagePill !== false;
    const showSilentSendPill = settings.showSilentSendPill === true;
    const autoImgOn = typeof isAutoImageEnabled === 'function' && Boolean(isAutoImageEnabled());
    const usageSummary =
      showUsagePill && typeof getUsageSummary === 'function' ? getUsageSummary() : null;
    const usageLabel = usageSummary?.pillLabel || '⚡ Usage';
    const usageHasLive = Boolean(
      usageSummary?.account?.primaryQuota ||
        (typeof usageSummary?.account?.usdBalance === 'number' &&
          Number.isFinite(usageSummary.account.usdBalance)),
    );

    root.innerHTML = `
      <div class="sna-steer-row" role="toolbar" aria-label="NanoArena Composer Steering">
        ${
          greetProgress.hasMultipleGreetings
            ? `<button
                type="button"
                class="sna-steer-pill ${greetProgress.nextGreeting ? 'sna-steer-pill-accent' : ''}"
                data-sna-steer-action="open-greetings"
                data-sna-role="steer-greetings-pill"
                title="Play sequential alternate greetings with continuous memory (${greetProgress.playedCount}/${greetProgress.totalCount} played)"
              >📖 ${greetProgress.playedCount}/${greetProgress.totalCount}</button>`
            : ''
        }

        ${
          showUsagePill
            ? `<button
                type="button"
                class="sna-steer-pill sna-steer-pill-usage ${usageHasLive ? 'sna-steer-pill-usage-live' : ''}"
                data-sna-steer-action="open-usage"
                data-sna-role="steer-usage-pill"
                title="NanoGPT per-reply cost, 60M Subscription quota &amp; USD balance"
              >${escapeHtml(usageLabel)}</button>`
            : ''
        }

        ${
          showImagePill
            ? `<button
                type="button"
                class="sna-steer-pill sna-steer-pill-image ${autoImgOn ? 'sna-steer-pill-image-auto' : ''}"
                data-sna-steer-action="open-image"
                data-sna-role="steer-image-pill"
                title="${autoImgOn ? 'NanoGPT Image Studio & Arena (Auto-Illustrate ON)' : 'Open NanoGPT Image Studio & 2–4 Model Image Arena'}"
              >${autoImgOn ? '🎨 Auto ●' : '🎨 Img'}</button>`
            : ''
        }

        <button
          type="button"
          class="sna-steer-pill ${hasNote || noteDrawerOpen ? 'sna-steer-pill-active' : ''}"
          data-sna-steer-action="toggle-note"
          title="1-turn Director Note (applies to next Send or Arena run, then auto-clears)"
        >
          <span>🎬 Note</span>
          ${hasNote ? '<span class="sna-active-dot" aria-hidden="true"></span>' : ''}
        </button>

        <button
          type="button"
          class="sna-steer-pill ${regenMenuOpen ? 'sna-steer-pill-active' : ''}"
          data-sna-steer-action="regen"
          ${hasAssistant ? '' : 'disabled'}
          title="Guided Regenerate latest reply using Director Note or composer text"
        >👈 Regen</button>

        <button
          type="button"
          class="sna-steer-pill ${isExpanding ? 'sna-steer-pill-danger' : ''}"
          data-sna-steer-action="expand"
          title="Expand shorthand outline in composer (or generate next user beat)"
        >${isExpanding ? '■ Stop' : '✍️ Expand'}</button>

        ${
          savedOutlineForRestore !== null && !isExpanding
            ? `<button
                type="button"
                class="sna-steer-pill sna-steer-pill-warn"
                data-sna-steer-action="restore-expand"
                title="Restore original shorthand outline"
              >↩ Restore</button>`
            : ''
        }

        ${
          showSilentSendPill
            ? `<button
                type="button"
                class="sna-steer-pill"
                data-sna-steer-action="silent-send"
                title="Send user message silently without triggering AI generation"
              >✈️ Silent</button>`
            : ''
        }

        <button
          type="button"
          class="sna-steer-pill"
          data-sna-steer-action="open-revise"
          ${hasAssistant ? '' : 'disabled'}
          title="Surgically revise latest AI reply"
        >✏️ Revise</button>

        ${
          hasMultiSwipe
            ? `<button
                type="button"
                class="sna-steer-pill sna-steer-pill-accent"
                data-sna-steer-action="open-stitch"
                title="Stitch latest assistant swipes together (${latestAssistant.swipeCount} swipes)"
              >🧬 Stitch</button>`
            : ''
        }
      </div>

      ${
        noteDrawerOpen
          ? `
        <div class="sna-steer-subrow" data-sna-role="director-note-row">
          <input
            type="text"
            class="sna-steer-note-input"
            data-sna-role="director-note-input"
            value="${escapeHtml(noteVal)}"
            placeholder="1-turn Director Note (e.g. Have her notice the mud on his boots)…"
            autocomplete="off"
          />
          ${
            hasNote
              ? `<button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-steer-action="clear-note" aria-label="Clear Director Note">✕</button>`
              : ''
          }
        </div>
      `
          : ''
      }

      ${
        regenMenuOpen
          ? `
        <div class="sna-steer-subrow sna-steer-regen-row" data-sna-role="regen-chooser">
          <span class="sna-muted">Guided Regen:</span>
          <button type="button" class="sna-btn sna-btn-xs" data-sna-steer-action="regen-single">👈 1-Model Regen</button>
          <button type="button" class="sna-btn sna-btn-xs sna-btn-primary" data-sna-steer-action="regen-arena">⚔️ Arena Regen (${arenaCount})</button>
        </div>
      `
          : ''
      }
    `;

    root.setAttribute('data-swipe-ignore', 'true');
    for (const el of root.querySelectorAll('*')) {
      el.setAttribute('data-swipe-ignore', 'true');
    }
  }

  return {
    render,
    openNoteDrawer() {
      noteDrawerOpen = true;
      render();
    },
    closeSubrows() {
      noteDrawerOpen = false;
      regenMenuOpen = false;
      render();
    },
    abortExpand() {
      if (isExpanding) {
        expandAbortController?.abort();
        isExpanding = false;
        expandAbortController = null;
      }
    },
    clearRestoreOutline() {
      savedOutlineForRestore = null;
    },
  };
}
