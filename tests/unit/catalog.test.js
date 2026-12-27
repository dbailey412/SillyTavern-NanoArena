import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeCatalogCounts,
  fetchNanoGptCatalog,
  filterCatalogModels,
  formatContextLength,
  formatModelPricing,
  mergeNanoGptCatalogs,
} from '../../src/catalog.js';
import {
  applyAutoPaygGuard,
  computeAutoPaygOverride,
  syncOpenAiModelList,
} from '../../src/curator-sync.js';
import { normalizeSettings } from '../../src/settings.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('Live NanoGPT API schema & dual-catalog parsing verification', async () => {
  const storage = createMemoryStorage();
  const result = await fetchNanoGptCatalog({ forceRefresh: true, storage });

  assert.equal(result.fromCache, false);
  assert.equal(result.error, null);
  assert.ok(result.models.length >= 500, `Expected >= 500 merged models, got ${result.models.length}`);

  const subModels = result.models.filter((m) => m.tier === 'sub');
  const paygModels = result.models.filter((m) => m.tier === 'payg');
  assert.ok(subModels.length >= 200, `Expected >= 200 sub models, got ${subModels.length}`);
  assert.ok(paygModels.length >= 200, `Expected >= 200 payg models, got ${paygModels.length}`);

  // No NaN or undefined pricing strings on any model
  for (const m of result.models) {
    assert.ok(m.priceShort && !m.priceShort.includes('NaN') && !m.priceShort.includes('undefined'),
      `Bad priceShort for ${m.id}: ${m.priceShort}`);
  }

  // Verify special real-world models from live catalog
  const byId = new Map(result.models.map((m) => [m.id, m]));
  if (byId.has('fastgpt')) {
    assert.match(byId.get('fastgpt').priceShort, /\/ req$/);
  }
  if (byId.has('qwen/qwen3.5-omni-flash')) {
    assert.equal(byId.get('qwen/qwen3.5-omni-flash').priceShort, 'Varies by modality');
  }
  if (byId.has('Gemma-4-31B-AssGuard')) {
    assert.equal(
      byId.get('Gemma-4-31B-AssGuard').isNonRpUtility,
      false,
      'Community RP finetune Gemma-4-31B-AssGuard must not be false-positived as utility',
    );
  }
  if (byId.has('qwen/qwen3-coder')) {
    assert.equal(byId.get('qwen/qwen3-coder').isNonRpUtility, true);
  }
  if (byId.has('openai/gpt-4o') && byId.has('openai/gpt-4o-2024-11-20')) {
    assert.equal(byId.get('openai/gpt-4o').isDatedDuplicate, false);
    assert.equal(byId.get('openai/gpt-4o-2024-11-20').isDatedDuplicate, true);
  }

  // Subsequent fetch uses fresh cache without calling network
  let networkCalls = 0;
  const cachedResult = await fetchNanoGptCatalog({
    forceRefresh: false,
    storage,
    fetchImpl: async () => {
      networkCalls += 1;
      throw new Error('Should not hit network while cache is fresh');
    },
  });
  assert.equal(cachedResult.fromCache, true);
  assert.equal(networkCalls, 0);
  assert.equal(cachedResult.models.length, result.models.length);
});

