import {
  computeCatalogCounts,
  filterCatalogModels,
  getHiddenReason,
} from './catalog.js';
import { EXTENSION_VERSION, MAX_ARENA_MODELS, MIN_ARENA_MODELS } from './constants.js';
import { getOaiSettings } from './curator-sync.js';
import { sharedOverlayDismiss } from './overlay-dismiss.js';
import {
  DISPLAY_REGEX_INFO_TEXT,
  analyzeLineupPresets,
  getActivePresetName,
  listAvailablePresets,
} from './preset-assembler.js';
import { classifyModelReasoning, getSlotReasoningSelectSpec } from './reasoning.js';
import { SAMPLER_PROFILE_META, buildSamplerArenaSlots } from './sampler-spice.js';
import {
  addArenaSlot,
  applyArenaPreset,
  deleteArenaPreset,
  getArenaSlots,
  getComboLeaderboardRows,
  getLeaderboardRows,
  normalizeSamplerSpiceMode,
  removeArenaSlot,
  saveArenaPreset,
  saveExtensionSettings,
  setArenaSlots,
  toggleArenaModel,
  toggleFavorite,
  toggleHidden,
  updateArenaSlotPreset,
  updateArenaSlotReasoning,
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
  getResumableArena = null,
  onSelectModel,
  onSettingsChanged,
  onRefreshCatalog,
  onLaunchArena,
  onResumeArena = null,
  onDiscardSavedArena = null,
  onConfirmCandidateSwap = null,
  onCancelCandidateSwap = null,
  onSelfUpdate,
  doc = globalThis.document,
}) {
  let backdropEl = null;
  let isOpen = false;
  let activeTab = 'all'; // 'all' | 'sub' | 'payg' | 'favorites' | 'hidden' | 'leaderboard'
  let searchQuery = '';
  let showHiddenInSearch = false;
  let lineupCollapsed = false;
  let preSwapLineupCollapsed = null;
  let swapTarget = null; // { runId, candId, letter, modelId, modelName }

  // Quick "🎭 Preset Arena (1 Model × N Presets)" builder state
  let presetBuilderOpen = false;
  let presetBuilderModelId = '';
  let presetBuilderSelected = new Set();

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
        <header class="sna-modal-header sna-modal-top-bar">
          <div class="sna-modal-title-row">
            <h2 class="sna-modal-title">NanoGPT Curator &amp; Arena <span class="sna-version-badge">v${EXTENSION_VERSION}</span></h2>
            <div class="sna-modal-header-actions">
              <button type="button" class="sna-btn sna-btn-ghost" data-sna-modal-action="self-update" data-sna-role="modal-update-btn" title="Check for SillyTavern-NanoArena updates">⬆ Update</button>
              <button type="button" class="sna-btn sna-btn-ghost" data-sna-modal-action="refresh" title="Refresh catalog from NanoGPT">↻ Refresh</button>
              <button type="button" class="sna-btn sna-btn-icon" data-sna-modal-action="close" aria-label="Close Curator">✕</button>
            </div>
          </div>
        </header>

        <div class="sna-modal-scroll" data-sna-role="modal-scroll">
          <div class="sna-resume-banner-wrap sna-hidden" data-sna-slot="resume-banner"></div>
          <div class="sna-arena-bar-wrap">
            <div class="sna-arena-bar" data-sna-slot="arena-bar"></div>
          </div>

          <div class="sna-sticky-controls" data-sna-role="sticky-controls">
            <div class="sna-search-row">
              <input
                type="search"
                class="sna-search-input"
                placeholder="Search 600+ models by name, provider, or tag…"
                data-sna-role="search"
                autocomplete="off"
              />
              <button
                type="button"
                class="sna-btn sna-btn-primary sna-btn-xs sna-sticky-run-btn sna-hidden"
                data-sna-modal-action="arena-launch-sticky"
                data-sna-role="sticky-arena-pill"
                title="Launch Parallel Arena"
              >⚔️ Run</button>
            </div>

            <div class="sna-tabs-row" data-sna-slot="tabs" role="tablist"></div>
          </div>

          <div class="sna-toggles-wrap">
            <div class="sna-toggles-row" data-sna-slot="toggles"></div>
          </div>

          <div class="sna-modal-body" data-sna-slot="list"></div>
        </div>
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
      const { settings, context, openaiMod } = getState();
      const activePreset = getActivePresetName(context, openaiMod, doc);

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
      } else if (target.matches('[data-sna-role="spice-mode-select"]')) {
        settings.samplerSpiceMode = normalizeSamplerSpiceMode(target.value);
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderArenaBar();
      } else if (target.matches('[data-sna-role="preset-select"]')) {
        applyArenaPreset(settings, target.value, activePreset);
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderAll();
      } else if (target.matches('[data-sna-role="slot-preset-select"]')) {
        const slotId = target.dataset.snaSlotId;
        const val = target.value || null;
        const res = updateArenaSlotPreset(settings, slotId, val, activePreset);
        if (res.updated) {
          saveExtensionSettings(context);
          onSettingsChanged?.();
        }
        renderArenaBar();
      } else if (target.matches('[data-sna-role="slot-reasoning-select"]')) {
        const slotId = target.dataset.snaSlotId;
        const val = target.value || null;
        const res = updateArenaSlotReasoning(settings, slotId, val, activePreset);
        if (res.updated) {
          saveExtensionSettings(context);
          onSettingsChanged?.();
        }
        renderArenaBar();
      } else if (target.matches('[data-sna-role="preset-builder-model"]')) {
        presetBuilderModelId = target.value || '';
        updatePresetBuilderFooter();
      } else if (target.matches('[data-sna-role="preset-builder-check"]')) {
        const pName = target.value;
        if (target.checked) {
          if (presetBuilderSelected.size < MAX_ARENA_MODELS) {
            presetBuilderSelected.add(pName);
          } else {
            target.checked = false;
          }
        } else {
          presetBuilderSelected.delete(pName);
        }
        updatePresetBuilderFooter();
      }
    });

    const searchInput = backdropEl.querySelector('[data-sna-role="search"]');
    searchInput?.addEventListener('input', (event) => {
      searchQuery = event.target.value || '';
      renderList();
    });

    return backdropEl;
  }

  function updatePresetBuilderFooter() {
    if (!backdropEl) return;
    const countEl = backdropEl.querySelector('[data-sna-role="preset-builder-count"]');
    const selectedCount = presetBuilderSelected.size;
    if (countEl) {
      countEl.textContent = `${selectedCount}/${MAX_ARENA_MODELS} presets chosen`;
    }
    const disabled = !(presetBuilderModelId && selectedCount >= MIN_ARENA_MODELS);
    for (const action of ['apply-preset-builder', 'run-preset-builder']) {
      const b = backdropEl.querySelector(`button[data-sna-modal-action="${action}"]`);
      if (b) b.disabled = disabled;
    }
  }

  function initPresetBuilderDefaults() {
    const { catalogModels, settings, context, openaiMod } = getState();
    const oai = getOaiSettings(context, openaiMod);
    const activeModelId =
      oai?.nanogpt_model ||
      getArenaSlots(settings)[0]?.modelId ||
      catalogModels[0]?.id ||
      '';
    if (!presetBuilderModelId) {
      presetBuilderModelId = activeModelId;
    }
    const available = listAvailablePresets(openaiMod, doc);
    const availableSet = new Set(available);
    // Drop any deleted/renamed presets from prior opens
    for (const p of [...presetBuilderSelected]) {
      if (!availableSet.has(p)) presetBuilderSelected.delete(p);
    }
    if (presetBuilderSelected.size === 0 && available.length > 0) {
      for (const name of available.slice(0, Math.min(3, available.length))) {
        presetBuilderSelected.add(name);
      }
    }
  }

  function handleAction(btn) {
    const action = btn.dataset.snaModalAction;
    const modelId = btn.dataset.snaModelId || '';
    const slotId = btn.dataset.snaSlotId || '';
    const { catalogModels, settings, context, openaiMod } = getState();
    const oai = getOaiSettings(context, openaiMod);
    const activeModelId = oai?.nanogpt_model || '';
    const activePreset = getActivePresetName(context, openaiMod, doc);

    if (action === 'close') {
      close();
      return;
    }
    if (action === 'cancel-swap') {
      close();
      return;
    }
    if (action === 'confirm-swap-model' && modelId && swapTarget) {
      const target = swapTarget;
      close({ skipSwapCancel: true });
      onConfirmCandidateSwap?.(target, modelId);
      return;
    }
    if (action === 'resume-arena') {
      close({ skipSwapCancel: true });
      onResumeArena?.();
      return;
    }
    if (action === 'discard-saved-arena') {
      onDiscardSavedArena?.();
      renderResumeBanner();
      return;
    }
    if (action === 'refresh') {
      onRefreshCatalog?.();
      return;
    }
    if (action === 'self-update') {
      onSelfUpdate?.();
      return;
    }
    if (action === 'build-sampler-arena') {
      const targetModelId =
        activeModelId || getArenaSlots(settings, activePreset)[0]?.modelId || catalogModels[0]?.id || '';
      if (!targetModelId) return;
      const nextSlots = buildSamplerArenaSlots({ modelId: targetModelId, presetName: null });
      setArenaSlots(settings, nextSlots, activePreset, { allowDuplicatePairs: true });
      saveExtensionSettings(context);
      onSettingsChanged?.();
      presetBuilderOpen = false;
      renderAll();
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
      toggleArenaModel(settings, modelId, activePreset);
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'arena-add-same' && modelId) {
      const available = listAvailablePresets(openaiMod, doc);
      addArenaSlot(settings, {
        modelId,
        presetName: null,
        activePresetName: activePreset,
        availablePresets: available,
      });
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'arena-remove-slot' && slotId) {
      removeArenaSlot(settings, slotId);
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'arena-remove' && modelId) {
      toggleArenaModel(settings, modelId, activePreset);
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
      return;
    }
    if (action === 'toggle-lineup-collapse') {
      lineupCollapsed = !lineupCollapsed;
      if (lineupCollapsed) {
        presetBuilderOpen = false;
      }
      renderArenaBar();
      return;
    }
    if (action === 'toggle-preset-builder') {
      if (lineupCollapsed) lineupCollapsed = false;
      presetBuilderOpen = !presetBuilderOpen;
      if (presetBuilderOpen) initPresetBuilderDefaults();
      renderArenaBar();
      return;
    }
    if (action === 'apply-preset-builder' || action === 'run-preset-builder') {
      const chosenPresets = [...presetBuilderSelected].slice(0, MAX_ARENA_MODELS);
      if (presetBuilderModelId && chosenPresets.length >= MIN_ARENA_MODELS) {
        // Keep every explicitly chosen preset pinned as a non-null string so Turn 2 never
        // collapses after `autoAdoptWinningPreset` switches active preset!
        const nextSlots = chosenPresets.map((pName, idx) => ({
          id: `pa-slot-${idx}-${Date.now().toString(36)}`,
          modelId: presetBuilderModelId,
          presetName: pName,
        }));
        setArenaSlots(settings, nextSlots, activePreset);
        saveExtensionSettings(context);
        onSettingsChanged?.();
        presetBuilderOpen = false;
        if (action === 'run-preset-builder') {
          close({ skipSwapCancel: true });
          onLaunchArena?.();
          return;
        }
        renderAll();
      }
      return;
    }
    if (action === 'arena-launch' || action === 'arena-launch-sticky') {
      close({ skipSwapCancel: true });
      onLaunchArena?.();
      return;
    }
    if (action === 'preset-save') {
      const name = globalThis.prompt?.('Save Arena lineup preset name:', 'My Trio');
      if (name && name.trim()) {
        saveArenaPreset(settings, name.trim(), getArenaSlots(settings, activePreset));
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
      const favSet = new Set(settings.favorites || []);
      const hiddenSet = new Set(settings.hiddenModels);
      for (const m of visible) {
        if (m.id !== activeModelId && !favSet.has(m.id)) hiddenSet.add(m.id);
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
      settings.comboLeaderboard = {};
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderList();
    }
  }

  function buildPresetSelectOptionsHtml(availablePresets, selectedPresetName, activePresetName) {
    const activeLabel = activePresetName
      ? `★ Use Active Preset (${activePresetName})`
      : '★ Use Active Preset';
    const options = [
      `<option value="" ${!selectedPresetName ? 'selected' : ''}>${escapeHtml(activeLabel)}</option>`,
    ];
    for (const pName of availablePresets) {
      options.push(
        `<option value="${escapeHtml(pName)}" ${selectedPresetName === pName ? 'selected' : ''}>${escapeHtml(pName)}</option>`,
      );
    }
    if (selectedPresetName && !availablePresets.includes(selectedPresetName)) {
      options.push(
        `<option value="${escapeHtml(selectedPresetName)}" selected>${escapeHtml(selectedPresetName)}</option>`,
      );
    }
    return options.join('');
  }

  function renderArenaBar() {
    if (!backdropEl) return;
    const slot = backdropEl.querySelector('[data-sna-slot="arena-bar"]');
    if (!slot) return;

    const { catalogModels, catalogMap, settings, context, openaiMod } = getState();
    const activePreset = getActivePresetName(context, openaiMod, doc);
    const availablePresets = listAvailablePresets(openaiMod, doc);
    const slots = getArenaSlots(settings, activePreset);
    const canLaunch = slots.length >= MIN_ARENA_MODELS;
    const analysis = analyzeLineupPresets(slots, activePreset);
    const arenaFull = slots.length >= MAX_ARENA_MODELS;

    let presetBuilderHtml = '';
    if (presetBuilderOpen) {
      const oai = getOaiSettings(context, openaiMod);
      const activeModelId = oai?.nanogpt_model || '';
      const favSet = new Set(settings.favorites || []);
      const modelOptions = [];
      const seenModelIds = new Set();
      const pushModelOpt = (id, label) => {
        if (!id || seenModelIds.has(id)) return;
        seenModelIds.add(id);
        modelOptions.push({ id, label });
      };
      if (activeModelId) {
        const activeMeta = catalogMap.get(activeModelId);
        pushModelOpt(activeModelId, `★ Active: ${activeMeta?.name || activeModelId}`);
      }
      for (const m of catalogModels || []) {
        if (favSet.has(m.id)) pushModelOpt(m.id, `★ ${m.name} (${m.tier.toUpperCase()})`);
      }
      for (const m of catalogModels || []) {
        if (m.isNonRpUtility && !favSet.has(m.id) && m.id !== activeModelId) continue;
        pushModelOpt(m.id, `${m.name} (${m.tier.toUpperCase()})`);
      }
      if (presetBuilderModelId && !seenModelIds.has(presetBuilderModelId)) {
        pushModelOpt(presetBuilderModelId, presetBuilderModelId);
      }

      const selectedCount = presetBuilderSelected.size;
      presetBuilderHtml = `
        <div class="sna-preset-builder" data-sna-role="preset-builder">
          <div class="sna-preset-builder-head">
            <strong>🎭 Preset Arena (1 Model × 2–4 Presets)</strong>
            <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-modal-action="toggle-preset-builder">✕</button>
          </div>
          <div class="sna-preset-builder-row">
            <label class="sna-muted" for="sna_preset_builder_model">Model:</label>
            <select id="sna_preset_builder_model" class="sna-select-compact sna-preset-builder-select" data-sna-role="preset-builder-model">
              ${modelOptions
                .map(
                  (opt) =>
                    `<option value="${escapeHtml(opt.id)}" ${opt.id === presetBuilderModelId ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`,
                )
                .join('')}
            </select>
          </div>
          <div class="sna-preset-builder-checks">
            ${
              availablePresets.length === 0
                ? `<span class="sna-muted">No Chat Completion presets detected yet.</span>`
                : availablePresets
                    .map((pName) => {
                      const checked = presetBuilderSelected.has(pName);
                      return `
                        <label class="sna-chip-check">
                          <input
                            type="checkbox"
                            data-sna-role="preset-builder-check"
                            value="${escapeHtml(pName)}"
                            ${checked ? 'checked' : ''}
                          />
                          <span>${escapeHtml(pName)}</span>
                        </label>
                      `;
                    })
                    .join('')
            }
          </div>
          <div class="sna-preset-builder-actions">
            <span class="sna-muted" data-sna-role="preset-builder-count">${selectedCount}/${MAX_ARENA_MODELS} presets chosen</span>
            <button
              type="button"
              class="sna-btn sna-btn-xs"
              data-sna-modal-action="apply-preset-builder"
              ${presetBuilderModelId && selectedCount >= MIN_ARENA_MODELS ? '' : 'disabled'}
            >Apply Slots</button>
            <button
              type="button"
              class="sna-btn sna-btn-xs sna-btn-primary"
              data-sna-modal-action="run-preset-builder"
              ${presetBuilderModelId && selectedCount >= MIN_ARENA_MODELS ? '' : 'disabled'}
            >⚔️ Run Preset Arena</button>
          </div>
        </div>
      `;
    }

    const warningsHtml = analysis.companionWarnings
      .map(
        (w) => `
        <div class="sna-callout sna-callout-warn" data-sna-role="companion-warning" data-sna-warn-kind="${escapeHtml(w.kind)}">
          ${escapeHtml(w.message)}
        </div>
      `,
      )
      .join('');

    const displayRegexInfoHtml = analysis.showDisplayRegexInfo
      ? `
        <div class="sna-callout sna-callout-info" data-sna-role="display-regex-info">
          ℹ️ ${escapeHtml(DISPLAY_REGEX_INFO_TEXT)}
        </div>
      `
      : '';

    const stickyRunBtn = backdropEl.querySelector('[data-sna-role="sticky-arena-pill"]');
    if (stickyRunBtn) {
      stickyRunBtn.classList.toggle('sna-hidden', !canLaunch);
      stickyRunBtn.disabled = !canLaunch;
      stickyRunBtn.textContent = `⚔️ ${slots.length}/${MAX_ARENA_MODELS} · Run`;
    }

    slot.classList.toggle('sna-arena-bar-collapsed', lineupCollapsed);

    slot.innerHTML = `
      <div class="sna-arena-bar-top">
        <div class="sna-arena-bar-label">
          <button
            type="button"
            class="sna-lineup-collapse-btn"
            data-sna-modal-action="toggle-lineup-collapse"
            aria-expanded="${lineupCollapsed ? 'false' : 'true'}"
            title="${lineupCollapsed ? 'Expand Arena Lineup' : 'Collapse Arena Lineup'}"
          >
            <span class="sna-collapse-chevron">${lineupCollapsed ? '▸' : '▾'}</span>
            <strong>⚔️ Arena Lineup (${slots.length}/${MAX_ARENA_MODELS})</strong>
          </button>
          ${
            lineupCollapsed
              ? ''
              : `
          <select class="sna-select-compact" data-sna-role="preset-select" aria-label="Arena lineup preset">
            ${settings.arenaPresets
              .map((p) => {
                const count = p.slots?.length || p.models?.length || 0;
                return `<option value="${escapeHtml(p.id)}" ${p.id === settings.activePresetId ? 'selected' : ''}>${escapeHtml(p.name)} (${count})</option>`;
              })
              .join('')}
          </select>
          <button type="button" class="sna-btn sna-btn-xs" data-sna-modal-action="preset-save" title="Save current lineup as preset">Save</button>
          ${
            settings.arenaPresets.length > 1
              ? `<button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-modal-action="preset-delete" title="Delete selected preset">🗑</button>`
              : ''
          }
          <button
            type="button"
            class="sna-btn sna-btn-xs ${presetBuilderOpen ? 'sna-btn-accent' : ''}"
            data-sna-modal-action="toggle-preset-builder"
            title="Compare 2–4 presets on a single model"
          >🎭 Preset Arena</button>
          <button
            type="button"
            class="sna-btn sna-btn-xs"
            data-sna-modal-action="build-sampler-arena"
            title="Populate 3 coupled sampler profiles (Grounded, Baseline, Expressive) on active model &amp; preset"
          >🎲 Sampler Arena</button>
          `
          }
        </div>
        <div class="sna-arena-bar-controls">
          ${
            lineupCollapsed
              ? ''
              : `
          <select
            class="sna-select-compact sna-spice-select"
            data-sna-role="spice-mode-select"
            aria-label="Sampler Spice mode"
            title="Model-Aware Coupled Sampler Spice"
          >
            <option value="off" ${normalizeSamplerSpiceMode(settings.samplerSpiceMode) === 'off' ? 'selected' : ''}>🎲 Spice: Off</option>
            <option value="subtle" ${normalizeSamplerSpiceMode(settings.samplerSpiceMode) === 'subtle' ? 'selected' : ''}>🎲 Subtle (±10%)</option>
            <option value="wildcard" ${normalizeSamplerSpiceMode(settings.samplerSpiceMode) === 'wildcard' ? 'selected' : ''}>🎲 Wildcard</option>
          </select>
          `
          }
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

      ${lineupCollapsed ? '' : presetBuilderHtml}

      <div class="sna-arena-slots-list ${lineupCollapsed ? 'sna-hidden' : ''}" data-sna-role="arena-slots-list">
        ${
          slots.length === 0
            ? `<span class="sna-muted">Tap <strong>+ Arena</strong> on 2–4 models below, or tap <strong>🎭 Preset Arena</strong> / <strong>🎲 Sampler Arena</strong>.</span>`
            : slots
                .map((s, idx) => {
                  const meta = catalogMap.get(s.modelId);
                  const tierBadge =
                    meta?.tier === 'sub'
                      ? '<span class="sna-badge sna-badge-sub">🟢 SUB</span>'
                      : '<span class="sna-badge sna-badge-payg">🟡 PAYG</span>';
                  const profileInfo = s.samplerProfile ? SAMPLER_PROFILE_META[s.samplerProfile] : null;
                  const profileBadge = profileInfo
                    ? `<span class="sna-badge sna-badge-sampler-profile" data-sna-role="slot-profile-badge" title="${escapeHtml(profileInfo.label)}">${escapeHtml(profileInfo.badge)}</span>`
                    : '';
                  const warn = analysis.slotWarnings.get(s.id);
                  const presetOptsHtml = buildPresetSelectOptionsHtml(
                    availablePresets,
                    s.presetName,
                    activePreset,
                  );
                  const rSpec = getSlotReasoningSelectSpec(meta, s.modelId, s.reasoningEffort);
                  const reasoningControlHtml = rSpec.showSelect
                    ? `<select
                        class="sna-select-compact sna-slot-reasoning-select"
                        data-sna-role="slot-reasoning-select"
                        data-sna-slot-id="${escapeHtml(s.id)}"
                        aria-label="Reasoning for Slot ${idx + 1}"
                        title="${rSpec.info.required ? 'Reasoning is required on this model (choose effort level)' : 'Reasoning mode for this slot'}"
                      >${rSpec.options
                        .map(
                          (o) =>
                            `<option value="${escapeHtml(o.value)}" ${o.value === rSpec.selectedValue ? 'selected' : ''}>${escapeHtml(o.label)}</option>`,
                        )
                        .join('')}</select>`
                    : rSpec.lockedBadgeOnly
                      ? `<span class="sna-badge sna-badge-reasoning-req" data-sna-role="slot-reasoning-locked" title="Reasoning is always on for this model">${escapeHtml(rSpec.lockedLabel)}</span>`
                      : '';
                  return `
                    <div class="sna-slot-row" data-sna-slot-row="${escapeHtml(s.id)}">
                      <div class="sna-slot-row-info">
                        <span class="sna-slot-num">#${idx + 1}</span>
                        ${tierBadge}
                        <span class="sna-slot-model-name" title="${escapeHtml(s.modelId)}">${escapeHtml(meta?.name || s.modelId)}</span>
                        ${profileBadge}
                        ${warn ? `<span class="sna-badge sna-badge-warn" title="${escapeHtml(warn.message)}">⚠️</span>` : ''}
                      </div>
                      <div class="sna-slot-row-controls">
                        <select
                          class="sna-select-compact sna-slot-preset-select"
                          data-sna-role="slot-preset-select"
                          data-sna-slot-id="${escapeHtml(s.id)}"
                          aria-label="Preset for Slot ${idx + 1}"
                        >${presetOptsHtml}</select>
                        ${reasoningControlHtml}
                        ${
                          !arenaFull
                            ? `<button
                                type="button"
                                class="sna-btn sna-btn-xs sna-btn-ghost"
                                data-sna-modal-action="arena-add-same"
                                data-sna-model-id="${escapeHtml(s.modelId)}"
                                title="Add same model again to compare another preset"
                              >+ Same Model</button>`
                            : ''
                        }
                        <button
                          type="button"
                          class="sna-slot-x"
                          data-sna-modal-action="arena-remove-slot"
                          data-sna-slot-id="${escapeHtml(s.id)}"
                          aria-label="Remove Slot ${idx + 1}"
                        >×</button>
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>

      ${lineupCollapsed ? '' : warningsHtml}
      ${lineupCollapsed ? '' : displayRegexInfoHtml}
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
          <span class="sna-muted">Tracks models and Model × Preset combos you pick most often (including Blind Taste-Tests).</span>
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
    const comboRows = getComboLeaderboardRows(settings);

    if (rows.length === 0 && comboRows.length === 0) {
      listSlot.innerHTML = `
        <div class="sna-empty-state">
          <p>No Arena rounds recorded yet.</p>
          <p class="sna-muted">Run a Parallel Arena or Preset Arena comparison and pick a winner to build your personal RP leaderboard.</p>
        </div>
      `;
      return;
    }

    const modelSection =
      rows.length > 0
        ? `
        <div class="sna-lb-section-title">Models</div>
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
              const presetBadge = row.lastWinningPreset
                ? `<span class="sna-badge sna-badge-preset">🎭 ${escapeHtml(row.lastWinningPreset)}</span>`
                : '';
              return `
                <div class="sna-lb-row">
                  <div class="sna-lb-rank">#${idx + 1}</div>
                  <div class="sna-lb-main">
                    <div class="sna-lb-name">${escapeHtml(meta?.name || row.modelId)} ${tierBadge} ${presetBadge}</div>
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
      `
        : '';

    const comboSection =
      comboRows.length > 0
        ? `
        <div class="sna-lb-section-title">🎭 Model × Preset Combos</div>
        <div class="sna-leaderboard">
          ${comboRows
            .map((row, idx) => {
              const meta = catalogMap.get(row.modelId);
              const pct = Math.round(row.winRate * 100);
              return `
                <div class="sna-lb-row">
                  <div class="sna-lb-rank">#${idx + 1}</div>
                  <div class="sna-lb-main">
                    <div class="sna-lb-name">
                      ${escapeHtml(meta?.name || row.modelId)}
                      <span class="sna-badge sna-badge-preset">Preset: ${escapeHtml(row.presetName)}</span>
                    </div>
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
      `
        : '';

    listSlot.innerHTML = modelSection + comboSection;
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
    const activePreset = getActivePresetName(context, openaiMod, doc);
    const slots = getArenaSlots(settings, activePreset);
    const favSet = new Set(settings.favorites || []);
    const arenaCountByModel = new Map();
    for (const s of slots) {
      arenaCountByModel.set(s.modelId, (arenaCountByModel.get(s.modelId) || 0) + 1);
    }
    const arenaFull = slots.length >= MAX_ARENA_MODELS;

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

    const cap = 200;
    const slice = filtered.slice(0, cap);

    listSlot.innerHTML = `
      <div class="sna-model-list">
        ${slice
          .map((m) => {
            const isFav = favSet.has(m.id);
            const isActive = m.id === activeModelId;
            const slotCount = arenaCountByModel.get(m.id) || 0;
            const inArena = slotCount > 0;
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
            const rInfo = m.reasoningInfo || classifyModelReasoning(m, m.id);
            const reasoningBadge = rInfo.capable
              ? rInfo.required
                ? `<span class="sna-badge sna-badge-reasoning-req" data-sna-role="reasoning-req-badge" title="Reasoning cannot be turned off on this model">🔒 Reasoning Required</span>`
                : `<span class="sna-chip sna-chip-reasoning" data-sna-role="reasoning-opt-badge" title="Reasoning supported (can be toggled on or off)">🧠 Reasoning</span>`
              : '';
            const capChips = [
              m.contextLabel ? `<span class="sna-chip">${escapeHtml(m.contextLabel)} ctx</span>` : '',
              reasoningBadge,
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
                  ${
                    swapTarget
                      ? `<button
                          type="button"
                          class="sna-btn sna-btn-sm ${m.id === swapTarget.modelId ? 'sna-btn-accent' : 'sna-btn-primary'}"
                          data-sna-modal-action="confirm-swap-model"
                          data-sna-model-id="${escapeHtml(m.id)}"
                          title="Replace Candidate ${escapeHtml(swapTarget.letter)} with ${escapeHtml(m.name)} and regenerate only that card"
                        >${m.id === swapTarget.modelId ? `🔄 Retry ${escapeHtml(swapTarget.letter)}` : `⇄ Swap ${escapeHtml(swapTarget.letter)} & Run`}</button>`
                      : `<button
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
                        >${inArena ? (slotCount > 1 ? `✓ Arena ×${slotCount}` : '✓ Arena') : '+ Arena'}</button>`
                  }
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

  function renderResumeBanner() {
    if (!backdropEl) return;
    const slot = backdropEl.querySelector('[data-sna-slot="resume-banner"]');
    if (!slot) return;

    if (swapTarget) {
      const masked = Boolean(swapTarget.isBlindMasked);
      const currentLabel = masked
        ? `Candidate ${swapTarget.letter}`
        : `${swapTarget.letter}: ${swapTarget.modelName || swapTarget.modelId}`;
      slot.classList.remove('sna-hidden');
      slot.innerHTML = `
        <div class="sna-swap-banner" data-sna-role="swap-candidate-banner">
          <div class="sna-swap-banner-copy">
            <strong>⇄ Replace ${escapeHtml(currentLabel)}</strong>
            <span class="sna-muted">Tap <strong>⇄ Swap ${escapeHtml(swapTarget.letter)} &amp; Run</strong> on any model below to regenerate only Card ${escapeHtml(swapTarget.letter)}.</span>
          </div>
          <button
            type="button"
            class="sna-btn sna-btn-xs sna-btn-ghost"
            data-sna-modal-action="cancel-swap"
            data-sna-role="cancel-swap-btn"
          >↩ Back to Arena</button>
        </div>
      `;
      return;
    }

    const info = typeof getResumableArena === 'function' ? getResumableArena() : null;
    if (!info?.hasResumable) {
      slot.classList.add('sna-hidden');
      slot.innerHTML = '';
      return;
    }

    const pendingSwaps = Array.isArray(info.pendingSwaps) ? info.pendingSwaps : [];
    const detailParts = [`${info.readyCount} ready`];
    if (info.streamingCount > 0) detailParts.push(`${info.streamingCount} streaming`);
    if (pendingSwaps.length > 0) {
      detailParts.push(
        pendingSwaps.length === 1
          ? `⇄ ${pendingSwaps[0].letter} → ${pendingSwaps[0].newModelName}`
          : `${pendingSwaps.length} swapped`,
      );
    }
    const detail = detailParts.join(' · ');
    const btnText =
      pendingSwaps.length > 0
        ? `↩ Resume & Run Swapped (${detail})`
        : `↩ Resume Last Arena (${detail})`;
    const sourceHint =
      pendingSwaps.length > 0
        ? `Will regenerate ${pendingSwaps.map((s) => `Card ${s.letter}`).join(', ')} with your updated Lineup`
        : info.source === 'storage'
          ? 'Recovered from saved snapshot'
          : info.streamingCount > 0
            ? 'Streams running in background'
            : 'Uncommitted Arena results';

    slot.classList.remove('sna-hidden');
    slot.innerHTML = `
      <div class="sna-resume-banner" data-sna-role="resume-arena-banner">
        <button
          type="button"
          class="sna-btn sna-btn-primary sna-resume-banner-btn"
          data-sna-modal-action="resume-arena"
          data-sna-role="resume-arena-btn"
        >${escapeHtml(btnText)}</button>
        <div class="sna-resume-banner-meta">
          <span class="sna-muted">${escapeHtml(sourceHint)}</span>
          <button
            type="button"
            class="sna-btn sna-btn-xs sna-btn-ghost"
            data-sna-modal-action="discard-saved-arena"
            data-sna-role="discard-saved-arena-btn"
            title="Discard saved Arena results for this chat"
          >🗑 Discard</button>
        </div>
      </div>
    `;
  }

  function renderHeaderButtons() {
    if (!backdropEl) return;
    const updBtn = backdropEl.querySelector('[data-sna-role="modal-update-btn"]');
    if (updBtn) {
      const { isCheckingUpdate } = getState();
      updBtn.disabled = Boolean(isCheckingUpdate);
      updBtn.textContent = isCheckingUpdate ? '⏳ Checking...' : '⬆ Update';
    }
  }

  function renderAll() {
    if (!isOpen) return;
    ensureModal();
    renderHeaderButtons();
    renderResumeBanner();
    renderArenaBar();
    renderTabsAndToggles();
    renderList();
  }

  function open(initialTab = null) {
    ensureModal();
    swapTarget = null;
    if (preSwapLineupCollapsed !== null) {
      lineupCollapsed = preSwapLineupCollapsed;
      preSwapLineupCollapsed = null;
    }
    if (initialTab) activeTab = initialTab;
    isOpen = true;
    backdropEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('curator-modal', () => close());
    renderAll();
  }

  function openForCandidateSwap(target) {
    if (!target || !target.candId) {
      open();
      return;
    }
    ensureModal();
    if (preSwapLineupCollapsed === null) {
      preSwapLineupCollapsed = lineupCollapsed;
    }
    swapTarget = { ...target };
    lineupCollapsed = true;
    presetBuilderOpen = false;
    searchQuery = '';
    const searchInput = backdropEl.querySelector('[data-sna-role="search"]');
    if (searchInput) searchInput.value = '';
    if (activeTab === 'leaderboard' || activeTab === 'hidden') {
      activeTab = 'all';
    }
    isOpen = true;
    backdropEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('curator-modal', () => close());
    renderAll();
    const scrollEl = backdropEl.querySelector('[data-sna-role="modal-scroll"]');
    if (scrollEl) scrollEl.scrollTop = 0;
  }

  function close({ skipSwapCancel = false } = {}) {
    const cancelledSwap = !skipSwapCancel ? swapTarget : null;
    isOpen = false;
    swapTarget = null;
    presetBuilderOpen = false;
    if (preSwapLineupCollapsed !== null) {
      lineupCollapsed = preSwapLineupCollapsed;
      preSwapLineupCollapsed = null;
    }
    sharedOverlayDismiss.remove('curator-modal');
    backdropEl?.classList.add('sna-hidden');
    if (cancelledSwap) {
      onCancelCandidateSwap?.(cancelledSwap);
    }
  }

  return {
    open,
    openForCandidateSwap,
    close,
    render: renderAll,
    isOpen: () => isOpen,
    getSwapTarget: () => swapTarget,
  };
}
