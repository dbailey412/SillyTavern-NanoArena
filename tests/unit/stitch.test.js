import assert from 'node:assert/strict';
import test from 'node:test';

import {
  commitArenaStitchedResult,
  commitSwipesStitchedResult,
  createStitchSession,
  splitDialogue,
  splitParagraphs,
  splitSentences,
} from '../../src/stitch-engine.js';

test('splitParagraphs, splitDialogue, and splitSentences handle RP prose accurately', () => {
  const sample =
    'Dr. Vance stepped inside. "Wait!" she whispered softly. "Did Mr. Hale arrive?" He nodded once.\n\n*Rain tapped the glass.* «Not yet,» replied Aria.';

  const paras = splitParagraphs(sample);
  assert.equal(paras.length, 2);
  assert.equal(paras[0].kind, 'paragraph');

  const dialogue = splitDialogue(sample);
  const kinds = dialogue.map((b) => b.kind);
  assert.ok(kinds.includes('dialogue'));
  assert.ok(kinds.includes('narration'));
  assert.ok(dialogue.some((b) => b.kind === 'dialogue' && b.text === '"Wait!"'));
  assert.ok(dialogue.some((b) => b.kind === 'dialogue' && b.text === '«Not yet,»'));

  const sentences = splitSentences(sample);
  const texts = sentences.map((s) => s.text);
  // Preserves "Dr. Vance" and "Mr. Hale" without breaking on title abbreviations
  assert.ok(texts.includes('Dr. Vance stepped inside.'));
  // Preserves lowercase dialogue tag `"Wait!" she whispered softly.` as one sentence
  assert.ok(texts.includes('"Wait!" she whispered softly.'));
  // Splits capitalized narration after closing quote `"Did Mr. Hale arrive?"` / `He nodded once.`
  assert.ok(texts.includes('"Did Mr. Hale arrive?"'));
  assert.ok(texts.includes('He nodded once.'));
});

test('createStitchSession supports swap-in-place, reorder, delete, insert, joiners, raw mode, granularity switch, and undo', () => {
  const donors = [
    {
      id: 'cand-a',
      modelId: 'deepseek/deepseek-v4-flash',
      label: 'Candidate A',
      shortBadge: 'A',
      text: 'Para A1.\n\nPara A2.',
      colorIndex: 0,
    },
    {
      id: 'cand-b',
      modelId: 'anthropic/claude-sonnet-4',
      label: 'Candidate B',
      shortBadge: 'B',
      text: 'Para B1.\n\nPara B2.\n\nPara B3.',
      colorIndex: 1,
    },
  ];

  const session = createStitchSession({ donors, granularity: 'paragraphs' });
  assert.equal(session.getBlocks().length, 2);
  assert.equal(session.getAssembledText(), 'Para A1.\n\nPara A2.');

  // Swap block 1 (index 1) in-place with Candidate B's block 1
  assert.equal(session.swapBlock(1, 'cand-b', 1), true);
  assert.equal(session.getAssembledText(), 'Para A1.\n\nPara B2.');
  assert.deepEqual(session.getUsedDonorModelIds(), [
    'deepseek/deepseek-v4-flash',
    'anthropic/claude-sonnet-4',
  ]);

  // Cycle joiner on block 0: \n\n -> \n -> ' '
  assert.equal(session.cycleJoiner(0), '\n');
  assert.equal(session.getAssembledText(), 'Para A1.\nPara B2.');
  assert.equal(session.cycleJoiner(0), ' ');
  assert.equal(session.getAssembledText(), 'Para A1. Para B2.');

  // Reorder blocks (move block 1 up to index 0)
  assert.equal(session.moveBlock(1, -1), true);
  assert.equal(session.getBlocks()[0].text, 'Para B2.');

  // Insert block from donor B
  assert.equal(session.insertBlock(1, 'cand-b', 2), true);
  assert.equal(session.getBlocks().length, 3);
  assert.equal(session.getBlocks()[2].text, 'Para B3.');

  // Live granularity switch to sentences without losing current draft
  assert.equal(session.setGranularity('sentences'), true);
  assert.equal(session.getGranularity(), 'sentences');
  assert.match(session.getAssembledText(), /Para B2\./);
  assert.match(session.getAssembledText(), /Para B3\./);

  // Raw Text mode edit + Undo
  session.toggleRawMode(true);
  assert.equal(session.isRawMode(), true);
  session.commitRawTextEdit('Custom manual prose.');
  assert.equal(session.getAssembledText(), 'Custom manual prose.');
  assert.equal(session.getWordCount(), 3);

  assert.equal(session.undo(), true);
  assert.notEqual(session.getAssembledText(), 'Custom manual prose.');
  assert.equal(session.canUndo(), true);

  // Use Donor B as base
  assert.equal(session.useAsBase('cand-b'), true);
  assert.equal(session.getBlocks().length, 3);
});