test('Catalog merging classifies sub, subOnly, and payg + smart filters accurately', () => {
  const subJson = {
    data: [
      { id: 'deepseek/deepseek-v4-flash', owned_by: 'deepseek' },
      { id: 'sub-only/classic-rp-12b', owned_by: 'community' },
    ],
  };
  const detailedJson = {
    data: [
      {
        id: 'deepseek/deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        context_length: 262144,
        pricing: { prompt: 0.1, completion: 0.4, currency: 'USD', unit: 'per_million_tokens' },
        subscription: { included: true },
      },
      {
        id: 'deepseek/deepseek-v4-flash-0731',
        name: 'DeepSeek V4 Flash 0731',
        context_length: 262144,
        pricing: { prompt: 0.1, completion: 0.4, currency: 'USD', unit: 'per_million_tokens' },
        subscription: { included: false },
      },
      {
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        context_length: 200000,
        pricing: { prompt: 3, completion: 15, currency: 'USD', unit: 'per_million_tokens' },
        subscription: { included: false },
      },
      {
        id: 'anthropic/claude-sonnet-4-20250514',
        name: 'Claude Sonnet 4 (20250514)',
        context_length: 200000,
        pricing: { prompt: 3, completion: 15, currency: 'USD', unit: 'per_million_tokens' },
        subscription: { included: false },
      },
      {
        id: 'qwen/qwen3-coder',
        name: 'Qwen3 Coder',
        context_length: 131072,
        pricing: { prompt: 0.2, completion: 0.8, currency: 'USD', unit: 'per_million_tokens' },
        subscription: { included: false },
      },
      {
        id: 'lightonai/LightOnOCR-2-1B',
        name: 'LightOnOCR 2 1B',
        context_length: 32768,
        pricing: { prompt: 0.17850000000000002, completion: 0.34650000000000003, currency: 'USD', unit: 'per_million_tokens' },
        subscription: { included: false },
      },
    ],
  };

  const models = mergeNanoGptCatalogs(subJson, detailedJson);
  const byId = new Map(models.map((m) => [m.id, m]));

  assert.equal(models.length, 7);
  assert.equal(byId.get('deepseek/deepseek-v4-flash').tier, 'sub');
  assert.equal(byId.get('deepseek/deepseek-v4-flash').priceShort, 'SUB · Included');
  assert.equal(byId.get('sub-only/classic-rp-12b').tier, 'sub');
  assert.equal(byId.get('anthropic/claude-sonnet-4').tier, 'payg');
  assert.equal(byId.get('anthropic/claude-sonnet-4').priceShort, '$3.00 / $15.00 per 1M');
  assert.equal(byId.get('lightonai/LightOnOCR-2-1B').priceShort, '$0.18 / $0.35 per 1M');

  assert.equal(byId.get('deepseek/deepseek-v4-flash-0731').isDatedDuplicate, true);
  assert.equal(byId.get('anthropic/claude-sonnet-4-20250514').isDatedDuplicate, true);
  assert.equal(byId.get('qwen/qwen3-coder').isNonRpUtility, true);
  assert.equal(byId.get('lightonai/LightOnOCR-2-1B').isNonRpUtility, true);

  const settings = normalizeSettings({
    favorites: ['anthropic/claude-sonnet-4-20250514'],
    smartFilters: { hideDatedDuplicates: true, hideNonRpUtility: true, autoPaygOverride: true },
  });

  // Starred dated duplicate is NOT hidden, while unstarred dated duplicate & utilities ARE hidden
  const visible = filterCatalogModels(models, settings, { tierFilter: 'all' });
  const visibleIds = new Set(visible.map((m) => m.id));
  assert.equal(visibleIds.has('anthropic/claude-sonnet-4-20250514'), true);
  assert.equal(visibleIds.has('deepseek/deepseek-v4-flash-0731'), false);
  assert.equal(visibleIds.has('qwen/qwen3-coder'), false);

  // Currently selected utility model stays visible when selected
  const visibleWithSelected = filterCatalogModels(models, settings, {
    tierFilter: 'all',
    selectedModelId: 'qwen/qwen3-coder',
  });
  assert.equal(visibleWithSelected.some((m) => m.id === 'qwen/qwen3-coder'), true);

  const counts = computeCatalogCounts(models, settings);
  assert.equal(counts.sub, 2);
  assert.equal(counts.payg, 2); // claude-sonnet-4 + starred dated duplicate
  assert.equal(counts.hidden, 3); // flash-0731 + qwen3-coder + LightOnOCR
});

