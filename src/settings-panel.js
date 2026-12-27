import { computeCatalogCounts } from './catalog.js';
import { MIN_ARENA_MODELS } from './constants.js';
import { saveExtensionSettings } from './settings.js';

export function createSettingsUiController({
  getState,
  onSettingsChanged,
  onOpenCurator,
  onLaunchArena,
  onRefreshCatalog,
  doc = globalThis.document,
}) {
  let settingsPanelEl = null;
  let menuItemEl = null;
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
        <b>⚔️ NanoGPT Curator &amp; Arena</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content sna-drawer-content" data-sna-slot="settings-content"></div>
    `;

    container.appendChild(settingsPanelEl);

    settingsPanelEl.querySelector('.sna-drawer-header')?.addEventListener('click', () => {
      settingsPanelEl.classList.toggle('sna-drawer-collapsed');
    });

    settingsPanelEl.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-sna-settings-action]');
      if (!btn) return;
      event.preventDefault();
      const action = btn.dataset.snaSettingsAction;
      if (action === 'open-curator') onOpenCurator?.();
      else if (action === 'open-leaderboard') onOpenCurator?.('leaderboard');
      else if (action === 'launch-arena') onLaunchArena?.();
      else if (action === 'refresh-catalog') onRefreshCatalog?.();
    });

    settingsPanelEl.addEventListener('change', (event) => {
      const input = event.target.closest('input[data-sna-setting]');
      if (!input) return;
      const { settings, context } = getState();
      const key = input.dataset.snaSetting;
      if (key in settings.smartFilters) {
        settings.smartFilters[key] = Boolean(input.checked);
      } else {
        settings[key] = Boolean(input.checked);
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

    const { catalogModels, settings } = getState();
    const counts = computeCatalogCounts(catalogModels, settings);
    const lineupCount = settings.arenaModels?.length || 0;

    slot.innerHTML = `
      <div class="sna-settings-summary">
        Catalog: <strong>${counts.total}</strong> models
        (🟢 ${counts.totalSub} Sub · 🟡 ${counts.totalPayg} PAYG) ·
        Arena armed: <strong>${lineupCount}</strong>
      </div>

      <div class="sna-settings-actions">
        <button type="button" class="sna-btn sna-btn-primary" data-sna-settings-action="open-curator">⚙ Open Curator &amp; Lineup</button>
        <button type="button" class="sna-btn" data-sna-settings-action="launch-arena" ${lineupCount < MIN_ARENA_MODELS ? 'disabled' : ''}>⚔️ Run Parallel Arena</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="open-leaderboard">🏆 Leaderboard</button>
        <button type="button" class="sna-btn sna-btn-ghost" data-sna-settings-action="refresh-catalog">↻ Refresh</button>
      </div>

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
          <input type="checkbox" data-sna-setting="armedArenaMode" ${settings.armedArenaMode ? 'checked' : ''} />
          <span>Armed Arena Mode (normal Send button runs Parallel Arena)</span>
        </label>
        <label class="sna-check-row">
          <input type="checkbox" data-sna-setting="blindMode" ${settings.blindMode ? 'checked' : ''} />
          <span>Blind Taste-Test Mode (hide model names until picked or revealed)</span>
        </label>
      </div>
    `;
  }

  function mountExtensionsMenuItem() {
    const menu = doc?.getElementById?.('extensionsMenu');
    if (!menu) return;
    if (menu.querySelector('[data-sna-component="menu-item"]')) return;

    menuItemEl = doc.createElement('div');
    menuItemEl.className = 'list-group-item flex-container flexGap5 interactable sna-menu-item';
    menuItemEl.setAttribute('data-sna-component', 'menu-item');
    menuItemEl.setAttribute('tabindex', '0');
    menuItemEl.innerHTML = `<span>⚔️ Parallel Arena / NanoGPT Curator</span>`;
    menuItemEl.addEventListener('click', (event) => {
      event.preventDefault();
      onOpenCurator?.();
    });
    menu.appendChild(menuItemEl);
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
        const { settings: cur } = getState();
        if ((cur.arenaModels?.length || 0) >= MIN_ARENA_MODELS) {
          onLaunchArena?.();
        } else {
          onOpenCurator?.();
        }
      });

      const sendBtn = host.querySelector('#send_but');
      if (sendBtn) {
        host.insertBefore(sendBarBtnEl, sendBtn);
      } else {
        host.appendChild(sendBarBtnEl);
      }
    }

    const lineupCount = settings.arenaModels?.length || 0;
    sendBarBtnEl.classList.toggle('sna-sendbar-armed', Boolean(settings.armedArenaMode));
    sendBarBtnEl.title =
      lineupCount >= MIN_ARENA_MODELS
        ? `Run Parallel Arena (${lineupCount} models)${settings.armedArenaMode ? ' [Armed]' : ''}`
        : 'Configure NanoGPT Curator & Parallel Arena';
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
        if (event.target?.id !== 'send_textarea') return;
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
