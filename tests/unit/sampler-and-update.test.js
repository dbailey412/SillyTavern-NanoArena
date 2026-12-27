import assert from 'node:assert/strict';
import test from 'node:test';

import { getCandidateDisplayMeta } from '../../src/arena-drawer.js';
import { commitArenaWinner, launchParallelArenaRun } from '../../src/arena-runner.js';
import { mergeNanoGptCatalogs } from '../../src/catalog.js';
import {
  applySamplerOverridesToPayload,
  applySamplersToActiveSettings,
  buildSamplerArenaSlots,
  classifySamplerRegime,
  computeSlotSamplerSpice,
} from '../../src/sampler-spice.js';
import {
  KNOWN_GIT_REPOS,
  PRESET_AUTO_GUARD_HEALED_TOAST,
  checkAndUpdateNanoArena,
  healPresetAutoGuardGit,
} from '../../src/self-update.js';
import { dedupeArenaSlots, normalizeSettings } from '../../src/settings.js';

test('Catalog preserves supported_parameters & sampling_parameters cleanly', () => {
  const merged = mergeNanoGptCatalogs(
    { data: [{ id: 'deepseek/deepseek-v4-flash' }] },
    {
      data: [
        {
          id: 'deepseek/deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty'],
          sampling_parameters: {
            status: 'declared',
            supported_parameters: ['temperature', 'top_p', 'min_p'],
            providers: [
              {
                provider: 'p1',
                supported_parameters: ['temperature', 'top_p', 'min_p', 'repetition_penalty'],
              },
            ],
          },
          subscription: { included: true },
        },
      ],
    },
  );

  const entry = merged[0];
  assert.deepEqual(entry.supported_parameters, ['temperature', 'top_p', 'min_p', 'presence_penalty']);
  assert.equal(entry.sampling_parameters.status, 'declared');
  assert.ok(entry.sampling_parameters.supported_parameters.includes('min_p'));
  assert.ok(entry.sampling_parameters.provider_supported_parameters.includes('repetition_penalty'));
});

