import assert from 'node:assert/strict';
import test from 'node:test';

import { getCandidateDisplayMeta } from '../../src/arena-drawer.js';
import {
  buildModelGenerationRequest,
  buildSwipeCommitData,
  commitArenaWinner,
  launchParallelArenaRun,
} from '../../src/arena-runner.js';
import {
  DISPLAY_REGEX_INFO_TEXT,
  MEGUMIN_WARNING_TEXT,
  STITCH_MIXED_FORMAT_TIP_TEXT,
  WEEP_V4_WARNING_TEXT,
  adoptWinningPreset,
  analyzeLineupPresets,
  applyPresetOutputRegexes,
  assembleMessagesFromPresetObject,
  compileSlotGenerationRequest,
  detectPresetCompanionWarning,
  detectStitchMixedFormatWarning,
  listAvailablePresets,
} from '../../src/preset-assembler.js';
import {
  addArenaSlot,
  applyArenaPreset,
  dedupeArenaSlots,
  getComboLeaderboardRows,
  getLeaderboardRows,
  normalizeSettings,
  saveArenaPreset,
  updateArenaSlotPreset,
} from '../../src/settings.js';

function makePresetDef(name, { sysPrompt, temp, topP = 0.95, depthPrompt = null, regexScripts = [] }) {
  const prompts = [
    {
      identifier: 'main',
      name: 'Main Prompt',
      role: 'system',
      content: sysPrompt,
      enabled: true,
    },
    {
      identifier: 'charDescription',
      name: 'Char Description',
      marker: true,
      enabled: true,
    },
    {
      identifier: 'chatHistory',
      name: 'Chat History',
      marker: true,
      enabled: true,
    },
  ];
  const order = [
    { identifier: 'main', enabled: true },
    { identifier: 'charDescription', enabled: true },
    { identifier: 'chatHistory', enabled: true },
  ];

  if (depthPrompt) {
    prompts.push({
      identifier: 'depth_note',
      name: 'Depth Note',
      role: depthPrompt.role || 'system',
      content: depthPrompt.content,
      injection_position: 1,
      injection_depth: depthPrompt.depth ?? 1,
      injection_order: 100,
      enabled: true,
    });
    order.push({ identifier: 'depth_note', enabled: true });
  }

  return {
    name,
    temp_openai: temp,
    top_p_openai: topP,
    openai_max_tokens: 768,
    prompts,
    prompt_order: [{ character_id: 100001, order }],
    extensions: {
      regex_scripts: regexScripts,
    },
  };
}

function makeMockOpenAiMod() {
  const celia = makePresetDef('Celia V5.4', {
    sysPrompt: 'CELIA_SYSTEM_PROMPT for {{char}} and {{user}}',
    temp: 1.05,
    topP: 0.92,
    depthPrompt: { content: 'CELIA_INCHAT_DEPTH_CUE', depth: 1, role: 'system' },
    regexScripts: [
      {
        findRegex: '/\\[CELIA_PERM\\]/g',
        replaceString: '',
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
      },
      {
        findRegex: '/\\[CELIA_DISPLAY\\]/g',
        replaceString: '✨',
        placement: [2],
        disabled: false,
        markdownOnly: true,
        promptOnly: false,
      },
      {
        findRegex: '/\\[CELIA_PROMPT_ONLY\\]/g',
        replaceString: 'SHOULD_NOT_RUN',
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: true,
      },
    ],
  });

  const frankenstein = makePresetDef('Freaky Frankenstein 5.8', {
    sysPrompt: 'FRANKENSTEIN_SYSTEM_PROMPT for {{char}}',
    temp: 1.25,
    topP: 0.98,
  });

  const deus = makePresetDef('DEUS EX MACHINA V5.0', {
    sysPrompt: 'DEUS_SYSTEM_PROMPT for {{char}}',
    temp: 0.72,
    topP: 0.85,
  });

  const defaultPreset = makePresetDef('Default', {
    sysPrompt: 'DEFAULT_SYSTEM_PROMPT',
    temp: 0.9,
  });

  return {
    oai_settings: {
      chat_completion_source: 'nanogpt',
      nanogpt_model: 'deepseek/deepseek-v4-pro-0813',
      nanogpt_provider: '',
      nanogpt_payg_override: false,
      preset_settings_openai: 'Default',
      temp_openai: 0.9,
      openai_max_tokens: 512,
      stream_openai: true,
    },
    openai_setting_names: {
      Default: 0,
      'Celia V5.4': 1,
      'Freaky Frankenstein 5.8': 2,
      'DEUS EX MACHINA V5.0': 3,
    },
    openai_settings: [defaultPreset, celia, frankenstein, deus],
    async createGenerationParameters(settings, model, _type, messages) {
      return {
        stream: true,
        generate_data: {
          model,
          messages,
          temperature: settings.temp_openai,
          top_p: settings.top_p_openai,
          max_tokens: settings.openai_max_tokens,
          stream: true,
          chat_completion_source: settings.chat_completion_source,
          nanogpt_payg_override: Boolean(settings.nanogpt_payg_override),
        },
      };
    },
  };
}

