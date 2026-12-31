import assert from 'node:assert/strict';
import test from 'node:test';

import { buildModelGenerationRequest, launchParallelArenaRun } from '../../src/arena-runner.js';
import {
  EXTENSION_VERSION,
  NANOGPT_CHECK_BALANCE_URL,
  NANOGPT_SUB_USAGE_FALLBACK_URL,
  NANOGPT_SUB_USAGE_URL,
  USAGE_API_KEY_STORAGE_KEY,
} from '../../src/constants.js';
import { normalizeSettings } from '../../src/settings.js';
import {
  createSseParser,
  extractDeltaFromChunk,
  parseNonStreamingJson,
  readChatCompletionResponse,
} from '../../src/sse-parser.js';
import {
  calculateGenerationCost,
  createUsageTracker,
  estimateTokensFromText,
  formatCardCostChip,
  formatCompactTokens,
  formatUsagePillLabel,
  normalizeModelPricing,
  parseBalanceResponse,
  parseSubscriptionUsageResponse,
} from '../../src/usage-tracker.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test('SSE & non-streaming parsers extract usage including final choices:[] chunk before [DONE]', async () => {
  assert.equal(EXTENSION_VERSION, '2.5.2');

  // 1. Direct usage-only chunk (`choices: []`)
  const usageOnlyDelta = extractDeltaFromChunk({
    id: 'chatcmpl-1',
    choices: [],
    usage: {
      prompt_tokens: 1500,
      completion_tokens: 420,
      total_tokens: 1920,
      prompt_tokens_details: { cached_tokens: 500 },
      completion_tokens_details: { reasoning_tokens: 120 },
      cost: 0.00425,
    },
  });
  assert.equal(usageOnlyDelta.content, '');
  assert.equal(usageOnlyDelta.error, null);
  assert.deepEqual(usageOnlyDelta.usage, {
    promptTokens: 1500,
    completionTokens: 420,
    reasoningTokens: 120,
    cachedTokens: 500,
    totalTokens: 1920,
    rawCost: 0.00425,
  });

  // 2. Full SSE stream ending with choices: [] usage chunk before [DONE]
  let doneResult = null;
  const parser = createSseParser({
    onDone(res) {
      doneResult = res;
    },
  });
  parser.feed('data: {"choices":[{"delta":{"reasoning_content":"Plan."}}]}\n\n');
  parser.feed('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
  parser.feed('data: {"choices":[{"delta":{"content":"world!"}}]}\n\n');
  parser.feed(
    'data: {"choices":[],"usage":{"prompt_tokens":2000,"completion_tokens":300,"reasoning_tokens":150,"total_tokens":2450,"cached_tokens":400}}\n\n',
  );
  parser.feed('data: [DONE]\n\n');

  assert.equal(doneResult.content, 'Hello world!');
  assert.equal(doneResult.reasoning, 'Plan.');
  assert.deepEqual(doneResult.usage, {
    promptTokens: 2000,
    completionTokens: 300,
    reasoningTokens: 150,
    cachedTokens: 400,
    totalTokens: 2450,
    rawCost: null,
  });

  // 3. Non-streaming JSON response usage extraction
  const jsonParsed = parseNonStreamingJson({
    choices: [{ message: { content: 'Non-streaming reply' } }],
    usage: {
      prompt_tokens: 800,
      completion_tokens: 100,
      total_tokens: 900,
      cost: 0.0011,
    },
  });
  assert.equal(jsonParsed.content, 'Non-streaming reply');
  assert.equal(jsonParsed.usage.promptTokens, 800);
  assert.equal(jsonParsed.usage.completionTokens, 100);
  assert.equal(jsonParsed.usage.rawCost, 0.0011);

  // 4. ReadableStream SSE response via readChatCompletionResponse
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\n'));
      controller.enqueue(
        encoder.encode(
          'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":50,"total_tokens":550}}\n\n',
        ),
      );
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  const resp = new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
  const readRes = await readChatCompletionResponse(resp);
  assert.equal(readRes.content, 'Streamed');
  assert.equal(readRes.usage.promptTokens, 500);
  assert.equal(readRes.usage.completionTokens, 50);

  // 5. buildModelGenerationRequest sets stream_options.include_usage = true for NanoGPT streaming
  const nanoStreamReq = await buildModelGenerationRequest({
    modelId: 'deepseek/deepseek-v4-flash',
    tier: 'sub',
    messages: [{ role: 'user', content: 'Hi' }],
    baseOaiSettings: { chat_completion_source: 'nanogpt', stream_openai: true },
    openaiMod: null,
  });
  assert.deepEqual(nanoStreamReq.generateData.stream_options, { include_usage: true });

  const nanoNonStreamReq = await buildModelGenerationRequest({
    modelId: 'deepseek/deepseek-v4-flash',
    tier: 'sub',
    messages: [{ role: 'user', content: 'Hi' }],
    baseOaiSettings: { chat_completion_source: 'nanogpt', stream_openai: false },
    openaiMod: null,
  });
  assert.equal(nanoNonStreamReq.generateData.stream_options, undefined);
});