test('Model-Aware Coupled Sampler Spice math across open_rp, claude, openai_reasoning, and thinking regimes', () => {
  // 1. open_rp: inverse tail-coupling (hotter temp raises min_p & trims top_p, caps rep_pen <= 1.06)
  const openMeta = {
    id: 'deepseek/deepseek-v4-flash',
    supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty'],
    sampling_parameters: { status: 'declared', supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty'] },
  };
  assert.equal(classifySamplerRegime('deepseek/deepseek-v4-flash', openMeta), 'open_rp');
  assert.equal(classifySamplerRegime('openai/gpt-5-chat-latest'), 'open_rp');

  const coolRoll = computeSlotSamplerSpice({
    modelId: 'deepseek/deepseek-v4-flash',
    modelMeta: openMeta,
    baseSettings: { temp_openai: 0.95 },
    spiceMode: 'wildcard',
    rng: () => 0.05, // cool end ~0.78
  });
  const hotRoll = computeSlotSamplerSpice({
    modelId: 'deepseek/deepseek-v4-flash',
    modelMeta: openMeta,
    baseSettings: { temp_openai: 0.95 },
    spiceMode: 'wildcard',
    rng: () => 0.95, // hot end ~1.23
  });

  assert.ok(coolRoll.samplerOverrides.temperature >= 0.72 && coolRoll.samplerOverrides.temperature <= 0.85);
  assert.ok(hotRoll.samplerOverrides.temperature >= 1.15 && hotRoll.samplerOverrides.temperature <= 1.26);
  assert.ok(
    hotRoll.samplerOverrides.min_p > coolRoll.samplerOverrides.min_p,
    `Expected hotter temp (${hotRoll.samplerOverrides.temperature}) to raise min_p (${hotRoll.samplerOverrides.min_p} > ${coolRoll.samplerOverrides.min_p})`,
  );
  assert.ok(
    hotRoll.samplerOverrides.top_p < coolRoll.samplerOverrides.top_p,
    `Expected hotter temp to trim top_p (${hotRoll.samplerOverrides.top_p} < ${coolRoll.samplerOverrides.top_p})`,
  );
  assert.ok(hotRoll.samplerOverrides.min_p >= 0.02 && hotRoll.samplerOverrides.min_p <= 0.12);
  assert.ok(hotRoll.samplerOverrides.top_p >= 0.86 && hotRoll.samplerOverrides.top_p <= 0.98);
  assert.ok(hotRoll.samplerOverrides.presence_penalty >= 0 && hotRoll.samplerOverrides.presence_penalty <= 0.30);
  assert.ok(hotRoll.samplerOverrides.frequency_penalty >= 0 && hotRoll.samplerOverrides.frequency_penalty <= 0.25);
  assert.ok(hotRoll.samplerOverrides.repetition_penalty >= 1.00 && hotRoll.samplerOverrides.repetition_penalty <= 1.06);

  const openPayload = applySamplerOverridesToPayload(
    { model: 'deepseek/deepseek-v4-flash', temperature: 0.9, top_p: 0.95, top_a: 0.5 },
    hotRoll,
  );
  assert.equal('top_a' in openPayload, false, 'top_a must be stripped');
  assert.equal(openPayload.temperature, hotRoll.samplerOverrides.temperature);
  assert.equal(openPayload.min_p, hotRoll.samplerOverrides.min_p);

  // 2. claude: varies temperature ONLY ([0.65, 1.0]) and strips top_p / min_p / penalties
  assert.equal(classifySamplerRegime('anthropic/claude-sonnet-4'), 'claude');
  const claudeRoll = computeSlotSamplerSpice({
    modelId: 'anthropic/claude-sonnet-4',
    baseSettings: { temp_openai: 0.9, top_p_openai: 0.95 },
    spiceMode: 'wildcard',
    rng: () => 0.7,
  });
  assert.equal(claudeRoll.regime, 'claude');
  assert.deepEqual(Object.keys(claudeRoll.samplerOverrides), ['temperature']);
  assert.ok(claudeRoll.samplerOverrides.temperature >= 0.65 && claudeRoll.samplerOverrides.temperature <= 1.0);
  assert.ok(claudeRoll.samplerSummary.includes('Claude-safe'));

  const claudePayload = applySamplerOverridesToPayload(
    {
      model: 'anthropic/claude-sonnet-4',
      temperature: 1.0,
      top_p: 0.95,
      min_p: 0.05,
      top_k: 40,
      repetition_penalty: 1.05,
      presence_penalty: 0.2,
      frequency_penalty: 0.1,
    },
    claudeRoll,
  );
  assert.equal(claudePayload.temperature, claudeRoll.samplerOverrides.temperature);
  for (const forbidden of ['top_p', 'min_p', 'top_k', 'top_a', 'repetition_penalty', 'presence_penalty', 'frequency_penalty']) {
    assert.equal(forbidden in claudePayload, false, `Claude payload must omit ${forbidden}`);
  }

  // 3. openai_reasoning: varies reasoning_effort and omits temperature/top_p
  assert.equal(classifySamplerRegime('openai/gpt-5'), 'openai_reasoning');
  assert.equal(classifySamplerRegime('openai/o3-mini'), 'openai_reasoning');
  assert.equal(
    classifySamplerRegime('custom/reasoner-x', {
      supported_parameters: ['reasoning_effort', 'max_tokens'],
      sampling_parameters: { status: 'declared', supported_parameters: ['max_tokens'] },
    }),
    'openai_reasoning',
  );
  const gpt5Grounded = computeSlotSamplerSpice({
    modelId: 'openai/gpt-5',
    samplerProfile: 'grounded',
  });
  const gpt5Balanced = computeSlotSamplerSpice({
    modelId: 'openai/gpt-5',
    samplerProfile: 'balanced',
  });
  const gpt5Expressive = computeSlotSamplerSpice({
    modelId: 'openai/gpt-5',
    samplerProfile: 'expressive',
  });
  assert.equal(gpt5Grounded.samplerOverrides.reasoning_effort, 'low');
  assert.equal(gpt5Balanced.samplerOverrides.reasoning_effort, 'medium');
  assert.equal(gpt5Expressive.samplerOverrides.reasoning_effort, 'high');
  assert.equal(gpt5Expressive.samplerSummary, 'effort:high');

  const gpt5Payload = applySamplerOverridesToPayload(
    { model: 'openai/gpt-5', temperature: 1.0, top_p: 0.95, min_p: 0.05 },
    gpt5Expressive,
  );
  assert.equal(gpt5Payload.reasoning_effort, 'high');
  assert.equal('temperature' in gpt5Payload, false);
  assert.equal('top_p' in gpt5Payload, false);

  // 4. thinking: clamps temperature to [0.65, 0.95] with light presence_penalty [0, 0.20]
  assert.equal(classifySamplerRegime('deepseek/deepseek-v4:thinking'), 'thinking');
  for (const rVal of [0.0, 0.5, 1.0]) {
    const thinkRoll = computeSlotSamplerSpice({
      modelId: 'deepseek/deepseek-v4:thinking',
      spiceMode: 'wildcard',
      rng: () => rVal,
    });
    assert.equal(thinkRoll.regime, 'thinking');
    assert.ok(
      thinkRoll.samplerOverrides.temperature >= 0.65 && thinkRoll.samplerOverrides.temperature <= 0.95,
      `Thinking temperature ${thinkRoll.samplerOverrides.temperature} out of [0.65, 0.95]`,
    );
    assert.ok(
      thinkRoll.samplerOverrides.presence_penalty >= 0 && thinkRoll.samplerOverrides.presence_penalty <= 0.2,
    );
  }
});

test('Sampler Arena 3-slot builder keeps distinct profiles, masks in Blind Mode, saves swipe metadata, and applies winning samplers', async () => {
  const slots = buildSamplerArenaSlots({ modelId: 'deepseek/deepseek-v4-flash', presetName: null });
  assert.equal(slots.length, 3);
  assert.deepEqual(
    slots.map((s) => s.samplerProfile),
    ['grounded', 'balanced', 'expressive'],
  );

  // Deduplication keeps all 3 same-model slots because samplerProfile differs
  const deduped = dedupeArenaSlots(slots, 'Default');
  assert.equal(deduped.length, 3);

  // When spiceMode is active, even identical (modelId, presetName) slots without profiles stay distinct
  const spiceSlots = dedupeArenaSlots(
    [
      { id: 's1', modelId: 'deepseek/deepseek-v4-flash', presetName: null },
      { id: 's2', modelId: 'deepseek/deepseek-v4-flash', presetName: null },
    ],
    'Default',
    { allowDuplicatePairs: true },
  );
  assert.equal(spiceSlots.length, 2);

  // Run Sampler Arena in Blind Mode and verify distinct wire payloads, blind masking, commit metadata, and Apply Samplers
  const sentPayloads = [];
  const oaiSettings = {
    chat_completion_source: 'nanogpt',
    nanogpt_model: 'deepseek/deepseek-v4-flash',
    preset_settings_openai: 'Default',
    temp_openai: 0.95,
    top_p_openai: 0.95,
    min_p_openai: 0.05,
    presence_penalty_openai: 0,
    frequency_penalty_openai: 0,
    repetition_penalty_openai: 1,
    stream_openai: false,
  };
  const context = {
    name1: 'Dan',
    name2: 'Megumin',
    chat: [{ name: 'Dan', is_user: true, is_system: false, mes: 'Cast a spell!' }],
    chatCompletionSettings: oaiSettings,
    extensionSettings: {},
    saveSettingsDebounced() {},
    async saveChat() {},
    addOneMessage() {},
  };
  const openaiMod = { oai_settings: oaiSettings };
  const settings = normalizeSettings({ blindMode: true });
  const catalogMap = new Map([
    [
      'deepseek/deepseek-v4-flash',
      {
        id: 'deepseek/deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        tier: 'sub',
        supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty'],
        sampling_parameters: { status: 'declared', supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty'] },
      },
    ],
  ]);

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentPayloads.push(body);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: `Response at T=${body.temperature}` } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const { runState, completionPromise } = await launchParallelArenaRun({
    slots,
    catalogMap,
    settings,
    context,
    openaiMod,
    fetchImpl: mockFetch,
    skipUserSubmit: true,
  });
  await completionPromise;

  assert.equal(sentPayloads.length, 3);
  const temps = sentPayloads.map((p) => p.temperature).sort((a, b) => a - b);
  assert.deepEqual(temps, [0.78, 0.95, 1.2]);

  // Verify expressive payload has raised min_p and trimmed top_p
  const expressivePayload = sentPayloads.find((p) => p.temperature === 1.2);
  assert.equal(expressivePayload.min_p, 0.09);
  assert.equal(expressivePayload.top_p, 0.89);
  assert.equal(expressivePayload.presence_penalty, 0.22);

  // Verify Blind Mode hides samplerSummary & profile badge until revealed
  const expressiveCand = runState.candidates.find((c) => c.samplerProfile === 'expressive');
  assert.ok(expressiveCand);
  const blindMeta = getCandidateDisplayMeta(expressiveCand, true);
  assert.equal(blindMeta.profileBadge, '');
  assert.equal(blindMeta.samplerBadge, '');
  assert.ok(!blindMeta.title.includes('DeepSeek'));

  const revealedMeta = getCandidateDisplayMeta(expressiveCand, false);
  assert.ok(revealedMeta.profileBadge.includes('Expressive'));
  assert.ok(revealedMeta.samplerBadge.includes('T:1.20'));

  // Commit winner & verify sampler_summary + sampler_overrides stored in swipe_info & message.extra
  const commitRes = await commitArenaWinner({
    runState,
    chosenCandidateId: expressiveCand.id,
    context,
    settings,
    openaiMod,
  });
  assert.ok(commitRes.message.extra.sampler_summary.includes('T:1.20'));
  assert.equal(commitRes.message.extra.sampler_overrides.temperature, 1.2);
  assert.equal(commitRes.message.extra.sampler_overrides.min_p, 0.09);
  assert.equal(commitRes.message.swipe_info.length, 3);
  assert.ok(commitRes.message.swipe_info.every((s) => Boolean(s.extra.sampler_summary)));

  // Apply Winning Samplers to active oai_settings & mock DOM inputs
  const domInputs = {
    temp_openai: { value: '0.95', dispatchEvent() {} },
    top_p_openai: { value: '0.95', dispatchEvent() {} },
    min_p_openai: { value: '0.05', dispatchEvent() {} },
    presence_penalty_openai: { value: '0', dispatchEvent() {} },
  };
  const applyRes = applySamplersToActiveSettings(expressiveCand.samplerOverrides, {
    context,
    openaiMod,
    doc: { getElementById: (id) => domInputs[id] || null },
  });
  assert.equal(applyRes.applied, true);
  assert.equal(oaiSettings.temp_openai, 1.2);
  assert.equal(oaiSettings.top_p_openai, 0.89);
  assert.equal(oaiSettings.min_p_openai, 0.09);
  assert.equal(oaiSettings.presence_penalty_openai, 0.22);
  assert.equal(domInputs.temp_openai.value, '1.2');
});

test('checkAndUpdateNanoArena handles isUpToDate: true, isUpToDate: false reload trigger, and name fallback', async () => {
  const toasts = [];
  let reloadCount = 0;
  const calls = [];

  const mockFetchUpToDate = async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (url === '/api/extensions/discover') {
      return new Response(
        JSON.stringify([{ name: 'third-party/SillyTavern-NanoArena', type: 'local' }]),
        { status: 200 },
      );
    }
    if (url === '/api/extensions/update') {
      const parsed = JSON.parse(init.body);
      // Simulate first attempt with third-party/ prefix failing, fallback succeeding
      if (parsed.extensionName === 'third-party/SillyTavern-NanoArena') {
        return new Response('Not found', { status: 404 });
      }
      return new Response(JSON.stringify({ isUpToDate: true, shortCommitHash: 'abc1234' }), {
        status: 200,
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const res1 = await checkAndUpdateNanoArena({
    context: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }) },
    fetchImpl: mockFetchUpToDate,
    onToast: (m) => toasts.push(m),
    reloadFn: () => {
      reloadCount += 1;
    },
    reloadDelayMs: 0,
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.isUpToDate, true);
  assert.equal(reloadCount, 0);
  assert.ok(toasts[0].includes('already on the latest commit'));
  assert.equal(calls[1].body.extensionName, 'third-party/SillyTavern-NanoArena');
  assert.equal(calls[2].body.extensionName, 'SillyTavern-NanoArena');

  // Now test isUpToDate: false -> triggers reload callback!
  const mockFetchUpdated = async (url) => {
    if (url === '/api/extensions/discover') {
      return new Response(
        JSON.stringify([{ name: 'third-party/SillyTavern-NanoArena', type: 'global' }]),
        { status: 200 },
      );
    }
    if (url === '/api/extensions/update') {
      return new Response(JSON.stringify({ isUpToDate: false, shortCommitHash: '9f8e7d6' }), {
        status: 200,
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const res2 = await checkAndUpdateNanoArena({
    context: {},
    fetchImpl: mockFetchUpdated,
    onToast: (m) => toasts.push(m),
    reloadFn: () => {
      reloadCount += 1;
    },
    reloadDelayMs: 0,
  });

  assert.equal(res2.ok, true);
  assert.equal(res2.isUpToDate, false);
  assert.equal(res2.shortCommitHash, '9f8e7d6');
  assert.equal(reloadCount, 1);
  assert.ok(toasts[1].includes('9f8e7d6'));
  assert.ok(toasts[1].includes('Reloading'));
});

test('healPresetAutoGuardGit detects .git-less Preset-Auto-Guard, deletes, reinstalls from GitHub, and runs once', async () => {
  const calls = [];
  const toasts = [];
  let saved = 0;

  const context = {
    extensionSettings: { PresetAutoGuard: { enabled: true, chomusuke: 'kept' } },
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'abc' }),
    saveSettingsDebounced() {
      saved += 1;
    },
  };
  const settings = normalizeSettings({});

  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init?.method || 'GET', body });
    if (url === '/api/extensions/discover') {
      return new Response(
        JSON.stringify([
          { name: 'third-party/SillyTavern-NanoArena', type: 'local' },
          { name: 'third-party/Preset-Auto-Guard', type: 'local' },
        ]),
        { status: 200 },
      );
    }
    if (url === '/api/extensions/version') {
      return new Response(
        JSON.stringify({ error: 'Extension source metadata is missing. Reinstall this extension to enable updates.' }),
        { status: 400 },
      );
    }
    if (url === '/api/extensions/delete') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url === '/api/extensions/install') {
      return new Response(
        JSON.stringify({ display_name: 'Preset Auto-Guard', version: '1.2.0', folderName: 'Preset-Auto-Guard' }),
        { status: 200 },
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const res = await healPresetAutoGuardGit({
    context,
    settings,
    fetchImpl: mockFetch,
    onToast: (m) => toasts.push(m),
  });

  assert.equal(res.found, true);
  assert.equal(res.healed, true);
  assert.equal(res.deleted, true);
  assert.equal(res.installed, true);
  assert.equal(res.remoteUrl, KNOWN_GIT_REPOS['Preset-Auto-Guard']);
  assert.equal(settings.presetAutoGuardGitHealed, true);
  assert.deepEqual(toasts, [PRESET_AUTO_GUARD_HEALED_TOAST]);
  assert.ok(saved >= 1);

  // Verify install targeted exact GitHub URL
  const installCall = calls.find((c) => c.url === '/api/extensions/install');
  assert.ok(installCall);
  assert.equal(installCall.body.url, 'https://github.com/dbailey412/Preset-Auto-Guard');
  assert.equal(installCall.body.global, false);
  assert.equal(installCall.body.branch, null);

  // Verify user's PresetAutoGuard settings were completely untouched
  assert.deepEqual(context.extensionSettings.PresetAutoGuard, { enabled: true, chomusuke: 'kept' });

  // Second call without force skips quietly
  const countBefore = calls.length;
  const second = await healPresetAutoGuardGit({
    context,
    settings,
    fetchImpl: mockFetch,
  });
  assert.equal(second.skipped, true);
  assert.equal(calls.length, countBefore);
});

test('healPresetAutoGuardGit marks healed quietly when Preset-Auto-Guard already has remoteUrl', async () => {
  const toasts = [];
  const calls = [];
  const settings = normalizeSettings({});
  const context = { saveSettingsDebounced() {} };

  const mockFetch = async (url) => {
    calls.push(url);
    if (url === '/api/extensions/discover') {
      return new Response(JSON.stringify([{ name: 'third-party/Preset-Auto-Guard', type: 'local' }]), {
        status: 200,
      });
    }
    if (url === '/api/extensions/version') {
      return new Response(
        JSON.stringify({
          currentBranchName: 'main',
          currentCommitHash: '1234567',
          isUpToDate: true,
          remoteUrl: 'https://github.com/dbailey412/Preset-Auto-Guard',
        }),
        { status: 200 },
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const res = await healPresetAutoGuardGit({
    context,
    settings,
    fetchImpl: mockFetch,
    onToast: (m) => toasts.push(m),
  });

  assert.equal(res.found, true);
  assert.equal(res.healed, false);
  assert.equal(res.alreadyLinked, true);
  assert.equal(settings.presetAutoGuardGitHealed, true);
  assert.equal(toasts.length, 0, 'Should not spam toast when already linked');
  assert.ok(!calls.includes('/api/extensions/delete'));
  assert.ok(!calls.includes('/api/extensions/install'));
});

test('prepareOpenAIMessages 4-tuple unwrapping & lowercase context.generate dryRun regression (20229.png)', async () => {
  const { captureAssembledMessages, commitArenaWinner, launchParallelArenaRun, sanitizeOpenAiMessages } =
    await import('../../src/arena-runner.js');

  // 1) Direct unit check on TauriTavern's `[chat, tokenCounts, toolData, assembly]` 4-tuple
  const tupleFromTauri = [
    [
      { role: 'system', content: 'You are Megumin.' },
      { role: 'user', content: 'Show me your staff!' },
    ],
    { main: 12, chatHistory: 8 },
    { tools: [], toolChoice: 'auto' },
    { sources: [], chatHistory: [] },
  ];
  const sanitized = sanitizeOpenAiMessages(tupleFromTauri);
  assert.deepEqual(sanitized, [
    { role: 'system', content: 'You are Megumin.' },
    { role: 'user', content: 'Show me your staff!' },
  ]);

  // 2) Fallback 1 (`prepareOpenAIMessages` returning 4-tuple when `generate` doesn't emit event)
  const fallbackMsgs = await captureAssembledMessages({
    context: { name2: 'Megumin', chat: [] },
    openaiMod: {
      async prepareOpenAIMessages() {
        return tupleFromTauri;
      },
    },
    timeoutMs: 25,
  });
  assert.equal(fallbackMsgs.length, 2);
  for (const m of fallbackMsgs) {
    assert.equal(typeof m.role, 'string');
    assert.equal(typeof m.content, 'string');
  }

  // 3) Lowercase `context.generate(type, opts, dryRun)` + Empty-chatbar automatic `swipe` reroll
  const generateCalls = [];
  const sentPayloads = [];
  const listeners = new Map();
  const mockContext = {
    name1: 'Dan',
    name2: 'Kimi',
    characterId: 0,
    characters: [{ name: 'Kimi', description: 'Cyberpunk netrunner', scenario: 'Neon alley' }],
    chat: [
      { name: 'Dan', is_user: true, is_system: false, mes: 'Hack the terminal.' },
      {
        name: 'Kimi',
        is_user: false,
        is_system: false,
        mes: 'Old reply that should be rerolled.',
        swipes: ['Old reply that should be rerolled.'],
        swipe_info: [{ send_date: '2026-12-27T00:00:00Z', extra: { model: 'old-model' } }],
        swipe_id: 0,
      },
    ],
    eventTypes: {
      CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
      MESSAGE_SWIPED: 'message_swiped',
    },
    eventSource: {
      once(evt, fn) {
        listeners.set(evt, fn);
      },
      removeListener(evt) {
        listeners.delete(evt);
      },
      async emit(evt, data) {
        const fn = listeners.get(evt);
        if (fn) fn(data);
      },
    },
    // Only lowercase `generate` (matching TauriTavern v2.5.1's `st-context.js`!), NO capital `Generate`
    async generate(type, opts, dryRunPositional) {
      generateCalls.push({ type, opts, dryRunPositional });
      const fn = listeners.get('chat_completion_prompt_ready');
      if (fn) {
        fn({
          chat: [
            { role: 'system', content: 'System prompt' },
            { role: 'user', content: 'Hack the terminal.' },
            // Simulate even an un-sliced chat + a preset assistant prefill at the end:
            { role: 'assistant', content: 'Old reply that should be rerolled.' },
            { role: 'assistant', content: '[Start scene:]' },
          ],
        });
      }
    },
    async saveChat() {},
    saveSettingsDebounced() {},
  };

  const emptyTextareaDoc = {
    getElementById(id) {
      if (id === 'send_textarea') return { value: '   ' };
      return null;
    },
  };

  const mockOpenaiMod = {
    oai_settings: {
      chat_completion_source: 'nanogpt',
      preset_settings_openai: 'DEUS.EX.MACHINA.V5.ST',
      temperature: 1.0,
    },
    openai_setting_names: {
      'DEUS.EX.MACHINA.V5.ST': 0,
      'Celia V5.4': 1,
    },
    openai_settings: [
      { temperature: 1.0, prompts: [] },
      {
        temperature: 0.95,
        prompts: [
          { identifier: 'main', role: 'system', content: 'Celia system prompt for {{char}}.', enabled: true },
          { identifier: 'chatHistory', marker: true, enabled: true },
          { identifier: 'prefill', role: 'assistant', content: '[Celia prefill]', enabled: true },
        ],
        prompt_order: [
          {
            character_id: 100001,
            order: [
              { identifier: 'main', enabled: true },
              { identifier: 'chatHistory', enabled: true },
              { identifier: 'prefill', enabled: true },
            ],
          },
        ],
      },
    ],
  };

  const catalogMap = new Map([
    ['moonshotai/kimi-k2.5', { id: 'moonshotai/kimi-k2.5', name: 'Kimi K2.5', tier: 'sub' }],
    ['z-ai/glm-5.4', { id: 'z-ai/glm-5.4', name: 'GLM 5.4', tier: 'sub' }],
  ]);

  const settings = normalizeSettings({ blindMode: false, samplerSpiceMode: 'off' });

  const { runState, completionPromise } = await launchParallelArenaRun({
    slots: [
      { id: 's1', modelId: 'moonshotai/kimi-k2.5', presetName: null },
      { id: 's2', modelId: 'z-ai/glm-5.4', presetName: 'Celia V5.4' },
    ],
    catalogMap,
    settings,
    context: mockContext,
    openaiMod: mockOpenaiMod,
    doc: emptyTextareaDoc,
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      sentPayloads.push(parsed);
      const reply = `Fresh reroll from ${parsed.model}`;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: reply } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  await completionPromise;

  assert.equal(runState.isReroll, true);
  assert.equal(runState.generationType, 'swipe');
  assert.equal(runState.submittedUserMessage, false);
  assert.equal(generateCalls.length, 1);
  assert.equal(generateCalls[0].type, 'swipe');
  assert.equal(generateCalls[0].dryRunPositional, true);

  // Both payloads must have strictly valid { role, content } messages, NO old AI reply, AND intact prefills!
  assert.equal(sentPayloads.length, 2);
  for (const payload of sentPayloads) {
    assert.ok(Array.isArray(payload.messages) && payload.messages.length >= 2);
    for (const msg of payload.messages) {
      assert.ok(!Array.isArray(msg));
      assert.equal(typeof msg.role, 'string');
      assert.equal(typeof msg.content, 'string');
      assert.notEqual(msg.content, 'Old reply that should be rerolled.');
    }
  }
  const activeSlotPayload = sentPayloads.find((p) => p.model === 'moonshotai/kimi-k2.5');
  assert.equal(activeSlotPayload.messages.at(-1).content, '[Start scene:]');
  const customSlotPayload = sentPayloads.find((p) => p.model === 'z-ai/glm-5.4');
  assert.equal(customSlotPayload.messages.at(-1).content, '[Celia prefill]');

  // Committing winner appends onto existing assistant message swipes rather than pushing a duplicate message
  const chosen = runState.candidates.find((c) => c.modelId === 'z-ai/glm-5.4');
  await commitArenaWinner({
    runState,
    chosenCandidateId: chosen.id,
    context: mockContext,
    settings,
    openaiMod: mockOpenaiMod,
    doc: emptyTextareaDoc,
    adoptPresetImpl: async () => ({ adopted: false }),
  });

  assert.equal(mockContext.chat.length, 2, 'Should replace/append swipes on message #1, not push message #2');
  assert.equal(mockContext.chat[1].swipes.length, 3, 'Original swipe + 2 new Arena rerolls');
  assert.equal(mockContext.chat[1].mes, 'Fresh reroll from z-ai/glm-5.4');
});
