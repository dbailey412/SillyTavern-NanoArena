import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatRpHtml,
  getCandidateDisplayMeta,
  renderCandidatePreviewHtml,
} from '../../src/arena-drawer.js';
import {
  buildModelGenerationRequest,
  buildSwipeCommitData,
  commitArenaWinner,
  countWords,
} from '../../src/arena-runner.js';
import { applyPresetOutputRegexes } from '../../src/preset-assembler.js';
import { getLeaderboardRows, normalizeSettings } from '../../src/settings.js';
import {
  classifyGenerationError,
  createSseParser,
  parseNonStreamingJson,
} from '../../src/sse-parser.js';

test('SSE parser handles split chunks, reasoning_content, CRLF, and [DONE]', () => {
  const deltas = [];
  let donePayload = null;
  const parser = createSseParser({
    onDelta: (d) => deltas.push(d),
    onDone: (res) => { donePayload = res; },
  });

  parser.feed('data: {"choices":[{"delta":{"reasoning_content":"Step 1. "}}]}\r\n\r\n');
  parser.feed('data: {"choices":[{"delta":{"con');
  parser.feed('tent":"Hello "}}]}\n\ndata: {"choices":[{"delta":{"content":"world!"}}]}\n\n');
  parser.feed('data: [DONE]\n\n');

  assert.equal(deltas.length, 3);
  assert.equal(donePayload.content, 'Hello world!');
  assert.equal(donePayload.reasoning, 'Step 1. ');
});

test('Non-streaming JSON parser and NanoGPT PAYG restriction error classification', () => {
  const parsed = parseNonStreamingJson({
    choices: [{ message: { content: '"Well met," she says.', reasoning_content: 'Think' } }],
  });
  assert.equal(parsed.content, '"Well met," she says.');
  assert.equal(parsed.reasoning, 'Think');

  const paygBlocked = classifyGenerationError(
    Object.assign(new Error('Model not included in subscription plan'), { status: 403 }),
    { tier: 'payg', source: 'nanogpt' },
  );
  assert.equal(paygBlocked.aborted, false);
  assert.match(paygBlocked.hint, /Subscription-only models/i);

  const aborted = classifyGenerationError(
    Object.assign(new Error('Aborted'), { name: 'AbortError' }),
    { tier: 'sub', source: 'nanogpt' },
  );
  assert.equal(aborted.aborted, true);
});

test('Blind Taste-Test masking hides model names & pricing until revealed', () => {
  const cand = {
    letter: 'B',
    modelId: 'anthropic/claude-sonnet-4',
    modelName: 'Claude Sonnet 4',
    tier: 'payg',
    priceShort: '$3.00 / $15.00 per 1M',
  };

  const masked = getCandidateDisplayMeta(cand, true);
  assert.equal(masked.title, 'Candidate B');
  assert.ok(!masked.subtitle.includes('claude'));
  assert.ok(!masked.tierBadge.includes('$3.00'));

  const revealed = getCandidateDisplayMeta(cand, false);
  assert.equal(revealed.title, 'Claude Sonnet 4');
  assert.equal(revealed.subtitle, 'anthropic/claude-sonnet-4');
  assert.match(revealed.tierBadge, /PAYG/);
});

test('buildModelGenerationRequest sets per-model nanogpt_payg_override accurately', async () => {
  const baseOaiSettings = {
    chat_completion_source: 'nanogpt',
    nanogpt_model: 'sub/default',
    nanogpt_payg_override: false,
    temp_openai: 0.9,
    openai_max_tokens: 512,
    stream_openai: true,
  };
  const openaiMod = {
    async createGenerationParameters(settings, model, _type, messages) {
      return {
        stream: true,
        generate_data: {
          model,
          messages,
          chat_completion_source: settings.chat_completion_source,
          nanogpt_payg_override: settings.nanogpt_payg_override,
          stream: true,
        },
      };
    },
  };

  const subReq = await buildModelGenerationRequest({
    modelId: 'sub/model-1',
    tier: 'sub',
    messages: [{ role: 'user', content: 'Hi' }],
    baseOaiSettings,
    openaiMod,
  });
  const paygReq = await buildModelGenerationRequest({
    modelId: 'payg/model-2',
    tier: 'payg',
    messages: [{ role: 'user', content: 'Hi' }],
    baseOaiSettings,
    openaiMod,
  });

  assert.equal(subReq.generateData.model, 'sub/model-1');
  assert.equal(subReq.generateData.nanogpt_payg_override, false);
  assert.equal(paygReq.generateData.model, 'payg/model-2');
  assert.equal(paygReq.generateData.nanogpt_payg_override, true);
});