test('commitArenaStitchedResult saves all Arena candidates plus stitched winner as native swipes', async () => {
  let saveCalls = 0;
  const emitted = [];
  const context = {
    name2: 'Aria',
    chat: [{ name: 'Dan', is_user: true, mes: 'Open the door.' }],
    async saveChat() {
      saveCalls += 1;
    },
    addOneMessage() {},
    eventTypes: { MESSAGE_RECEIVED: 'message_received' },
    eventSource: {
      async emit(evt, arg) {
        emitted.push([evt, arg]);
      },
    },
  };

  const runState = {
    source: 'nanogpt',
    startedAt: Date.now() - 500,
    submittedUserMessage: true,
    candidates: [
      { id: 'c1', modelId: 'sub/m1', tier: 'sub', status: 'done', content: '[OOC] A1' },
      { id: 'c2', modelId: 'payg/m2', tier: 'payg', status: 'done', content: '[OOC] B1' },
    ],
  };

  const res = await commitArenaStitchedResult({
    runState,
    stitchedText: '[OOC] A1\n\nB1',
    donorIds: ['sub/m1', 'payg/m2'],
    context,
    regexTransform: async (t) => t.replace(/^\[OOC\]\s*/, ''),
  });

  assert.equal(saveCalls, 1);
  assert.equal(context.chat.length, 2);
  const msg = context.chat[1];
  assert.equal(msg.swipes.length, 3);
  assert.equal(msg.swipe_id, 2);
  assert.equal(msg.mes, 'A1\n\nB1');
  assert.equal(msg.extra.stitched, true);
  assert.deepEqual(msg.extra.donors, ['sub/m1', 'payg/m2']);
  assert.equal(msg.swipe_info[2].extra.stitched, true);
  assert.deepEqual(emitted, [['message_received', 1]]);
  assert.equal(res.candidateCount, 2);
});

test('commitSwipesStitchedResult supports both Save as New Swipe and Save & Clean Up', async () => {
  let saveCalls = 0;
  let reloadCalls = 0;
  const emitted = [];
  const context = {
    chat: [
      {
        name: 'Aria',
        is_user: false,
        mes: 'Swipe one.',
        swipe_id: 0,
        swipes: ['Swipe one.', 'Swipe two.'],
        swipe_info: [{ extra: { model: 'm1' } }, { extra: { model: 'm2' } }],
        extra: {},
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

  // Mode 1: Save as New Swipe
  const appended = await commitSwipesStitchedResult({
    messageIndex: 0,
    stitchedText: 'Swipe one.\n\nSwipe two.',
    donorIds: ['m1', 'm2'],
    cleanupUnused: false,
    context,
    regexTransform: async (t) => t,
  });
  assert.equal(appended.swipeCount, 3);
  assert.equal(appended.swipeId, 2);
  assert.equal(context.chat[0].swipes.length, 3);
  assert.equal(context.chat[0].extra.stitched, true);

  // Mode 2: Save & Clean Up
  const cleaned = await commitSwipesStitchedResult({
    messageIndex: 0,
    stitchedText: 'Clean stitched final.',
    donorIds: ['m1', 'm2'],
    cleanupUnused: true,
    context,
    regexTransform: async (t) => t,
  });
  assert.equal(cleaned.swipeCount, 1);
  assert.equal(cleaned.swipeId, 0);
  assert.equal(cleaned.cleanedUp, true);
  assert.deepEqual(context.chat[0].swipes, ['Clean stitched final.']);
  assert.equal(saveCalls, 2);
  assert.equal(reloadCalls, 2);
  assert.equal(emitted.length, 2);
});
