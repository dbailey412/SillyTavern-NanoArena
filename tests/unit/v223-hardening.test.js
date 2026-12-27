import assert from 'node:assert/strict';
import test from 'node:test';

import {
  renderCandidatePreviewHtml,
  sanitizeRichPreviewHtml,
  scopeCardCss,
  stripTrailingUnclosedStyleOrSvg,
} from '../../src/arena-drawer.js';
import {
  createArenaRecoveryStore,
  rehydrateArenaRunSnapshot,
} from '../../src/arena-recovery.js';
import {
  commitArenaWinner,
  launchParallelArenaRun,
} from '../../src/arena-runner.js';
import { fetchNanoGptCatalog } from '../../src/catalog.js';
import {
  applyPresetOutputRegexes,
  compileSlotGenerationRequest,
  stripTrailingAssistantReply,
} from '../../src/preset-assembler.js';
import {
  applyModelReasoningGuard,
  classifyModelReasoning,
  getSlotReasoningSelectSpec,
} from '../../src/reasoning.js';
import {
  commitRevisedSwipe,
  runExpandOutline,
  runSurgicalRevise,
} from '../../src/revise-runner.js';
import {
  applySamplersToActiveSettings,
  classifySamplerRegime,
  computeSlotSamplerSpice,
  sanitizeOutboundSamplersForModel,
} from '../../src/sampler-spice.js';
import { healPresetAutoGuardGit } from '../../src/self-update.js';
import {
  addArenaSlot,
  dedupeArenaSlots,
  normalizeSettings,
  updateArenaSlotPreset,
} from '../../src/settings.js';
import {
  fetchWithWatchdog,
  readChatCompletionResponse,
} from '../../src/sse-parser.js';
import {
  buildDonorsFromArenaRun,
  commitArenaStitchedResult,
  commitSwipesStitchedResult,
  splitDialogue,
} from '../../src/stitch-engine.js';
import { createWakeLockController } from '../../src/wake-lock.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('[C2] Fallback HTML sanitizer blocks XSS bypasses without DOMPurify & scopes card <style> rules', () => {
  const savedPurify = globalThis.DOMPurify;
  globalThis.DOMPurify = undefined;
  try {
    const xssPayload = [
      '<img/src=x/onerror=alert(1)>',
      '<script>window.pwn=1</script >',
      '<svg onload="alert(2)"><use href="https://evil.test/s.svg#x"></use><use href="#safe-id"></use></svg>',
      '<a href="jav&#x09;ascript:alert(3)">trap</a>',
      '<a href="https://example.com/ok">ok</a>',
      '<iframe srcdoc="<script>alert(4)</script>"',
    ].join('');

    const cleaned = sanitizeRichPreviewHtml(xssPayload);
    assert.ok(!/onerror/i.test(cleaned), 'Slash-delimited onerror must be stripped');
    assert.ok(!/<script/i.test(cleaned) && !cleaned.includes('window.pwn'), '<script > must be stripped');
    assert.ok(!/onload/i.test(cleaned), '<svg onload> must be stripped');
    assert.ok(!/evil\.test/i.test(cleaned), 'External <use href> must be stripped');
    assert.ok(cleaned.includes('href="#safe-id"'), 'Internal #fragment <use> should be preserved');
    assert.ok(!/javascript:/i.test(cleaned), 'Entity-encoded javascript: href must be stripped');
    assert.ok(cleaned.includes('href="https://example.com/ok"'), 'Safe https href preserved');
    assert.ok(!/<iframe/i.test(cleaned), 'Unclosed <iframe srcdoc> must be stripped');

    // Per-card CSS scoping isolates :root, .mes_text, and strips @import & external url()
    const rawCss = [
      '@import url("https://evil.test/leak.css");',
      ':root { --dem-accent: #ff00aa; }',
      '.mes_text q { color: lime; }',
      '.dem-card { background-image: url("https://evil.test/tracker.png"); color: #eee; }',
    ].join('\n');
    const scoped = scopeCardCss(rawCss, '[data-sna-card-id="cand-c"] .sna-rp-content');
    assert.ok(!/@import/i.test(scoped), '@import must be stripped');
    assert.ok(!/evil\.test/i.test(scoped), 'External url() must be stripped');
    assert.ok(
      scoped.includes('[data-sna-card-id="cand-c"] .sna-rp-content { --dem-accent: #ff00aa; }'),
      ':root must be scoped to candidate card',
    );
    assert.ok(
      scoped.includes('[data-sna-card-id="cand-c"] .sna-rp-content q { color: lime; }'),
      '.mes_text q must be scoped to candidate card',
    );
    assert.ok(
      scoped.includes('[data-sna-card-id="cand-c"] .sna-rp-content .dem-card'),
      'Card class rules must be prefixed with scopeSelector',
    );

    // renderCandidatePreviewHtml applies scopeSelector when cand.id is present
    const cardHtml = renderCandidatePreviewHtml(
      {
        id: 'cand-c',
        content: '<style>.mes_text q{color:cyan}</style><p>"Hi"</p>',
        usesCustomPreset: true,
        status: 'done',
      },
      null,
    );
    assert.ok(cardHtml.includes('[data-sna-card-id="cand-c"] .sna-rp-content q{color:cyan}'));
  } finally {
    globalThis.DOMPurify = savedPurify;
  }
});

