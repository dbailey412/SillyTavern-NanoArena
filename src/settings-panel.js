import { computeCatalogCounts } from './catalog.js';
import {
  DEFAULT_REVISE_HELPER_MODEL_ID,
  EXTENSION_VERSION,
  MAX_ARENA_MODELS,
  MIN_ARENA_MODELS,
} from './constants.js';
import {
  DISPLAY_REGEX_INFO_TEXT,
  analyzeLineupPresets,
  getActivePresetName,
  listAvailablePresets,
} from './preset-assembler.js';
import { getSlotReasoningSelectSpec } from './reasoning.js';
import { SAMPLER_PROFILE_META } from './sampler-spice.js';
import {
  addArenaSlot,
  getArenaSlots,
  normalizeSamplerSpiceMode,
  removeArenaSlot,
  saveExtensionSettings,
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

export function createSettingsUiController({
  getState,
  getResumableArena = null,
  onSettingsChanged,
  onOpenCurator,
  onLaunchArena,
  onResumeArena = null,
  onRefreshCatalog,
  onOpenRevise,
  onOpenStitch,
  onOpenGreetings = null,
  onOpenUsage = null,
  onOpenImage = null,
  onSelfUpdate,
  onHealPresetAutoGuard,
  doc = globalThis.document,
}) {
  let settingsPanelEl = null;
  let sendBarBtnEl = null;
  let interceptionBound = false;

  function mountExtensionsSettingsPanel() {
    const container = doc?.getElementById?.('extensions_settings2');
    if (!container) return;

    const existing = container.querySelector('.sna-settings-drawer');
    if (existing) {
      settingsPanelEl = existing;
      renderSettingsPanel();
      return;
    }

    settingsPanelEl = doc.createElement('div');
    settingsPanelEl.className = 'sna-settings-drawer inline-drawer';
    settingsPanelEl.setAttribute('data-sna-component', 'settings-panel');
    settingsPanelEl.innerHTML = `
      <div class="inline-drawer-toggle inline-drawer-header sna-drawer-header">
        <b>⚔️ NanoGPT Curator &amp; Arena v${EXTENSION_VERSION}</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content sna-drawer-content" data-sna-slot="settings-content"></div>
    `;

    container.appendChild(settingsPanelEl);

    // Rely on SillyTavern's native delegated `.inline-drawer-toggle` handler (no conflicting toggle!)

    settingsPanelEl.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-sna-settings-action]');
      if (!btn) return;
      event.preventDefault();
      const action = btn.dataset.snaSettingsAction;
      if (action === 'open-curator') onOpenCurator?.();
      else if (action === 'open-leaderboard') onOpenCurator?.('leaderboard');
      else if (action === 'launch-arena') onLaunchArena?.();
      else if (action === 'resume-arena') onResumeArena?.();
      else if (action === 'refresh-catalog') onRefreshCatalog?.();
      else if (action === 'open-revise') onOpenRevise?.();
      else if (action === 'open-stitch') onOpenStitch?.();
      else if (action === 'open-greetings') onOpenGreetings?.();
      else if (action === 'open-usage') onOpenUsage?.();
      else if (action === 'open-image') onOpenImage?.();
      else if (action === 'self-update') onSelfUpdate?.();
      else if (action === 'heal-preset-auto-guard') onHealPresetAutoGuard?.(true);
      else if (action === 'settings-add-same') {
        const { settings, context, openaiMod } = getState();
        const activePreset = getActivePresetName(context, openaiMod, doc);
        addArenaSlot(settings, {
          modelId: btn.dataset.snaModelId,
          presetName: null,
          activePresetName: activePreset,
          availablePresets: listAvailablePresets(openaiMod, doc),
        });
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderAll();
      } else if (action === 'settings-remove-slot') {
        const { settings, context } = getState();
        removeArenaSlot(settings, btn.dataset.snaSlotId);
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderAll();
      }
    });

    settingsPanelEl.addEventListener('change', (event) => {
      const slotReasoningSel = event.target.closest('[data-sna-settings-slot-reasoning]');
      if (slotReasoningSel) {
        const { settings, context, openaiMod } = getState();
        const activePreset = getActivePresetName(context, openaiMod, doc);
        updateArenaSlotReasoning(
          settings,
          slotReasoningSel.dataset.snaSettingsSlotReasoning,
          slotReasoningSel.value || null,
          activePreset,
        );
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderAll();
        return;
      }

      const slotPresetSel = event.target.closest('[data-sna-settings-slot-preset]');
      if (slotPresetSel) {
        const { settings, context, openaiMod } = getState();
        const activePreset = getActivePresetName(context, openaiMod, doc);
        updateArenaSlotPreset(
          settings,
          slotPresetSel.dataset.snaSettingsSlotPreset,
          slotPresetSel.value || null,
          activePreset,
        );
        saveExtensionSettings(context);
        onSettingsChanged?.();
        renderAll();
        return;
      }

      const input = event.target.closest('[data-sna-setting]');
      if (!input) return;
      const { settings, context } = getState();
      const key = input.dataset.snaSetting;
      if (input.type === 'checkbox') {
        if (key in settings.smartFilters) {
          settings.smartFilters[key] = Boolean(input.checked);
        } else {
          settings[key] = Boolean(input.checked);
        }
      } else {
        const val = String(input.value || '').trim();
        if (key === 'reviseModelMode') {
          settings.reviseModelMode = val === 'active' ? 'active' : 'sub_helper';
        } else if (key === 'reviseHelperModelId' && val) {
          settings.reviseHelperModelId = val;
        } else if (key === 'samplerSpiceMode') {
          settings.samplerSpiceMode = normalizeSamplerSpiceMode(val);
        } else if (key === 'expandPov' && ['1st', '2nd', '3rd'].includes(val)) {
          settings.expandPov = val;
        }
      }
      saveExtensionSettings(context);
      onSettingsChanged?.();
      renderAll();
    });

    renderSettingsPanel();
  }

  function renderSettingsPanel() {
    if (!settingsPanelEl) return;
    const slot = settingsPanelEl.querySelector('[data-sna-slot="settings-content"]');
    if (!slot) return;

    const { catalogModels, catalogMap, settings, context, openaiMod, isCheckingUpdate } = getState();
    const counts = computeCatalogCounts(catalogModels, settings);
    const activePreset = getActivePresetName(context, openaiMod, doc);
    const availablePresets = listAvailablePresets(openaiMod, doc);
    const slots = getArenaSlots(settings, activePreset);
    const lineupCount = slots.length;
    const analysis = analyzeLineupPresets(slots, activePreset);
    const subModels = (catalogModels || []).filter((m) => m.tier === 'sub' && !m.isNonRpUtility);
    const helperId = settings.reviseHelperModelId || DEFAULT_REVISE_HELPER_MODEL_ID;
    const resumable = typeof getResumableArena === 'function' ? getResumableArena() : null;
    const curSpice = normalizeSamplerSpiceMode(settings.samplerSpiceMode);
    const activeLabel = activePreset
      ? `★ Use Active Preset (${activePreset})`
      : '★ Use Active Preset';

    const slotsHtml =
      slots.length > 0
        ? `
        <div class="sna-settings-slots-box">
          <div class="sna-muted">Armed Arena Slots (${slots.length}/${MAX_ARENA_MODELS}):</div>
          ${slots
            .map((s, idx) => {
              const meta = catalogMap.get(s.modelId);
              const profileInfo = s.samplerProfile ? SAMPLER_PROFILE_META[s.samplerProfile] : null;
              const profileBadge = profileInfo
                ? `<span class="sna-badge sna-badge-sampler-profile">${escapeHtml(profileInfo.badge)}</span>`
                : '';
              const warn = analysis.slotWarnings.get(s.id);
              const opts = [
                `<option value="" ${!s.presetName ? 'selected' : ''}>${escapeHtml(activeLabel)}</option>`,
                ...availablePresets.map(
                  (pName) =>
                    `<option value="${escapeHtml(pName)}" ${s.presetName === pName ? 'selected' : ''}>${escapeHtml(pName)}</option>`,
                ),
              ].join('');
              const rSpec = getSlotReasoningSelectSpec(meta, s.modelId, s.reasoningEffort);
              const reasoningControlHtml = rSpec.showSelect
                ? `<select class="sna-select-compact sna-slot-reasoning-select" data-sna-settings-slot-reasoning="${escapeHtml(s.id)}" aria-label="Reasoning for Slot ${idx + 1}">${rSpec.options
                    .map(
                      (o) =>
                        `<option value="${escapeHtml(o.value)}" ${o.value === rSpec.selectedValue ? 'selected' : ''}>${escapeHtml(o.label)}</option>`,
                    )
                    .join('')}</select>`
                : rSpec.lockedBadgeOnly
                  ? `<span class="sna-badge sna-badge-reasoning-req">${escapeHtml(rSpec.lockedLabel)}</span>`
                  : '';
              return `
                <div class="sna-slot-row sna-slot-row-compact">
                  <div class="sna-slot-row-info">
                    <span class="sna-slot-num">#${idx + 1}</span>
                    <span class="sna-slot-model-name">${escapeHtml(meta?.name || s.modelId)}</span>
                    ${profileBadge}
                    ${warn ? `<span class="sna-badge sna-badge-warn" title="${escapeHtml(warn.message)}">⚠️</span>` : ''}
                  </div>
                  <div class="sna-slot-row-controls">
                    <select class="sna-select-compact" data-sna-settings-slot-preset="${escapeHtml(s.id)}">${opts}</select>
                    ${reasoningControlHtml}
                    ${
                      slots.length < MAX_ARENA_MODELS
                        ? `<button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-settings-action="settings-add-same" data-sna-model-id="${escapeHtml(s.modelId)}" title="Add same model to compare presets">+ Same</button>`
                        : ''
                    }
                    <button type="button" class="sna-slot-x" data-sna-settings-action="settings-remove-slot" data-sna-slot-id="${escapeHtml(s.id)}" aria-label="Remove slot">×</button>
                  </div>
                </div>
              `;
            })
            .join('')}
          ${analysis.companionWarnings
            .map(
              (w) =>
                `<div class="sna-callout sna-callout-warn">${escapeHtml(w.message)}</div>`,
            )
            .join('')}
          ${
            analysis.showDisplayRegexInfo
              ? `<div class="sna-callout sna-callout-info">ℹ️ ${escapeHtml(DISPLAY_REGEX_INFO_TEXT)}</div>`
              : ''
          }
        </div>
      `
        : '';

    slot.innerHTML = `
      <div class="sna-settings-summary">
        Catalog: <strong>${counts.total}</strong> models
        (🟢 ${counts.totalSub} Sub · 🟡 ${counts.totalPayg} PAYG) ·
        Arena armed: <strong>${lineupCount}</strong>
      </div>

      <div class="sna-settings-actions">
        <button type="button" class="sna-btn sna-btn-primary" data-sna-settings-action="open-curator">⚙ Open Curator &amp; Lineup</button>
        ${
          resumable?.hasResumable
            ? `<button type="button" class="sna-btn sna-btn-accent" data-sna-settings-action="resume-arena">↩ Resume Last Arena (${resumable.readyCount} ready)</button>`
            : ''
        }
        <button type="button" class="sna-btn" data-sna-settings-action="launch-arena" ${lineupCount < MIN_ARENA_MODELS ? 'disabled' : ''}>⚔️ Run Parallel Arena</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="open-revise">✏️ Revise Last</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="open-stitch">🧬 Stitch Swipes</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="open-greetings">📖 Scenes</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="open-usage">⚡ Usage &amp; Quota</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="open-image">🎨 Image Studio</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="open-leaderboard">🏆 Leaderboard</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="refresh-catalog">↻ Refresh</button>
      </div>

      ${slotsHtml}

      <div class="sna-settings-checks">
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="autoPaygOverride" ${settings.smartFilters.autoPaygOverride ? 'checked' : ''} />
          <span>Auto-toggle NanoGPT PAYG override (OFF for Sub, ON for PAYG)</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="hideDatedDuplicates" ${settings.smartFilters.hideDatedDuplicates ? 'checked' : ''} />
          <span>Hide dated model snapshots when canonical/newer alias exists</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="hideNonRpUtility" ${settings.smartFilters.hideNonRpUtility ? 'checked' : ''} />
          <span>Hide coding, OCR, embedding, audio &amp; guardrail utility models</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="showSendBarButton" ${settings.showSendBarButton ? 'checked' : ''} />
          <span>Show compact ⚔️ Arena button in chat send bar</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="showSteeringBar" ${settings.showSteeringBar ? 'checked' : ''} />
          <span>Show compact Composer Steering Bar (Usage, Img, Note, Regen, Expand, Revise)</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="showUsagePill" ${settings.showUsagePill !== false ? 'checked' : ''} />
          <span>Show compact ⚡ Usage &amp; Quota pill in Steering Bar</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="showImagePill" ${settings.showImagePill !== false ? 'checked' : ''} />
          <span>Show compact 🎨 Img pill in Steering Bar</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="showSilentSendPill" ${settings.showSilentSendPill === true ? 'checked' : ''} />
          <span>Show ✈️ Silent send pill in Steering Bar</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="armedArenaMode" ${settings.armedArenaMode ? 'checked' : ''} />
          <span>Armed Arena Mode (normal Send button runs Parallel Arena)</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="blindMode" ${settings.blindMode ? 'checked' : ''} />
          <span>Blind Taste-Test Mode (hide model &amp; preset names until picked or revealed)</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="autoAdoptWinningPreset" ${settings.autoAdoptWinningPreset !== false ? 'checked' : ''} />
          <span>Switch active TauriTavern preset to Arena winner automatically</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="autoHealPresetAutoGuard" ${settings.autoHealPresetAutoGuard !== false ? 'checked' : ''} />
          <span>Auto-repair Preset-Auto-Guard Git link on startup (fixes 'Update all')</span>
        </label>
      </div>

      <div class="sna-settings-helper-box">
        <div class="sna-settings-helper-row">
          <label class="sna-muted" for="sna_settings_spice_mode">🎲 Sampler Spice:</label>
          <select id="sna_settings_spice_mode" class="sna-select-compact" data-sna-setting="samplerSpiceMode">
            <option value="off" ${curSpice === 'off' ? 'selected' : ''}>Off (exact preset samplers)</option>
            <option value="subtle" ${curSpice === 'subtle' ? 'selected' : ''}>Subtle (±10% coupled)</option>
            <option value="wildcard" ${curSpice === 'wildcard' ? 'selected' : ''}>Wildcard (Coupled Safe-Band)</option>
          </select>
        </div>
        <div class="sna-settings-helper-row">
          <label class="sna-muted" for="sna_settings_expand_pov">Expand Outline POV:</label>
          <select id="sna_settings_expand_pov" class="sna-select-compact" data-sna-setting="expandPov">
            <option value="1st" ${(settings.expandPov || '1st') === '1st' ? 'selected' : ''}>1st Person ("I")</option>
            <option value="2nd" ${settings.expandPov === '2nd' ? 'selected' : ''}>2nd Person ("you")</option>
            <option value="3rd" ${settings.expandPov === '3rd' ? 'selected' : ''}>3rd Person (Character Name)</option>
          </select>
        </div>
        <div class="sna-settings-helper-row">
          <label class="sna-muted" for="sna_settings_revise_mode">Revise / Expand Model:</label>
          <select id="sna_settings_revise_mode" class="sna-select-compact" data-sna-setting="reviseModelMode">
            <option value="sub_helper" ${settings.reviseModelMode === 'sub_helper' ? 'selected' : ''}>🟢 Sub Helper ($0 PAYG off)</option>
            <option value="active" ${settings.reviseModelMode === 'active' ? 'selected' : ''}>Active Chat Model</option>
          </select>
        </div>
        <div class="sna-settings-helper-row">
          <label class="sna-muted" for="sna_settings_helper_model">Sub Helper Model ID:</label>
          <input
            id="sna_settings_helper_model"
            type="text"
            class="sna-search-input sna-settings-helper-input"
            list="sna_settings_sub_datalist"
            data-sna-setting="reviseHelperModelId"
            value="${escapeHtml(helperId)}"
          />
          <datalist id="sna_settings_sub_datalist">
            ${subModels.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join('')}
          </datalist>
        </div>
        <div class="sna-settings-update-row">
          <button
            type="button"
            class="sna-btn sna-btn-sm sna-btn-accent"
            data-sna-settings-action="self-update"
            ${isCheckingUpdate ? 'disabled' : ''}
          >${isCheckingUpdate ? '⏳ Checking...' : '⬆ Check for NanoArena Update'}</button>
          <span class="sna-version-badge">v${EXTENSION_VERSION}</span>
          <button
            type="button"
            class="sna-btn sna-btn-sm sna-btn-ghost"
            data-sna-settings-action="heal-preset-auto-guard"
          >🔧 Repair Preset-Auto-Guard Git Link</button>
          <span class="sna-muted">${settings.presetAutoGuardGitHealed ? 'Git linked' : 'Pending check'}</span>
        </div>
      </div>
    `;
  }

  function mountExtensionsMenuItem() {
    const menu = doc?.getElementById?.('extensionsMenu');
    if (!menu) return;

    const items = [
      {
        comp: 'menu-item',
        label: '⚔️ Parallel Arena / NanoGPT Curator',
        handler: () => onOpenCurator?.(),
      },
      {
        comp: 'menu-item-revise',
        label: '✏️ Revise Last Reply',
        handler: () => onOpenRevise?.(),
      },
      {
        comp: 'menu-item-stitch',
        label: '🧬 Stitch Latest Swipes',
        handler: () => onOpenStitch?.(),
      },
      {
        comp: 'menu-item-greetings',
        label: '📖 Sequential Greetings / Scenes',
        handler: () => onOpenGreetings?.(),
      },
      {
        comp: 'menu-item-usage',
        label: '⚡ NanoGPT Usage & Quota',
        handler: () => onOpenUsage?.(),
      },
      {
        comp: 'menu-item-image',
        label: '🎨 NanoGPT Image Studio & Arena',
        handler: () => onOpenImage?.(),
      },
    ];

    for (const item of items) {
      if (menu.querySelector(`[data-sna-component="${item.comp}"]`)) continue;
      const el = doc.createElement('div');
      el.className = 'list-group-item flex-container flexGap5 interactable sna-menu-item';
      el.setAttribute('data-sna-component', item.comp);
      el.setAttribute('role', 'menuitem');
      el.setAttribute('tabindex', '0');
      el.innerHTML = `<span>${item.label}</span>`;
      const activate = (event) => {
        event.preventDefault();
        if (typeof globalThis.jQuery === 'function') {
          try {
            globalThis.jQuery(menu).hide();
          } catch {
            // Ignore
          }
        }
        item.handler();
      };
      el.addEventListener('click', activate);
      el.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          activate(event);
        }
      });
      menu.appendChild(el);
    }
  }

  function mountSendBarButton() {
    const { settings } = getState();
    const host =
      doc?.getElementById?.('rightSendForm') || doc?.getElementById?.('leftSendForm');
    if (!host) return;

    if (!settings.showSendBarButton) {
      if (sendBarBtnEl && sendBarBtnEl.isConnected) {
        sendBarBtnEl.remove();
      }
      return;
    }

    if (!sendBarBtnEl || !sendBarBtnEl.isConnected) {
      sendBarBtnEl = doc.createElement('button');
      sendBarBtnEl.type = 'button';
      sendBarBtnEl.className = 'sna-sendbar-btn';
      sendBarBtnEl.setAttribute('data-sna-component', 'sendbar-arena-btn');
      sendBarBtnEl.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenCurator?.();
      });

      const sendBtn = host.querySelector('#send_but');
      if (sendBtn) {
        host.insertBefore(sendBarBtnEl, sendBtn);
      } else {
        host.appendChild(sendBarBtnEl);
      }
    }

    const lineupCount = settings.arenaModels?.length || 0;
    const resumable = typeof getResumableArena === 'function' ? getResumableArena() : null;
    const hasResume = Boolean(resumable?.hasResumable);
    sendBarBtnEl.classList.toggle('sna-sendbar-armed', Boolean(settings.armedArenaMode));
    sendBarBtnEl.classList.toggle('sna-sendbar-has-resume', hasResume);
    sendBarBtnEl.title = hasResume
      ? `Open NanoGPT Curator (${resumable.readyCount} Arena results ready to resume)`
      : lineupCount >= MIN_ARENA_MODELS
        ? `Open NanoGPT Curator & Arena Lineup (${lineupCount} armed)${settings.armedArenaMode ? ' [Send Armed]' : ''}`
        : 'Open NanoGPT Curator & Parallel Arena';
    sendBarBtnEl.textContent = lineupCount >= MIN_ARENA_MODELS ? `⚔️${lineupCount}` : '⚔️';
  }

  /**
   * Capture-phase interception for Armed Arena Mode: when `armedArenaMode` is ON
   * and at least 2 Arena models are configured, tapping `#send_but` or pressing
   * Enter in `#send_textarea` runs Parallel Arena instead of single-model send.
   */
  function bindArmedSendInterception() {
    if (interceptionBound || !doc) return;
    interceptionBound = true;

    doc.addEventListener(
      'click',
      (event) => {
        const sendBtn = event.target?.closest?.('#send_but');
        if (!sendBtn) return;
        const { settings } = getState();
        if (!settings.armedArenaMode || (settings.arenaModels?.length || 0) < MIN_ARENA_MODELS) {
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        onLaunchArena?.();
      },
      true,
    );

    doc.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey) return;
        if (event.isComposing || event.keyCode === 229) return;
        if (event.target?.id !== 'send_textarea') return;
        const { settings, context } = getState();
        if (context?.powerUserSettings?.send_on_enter === false) return;
        // On mobile touch keyboards (coarse pointer), Enter inserts a newline; only #send_but sends!
        if (
          typeof globalThis.matchMedia === 'function' &&
          globalThis.matchMedia('(pointer: coarse)').matches
        ) {
          return;
        }
        if (!settings.armedArenaMode || (settings.arenaModels?.length || 0) < MIN_ARENA_MODELS) {
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        onLaunchArena?.();
      },
      true,
    );
  }

  function renderAll() {
    mountExtensionsSettingsPanel();
    mountExtensionsMenuItem();
    mountSendBarButton();
    bindArmedSendInterception();
  }

  return {
    render: renderAll,
  };
}