test('Sub $0 billing + PAYG savings vs PAYG $ billing across units, cachedTokens, and reasoning token separation', () => {
  assert.equal(estimateTokensFromText(''), 0);
  assert.equal(estimateTokensFromText('a'), 1);
  assert.equal(estimateTokensFromText('12345678'), Math.ceil(8 / 3.8));

  // Pricing unit normalization
  const per1k = normalizeModelPricing({ prompt: 0.002, completion: 0.006, unit: 'per_1k_tokens' });
  assert.equal(per1k.promptPerMillion, 2);
  assert.equal(per1k.completionPerMillion, 6);

  const perTok = normalizeModelPricing({ prompt: 0.000003, completion: 0.000015, unit: 'per_token' });
  assert.ok(Math.abs(perTok.promptPerMillion - 3) < 1e-9);
  assert.ok(Math.abs(perTok.completionPerMillion - 15) < 1e-9);

  const perReq = normalizeModelPricing({ note: 'per_request', request: 0.05 });
  assert.equal(perReq.isPerRequest, true);
  assert.equal(perReq.requestUsd, 0.05);

  const catalogMap = new Map([
    [
      'deepseek/deepseek-v4-flash',
      {
        id: 'deepseek/deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        tier: 'sub',
        pricing: {
          prompt: 0.1,
          completion: 0.4,
          cached_prompt: 0.02,
          unit: 'per_million_tokens',
        },
      },
    ],
    [
      'anthropic/claude-sonnet-4',
      {
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        tier: 'payg',
        pricing: {
          prompt: 3.0,
          completion: 15.0,
          input_cache_read: 0.3,
          unit: 'per_million_tokens',
        },
      },
    ],
  ]);

  // 1. Sub model with exact usage -> billedUsd === 0, paygEquivalentUsd tracks Sub savings
  //    OpenAI-style: completion_tokens (500) ALREADY includes reasoning_tokens (200) since total_tokens = 1500
  const subCost = calculateGenerationCost({
    modelId: 'deepseek/deepseek-v4-flash',
    catalogMap,
    isPaygBilled: false,
    usage: {
      promptTokens: 1000,
      completionTokens: 500,
      reasoningTokens: 200,
      cachedTokens: 0,
      totalTokens: 1500,
      rawCost: null,
    },
  });
  assert.equal(subCost.billingMode, 'sub');
  assert.equal(subCost.billedUsd, 0);
  assert.equal(subCost.isExactTokens, true);
  assert.equal(subCost.completionTokens, 500);
  // (1000 * 0.1 + 500 * 0.4) / 1e6 = 0.0003
  assert.ok(Math.abs(subCost.paygEquivalentUsd - 0.0003) < 1e-10);
  assert.ok(Math.abs(subCost.subSavedUsd - 0.0003) < 1e-10);
  assert.equal(formatCardCostChip(subCost), '$0 Sub');

  // 2. PAYG model with cachedTokens AND separate top-level NanoGPT reasoning_tokens
  //    (totalTokens 2700 >= prompt 2000 + completion 400 + reasoning 300 -> billable output = 700)
  const paygCost = calculateGenerationCost({
    modelId: 'anthropic/claude-sonnet-4',
    catalogMap,
    isPaygBilled: true,
    usage: {
      promptTokens: 2000,
      completionTokens: 400,
      reasoningTokens: 300,
      cachedTokens: 1000,
      totalTokens: 2700,
      rawCost: null,
    },
  });
  assert.equal(paygCost.billingMode, 'payg');
  assert.equal(paygCost.isExactTokens, true);
  assert.equal(paygCost.isExactCost, false); // no rawCost -> '~' prefix
  assert.equal(paygCost.completionTokens, 700);
  // (1000 * 3.0 + 1000 * 0.3 + 700 * 15.0) / 1e6 = (3000 + 300 + 10500) / 1e6 = 0.0138
  assert.ok(Math.abs(paygCost.paygEquivalentUsd - 0.0138) < 1e-10);
  assert.ok(Math.abs(paygCost.billedUsd - 0.0138) < 1e-10);
  assert.equal(paygCost.subSavedUsd, 0);
  assert.equal(formatCardCostChip(paygCost), '~$0.014');

  // 3. PAYG with exact rawCost omits '~'
  const paygExactRaw = calculateGenerationCost({
    modelId: 'anthropic/claude-sonnet-4',
    catalogMap,
    isPaygBilled: true,
    usage: {
      promptTokens: 1000,
      completionTokens: 200,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 1200,
      rawCost: 0.006,
    },
  });
  assert.equal(paygExactRaw.isExactCost, true);
  assert.equal(paygExactRaw.billedUsd, 0.006);
  assert.equal(formatCardCostChip(paygExactRaw), '$0.0060');
});

