import assert from 'node:assert/strict';
import test from 'node:test';

import { launchParallelArenaRun, retryArenaCandidate } from '../../src/arena-runner.js';
import { applyPresetOutputRegexes } from '../../src/preset-assembler.js';
import {
  applyModelReasoningGuard,
  classifyModelReasoning,
  decodeSillyTavernNanoGptEffort,
  encodeEffortForSillyTavernSource,
  getSlotReasoningSelectSpec,
} from '../../src/reasoning.js';
import { normalizeSettings } from '../../src/settings.js';
import { createWakeLockController } from '../../src/wake-lock.js';

test('classifyModelReasoning distinguishes Optional Reasoning vs Reasoning Required and guards outbound payloads', () => {
  // 1. Toggleable reasoning model (DeepSeek V4 Flash)
  const dsFlash = {
    id: 'deepseek/deepseek-v4-flash',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['none', 'high', 'max'], toggleable: true },
    supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort', 'temperature'],
  };
  const dsInfo = classifyModelReasoning(dsFlash);
  assert.equal(dsInfo.capable, true);
  assert.equal(dsInfo.required, false);
  assert.equal(dsInfo.toggleable, true);
  assert.deepEqual(dsInfo.supportedEfforts, ['none', 'high', 'max']);

  const dsSpec = getSlotReasoningSelectSpec(dsFlash, dsFlash.id, null);
  assert.equal(dsSpec.showSelect, true);
  assert.ok(dsSpec.options.some((o) => o.value === 'none' && o.label.includes('Off')));
  assert.ok(dsSpec.options.some((o) => o.value === 'high'));

  // 2. :thinking variant (even if catalog copied 'none' from base model!) -> Reasoning Required!
  const dsThinking = {
    id: 'deepseek/deepseek-v4-flash:thinking',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['none', 'high', 'max'], toggleable: true },
    supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort', 'temperature'],
  };
  const thinkInfo = classifyModelReasoning(dsThinking);
  assert.equal(thinkInfo.capable, true);
  assert.equal(thinkInfo.required, true);
  assert.deepEqual(thinkInfo.supportedEfforts, ['high', 'max']);
  const thinkSpec = getSlotReasoningSelectSpec(dsThinking, dsThinking.id, null);
  assert.equal(thinkSpec.options.some((o) => o.value === 'none'), false, ':thinking must not offer Off');

  // 3. toggleable: false model (GLM 5.3 Flash Uncensored) when user runs with preset reasoning_effort='none' or 'min'
  const glmFlash = {
    id: 'z-ai/glm-5.3-flash-uncensored',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['low', 'high', 'max'], toggleable: false },
    supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort', 'temperature', 'top_p'],
  };
  const glmInfo = classifyModelReasoning(glmFlash);
  assert.equal(glmInfo.required, true);
  assert.equal(glmInfo.lowestPositiveEffort, 'low');

  const guardedFromNone = applyModelReasoningGuard(
    { model: glmFlash.id, reasoning_effort: 'none', reasoning: { enabled: false } },
    {
      modelId: glmFlash.id,
      modelMeta: glmFlash,
      slotReasoningEffort: null,
      baseSettings: { reasoning_effort: 'none', show_thoughts: false },
    },
  );
  // On NanoGPT via SillyTavern, ST 'medium' maps to NanoGPT wire 'low' (ST 'low' would send 'minimal'!)
  assert.equal(
    guardedFromNone.generateData.reasoning_effort,
    'medium',
    'Reasoning-Required model must encode NanoGPT wire "low" as ST "medium" for chat_completion_source=nanogpt',
  );
  assert.equal(guardedFromNone.effectiveEffort, 'low');
  assert.equal(guardedFromNone.appliedLabel, '🔒 Low');
  assert.equal('reasoning' in guardedFromNone.generateData, false);

  const guardedFromDemMin = applyModelReasoningGuard(
    { model: glmFlash.id, reasoning_effort: 'min', reasoning: { effort: 'minimal' } },
    {
      modelId: glmFlash.id,
      modelMeta: glmFlash,
      slotReasoningEffort: null,
      baseSettings: { reasoning_effort: 'min', show_thoughts: false },
    },
  );
  assert.equal(guardedFromDemMin.generateData.reasoning_effort, 'medium');
  assert.equal(guardedFromDemMin.effectiveEffort, 'low');
  assert.equal('reasoning' in guardedFromDemMin.generateData, false);

  // 3b. Regression 20250.png & 20251.png: google/gemini-3.8-flash ('minimal'..'high') & TEE/kimi-k3.1-pro-uncensored ('low','high','max')
  const gemini38Flash = {
    id: 'google/gemini-3.8-flash',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['minimal', 'low', 'medium', 'high'], toggleable: false },
    supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort'],
  };
  const g38Guarded = applyModelReasoningGuard(
    { model: gemini38Flash.id, chat_completion_source: 'nanogpt', reasoning_effort: 'min' },
    {
      modelId: gemini38Flash.id,
      modelMeta: gemini38Flash,
      slotReasoningEffort: null,
      baseSettings: { reasoning_effort: 'min', show_thoughts: false },
    },
  );
  // ST 'low' -> NanoGPT 'minimal' (NEVER sends literal 'minimal' which ST rejects with Unsupported NanoGPT reasoning_effort!)
  assert.equal(g38Guarded.generateData.reasoning_effort, 'low');
  assert.equal(g38Guarded.effectiveEffort, 'minimal');
  assert.equal(g38Guarded.appliedLabel, '🔒 Minimal');

  const kimiK31 = {
    id: 'TEE/kimi-k3.1-pro-uncensored',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['low', 'high', 'max'], toggleable: false },
    supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort'],
  };
  const kimiK31Guarded = applyModelReasoningGuard(
    {
      model: kimiK31.id,
      chat_completion_source: 'nanogpt',
      reasoning_effort: 'min',
      reasoning: { effort: 'minimal' },
    },
    {
      modelId: kimiK31.id,
      modelMeta: kimiK31,
      slotReasoningEffort: 'low',
      baseSettings: { reasoning_effort: 'min', show_thoughts: false },
    },
  );
  // ST 'medium' -> NanoGPT 'low' (fixes 20251.png where ST shifted 'low' down to 'minimal'!)
  assert.equal(kimiK31Guarded.generateData.reasoning_effort, 'medium');
  assert.equal(kimiK31Guarded.effectiveEffort, 'low');
  assert.equal('reasoning' in kimiK31Guarded.generateData, false);

  // Verify ST <-> NanoGPT helper mappings directly
  assert.equal(decodeSillyTavernNanoGptEffort('min'), 'none');
  assert.equal(decodeSillyTavernNanoGptEffort('low'), 'minimal');
  assert.equal(decodeSillyTavernNanoGptEffort('medium'), 'low');
  assert.equal(decodeSillyTavernNanoGptEffort('high'), 'medium');
  assert.equal(decodeSillyTavernNanoGptEffort('max'), 'high');
  assert.deepEqual(encodeEffortForSillyTavernSource('none', 'nanogpt'), { stValue: 'min', wireEffort: 'none' });
  assert.deepEqual(encodeEffortForSillyTavernSource('minimal', 'nanogpt'), { stValue: 'low', wireEffort: 'minimal' });
  assert.deepEqual(encodeEffortForSillyTavernSource('low', 'nanogpt'), { stValue: 'medium', wireEffort: 'low' });
  assert.deepEqual(encodeEffortForSillyTavernSource('medium', 'nanogpt'), { stValue: 'high', wireEffort: 'medium' });
  assert.deepEqual(encodeEffortForSillyTavernSource('high', 'nanogpt'), { stValue: 'max', wireEffort: 'high' });
  assert.deepEqual(
    encodeEffortForSillyTavernSource('max', 'nanogpt', { allowedEfforts: ['low', 'high', 'max'] }),
    { stValue: 'max', wireEffort: 'high' },
  );

  // 4. Base Claude (toggleable without 'none' enum): selecting Off deletes reasoning_effort rather than sending 'none'
  const claudeBase = {
    id: 'anthropic/claude-sonnet-4.5',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort'],
  };
  const claudeInfo = classifyModelReasoning(claudeBase);
  assert.equal(claudeInfo.capable, true);
  assert.equal(claudeInfo.required, false, 'Base non-:thinking Claude must remain toggleable');
  const claudeOff = applyModelReasoningGuard(
    { model: claudeBase.id, reasoning_effort: 'none' },
    { modelId: claudeBase.id, modelMeta: claudeBase, slotReasoningEffort: 'none' },
  );
  assert.equal('reasoning_effort' in claudeOff.generateData, false, 'Claude Off must omit reasoning_effort');
  assert.equal(claudeOff.generateData.include_reasoning, false);

  // 5. Fixed-thinking model without reasoning_effort support (kimi-k2.5:thinking)
  const kimiThinking = {
    id: 'moonshotai/kimi-k2.5:thinking',
    capabilities: { reasoning: true },
    reasoning: { toggleable: false },
    supported_parameters: ['include_reasoning', 'tools'],
  };
  const kimiSpec = getSlotReasoningSelectSpec(kimiThinking, kimiThinking.id);
  assert.equal(kimiSpec.showSelect, false);
  assert.equal(kimiSpec.lockedBadgeOnly, true);
  const kimiGuarded = applyModelReasoningGuard(
    { model: kimiThinking.id, reasoning_effort: 'none' },
    { modelId: kimiThinking.id, modelMeta: kimiThinking },
  );
  assert.equal('reasoning_effort' in kimiGuarded.generateData, false);
});