test('Auto-PAYG billing guard & openaiMod.model_list in-place sync', () => {
  const models = mergeNanoGptCatalogs(
    { data: [{ id: 'sub/model-a' }] },
    {
      data: [
        {
          id: 'sub/model-a',
          name: 'Sub Model A',
          context_length: 131072,
          pricing: { prompt: 0.1, completion: 0.2, unit: 'per_million_tokens' },
          subscription: { included: true },
        },
        {
          id: 'payg/model-b',
          name: 'PAYG Model B',
          context_length: 1048576,
          pricing: { prompt: 2.5, completion: 10, unit: 'per_million_tokens' },
          subscription: { included: false },
        },
      ],
    },
  );
  const catalogMap = new Map(models.map((m) => [m.id, m]));
  const settings = normalizeSettings({ smartFilters: { autoPaygOverride: true } });

  assert.equal(
    computeAutoPaygOverride({
      modelId: 'sub/model-a',
      catalogMap,
      settings,
      chatCompletionSource: 'nanogpt',
    }),
    false,
  );
  assert.equal(
    computeAutoPaygOverride({
      modelId: 'payg/model-b',
      catalogMap,
      settings,
      chatCompletionSource: 'nanogpt',
    }),
    true,
  );
  // Does not interfere with non-NanoGPT sources
  assert.equal(
    computeAutoPaygOverride({
      modelId: 'payg/model-b',
      catalogMap,
      settings,
      chatCompletionSource: 'openrouter',
    }),
    null,
  );

  // In-place model_list mutation preserves array reference for TauriTavern helpers
  const originalList = [{ id: 'sub/model-a', context_length: 8192 }];
  const openaiMod = {
    model_list: originalList,
    oai_settings: {
      chat_completion_source: 'nanogpt',
      nanogpt_model: 'payg/model-b',
      nanogpt_payg_override: false,
    },
  };
  syncOpenAiModelList(openaiMod, models);
  assert.strictEqual(openaiMod.model_list, originalList);
  assert.equal(openaiMod.model_list.length, 2);
  assert.equal(openaiMod.model_list.find((m) => m.id === 'sub/model-a').context_length, 131072);
  assert.equal(openaiMod.model_list.find((m) => m.id === 'payg/model-b').context_length, 1048576);

  let savedCount = 0;
  const mockCheckbox = { checked: false };
  const mockDoc = { getElementById: (id) => (id === 'nanogpt_payg_override' ? mockCheckbox : null) };
  const mockContext = { saveSettingsDebounced: () => { savedCount += 1; } };

  const res1 = applyAutoPaygGuard({
    modelId: 'payg/model-b',
    catalogMap,
    settings,
    context: mockContext,
    openaiMod,
    doc: mockDoc,
  });
  assert.equal(res1.desired, true);
  assert.equal(res1.changed, true);
  assert.equal(openaiMod.oai_settings.nanogpt_payg_override, true);
  assert.equal(mockCheckbox.checked, true);
  assert.equal(savedCount, 1);

  const res2 = applyAutoPaygGuard({
    modelId: 'sub/model-a',
    catalogMap,
    settings,
    context: mockContext,
    openaiMod,
    doc: mockDoc,
  });
  assert.equal(res2.desired, false);
  assert.equal(openaiMod.oai_settings.nanogpt_payg_override, false);
  assert.equal(mockCheckbox.checked, false);
  assert.equal(savedCount, 2);
});

test('Pricing and context length formatters handle edge units cleanly', () => {
  assert.equal(formatContextLength(262144), '256K');
  assert.equal(formatContextLength(1048576), '1M');
  assert.equal(formatContextLength(128000), '128K');
  assert.equal(
    formatModelPricing({ prompt: 0.000002, completion: 0.000006, unit: 'per_token' }, 'payg').shortLabel,
    '$2.00 / $6.00 per 1M',
  );
  assert.equal(
    formatModelPricing({ note: 'per_request', request: 0.015 }, 'payg').shortLabel,
    '$0.015 / req',
  );
});