test('Legacy arenaModels migration, same-model Preset Arena slots, and deduplication', () => {
  // Migrate from v1/v2 settings without arenaSlots
  const migrated = normalizeSettings({
    arenaModels: ['model/alpha', 'model/beta'],
    arenaPresets: [{ id: 'old-pair', name: 'Old Pair', models: ['model/alpha', 'model/beta'] }],
  });

  assert.equal(migrated.arenaSlots.length, 2);
  assert.deepEqual(migrated.arenaModels, ['model/alpha', 'model/beta']);
  assert.equal(migrated.arenaSlots[0].modelId, 'model/alpha');
  assert.equal(migrated.arenaSlots[0].presetName, null);
  assert.equal(migrated.autoAdoptWinningPreset, true);
  assert.equal(migrated.arenaPresets[0].slots.length, 2);

  // Same modelId allowed when effective presetName differs, exact duplicates rejected
  const deduped = dedupeArenaSlots(
    [
      { id: 's1', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'Celia V5.4' },
      { id: 's2', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'Freaky Frankenstein 5.8' },
      { id: 's3', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'Celia V5.4' }, // duplicate
      { id: 's4', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: null }, // effective = 'Default'
      { id: 's5', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'Default' }, // duplicate of effective 'Default'
    ],
    'Default',
  );
  assert.equal(deduped.length, 3);
  assert.deepEqual(
    deduped.map((s) => s.presetName),
    ['Celia V5.4', 'Freaky Frankenstein 5.8', null],
  );

  // addArenaSlot auto-picks next unused preset when adding same model
  const st = normalizeSettings({ arenaModels: ['deepseek/deepseek-v4-pro-0813'] });
  const addRes = addArenaSlot(st, {
    modelId: 'deepseek/deepseek-v4-pro-0813',
    presetName: null,
    activePresetName: 'Default',
    availablePresets: ['Default', 'Celia V5.4', 'Freaky Frankenstein 5.8'],
  });
  assert.equal(addRes.added, true);
  assert.equal(addRes.slot.presetName, 'Celia V5.4');
  assert.deepEqual(st.arenaModels, [
    'deepseek/deepseek-v4-pro-0813',
    'deepseek/deepseek-v4-pro-0813',
  ]);

  // Reject changing slot preset to create an exact duplicate pair
  const dupUpdate = updateArenaSlotPreset(st, addRes.slot.id, 'Default', 'Default');
  assert.equal(dupUpdate.updated, false);
  assert.equal(dupUpdate.reason, 'duplicate');

  // Saved named lineups preserve full slots (modelId + presetName)
  const saved = saveArenaPreset(st, 'Preset Trio', st.arenaSlots);
  assert.equal(saved.slots.length, 2);
  assert.equal(saved.slots[1].presetName, 'Celia V5.4');

  const cleared = normalizeSettings({ arenaPresets: st.arenaPresets });
  applyArenaPreset(cleared, saved.id, 'Default');
  assert.equal(cleared.arenaSlots.length, 2);
  assert.equal(cleared.arenaSlots[1].presetName, 'Celia V5.4');
});

