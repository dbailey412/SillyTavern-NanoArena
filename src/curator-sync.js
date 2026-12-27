import {
  computeCatalogCounts,
  filterCatalogModels,
  formatContextLength,
} from './catalog.js';
import { saveExtensionSettings } from './settings.js';

/**
 * Resolve the live OpenAI/Chat Completion settings object from either
 * `/scripts/openai.js` or `SillyTavern.getContext().chatCompletionSettings`.
 */
export function getOaiSettings(context, openaiMod) {
  return openaiMod?.oai_settings || context?.chatCompletionSettings || null;
}

/**
 * Check if NanoGPT is currently selected as the active Chat Completion source.
 */
export function isNanoGptSourceActive(context, openaiMod) {
  const oai = getOaiSettings(context, openaiMod);
  const nanoConst = openaiMod?.chat_completion_sources?.NANOGPT || 'nanogpt';
  return oai?.chat_completion_source === nanoConst;
}

/**
 * Merge fetched detailed catalog entries into `openaiMod.model_list` IN PLACE
 * so TauriTavern's `getNanoGptModelTemplate` and `getNanoGptMaxContext` see
 * `context_length` and `pricing` for all Sub + PAYG models.
 */
export function syncOpenAiModelList(openaiMod, catalogModels) {
  if (!openaiMod || !Array.isArray(openaiMod.model_list) || !Array.isArray(catalogModels)) {
    return false;
  }

  const indexById = new Map();
  for (let i = 0; i < openaiMod.model_list.length; i++) {
    const item = openaiMod.model_list[i];
    if (item?.id) indexById.set(item.id, i);
  }

  for (const m of catalogModels) {
    const entry = {
      id: m.id,
      name: m.name,
      context_length: m.context_length,
      max_output_tokens: m.max_output_tokens,
      pricing: m.pricing,
      capabilities: m.capabilities,
      subscription: m.subscription,
      owned_by: m.owned_by,
      category: m.category,
      description: m.description,
    };

    if (indexById.has(m.id)) {
      const idx = indexById.get(m.id);
      openaiMod.model_list[idx] = { ...openaiMod.model_list[idx], ...entry };
    } else {
      indexById.set(m.id, openaiMod.model_list.length);
      openaiMod.model_list.push(entry);
    }
  }

  return true;
}

/**
 * Pure computation for what `nanogpt_payg_override` should be set to.
 * Returns `null` if auto-guard should not change anything.
 */
export function computeAutoPaygOverride({
  modelId,
  catalogMap,
  settings,
  chatCompletionSource,
}) {
  if (!settings?.smartFilters?.autoPaygOverride) return null;
  if (chatCompletionSource && chatCompletionSource !== 'nanogpt') return null;
  if (!modelId || !catalogMap) return null;

  const model = catalogMap.get(modelId);
  if (!model) return null;

  return model.tier === 'payg';
}

/**
 * Apply the Automatic `nanogpt_payg_override` Billing Guard to `oai_settings`
 * and `#nanogpt_payg_override` checkbox.
 */
export function applyAutoPaygGuard({
  modelId,
  catalogMap,
  settings,
  context,
  openaiMod,
  doc = globalThis.document,
}) {
  const oai = getOaiSettings(context, openaiMod);
  if (!oai) return { changed: false, desired: null, model: null };

  const targetModelId = modelId ?? oai.nanogpt_model ?? '';
  const model = catalogMap?.get(targetModelId) || null;
  const desired = computeAutoPaygOverride({
    modelId: targetModelId,
    catalogMap,
    settings,
    chatCompletionSource: oai.chat_completion_source,
  });

  if (desired === null) {
    return { changed: false, desired: null, model };
  }

  const prev = Boolean(oai.nanogpt_payg_override);
  oai.nanogpt_payg_override = desired;
  const changed = prev !== desired;

  const checkbox = doc?.getElementById?.('nanogpt_payg_override');
  if (checkbox) {
    checkbox.checked = desired;
    if (typeof globalThis.jQuery === 'function') {
      try {
        globalThis.jQuery(checkbox).prop('checked', desired);
      } catch {
        // Ignore jQuery errors in minimal DOMs
      }
    }
    if (changed && typeof checkbox.dispatchEvent === 'function') {
      if (checkbox.dataset) checkbox.dataset.snaSyncingPayg = '1';
      try {
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      } catch {
        // Ignore in minimal mock DOMs
      } finally {
        if (checkbox.dataset) delete checkbox.dataset.snaSyncingPayg;
      }
    }
  }

  if (changed) {
    saveExtensionSettings(context);
  }
  return { changed, desired, model };
}

/**
 * Format compact label for native `<option>` elements inside `#model_nanogpt_select`.
 */
