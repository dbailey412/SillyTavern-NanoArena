import { DEFAULT_IMAGE_SUB_PACK, MAX_ARENA_MODELS } from './constants.js';
import {
  filterImageCatalogModels,
  formatImagePriceBadge,
  formatImagePriceUsd,
  snapResolutionForModel,
} from './image-catalog.js';
import {
  STYLE_PRESETS,
  attachGeneratedImagesToChatMessage,
  buildImageScenePrompt,
  discoverCharacterReferenceImages,
  extractOrGetCachedCardVisualSheet,
  getDailyImagesQuotaStatus,
  runParallelImageArena,
} from './image-runner.js';
import { sharedOverlayDismiss } from './overlay-dismiss.js';
import { getFreshContext } from './sequential-greetings.js';
import { saveExtensionSettings } from './settings.js';
import { findLatestAssistantMessage } from './stitch-engine.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const MAX_VISIBLE_MODEL_ROWS = 48;

/**
 * Body-mounted mobile-first NanoGPT Image Studio & 2–4 Model Image Arena sheet
 * (`[data-sna-component="image-sheet"]`, `z-index: 30120`, registered with `sharedOverlayDismiss`).
 * Strictly mounts on `document.body` (NEVER `#chat` or `#sheld`) and keeps prompt/search inputs
 * persistently mounted so typing on mobile Gboard NEVER drops focus!
 */
