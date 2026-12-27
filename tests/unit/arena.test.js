import assert from 'node:assert/strict';
import test from 'node:test';

import { getCandidateDisplayMeta } from '../../src/arena-drawer.js';
import {
  buildModelGenerationRequest,
  buildSwipeCommitData,
  commitArenaWinner,
} from '../../src/arena-runner.js';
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
