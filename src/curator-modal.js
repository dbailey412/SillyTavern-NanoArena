import {
  computeCatalogCounts,
  filterCatalogModels,
  getHiddenReason,
} from './catalog.js';
import { MAX_ARENA_MODELS, MIN_ARENA_MODELS } from './constants.js';
import { getOaiSettings } from './curator-sync.js';
import {
  applyArenaPreset,
  deleteArenaPreset,
  getLeaderboardRows,
  saveArenaPreset,
  saveExtensionSettings,
  toggleArenaModel,
  toggleFavorite,
  toggleHidden,
} from './settings.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createCuratorModalController({
  getState,
  onSelectModel,
  onSettingsChanged,
  onRefreshCatalog,
  onLaunchArena,
  doc = globalThis.document,
}) {
  let backdropEl = null;
  let isOpen = false;
  let activeTab = 'all'; // 'all' | 'sub' | 'payg' | 'favorites' | 'hidden' | 'leaderboard'
  let searchQuery = '';
  let showHiddenInSearch = false;

  function ensureModal() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;

    backdropEl = doc.createElement('div');
    backdropEl.className = 'sna-modal-backdrop sna-hidden';
    backdropEl.setAttribute('data-sna-component', 'curator-modal');
    backdropEl.setAttribute('role', 'dialog');
    backdropEl.setAttribute('aria-modal', 'true');
    backdropEl.setAttribute('aria-label', 'NanoGPT Curator and Arena Setup');

    backdropEl.innerHTML = `
      <div class="sna-modal-sheet">
        <header class="sna-modal-header">
          <div class="sna-modal-title-row">
            <h2 class="sna-modal-title">NanoGPT Curator &amp; Arena</h2>
            <div class="sna-modal-header-actions">
              <button type="button" class="sna-btn sna-btn-ghost" data-sna-modal-action="refresh" title="Refresh catalog from NanoGPT">↻ Refresh</button>
              <button type="button" class="sna-btn sna-btn-icon" data-sna-modal-action="close" aria-label="Close Curator">✕</button>
            </div>
          </div>

          <div class="sna-arena-bar" data-sna-slot="arena-bar"></div>

          <div class="sna-search-row">
            <input
              type="search"
              class="sna-search-input"
              placeholder="Search 600+ models by name, provider, or tag…"
              data-sna-role="search"
              autocomplete="off"
            />
          </div>

          <div class="sna-tabs-row" data-sna-slot="tabs" role="tablist"></div>

          <div class="sna-toggles-row" data-sna-slot="toggles"></div>
        </header>

        <div class="sna-modal-body" data-sna-slot="list"></div>
      </div>
    `;

    // Attach to document.body (NEVER #chat!)
    doc.body.appendChild(backdropEl);

    // Event delegation
    backdropEl.addEventListener('click', (event) => {
      if (event.target === backdropEl) {
        close();
        return;
      }
      const btn = event.target.closest('button[data-sna-modal-action]');
      if (!btn) return;
      event.preventDefault();
      handleAction(btn);
    });

    backdropEl.addEventListener('change', (event) => {
      const target = event.target;
      const { settings, context } = getState();
      if (target.matches('[data-sna-toggle]')) {
        const key = target.dataset.snaToggle;
        if (key === 'showHiddenInSearch') {
          showHiddenInSearch = Boolean(target.checked);
          renderList();
          return;
        }
        if (key === 'blindMode') {
          settings.blindMode = Boolean(target.checked);
          saveExtensionSettings(context);
          onSettingsChanged?.();
          renderArenaBar();
          return;
        }
        if (key in settings.smartFilters) {
          settings.smartFilters[key] = Boolean(target.checked);
          saveExtensionSettings(context);
          onSettingsChanged?.();
          renderAll();
        }
      } else if (target.matches('[data-sna-role="preset-select"]')) {
        applyArenaPreset(settings, target.value);
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderAll();
      }
    });

    const searchInput = backdropEl.querySelector('[data-sna-role="search"]');
    searchInput?.addEventListener('input', (event) => {
      searchQuery = event.target.value || '';
      renderList();
    });

    return backdropEl;
  }

  function handleAction(btn) {
    const action = btn.dataset.snaModalAction;
    const modelId = btn.dataset.snaModelId || '';
    const { catalogModels, settings, context, openaiMod } = getState();
    const oai = getOaiSettings(context, openaiMod);
    const activeModelId = oai?.nanogpt_model || '';

    if (action === 'close') {
      close();
      return;
    }
    if (action === 'refresh') {
      onRefreshCatalog?.();
      return;
    }
    if (action === 'tab') {
      activeTab = btn.dataset.snaTab || 'all';
      renderAll();
      return;
    }
    if (action === 'favorite' && modelId) {
      toggleFavorite(settings, modelId);
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'hide' && modelId) {
      toggleHidden(settings, modelId);
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'use' && modelId) {
      onSelectModel?.(modelId);
      renderAll();
      return;
    }
    if (action === 'arena-toggle' && modelId) {
      toggleArenaModel(settings, modelId);
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'arena-remove' && modelId) {
      toggleArenaModel(settings, modelId);
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'arena-launch') {
      close();
      onLaunchArena?.();
      return;
    }
    if (action === 'preset-save') {
      const name = globalThis.prompt?.('Save Arena lineup preset name:', 'My Trio');
      if (name && name.trim()) {
        saveArenaPreset(settings, name.trim(), settings.arenaModels);
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderArenaBar();
      }
      return;
    }
    if (action === 'preset-delete') {
      if (deleteArenaPreset(settings, settings.activePresetId)) {
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderArenaBar();
      }
      return;
    }
    if (action === 'bulk-hide') {
      const visible = filterCatalogModels(catalogModels, settings, {
        tierFilter: activeTab === 'leaderboard' ? 'all' : activeTab,
        search: searchQuery,
        selectedModelId: activeModelId,
        includeHidden: false,
      });
      const hiddenSet = new Set(settings.hiddenModels);
      for (const m of visible) {
        if (m.id !== activeModelId) hiddenSet.add(m.id);
      }
      settings.hiddenModels = [...hiddenSet];
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'bulk-unhide') {
      settings.hiddenModels = [];
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'clear-leaderboard') {
      settings.leaderboard = {};
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderList();
    }
  }

  function renderArenaBar() {
    if (!backdropEl) return;
    const slot = backdropEl.querySelector('[data-sna-slot="arena-bar"]');
    if (!slot) return;

    const { catalogMap, settings } = getState();
    const lineup = settings.arenaModels || [];
    const canLaunch = lineup.length >= MIN_ARENA_MODELS;

    slot.innerHTML = `
      <div class="sna-arena-bar-top">
        <div class="sna-arena-bar-label">
          <strong>⚔️ Arena Lineup (${lineup.length}/${MAX_ARENA_MODELS})</strong>
          <select class="sna-select-compact" data-sna-role="preset-select" aria-label="Arena lineup preset">
            ${settings.arenaPresets
              .map(
                (p) =>
                  `<option value="${escapeHtml(p.id)}" ${p.id === settings.activePresetId ? 'selected' : ''}>${escapeHtml(p.name)} (${p.models.length})</option>`,
              )
              .join('')}
          </select>
          <button type="button" class="sna-btn sna-btn-xs" data-sna-modal-action="preset-save" title="Save current lineup as preset">Save</button>
          ${
            settings.arenaPresets.length > 1
              ? `<button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-modal-action="preset-delete" title="Delete selected preset">🗑</button>`
              : ''
          }
        </div>
        <div class="sna-arena-bar-controls">
          <label class="sna-chip-check">
            <input type="checkbox" data-sna-toggle="blindMode" ${settings.blindMode ? 'checked' : ''} />
            <span>🙈 Blind</span>
          </label>
          <button
            type="button"
            class="sna-btn sna-btn-primary"
            data-sna-modal-action="arena-launch"
            ${canLaunch ? '' : 'disabled'}
          >⚔️ Run Arena</button>
        </div>
      </div>
      <div class="sna-arena-slots">
        ${
          lineup.length === 0
            ? `<span class="sna-muted">Tap <strong>+ Arena</strong> on 2–4 models below to arm Parallel Arena.</span>`
            : lineup
                .map((id) => {
                  const meta = catalogMap.get(id);
                  const tierIcon = meta?.tier === 'sub' ? '🟢' : '🟡';
                  return `
                    <span class="sna-slot-chip">
                      <span>${tierIcon} ${escapeHtml(meta?.name || id)}</span>
                      <button type="button" class="sna-slot-x" data-sna-modal-action="arena-remove" data-sna-model-id="${escapeHtml(id)}" aria-label="Remove from Arena">×</button>
                    </span>
                  `;
                })
                .join('')
        }
      </div>
    `;
  }

  function renderTabsAndToggles() {
    if (!backdropEl) return;
    const tabsSlot = backdropEl.querySelector('[data-sna-slot="tabs"]');
    const togglesSlot = backdropEl.querySelector('[data-sna-slot="toggles"]');
    const { catalogModels, settings, context, openaiMod } = getState();
    const oai = getOaiSettings(context, openaiMod);
    const activeModelId = oai?.nanogpt_model || '';
    const counts = computeCatalogCounts(catalogModels, settings, activeModelId);
    const lbCount = getLeaderboardRows(settings).length;

    const tabs = [
      { id: 'all', label: `All (${counts.all})` },
      { id: 'sub', label: `🟢 Sub (${counts.sub})` },
      { id: 'payg', label: `🟡 PAYG (${counts.payg})` },
      { id: 'favorites', label: `★ Favs (${counts.favorites})` },
      { id: 'hidden', label: `👁 Hidden (${counts.hidden})` },
      { id: 'leaderboard', label: `🏆 Stats (${lbCount})` },
    ];

    if (tabsSlot) {
      tabsSlot.innerHTML = tabs
        .map(
          (t) => `
          <button
            type="button"
            class="sna-tab ${activeTab === t.id ? 'sna-tab-active' : ''}"
            data-sna-modal-action="tab"
            data-sna-tab="${t.id}"
            role="tab"
            aria-selected="${activeTab === t.id ? 'true' : 'false'}"
          >${t.label}</button>
        `,
        )
        .join('');
    }

    if (togglesSlot) {
      if (activeTab === 'leaderboard') {
        togglesSlot.innerHTML = `
          <span class="sna-muted">Tracks models you pick most often across Arena rounds (including Blind Taste-Tests).</span>
          <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-modal-action="clear-leaderboard">Reset Stats</button>
        `;
      } else {
        const sf = settings.smartFilters;
        togglesSlot.innerHTML = `
          <label class="sna-chip-check">
            <input type="checkbox" data-sna-toggle="hideDatedDuplicates" ${sf.hideDatedDuplicates ? 'checked' : ''} />
            <span>Hide dated snapshots</span>
          </label>
          <label class="sna-chip-check">
            <input type="checkbox" data-sna-toggle="hideNonRpUtility" ${sf.hideNonRpUtility ? 'checked' : ''} />
            <span>Hide coding/utility</span>
          </label>
          <label class="sna-chip-check">
            <input type="checkbox" data-sna-toggle="autoPaygOverride" ${sf.autoPaygOverride ? 'checked' : ''} />
            <span>Auto PAYG guard</span>
          </label>
          <label class="sna-chip-check">
            <input type="checkbox" data-sna-toggle="showHiddenInSearch" ${showHiddenInSearch ? 'checked' : ''} />
            <span>Show hidden</span>
          </label>
          <div class="sna-bulk-actions">
            ${
              activeTab !== 'hidden'
                ? `<button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-modal-action="bulk-hide">Hide visible</button>`
                : ''
            }
            <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-modal-action="bulk-unhide">Unhide all</button>
          </div>
        `;
      }
    }
  }

  function renderLeaderboard(listSlot) {
    const { settings, catalogMap } = getState();
    const rows = getLeaderboardRows(settings);
    if (rows.length === 0) {
      listSlot.innerHTML = `
        <div class="sna-empty-state">
          <p>No Arena rounds recorded yet.</p>
          <p class="sna-muted">Run a Parallel Arena comparison and pick a winner to build your personal RP leaderboard.</p>
        </div>
      `;
      return;
    }

    listSlot.innerHTML = `
      <div class="sna-leaderboard">
        ${rows
          .map((row, idx) => {
            const meta = catalogMap.get(row.modelId);
            const pct = Math.round(row.winRate * 100);
            const tierBadge =
              meta?.tier === 'sub'
                ? '<span class="sna-badge sna-badge-sub">SUB</span>'
                : meta?.tier === 'payg'
                  ? '<span class="sna-badge sna-badge-payg">PAYG</span>'
                  : '';
            return `
              <div class="sna-lb-row">
                <div class="sna-lb-rank">#${idx + 1}</div>
                <div class="sna-lb-main">
                  <div class="sna-lb-name">${escapeHtml(meta?.name || row.modelId)} ${tierBadge}</div>
                  <div class="sna-lb-id">${escapeHtml(row.modelId)}</div>
                </div>
                <div class="sna-lb-stats">
                  <strong>${row.wins}W / ${row.appearances}R</strong>
                  <span>${pct}% win${row.blindWins > 0 ? ` · ${row.blindWins} blind` : ''}</span>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  function renderList() {
    if (!backdropEl) return;
    const listSlot = backdropEl.querySelector('[data-sna-slot="list"]');
    if (!listSlot) return;

    if (activeTab === 'leaderboard') {
      renderLeaderboard(listSlot);
      return;
    }

    const { catalogModels, settings, context, openaiMod, isLoading } = getState();
    const oai = getOaiSettings(context, openaiMod);
    const activeModelId = oai?.nanogpt_model || '';
    const favSet = new Set(settings.favorites || []);
    const arenaSet = new Set(settings.arenaModels || []);
    const arenaFull = arenaSet.size >= MAX_ARENA_MODELS;

    if (isLoading && catalogModels.length === 0) {
      listSlot.innerHTML = `<div class="sna-empty-state">Loading NanoGPT catalog…</div>`;
      return;
    }

    const filtered = filterCatalogModels(catalogModels, settings, {
      tierFilter: activeTab,
      search: searchQuery,
      selectedModelId: activeModelId,
      includeHidden: showHiddenInSearch,
    });

    if (filtered.length === 0) {
      listSlot.innerHTML = `
        <div class="sna-empty-state">
          No models match your current filter${searchQuery ? ` for "${escapeHtml(searchQuery)}"` : ''}.
        </div>
      `;
      return;
    }

    // Cap rendered DOM items to 200 at once with a helpful note if unfiltered search is huge
    const cap = 200;
    const slice = filtered.slice(0, cap);

    listSlot.innerHTML = `
      <div class="sna-model-list">
        ${slice
          .map((m) => {
            const isFav = favSet.has(m.id);
            const isActive = m.id === activeModelId;
            const inArena = arenaSet.has(m.id);
            const hiddenReason = getHiddenReason(m, settings, activeModelId);
            const isManuallyHidden = hiddenReason === 'manual';
            const tierBadge =
              m.tier === 'sub'
                ? `<span class="sna-badge sna-badge-sub">🟢 SUB · Included</span>`
                : `<span class="sna-badge sna-badge-payg">🟡 PAYG · ${escapeHtml(m.priceShort)}</span>`;
            const reasonChip =
              hiddenReason && hiddenReason !== 'manual'
                ? `<span class="sna-badge sna-badge-muted">Auto-hidden: ${hiddenReason}</span>`
                : '';
            const capChips = [
              m.contextLabel ? `<span class="sna-chip">${escapeHtml(m.contextLabel)} ctx</span>` : '',
              m.capabilities?.reasoning ? `<span class="sna-chip">🧠 Reasoning</span>` : '',
              m.capabilities?.vision ? `<span class="sna-chip">👁 Vision</span>` : '',
            ]
              .filter(Boolean)
              .join('');

            return `
              <div class="sna-model-card ${isActive ? 'sna-model-card-active' : ''}" data-sna-model-card="${escapeHtml(m.id)}">
                <div class="sna-model-info">
                  <div class="sna-model-title-line">
                    <span class="sna-model-name">${escapeHtml(m.name)}</span>
                    ${isActive ? '<span class="sna-badge sna-badge-active">Active</span>' : ''}
                  </div>
                  <div class="sna-model-id">${escapeHtml(m.id)}</div>
                  <div class="sna-model-meta">
                    ${tierBadge}
                    ${capChips}
                    ${reasonChip}
                  </div>
                </div>
                <div class="sna-model-actions">
                  <button
                    type="button"
                    class="sna-btn sna-btn-icon ${isFav ? 'sna-btn-star-on' : ''}"
                    data-sna-modal-action="favorite"
                    data-sna-model-id="${escapeHtml(m.id)}"
                    title="${isFav ? 'Remove favorite' : 'Star favorite'}"
                  >${isFav ? '★' : '☆'}</button>
                  <button
                    type="button"
                    class="sna-btn sna-btn-icon ${isManuallyHidden ? 'sna-btn-muted-on' : ''}"
                    data-sna-modal-action="hide"
                    data-sna-model-id="${escapeHtml(m.id)}"
                    title="${isManuallyHidden ? 'Unhide model' : 'Hide model'}"
                  >${isManuallyHidden ? '👁‍🗨' : '👁'}</button>
                  <button
                    type="button"
                    class="sna-btn sna-btn-sm ${isActive ? 'sna-btn-active' : ''}"
                    data-sna-modal-action="use"
                    data-sna-model-id="${escapeHtml(m.id)}"
                  >${isActive ? 'Using' : 'Use'}</button>
                  <button
                    type="button"
                    class="sna-btn sna-btn-sm ${inArena ? 'sna-btn-arena-on' : ''}"
                    data-sna-modal-action="arena-toggle"
                    data-sna-model-id="${escapeHtml(m.id)}"
                    ${!inArena && arenaFull ? 'disabled' : ''}
                  >${inArena ? '✓ Arena' : '+ Arena'}</button>
                </div>
              </div>
            `;
          })
          .join('')}
        ${
          filtered.length > cap
            ? `<div class="sna-list-footer-note">Showing first ${cap} of ${filtered.length} models. Use search above to narrow further.</div>`
            : ''
        }
      </div>
    `;
  }

  function renderAll() {
    if (!isOpen) return;
    ensureModal();
    renderArenaBar();
    renderTabsAndToggles();
    renderList();
  }

  function open(initialTab = null) {
    ensureModal();
    if (initialTab) activeTab = initialTab;
    isOpen = true;
    backdropEl.classList.remove('sna-hidden');
    renderAll();
  }

  function close() {
    isOpen = false;
    backdropEl?.classList.add('sna-hidden');
  }

  return {
    open,
    close,
    render: renderAll,
    isOpen: () => isOpen,
  };
}