export function formatOptionLabel(model) {
  const badge = model.tier === 'sub' ? '[SUB]' : '[PAYG]';
  const ctx = model.contextLabel || formatContextLength(model.context_length);
  const price = model.tier === 'sub' ? 'Included' : model.priceShort;
  const parts = [badge, model.name || model.id];
  if (ctx) parts.push(`(${ctx})`);
  if (price) parts.push(`· ${price}`);
  return parts.join(' ');
}

/**
 * Rebuild `#model_nanogpt_select` options cleanly while preserving the currently
 * selected model so Select2 never drops or blanks out the active selection.
 */
export function rebuildNanoGptSelect({
  selectEl,
  catalogModels,
  catalogMap,
  settings,
  activeModelId,
}) {
  if (!selectEl) return { count: 0 };

  const visibleModels = filterCatalogModels(catalogModels, settings, {
    tierFilter: settings.activeTierFilter,
    selectedModelId: activeModelId,
    alwaysKeepSelected: true,
  });

  // Sort favorites to the top within the dropdown for rapid access
  const favSet = new Set(settings.favorites || []);
  const sorted = [...visibleModels].sort((a, b) => {
    const aFav = favSet.has(a.id) ? 0 : 1;
    const bFav = favSet.has(b.id) ? 0 : 1;
    if (aFav !== bFav) return aFav - bFav;
    if (a.tier !== b.tier) return a.tier === 'sub' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const doc = selectEl.ownerDocument;
  const frag = doc.createDocumentFragment();
  let foundActive = false;

  for (const model of sorted) {
    const opt = doc.createElement('option');
    opt.value = model.id;
    opt.textContent = (favSet.has(model.id) ? '★ ' : '') + formatOptionLabel(model);
    opt.dataset.snaTier = model.tier;
    if (model.id === activeModelId) {
      opt.selected = true;
      foundActive = true;
    }
    frag.appendChild(opt);
  }

  // Always retain the active model even if it isn't in the fetched catalog yet
  if (activeModelId && !foundActive) {
    const known = catalogMap?.get(activeModelId);
    const opt = doc.createElement('option');
    opt.value = activeModelId;
    opt.textContent = known ? formatOptionLabel(known) : activeModelId;
    opt.selected = true;
    frag.insertBefore(opt, frag.firstChild);
  }

  selectEl.innerHTML = '';
  selectEl.appendChild(frag);
  if (activeModelId) {
    selectEl.value = activeModelId;
  }

  // Refresh Select2 visual label without re-firing SillyTavern's settings change listener
  if (typeof globalThis.jQuery === 'function') {
    try {
      const $sel = globalThis.jQuery(selectEl);
      if ($sel.data('select2')) {
        $sel.trigger('change.select2');
      }
    } catch {
      // Safe fallback when Select2 isn't initialized
    }
  }

  return { count: sorted.length };
}

/**
 * Select a NanoGPT model programmatically from the Curator modal or Quick Switcher,
 * syncing `oai_settings`, `#model_nanogpt_select`, Select2, and Auto-PAYG guard.
 */
export function selectNanoGptModel({
  modelId,
  catalogMap,
  settings,
  context,
  openaiMod,
  doc = globalThis.document,
}) {
  if (!modelId) return false;
  const oai = getOaiSettings(context, openaiMod);
  const selectEl = doc?.getElementById?.('model_nanogpt_select');

  if (oai) {
    oai.nanogpt_model = modelId;
  }

  if (selectEl) {
    let hasOption = false;
    for (const opt of selectEl.options) {
      if (opt.value === modelId) {
        hasOption = true;
        break;
      }
    }
    if (!hasOption) {
      const known = catalogMap?.get(modelId);
      const opt = doc.createElement('option');
      opt.value = modelId;
      opt.textContent = known ? formatOptionLabel(known) : modelId;
      selectEl.appendChild(opt);
    }
    selectEl.value = modelId;
    if (typeof globalThis.jQuery === 'function') {
      try {
        const $sel = globalThis.jQuery(selectEl);
        if ($sel.data('select2')) {
          $sel.trigger('change.select2');
        }
      } catch {
        // Ignore
      }
    }
    // Dispatch native change event so SillyTavern / TauriTavern internal listeners sync cleanly
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (typeof openaiMod?.addAndSelectCustomModelForSource === 'function') {
    const source = openaiMod?.chat_completion_sources?.NANOGPT || 'nanogpt';
    openaiMod.addAndSelectCustomModelForSource(source, modelId);
  }

  applyAutoPaygGuard({ modelId, catalogMap, settings, context, openaiMod, doc });
  saveExtensionSettings(context);
  return true;
}

/**
 * Render and keep synchronized the compact Curator Toolbar & Billing Guard badge
 * directly inside `#nanogpt_form` right above `#model_nanogpt_select`.
 */
export function createCuratorToolbarController({
  getState,
  onFilterChange,
  onOpenCurator,
  onRefreshCatalog,
  doc = globalThis.document,
}) {
  let toolbarEl = null;

  function ensureMounted() {
    const form = doc?.getElementById?.('nanogpt_form');
    if (!form) return null;

    const existing = form.querySelector('.sna-curator-toolbar');
    if (existing) {
      toolbarEl = existing;
      return toolbarEl;
    }

    toolbarEl = doc.createElement('div');
    toolbarEl.className = 'sna-curator-toolbar';
    toolbarEl.setAttribute('data-sna-component', 'curator-toolbar');

    const selectEl = form.querySelector('#model_nanogpt_select');
    if (selectEl && selectEl.parentElement) {
      // Insert directly above the select (or its label/wrapper inside #nanogpt_form)
      let anchor = selectEl;
      while (anchor.parentElement && anchor.parentElement !== form) {
        anchor = anchor.parentElement;
      }
      form.insertBefore(toolbarEl, anchor);
    } else {
      form.prepend(toolbarEl);
    }

    toolbarEl.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-sna-action]');
      if (!btn) return;
      event.preventDefault();
      event.stopPropagation();

      const action = btn.dataset.snaAction;
      if (action === 'filter') {
        const tier = btn.dataset.snaTier;
        if (tier) onFilterChange?.(tier);
      } else if (action === 'open-curator') {
        onOpenCurator?.();
      } else if (action === 'refresh') {
        onRefreshCatalog?.();
      }
    });

    return toolbarEl;
  }

  function render() {
    const root = ensureMounted();
    if (!root) return;

    const { catalogModels, catalogMap, settings, context, openaiMod, isLoading, lastError } =
      getState();
    const oai = getOaiSettings(context, openaiMod);
    const activeModelId =
      oai?.nanogpt_model || doc?.getElementById?.('model_nanogpt_select')?.value || '';
    const counts = computeCatalogCounts(catalogModels, settings, activeModelId);
    const activeModel = catalogMap.get(activeModelId);
    const autoGuard = Boolean(settings.smartFilters?.autoPaygOverride);
    const paygChecked = Boolean(
      oai?.nanogpt_payg_override ?? doc?.getElementById?.('nanogpt_payg_override')?.checked,
    );

    let badgeClass = 'sna-billing-badge sna-billing-unknown';
    let badgeText = activeModelId
      ? `Active: ${activeModelId} (not in catalog)`
      : 'Select a NanoGPT model';

    if (activeModel) {
      if (activeModel.tier === 'sub') {
        badgeClass = 'sna-billing-badge sna-billing-sub';
        badgeText = autoGuard
          ? `🟢 SUB — Included in plan, PAYG override OFF`
          : `🟢 SUB — Included in plan (PAYG override ${paygChecked ? 'ON' : 'OFF'})`;
      } else {
        badgeClass = 'sna-billing-badge sna-billing-payg';
        badgeText = autoGuard
          ? `🟡 PAYG — ${activeModel.priceShort}, PAYG override AUTO-ON`
          : `🟡 PAYG — ${activeModel.priceShort} (PAYG override ${paygChecked ? 'ON' : 'OFF'})`;
      }
    } else if (isLoading) {
      badgeText = 'Loading NanoGPT dual catalog…';
    } else if (lastError) {
      badgeText = `Catalog offline (${lastError})`;
    }

    const activeFilter = settings.activeTierFilter || 'all';
    const pills = [
      { id: 'all', label: `All (${counts.all})` },
      { id: 'sub', label: `🟢 Sub (${counts.sub})` },
      { id: 'payg', label: `🟡 PAYG (${counts.payg})` },
      { id: 'favorites', label: `★ Favs (${counts.favorites})` },
    ];

    root.innerHTML = `
      <div class="sna-toolbar-pills" role="tablist" aria-label="NanoGPT tier filter">
        ${pills
          .map(
            (p) => `
          <button
            type="button"
            class="sna-pill ${activeFilter === p.id ? 'sna-pill-active' : ''}"
            data-sna-action="filter"
            data-sna-tier="${p.id}"
            aria-pressed="${activeFilter === p.id ? 'true' : 'false'}"
          >${p.label}</button>
        `,
          )
          .join('')}
        <button
          type="button"
          class="sna-pill sna-pill-accent"
          data-sna-action="open-curator"
          title="Curate models, hide clutter, and configure Parallel Arena"
        >⚙ Curate / Hide</button>
        <button
          type="button"
          class="sna-pill sna-pill-icon"
          data-sna-action="refresh"
          title="Refresh live NanoGPT model catalog"
          ${isLoading ? 'disabled' : ''}
        >${isLoading ? '⏳' : '↻'}</button>
      </div>
      <div class="${badgeClass}" data-sna-role="billing-badge"></div>
    `;

    const badgeEl = root.querySelector('[data-sna-role="billing-badge"]');
    if (badgeEl) badgeEl.textContent = badgeText;
  }

  return {
    ensureMounted,
    render,
  };
}