test('Wake Lock controller acquires on stream start, re-acquires after visibility wake, and releases on finish', async () => {
  let lockReleases = 0;
  let lockRequests = 0;
  const visListeners = new Set();
  const mockDoc = {
    visibilityState: 'visible',
    addEventListener(evt, fn) {
      if (evt === 'visibilitychange') visListeners.add(fn);
    },
  };
  let currentLock = null;
  const mockNav = {
    wakeLock: {
      async request(type) {
        assert.equal(type, 'screen');
        lockRequests += 1;
        const releaseHandlers = [];
        currentLock = {
          released: false,
          addEventListener(evt, fn) {
            if (evt === 'release') releaseHandlers.push(fn);
          },
          async release() {
            this.released = true;
            lockReleases += 1;
            for (const fn of releaseHandlers) fn();
          },
        };
        return currentLock;
      },
    },
  };

  const wl = createWakeLockController({ nav: mockNav, doc: mockDoc });
  await wl.acquire('run-1');
  assert.equal(wl.isActive(), true);
  assert.equal(lockRequests, 1);

  // Simulate OS releasing wake lock when screen turns off, then user turning screen back on while run-1 still active
  mockDoc.visibilityState = 'hidden';
  await currentLock.release();
  assert.equal(wl.isActive(), false);

  mockDoc.visibilityState = 'visible';
  for (const fn of visListeners) fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(lockRequests, 2, 'Should re-acquire wake lock when returning to visible while stream active');
  assert.equal(wl.isActive(), true);

  await wl.release('run-1');
  assert.equal(wl.isActive(), false);
  assert.ok(lockReleases >= 2);
});