export function createImageStudioSheetController({
  getState,
  getImageState,
  autoIllustrateCtrl = null,
  usageTracker = null,
  onRefreshImageCatalog = null,
  onFilterHitsUpdated = null,
  onStateChanged = null,
  onToast = null,
  doc = globalThis.document,
}) {
  let backdropEl = null;
  let isOpen = false;
  let tierFilter = 'all'; // 'all' | 'sub' | 'payg'
  let moderationFilter = 'all'; // 'all' | 'uncensored' | 'permissive' | 'strict'
  let refOnlyFilter = false;
  let searchQuery = '';
  let promptDraft = '';
  let lastSheetBackedDraft = '';
  let negativeDraft = '';
  let draftSourceNote = '';
  let isDraftingPrompt = false;
  let isRunning = false;
  let activeRun = null;
  let zoomedSlotId = null;
  let pendingPaygAutoConfirm = null; // { modelId, modelName, priceText }

  function getImgSettings() {
    const { settings } = getState();
    return settings.imageStudio;
  }

  function ensureSheet() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;

    backdropEl = doc.createElement('div');
    backdropEl.className = 'sna-sheet-backdrop sna-hidden';
    backdropEl.setAttribute('data-sna-component', 'image-sheet');
    backdropEl.setAttribute('role', 'dialog');
    backdropEl.setAttribute('aria-modal', 'true');
    backdropEl.setAttribute('aria-label', 'NanoGPT Image Studio and Arena');

    backdropEl.innerHTML = `
      <div class="sna-sheet-shell sna-img-sheet-shell">
        <header class="sna-sheet-header sna-img-header" data-sna-slot="image-header-controls"></header>
        <div class="sna-sheet-body sna-img-sheet-body">
          <div data-sna-slot="image-payg-confirm"></div>

          <section class="sna-img-section sna-img-prompt-section">
            <div class="sna-img-section-head">
              <strong>Scene / Custom Prompt</strong>
              <span class="sna-muted" data-sna-role="image-draft-note"></span>
            </div>
            <textarea
              class="sna-revise-textarea sna-img-prompt-input"
              data-sna-role="image-prompt-input"
              rows="3"
              placeholder="Tap ✨ Draft Prompt or type a custom visual prompt (leave blank to auto-draft from latest scene)…"
            ></textarea>
            <details class="sna-img-neg-details">
              <summary class="sna-muted">Optional Negative Prompt</summary>
              <input
                type="text"
                class="sna-steer-note-input sna-img-neg-input"
                data-sna-role="image-negative-input"
                placeholder="e.g. blurry, watermark, extra fingers, text overlay"
                autocomplete="off"
              />
            </details>
            <div data-sna-slot="image-style-section"></div>
            <div data-sna-slot="image-card-art-section"></div>
            <div data-sna-slot="image-prompt-actions"></div>
          </section>

          <section class="sna-img-section" data-sna-slot="image-results-section"></section>

          <section class="sna-img-section" data-sna-slot="image-size-section"></section>

          <section class="sna-img-section sna-img-catalog-section">
            <div class="sna-img-section-head">
              <strong>Image Models</strong>
              <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-image-action="refresh-catalog">↻ Refresh</button>
            </div>
            <div data-sna-slot="image-filter-section"></div>
            <input
              type="search"
              class="sna-search-input sna-img-search-input"
              data-sna-role="image-model-search"
              placeholder="Search image models (chroma, z-image-turbo, flux, pulid)…"
              autocomplete="off"
            />
            <div data-sna-slot="image-model-picker"></div>
          </section>
        </div>
        <div class="sna-img-zoom-host" data-sna-slot="image-zoom-slot"></div>
      </div>
    `;

    doc.body.appendChild(backdropEl);

    backdropEl.addEventListener('click', async (event) => {
      if (event.target === backdropEl) {
        close();
        return;
      }
      const actionEl = event.target.closest('[data-sna-image-action]');
      if (!actionEl) return;
      event.preventDefault();
      await handleAction(actionEl);
    });

    backdropEl.addEventListener('input', (event) => {
      const target = event.target;
      if (target?.matches?.('[data-sna-role="image-prompt-input"]')) {
        // NEVER rebuild DOM on prompt keystrokes (preserves Android Gboard focus!)
        promptDraft = target.value;
        return;
      }
      if (target?.matches?.('[data-sna-role="image-negative-input"]')) {
        negativeDraft = target.value;
        return;
      }
      if (target?.matches?.('[data-sna-role="image-model-search"]')) {
        searchQuery = target.value;
        renderModelPicker();
      }
    });

    backdropEl.addEventListener('change', (event) => {
      const target = event.target;
      const { context } = getState();
      const imgSettings = getImgSettings();

      if (target?.matches?.('[data-sna-role="image-resolution-select"]')) {
        const modelId = imgSettings.activeModelId;
        const val = String(target.value || '').trim();
        if (modelId && val) {
          imgSettings.selectedResolutions[modelId] = val;
          saveExtensionSettings(context);
          renderSizeSection();
          renderPromptActions();
        }
        return;
      }

      if (target?.matches?.('[data-sna-role="image-use-card-art"]')) {
        imgSettings.useCardArtReference = Boolean(target.checked);
        saveExtensionSettings(context);
        renderCardArtSection();
        return;
      }

      if (target?.matches?.('[data-sna-role="image-auto-attach"]')) {
        imgSettings.autoAttachSingle = Boolean(target.checked);
        saveExtensionSettings(context);
      }
    });

    return backdropEl;
  }

  function resolveSelectedRefUrl(refs) {
    const imgState = getImageState();
    if (!Array.isArray(refs) || refs.length === 0) return '';
    if (
      imgState.selectedRefImageUrl &&
      refs.some((r) => r.url === imgState.selectedRefImageUrl)
    ) {
      return imgState.selectedRefImageUrl;
    }
    imgState.selectedRefImageUrl = refs[0].url;
    return refs[0].url;
  }

  function renderHeader() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-header-controls"]');
    if (!slot) return;
    const imgSettings = getImgSettings();
    const isArena = imgSettings.mode === 'arena';
    const autoOn = Boolean(autoIllustrateCtrl?.isEnabled?.());
    const dailyQuota = getDailyImagesQuotaStatus(usageTracker?.getSummary?.());
    const quotaChip = dailyQuota.known
      ? `<span class="sna-badge ${dailyQuota.exhausted ? 'sna-badge-warn' : 'sna-badge-sub'}" data-sna-role="image-daily-quota">${dailyQuota.remaining}/${dailyQuota.limit ?? '?'} Sub left</span>`
      : '';

    slot.innerHTML = `
      <div class="sna-img-header-left">
        <div class="sna-img-header-title-row">
          <strong>🎨 Image Studio</strong>
          ${quotaChip}
        </div>
        <div class="sna-img-mode-row">
          <button
            type="button"
            class="sna-pill ${!isArena ? 'sna-pill-active' : ''}"
            data-sna-image-action="set-mode"
            data-sna-mode="single"
          >1-Model</button>
          <button
            type="button"
            class="sna-pill ${isArena ? 'sna-pill-active' : ''}"
            data-sna-image-action="set-mode"
            data-sna-mode="arena"
          >⚔️ Image Arena (${imgSettings.arenaModelIds.length})</button>
          <button
            type="button"
            class="sna-pill ${autoOn ? 'sna-pill-accent sna-img-auto-on' : ''}"
            data-sna-image-action="toggle-auto"
            data-sna-role="image-auto-toggle"
          >${autoOn ? 'Auto: ON ●' : 'Auto: OFF'}</button>
        </div>
      </div>
      <button type="button" class="sna-btn sna-btn-icon" data-sna-image-action="close" aria-label="Close Image Studio">✕</button>
    `;
  }

  function renderPaygAutoConfirm() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-payg-confirm"]');
    if (!slot) return;
    if (!pendingPaygAutoConfirm) {
      slot.innerHTML = '';
      return;
    }
    slot.innerHTML = `
      <div class="sna-callout sna-callout-warn sna-img-payg-confirm" data-sna-role="payg-auto-confirm">
        <div>
          <strong>⚠️ Confirm PAYG Auto-Illustrate:</strong>
          <span>${escapeHtml(pendingPaygAutoConfirm.modelName)} bills <strong>${escapeHtml(pendingPaygAutoConfirm.priceText)}</strong> per reply.</span>
        </div>
        <div class="sna-img-payg-confirm-actions">
          <button type="button" class="sna-btn sna-btn-xs sna-btn-primary" data-sna-image-action="confirm-payg-auto">✓ Enable PAYG Auto</button>
          <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-image-action="cancel-payg-auto">Cancel</button>
        </div>
      </div>
    `;
  }

  function renderStyleSection() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-style-section"]');
    if (!slot) return;
    const imgSettings = getImgSettings();
    const curStyle = imgSettings.stylePreset || 'match_card';

    slot.innerHTML = `
      <div class="sna-img-chips-row" role="group" aria-label="Art Style Preset">
        ${Object.values(STYLE_PRESETS)
          .map(
            (st) => `
          <button
            type="button"
            class="sna-pill ${curStyle === st.id ? 'sna-pill-active' : ''}"
            data-sna-image-action="set-style"
            data-sna-style="${escapeHtml(st.id)}"
          >${escapeHtml(st.label)}</button>
        `,
          )
          .join('')}
      </div>
    `;
  }

  function renderCardArtSection() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-card-art-section"]');
    if (!slot) return;
    const { context } = getState();
    const imgSettings = getImgSettings();
    const refs = discoverCharacterReferenceImages(context);
    const selectedUrl = resolveSelectedRefUrl(refs);
    const useRef = imgSettings.useCardArtReference !== false;
    const hasKey = Boolean(usageTracker?.hasApiKey?.());

    const thumbsHtml =
      useRef && refs.length > 0
        ? `
          <div class="sna-img-ref-strip" data-sna-role="card-art-strip">
            ${refs
              .map(
                (ref) => `
              <button
                type="button"
                class="sna-img-ref-thumb ${ref.url === selectedUrl ? 'sna-img-ref-thumb-active' : ''}"
                data-sna-image-action="select-ref"
                data-sna-ref-url="${escapeHtml(ref.url)}"
                title="${escapeHtml(ref.label)}"
              >
                <img src="${escapeHtml(ref.url)}" alt="${escapeHtml(ref.label)}" loading="lazy" />
                <span>${escapeHtml(ref.label)}</span>
              </button>
            `,
              )
              .join('')}
          </div>
          <div class="sna-muted sna-img-ref-hint">
            Text models use cached <strong>$0 Sub Vision</strong> visual sheet; <strong>[📸 Ref]</strong> models send pixels directly${hasKey ? ' (API key ready)' : ' (add key in ⚡ Usage for direct pixel refs)'}.
          </div>
        `
        : useRef
          ? '<div class="sna-muted">No portrait or embedded card art found on active character.</div>'
          : '';

    slot.innerHTML = `
      <div class="sna-img-card-art-box">
        <label class="sna-check-row sna-img-ref-toggle">
          <input type="checkbox" data-sna-role="image-use-card-art" ${useRef ? 'checked' : ''} />
          <span>🖼️ Use Card Art Reference (${refs.length} found)</span>
        </label>
        ${thumbsHtml}
      </div>
    `;
  }

  function renderPromptActions() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-prompt-actions"]');
    if (!slot) return;
    const imgSettings = getImgSettings();
    const { imageCatalogMap } = getImageState();
    const isArena = imgSettings.mode === 'arena';
    const arenaCount = imgSettings.arenaModelIds.length;
    const activeMeta = imageCatalogMap.get(imgSettings.activeModelId);
    const activeSnap = snapResolutionForModel(activeMeta, {
      preferredWireValue: imgSettings.selectedResolutions?.[imgSettings.activeModelId] || null,
      preferredOrientation: imgSettings.preferredOrientation,
    });
    const costHint = isArena
      ? `${arenaCount} model${arenaCount === 1 ? '' : 's'}`
      : activeMeta?.tier === 'payg' && typeof activeSnap?.priceUsd === 'number'
        ? formatImagePriceUsd(activeSnap.priceUsd)
        : '$0 Sub';

    const noteEl = backdropEl?.querySelector?.('[data-sna-role="image-draft-note"]');
    if (noteEl) {
      noteEl.textContent = draftSourceNote;
    }

    slot.innerHTML = `
      <div class="sna-img-actions-row">
        <button
          type="button"
          class="sna-btn sna-btn-sm"
          data-sna-image-action="draft-prompt"
          ${isDraftingPrompt || isRunning ? 'disabled' : ''}
        >${isDraftingPrompt ? '⏳ Drafting…' : '✨ Draft Prompt'}</button>
        ${
          isRunning
            ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-danger sna-img-gen-btn" data-sna-image-action="stop-run">■ Stop</button>`
            : `<button
                type="button"
                class="sna-btn sna-btn-sm sna-btn-primary sna-img-gen-btn"
                data-sna-image-action="run-generate"
                ${isDraftingPrompt || (isArena && arenaCount < 2) ? 'disabled' : ''}
              >${isArena ? `⚔️ Run Image Arena (${arenaCount})` : `🎨 Generate (${escapeHtml(costHint)})`}</button>`
        }
      </div>
      ${
        !isArena
          ? `<label class="sna-check-row sna-img-auto-attach-row">
              <input type="checkbox" data-sna-role="image-auto-attach" ${imgSettings.autoAttachSingle !== false ? 'checked' : ''} />
              <span>Auto-attach 1-Model image as gallery swipe on latest reply</span>
            </label>`
          : ''
      }
    `;
  }

  function renderSizeSection() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-size-section"]');
    if (!slot) return;
    const imgSettings = getImgSettings();
    const { imageCatalogMap } = getImageState();
    const isArena = imgSettings.mode === 'arena';
    const orient = imgSettings.preferredOrientation || 'portrait';

    let detailHtml = '';
    if (!isArena) {
      const meta = imageCatalogMap.get(imgSettings.activeModelId) || {
        id: imgSettings.activeModelId,
        tier: 'sub',
      };
      const snapped = snapResolutionForModel(meta, {
        preferredWireValue: imgSettings.selectedResolutions?.[meta.id] || null,
        preferredOrientation: orient,
      });
      const options = Array.isArray(meta.resolutions) && meta.resolutions.length > 0
        ? meta.resolutions
        : [snapped];

      detailHtml = `
        <div class="sna-img-res-row">
          <label class="sna-muted" for="sna_img_res_select">Resolution (${escapeHtml(meta.name || meta.id)}):</label>
          <select id="sna_img_res_select" class="sna-select-compact sna-img-res-select" data-sna-role="image-resolution-select">
            ${options
              .map((o) => {
                const priceTag =
                  meta.tier === 'sub'
                    ? '$0 Sub'
                    : typeof o.priceUsd === 'number'
                      ? `${formatImagePriceUsd(o.priceUsd)}/img`
                      : 'PAYG';
                return `<option value="${escapeHtml(o.wireValue)}" ${o.wireValue === snapped.wireValue ? 'selected' : ''}>${escapeHtml(o.label)} · ${escapeHtml(priceTag)}</option>`;
              })
              .join('')}
          </select>
        </div>
      `;
    } else {
      const chips = imgSettings.arenaModelIds
        .map((id) => {
          const meta = imageCatalogMap.get(id) || { id, name: id, tier: 'sub' };
          const snap = snapResolutionForModel(meta, { preferredOrientation: orient });
          const badge = formatImagePriceBadge(snap.priceUsd, meta.tier);
          return `
            <span class="sna-slot-chip sna-img-arena-chip">
              <span>${escapeHtml(meta.name || id)}</span>
              <span class="sna-muted">${snap.width}×${snap.height}</span>
              <span class="sna-badge sna-badge-${badge.tone === 'sub' ? 'sub' : badge.tone === 'expensive' ? 'danger' : 'payg'}">${escapeHtml(badge.label)}</span>
              <button type="button" class="sna-img-chip-x" data-sna-image-action="toggle-arena-model" data-sna-model-id="${escapeHtml(id)}" aria-label="Remove ${escapeHtml(meta.name || id)}">×</button>
            </span>
          `;
        })
        .join('');

      detailHtml = `
        <div class="sna-img-arena-bar">
          <div class="sna-img-arena-bar-head">
            <span class="sna-muted">Armed Arena Slots (${imgSettings.arenaModelIds.length}/${MAX_ARENA_MODELS}) — auto-snapped to ${escapeHtml(orient)}:</span>
            <button type="button" class="sna-btn sna-btn-xs sna-btn-active" data-sna-image-action="apply-sub-pack">🟢 Sub 4-Pack ($0)</button>
          </div>
          <div class="sna-arena-slots">${chips || '<span class="sna-muted">Select 2–4 models below or tap 🟢 Sub 4-Pack ($0).</span>'}</div>
        </div>
      `;
    }

    slot.innerHTML = `
      <div class="sna-img-section-head">
        <strong>Orientation &amp; Size</strong>
        <div class="sna-img-orient-row" role="group" aria-label="Orientation">
          ${['portrait', 'square', 'landscape']
            .map(
              (o) => `
            <button
              type="button"
              class="sna-pill ${orient === o ? 'sna-pill-active' : ''}"
              data-sna-image-action="set-orientation"
              data-sna-orientation="${o}"
            >${o === 'portrait' ? '▯ Portrait' : o === 'landscape' ? '▭ Landscape' : '□ Square'}</button>
          `,
            )
            .join('')}
        </div>
      </div>
      ${detailHtml}
    `;
  }

  function renderFilterSection() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-filter-section"]');
    if (!slot) return;
    slot.innerHTML = `
      <div class="sna-img-chips-row">
        <button type="button" class="sna-pill ${tierFilter === 'all' ? 'sna-pill-active' : ''}" data-sna-image-action="set-tier-filter" data-sna-val="all">All</button>
        <button type="button" class="sna-pill ${tierFilter === 'sub' ? 'sna-pill-active' : ''}" data-sna-image-action="set-tier-filter" data-sna-val="sub">🟢 Sub</button>
        <button type="button" class="sna-pill ${tierFilter === 'payg' ? 'sna-pill-active' : ''}" data-sna-image-action="set-tier-filter" data-sna-val="payg">🟡 PAYG</button>
        <button type="button" class="sna-pill ${refOnlyFilter ? 'sna-pill-accent' : ''}" data-sna-image-action="toggle-ref-filter">📸 Ref</button>
      </div>
      <div class="sna-img-chips-row">
        <button type="button" class="sna-pill ${moderationFilter === 'all' ? 'sna-pill-active' : ''}" data-sna-image-action="set-mod-filter" data-sna-val="all">All Filters</button>
        <button type="button" class="sna-pill ${moderationFilter === 'uncensored' ? 'sna-pill-active' : ''}" data-sna-image-action="set-mod-filter" data-sna-val="uncensored">🔓 Uncensored</button>
        <button type="button" class="sna-pill ${moderationFilter === 'permissive' ? 'sna-pill-active' : ''}" data-sna-image-action="set-mod-filter" data-sna-val="permissive">🟠 Permissive</button>
        <button type="button" class="sna-pill ${moderationFilter === 'strict' ? 'sna-pill-active' : ''}" data-sna-image-action="set-mod-filter" data-sna-val="strict">🔒 Strict</button>
      </div>
    `;
  }

  function renderModelPicker() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-model-picker"]');
    if (!slot) return;
    const imgSettings = getImgSettings();
    const { imageCatalogModels, isLoadingImageCatalog, imageCatalogError } = getImageState();
    const isArena = imgSettings.mode === 'arena';

    if (isLoadingImageCatalog && imageCatalogModels.length === 0) {
      slot.innerHTML = '<div class="sna-muted">Loading live NanoGPT image catalog…</div>';
      return;
    }

    const filtered = filterImageCatalogModels(imageCatalogModels, {
      tierFilter,
      moderationFilter,
      refOnly: refOnlyFilter,
      search: searchQuery,
    });

    if (filtered.length === 0) {
      slot.innerHTML = `
        <div class="sna-empty-state">
          ${imageCatalogError ? `Catalog error: ${escapeHtml(imageCatalogError)}` : 'No image models match the current filters.'}
        </div>
      `;
      return;
    }

    const arenaSet = new Set(imgSettings.arenaModelIds);
    const visible = filtered.slice(0, MAX_VISIBLE_MODEL_ROWS);

    slot.innerHTML = `
      <div class="sna-img-model-list" data-sna-role="image-model-list">
        ${visible
          .map((m) => {
            const isActive = m.id === imgSettings.activeModelId;
            const inArena = arenaSet.has(m.id);
            const modClass =
              m.moderationTier === 'uncensored'
                ? 'sna-badge-uncensored'
                : m.moderationTier === 'strict'
                  ? 'sna-badge-strict'
                  : 'sna-badge-permissive';
            const priceClass =
              m.priceBadgeTone === 'sub'
                ? 'sna-badge-sub'
                : m.priceBadgeTone === 'expensive'
                  ? 'sna-badge-danger'
                  : 'sna-badge-payg';
            return `
              <div
                class="sna-img-model-row ${(!isArena && isActive) || (isArena && inArena) ? 'sna-img-model-row-active' : ''}"
                data-sna-image-model-card="${escapeHtml(m.id)}"
              >
                <div class="sna-img-model-info">
                  <div class="sna-img-model-title">
                    <strong>${escapeHtml(m.name)}</strong>
                    <span class="sna-badge ${priceClass}">${escapeHtml(m.priceBadgeLabel)}</span>
                    <span class="sna-badge ${modClass}" data-sna-role="image-mod-badge">${escapeHtml(m.moderationBadge)}</span>
                    ${m.supportsReferenceImage ? `<span class="sna-badge sna-badge-ref" data-sna-role="image-ref-badge">📸 Ref${m.requiresReferenceImage ? ' Req' : ''}</span>` : ''}
                  </div>
                  <div class="sna-model-id">${escapeHtml(m.id)}${m.maxPromptCharacters ? ` · max ${m.maxPromptCharacters} chars` : ''}</div>
                </div>
                <div class="sna-img-model-btn">
                  ${
                    isArena
                      ? `<button
                          type="button"
                          class="sna-btn sna-btn-xs ${inArena ? 'sna-btn-arena-on' : ''}"
                          data-sna-image-action="toggle-arena-model"
                          data-sna-model-id="${escapeHtml(m.id)}"
                        >${inArena ? '✓ In Arena' : '+ Arena'}</button>`
                      : `<button
                          type="button"
                          class="sna-btn sna-btn-xs ${isActive ? 'sna-btn-active' : ''}"
                          data-sna-image-action="select-model"
                          data-sna-model-id="${escapeHtml(m.id)}"
                        >${isActive ? '✓ Active' : 'Use'}</button>`
                  }
                </div>
              </div>
            `;
          })
          .join('')}
        ${
          filtered.length > MAX_VISIBLE_MODEL_ROWS
            ? `<div class="sna-muted sna-list-footer-note">Showing ${MAX_VISIBLE_MODEL_ROWS} of ${filtered.length} models — type to narrow search.</div>`
            : ''
        }
      </div>
    `;
  }

  function renderResultsSection() {
    const slot = backdropEl?.querySelector?.('[data-sna-slot="image-results-section"]');
    if (!slot) return;

    if (!activeRun || !Array.isArray(activeRun.slots) || activeRun.slots.length === 0) {
      slot.classList.add('sna-hidden');
      slot.innerHTML = '';
      return;
    }

    slot.classList.remove('sna-hidden');
    const doneSlots = activeRun.slots.filter((s) => s.status === 'done' && s.result);
    const allAttached = doneSlots.length > 0 && doneSlots.every((s) => s.attached);

    slot.innerHTML = `
      <div class="sna-img-section-head">
        <strong>${activeRun.isArena ? `⚔️ Image Arena Preview (${doneSlots.length}/${activeRun.slots.length})` : '🎨 Generated Preview'}</strong>
        ${
          doneSlots.length >= 2
            ? `<button
                type="button"
                class="sna-btn sna-btn-xs sna-btn-primary"
                data-sna-image-action="attach-all"
                ${allAttached ? 'disabled' : ''}
              >${allAttached ? '✓ All Attached' : `✓ Attach All as Swipes (${doneSlots.length})`}</button>`
            : ''
        }
      </div>
      <div class="sna-img-results-grid ${activeRun.slots.length === 1 ? 'sna-img-results-single' : ''}" data-sna-role="image-results-grid">
        ${activeRun.slots
          .map((s) => {
            const costText =
              s.result?.tier === 'sub'
                ? '$0 Sub'
                : typeof s.result?.billedUsd === 'number'
                  ? formatImagePriceUsd(s.result.billedUsd)
                  : s.tier === 'sub'
                    ? '$0 Sub'
                    : 'PAYG';
            const dims = s.result
              ? `${s.result.width}×${s.result.height}`
              : `${s.resolutionSpec?.width || 1024}×${s.resolutionSpec?.height || 1024}`;

            let bodyHtml = '';
            if (s.status === 'running') {
              bodyHtml = '<div class="sna-img-card-loading">⏳ Generating…</div>';
            } else if (s.status === 'error') {
              bodyHtml = `
                <div class="sna-img-card-error">
                  <div class="sna-callout sna-callout-warn">${escapeHtml(s.error || 'Generation failed')}</div>
                  <button type="button" class="sna-btn sna-btn-xs" data-sna-image-action="retry-slot" data-sna-slot-id="${escapeHtml(s.id)}">🔄 Retry</button>
                </div>
              `;
            } else if (s.result) {
              bodyHtml = `
                <button
                  type="button"
                  class="sna-img-preview-btn"
                  data-sna-image-action="zoom-slot"
                  data-sna-slot-id="${escapeHtml(s.id)}"
                  aria-label="Zoom image from ${escapeHtml(s.modelName)}"
                >
                  <img src="${escapeHtml(s.result.previewSrc)}" alt="${escapeHtml(s.modelName)}" />
                </button>
                <div class="sna-img-card-actions">
                  <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-image-action="retry-slot" data-sna-slot-id="${escapeHtml(s.id)}">🔄 Retry</button>
                  <button
                    type="button"
                    class="sna-btn sna-btn-xs ${s.attached ? 'sna-btn-active' : 'sna-btn-primary'}"
                    data-sna-image-action="attach-slot"
                    data-sna-slot-id="${escapeHtml(s.id)}"
                    ${s.attached ? 'disabled' : ''}
                  >${s.attached ? '✓ Attached' : '✓ Pick'}</button>
                </div>
              `;
            }

            return `
              <div class="sna-img-result-card sna-img-status-${escapeHtml(s.status)}" data-sna-img-slot-id="${escapeHtml(s.id)}">
                <div class="sna-img-result-head">
                  <span class="sna-img-result-title">${escapeHtml(s.modelName)}</span>
                  <div class="sna-img-result-meta">
                    <span class="sna-chip">${escapeHtml(dims)}</span>
                    <span class="sna-chip ${s.tier === 'sub' ? 'sna-chip-cost-sub' : 'sna-chip-cost-payg'}">${escapeHtml(costText)}</span>
                    ${s.result?.usedDirectReference ? '<span class="sna-chip">📸 Ref</span>' : ''}
                  </div>
                </div>
                ${bodyHtml}
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  function renderZoomOverlay() {
    const host = backdropEl?.querySelector?.('[data-sna-slot="image-zoom-slot"]');
    if (!host) return;
    const slot = zoomedSlotId && activeRun ? activeRun.slots.find((s) => s.id === zoomedSlotId) : null;
    if (!slot || !slot.result) {
      host.innerHTML = '';
      sharedOverlayDismiss.remove('image-zoom');
      return;
    }

    sharedOverlayDismiss.push('image-zoom', () => {
      zoomedSlotId = null;
      renderZoomOverlay();
    });

    host.innerHTML = `
      <div class="sna-img-zoom-backdrop" data-sna-role="image-zoom-overlay">
        <div class="sna-img-zoom-bar">
          <strong>${escapeHtml(slot.modelName)} · ${slot.result.width}×${slot.result.height}</strong>
          <div class="sna-img-zoom-actions">
            <button
              type="button"
              class="sna-btn sna-btn-xs ${slot.attached ? 'sna-btn-active' : 'sna-btn-primary'}"
              data-sna-image-action="attach-slot"
              data-sna-slot-id="${escapeHtml(slot.id)}"
              ${slot.attached ? 'disabled' : ''}
            >${slot.attached ? '✓ Attached' : '✓ Pick &amp; Attach'}</button>
            <button type="button" class="sna-btn sna-btn-xs sna-btn-ghost" data-sna-image-action="close-zoom">✕</button>
          </div>
        </div>
        <div class="sna-img-zoom-stage" data-sna-image-action="close-zoom">
          <img src="${escapeHtml(slot.result.previewSrc)}" alt="${escapeHtml(slot.modelName)}" />
        </div>
      </div>
    `;
  }

  function render() {
    if (!isOpen || !backdropEl) return;
    renderHeader();
    renderPaygAutoConfirm();
    renderStyleSection();
    renderCardArtSection();
    renderPromptActions();
    renderResultsSection();
    renderSizeSection();
    renderFilterSection();
    renderModelPicker();
    renderZoomOverlay();
  }

  async function draftScenePromptIntoTextarea() {
    if (isDraftingPrompt) return '';
    isDraftingPrompt = true;
    draftSourceNote = 'Drafting via $0 Sub Helper…';
    renderPromptActions();

    try {
      const { context, catalogModels, settings, openaiMod } = getState();
      const freshCtx = getFreshContext(context);
      const imgSettings = getImgSettings();
      const useCardArt = imgSettings.useCardArtReference !== false;
      const refs = useCardArt ? discoverCharacterReferenceImages(freshCtx) : [];
      const refUrl = useCardArt ? resolveSelectedRefUrl(refs) : '';

      let cardVisualSheet = '';
      if (useCardArt && refUrl) {
        const sheetRes = await extractOrGetCachedCardVisualSheet({
          context: freshCtx,
          refImageUrl: refUrl,
          catalogModels,
          openaiMod,
        });
        cardVisualSheet = sheetRes.sheetText || '';
      }

      const drafted = await buildImageScenePrompt({
        context: freshCtx,
        catalogModels,
        settings,
        openaiMod,
        stylePreset: imgSettings.stylePreset || 'match_card',
        cardVisualSheet,
        useSubHelper: true,
      });

      promptDraft = drafted.prompt;
      lastSheetBackedDraft = cardVisualSheet ? String(drafted.prompt || '').trim() : '';
      draftSourceNote = drafted.usedHelper
        ? '✨ Drafted via $0 Sub Helper'
        : '✨ Drafted from scene locally ($0)';

      const textarea = backdropEl?.querySelector?.('[data-sna-role="image-prompt-input"]');
      if (textarea) {
        textarea.value = promptDraft;
      }
      return drafted.prompt;
    } catch (err) {
      draftSourceNote = `Draft fallback error: ${err?.message || err}`;
      return promptDraft;
    } finally {
      isDraftingPrompt = false;
      renderPromptActions();
    }
  }

  async function launchGeneration() {
    if (isRunning) return;
    const { context, catalogModels, settings, openaiMod } = getState();
    const freshCtx = getFreshContext(context);
    const imgSettings = getImgSettings();
    const { imageCatalogMap } = getImageState();

    const isArena = imgSettings.mode === 'arena';
    const modelIds = isArena
      ? [...imgSettings.arenaModelIds]
      : [imgSettings.activeModelId || 'z-image-turbo'];

    if (isArena && modelIds.length < 2) {
      onToast?.('Select 2–4 models for Image Arena (or tap 🟢 Sub 4-Pack).');
      return;
    }

    // Warn when Sub dailyImages === 0 before spending PAYG unintentionally
    const quota = getDailyImagesQuotaStatus(usageTracker?.getSummary?.());
    if (quota.exhausted && modelIds.some((id) => imageCatalogMap.get(id)?.tier === 'sub')) {
      onToast?.('⚠️ Daily Sub image quota shows 0 remaining — NanoGPT may bill PAYG.');
    }

    // Lock target chat & message right at launch!
    const lockedChatId = freshCtx?.chatId ?? null;
    const chat = Array.isArray(freshCtx?.chat) ? freshCtx.chat : [];
    const latestAssistant = findLatestAssistantMessage(chat, { minSwipes: 1 });
    const lockedMessageIndex = latestAssistant
      ? latestAssistant.index
      : chat.reduce((acc, m, i) => (m && !m.is_system ? i : acc), -1);

    const textarea = backdropEl?.querySelector?.('[data-sna-role="image-prompt-input"]');
    const negInput = backdropEl?.querySelector?.('[data-sna-role="image-negative-input"]');
    let promptText = String(textarea ? textarea.value : promptDraft || '').trim();
    const negText = String(negInput ? negInput.value : negativeDraft || '').trim();

    isRunning = true;
    renderPromptActions();

    try {
      const useCardArt = imgSettings.useCardArtReference !== false;
      const refs = useCardArt ? discoverCharacterReferenceImages(freshCtx) : [];
      const refUrl = useCardArt ? resolveSelectedRefUrl(refs) : '';

      let cardVisualSheet = '';
      if (useCardArt && refUrl) {
        const sheetRes = await extractOrGetCachedCardVisualSheet({
          context: freshCtx,
          refImageUrl: refUrl,
          catalogModels,
          openaiMod,
        });
        cardVisualSheet = sheetRes.sheetText || '';
      }

      let promptAlreadyIncludesCardSheet = Boolean(
        cardVisualSheet && promptText && promptText === lastSheetBackedDraft,
      );

      if (!promptText) {
        const drafted = await buildImageScenePrompt({
          context: freshCtx,
          catalogModels,
          settings,
          openaiMod,
          stylePreset: imgSettings.stylePreset || 'match_card',
          cardVisualSheet,
          useSubHelper: true,
          targetMessageIndex: lockedMessageIndex >= 0 ? lockedMessageIndex : null,
        });
        promptText = drafted.prompt;
        promptDraft = promptText;
        lastSheetBackedDraft = cardVisualSheet ? String(promptText || '').trim() : '';
        promptAlreadyIncludesCardSheet = Boolean(cardVisualSheet);
        draftSourceNote = drafted.usedHelper
          ? '✨ Auto-drafted via $0 Sub Helper'
          : '✨ Auto-drafted from scene ($0)';
        if (textarea) textarea.value = promptText;
      }

      const runState = await runParallelImageArena({
        modelIds,
        imageCatalogMap,
        prompt: promptText,
        negativePrompt: negText,
        preferredOrientation: imgSettings.preferredOrientation || 'portrait',
        selectedResolutions: imgSettings.selectedResolutions || {},
        useCardArtReference: useCardArt,
        refImageUrl: refUrl,
        cardVisualSheet,
        promptAlreadyIncludesCardSheet,
        usageApiKey: usageTracker?.getApiKey?.() || '',
        context: freshCtx,
        targetChatId: lockedChatId,
        targetMessageIndex: lockedMessageIndex >= 0 ? lockedMessageIndex : null,
        onUpdate(updated) {
          activeRun = updated;
          renderResultsSection();
        },
      });
      activeRun = runState;

      // Refresh learned moderation hits if any model refused
      if (runState.slots.some((s) => s.isModerationRefusal)) {
        onFilterHitsUpdated?.();
        renderModelPicker();
      }

      // Record successful images into ⚡ usage tracker
      const succeeded = runState.slots.filter((s) => s.status === 'done' && s.result);
      if (succeeded.length > 0) {
        const totalBilled = succeeded.reduce((sum, s) => sum + (s.result.billedUsd || 0), 0);
        const totalPaygEq = succeeded.reduce((sum, s) => sum + (s.result.paygEquivalentUsd || 0), 0);
        const totalSaved = succeeded.reduce((sum, s) => sum + (s.result.subSavedUsd || 0), 0);
        usageTracker?.recordImageGeneration?.({
          models: succeeded.map((s) => s.modelId),
          imageCount: succeeded.length,
          billedUsd: totalBilled,
          paygEquivalentUsd: totalPaygEq,
          subSavedUsd: totalSaved,
          isArena,
        });
        void usageTracker?.refreshAccountUsage?.({ force: false });

        // Auto-attach 1-Model generation when enabled
        if (!isArena && imgSettings.autoAttachSingle !== false && lockedMessageIndex >= 0) {
          await attachSlots([succeeded[0]]);
        }
      }
    } catch (err) {
      onToast?.(`Image generation error: ${err?.message || err}`);
    } finally {
      isRunning = false;
      renderPromptActions();
      renderResultsSection();
      onStateChanged?.();
    }
  }

  async function attachSlots(slotsToAttach) {
    const valid = slotsToAttach.filter((s) => s && s.status === 'done' && s.result && !s.attached);
    if (valid.length === 0) return;
    const { context } = getState();
    try {
      const res = await attachGeneratedImagesToChatMessage({
        images: valid.map((s) => s.result),
        context: getFreshContext(context),
        targetChatId: activeRun?.targetChatId ?? null,
        targetMessageIndex: activeRun?.targetMessageIndex ?? null,
        doc,
      });
      for (const s of valid) {
        s.attached = true;
      }
      renderResultsSection();
      renderZoomOverlay();
      onToast?.(
        res.attachedCount === 1
          ? '🎨 Attached image as gallery swipe on reply!'
          : `🎨 Attached ${res.attachedCount} images as gallery swipes!`,
      );
    } catch (err) {
      onToast?.(`Attach failed: ${err?.message || err}`);
    }
  }

  async function handleAction(el) {
    const action = el.dataset.snaImageAction;
    const { context } = getState();
    const imgSettings = getImgSettings();
    const imgState = getImageState();

    if (action === 'close') {
      close();
      return;
    }

    if (action === 'close-zoom') {
      zoomedSlotId = null;
      renderZoomOverlay();
      return;
    }

    if (action === 'set-mode') {
      imgSettings.mode = el.dataset.snaMode === 'arena' ? 'arena' : 'single';
      saveExtensionSettings(context);
      render();
      return;
    }

    if (action === 'toggle-auto') {
      if (!autoIllustrateCtrl) return;
      if (autoIllustrateCtrl.isEnabled()) {
        pendingPaygAutoConfirm = null;
        autoIllustrateCtrl.setEnabled(false);
        onToast?.('🎨 Auto-Illustrate turned OFF.');
        render();
        return;
      }
      const res = autoIllustrateCtrl.setEnabled(true);
      if (res.reason === 'payg_confirmation_required') {
        const meta = imgState.imageCatalogMap.get(imgSettings.activeModelId);
        pendingPaygAutoConfirm = {
          modelId: imgSettings.activeModelId,
          modelName: meta?.name || imgSettings.activeModelId,
          priceText:
            typeof res.priceUsd === 'number' ? `${formatImagePriceUsd(res.priceUsd)}/img` : 'PAYG rates',
        };
        renderPaygAutoConfirm();
      } else if (res.enabled) {
        pendingPaygAutoConfirm = null;
        onToast?.('🎨 Auto-Illustrate ON for new replies (1 image per reply).');
        render();
      } else {
        render();
      }
      return;
    }

    if (action === 'confirm-payg-auto') {
      pendingPaygAutoConfirm = null;
      autoIllustrateCtrl?.setEnabled(true, { confirmPayg: true });
      onToast?.('🎨 PAYG Auto-Illustrate enabled for this session.');
      render();
      return;
    }

    if (action === 'cancel-payg-auto') {
      pendingPaygAutoConfirm = null;
      renderPaygAutoConfirm();
      return;
    }

    if (action === 'set-style') {
      const styleId = el.dataset.snaStyle;
      if (styleId && STYLE_PRESETS[styleId]) {
        imgSettings.stylePreset = styleId;
        saveExtensionSettings(context);
        renderStyleSection();
      }
      return;
    }

    if (action === 'select-ref') {
      imgState.selectedRefImageUrl = el.dataset.snaRefUrl || '';
      renderCardArtSection();
      return;
    }

    if (action === 'set-orientation') {
      const orient = el.dataset.snaOrientation;
      if (['portrait', 'square', 'landscape'].includes(orient)) {
        imgSettings.preferredOrientation = orient;
        // Clear explicit wire override for active model so it snaps cleanly to the new orientation
        if (imgSettings.activeModelId && imgSettings.selectedResolutions) {
          delete imgSettings.selectedResolutions[imgSettings.activeModelId];
        }
        saveExtensionSettings(context);
        renderSizeSection();
        renderPromptActions();
      }
      return;
    }

    if (action === 'set-tier-filter') {
      tierFilter = el.dataset.snaVal || 'all';
      renderFilterSection();
      renderModelPicker();
      return;
    }

    if (action === 'set-mod-filter') {
      moderationFilter = el.dataset.snaVal || 'all';
      renderFilterSection();
      renderModelPicker();
      return;
    }

    if (action === 'toggle-ref-filter') {
      refOnlyFilter = !refOnlyFilter;
      renderFilterSection();
      renderModelPicker();
      return;
    }

    if (action === 'select-model') {
      const modelId = el.dataset.snaModelId;
      if (modelId) {
        imgSettings.activeModelId = modelId;
        pendingPaygAutoConfirm = null;
        saveExtensionSettings(context);
        render();
      }
      return;
    }

    if (action === 'toggle-arena-model') {
      const modelId = el.dataset.snaModelId;
      if (!modelId) return;
      const cur = [...imgSettings.arenaModelIds];
      const idx = cur.indexOf(modelId);
      if (idx >= 0) {
        cur.splice(idx, 1);
      } else {
        if (cur.length >= MAX_ARENA_MODELS) {
          onToast?.(`Image Arena holds up to ${MAX_ARENA_MODELS} models.`);
          return;
        }
        cur.push(modelId);
      }
      imgSettings.arenaModelIds = cur;
      saveExtensionSettings(context);
      renderHeader();
      renderSizeSection();
      renderPromptActions();
      renderModelPicker();
      return;
    }

    if (action === 'apply-sub-pack') {
      const subAvailable = imgState.imageCatalogModels
        .filter((m) => m.tier === 'sub')
        .map((m) => m.id);
      const pack = DEFAULT_IMAGE_SUB_PACK.filter(
        (id) => subAvailable.length === 0 || subAvailable.includes(id),
      );
      imgSettings.arenaModelIds =
        pack.length >= 2 ? pack : subAvailable.slice(0, MAX_ARENA_MODELS);
      imgSettings.mode = 'arena';
      saveExtensionSettings(context);
      render();
      onToast?.('🟢 Loaded Sub 4-Pack ($0) into Image Arena!');
      return;
    }

    if (action === 'refresh-catalog') {
      await onRefreshImageCatalog?.(true);
      render();
      return;
    }

    if (action === 'draft-prompt') {
      await draftScenePromptIntoTextarea();
      return;
    }

    if (action === 'run-generate') {
      await launchGeneration();
      return;
    }

    if (action === 'stop-run') {
      activeRun?.abortAll?.();
      isRunning = false;
      renderPromptActions();
      renderResultsSection();
      return;
    }

    if (action === 'retry-slot') {
      const slotId = el.dataset.snaSlotId;
      if (!slotId || !activeRun?.retrySlot) return;
      const retried = await activeRun.retrySlot(slotId);
      if (retried) {
        usageTracker?.recordImageGeneration?.({
          models: [retried.modelId],
          imageCount: 1,
          billedUsd: retried.billedUsd,
          paygEquivalentUsd: retried.paygEquivalentUsd,
          subSavedUsd: retried.subSavedUsd,
          isArena: false,
        });
        void usageTracker?.refreshAccountUsage?.({ force: false });
      }
      onFilterHitsUpdated?.();
      renderResultsSection();
      renderModelPicker();
      return;
    }

    if (action === 'zoom-slot') {
      zoomedSlotId = el.dataset.snaSlotId || null;
      renderZoomOverlay();
      return;
    }

    if (action === 'attach-slot') {
      const slotId = el.dataset.snaSlotId;
      const slotObj = activeRun?.slots?.find((s) => s.id === slotId);
      if (slotObj) {
        await attachSlots([slotObj]);
      }
      return;
    }

    if (action === 'attach-all') {
      if (activeRun?.slots) {
        await attachSlots(activeRun.slots);
      }
    }
  }

  function open() {
    ensureSheet();
    isOpen = true;
    pendingPaygAutoConfirm = null;
    backdropEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('image-sheet', () => close());

    const { imageCatalogModels, isLoadingImageCatalog } = getImageState();
    if (imageCatalogModels.length === 0 && !isLoadingImageCatalog) {
      void onRefreshImageCatalog?.(false).then(() => {
        if (isOpen) render();
      });
    }
    render();
  }

  function close() {
    isOpen = false;
    zoomedSlotId = null;
    sharedOverlayDismiss.remove('image-zoom');
    sharedOverlayDismiss.remove('image-sheet');
    backdropEl?.classList.add('sna-hidden');
  }

  return {
    open,
    close,
    render,
    isOpen: () => isOpen,
  };
}
