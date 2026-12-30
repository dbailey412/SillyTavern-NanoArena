import { USAGE_API_KEY_STORAGE_KEY } from './constants.js';
import { sharedOverlayDismiss } from './overlay-dismiss.js';
import {
  formatCompactTokens,
  formatPillTurnCost,
  formatResetCountdown,
  formatSheetUsd,
  formatUsdBalance,
} from './usage-tracker.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortModelLabel(modelId) {
  const s = String(modelId || '').trim();
  if (!s) return 'Model';
  return s.includes('/') ? s.split('/').pop() : s;
}

function formatTurnKindBadge(turn) {
  if (turn.kind === 'arena') {
    return `⚔️ Arena (${turn.candidateCount || turn.models?.length || 2})`;
  }
  if (turn.kind === 'image') {
    return turn.isArena
      ? `🎨 Image Arena (${turn.imageCount || turn.models?.length || 2})`
      : '🎨 Image';
  }
  if (turn.kind === 'helper') {
    return turn.helperAction === 'expand' ? '✍️ Expand' : '✏️ Revise';
  }
  return '💬 Chat';
}

function formatTurnModels(turn) {
  const list = Array.isArray(turn.models) ? turn.models.filter(Boolean) : [];
  if (list.length === 0) return turn.modelName || 'Active Model';
  if (list.length === 1) return turn.modelName || shortModelLabel(list[0]);
  return list.map(shortModelLabel).join(', ');
}

function formatBucketValue(val, unit) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '?';
  if (unit === 'images') return `${Math.round(val)}`;
  return formatCompactTokens(val);
}

/**
 * Body-level mobile sheet for `⚡ NanoGPT Usage & Quota` (`[data-sna-component="usage-sheet"]`).
 * Strictly mounts on `document.body` (NEVER `#chat` or `#sheld`) and keeps Section 3's
 * API key `<input>` mounted persistently so typing on mobile Gboard NEVER loses focus!
 */