test('NanoGPT /subscription/v1/usage & /check-balance parsing, degraded buckets, 401 fallback, 4s throttle & localStorage key isolation', async () => {
  // 1. Official 60M schema parsing + fractional percentUsed > 1.0 + degraded bucket
  const parsedUsage = parseSubscriptionUsageResponse({
    active: true,
    state: 'active',
    limits: {
      tokens: 60_000_000,
      weeklyInputTokens: 20_000_000,
      dailyInputTokens: 5_000_000,
      dailyImages: 100,
    },
    tokens: {
      used: 11_750_000,
      remaining: 48_250_000,
      percentUsed: 0.195833,
      resetAt: Date.now() + 86400_000 * 10,
    },
    weeklyInputTokens: {
      used: 22_000_000,
      remaining: 0,
      percentUsed: 1.1,
    },
    dailyInputTokens: {
      used: 0,
      remaining: null,
      degraded: true,
    },
    dailyImages: {
      used: 12,
      remaining: 88,
      percentUsed: 0.12,
    },
  });

  assert.equal(parsedUsage.buckets.length, 4);
  assert.equal(parsedUsage.primaryQuota.key, 'tokens');
  assert.equal(parsedUsage.primaryQuota.remaining, 48_250_000);
  assert.equal(formatCompactTokens(parsedUsage.primaryQuota.remaining), '48.3M');
  assert.equal(formatCompactTokens(840_000), '840K');
  assert.equal(formatCompactTokens(512), '512');
  assert.ok(Math.abs(parsedUsage.byKey.weeklyInputTokens.percent - 110) < 1e-6);
  assert.equal(parsedUsage.byKey.dailyInputTokens.degraded, true);
  assert.equal(parsedUsage.byKey.dailyInputTokens.remaining, null);

  // When tokens is null, primaryQuota falls back to weeklyInputTokens -> dailyInputTokens
  const weeklyFallback = parseSubscriptionUsageResponse({
    tokens: null,
    weeklyInputTokens: { used: 1000, remaining: 840_000, percentUsed: 0.25 },
  });
  assert.equal(weeklyFallback.primaryQuota.key, 'weeklyInputTokens');
  assert.equal(weeklyFallback.primaryQuota.percent, 25);

  const degradedPrimary = parseSubscriptionUsageResponse({
    tokens: { used: 0, remaining: null, degraded: true },
  });
  assert.equal(degradedPrimary.primaryQuota.degraded, true);
  assert.equal(
    formatUsagePillLabel({
      lastTurn: null,
      account: { primaryQuota: degradedPrimary.primaryQuota, usdBalance: 14.8 },
    }),
    '⚡ Quota ? · $14.80',
  );

  // 2. Balance parsing with decimal strings
  const bal = parseBalanceResponse({ usd_balance: '129.46956147', nano_balance: '1.25' });
  assert.ok(Math.abs(bal.usdBalance - 129.46956147) < 1e-8);
  assert.equal(bal.nanoBalance, 1.25);

  // 3. Poller: 401 fallback to management URL, 4s throttle, and strict localStorage-only API key isolation
  const storage = createMemoryStorage();
  const settings = normalizeSettings({});
  let fakeNow = 10_000;
  const fetchCalls = [];

  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body });
    if (url === NANOGPT_SUB_USAGE_URL) {
      return new Response('Unauthorized', { status: 401 });
    }
    if (url === NANOGPT_SUB_USAGE_FALLBACK_URL) {
      return new Response(
        JSON.stringify({
          active: true,
          tokenLimits: { monthly: 60_000_000 },
          tokens: { used: 11_800_000, remaining: 48_200_000, percentUsed: 0.1967 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === NANOGPT_CHECK_BALANCE_URL) {
      return new Response(
        JSON.stringify({ usd_balance: '14.8025', nano_balance: '0' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const tracker = createUsageTracker({
    storage,
    fetchImpl: mockFetch,
    nowFn: () => fakeNow,
    throttleMs: 4000,
  });

  // Before key: pill says '⚡ Usage' and refresh skips network cleanly
  assert.equal(tracker.getSummary().pillLabel, '⚡ Usage');
  const noKeyRes = await tracker.refreshAccountUsage();
  assert.equal(noKeyRes.skipped, true);
  assert.equal(fetchCalls.length, 0);

  // Save API key -> ONLY in localStorage under USAGE_API_KEY_STORAGE_KEY, NEVER in settings!
  tracker.setApiKey('ngpt_live_secret_test_key');
  assert.equal(storage.getItem(USAGE_API_KEY_STORAGE_KEY), 'ngpt_live_secret_test_key');
  assert.equal(
    JSON.stringify(settings).includes('ngpt_live_secret_test_key'),
    false,
    'API key must NEVER enter extension_settings',
  );

  // First refresh triggers primary -> 401 fallback + balance POST in parallel
  const firstPoll = await tracker.refreshAccountUsage({ force: false });
  assert.equal(firstPoll.ok, true);
  assert.equal(fetchCalls.length, 3); // primary usage (401) + fallback usage (200) + balance (200)
  assert.equal(firstPoll.summary.pillLabel, '⚡ 48.2M · $14.80');
  const balCall = fetchCalls.find((c) => c.url === NANOGPT_CHECK_BALANCE_URL);
  assert.equal(balCall.method, 'POST');
  assert.equal(balCall.headers['x-api-key'], 'ngpt_live_secret_test_key');
  assert.equal(balCall.body, '{}');

  // Within 4000ms without force -> throttled (0 extra network calls)
  fakeNow += 2000;
  const throttledPoll = await tracker.refreshAccountUsage({ force: false });
  assert.equal(throttledPoll.skipped, true);
  assert.equal(throttledPoll.reason, 'throttled');
  assert.equal(fetchCalls.length, 3);

  // With force: true -> bypasses throttle immediately
  const forcedPoll = await tracker.refreshAccountUsage({ force: true });
  assert.equal(forcedPoll.skipped, false);
  assert.equal(fetchCalls.length, 6);

  // After 4000ms -> automatic refresh allowed again
  fakeNow += 4500;
  const unthrottledPoll = await tracker.refreshAccountUsage({ force: false });
  assert.equal(unthrottledPoll.skipped, false);
  assert.equal(fetchCalls.length, 9);
});

test('Single-model reply deduplication (MESSAGE_RECEIVED + CHARACTER_MESSAGE_RENDERED), skips greeting_chapter/arena, and Arena multi-card aggregation', async () => {
  const storage = createMemoryStorage();
  const tracker = createUsageTracker({ storage });

  const catalogMap = new Map([
    [
      'deepseek/deepseek-v4-flash',
      {
        id: 'deepseek/deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        tier: 'sub',
        pricing: { prompt: 0.1, completion: 0.4, unit: 'per_million_tokens' },
      },
    ],
    [
      'anthropic/claude-sonnet-4',
      {
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        tier: 'payg',
        pricing: { prompt: 3.0, completion: 15.0, unit: 'per_million_tokens' },
      },
    ],
  ]);

  const replyMsg = {
    name: 'Megumin',
    is_user: false,
    is_system: false,
    send_date: '2026-12-30T15:00:00Z',
    mes: 'Explosion magic shakes the stone walls of the tavern!',
    swipe_id: 0,
    extra: {
      model: 'anthropic/claude-sonnet-4',
      token_count: 200,
    },
  };

  const greetingChapterMsg = {
    name: 'Megumin',
    is_user: false,
    is_system: false,
    send_date: '2026-12-30T15:01:00Z',
    mes: 'Scene 2 opening greeting.',
    extra: { api: 'greeting_chapter' },
  };

  const arenaCommittedMsg = {
    name: 'Megumin',
    is_user: false,
    is_system: false,
    send_date: '2026-12-30T15:02:00Z',
    mes: 'Arena winner text.',
    extra: { api: 'nanogpt', arena: true, model: 'anthropic/claude-sonnet-4' },
  };

  const context = {
    chat: [
      { name: 'Dan', is_user: true, is_system: false, mes: 'Cast a spell across the valley!' },
      replyMsg,
      greetingChapterMsg,
      arenaCommittedMsg,
    ],
    chatCompletionSettings: {
      chat_completion_source: 'nanogpt',
      nanogpt_model: 'anthropic/claude-sonnet-4',
      nanogpt_payg_override: true,
      openai_max_context: 64000,
    },
  };

  // Firing BOTH MESSAGE_RECEIVED and CHARACTER_MESSAGE_RENDERED on message index 1 records ONCE
  const firstEvent = tracker.recordSingleModelChatMessage({
    context,
    messageIndex: 1,
    catalogMap,
  });
  const secondEvent = tracker.recordSingleModelChatMessage({
    context,
    messageIndex: 1,
    catalogMap,
  });

  assert.ok(firstEvent, 'First event must record single-model turn');
  assert.equal(secondEvent, null, 'Duplicate event on same message must NOT double-count');
  assert.equal(firstEvent.kind, 'chat');
  assert.equal(firstEvent.completionTokens, 200, 'Must honor msg.extra.token_count when finite > 0');
  assert.equal(firstEvent.billingMode, 'payg');
  assert.equal(tracker.getSummary().sessionTurns, 1);
  assert.ok(tracker.getSummary().pillLabel.startsWith('⚡ ~$'));

  // greeting_chapter and arena commits must be skipped completely
  assert.equal(
    tracker.recordSingleModelChatMessage({ context, messageIndex: 2, catalogMap }),
    null,
    'greeting_chapter must be skipped',
  );
  assert.equal(
    tracker.recordSingleModelChatMessage({ context, messageIndex: 3, catalogMap }),
    null,
    'arena commit must be skipped',
  );
  assert.equal(tracker.getSummary().sessionTurns, 1);

  // Full Parallel Arena run (1 Sub + 1 PAYG) aggregates into ONE Arena turn entry & updates live on retry
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: `Arena reply from ${body.model}` } }],
        usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const arenaCtx = {
    name1: 'Dan',
    name2: 'Megumin',
    chat: [{ name: 'Dan', is_user: true, is_system: false, mes: 'Test arena cost!' }],
    chatCompletionSettings: {
      chat_completion_source: 'nanogpt',
      nanogpt_model: 'deepseek/deepseek-v4-flash',
      stream_openai: false,
    },
  };
  const arenaSettings = normalizeSettings({});

  const { runState, completionPromise } = await launchParallelArenaRun({
    slots: [
      { id: 's1', modelId: 'deepseek/deepseek-v4-flash', presetName: null },
      { id: 's2', modelId: 'anthropic/claude-sonnet-4', presetName: null },
    ],
    catalogMap,
    settings: arenaSettings,
    context: arenaCtx,
    openaiMod: null,
    fetchImpl: mockFetch,
    skipUserSubmit: true,
    onUpdate(updated, opts) {
      if (opts?.candidateFinished?.costInfo) {
        tracker.recordArenaRun(updated);
      }
    },
  });
  await completionPromise;

  const afterArena = tracker.getSummary();
  assert.equal(afterArena.sessionTurns, 2, 'Entire 2-card Arena run must aggregate into 1 Arena turn');
  assert.equal(afterArena.lastTurn.kind, 'arena');
  assert.equal(afterArena.lastTurn.candidateCount, 2);
  assert.equal(afterArena.lastTurn.promptTokens, 2000);
  assert.equal(afterArena.lastTurn.completionTokens, 400);
  assert.equal(afterArena.lastTurn.isExactTokens, true);
  // Only Claude Sonnet 4 (PAYG) was billed: (1000*3 + 200*15)/1e6 = 0.006
  assert.ok(Math.abs(afterArena.lastTurn.billedUsd - 0.006) < 1e-10);
  // DeepSeek V4 Flash (Sub) saved: (1000*0.1 + 200*0.4)/1e6 = 0.00018
  assert.ok(Math.abs(afterArena.lastTurn.subSavedUsd - 0.00018) < 1e-10);

  // Retrying Card A updates the SAME Arena turn entry live without adding a 3rd sessionTurn!
  await runState.retryCandidate(runState.candidates[0].id);
  const afterRetry = tracker.getSummary();
  assert.equal(afterRetry.sessionTurns, 2, 'Retrying a card must update the existing Arena turn');
  assert.equal(afterRetry.lastTurn.candidateCount, 3);
  assert.ok(afterRetry.lastTurn.subSavedUsd > afterArena.lastTurn.subSavedUsd);

  // v2.4.1: Swapping a card, running in-Arena Revise, AND rerolling ALL models before picking
  // a winner must ALL accumulate into that ONE uncommitted Arena turn total (not reset to just 1 batch/card)!
  await runState.swapCandidateModel(runState.candidates[0].id, 'anthropic/claude-sonnet-4');
  assert.equal(tracker.getSummary().lastTurn.candidateCount, 4);
  assert.ok(Math.abs(tracker.getSummary().lastTurn.billedUsd - 0.012) < 1e-10, '2 PAYG Claude runs = $0.012');

  // In-Arena Revise folded into open Arena turn
  tracker.recordHelperGeneration({
    helperAction: 'revise',
    modelId: 'anthropic/claude-sonnet-4',
    costInfo: {
      modelId: 'anthropic/claude-sonnet-4',
      billingMode: 'payg',
      billedUsd: 0.003,
      paygEquivalentUsd: 0.003,
      subSavedUsd: 0,
      promptTokens: 500,
      completionTokens: 100,
      isExactTokens: true,
      isExactCost: false,
    },
    foldIntoOpenArena: true,
  });
  assert.equal(tracker.getSummary().sessionTurns, 2, 'In-Arena Revise must fold into open Arena turn');
  assert.equal(tracker.getSummary().lastTurn.candidateCount, 5);
  assert.ok(Math.abs(tracker.getSummary().lastTurn.billedUsd - 0.015) < 1e-10);

  // Full-lineup reroll (Run Arena again on same uncommitted turn with skipUserSubmit: true)
  const { completionPromise: rerollDone } = await launchParallelArenaRun({
    slots: [
      { id: 's1b', modelId: 'deepseek/deepseek-v4-flash', presetName: null },
      { id: 's2b', modelId: 'anthropic/claude-sonnet-4', presetName: null },
    ],
    catalogMap,
    settings: arenaSettings,
    context: arenaCtx,
    openaiMod: null,
    fetchImpl: mockFetch,
    skipUserSubmit: true,
    onUpdate(updated, opts) {
      if (opts?.candidateFinished?.costInfo) {
        tracker.recordArenaRun(updated);
      }
    },
  });
  await rerollDone;

  const afterFullReroll = tracker.getSummary();
  assert.equal(afterFullReroll.sessionTurns, 2, 'Full-lineup reroll before choosing must accumulate into same turn');
  assert.equal(afterFullReroll.lastTurn.candidateCount, 7, '3 initial/retry + 1 swap + 1 revise + 2 reroll = 7');
  assert.ok(
    Math.abs(afterFullReroll.lastTurn.billedUsd - 0.021) < 1e-10,
    `Expected cumulative $0.021 across all 7 generations before choosing, got ${afterFullReroll.lastTurn.billedUsd}`,
  );

  // Once user finally chooses a response (`finalizeOpenArenaTurn()`), the next Arena run starts Turn #3!
  tracker.finalizeOpenArenaTurn();
  const { completionPromise: nextTurnDone } = await launchParallelArenaRun({
    slots: [
      { id: 's1c', modelId: 'deepseek/deepseek-v4-flash', presetName: null },
      { id: 's2c', modelId: 'anthropic/claude-sonnet-4', presetName: null },
    ],
    catalogMap,
    settings: arenaSettings,
    context: arenaCtx,
    openaiMod: null,
    fetchImpl: mockFetch,
    skipUserSubmit: true,
    onUpdate(updated, opts) {
      if (opts?.candidateFinished?.costInfo) {
        tracker.recordArenaRun(updated);
      }
    },
  });
  await nextTurnDone;
  assert.equal(tracker.getSummary().sessionTurns, 3, 'After choosing a winner, next Arena run starts a new turn');
  assert.equal(tracker.getSummary().lastTurn.candidateCount, 2);
});
