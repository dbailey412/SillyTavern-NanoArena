import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const MOCK_SUB_CATALOG = {
  object: 'list',
  data: [
    { id: 'deepseek/deepseek-v4-flash', owned_by: 'deepseek' },
    { id: 'z-ai/glm-5.3-flash-uncensored', owned_by: 'z-ai' },
    { id: 'sub-only/veiled-calla-12b', owned_by: 'community' },
  ],
};

const MOCK_DETAILED_CATALOG = {
  object: 'list',
  data: [
    {
      id: 'deepseek/deepseek-v4-flash',
      name: 'DeepSeek V4 Flash',
      context_length: 262144,
      pricing: { prompt: 0.1, completion: 0.4, currency: 'USD', unit: 'per_million_tokens' },
      capabilities: { reasoning: true, vision: false },
      subscription: { included: true },
    },
    {
      id: 'deepseek/deepseek-v4-flash-0731',
      name: 'DeepSeek V4 Flash 0731',
      context_length: 262144,
      pricing: { prompt: 0.1, completion: 0.4, currency: 'USD', unit: 'per_million_tokens' },
      capabilities: { reasoning: true, vision: false },
      subscription: { included: false },
    },
    {
      id: 'z-ai/glm-5.3-flash-uncensored',
      name: 'GLM 5.3 Flash Uncensored',
      context_length: 131072,
      pricing: { prompt: 0.08, completion: 0.32, currency: 'USD', unit: 'per_million_tokens' },
      capabilities: { reasoning: false, vision: false },
      subscription: { included: true },
    },
    {
      id: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4',
      context_length: 200000,
      pricing: { prompt: 3, completion: 15, currency: 'USD', unit: 'per_million_tokens' },
      capabilities: { reasoning: true, vision: true },
      subscription: { included: false },
    },
    {
      id: 'qwen/qwen3-coder',
      name: 'Qwen3 Coder',
      context_length: 131072,
      pricing: { prompt: 0.2, completion: 0.8, currency: 'USD', unit: 'per_million_tokens' },
      capabilities: { reasoning: false, vision: false },
      subscription: { included: false },
    },
  ],
};

function buildMockHostHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Mock TauriTavern v2.5.1 Host</title>
  <link rel="stylesheet" href="/scripts/extensions/third-party/SillyTavern-NanoArena/style.css" />
  <style>
    body { margin: 0; padding: 12px; background: #0d1117; color: #e6edf3; font-family: sans-serif; }
    #chat { min-height: 120px; border: 1px solid #30363d; padding: 8px; margin-bottom: 12px; }
    .mes { padding: 6px 8px; margin-bottom: 6px; border-radius: 6px; background: #161b22; }
    #send_form { display: flex; gap: 6px; align-items: center; margin-bottom: 12px; }
    #send_textarea { flex: 1; min-height: 44px; }
    #rightSendForm { display: flex; align-items: center; gap: 4px; }
    #nanogpt_form { padding: 10px; border: 1px solid #30363d; border-radius: 8px; margin-bottom: 12px; }
    #model_nanogpt_select { width: 100%; min-height: 38px; margin-bottom: 8px; }
  </style>
</head>
<body>
  <div id="chat"></div>

  <div id="send_form">
    <div id="leftSendForm"></div>
    <textarea id="send_textarea" placeholder="Type RP message..."></textarea>
    <div id="rightSendForm">
      <button id="send_but" type="button">Send</button>
    </div>
  </div>

  <div id="nanogpt_form" data-source="nanogpt">
    <select id="model_nanogpt_select">
      <option value="deepseek/deepseek-v4-flash">deepseek/deepseek-v4-flash</option>
    </select>
    <select id="nanogpt_provider"><option value="">Auto</option></select>
    <label>
      <input id="nanogpt_payg_override" type="checkbox" />
      Force NanoGPT pay-as-you-go billing for this request.
    </label>
  </div>

  <div id="extensions_settings2"></div>
  <div id="extensionsMenu"></div>

  <script type="module">
    import * as openaiMod from '/scripts/openai.js';

    window.__openaiMod = openaiMod;
    window.__unauthorizedChatMutations = [];
    window.__saveChatCalls = 0;
    window.__nativeAddingMessage = false;

    const chatEl = document.getElementById('chat');
    const chatObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (
            node.nodeType === 1 &&
            (!node.classList.contains('mes') || node.dataset.nativeMes !== '1')
          ) {
            window.__unauthorizedChatMutations.push({
              tag: node.tagName,
              className: node.className,
              id: node.id,
            });
          }
        }
      }
    });
    chatObserver.observe(chatEl, { childList: true });

    const listeners = new Map();
    const eventSource = {
      on(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, new Set());
        listeners.get(evt).add(fn);
      },
      once(evt, fn) {
        const wrapper = (...args) => {
          eventSource.removeListener(evt, wrapper);
          return fn(...args);
        };
        eventSource.on(evt, wrapper);
      },
      removeListener(evt, fn) {
        listeners.get(evt)?.delete(fn);
      },
      async emit(evt, ...args) {
        for (const fn of [...(listeners.get(evt) || [])]) {
          await fn(...args);
        }
      },
    };

    const eventTypes = {
      APP_READY: 'app_ready',
      CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
      USER_MESSAGE_RENDERED: 'user_message_rendered',
      MESSAGE_RECEIVED: 'message_received',
      MESSAGE_SWIPED: 'message_swiped',
      SETTINGS_UPDATED: 'settings_updated',
      CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
      CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
    };

    const chat = [
      { name: 'Megumin', is_user: false, is_system: false, mes: 'Welcome, traveler!' },
    ];

    function addOneMessage(msg) {
      const div = document.createElement('div');
      div.className = 'mes';
      div.dataset.nativeMes = '1';
      div.dataset.isUser = String(Boolean(msg.is_user));
      div.textContent = msg.name + ': ' + msg.mes;
      chatEl.appendChild(div);
    }

    addOneMessage(chat[0]);

    const context = {
      name1: 'Dan',
      name2: 'Megumin',
      chat,
      chatCompletionSettings: openaiMod.oai_settings,
      extensionSettings: {},
      eventSource,
      eventTypes,
      getRequestHeaders() {
        return { 'Content-Type': 'application/json' };
      },
      saveSettingsDebounced() {},
      async saveChat() {
        window.__saveChatCalls += 1;
      },
      addOneMessage,
      async reloadCurrentChat() {
        window.__nativeAddingMessage = true;
        try {
          chatEl.innerHTML = '';
          for (const m of chat) addOneMessage(m);
        } finally {
          window.__nativeAddingMessage = false;
        }
      },
      async Generate(_type, opts = {}) {
        const assembled = [
          { role: 'system', content: 'You are Megumin.' },
          ...chat.map((m) => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes })),
        ];
        await eventSource.emit(eventTypes.CHAT_COMPLETION_PROMPT_READY, {
          chat: assembled,
          dryRun: Boolean(opts.dryRun),
        });
      },
    };

    window.SillyTavern = {
      getContext: () => context,
    };

    // Load the real extension ES module
    await import('/scripts/extensions/third-party/SillyTavern-NanoArena/index.js');
    await eventSource.emit(eventTypes.APP_READY);
  </script>