test('Per-slot headless prompt & sampler compilation runs concurrently without mutating global oai_settings', async () => {
  const openaiMod = makeMockOpenAiMod();
  const context = {
    name1: 'Dan',
    name2: 'Lyra',
    characterId: 0,
    characters: [{ description: 'Lyra is a sharp-witted mage.' }],
    chat: [
      { name: 'Lyra', is_user: false, mes: 'The storm approaches.' },
      { name: 'Dan', is_user: true, mes: 'Let us head inside.' },
    ],
    chatCompletionSettings: openaiMod.oai_settings,
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    saveSettingsDebounced() {},
  };

  // Verify preset discovery
  const presets = listAvailablePresets(openaiMod, null);
  assert.deepEqual(presets, [
    'Celia V5.4',
    'Default',
    'DEUS EX MACHINA V5.0',
    'Freaky Frankenstein 5.8',
  ]);

  // Verify deterministic fallback assembler expands macros & injects depth prompt + director note
  const celiaMsgs = assembleMessagesFromPresetObject({
    presetObj: openaiMod.openai_settings[1],
    context,
    baselineMessages: [],
    directorNote: 'Keep tension subtle',
  });
  assert.equal(celiaMsgs[0].content, 'CELIA_SYSTEM_PROMPT for Lyra and Dan');
  assert.ok(celiaMsgs.some((m) => m.content.includes('Lyra is a sharp-witted mage.')));
  assert.ok(celiaMsgs.some((m) => m.content === 'CELIA_INCHAT_DEPTH_CUE'));
  assert.ok(celiaMsgs.at(-1).content.includes('Keep tension subtle'));

  // Run true parallel 3-preset same-model Arena
  const sentPayloads = [];
  const fetchImpl = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    sentPayloads.push(body);
    const sys = body.messages[0]?.content || '';
    const reply = sys.includes('CELIA')
      ? '[CELIA_PERM] [CELIA_DISPLAY] Celia reply.'
      : sys.includes('FRANKENSTEIN')
        ? 'Frankenstein reply.'
        : 'Deus reply.';
    return new Response(
      JSON.stringify({ choices: [{ message: { content: reply } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const settings = normalizeSettings({ blindMode: false });
  const catalogMap = new Map([
    [
      'deepseek/deepseek-v4-pro-0813',
      { id: 'deepseek/deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro', tier: 'sub' },
    ],
  ]);

  const { runState, completionPromise } = await launchParallelArenaRun({
    slots: [
      { id: 'slot-1', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'Celia V5.4' },
      { id: 'slot-2', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'Freaky Frankenstein 5.8' },
      { id: 'slot-3', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'DEUS EX MACHINA V5.0' },
    ],
    catalogMap,
    settings,
    context,
    openaiMod,
    fetchImpl,
    doc: null,
    skipUserSubmit: true,
    directorNote: 'Notice the flickering candle',
  });

  await completionPromise;

  assert.equal(sentPayloads.length, 3);
  assert.equal(openaiMod.oai_settings.preset_settings_openai, 'Default', 'Global active preset must NEVER be mutated');
  assert.equal(openaiMod.oai_settings.temp_openai, 0.9, 'Global temp_openai must NEVER be mutated');

  const temps = sentPayloads.map((p) => p.temperature).sort((a, b) => a - b);
  assert.deepEqual(temps, [0.72, 1.05, 1.25]);

  const sysPrompts = sentPayloads.map((p) => p.messages[0].content);
  assert.ok(sysPrompts.some((s) => s.includes('CELIA_SYSTEM_PROMPT')));
  assert.ok(sysPrompts.some((s) => s.includes('FRANKENSTEIN_SYSTEM_PROMPT')));
  assert.ok(sysPrompts.some((s) => s.includes('DEUS_SYSTEM_PROMPT')));
  for (const p of sentPayloads) {
    assert.ok(
      p.messages.some((m) => m.content.includes('Notice the flickering candle')),
      'Director Note should flow into every custom preset slot',
    );
  }
  assert.equal(runState.hasMixedPresets, true);

  // Verify TauriTavern native headless compiler primary path (`assembleOpenAIChatCompletionPrompt`)
  let nativeCompilerCalled = false;
  openaiMod.assembleOpenAIChatCompletionPrompt = async ({ settings: s, macroContext }) => {
    nativeCompilerCalled = true;
    assert.ok(macroContext && typeof macroContext === 'object');
    assert.equal(s.preset_settings_openai, 'Celia V5.4');
    return [{ role: 'system', content: 'NATIVE_HEADLESS_CELIA' }];
  };
  const nativeCompiled = await compileSlotGenerationRequest({
    slot: { id: 's1', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: 'Celia V5.4' },
    modelId: 'deepseek/deepseek-v4-pro-0813',
    tier: 'sub',
    baselineMessages: [{ role: 'user', content: 'Hi' }],
    baseOaiSettings: openaiMod.oai_settings,
    context,
    openaiMod,
    buildRequestImpl: buildModelGenerationRequest,
    doc: null,
  });
  assert.equal(nativeCompilerCalled, true);
  assert.equal(nativeCompiled.generateData.messages[0].content, 'NATIVE_HEADLESS_CELIA');
  assert.equal(nativeCompiled.generateData.temperature, 1.05);
});

test('Scoped preset regexes, Blind Mode masking of model+preset, swipe_info.extra.preset & autoAdoptWinningPreset', async () => {
  const openaiMod = makeMockOpenAiMod();
  const celiaPreset = openaiMod.openai_settings[1];

  // Scoped regex preview vs commit
  const raw = '[CELIA_PERM] [CELIA_DISPLAY] [CELIA_PROMPT_ONLY] Hello.';
  const displayOut = applyPresetOutputRegexes(raw, { presetObj: celiaPreset, forDisplayOnly: true });
  assert.equal(displayOut, ' ✨ [CELIA_PROMPT_ONLY] Hello.');
  const commitOut = applyPresetOutputRegexes(raw, { presetObj: celiaPreset, forDisplayOnly: false });
  assert.equal(commitOut, ' [CELIA_DISPLAY] [CELIA_PROMPT_ONLY] Hello.');

  // Blind Mode masks BOTH model name AND preset name
  const cand = {
    id: 'c-celia',
    letter: 'A',
    modelId: 'deepseek/deepseek-v4-pro-0813',
    modelName: 'DeepSeek V4 Pro',
    tier: 'sub',
    presetName: 'Celia V5.4',
    effectivePresetName: 'Celia V5.4',
    usesCustomPreset: true,
    presetObj: celiaPreset,
    status: 'done',
    content: '[CELIA_PERM] Celia prose.',
    startedAt: Date.now() - 500,
    finishedAt: Date.now(),
  };

  const masked = getCandidateDisplayMeta(cand, true);
  assert.equal(masked.title, 'Candidate A');
  assert.equal(masked.presetBadge, '');
  assert.ok(!masked.subtitle.includes('Celia'));
  assert.ok(!masked.subtitle.includes('DeepSeek'));

  const revealed = getCandidateDisplayMeta(cand, false);
  assert.equal(revealed.title, 'DeepSeek V4 Pro');
  assert.match(revealed.presetBadge, /Preset: Celia V5\.4/);

  // Commit persists swipe_info.extra.preset, message.extra.preset, combo leaderboard & calls adoptPreset
  const cand2 = {
    ...cand,
    id: 'c-deus',
    letter: 'B',
    presetName: 'DEUS EX MACHINA V5.0',
    effectivePresetName: 'DEUS EX MACHINA V5.0',
    presetObj: openaiMod.openai_settings[3],
    content: 'Deus prose.',
  };

  const commitData = await buildSwipeCommitData({
    candidates: [cand, cand2],
    chosenCandidateId: 'c-celia',
    source: 'nanogpt',
    characterName: 'Lyra',
  });
  assert.equal(commitData.message.mes.trim(), 'Celia prose.');
  assert.equal(commitData.message.extra.preset, 'Celia V5.4');
  assert.equal(commitData.message.swipe_info[0].extra.preset, 'Celia V5.4');
  assert.equal(commitData.message.swipe_info[1].extra.preset, 'DEUS EX MACHINA V5.0');

  // Test adoptWinningPreset calling presetManager.selectPreset
  const selectedPresets = [];
  const adoptRes = await adoptWinningPreset('Celia V5.4', {
    context: { chatCompletionSettings: openaiMod.oai_settings },
    openaiMod,
    doc: null,
    importImpl: async (spec) => {
      assert.equal(spec, '/scripts/preset-manager.js');
      return {
        getPresetManager(type) {
          assert.equal(type, 'openai');
          return {
            async selectPreset(name) {
              selectedPresets.push(name);
            },
          };
        },
      };
    },
  });
  assert.equal(adoptRes.adopted, true);
  assert.equal(adoptRes.method, 'presetManager');
  assert.deepEqual(selectedPresets, ['Celia V5.4']);

  // Test commitArenaWinner auto-adopt ON vs OFF + combo leaderboard
  const settings = normalizeSettings({ autoAdoptWinningPreset: true });
  const adoptedInCommit = [];
  const ctx = {
    name2: 'Lyra',
    chat: [{ name: 'Dan', is_user: true, mes: 'Hi' }],
    chatCompletionSettings: openaiMod.oai_settings,
    async saveChat() {},
    saveSettingsDebounced() {},
  };

  const commitRes = await commitArenaWinner({
    runState: {
      source: 'nanogpt',
      activePresetName: 'Default',
      submittedUserMessage: true,
      wasBlind: true,
      candidates: [cand, cand2],
    },
    chosenCandidateId: 'c-celia',
    context: ctx,
    settings,
    openaiMod,
    doc: null,
    adoptPresetImpl: async (name) => {
      adoptedInCommit.push(name);
      return { adopted: true, presetName: name };
    },
  });

  assert.equal(commitRes.adoptedPreset, 'Celia V5.4');
  assert.deepEqual(adoptedInCommit, ['Celia V5.4']);

  const modelLb = getLeaderboardRows(settings);
  assert.equal(modelLb[0].lastWinningPreset, 'Celia V5.4');
  const comboLb = getComboLeaderboardRows(settings);
  assert.equal(comboLb.length, 2);
  assert.equal(comboLb[0].presetName, 'Celia V5.4');
  assert.equal(comboLb[0].wins, 1);
  assert.equal(comboLb[0].blindWins, 1);

  // When autoAdoptWinningPreset is false, adoptPresetImpl must NOT be called
  settings.autoAdoptWinningPreset = false;
  adoptedInCommit.length = 0;
  const commitOff = await commitArenaWinner({
    runState: {
      source: 'nanogpt',
      activePresetName: 'Default',
      submittedUserMessage: true,
      wasBlind: false,
      candidates: [cand, cand2],
    },
    chosenCandidateId: 'c-celia',
    context: ctx,
    settings,
    openaiMod,
    doc: null,
    adoptPresetImpl: async (name) => {
      adoptedInCommit.push(name);
      return { adopted: true, presetName: name };
    },
  });
  assert.equal(commitOff.adoptedPreset, null);
  assert.deepEqual(adoptedInCommit, []);
});

test('Contextual disclaimers: Megumin*, Weep v4*, Weep v3.1/Celia safe, and Stitch mixed-format/HUD detection', () => {
  // Megumin warns when active is not Megumin
  const megWarn = detectPresetCompanionWarning('Megumin Suite v2', 'Celia V5.4', true);
  assert.equal(megWarn?.kind, 'megumin');
  assert.equal(megWarn?.message, MEGUMIN_WARNING_TEXT);

  // Megumin does NOT warn when Megumin is active and not mixed
  assert.equal(detectPresetCompanionWarning('Megumin Suite v2', 'Megumin Suite v2', false), null);

  // Weep v4 warns when mixed or not active
  const weep4Warn = detectPresetCompanionWarning('weep-v4.2', 'Celia V5.4', true);
  assert.equal(weep4Warn?.kind, 'weep-v4');
  assert.equal(weep4Warn?.message, WEEP_V4_WARNING_TEXT);
  assert.equal(detectPresetCompanionWarning('Weep v4.0', 'Default', false)?.kind, 'weep-v4');

  // Weep v3.1 and Celia return null (zero clutter!)
  assert.equal(detectPresetCompanionWarning('Weep v3.1', 'Celia V5.4', true), null);
  assert.equal(detectPresetCompanionWarning('Celia V5.4', 'Default', true), null);

  // Lineup analysis triggers display-regex info note ONLY when mixed or custom override
  const plainAnalysis = analyzeLineupPresets(
    [
      { id: 's1', modelId: 'm1', presetName: null },
      { id: 's2', modelId: 'm2', presetName: null },
    ],
    'Celia V5.4',
  );
  assert.equal(plainAnalysis.showDisplayRegexInfo, false);
  assert.equal(plainAnalysis.companionWarnings.length, 0);

  const mixedAnalysis = analyzeLineupPresets(
    [
      { id: 's1', modelId: 'm1', presetName: 'Celia V5.4' },
      { id: 's2', modelId: 'm1', presetName: 'Megumin Suite' },
    ],
    'Default',
  );
  assert.equal(mixedAnalysis.showDisplayRegexInfo, true);
  assert.equal(mixedAnalysis.companionWarnings.length, 1);
  assert.equal(mixedAnalysis.companionWarnings[0].kind, 'megumin');
  assert.ok(DISPLAY_REGEX_INFO_TEXT.includes('Display-only styling regexes'));

  // Stitch mixed-preset / mismatched HUD disclaimer
  assert.equal(
    detectStitchMixedFormatWarning([
      { presetName: 'Celia V5.4', text: 'Pure prose A.' },
      { presetName: 'Celia V5.4', text: 'Pure prose B.' },
    ]),
    null,
  );
  assert.equal(
    detectStitchMixedFormatWarning([
      { presetName: 'Celia V5.4', text: 'Pure prose A.' },
      { presetName: 'DEUS EX MACHINA V5.0', text: 'Pure prose B.' },
    ]),
    STITCH_MIXED_FORMAT_TIP_TEXT,
  );
  assert.equal(
    detectStitchMixedFormatWarning([
      { presetName: 'Celia V5.4', text: '<details><summary>HUD</summary>HP 100</details>\nProse A.' },
      { presetName: 'Celia V5.4', text: 'Pure prose B without HUD.' },
    ]),
    STITCH_MIXED_FORMAT_TIP_TEXT,
  );
});