test('Native swipes + swipe_info commit applies AI_OUTPUT regex, saves chat, and updates leaderboard', async () => {
  const now = Date.now();
  const candidates = [
    {
      id: 'c1',
      modelId: 'sub/deepseek-v4',
      modelName: 'DeepSeek V4',
      tier: 'sub',
      status: 'done',
      content: '[OOC] Response one.',
      reasoning: 'reason 1',
      startedAt: now - 1000,
      finishedAt: now,
    },
    {
      id: 'c2',
      modelId: 'payg/claude-4',
      modelName: 'Claude 4',
      tier: 'payg',
      status: 'done',
      content: '[OOC] Response two.',
      reasoning: '',
      startedAt: now - 1200,
      finishedAt: now,
    },
    {
      id: 'c3',
      modelId: 'sub/failed-model',
      modelName: 'Failed Model',
      tier: 'sub',
      status: 'error',
      content: '',
      reasoning: '',
    },
  ];

  const regexTransform = async (text) => text.replace(/^\[OOC\]\s*/, '');

  const commit = await buildSwipeCommitData({
    candidates,
    chosenCandidateId: 'c2',
    source: 'nanogpt',
    characterName: 'Megumin',
    regexTransform,
  });

  assert.equal(commit.chosenIndex, 1);
  assert.deepEqual(commit.message.swipes, ['Response one.', 'Response two.']);
  assert.equal(commit.message.mes, 'Response two.');
  assert.equal(commit.message.swipe_id, 1);
  assert.equal(commit.message.extra.model, 'payg/claude-4');
  assert.equal(commit.message.extra.api, 'nanogpt');
  assert.equal(commit.message.swipe_info.length, 2);
  assert.equal(commit.message.swipe_info[0].extra.model, 'sub/deepseek-v4');
  assert.equal(commit.message.swipe_info[1].extra.arena_tier, 'payg');

  // Test full commitArenaWinner flow
  let saveChatCalls = 0;
  let settingsSaved = 0;
  const addedMessages = [];
  const emitted = [];
  const context = {
    name2: 'Megumin',
    chat: [{ name: 'Dan', is_user: true, mes: 'Cast explosion!' }],
    async saveChat() { saveChatCalls += 1; },
    saveSettingsDebounced() { settingsSaved += 1; },
    addOneMessage(m) { addedMessages.push(m); },
    eventTypes: { MESSAGE_RECEIVED: 'message_received' },
    eventSource: { async emit(evt, arg) { emitted.push([evt, arg]); } },
  };
  const settings = normalizeSettings({});

  const result = await commitArenaWinner({
    runState: {
      source: 'nanogpt',
      submittedUserMessage: true,
      wasBlind: true,
      candidates,
    },
    chosenCandidateId: 'c2',
    context,
    settings,
    regexTransform,
  });

  assert.equal(saveChatCalls, 1);
  assert.equal(settingsSaved, 1);
  assert.equal(addedMessages.length, 1);
  assert.equal(context.chat.length, 2);
  assert.equal(context.chat[1].swipe_id, 1);
  assert.equal(context.chat[1].swipes.length, 2);
  assert.deepEqual(emitted, [['message_received', 1]]);
  assert.equal(result.otherCount, 1);

  const lb = getLeaderboardRows(settings);
  assert.equal(lb[0].modelId, 'payg/claude-4');
  assert.equal(lb[0].wins, 1);
  assert.equal(lb[0].blindWins, 1);
  assert.equal(lb[0].appearances, 1);
  assert.equal(lb[1].modelId, 'sub/deepseek-v4');
  assert.equal(lb[1].wins, 0);
  assert.equal(lb[1].appearances, 1);
});