</body>
</html>`;
}

function startMockServer() {
  const generationRequests = [];

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildMockHostHtml());
      return;
    }

    if (urlPath === '/scripts/openai.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`
        export const chat_completion_sources = { NANOGPT: 'nanogpt', OPENAI: 'openai' };
        export const model_list = [];
        export const oai_settings = {
          chat_completion_source: 'nanogpt',
          nanogpt_model: 'deepseek/deepseek-v4-flash',
          nanogpt_provider: '',
          nanogpt_payg_override: false,
          temp_openai: 0.9,
          openai_max_tokens: 512,
          stream_openai: true,
        };
        export async function createGenerationParameters(settings, model, _type, messages) {
          return {
            stream: true,
            canMultiSwipe: true,
            generate_data: {
              model,
              messages,
              stream: true,
              chat_completion_source: settings.chat_completion_source,
              nanogpt_payg_override: Boolean(settings.nanogpt_payg_override),
            },
          };
        }
        export function addAndSelectCustomModelForSource(_source, modelId) {
          oai_settings.nanogpt_model = modelId;
        }
      `);
      return;
    }

    if (urlPath === '/scripts/extensions/regex/engine.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`
        export const regex_placement = { AI_OUTPUT: 2 };
        export function getRegexedString(raw, placement) {
          if (placement === 2) {
            return String(raw).replace(/\\[STRIP_ME\\]/g, '').trim();
          }
          return raw;
        }
      `);
      return;
    }

    if (urlPath === '/api/backends/chat-completions/generate' && req.method === 'POST') {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += chunk;
      const body = JSON.parse(bodyStr || '{}');
      const startedAt = Date.now();
      generationRequests.push({
        model: body.model,
        nanogpt_payg_override: body.nanogpt_payg_override,
        messagesCount: body.messages?.length || 0,
        startedAt,
      });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      const chunks = [
        `[STRIP_ME] *Eyes gleaming*, `,
        `"Behold the reply from `,
        `${body.model}!"`,
      ];

      // 3 chunks x 90ms = ~270ms per model (3 models sequentially would be > 810ms)
      for (const piece of chunks) {
        await new Promise((r) => setTimeout(r, 90));
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // Serve real extension files from repo root
    const extPrefix = '/scripts/extensions/third-party/SillyTavern-NanoArena/';
    if (urlPath.startsWith(extPrefix)) {
      const relPath = urlPath.slice(extPrefix.length);
      const absPath = path.resolve(REPO_ROOT, relPath);
      if (!absPath.startsWith(REPO_ROOT)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      try {
        const content = await fs.readFile(absPath);
        const ext = path.extname(absPath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        generationRequests,
      });
    });
  });
}

async function launchBrowser() {
  // Prefer system Edge (zero download on Windows), fall back to Playwright default chromium
  try {
    return await chromium.launch({ headless: true, channel: 'msedge' });
  } catch {
    return await chromium.launch({ headless: true });
  }
}

