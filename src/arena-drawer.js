import { saveExtensionSettings } from './settings.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Lightweight, safe RP response formatter for Arena comparison cards:
 * formats paragraphs, quoted dialogue, bold (**text**), and italics (*text*).
 */
export function formatRpHtml(rawText) {
  if (!rawText) return '';
  const escaped = escapeHtml(rawText);
  const paragraphs = escaped.split(/\n{2,}/);
  return paragraphs
    .map((para) => {
      let html = para
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em class="sna-rp-em">$2</em>')
        .replace(/&quot;([^&\n]+?)&quot;/g, '<q class="sna-rp-quote">&quot;$1&quot;</q>')
        .replace(/\n/g, '<br>');
      return `<p class="sna-rp-p">${html}</p>`;
    })
    .join('');
}

/**
 * Compute visible candidate display header respecting Blind Taste-Test Mode.
 */
export function getCandidateDisplayMeta(cand, isBlindMasked) {
  if (isBlindMasked) {
    return {
      title: `Candidate ${cand.letter}`,
      subtitle: 'Blind Taste-Test · Model hidden',
      tierBadge: '<span class="sna-badge sna-badge-muted">🙈 Blind</span>',
    };
  }

  const tierBadge =
    cand.tier === 'sub'
      ? '<span class="sna-badge sna-badge-sub">🟢 SUB</span>'
      : cand.tier === 'payg'
        ? `<span class="sna-badge sna-badge-payg">🟡 PAYG${cand.priceShort ? ` · ${escapeHtml(cand.priceShort)}` : ''}</span>`
        : '<span class="sna-badge sna-badge-muted">API</span>';

  return {
    title: cand.modelName || cand.modelId,
    subtitle: cand.modelId,
    tierBadge,
  };
}

export function createArenaDrawerController({
  getState,
  onPickWinner,
  onOpenCurator,
  doc = globalThis.document,
}) {
  let drawerEl = null;
  let toastEl = null;
  let currentRun = null;
  let activeCardIndex = 0;
  let timerId = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let picking = false;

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
        if (!currentRun || !e.changedTouches || e.changedTouches.length !== 1) return;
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

  async function handleAction(btn) {
    const action = btn.dataset.snaArenaAction;
    if (!currentRun && action !== 'close') return;
    const { settings, context } = getState();

    if (action === 'close') {
      currentRun?.abortAll();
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
    if (action === 'reveal') {
      currentRun.revealed = true;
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
        activeCardIndex = idx;
        render();
      }
      return;
    }
    if (action === 'edit-lineup') {
      currentRun?.abortAll();
      close();
      onOpenCurator?.();
      return;
    }
    if (action === 'pick') {
      if (picking) return;
      const candId = btn.dataset.snaCandId;
      picking = true;
      try {
        currentRun.abortAll();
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
          showToast(
            `Picked ${result.winner.modelName || result.winner.modelId} (${tierTag})${swipeNote}`,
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
    const { settings } = getState();
    const layout = settings.mobileArenaLayout === 'stack' ? 'stack' : 'tabs';
    const isBlindMasked = Boolean(currentRun.wasBlind && !currentRun.revealed);
    const anyStreaming = currentRun.candidates.some((c) => c.status === 'streaming');
    const doneCount = currentRun.candidates.filter((c) => c.status === 'done').length;

    const headerSlot = drawerEl.querySelector('[data-sna-slot="header"]');
    if (headerSlot) {
      headerSlot.innerHTML = `
        <div class="sna-arena-header-left">
          <strong class="sna-arena-heading">⚔️ Parallel Arena</strong>
          <span class="sna-arena-progress">${doneCount}/${currentRun.candidates.length} ready</span>
        </div>
        <div class="sna-arena-header-actions">
          ${
            isBlindMasked
              ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-accent" data-sna-arena-action="reveal">👁 Reveal Models</button>`
              : ''
          }
          <button type="button" class="sna-btn sna-btn-sm sna-btn-ghost sna-mobile-only" data-sna-arena-action="toggle-layout">
            ${layout === 'stack' ? '▤ Tabs View' : '☰ Stack View'}
          </button>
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
      tabsSlot.classList.toggle('sna-hidden', layout === 'stack');
      tabsSlot.innerHTML = currentRun.candidates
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
          const shortLabel = isBlindMasked
            ? `${statusDot} ${cand.letter}`
            : `${statusDot} ${cand.letter}: ${meta.title.slice(0, 14)}`;
          return `
            <button
              type="button"
              class="sna-arena-tab ${idx === activeCardIndex ? 'sna-arena-tab-active' : ''}"
              data-sna-arena-action="select-tab"
              data-sna-index="${idx}"
              role="tab"
              aria-selected="${idx === activeCardIndex ? 'true' : 'false'}"
            >${escapeHtml(shortLabel)}</button>
          `;
        })
        .join('');
    }

    const cardsSlot = drawerEl.querySelector('[data-sna-slot="cards"]');
    if (cardsSlot) {
      cardsSlot.className = `sna-arena-cards sna-layout-${layout} sna-cols-${currentRun.candidates.length}`;
      cardsSlot.innerHTML = currentRun.candidates
        .map((cand, idx) => {
          const meta = getCandidateDisplayMeta(cand, isBlindMasked);
          const isMobileActive = idx === activeCardIndex;
          const elapsedStr = `${(cand.elapsedMs / 1000).toFixed(1)}s`;
          const canPick = cand.status === 'done' && cand.content.trim().length > 0;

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
            const contentHtml = cand.content
              ? formatRpHtml(cand.content)
              : `<div class="sna-streaming-placeholder">Generating response…</div>`;
            bodyHtml = `${reasoningHtml}<div class="sna-rp-content">${contentHtml}</div>`;
          }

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
                  <span class="sna-chip" data-sna-timer="${escapeHtml(cand.id)}">${elapsedStr}</span>
                  <span class="sna-chip">${cand.wordCount}w</span>
                </div>
              </div>

              <div class="sna-card-body">
                ${bodyHtml}
              </div>

              <div class="sna-card-footer">
                ${
                  cand.status === 'streaming'
                    ? `<button type="button" class="sna-btn sna-btn-danger sna-btn-block" data-sna-arena-action="abort-card" data-sna-cand-id="${escapeHtml(cand.id)}">■ Abort</button>`
                    : `<button type="button" class="sna-btn sna-btn-primary sna-btn-block" data-sna-arena-action="pick" data-sna-cand-id="${escapeHtml(cand.id)}" ${canPick ? '' : 'disabled'}>✓ Choose This Response</button>`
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
    picking = false;
    drawerEl.classList.remove('sna-hidden');
    render();
    startTicker();
  }

  function updateRun(runState) {
    if (!currentRun || currentRun.id !== runState.id) return;
    currentRun = runState;
    render();
  }

  function close() {
    stopTicker();
    currentRun = null;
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