export function createUsageSheetController({
  usageTracker,
  onToast = null,
  doc = globalThis.document,
}) {
  let backdropEl = null;
  let isOpen = false;
  let keyVisible = false;
  let draftKey = '';
  let keyDirty = false;
  let busy = false;

  function ensureSheet() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;

    backdropEl = doc.createElement('div');
    backdropEl.className = 'sna-sheet-backdrop sna-hidden';
    backdropEl.setAttribute('data-sna-component', 'usage-sheet');
    backdropEl.setAttribute('role', 'dialog');
    backdropEl.setAttribute('aria-modal', 'true');
    backdropEl.setAttribute('aria-label', 'NanoGPT Usage and Quota');

    backdropEl.innerHTML = `
      <div class="sna-sheet-shell sna-usage-sheet-shell">
        <header class="sna-sheet-header">
          <div class="sna-usage-header-title">
            <strong>⚡ NanoGPT Usage &amp; Quota</strong>
            <span class="sna-muted" data-sna-role="usage-sheet-subtitle"></span>
          </div>
          <button type="button" class="sna-btn sna-btn-icon" data-sna-usage-action="close" aria-label="Close Usage and Quota">✕</button>
        </header>
        <div class="sna-sheet-body sna-usage-sheet-body">
          <section class="sna-usage-section" data-sna-slot="usage-account"></section>
          <section class="sna-usage-section" data-sna-slot="usage-session"></section>
          <section class="sna-usage-section sna-usage-key-section" data-sna-slot="usage-key-section">
            <details class="sna-usage-key-details" data-sna-role="usage-key-details" open>
              <summary class="sna-usage-key-summary">
                <span>🔑 Live Quota &amp; Balance API Key (Device-Local)</span>
                <span class="sna-badge sna-badge-muted" data-sna-role="usage-key-status">Not connected</span>
              </summary>
              <div class="sna-usage-key-body">
                <div class="sna-usage-key-input-row">
                  <input
                    type="password"
                    class="sna-steer-note-input sna-usage-key-input"
                    data-sna-role="usage-api-key-input"
                    placeholder="Paste NanoGPT API key…"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                  />
                  <button
                    type="button"
                    class="sna-btn sna-btn-xs sna-btn-ghost"
                    data-sna-usage-action="toggle-key-vis"
                    data-sna-role="usage-key-vis-btn"
                  >Show</button>
                </div>
                <div class="sna-usage-key-actions">
                  <button
                    type="button"
                    class="sna-btn sna-btn-sm sna-btn-primary"
                    data-sna-usage-action="save-key"
                    data-sna-role="usage-save-key-btn"
                  >Save &amp; Connect</button>
                  <button
                    type="button"
                    class="sna-btn sna-btn-sm sna-btn-ghost sna-hidden"
                    data-sna-usage-action="clear-key"
                    data-sna-role="usage-clear-key-btn"
                  >Clear Key</button>
                </div>
                <div class="sna-usage-privacy-note">
                  🔒 Stored ONLY in this device's <code>localStorage</code> (<code>${escapeHtml(USAGE_API_KEY_STORAGE_KEY)}</code>) — never written to SillyTavern <code>settings.json</code> or server backups.
                </div>
              </div>
            </details>
          </section>
        </div>
      </div>
    `;

    doc.body.appendChild(backdropEl);

    backdropEl.addEventListener('click', async (event) => {
      if (event.target === backdropEl) {
        close();
        return;
      }
      const btn = event.target.closest('button[data-sna-usage-action]');
      if (!btn) return;
      event.preventDefault();
      await handleAction(btn);
    });

    backdropEl.addEventListener('input', (event) => {
      if (event.target?.matches?.('[data-sna-role="usage-api-key-input"]')) {
        // NEVER rebuild sheet DOM while typing (preserves Android Gboard focus!)
        draftKey = event.target.value;
        keyDirty = true;
        updateKeyActionButtons();
      }
    });

    return backdropEl;
  }

  function updateKeyActionButtons() {
    if (!backdropEl) return;
    const saveBtn = backdropEl.querySelector('[data-sna-role="usage-save-key-btn"]');
    const clearBtn = backdropEl.querySelector('[data-sna-role="usage-clear-key-btn"]');
    const visBtn = backdropEl.querySelector('[data-sna-role="usage-key-vis-btn"]');
    const inputEl = backdropEl.querySelector('[data-sna-role="usage-api-key-input"]');
    const hasKey = usageTracker.hasApiKey();
    const typedVal = inputEl ? inputEl.value : draftKey;

    if (saveBtn) {
      saveBtn.disabled = busy || !String(typedVal || '').trim();
    }
    if (clearBtn) {
      clearBtn.classList.toggle('sna-hidden', !hasKey);
      clearBtn.disabled = busy;
    }
    if (visBtn) {
      visBtn.textContent = keyVisible ? 'Hide' : 'Show';
    }
    if (inputEl) {
      const desiredType = keyVisible ? 'text' : 'password';
      if (inputEl.type !== desiredType) {
        inputEl.type = desiredType;
      }
    }
  }

  function syncKeySection({ forceDetailsState = false } = {}) {
    if (!backdropEl) return;
    const hasKey = usageTracker.hasApiKey();
    const statusEl = backdropEl.querySelector('[data-sna-role="usage-key-status"]');
    const detailsEl = backdropEl.querySelector('[data-sna-role="usage-key-details"]');
    const inputEl = backdropEl.querySelector('[data-sna-role="usage-api-key-input"]');
    const isInputFocused = Boolean(inputEl && doc?.activeElement === inputEl);

    if (statusEl) {
      statusEl.textContent = hasKey ? 'Connected' : 'Not connected';
      statusEl.className = `sna-badge ${hasKey ? 'sna-badge-sub' : 'sna-badge-muted'}`;
    }

    if (!isInputFocused) {
      if (inputEl && !keyDirty) {
        inputEl.value = hasKey ? usageTracker.getApiKey() : '';
        draftKey = inputEl.value;
      }
      if (detailsEl && forceDetailsState) {
        detailsEl.open = !hasKey;
      }
    }

    updateKeyActionButtons();
  }

  function renderAccountSection(summary) {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="usage-account"]');
    if (!slot) return;

    const acct = summary.account;
    const refreshDisabled = !acct.hasKey || acct.isLoading || busy;
    const updatedLabel = acct.lastFetchedAt
      ? `Updated ${new Date(acct.lastFetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
      : '';

    let bodyHtml = '';
    if (!acct.hasKey) {
      bodyHtml = `
        <div class="sna-callout sna-callout-info">
          Paste your NanoGPT API key below to display your live <strong>60M Subscription Quota</strong> &amp; <strong>USD Balance</strong> right in the NanoBar. Per-reply cost estimates already work automatically without a key.
        </div>
      `;
    } else {
      const balanceText =
        typeof acct.usdBalance === 'number' && Number.isFinite(acct.usdBalance)
          ? formatUsdBalance(acct.usdBalance)
          : acct.isLoading
            ? 'Loading…'
            : '—';
      const nanoSub =
        typeof acct.nanoBalance === 'number' && Number.isFinite(acct.nanoBalance) && acct.nanoBalance > 0
          ? `<span class="sna-muted">${acct.nanoBalance.toFixed(4)} XNO</span>`
          : '';

      const bucketsHtml =
        acct.buckets.length > 0
          ? acct.buckets
              .map((b) => {
                const isDegraded = Boolean(b.degraded || b.remaining === null);
                const pct = typeof b.percent === 'number' && Number.isFinite(b.percent) ? b.percent : null;
                const clampedWidth = pct !== null ? Math.min(100, Math.max(0, pct)) : 0;
                const barTone = isDegraded
                  ? 'sna-usage-bar-degraded'
                  : pct !== null && pct >= 90
                    ? 'sna-usage-bar-danger'
                    : pct !== null && pct >= 70
                      ? 'sna-usage-bar-warn'
                      : 'sna-usage-bar-ok';
                const remText = isDegraded
                  ? 'Quota ?'
                  : `${formatBucketValue(b.remaining, b.unit)} left`;
                const usedLimitText = isDegraded
                  ? 'Quota temporarily degraded — live count unavailable'
                  : `${formatBucketValue(b.used, b.unit)} / ${formatBucketValue(b.limit, b.unit)}${pct !== null ? ` (${pct.toFixed(1)}%)` : ''}`;
                const resetText = formatResetCountdown(b.resetAt);

                return `
                  <div class="sna-usage-bucket" data-sna-usage-bucket="${escapeHtml(b.key)}">
                    <div class="sna-usage-bucket-top">
                      <span class="sna-usage-bucket-label">${escapeHtml(b.label)}</span>
                      <span class="sna-usage-bucket-rem ${isDegraded ? 'sna-badge sna-badge-warn' : ''}">${escapeHtml(remText)}</span>
                    </div>
                    <div class="sna-usage-bar ${barTone}">
                      <div class="sna-usage-bar-fill" style="width: ${isDegraded ? 100 : clampedWidth}%"></div>
                    </div>
                    <div class="sna-usage-bucket-meta">
                      <span>${escapeHtml(usedLimitText)}</span>
                      ${resetText ? `<span>${escapeHtml(resetText)}</span>` : ''}
                    </div>
                  </div>
                `;
              })
              .join('')
          : `<div class="sna-muted">${acct.isLoading ? 'Fetching live NanoGPT subscription quota…' : 'No active subscription quota buckets reported (PAYG balance only).'}</div>`;

      bodyHtml = `
        <div class="sna-usage-balance-card">
          <div class="sna-usage-balance-main">
            <span class="sna-muted">USD Balance</span>
            <strong class="sna-usage-balance-value" data-sna-role="usage-usd-balance">${escapeHtml(balanceText)}</strong>
            ${nanoSub}
          </div>
          ${updatedLabel ? `<span class="sna-muted sna-usage-updated">${escapeHtml(updatedLabel)}</span>` : ''}
        </div>
        <div class="sna-usage-buckets-list">
          ${bucketsHtml}
        </div>
        ${acct.lastError ? `<div class="sna-callout sna-callout-warn" data-sna-role="usage-account-error">⚠️ ${escapeHtml(acct.lastError)}</div>` : ''}
      `;
    }

    slot.innerHTML = `
      <div class="sna-usage-section-head">
        <strong>Live NanoGPT 60M Sub &amp; Balance</strong>
        <button
          type="button"
          class="sna-btn sna-btn-xs sna-btn-ghost"
          data-sna-usage-action="refresh"
          ${refreshDisabled ? 'disabled' : ''}
        >${acct.isLoading ? '⏳ Refreshing…' : '↻ Refresh'}</button>
      </div>
      ${bodyHtml}
    `;
  }

  function renderSessionSection(summary) {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="usage-session"]');
    if (!slot) return;

    const last = summary.lastTurn;
    const lastCostText = last ? formatPillTurnCost(last, { standalone: true }) : '—';
    const lastTokensText = last
      ? last.kind === 'image'
        ? `${last.imageCount || 1} image${(last.imageCount || 1) === 1 ? '' : 's'} generated`
        : `${formatCompactTokens(last.promptTokens)} in · ${formatCompactTokens(last.completionTokens)} out${last.isExactTokens ? ' (exact)' : ' (est)'}`
      : 'No replies tracked yet this session';
    const lastSavedText =
      last && last.subSavedUsd > 0
        ? `Saved ${formatSheetUsd(last.subSavedUsd, { prefixTilde: true })} via Sub`
        : '';

    const turnsHtml =
      summary.recentTurns.length > 0
        ? `
          <div class="sna-usage-turns-list" data-sna-role="usage-turns-list">
            ${summary.recentTurns
              .map((t) => {
                const costBadge = formatPillTurnCost(t, { standalone: true });
                const badgeClass =
                  t.billingMode === 'sub' && (t.billedUsd || 0) === 0
                    ? 'sna-badge-sub'
                    : 'sna-badge-payg';
                const savedNote =
                  t.subSavedUsd > 0
                    ? ` · saved ${formatSheetUsd(t.subSavedUsd, { prefixTilde: true })}`
                    : '';
                return `
                  <div class="sna-usage-turn-row">
                    <div class="sna-usage-turn-left">
                      <span class="sna-usage-turn-kind">${escapeHtml(formatTurnKindBadge(t))}</span>
                      <span class="sna-usage-turn-models">${escapeHtml(formatTurnModels(t))}</span>
                      <span class="sna-muted">${
                        t.kind === 'image'
                          ? escapeHtml(`${t.imageCount || 1} image${(t.imageCount || 1) === 1 ? '' : 's'}${savedNote}`)
                          : `${escapeHtml(formatCompactTokens(t.promptTokens))} in · ${escapeHtml(formatCompactTokens(t.completionTokens))} out${escapeHtml(savedNote)}`
                      }</span>
                    </div>
                    <span class="sna-badge ${badgeClass}">${escapeHtml(costBadge)}</span>
                  </div>
                `;
              })
              .join('')}
          </div>
        `
        : '<div class="sna-muted">Send a reply or run Parallel Arena to inspect per-reply token usage &amp; cost.</div>';

    slot.innerHTML = `
      <div class="sna-usage-section-head">
        <strong>Latest Reply &amp; Session Cost</strong>
        <button
          type="button"
          class="sna-btn sna-btn-xs sna-btn-ghost"
          data-sna-usage-action="reset-session"
          ${summary.sessionTurns === 0 ? 'disabled' : ''}
        >Reset Session</button>
      </div>

      <div class="sna-usage-stats-grid">
        <div class="sna-usage-stat-tile">
          <span class="sna-muted">Latest Turn</span>
          <strong data-sna-role="usage-last-turn-cost">${escapeHtml(lastCostText)}</strong>
          <span class="sna-muted sna-usage-stat-sub">${escapeHtml(lastTokensText)}</span>
          ${lastSavedText ? `<span class="sna-usage-saved-pill">${escapeHtml(lastSavedText)}</span>` : ''}
        </div>
        <div class="sna-usage-stat-tile">
          <span class="sna-muted">Session Billed (${summary.sessionTurns} turn${summary.sessionTurns === 1 ? '' : 's'})</span>
          <strong data-sna-role="usage-session-billed">${escapeHtml(formatSheetUsd(summary.sessionBilledUsd))}</strong>
          <span class="sna-usage-saved-pill" data-sna-role="usage-session-saved">Sub saved: ${escapeHtml(formatSheetUsd(summary.sessionSubSavedUsd, { prefixTilde: true }))}</span>
        </div>
      </div>

      ${turnsHtml}
    `;
  }

  function render({ forceDetailsState = false } = {}) {
    if (!isOpen || !backdropEl) return;
    const summary = usageTracker.getSummary();
    const subtitleEl = backdropEl.querySelector('[data-sna-role="usage-sheet-subtitle"]');
    if (subtitleEl) {
      subtitleEl.textContent = summary.account.hasKey
        ? 'Live Quota & Balance + Local Cost Tracking'
        : 'Local Per-Reply Cost Tracking';
    }
    renderAccountSection(summary);
    renderSessionSection(summary);
    syncKeySection({ forceDetailsState });
  }

  async function handleAction(btn) {
    const action = btn.dataset.snaUsageAction;

    if (action === 'close') {
      close();
      return;
    }

    if (action === 'toggle-key-vis') {
      keyVisible = !keyVisible;
      updateKeyActionButtons();
      return;
    }

    if (action === 'refresh') {
      if (busy) return;
      busy = true;
      render();
      try {
        const res = await usageTracker.refreshAccountUsage({ force: true });
        if (res?.error) {
          onToast?.(`NanoGPT usage refresh issue: ${res.error}`);
        } else if (!res?.skipped) {
          onToast?.('⚡ Updated live NanoGPT quota & balance.');
        }
      } finally {
        busy = false;
        render();
      }
      return;
    }

    if (action === 'save-key') {
      if (busy) return;
      const inputEl = backdropEl?.querySelector?.('[data-sna-role="usage-api-key-input"]');
      const value = String(inputEl ? inputEl.value : draftKey || '').trim();
      if (!value) {
        onToast?.('Paste your NanoGPT API key first.');
        return;
      }
      busy = true;
      keyDirty = false;
      usageTracker.setApiKey(value);
      updateKeyActionButtons();
      try {
        const res = await usageTracker.refreshAccountUsage({ force: true });
        const detailsEl = backdropEl?.querySelector?.('[data-sna-role="usage-key-details"]');
        if (res?.ok && detailsEl) {
          detailsEl.open = false;
        }
        if (res?.error) {
          onToast?.(`Key saved locally, but fetch reported: ${res.error}`);
        } else {
          onToast?.('⚡ Connected NanoGPT live quota & balance!');
        }
      } finally {
        busy = false;
        render();
      }
      return;
    }

    if (action === 'clear-key') {
      if (busy) return;
      keyDirty = false;
      draftKey = '';
      usageTracker.clearApiKey();
      const inputEl = backdropEl?.querySelector?.('[data-sna-role="usage-api-key-input"]');
      if (inputEl) inputEl.value = '';
      render({ forceDetailsState: true });
      onToast?.('Cleared device-local NanoGPT API key.');
      return;
    }

    if (action === 'reset-session') {
      usageTracker.resetSession();
      render();
      onToast?.('Reset session cost counters.');
    }
  }

  function open() {
    ensureSheet();
    isOpen = true;
    keyDirty = false;
    backdropEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('usage-sheet', () => close());
    render({ forceDetailsState: true });
    if (usageTracker.hasApiKey()) {
      void usageTracker.refreshAccountUsage({ force: false });
    }
  }

  function close() {
    isOpen = false;
    sharedOverlayDismiss.remove('usage-sheet');
    backdropEl?.classList.add('sna-hidden');
  }

  return {
    open,
    close,
    render,
    isOpen: () => isOpen,
  };
}