test('v2.2.1 Rich Preview Renderer preserves <style>/<details>/<svg>, blocks XSS, routes messageFormatting, and strips CSS from countWords', () => {
  const demHtmlAndProse = [
    '<style>',
    '.dem-card { --dem-paper: #33284e; /* Unfold animation */ color: #ece5da; }',
    '</style>',
    '<details class="dem-card dem-scene-plan" open><summary><span class="dem-card__icon"><svg viewBox="0 0 64 64"><ellipse cx="32" cy="57" rx="22" ry="3.2" fill="#000"></ellipse></svg></span>Scene Plan</summary><div class="dem-scene-plan__body">Keep banter brisk.</div></details>',
    '<script>window.__xss = 1;</script><img src="x" onerror="alert(1)">',
    '',
    '*Rain tapped the glass.* "You are late," **Lyra** murmured.',
  ].join('\n');

  const formatted = formatRpHtml(demHtmlAndProse);

  // <style> block & CSS comments stay intact (never turned into <em> or escaped into visible text)
  assert.ok(formatted.includes('<style>'), 'Expected real <style> tag preserved');
  assert.ok(
    formatted.includes('/* Unfold animation */'),
    'CSS comment inside <style> must NOT be corrupted by *italics* parser',
  );
  // HTML tag attributes stay intact (not wrapped in <q>)
  assert.ok(formatted.includes('<details class="dem-card dem-scene-plan" open>'));
  assert.ok(formatted.includes('<svg viewBox="0 0 64 64">'));
  // Prose outside tags gets italics, bold, and quote formatting
  assert.ok(formatted.includes('<em class="sna-rp-em">Rain tapped the glass.</em>'));
  assert.ok(formatted.includes('<q class="sna-rp-quote">&quot;You are late,&quot;</q>'));
  assert.ok(formatted.includes('<strong>Lyra</strong>'));
  // XSS vectors stripped
  assert.ok(!formatted.includes('<script'), '<script> must be stripped');
  assert.ok(!formatted.includes('onerror'), 'inline onerror handler must be stripped');

  // countWords strips <style>, <svg>, and HTML tags completely
  const wc = countWords(formatted);
  assert.equal(
    wc,
    14,
    `Expected 14 visible words ("Scene Plan Keep banter brisk. Rain tapped the glass. You are late, Lyra murmured."), got ${wc}`,
  );

  // Active-preset completed card routes through context.messageFormatting with undefined message_id (depth 0)
  const formattingCalls = [];
  const mockContext = {
    name2: 'Lyra',
    substituteParams: (s) => s.replace(/\{\{#if \.enabled\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1'),
    messageFormatting(mes, chName, isSystem, isUser, messageId) {
      formattingCalls.push({ mes, chName, isSystem, isUser, messageId });
      return `<div class="native-st-formatted">${mes}</div>`;
    },
  };

  const activeCand = {
    content: 'Hello from active preset!',
    usesCustomPreset: false,
    status: 'done',
  };
  const activeHtml = renderCandidatePreviewHtml(activeCand, mockContext);
  assert.equal(formattingCalls.length, 1);
  assert.equal(formattingCalls[0].chName, 'Lyra');
  assert.equal(formattingCalls[0].messageId, undefined, 'message_id must be omitted so depth=0');
  assert.ok(activeHtml.includes('class="native-st-formatted"'));

  // Custom-preset slot bypasses active-preset messageFormatting, respects minDepth/maxDepth & skips setvar on preview
  const customPresetObj = {
    extensions: {
      regex_scripts: [
        {
          scriptName: 'Skip deeper turns',
          findRegex: '/banter/g',
          replaceString: 'WRONG_DEPTH',
          placement: [2],
          minDepth: 1,
          maxDepth: 2,
          markdownOnly: true,
        },
        {
          scriptName: 'Skip variable mutation in preview',
          findRegex: '/^/',
          replaceString: '{{setvar::dem_mem::1}}',
          placement: [2],
          markdownOnly: false,
        },
        {
          scriptName: 'DEM Scene Plan HUD',
          findRegex: '/{{#if .enabled}}<scene_plan>([\\s\\S]*?)<\\/scene_plan>{{/if}}/gi',
          replaceString: '<style>.dem-card{color:#ece5da}</style><details class="dem-card"><summary>Plan</summary>$1</details>',
          placement: [2],
          minDepth: null,
          maxDepth: 0,
          markdownOnly: true,
        },
      ],
    },
  };

  const previewRegexed = applyPresetOutputRegexes(
    '<scene_plan>Keep banter sharp.</scene_plan>\n\n"Ready?"',
    {
      presetObj: customPresetObj,
      forDisplayOnly: true,
      depth: 0,
      substituteParams: mockContext.substituteParams,
    },
  );
  assert.ok(!previewRegexed.includes('WRONG_DEPTH'), 'minDepth=1 script must not fire at depth=0');
  assert.ok(!previewRegexed.includes('setvar'), 'setvar script must be skipped in display preview');
  assert.ok(previewRegexed.includes('<details class="dem-card">'));

  const customCand = {
    content: '<scene_plan>Keep banter sharp.</scene_plan>\n\n"Ready?"',
    usesCustomPreset: true,
    presetObj: customPresetObj,
    status: 'done',
  };
  const customHtml = renderCandidatePreviewHtml(customCand, mockContext);
  assert.equal(formattingCalls.length, 1, 'Custom-preset slot must not run active-preset messageFormatting');
  assert.ok(customHtml.includes('<style>.dem-card{color:#ece5da}</style>'));
  assert.ok(customHtml.includes('<details class="dem-card"><summary>Plan</summary>Keep banter sharp.</details>'));
  assert.ok(customHtml.includes('<q class="sna-rp-quote">&quot;Ready?&quot;</q>'));
});
