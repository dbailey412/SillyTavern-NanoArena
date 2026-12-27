import assert from 'node:assert/strict';
import test from 'node:test';

import { launchParallelArenaRun } from '../../src/arena-runner.js';
import {
  createDirectorNoteStore,
  injectDirectorNoteIntoMessages,
} from '../../src/director-note.js';
import { normalizeSettings } from '../../src/settings.js';

test('injectDirectorNoteIntoMessages injects at configurable role and depth', () => {
  const base = [
    { role: 'system', content: 'System prompt' },
    { role: 'user', content: 'Hello' },
  ];

  const appended = injectDirectorNoteIntoMessages(base, 'Notice the mud on his boots', {
    role: 'system',
    depth: 0,
  });
  assert.equal(appended.length, 3);
  assert.equal(appended[2].role, 'system');
  assert.match(appended[2].content, /Notice the mud on his boots/);

  const depth1 = injectDirectorNoteIntoMessages(base, 'Keep tension high', {
    role: 'user',
    depth: 1,
  });
  assert.equal(depth1.length, 3);
  assert.equal(depth1[1].role, 'user');
  assert.match(depth1[1].content, /Keep tension high/);
  assert.equal(depth1[2].content, 'Hello');
});

test('Director Note auto-clears after 1 single-model turn and ignores dryRun events', async () => {
  const listeners = new Map();
  const context = {
    eventTypes: { CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready' },
    eventSource: {
      on(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      async emit(evt, data) {
        for (const fn of listeners.get(evt) || []) await fn(data);
      },
    },
  };

  const settings = normalizeSettings({});
  const store = createDirectorNoteStore();
  store.bindPromptReadyListener(context, () => settings);

  store.set('Mention the silver locket');
  assert.equal(store.hasNote(), true);

  // dryRun MUST NOT consume the Director Note
  const dryChat = [{ role: 'user', content: 'Hi' }];
  await context.eventSource.emit('chat_completion_prompt_ready', { chat: dryChat, dryRun: true });
  assert.equal(dryChat.length, 1);
  assert.equal(store.get(), 'Mention the silver locket');

  // Real turn injects once and auto-clears
  const realChat1 = [{ role: 'user', content: 'Hi' }];
  await context.eventSource.emit('chat_completion_prompt_ready', { chat: realChat1, dryRun: false });
  assert.equal(realChat1.length, 2);
  assert.match(realChat1[1].content, /Mention the silver locket/);
  assert.equal(store.hasNote(), false);

  // Subsequent turn has no leftover note
  const realChat2 = [{ role: 'user', content: 'Next turn' }];
  await context.eventSource.emit('chat_completion_prompt_ready', { chat: realChat2, dryRun: false });
  assert.equal(realChat2.length, 1);
});

test('Parallel Arena injects Director Note into all concurrent model requests and auto-clears', async () => {
  const listeners = new Map();
  const capturedPayloads = [];
  const context = {
    name1: 'Dan',
    name2: 'Aria',
    chat: [{ name: 'Dan', is_user: true, mes: 'I step inside.' }],
    chatCompletionSettings: {
      chat_completion_source: 'nanogpt',
      nanogpt_model: 'sub/m1',
      stream_openai: false,
    },
    eventTypes: { CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready' },
    eventSource: {
      on(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      once(evt, fn) {
        const w = (arg) => {
          const arr = listeners.get(evt) || [];
          const i = arr.indexOf(w);
          if (i >= 0) arr.splice(i, 1);
          return fn(arg);
        };
        this.on(evt, w);
      },
      removeListener(evt, fn) {
        const arr = listeners.get(evt) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      async emit(evt, data) {
        for (const fn of [...(listeners.get(evt) || [])]) await fn(data);
      },
    },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    async Generate(_type, opts = {}) {
      await this.eventSource.emit('chat_completion_prompt_ready', {
        chat: [{ role: 'user', content: 'I step inside.' }],
        dryRun: Boolean(opts.dryRun),
      });
    },
  };

  const settings = normalizeSettings({});
  const store = createDirectorNoteStore();
  store.bindPromptReadyListener(context, () => settings);
  store.set('Have her notice the mud on his boots');

  const catalogMap = new Map([
    ['sub/m1', { id: 'sub/m1', name: 'M1', tier: 'sub' }],
    ['payg/m2', { id: 'payg/m2', name: 'M2', tier: 'payg' }],
  ]);

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedPayloads.push(body);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: `Reply from ${body.model}` } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const { completionPromise } = await launchParallelArenaRun({
    modelIds: ['sub/m1', 'payg/m2'],
    catalogMap,
    settings,
    context,
    openaiMod: null,
    fetchImpl: mockFetch,
    doc: null,
    consumeDirectorNote: () => store.consume(),
  });
  await completionPromise;

  assert.equal(capturedPayloads.length, 2);
  for (const payload of capturedPayloads) {
    assert.equal(payload.messages.length, 2);
    assert.match(payload.messages[1].content, /Have her notice the mud on his boots/);
  }
  assert.equal(store.hasNote(), false, 'Director Note should auto-clear after Arena launch');
});
