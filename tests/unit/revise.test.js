import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildExpandOutlineMessages,
  buildReviseMessages,
  commitRevisedSwipe,
  resolveHelperTarget,
  runSurgicalRevise,
} from '../../src/revise-runner.js';
import { normalizeSettings } from '../../src/settings.js';

test('buildReviseMessages and buildExpandOutlineMessages construct focused prompts', () => {
  const reviseMsgs = buildReviseMessages({
    originalText: 'She glared across the bar. "Leave now."',
    feedback: 'Make her tone warmer.',
    characterName: 'Aria',
    userName: 'Dan',
  });
  assert.equal(reviseMsgs.length, 2);
  assert.equal(reviseMsgs[0].role, 'system');
  assert.match(reviseMsgs[0].content, /NEVER continue the story past the original ending/i);
  assert.match(reviseMsgs[1].content, /Make her tone warmer\./);

  const expand3rd = buildExpandOutlineMessages({
    outlineText: 'dan orders ale and asks about the storm',
    pov: '3rd',
    characterName: 'Aria',
    userName: 'Dan',
  });
  assert.match(expand3rd[0].content, /third-person POV/i);
  assert.match(expand3rd[1].content, /dan orders ale/);

  const expand1stEmpty = buildExpandOutlineMessages({
    outlineText: '',
    pov: '1st',
    characterName: 'Aria',
    userName: 'Dan',
  });
  assert.match(expand1stEmpty[0].content, /first-person POV/i);
  assert.match(expand1stEmpty[1].content, /next user beat/i);
});

test('Sub Helper routing forces nanogpt_payg_override: false ($0) even when active model is PAYG', async () => {
  const settings = normalizeSettings({
    reviseModelMode: 'sub_helper',
    reviseHelperModelId: 'z-ai/glm-5.3-flash-uncensored',
  });
  const baseOaiSettings = {
    chat_completion_source: 'nanogpt',
    nanogpt_model: 'anthropic/claude-sonnet-4',
    nanogpt_payg_override: true,
    stream_openai: true,
  };
  const catalogMap = new Map([
    ['anthropic/claude-sonnet-4', { id: 'anthropic/claude-sonnet-4', tier: 'payg' }],
    ['z-ai/glm-5.3-flash-uncensored', { id: 'z-ai/glm-5.3-flash-uncensored', tier: 'sub' }],
  ]);

  const subTarget = resolveHelperTarget({ settings, catalogMap, baseOaiSettings });
  assert.equal(subTarget.mode, 'sub_helper');
  assert.equal(subTarget.modelId, 'z-ai/glm-5.3-flash-uncensored');
  assert.equal(subTarget.tier, 'sub');
  assert.equal(subTarget.forcePaygOff, true);

  const activeTarget = resolveHelperTarget({
    settings,
    catalogMap,
    baseOaiSettings,
    modeOverride: 'active',
  });
  assert.equal(activeTarget.mode, 'active');
  assert.equal(activeTarget.modelId, 'anthropic/claude-sonnet-4');
  assert.equal(activeTarget.tier, 'payg');
  assert.equal(activeTarget.forcePaygOff, false);

  // Verify live SSE streaming via runSurgicalRevise sends nanogpt_payg_override: false
  let sentBody = null;
  const deltas = [];
  const encoder = new TextEncoder();
  const sseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"She smiled warmly. "}}]}\n\n'),
      );
      controller.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"\\"Stay a while.\\""}}]}\n\n'),
      );
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  const mockFetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(sseBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };

  const result = await runSurgicalRevise({
    originalText: 'She glared. "Leave."',
    feedback: 'Make her friendly.',
    catalogMap,
    settings,
    context: {
      name1: 'Dan',
      name2: 'Aria',
      chatCompletionSettings: baseOaiSettings,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    },
    openaiMod: null,
    fetchImpl: mockFetch,
    onDelta: (d) => deltas.push(d.content),
  });

  assert.equal(sentBody.model, 'z-ai/glm-5.3-flash-uncensored');
  assert.equal(sentBody.nanogpt_payg_override, false);
  assert.equal(deltas.length, 2);
  assert.equal(result.content, 'She smiled warmly. "Stay a while."');
  assert.equal(result.mode, 'sub_helper');
});

test('commitRevisedSwipe appends a new native swipe with revision_feedback and saves chat', async () => {
  let saveCalls = 0;
  let reloadCalls = 0;
  const emitted = [];
  const context = {
    chat: [
      { name: 'Dan', is_user: true, mes: 'Hi.' },
      {
        name: 'Aria',
        is_user: false,
        mes: 'Original reply.',
        extra: { model: 'anthropic/claude-sonnet-4' },
      },
    ],
    async saveChat() {
      saveCalls += 1;
    },
    async reloadCurrentChat() {
      reloadCalls += 1;
    },
    eventTypes: { MESSAGE_SWIPED: 'message_swiped' },
    eventSource: {
      async emit(evt, arg) {
        emitted.push([evt, arg]);
      },
    },
  };

  const res = await commitRevisedSwipe({
    revisedText: '[STRIP] Revised reply.',
    feedback: 'Make it warmer',
    modelId: 'z-ai/glm-5.3-flash-uncensored',
    tier: 'sub',
    source: 'nanogpt',
    context,
    regexTransform: async (t) => t.replace(/^\[STRIP\]\s*/, ''),
  });

  assert.equal(res.messageIndex, 1);
  assert.equal(res.swipeId, 1);
  assert.equal(res.swipeCount, 2);
  assert.equal(saveCalls, 1);
  assert.equal(reloadCalls, 1);
  assert.deepEqual(emitted, [['message_swiped', 1]]);

  const msg = context.chat[1];
  assert.deepEqual(msg.swipes, ['Original reply.', 'Revised reply.']);
  assert.equal(msg.mes, 'Revised reply.');
  assert.equal(msg.swipe_id, 1);
  assert.equal(msg.swipe_info[1].extra.revision_feedback, 'Make it warmer');
  assert.equal(msg.swipe_info[1].extra.model, 'z-ai/glm-5.3-flash-uncensored');
});