test('Screen-off stalled SSE stream unfreezes on wake, salvages partial prose, and supports 1-slot retryCandidate', async () => {
  const visListeners = new Set();
  const mockDoc = {
    visibilityState: 'visible',
    getElementById: () => null,
    addEventListener(evt, fn) {
      if (evt === 'visibilitychange') visListeners.add(fn);
    },
    removeEventListener(evt, fn) {
      if (evt === 'visibilitychange') visListeners.delete(fn);
    },
  };

  let modelACalls = 0;
  let modelBCalls = 0;

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.model === 'model/fast-b') {
      modelBCalls += 1;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Complete reply from Model B.' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    modelACalls += 1;
    if (modelACalls === 1) {
      // Simulate SSE stream that emits 1265w-style partial prose, then hangs forever when screen turns off!
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"Partial streamed prose before screen sleep."}}]}\n\n',
            ),
          );
          // Never close controller — simulates Android WebView half-dead socket after screen-off
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }

    // Second call (1-slot retryCandidate!) succeeds cleanly
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'Fresh complete retry from Model A!' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const context = {
    name1: 'Dan',
    name2: 'Lyra',
    chat: [{ name: 'Dan', is_user: true, mes: 'Hello!' }],
    chatCompletionSettings: { chat_completion_source: 'nanogpt' },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    saveSettingsDebounced() {},
  };
  const catalogMap = new Map([
    ['model/stalled-a', { id: 'model/stalled-a', name: 'Model A', tier: 'sub' }],
    ['model/fast-b', { id: 'model/fast-b', name: 'Model B', tier: 'sub' }],
  ]);

  const { runState, completionPromise } = await launchParallelArenaRun({
    slots: [
      { id: 's1', modelId: 'model/stalled-a', presetName: null },
      { id: 's2', modelId: 'model/fast-b', presetName: null },
    ],
    catalogMap,
    settings: normalizeSettings({ blindMode: false }),
    context,
    openaiMod: null,
    fetchImpl,
    doc: mockDoc,
    skipUserSubmit: true,
    chunkTimeoutMs: 5000,
    wakeGraceMs: 45,
  });

  // Let Model A emit its first chunk and park on reader.read()
  await new Promise((r) => setTimeout(r, 25));

  // Simulate user turning screen OFF then turning screen back ON
  mockDoc.visibilityState = 'hidden';
  for (const fn of [...visListeners]) fn();
  mockDoc.visibilityState = 'visible';
  for (const fn of [...visListeners]) fn();

  await completionPromise;

  const candA = runState.candidates.find((c) => c.modelId === 'model/stalled-a');
  const candB = runState.candidates.find((c) => c.modelId === 'model/fast-b');

  // Model A did NOT freeze forever AND salvaged its partial draft as pickable!
  assert.equal(candA.status, 'done');
  assert.equal(candA.partial, true);
  assert.match(candA.partialNotice, /screen was off/i);
  assert.equal(candA.content, 'Partial streamed prose before screen sleep.');
  assert.equal(candB.status, 'done');
  assert.equal(candB.partial, false);

  // Now retry ONLY Model A via retryCandidate -> Model B is NOT re-requested!
  await runState.retryCandidate(candA.id);
  assert.equal(modelACalls, 2);
  assert.equal(modelBCalls, 1, 'Completed sibling card must not be re-run during single-card retry');
  assert.equal(candA.status, 'done');
  assert.equal(candA.partial, false);
  assert.equal(candA.content, 'Fresh complete retry from Model A!');
});

