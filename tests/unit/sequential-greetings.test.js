import assert from 'node:assert/strict';
import test from 'node:test';

import {
  appendSequentialGreetingToChat,
  inspectChatGreetingProgress,
  undoLastInsertedGreeting,
} from '../../src/sequential-greetings.js';

test('inspectChatGreetingProgress hides on 1-greeting cards and tracks played + next scenes on multi-greeting cards', () => {
  // 1. Single-greeting card -> hasMultipleGreetings: false (zero Steering Bar clutter)
  const singleCtx = {
    characterId: 0,
    name1: 'Dan',
    name2: 'Ayla',
    characters: [
      {
        name: 'Ayla',
        first_mes: 'Hello {{user}}, welcome!',
        data: { alternate_greetings: [] },
      },
    ],
    chat: [{ name: 'Ayla', is_user: false, is_system: false, mes: 'Hello Dan, welcome!' }],
  };
  const singleProg = inspectChatGreetingProgress(singleCtx);
  assert.equal(singleProg.hasMultipleGreetings, false);
  assert.equal(singleProg.totalCount, 1);

  // 2. Multi-greeting card (Opening + 2 sequential chapters)
  const multiCtx = {
    characterId: 0,
    name1: 'Dan',
    name2: 'Giulia',
    characters: [
      {
        name: 'Giulia',
        first_mes: '**Chapter 1: Campfire Trouble**\n\n"Excuse me {{user}}, could you help us with our campfire?"',
        data: {
          alternate_greetings: [
            '**Chapter 2: Next Morning by the Lake**\n\n{{setvar::day::2}}Morning mist rises over the lake as {{char}} waves to {{user}}.',
            '**Chapter 3: The Mountain Trail**\n\nPacks strapped tight, {{char}} points up the ridge.',
          ],
        },
      },
    ],
    chat: [
      {
        name: 'Giulia',
        is_user: false,
        is_system: false,
        mes: '**Chapter 1: Campfire Trouble**\n\n"Excuse me Dan, could you help us with our campfire?"',
        swipe_id: 0,
      },
      {
        name: 'Dan',
        is_user: true,
        is_system: false,
        mes: 'Sure, pass me the kindling.',
      },
      {
        name: 'Giulia',
        is_user: false,
        is_system: false,
        mes: 'She hands over the dry cedar twigs with a relieved smile.',
      },
    ],
  };

  const prog1 = inspectChatGreetingProgress(multiCtx);
  assert.equal(prog1.hasMultipleGreetings, true);
  assert.equal(prog1.totalCount, 3);
  assert.equal(prog1.playedCount, 1);
  assert.deepEqual(prog1.playedIndices, [0]);
  assert.equal(prog1.nextGreeting.greetingIndex, 1);
  assert.equal(prog1.nextGreeting.sceneNumber, 2);
  assert.equal(prog1.nextGreeting.title, 'Chapter 2: Next Morning by the Lake');
  // Read-only preview must NOT expose raw {{setvar::...}} and must expand {{user}}/{{char}}
  assert.ok(!prog1.nextGreeting.previewText.includes('setvar'));
  assert.ok(prog1.nextGreeting.previewText.includes('Giulia waves to Dan'));
});

test('appendSequentialGreetingToChat preserves prior chat memory, inserts transition beat, evaluates macros on commit, and supports undo', async () => {
  const vars = {};
  const addedDomMessages = [];
  const emittedEvents = [];
  let saveCount = 0;
  let reloadCount = 0;

  const ctx = {
    chatId: 'chat-seq-1',
    characterId: 0,
    name1: 'Dan',
    name2: 'Giulia',
    characters: [
      {
        name: 'Giulia',
        first_mes: 'Scene 1 opening.',
        data: {
          alternate_greetings: [
            '{{setvar::chapter::2}}**[Scene 2: Harbor Dawn]**\n\n"{{user}}, you actually remembered!" {{char}} laughs.',
            '**[Scene 3: Evening Market]**\n\nLanterns glow along the pier.',
          ],
        },
      },
    ],
    chat: [
      { name: 'Giulia', is_user: false, is_system: false, mes: 'Scene 1 opening.' },
      { name: 'Dan', is_user: true, is_system: false, mes: 'My secret codeword is PINEAPPLE.' },
      { name: 'Giulia', is_user: false, is_system: false, mes: 'I will remember PINEAPPLE forever.' },
    ],
    substituteParams(str) {
      return String(str)
        .replace(/\{\{setvar::([^:}]+)::([^}]*)\}\}/g, (_, k, v) => {
          vars[k] = v;
          return '';
        })
        .replace(/\{\{user\}\}/gi, 'Dan')
        .replace(/\{\{char\}\}/gi, 'Giulia');
    },
    addOneMessage(m) {
      addedDomMessages.push(m);
    },
    async saveChat() {
      saveCount += 1;
    },
    async reloadCurrentChat() {
      reloadCount += 1;
    },
    eventTypes: {
      USER_MESSAGE_RENDERED: 'user_message_rendered',
      MESSAGE_RECEIVED: 'message_received',
      CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    },
    eventSource: {
      async emit(evt, idx) {
        emittedEvents.push([evt, idx]);
      },
    },
  };

  // Advance to Greeting #2 (index 1) while keeping all Scene 1 messages in chat!
  const res = await appendSequentialGreetingToChat({
    context: ctx,
    greetingIndex: 1,
    insertTransition: true,
    customTransitionText: '',
    expectedChatId: 'chat-seq-1',
    regexTransform: async (t) => t,
  });

  assert.equal(res.inserted, true);
  assert.equal(res.sceneNumber, 2);
  assert.equal(res.transitionInserted, true);
  assert.equal(vars.chapter, '2', 'substituteParams must execute {{setvar}} on commit');
  assert.equal(ctx.chat.length, 5, 'Original 3 messages + 1 transition beat + 1 Scene 2 greeting');
  // Verify Scene 1 memory is 100% intact in chat history!
  assert.ok(ctx.chat[1].mes.includes('PINEAPPLE'));
  assert.ok(ctx.chat[2].mes.includes('PINEAPPLE'));
  // Verify strict assistant -> user (transition) -> assistant (Scene 2) role alternation!
  assert.equal(ctx.chat[2].is_user, false);
  assert.equal(ctx.chat[3].is_user, true);
  assert.ok(ctx.chat[3].mes.includes('Scene Transition'));
  assert.equal(ctx.chat[4].is_user, false);
  assert.ok(ctx.chat[4].mes.includes('"Dan, you actually remembered!" Giulia laughs.'));
  assert.equal(saveCount, 1);
  assert.ok(emittedEvents.some(([e]) => e === 'character_message_rendered'));

  // Progress now shows 2/3 played and Scene 3 recommended next, with Undo available
  const prog2 = inspectChatGreetingProgress(ctx);
  assert.equal(prog2.playedCount, 2);
  assert.equal(prog2.nextGreeting.sceneNumber, 3);
  assert.equal(prog2.canUndoLastInsert, true);

  // Undo atomically removes both Scene 2 greeting AND its paired transition beat
  const undone = await undoLastInsertedGreeting(ctx);
  assert.equal(undone.undone, true);
  assert.equal(undone.removedCount, 2);
  assert.equal(ctx.chat.length, 3);
  assert.equal(reloadCount, 1);
});