test('[C3] healPresetAutoGuardGit is offline-safe, ignores transient 500 /version errors, and recovers interrupted installs', async () => {
  // Case 1: Transient 500 on /version must NEVER delete Preset-Auto-Guard
  const calls1 = [];
  const settings1 = normalizeSettings({});
  const res500 = await healPresetAutoGuardGit({
    context: { saveSettingsDebounced() {} },
    settings: settings1,
    fetchImpl: async (url) => {
      calls1.push(url);
      if (url === '/api/extensions/discover') {
        return new Response(JSON.stringify([{ name: 'third-party/Preset-Auto-Guard', type: 'local' }]), { status: 200 });
      }
      if (url === '/api/extensions/version') {
        return new Response('Internal server error', { status: 500 });
      }
      return new Response('unexpected', { status: 500 });
    },
  });
  assert.equal(res500.healed, false);
  assert.equal(res500.transientError, true);
  assert.equal(settings1.presetAutoGuardGitHealed, false);
  assert.ok(!calls1.includes('/api/extensions/delete'), 'Transient 500 must NOT trigger /delete');

  // Case 2: Offline boot (`nav.onLine === false`) must NEVER delete Preset-Auto-Guard
  const calls2 = [];
  const settings2 = normalizeSettings({});
  const resOffline = await healPresetAutoGuardGit({
    context: { saveSettingsDebounced() {} },
    settings: settings2,
    nav: { onLine: false },
    fetchImpl: async (url) => {
      calls2.push(url);
      if (url === '/api/extensions/discover') {
        return new Response(JSON.stringify([{ name: 'third-party/Preset-Auto-Guard', type: 'local' }]), { status: 200 });
      }
      if (url === '/api/extensions/version') {
        return new Response(JSON.stringify({ error: 'Extension source metadata is missing' }), { status: 400 });
      }
      return new Response('unexpected', { status: 500 });
    },
  });
  assert.equal(resOffline.offline, true);
  assert.ok(!calls2.includes('/api/extensions/delete'), 'Offline boot must NOT call /delete');
  assert.equal(settings2.presetAutoGuardGitHealed, false);

  // Case 3: Interrupted install (delete 200, install 503) -> persists pending flag, toasts even when force=false, and recovers on next online boot!
  const toasts = [];
  const settings3 = normalizeSettings({});
  const resInterrupted = await healPresetAutoGuardGit({
    context: { saveSettingsDebounced() {} },
    settings: settings3,
    force: false,
    onToast: (m) => toasts.push(m),
    checkReachability: async () => true,
    fetchImpl: async (url) => {
      if (url === '/api/extensions/discover') {
        return new Response(JSON.stringify([{ name: 'third-party/Preset-Auto-Guard', type: 'local' }]), { status: 200 });
      }
      if (url === '/api/extensions/version') {
        return new Response(JSON.stringify({ error: 'Extension source metadata is missing' }), { status: 400 });
      }
      if (url === '/api/extensions/delete') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/extensions/install') {
        return new Response(JSON.stringify({ error: 'GitHub timeout' }), { status: 503 });
      }
      return new Response('Not found', { status: 404 });
    },
  });
  assert.equal(resInterrupted.healed, false);
  assert.equal(resInterrupted.deleted, true);
  assert.equal(settings3.presetAutoGuardPendingInstall, true, 'Must persist pending install flag');
  assert.equal(settings3.presetAutoGuardGitHealed, false, 'Must NOT lock out recovery');
  assert.equal(toasts.length, 1, 'Must show error toast when /delete succeeded but /install failed even when force=false');

  // Next online boot: Preset-Auto-Guard is absent from /discover because /delete ran earlier -> auto-reinstalls!
  const recoveryCalls = [];
  const resRecovered = await healPresetAutoGuardGit({
    context: { saveSettingsDebounced() {} },
    settings: settings3,
    force: false,
    onToast: (m) => toasts.push(m),
    checkReachability: async () => true,
    fetchImpl: async (url) => {
      recoveryCalls.push(url);
      if (url === '/api/extensions/discover') {
        return new Response(JSON.stringify([{ name: 'third-party/SillyTavern-NanoArena', type: 'local' }]), { status: 200 });
      }
      if (url === '/api/extensions/install') {
        return new Response(JSON.stringify({ display_name: 'Preset Auto-Guard' }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    },
  });
  assert.equal(resRecovered.healed, true);
  assert.equal(resRecovered.installed, true);
  assert.equal(settings3.presetAutoGuardPendingInstall, false);
  assert.equal(settings3.presetAutoGuardGitHealed, true);
  assert.ok(recoveryCalls.includes('/api/extensions/install'));
});

test('[H1] Cross-chat commit guards refuse to write Character A results into Character B chat or user messages', async () => {
  const chatB = {
    chatId: 'chat-B',
    name2: 'CharB',
    chat: [{ name: 'Dan', is_user: true, is_system: false, mes: 'User message in B' }],
    async saveChat() {
      throw new Error('saveChat must not be called on cross-chat mismatch');
    },
  };

  await assert.rejects(
    () =>
      commitArenaWinner({
        runState: {
          chatId: 'chat-A',
          source: 'nanogpt',
          candidates: [{ id: 'c1', modelId: 'm1', status: 'done', content: 'Prose A' }],
        },
        chosenCandidateId: 'c1',
        context: chatB,
        settings: normalizeSettings({}),
      }),
    /Active chat changed/i,
  );

  await assert.rejects(
    () =>
      commitArenaStitchedResult({
        runState: {
          chatId: 'chat-A',
          source: 'nanogpt',
          candidates: [{ id: 'c1', modelId: 'm1', status: 'done', content: 'Prose A' }],
        },
        stitchedText: 'Stitched A',
        donorIds: ['m1'],
        context: chatB,
      }),
    /Active chat changed/i,
  );

  await assert.rejects(
    () =>
      commitRevisedSwipe({
        messageIndex: 0,
        revisedText: 'Revised A',
        context: chatB,
        expectedChatId: 'chat-A',
      }),
    /Active chat changed/i,
  );

  // Even within same chat, refuse to overwrite a user message!
  await assert.rejects(
    () =>
      commitRevisedSwipe({
        messageIndex: 0,
        revisedText: 'Revised',
        context: chatB,
        expectedChatId: 'chat-B',
      }),
    /not an AI reply/i,
  );

  await assert.rejects(
    () =>
      commitSwipesStitchedResult({
        messageIndex: 0,
        stitchedText: 'Stitched',
        context: chatB,
        expectedChatId: 'chat-B',
      }),
    /not an assistant reply/i,
  );
});

test('[H3] Cold-boot empty catalogMap preserves $0 Sub billing instead of forcing nanogpt_payg_override: true', async () => {
  const sentBodies = [];
  const context = {
    chatId: 'cold-boot-chat',
    name1: 'Dan',
    name2: 'Lyra',
    chat: [{ name: 'Dan', is_user: true, is_system: false, mes: 'Hello!' }],
    chatCompletionSettings: {
      chat_completion_source: 'nanogpt',
      nanogpt_model: 'deepseek/deepseek-v4-flash',
      nanogpt_payg_override: false,
      stream_openai: false,
    },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
  };

  const { runState, completionPromise } = await launchParallelArenaRun({
    slots: [
      { id: 's1', modelId: 'deepseek/deepseek-v4-flash', presetName: null },
      { id: 's2', modelId: 'z-ai/glm-5.3-flash-uncensored', presetName: null },
    ],
    catalogMap: new Map(), // Cold boot: catalog not loaded yet!
    settings: normalizeSettings({ blindMode: false }),
    context,
    openaiMod: null,
    doc: null,
    skipUserSubmit: true,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentBodies.push(body);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Reply' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  await completionPromise;

  assert.equal(runState.candidates[0].tier, 'unknown');
  assert.equal(sentBodies.length, 2);
  for (const b of sentBodies) {
    assert.equal(b.nanogpt_payg_override, false, 'Empty catalogMap must NEVER force PAYG ON');
  }
});

test('[H4] 1-message character greeting is never overwritten & trailing is_system reroll swipes cleanly', async () => {
  const greetingMsg = { name: 'Lyra', is_user: false, is_system: false, mes: 'Welcome to my tower.' };
  const ctxGreeting = {
    chatId: 'chat-greeting',
    name1: 'Dan',
    name2: 'Lyra',
    chat: [greetingMsg],
    chatCompletionSettings: { chat_completion_source: 'nanogpt', stream_openai: false },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    async saveChat() {},
    saveSettingsDebounced() {},
  };

  const { runState: greetRun, completionPromise: greetDone } = await launchParallelArenaRun({
    slots: [
      { id: 's1', modelId: 'sub/m1', presetName: null },
      { id: 's2', modelId: 'sub/m2', presetName: null },
    ],
    catalogMap: new Map([
      ['sub/m1', { id: 'sub/m1', tier: 'sub' }],
      ['sub/m2', { id: 'sub/m2', tier: 'sub' }],
    ]),
    settings: normalizeSettings({}),
    context: ctxGreeting,
    openaiMod: null,
    doc: null,
    fetchImpl: async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'Continuation prose.' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  await greetDone;

  assert.equal(greetRun.isReroll, false);
  assert.equal(greetRun.replaceMessageIndex, null);

  await commitArenaWinner({
    runState: greetRun,
    chosenCandidateId: greetRun.candidates[0].id,
    context: ctxGreeting,
    settings: normalizeSettings({}),
    adoptPresetImpl: async () => ({ adopted: false }),
  });
  assert.equal(ctxGreeting.chat.length, 2, 'Should push new reply instead of overwriting greeting');
  assert.equal(ctxGreeting.chat[0].mes, 'Welcome to my tower.', 'chat[0] greeting must remain untouched');

  // Case 2: Trailing is_system message after AI reply -> reroll swipes chat[1] instead of pushing duplicate!
  const ctxSys = {
    chatId: 'chat-sys',
    name1: 'Dan',
    name2: 'Lyra',
    chat: [
      { name: 'Dan', is_user: true, is_system: false, mes: 'Hi.' },
      {
        name: 'Lyra',
        is_user: false,
        is_system: false,
        mes: 'Old reply.',
        swipes: ['Old reply.'],
        swipe_info: [{ extra: {} }],
        swipe_id: 0,
      },
      { name: 'System', is_user: false, is_system: true, mes: '[WTracker Snapshot]' },
    ],
    chatCompletionSettings: { chat_completion_source: 'nanogpt', stream_openai: false },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    async saveChat() {},
    saveSettingsDebounced() {},
  };

  const { runState: sysRun, completionPromise: sysDone } = await launchParallelArenaRun({
    slots: [
      { id: 's1', modelId: 'sub/m1', presetName: null },
      { id: 's2', modelId: 'sub/m2', presetName: null },
    ],
    catalogMap: new Map([
      ['sub/m1', { id: 'sub/m1', tier: 'sub' }],
      ['sub/m2', { id: 'sub/m2', tier: 'sub' }],
    ]),
    settings: normalizeSettings({}),
    context: ctxSys,
    openaiMod: null,
    doc: null,
    fetchImpl: async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'Fresh reroll reply.' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  await sysDone;

  assert.equal(sysRun.isReroll, true);
  assert.equal(sysRun.replaceMessageIndex, 1);

  await commitArenaWinner({
    runState: sysRun,
    chosenCandidateId: sysRun.candidates[0].id,
    context: ctxSys,
    settings: normalizeSettings({}),
    adoptPresetImpl: async () => ({ adopted: false }),
  });

  assert.equal(ctxSys.chat.length, 3, 'Must NOT push duplicate 4th message');
  assert.equal(ctxSys.chat[1].swipes.length, 3, 'Must append Arena swipes onto chat[1]');
  assert.equal(ctxSys.chat[1].mes, 'Fresh reroll reply.');
  assert.equal(ctxSys.chat[2].mes, '[WTracker Snapshot]', 'Trailing system note untouched');
});

test('[H5] 2-slot same-model Preset Arena stays pinned across Turn 2 after autoAdoptWinningPreset', () => {
  const settings = normalizeSettings({ arenaModels: ['deepseek/deepseek-v4-pro-0813'] });
  const addRes = addArenaSlot(settings, {
    modelId: 'deepseek/deepseek-v4-pro-0813',
    presetName: null,
    activePresetName: 'Marinara',
    availablePresets: ['Marinara', 'Celia V5.4'],
  });
  assert.equal(addRes.added, true);
  assert.equal(settings.arenaSlots[0].presetName, 'Marinara', 'Existing slot must be pinned to Marinara');
  assert.equal(settings.arenaSlots[1].presetName, 'Celia V5.4');

  // Simulate Turn 1 winner Celia V5.4 being auto-adopted as the new active preset!
  const turn2Deduped = dedupeArenaSlots(settings.arenaSlots, 'Celia V5.4');
  assert.equal(turn2Deduped.length, 2, 'Turn 2 must NOT collapse into 1 slot after auto-adopt');

  // Explicitly picking the active preset via updateArenaSlotPreset keeps it pinned non-null
  const upd = updateArenaSlotPreset(settings, settings.arenaSlots[0].id, 'Marinara', 'Marinara');
  assert.equal(upd.updated, true);
  assert.equal(settings.arenaSlots[0].presetName, 'Marinara');
});

test('[H6] [H7] [M6] Sampler classification, automatic_routes intersection, Claude thinking temp=1, and constraints', () => {
  // H6: Non-OpenAI models with sampling_parameters.status === 'unknown' must NOT become openai_reasoning
  assert.equal(
    classifySamplerRegime('moonshotai/kimi-k3.2-flash', {
      supported_parameters: ['reasoning_effort', 'max_tokens'],
      sampling_parameters: { status: 'unknown' },
    }),
    'open_rp',
  );
  assert.equal(
    classifySamplerRegime('upstage/solar-pro4:thinking', {
      supported_parameters: ['reasoning_effort', 'max_tokens'],
      sampling_parameters: { status: 'unknown' },
    }),
    'thinking',
  );
  assert.equal(classifySamplerRegime('openai/gpt-6'), 'openai_reasoning');

  // H6: automatic_routes with Auto provider uses top-level intersection, NOT single-provider union
  const autoRoutesMeta = {
    id: 'deepseek/deepseek-v4-auto',
    supported_parameters: ['temperature', 'max_tokens', 'stop'],
    sampling_parameters: {
      status: 'declared',
      scope: 'automatic_routes',
      supported_parameters: ['temperature', 'max_tokens', 'stop'],
      provider_supported_parameters: ['temperature', 'min_p', 'repetition_penalty'],
    },
  };
  const autoSpice = computeSlotSamplerSpice({
    modelId: autoRoutesMeta.id,
    modelMeta: autoRoutesMeta,
    baseSettings: { nanogpt_provider: '', temp_openai: 1.0 },
    samplerProfile: 'expressive',
  });
  assert.equal('min_p' in autoSpice.samplerOverrides, false, 'Auto route must not inject single-provider min_p');
  assert.equal('repetition_penalty' in autoSpice.samplerOverrides, false);
  assert.ok(autoSpice.stripKeys.includes('min_p'), 'Unsupported min_p must be stripped from wire payload');

  // H6: positiveEfforts without 'medium' selects supported effort directly
  const noMedMeta = {
    id: 'openai/o3-custom',
    reasoning: { supported_efforts: ['low', 'high', 'max'], toggleable: false },
  };
  const noMedBalanced = computeSlotSamplerSpice({
    modelId: noMedMeta.id,
    modelMeta: noMedMeta,
    samplerProfile: 'balanced',
  });
  assert.ok(['low', 'high', 'max'].includes(noMedBalanced.samplerOverrides.reasoning_effort));

  // H7: Open-weight Claude distillation (owned_by: google) must NOT classify as 'claude'
  assert.equal(
    classifySamplerRegime('Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled', {
      owned_by: 'google',
    }),
    'open_rp',
  );
  assert.equal(classifySamplerRegime('anthropic/claude-opus-5.5', { owned_by: 'anthropic' }), 'claude');

  // H7: Claude toggleable:false thinking model forces temperature=1.0 & strips top_p EVEN when spiceMode='off'!
  const claudeAlwaysThink = {
    id: 'anthropic/claude-opus-5.5',
    owned_by: 'anthropic',
    capabilities: { reasoning: true },
    reasoning: { supported_efforts: ['low', 'medium', 'high'], toggleable: false },
  };
  const sanitizedClaude = sanitizeOutboundSamplersForModel(
    {
      model: claudeAlwaysThink.id,
      temperature: 1.25,
      top_p: 0.95,
      min_p: 0.05,
      repetition_penalty: 1.05,
      reasoning_effort: 'high',
    },
    { modelId: claudeAlwaysThink.id, modelMeta: claudeAlwaysThink },
  );
  assert.equal(sanitizedClaude.temperature, 1.0, 'Claude with active/required thinking MUST send temperature=1.0');
  assert.equal('top_p' in sanitizedClaude, false);
  assert.equal('min_p' in sanitizedClaude, false);
  assert.equal('repetition_penalty' in sanitizedClaude, false);

  // H7: Claude Sampler Arena varies reasoning_effort while holding temperature=1.0 when thinking required
  const claudeThinkSpice = computeSlotSamplerSpice({
    modelId: claudeAlwaysThink.id,
    modelMeta: claudeAlwaysThink,
    samplerProfile: 'expressive',
  });
  assert.equal(claudeThinkSpice.samplerOverrides.temperature, 1.0);
  assert.equal(claudeThinkSpice.samplerOverrides.reasoning_effort, 'high');

  // H7: applySamplersToActiveSettings neutralizes conflicting Claude samplers
  const oai = {
    temp_openai: 1.25,
    top_p_openai: 0.92,
    min_p_openai: 0.08,
    repetition_penalty_openai: 1.05,
  };
  applySamplersToActiveSettings(
    { temperature: 0.85 },
    { context: { saveSettingsDebounced() {} }, openaiMod: { oai_settings: oai }, doc: null, regime: 'claude' },
  );
  assert.equal(oai.temp_openai, 0.85);
  assert.equal(oai.top_p_openai, 1);
  assert.equal(oai.min_p_openai, 0);
  assert.equal(oai.repetition_penalty_openai, 1);

  // M6: Enforce sampling_parameters.constraints & max_output_tokens
  const constrainedMeta = {
    id: 'google/gemini-4-flash',
    max_output_tokens: 4096,
    supported_parameters: ['temperature', 'top_p', 'max_tokens'],
    sampling_parameters: {
      status: 'declared',
      supported_parameters: ['temperature', 'top_p', 'max_tokens'],
      constraints: {
        temperature: { min: 0, max: 1.0 },
        top_p: { min: 0.1, max: 0.95 },
      },
    },
  };
  const clampedPayload = sanitizeOutboundSamplersForModel(
    {
      temperature: 1.4,
      top_p: 0.99,
      min_p: 0.05,
      max_tokens: 8192,
    },
    { modelId: constrainedMeta.id, modelMeta: constrainedMeta },
  );
  assert.equal(clampedPayload.temperature, 1.0);
  assert.equal(clampedPayload.top_p, 0.95);
  assert.equal('min_p' in clampedPayload, false);
  assert.equal(clampedPayload.max_tokens, 4096);
});

test('[H9] applyPresetOutputRegexes never passes raw LLM prose {{setvar}}/{{roll}} to substituteParams', () => {
  const seenInputs = [];
  const subParams = (str) => {
    seenInputs.push(str);
    return str.replace(/\{\{#if \.preset_error\}\}[\s\S]*?\{\{\/if\}\}/g, '');
  };

  const presetObj = {
    extensions: {
      regex_scripts: [
        {
          findRegex: '/$/',
          replaceString: '{{#if .preset_error}}<warn>err</warn>{{/if}}',
          placement: [2],
          markdownOnly: true,
        },
      ],
    },
  };

  const aiProse = 'She winked. {{setvar::pwn::1}} {{roll::1d20}}';
  const out = applyPresetOutputRegexes(aiProse, {
    presetObj,
    forDisplayOnly: true,
    substituteParams: subParams,
  });

  assert.equal(out, aiProse);
  assert.equal(seenInputs.length, 1);
  assert.ok(!seenInputs[0].includes('setvar'), 'AI prose must NEVER be passed into substituteParams');
  assert.ok(!seenInputs[0].includes('roll'), 'AI prose {{roll}} must NEVER be evaluated');
});

test('[H10] Pre-header fetchWithWatchdog, brief <10s app switch immunity, >=10s wake stall, and reader lock cleanup', async () => {
  let fakeNow = 1000;
  const visListeners = new Set();
  const mockDoc = {
    visibilityState: 'visible',
    addEventListener(evt, fn) {
      if (evt === 'visibilitychange') visListeners.add(fn);
    },
    removeEventListener(evt, fn) {
      if (evt === 'visibilitychange') visListeners.delete(fn);
    },
  };

  // 1. Pre-header fetchWithWatchdog: brief 1s switch does NOT kill slow fetch, 12s sleep DOES!
  const fetchPromise = fetchWithWatchdog(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('Aborted')));
      }),
    '/api/backends/chat-completions/generate',
    { method: 'POST' },
    {
      chunkTimeoutMs: 5000,
      wakeGraceMs: 40,
      minHiddenForWakeMs: 10000,
      doc: mockDoc,
      nowFn: () => fakeNow,
    },
  );

  // Brief 1s switch (1000ms < 10000ms): must NOT arm short 40ms wake timer!
  mockDoc.visibilityState = 'hidden';
  for (const fn of visListeners) fn();
  fakeNow += 1000;
  mockDoc.visibilityState = 'visible';
  for (const fn of visListeners) fn();

  await new Promise((r) => setTimeout(r, 80));
  let rejectedEarly = false;
  fetchPromise.catch(() => {
    rejectedEarly = true;
  });
  assert.equal(rejectedEarly, false, '1s app switch must NOT kill pre-header fetch');

  // Now simulate real 12s screen-off sleep -> wakeGraceMs (40ms) fires StreamStallError!
  mockDoc.visibilityState = 'hidden';
  for (const fn of visListeners) fn();
  fakeNow += 12000;
  mockDoc.visibilityState = 'visible';
  for (const fn of visListeners) fn();

  await assert.rejects(
    () => fetchPromise,
    (err) => err?.stalled === true && err?.stallReason === 'wake',
  );

  // 2. Reader lock is released even when streamError throws mid-read
  let released = false;
  let cancelled = false;
  let readIdx = 0;
  const enc = new TextEncoder();
  const fakeResponse = {
    ok: true,
    headers: { get: () => 'text/event-stream' },
    body: {
      getReader() {
        return {
          async read() {
            if (readIdx++ === 0) {
              return { value: enc.encode('data: {"error":{"message":"Upstream boom"}}\n\n'), done: false };
            }
            return { value: undefined, done: true };
          },
          async cancel() {
            cancelled = true;
          },
          releaseLock() {
            released = true;
          },
        };
      },
    },
  };

  await assert.rejects(() => readChatCompletionResponse(fakeResponse), /Upstream boom/);
  assert.equal(cancelled, true);
  assert.equal(released, true, 'reader.releaseLock() must run in finally on streamError');
});

test('[M1] Partial NanoGPT dual-catalog outage never poisons localStorage cache', async () => {
  const storage = createMemoryStorage();

  // Seed a clean full catalog cache first
  await fetchNanoGptCatalog({
    forceRefresh: true,
    storage,
    fetchImpl: async (url) => {
      if (url.includes('subscription')) {
        return new Response(JSON.stringify({ data: [{ id: 'sub/m1' }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: 'sub/m1', name: 'M1', pricing: { prompt: 0.1, completion: 0.2 }, subscription: { included: true } },
            { id: 'payg/m2', name: 'M2', pricing: { prompt: 3, completion: 15 }, subscription: { included: false } },
          ],
        }),
        { status: 200 },
      );
    },
  });

  // Now detailed endpoint returns 502 while sub returns 200 -> MUST keep cached 2-model catalog!
  const partialWithCache = await fetchNanoGptCatalog({
    forceRefresh: true,
    storage,
    fetchImpl: async (url) => {
      if (url.includes('subscription')) {
        return new Response(JSON.stringify({ data: [{ id: 'sub/m1' }] }), { status: 200 });
      }
      return new Response('Bad gateway', { status: 502 });
    },
  });
  assert.equal(partialWithCache.fromCache, true);
  assert.equal(partialWithCache.stale, true);
  assert.equal(partialWithCache.models.length, 2, 'Cached full catalog must stay intact');

  // With empty storage, partial outage returns partial:true and writes NOTHING to localStorage
  const emptyStorage = createMemoryStorage();
  const partialNoCache = await fetchNanoGptCatalog({
    forceRefresh: true,
    storage: emptyStorage,
    fetchImpl: async (url) => {
      if (url.includes('subscription')) {
        return new Response(JSON.stringify({ data: [{ id: 'sub/m1' }] }), { status: 200 });
      }
      return new Response('Bad gateway', { status: 502 });
    },
  });
  assert.equal(partialNoCache.partial, true);
  assert.equal(emptyStorage.getItem('sna_nanogpt_catalog_v1'), null, 'Partial outage must NEVER write cache');
});

test('[M2] adoptWinningPreset runs BEFORE addOneMessage, CHARACTER_MESSAGE_RENDERED fires, and Stitch donors are cleaned', async () => {
  const order = [];
  const presetWithThinkStrip = {
    extensions: {
      regex_scripts: [
        {
          findRegex: '/<thinking>[\\s\\S]*?<\\/thinking>\\s*/gi',
          replaceString: '',
          placement: [2],
          markdownOnly: false,
          promptOnly: false,
        },
      ],
    },
  };

  // Stitch donors clean permanent regexes
  const donors = buildDonorsFromArenaRun({
    wasBlind: false,
    revealed: true,
    candidates: [
      {
        id: 'c1',
        letter: 'A',
        modelId: 'm1',
        status: 'done',
        presetObj: presetWithThinkStrip,
        content: '<thinking>secret plan</thinking>\nClean prose A.',
      },
    ],
  });
  assert.equal(donors[0].text, 'Clean prose A.');

  // Also check splitDialogue keeps HTML attributes intact (L1)
  const dlg = splitDialogue('<details class="dem-card">Hello</details> "Hi there!"');
  assert.ok(dlg.some((b) => b.text.includes('<details class="dem-card">')));
  assert.ok(dlg.some((b) => b.kind === 'dialogue' && b.text === '"Hi there!"'));

  // Commit order check
  const ctx = {
    chatId: 'chat-m2',
    name2: 'Lyra',
    chat: [{ name: 'Dan', is_user: true, mes: 'Go.' }],
    async saveChat() {
      order.push('saveChat');
    },
    addOneMessage() {
      order.push('addOneMessage');
    },
    saveSettingsDebounced() {},
    eventTypes: {
      MESSAGE_RECEIVED: 'message_received',
      CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    },
    eventSource: {
      async emit(evt) {
        order.push(evt);
      },
    },
  };

  await commitArenaWinner({
    runState: {
      chatId: 'chat-m2',
      source: 'nanogpt',
      activePresetName: 'Default',
      isReroll: false,
      candidates: [
        {
          id: 'c1',
          modelId: 'm1',
          effectivePresetName: 'Celia V5.4',
          status: 'done',
          content: 'Winner prose.',
        },
      ],
    },
    chosenCandidateId: 'c1',
    context: ctx,
    settings: normalizeSettings({ autoAdoptWinningPreset: true }),
    adoptPresetImpl: async () => {
      order.push('adoptWinningPreset');
      return { adopted: true, presetName: 'Celia V5.4' };
    },
  });

  assert.deepEqual(order, [
    'adoptWinningPreset',
    'saveChat',
    'addOneMessage',
    'message_received',
    'character_message_rendered',
  ]);
});

test('[M3] -thinking suffix, 🧠 On for include_reasoning-only models, and clean Revise/Expand defaults', async () => {
  // Hyphenated -thinking ID -> required
  const hyphenInfo = classifyModelReasoning({ id: 'deepseek-ai/deepseek-v3.2-exp-thinking' });
  assert.equal(hyphenInfo.required, true);

  // include_reasoning-only toggleable model offers 🧠 On
  const incOnlyMeta = {
    id: 'vendor/model-inc-only',
    capabilities: { reasoning: true },
    supported_parameters: ['include_reasoning', 'temperature'],
  };
  const spec = getSlotReasoningSelectSpec(incOnlyMeta, incOnlyMeta.id, 'on');
  assert.equal(spec.showSelect, true);
  assert.ok(spec.options.some((o) => o.value === 'on' && o.label.includes('On')));
  assert.equal(spec.selectedValue, 'on');

  const guardedOn = applyModelReasoningGuard(
    { model: incOnlyMeta.id },
    { modelId: incOnlyMeta.id, modelMeta: incOnlyMeta, slotReasoningEffort: 'on' },
  );
  assert.equal(guardedOn.generateData.include_reasoning, true);
  assert.equal('reasoning_effort' in guardedOn.generateData, false);

  // Clean Revise & Expand defaults clear RP stop strings & extreme RP samplers
  const sentPayloads = [];
  const dirtyOai = {
    chat_completion_source: 'nanogpt',
    nanogpt_model: 'sub/m1',
    temp_openai: 1.45,
    min_p_openai: 0.12,
    repetition_penalty_openai: 1.15,
    openai_max_tokens: 300,
    stop: ['\nDan:'],
    stream_openai: false,
  };
  const openaiMod = {
    oai_settings: dirtyOai,
    async createGenerationParameters(s, model, _t, messages) {
      return {
        stream: false,
        generate_data: {
          model,
          messages,
          temperature: s.temp_openai,
          min_p: s.min_p_openai,
          repetition_penalty: s.repetition_penalty_openai,
          max_tokens: s.openai_max_tokens,
          stop: [...s.stop],
          chat_completion_source: s.chat_completion_source,
        },
      };
    },
  };
  const mockFetch = async (_u, init) => {
    sentPayloads.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Clean output.' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const ctx = {
    name1: 'Dan',
    name2: 'Lyra',
    chatCompletionSettings: dirtyOai,
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
  };

  await runSurgicalRevise({
    originalText: 'Original.',
    feedback: 'Polish.',
    catalogMap: new Map(),
    settings: normalizeSettings({}),
    context: ctx,
    openaiMod,
    fetchImpl: mockFetch,
  });
  await runExpandOutline({
    outlineText: 'dan speaks',
    pov: '1st',
    catalogMap: new Map(),
    settings: normalizeSettings({}),
    context: ctx,
    openaiMod,
    fetchImpl: mockFetch,
  });

  for (const p of sentPayloads) {
    assert.equal(p.temperature, 0.7);
    assert.ok(p.max_tokens >= 2048);
    assert.deepEqual(p.stop, []);
    assert.equal('min_p' in p, false);
    assert.equal('repetition_penalty' in p, false);
  }
});

test('[M4] Custom-preset neutral defaults, stripTrailingAssistantReply stops at user, and deleted-preset fallback', async () => {
  // 1. stripTrailingAssistantReply stops at latest user turn (never deletes earlier identical "Yes.")
  const msgs = [
    { role: 'user', content: 'Turn 1' },
    { role: 'assistant', content: 'Yes.' },
    { role: 'user', content: 'Turn 2' },
    { role: 'assistant', content: '[Prefill]' },
  ];
  const stripped = stripTrailingAssistantReply(msgs, 'Yes.');
  assert.equal(stripped.length, 4, 'Historical "Yes." before Turn 2 user message must NOT be spliced');

  // 2. Minimal custom preset resets active-preset min_p/stop/reasoning_effort instead of leaking them
  const baseOai = {
    chat_completion_source: 'nanogpt',
    preset_settings_openai: 'ActiveDirty',
    temp_openai: 1.35,
    min_p_openai: 0.11,
    reasoning_effort: 'high',
    stop: ['\nDan:'],
  };
  const minimalPreset = { name: 'Minimal', temp_openai: 0.8, prompts: [] };
  const openaiMod = {
    oai_settings: baseOai,
    openai_setting_names: { ActiveDirty: 0, Minimal: 1 },
    openai_settings: [{ name: 'ActiveDirty' }, minimalPreset],
  };

  const compiled = await compileSlotGenerationRequest({
    slot: { id: 's1', modelId: 'm1', presetName: 'Minimal' },
    modelId: 'm1',
    tier: 'sub',
    baselineMessages: [{ role: 'user', content: 'Hi' }],
    baseOaiSettings: baseOai,
    context: { name1: 'Dan', name2: 'Lyra', chat: [{ is_user: true, mes: 'Hi' }] },
    openaiMod,
    buildRequestImpl: async ({ baseOaiSettings }) => ({
      generateData: {
        temperature: baseOaiSettings.temp_openai,
        min_p: baseOaiSettings.min_p_openai,
        reasoning_effort: baseOaiSettings.reasoning_effort,
        stop: baseOaiSettings.stop,
      },
      stream: false,
      source: 'nanogpt',
    }),
    doc: null,
  });
  assert.equal(compiled.generateData.temperature, 0.8);
  assert.equal(compiled.generateData.min_p, 0);
  assert.equal(compiled.generateData.reasoning_effort, '');
  assert.deepEqual(compiled.generateData.stop, []);

  // 3. Deleted/renamed preset falls back cleanly to activePresetName with missingRequestedPreset set
  const deletedRes = await compileSlotGenerationRequest({
    slot: { id: 's2', modelId: 'm1', presetName: 'DeletedPreset99' },
    modelId: 'm1',
    tier: 'sub',
    baselineMessages: [{ role: 'user', content: 'Hi' }],
    baseOaiSettings: baseOai,
    context: { name1: 'Dan', name2: 'Lyra', chat: [{ is_user: true, mes: 'Hi' }] },
    openaiMod,
    buildRequestImpl: async () => ({ generateData: {}, stream: false, source: 'nanogpt' }),
    doc: null,
  });
  assert.equal(deletedRes.effectivePresetName, 'ActiveDirty');
  assert.equal(deletedRes.usesCustomPreset, false);
  assert.equal(deletedRes.missingRequestedPreset, 'DeletedPreset99');
});

test('[M7] Wake Lock re-acquires on resume when sentinel.released flips true before release event', async () => {
  let reqCount = 0;
  const visListeners = new Set();
  const mockDoc = {
    visibilityState: 'visible',
    addEventListener(evt, fn) {
      if (evt === 'visibilitychange') visListeners.add(fn);
    },
  };
  let lockRef = null;
  const mockNav = {
    wakeLock: {
      async request() {
        reqCount += 1;
        lockRef = {
          released: false,
          addEventListener() {},
          async release() {
            this.released = true;
          },
        };
        return lockRef;
      },
    },
  };

  const wl = createWakeLockController({ nav: mockNav, doc: mockDoc });
  await wl.acquire('tok-1');
  assert.equal(reqCount, 1);

  // Simulate Chromium/Android flipping released=true WITHOUT firing 'release' event first!
  mockDoc.visibilityState = 'hidden';
  lockRef.released = true;
  assert.equal(wl.isActive(), false);

  mockDoc.visibilityState = 'visible';
  for (const fn of visListeners) fn();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(reqCount, 2, 'Must re-acquire wake lock when sentinel.released === true');
  assert.equal(wl.isActive(), true);
});

test('[L7] stripTrailingUnclosedStyleOrSvg hides incomplete streaming <style>/<svg> until closed', () => {
  const unclosedStyle = 'Hello world.\n<style>.dem-card { color: red;';
  assert.equal(stripTrailingUnclosedStyleOrSvg(unclosedStyle), 'Hello world.\n');

  const closedStyle = 'Hello world.\n<style>.dem-card { color: red; }</style>\nAfter.';
  assert.equal(stripTrailingUnclosedStyleOrSvg(closedStyle), closedStyle);

  const unclosedSvg = 'Icon: <svg viewBox="0 0 10 10"><path d="M0 0';
  assert.equal(stripTrailingUnclosedStyleOrSvg(unclosedSvg), 'Icon: ');
});

test('[Recovery] Persistent Arena Recovery stores per-chat snapshots, rehydrates partial/interrupted cards, and clears cleanly', () => {
  const storage = createMemoryStorage();
  const recovery = createArenaRecoveryStore({ storage, throttleMs: 0 });

  const runChatA = {
    id: 'arena-a',
    chatId: 'chat-A',
    source: 'nanogpt',
    activePresetName: 'Default',
    isReroll: true,
    replaceMessageIndex: 3,
    submittedUserMessage: false,
    wasBlind: false,
    revealed: true,
    activeCardIndex: 1,
    candidates: [
      { id: 'c1', letter: 'A', modelId: 'm1', status: 'done', content: 'Finished draft A.', reasoning: 'Thought A' },
      { id: 'c2', letter: 'B', modelId: 'm2', status: 'streaming', content: 'Halfway streamed B', reasoning: '' },
      { id: 'c3', letter: 'C', modelId: 'm3', status: 'streaming', content: '', reasoning: '' },
    ],
  };

  recovery.save(runChatA, { immediate: true });

  // Chat B sees no resumable run from Chat A!
  assert.equal(recovery.getSummary('chat-B').hasResumable, false);

  const summaryA = recovery.getSummary('chat-A');
  assert.equal(summaryA.hasResumable, true);
  assert.equal(summaryA.source, 'storage');
  assert.equal(summaryA.readyCount, 2, 'Completed A + partial streaming B count as 2 ready drafts');

  let retriedId = null;
  const restored = rehydrateArenaRunSnapshot(recovery.load('chat-A'), {
    retryCandidateImpl: async (_run, cid) => {
      retriedId = cid;
    },
  });
  assert.equal(restored.chatId, 'chat-A');
  assert.equal(restored.isReroll, true);
  assert.equal(restored.replaceMessageIndex, 3);
  assert.equal(restored.activeCardIndex, 1);
  assert.equal(restored.candidates[0].status, 'done');
  assert.equal(restored.candidates[1].status, 'done');
  assert.equal(restored.candidates[1].partial, true);
  assert.match(restored.candidates[1].partialNotice, /reload/i);
  assert.equal(restored.candidates[2].status, 'error');
  assert.match(restored.candidates[2].error.title, /Reload/i);

  restored.retryCandidate('c3');
  assert.equal(retriedId, 'c3');

  // Clearing Chat A removes snapshot
  recovery.clear('chat-A');
  assert.equal(recovery.getSummary('chat-A').hasResumable, false);
});

test('[H2] retryCandidate purges stale revision metadata on candidate slot', async () => {
  let callNum = 0;
  const context = {
    chatId: 'chat-h2',
    name1: 'Dan',
    name2: 'Lyra',
    chat: [{ name: 'Dan', is_user: true, is_system: false, mes: 'Go.' }],
    chatCompletionSettings: { chat_completion_source: 'nanogpt', stream_openai: false },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
  };
  const { runState, completionPromise } = await launchParallelArenaRun({
    slots: [
      { id: 's1', modelId: 'sub/m1', presetName: null },
      { id: 's2', modelId: 'sub/m2', presetName: null },
    ],
    catalogMap: new Map([
      ['sub/m1', { id: 'sub/m1', tier: 'sub' }],
      ['sub/m2', { id: 'sub/m2', tier: 'sub' }],
    ]),
    settings: normalizeSettings({}),
    context,
    openaiMod: null,
    doc: null,
    skipUserSubmit: true,
    fetchImpl: async () => {
      callNum += 1;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `Draft #${callNum}` } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  await completionPromise;

  const cand = runState.candidates[0];
  cand.originalContent = 'Draft #1';
  cand.revisedContent = 'Revised #1';
  cand.isShowingRevised = true;
  cand.revisionFeedback = 'Make warmer';
  cand.revisionModelId = 'z-ai/glm-5.3-flash-uncensored';

  await runState.retryCandidate(cand.id);
  assert.equal('originalContent' in cand, false);
  assert.equal('revisedContent' in cand, false);
  assert.equal('isShowingRevised' in cand, false);
  assert.equal('revisionFeedback' in cand, false);
  assert.equal('revisionModelId' in cand, false);
  assert.equal(cand.content, 'Draft #3');
});