test('DEUS EX MACHINA replaceString {{#if .preset_error}} macro does not false-trigger PRESET SETUP warning during streaming', () => {
  const demScripts = {
    extensions: {
      regex_scripts: [
        {
          scriptName: 'DEM - Preset setup warning',
          findRegex: '/$/',
          replaceString:
            '{{#if .preset_error}}\n\n<dem_warning>\nMain Statements is off or misplaced.\n</dem_warning>{{/if}}',
          placement: [2],
          markdownOnly: true,
        },
        {
          scriptName: 'DEM - Preset setup card',
          findRegex: '/<dem_warning>\\n?([\\s\\S]*?)\\n?<\\/dem_warning>/',
          replaceString: '<div class="dem-setup-note">⚠️ PRESET SETUP: $1</div>',
          placement: [2],
          markdownOnly: true,
        },
      ],
    },
  };

  // Case 1: Host substituteParams evaluates falsy .preset_error -> ""
  const outWithMacroEngine = applyPresetOutputRegexes('Evening rain fell softly.', {
    presetObj: demScripts,
    forDisplayOnly: true,
    substituteParams: (str) => str.replace(/\{\{#if \.preset_error\}\}[\s\S]*?\{\{\/if\}\}/g, ''),
  });
  assert.equal(outWithMacroEngine, 'Evening rain fell softly.');
  assert.ok(!outWithMacroEngine.includes('PRESET SETUP'));

  // Case 2: No host substituteParams provided -> unresolved {{#if ...}} replacement skipped safely in preview
  const outWithoutMacroEngine = applyPresetOutputRegexes('Evening rain fell softly.', {
    presetObj: demScripts,
    forDisplayOnly: true,
    substituteParams: null,
  });
  assert.equal(outWithoutMacroEngine, 'Evening rain fell softly.');
  assert.ok(!outWithoutMacroEngine.includes('PRESET SETUP'));
});

test('retryArenaCandidate picks up updated reasoningEffort from settings.arenaSlots and direct card override', async () => {
  const kimiMeta = {
    id: 'TEE/kimi-k3.1-pro-uncensored',
    name: 'Phala: Kimi K3.1 Pro Uncensored',
    tier: 'payg',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['low', 'high', 'max'], toggleable: false },
    supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort'],
  };
  const catalogMap = new Map([[kimiMeta.id, kimiMeta]]);
  const settings = normalizeSettings({
    arenaSlots: [
      { id: 'slot-kimi', modelId: kimiMeta.id, presetName: null, reasoningEffort: 'high' },
    ],
  });
  const sentPayloads = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentPayloads.push(body);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'Recovered reply.' } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const runState = {
    id: 'arena-retry-sync',
    source: 'nanogpt',
    activePresetName: '',
    spiceMode: 'off',
    generationType: 'normal',
    isReroll: false,
    baselineMessages: [{ role: 'user', content: 'Hello' }],
    candidates: [
      {
        id: 'cand-kimi',
        slotId: 'slot-kimi',
        letter: 'A',
        modelId: kimiMeta.id,
        modelName: kimiMeta.name,
        presetName: null,
        effectivePresetName: '',
        usesCustomPreset: false,
        reasoningEffort: 'low',
        effectiveReasoningEffort: 'low',
        reasoningLabel: '🔒 Low',
        tier: 'payg',
        status: 'error',
        content: '',
        reasoning: '',
        wordCount: 0,
      },
    ],
  };

  // 1. User backed out to Lineup, changed slot-kimi to 'high', came back & tapped Retry
  await retryArenaCandidate({
    runState,
    candId: 'cand-kimi',
    catalogMap,
    settings,
    context: {
      chatCompletionSettings: { chat_completion_source: 'nanogpt', reasoning_effort: 'min', show_thoughts: false },
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    },
    openaiMod: {},
    fetchImpl: mockFetch,
  });

  assert.equal(runState.candidates[0].status, 'done');
  assert.equal(runState.candidates[0].reasoningEffort, 'high');
  assert.equal(runState.candidates[0].effectiveReasoningEffort, 'high');
  assert.equal(
    sentPayloads[0].reasoning_effort,
    'max',
    'NanoGPT wire "high" must be encoded as ST "max"',
  );

  // 2. Direct in-card override to 'low' -> ST 'medium'
  runState.candidates[0].status = 'error';
  await retryArenaCandidate({
    runState,
    candId: 'cand-kimi',
    catalogMap,
    settings,
    context: {
      chatCompletionSettings: { chat_completion_source: 'nanogpt', reasoning_effort: 'min', show_thoughts: false },
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    },
    openaiMod: {},
    fetchImpl: mockFetch,
    reasoningEffortOverride: 'low',
  });
  assert.equal(runState.candidates[0].effectiveReasoningEffort, 'low');
  assert.equal(sentPayloads[1].reasoning_effort, 'medium');
});