async function runSmokeTest() {
  const { server, baseUrl, generationRequests } = await startMockServer();
  const browser = await launchBrowser();
  const pageErrors = [];
  const consoleErrors = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    // Intercept external NanoGPT catalog calls with deterministic fixtures
    await page.route('https://nano-gpt.com/api/subscription/v1/models', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MOCK_SUB_CATALOG),
      });
    });
    await page.route('https://nano-gpt.com/api/v1/models?detailed=true', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MOCK_DETAILED_CATALOG),
      });
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Wait for Curator toolbar to finish loading catalog
    await page.waitForSelector('.sna-curator-toolbar [data-sna-role="billing-badge"]');
    await page.waitForFunction(() => window.SillyTavernNanoArena?.getState()?.catalogModels?.length === 6);

    // 1. Verify openaiMod.model_list was synced in place
    const syncedListLen = await page.evaluate(() => window.__openaiMod.model_list.length);
    assert.equal(syncedListLen, 6, 'openaiMod.model_list should contain all 6 merged models');

    // 2. Verify Curator filter pills update #model_nanogpt_select accurately
    await page.click('.sna-curator-toolbar button[data-sna-tier="payg"]');
    const paygOptions = await page.evaluate(() =>
      [...document.querySelectorAll('#model_nanogpt_select option')].map((o) => o.value),
    );
    assert.ok(paygOptions.includes('anthropic/claude-sonnet-4'), 'PAYG filter includes PAYG model');
    assert.ok(
      paygOptions.includes('deepseek/deepseek-v4-flash'),
      'Active model is always preserved so Select2 never drops selection',
    );
    assert.ok(
      !paygOptions.includes('deepseek/deepseek-v4-flash-0731'),
      'Dated duplicate is smart-hidden',
    );
    assert.ok(!paygOptions.includes('qwen/qwen3-coder'), 'Coding utility model is smart-hidden');

    // 3. Switch to PAYG model -> Auto-PAYG override turns ON
    await page.selectOption('#model_nanogpt_select', 'anthropic/claude-sonnet-4');
    const paygState = await page.evaluate(() => ({
      setting: window.__openaiMod.oai_settings.nanogpt_payg_override,
      checkbox: document.getElementById('nanogpt_payg_override').checked,
      badge: document.querySelector('[data-sna-role="billing-badge"]').textContent,
    }));
    assert.equal(paygState.setting, true);
    assert.equal(paygState.checkbox, true);
    assert.match(paygState.badge, /PAYG.*AUTO-ON/);

    // 4. Switch to Sub model -> Auto-PAYG override turns OFF
    await page.click('.sna-curator-toolbar button[data-sna-tier="sub"]');
    await page.selectOption('#model_nanogpt_select', 'z-ai/glm-5.3-flash-uncensored');
    const subState = await page.evaluate(() => ({
      setting: window.__openaiMod.oai_settings.nanogpt_payg_override,
      checkbox: document.getElementById('nanogpt_payg_override').checked,
      badge: document.querySelector('[data-sna-role="billing-badge"]').textContent,
    }));
    assert.equal(subState.setting, false);
    assert.equal(subState.checkbox, false);
    assert.match(subState.badge, /SUB.*PAYG override OFF/);

    // 5. Open mobile Curator modal, check 44px touch targets, arm 3 Arena models (2 Sub + 1 PAYG), enable Blind Mode
    await page.click('.sna-curator-toolbar button[data-sna-action="open-curator"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');

    // Verify modal is attached to document.body (not #chat)
    const modalParentTag = await page.evaluate(
      () => document.querySelector('[data-sna-component="curator-modal"]').parentElement.tagName,
    );
    assert.equal(modalParentTag, 'BODY');

    const btnHeight = await page.evaluate(() =>
      document.querySelector('[data-sna-modal-action="arena-toggle"]').getBoundingClientRect().height,
    );
    assert.ok(btnHeight >= 44, `Expected mobile touch target >= 44px, got ${btnHeight}px`);

    const arenaLineup = [
      'deepseek/deepseek-v4-flash',
      'z-ai/glm-5.3-flash-uncensored',
      'anthropic/claude-sonnet-4',
    ];
    for (const modelId of arenaLineup) {
      await page.click(
        `[data-sna-component="curator-modal"] button[data-sna-modal-action="arena-toggle"][data-sna-model-id="${modelId}"]`,
      );
    }
    await page.check('[data-sna-component="curator-modal"] input[data-sna-toggle="blindMode"]');
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="close"]');

    // 6. Type prompt and click compact send-bar Arena button (`⚔️3`)
    await page.fill('#send_textarea', 'Tell me a vivid tavern opening.');
    const wallStart = Date.now();
    await page.click('[data-sna-component="sendbar-arena-btn"]');

    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    // Wait until all 3 candidates finish streaming
    await page.waitForFunction(() => {
      const doneCards = document.querySelectorAll('.sna-arena-card.sna-status-done');
      return doneCards.length === 3;
    });
    const wallMs = Date.now() - wallStart;

    // Concurrency check: 3 models each taking >=270ms sequentially would be >=810ms.
    // Concurrent wall time should be much less than 810ms, and start timestamps should overlap tightly.
    assert.equal(generationRequests.length, 3, 'Expected 3 parallel generation requests');
    const startSpreadMs =
      Math.max(...generationRequests.map((r) => r.startedAt)) -
      Math.min(...generationRequests.map((r) => r.startedAt));
    assert.ok(
      startSpreadMs < 200,
      `Expected all 3 requests to launch concurrently (spread=${startSpreadMs}ms)`,
    );
    assert.ok(
      wallMs < 780,
      `Expected parallel wall time < 780ms (sum of latencies ~810ms), got ${wallMs}ms`,
    );

    // Verify per-model PAYG override on outbound generation payloads
    const reqByModel = new Map(generationRequests.map((r) => [r.model, r]));
    assert.equal(reqByModel.get('deepseek/deepseek-v4-flash').nanogpt_payg_override, false);
    assert.equal(reqByModel.get('z-ai/glm-5.3-flash-uncensored').nanogpt_payg_override, false);
    assert.equal(reqByModel.get('anthropic/claude-sonnet-4').nanogpt_payg_override, true);

    // 7. Verify Blind Mode masks model identities before picking
    const blindTitles = await page.evaluate(() =>
      [...document.querySelectorAll('.sna-arena-card .sna-card-title')].map((el) => el.textContent),
    );
    assert.deepEqual(blindTitles, ['Candidate A', 'Candidate B', 'Candidate C']);

    // Switch mobile tab to Candidate B and pick it as winner
    await page.click('.sna-arena-mobile-tabs button[data-sna-index="1"]');
    await page.click('.sna-arena-card.sna-arena-card-active button[data-sna-arena-action="pick"]');

    // Wait for drawer close & reveal toast
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });
    await page.waitForSelector('.sna-toast.sna-toast-visible');
    const toastText = await page.textContent('.sna-toast');
    assert.match(toastText, /Picked .*2 other responses saved as swipes!/);

    // 8. Verify Armed Arena Mode intercepts normal #send_but + Stack View & Reveal Models work
    await page.check('#extensions_settings2 input[data-sna-setting="armedArenaMode"]');
    await page.fill('#send_textarea', 'Armed mode second turn.');
    await page.click('#send_but');
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 3);
    // Toggle Stack View on mobile and reveal blind models
    await page.click('.sna-arena-header button[data-sna-arena-action="toggle-layout"]');
    const isStackLayout = await page.evaluate(() =>
      document.querySelector('[data-sna-slot="cards"]').classList.contains('sna-layout-stack'),
    );
    assert.equal(isStackLayout, true, 'Mobile Stack View toggle should activate .sna-layout-stack');
    await page.click('.sna-arena-header button[data-sna-arena-action="reveal"]');
    const revealedTitles = await page.evaluate(() =>
      [...document.querySelectorAll('.sna-arena-card .sna-card-title')].map((el) => el.textContent),
    );
    assert.ok(
      revealedTitles.some((t) => t.includes('DeepSeek') || t.includes('Claude') || t.includes('GLM')),
      `Reveal Models should display real model names, got: ${revealedTitles.join(', ')}`,
    );
    await page.click('.sna-arena-header button[data-sna-arena-action="close"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    // 9. Verify native swipes + AI_OUTPUT regex + saveChat() + leaderboard
    const persisted = await page.evaluate(() => {
      const ctx = window.SillyTavern.getContext();
      const assistantMsgs = ctx.chat.filter((m) => !m.is_user && Array.isArray(m.swipes));
      const last = assistantMsgs[assistantMsgs.length - 1];
      return {
        chatLen: ctx.chat.length,
        saveChatCalls: window.__saveChatCalls,
        last,
        unauthorizedChatMutations: window.__unauthorizedChatMutations,
        leaderboard: ctx.extensionSettings.nano_arena.leaderboard,
      };
    });

    assert.equal(persisted.chatLen, 4); // greeting + turn1 user + turn1 arena assistant + turn2 user
    assert.ok(persisted.saveChatCalls >= 3, 'Expected saveChat() called for user + assistant commits');
    assert.equal(persisted.last.swipes.length, 3);
    assert.equal(persisted.last.swipe_info.length, 3);
    assert.equal(persisted.last.swipe_id, 1);
    assert.equal(persisted.last.mes, persisted.last.swipes[1]);
    assert.ok(
      !persisted.last.mes.includes('[STRIP_ME]'),
      'AI_OUTPUT regex post-processing should strip [STRIP_ME]',
    );
    assert.equal(persisted.last.extra.model, persisted.last.swipe_info[1].extra.model);
    assert.equal(persisted.last.extra.api, 'nanogpt');

    // Verify leaderboard recorded 1 blind win
    const totalBlindWins = Object.values(persisted.leaderboard).reduce(
      (sum, row) => sum + (row.blindWins || 0),
      0,
    );
    assert.equal(totalBlindWins, 1);

    // 10. CRITICAL: Verify ZERO unauthorized custom elements were ever inserted into #chat
    assert.deepEqual(
      persisted.unauthorizedChatMutations,
      [],
      `Detected forbidden DOM mutation inside #chat: ${JSON.stringify(persisted.unauthorizedChatMutations)}`,
    );

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);

    console.log(
      `[Playwright E2E PASS] Mobile 390x844 smoke test green! ` +
        `3 parallel models finished in ${wallMs}ms (launch spread ${startSpreadMs}ms), ` +
        `0 unauthorized #chat mutations, 3 native swipes committed.`,
    );
  } finally {
    await browser.close();
    server.close();
  }
}

runSmokeTest().catch((err) => {
  console.error('[Playwright E2E FAIL]', err);
  process.exit(1);
});
