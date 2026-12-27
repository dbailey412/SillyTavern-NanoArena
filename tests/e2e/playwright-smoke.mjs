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
    <div id="leftSendForm">
      <button id="gg_menu_button" class="gg-button" type="button">Legacy GG</button>
    </div>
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
    window.__singleModelPrompts = [];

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
      CHAT_CHANGED: 'chat_changed',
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
      extensionSettings: { disabledExtensions: [] },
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
        chatEl.innerHTML = '';
        for (const m of chat) addOneMessage(m);
      },
      async Generate(type, opts = {}) {
        const assembled = [
          { role: 'system', content: 'You are Megumin.' },
          ...chat.map((m) => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes })),
        ];
        const eventData = {
          chat: assembled,
          dryRun: Boolean(opts.dryRun),
          type,
        };
        await eventSource.emit(eventTypes.CHAT_COMPLETION_PROMPT_READY, eventData);
        if (!opts.dryRun) {
          window.__singleModelPrompts.push(structuredClone(eventData.chat));
        }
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
  const legacyCalls = { discover: 0, deletes: [] };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildMockHostHtml());
      return;
    }

    if (urlPath === '/api/extensions/discover' && req.method === 'GET') {
      legacyCalls.discover += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { name: 'third-party/SillyTavern-NanoArena', type: 'local' },
          { name: 'third-party/GuidedGenerations-Extension', type: 'local' },
        ]),
      );
      return;
    }

    if (urlPath === '/api/extensions/delete' && req.method === 'POST') {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += chunk;
      const body = JSON.parse(bodyStr || '{}');
      legacyCalls.deletes.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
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
      const firstSys = String(body.messages?.[0]?.content || '');
      const isRevise = firstSys.includes('surgical prose editor');
      const isExpand = firstSys.includes('expanding a user roleplay turn');

      generationRequests.push({
        model: body.model,
        nanogpt_payg_override: body.nanogpt_payg_override,
        messages: body.messages || [],
        messagesCount: body.messages?.length || 0,
        startedAt,
        kind: isRevise ? 'revise' : isExpand ? 'expand' : 'arena',
      });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      let chunks;
      if (isRevise) {
        chunks = [
          `[STRIP_ME] *Eyes softening warmly*, `,
          `"Here is the surgically revised reply `,
          `from ${body.model}."`,
        ];
      } else if (isExpand) {
        chunks = [
          `I push open the oak tavern door `,
          `and shake rain from my coat.`,
        ];
      } else {
        chunks = [
          `[STRIP_ME] Opening paragraph from ${body.model}.\n\n`,
          `"Second paragraph dialogue from `,
          `${body.model}!"`,
        ];
      }

      const delay = isRevise || isExpand ? 35 : 90;
      for (const piece of chunks) {
        await new Promise((r) => setTimeout(r, delay));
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
        legacyCalls,
      });
    });
  });
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true, channel: 'msedge' });
  } catch {
    return await chromium.launch({ headless: true });
  }
}

async function runSmokeTest() {
  const { server, baseUrl, generationRequests, legacyCalls } = await startMockServer();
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

    // Wait for catalog load & automatic legacy GuidedGenerations cleanup
    await page.waitForSelector('.sna-curator-toolbar [data-sna-role="billing-badge"]');
    await page.waitForFunction(() => window.SillyTavernNanoArena?.getState()?.catalogModels?.length === 6);
    await page.waitForFunction(
      () => window.SillyTavernNanoArena?.getState()?.settings?.guidedGenerationsRemoved === true,
    );

    // 1. Verify Automatic One-Time GuidedGenerations-Extension Removal
    assert.equal(legacyCalls.discover, 1, 'Expected /api/extensions/discover called once');
    assert.equal(legacyCalls.deletes.length, 1, 'Expected /api/extensions/delete called once');
    assert.equal(
      legacyCalls.deletes[0].extensionName,
      'third-party/GuidedGenerations-Extension',
    );
    const ggRemovalState = await page.evaluate(() => ({
      ggBtnDisplay: document.getElementById('gg_menu_button').style.display,
      disabledExts: window.SillyTavern.getContext().extensionSettings.disabledExtensions,
    }));
    assert.equal(ggRemovalState.ggBtnDisplay, 'none', '#gg_menu_button should be hidden immediately');
    assert.ok(
      ggRemovalState.disabledExts.includes('third-party/GuidedGenerations-Extension'),
      'GuidedGenerations should be added to disabledExtensions',
    );

    // 2. Verify Curator v1.0.0 features: model_list sync, filter pills, Auto-PAYG Billing Guard
    const syncedListLen = await page.evaluate(() => window.__openaiMod.model_list.length);
    assert.equal(syncedListLen, 6);

    await page.click('.sna-curator-toolbar button[data-sna-tier="payg"]');
    await page.selectOption('#model_nanogpt_select', 'anthropic/claude-sonnet-4');
    const paygState = await page.evaluate(() => ({
      setting: window.__openaiMod.oai_settings.nanogpt_payg_override,
      checkbox: document.getElementById('nanogpt_payg_override').checked,
    }));
    assert.equal(paygState.setting, true);
    assert.equal(paygState.checkbox, true);

    await page.click('.sna-curator-toolbar button[data-sna-tier="sub"]');
    await page.selectOption('#model_nanogpt_select', 'z-ai/glm-5.3-flash-uncensored');
    const subState = await page.evaluate(() => ({
      setting: window.__openaiMod.oai_settings.nanogpt_payg_override,
      checkbox: document.getElementById('nanogpt_payg_override').checked,
    }));
    assert.equal(subState.setting, false);
    assert.equal(subState.checkbox, false);

    // 3. Verify Composer Steering Bar is mounted OUTSIDE #chat (above #send_form)
    const steeringMount = await page.evaluate(() => {
      const bar = document.querySelector('[data-sna-component="steering-bar"]');
      const chat = document.getElementById('chat');
      return {
        exists: Boolean(bar),
        insideChat: Boolean(bar && chat.contains(bar)),
        nextSiblingId: bar?.nextElementSibling?.id || '',
      };
    });
    assert.equal(steeringMount.exists, true);
    assert.equal(steeringMount.insideChat, false, 'Steering Bar must NEVER be inside #chat');
    assert.equal(steeringMount.nextSiblingId, 'send_form');

    // 4. Test Expand Outline + Restore Undo + Silent Send
    await page.fill('#send_textarea', 'enter tavern in rain');
    await page.click('[data-sna-steer-action="cycle-pov"]'); // 1st -> 2nd
    await page.click('[data-sna-steer-action="expand"]');
    await page.waitForFunction(() =>
      document.getElementById('send_textarea').value.includes('oak tavern door'),
    );
    await page.click('[data-sna-steer-action="restore-expand"]');
    const restoredOutline = await page.inputValue('#send_textarea');
    assert.equal(restoredOutline, 'enter tavern in rain', 'Restore Undo should revert outline');

    // Silent Send submits user message without AI generation
    await page.click('[data-sna-steer-action="silent-send"]');
    const afterSilent = await page.evaluate(() => ({
      textarea: document.getElementById('send_textarea').value,
      lastMsg: window.SillyTavern.getContext().chat.at(-1),
    }));
    assert.equal(afterSilent.textarea, '');
    assert.equal(afterSilent.lastMsg.is_user, true);
    assert.equal(afterSilent.lastMsg.mes, 'enter tavern in rain');

    // 5. Open Curator modal, verify >=44px mobile touch targets, arm 3 models, enable Blind Mode
    await page.click('.sna-curator-toolbar button[data-sna-action="open-curator"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    const btnHeight = await page.evaluate(() =>
      document.querySelector('[data-sna-modal-action="arena-toggle"]').getBoundingClientRect().height,
    );
    assert.ok(btnHeight >= 44, `Expected touch target >= 44px, got ${btnHeight}px`);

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

    // 6. Set a 1-turn Director Note via Steering Bar, then launch 3-model Parallel Arena
    await page.click('[data-sna-steer-action="toggle-note"]');
    await page.fill('[data-sna-role="director-note-input"]', 'Have her notice the mud on his boots');
    const hasDotBefore = await page.locator('[data-sna-steer-action="toggle-note"] .sna-active-dot').count();
    assert.equal(hasDotBefore, 1, 'Director Note active indicator dot should be visible');

    const preArenaReqCount = generationRequests.length;
    await page.fill('#send_textarea', 'Tell me a vivid tavern opening.');
    const wallStart = Date.now();
    await page.click('[data-sna-component="sendbar-arena-btn"]');

    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 3);
    const wallMs = Date.now() - wallStart;

    const arenaReqs = generationRequests.slice(preArenaReqCount).filter((r) => r.kind === 'arena');
    assert.equal(arenaReqs.length, 3, 'Expected 3 parallel Arena requests');
    const startSpreadMs =
      Math.max(...arenaReqs.map((r) => r.startedAt)) - Math.min(...arenaReqs.map((r) => r.startedAt));
    assert.ok(startSpreadMs < 200, `Expected concurrent launch (spread=${startSpreadMs}ms)`);
    assert.ok(wallMs < 780, `Expected parallel wall time < 780ms, got ${wallMs}ms`);

    // Verify Director Note flowed into ALL 3 Arena requests and auto-cleared afterward
    for (const req of arenaReqs) {
      assert.ok(
        req.messages.some((m) => String(m.content).includes('Have her notice the mud on his boots')),
        `Director Note missing from Arena request for ${req.model}`,
      );
    }
    const noteAfterArena = await page.evaluate(() => window.SillyTavernNanoArena.getDirectorNote());
    assert.equal(noteAfterArena, '', 'Director Note should auto-clear after Parallel Arena run');

    // Verify per-model PAYG override on Arena requests
    const reqByModel = new Map(arenaReqs.map((r) => [r.model, r]));
    assert.equal(reqByModel.get('deepseek/deepseek-v4-flash').nanogpt_payg_override, false);
    assert.equal(reqByModel.get('z-ai/glm-5.3-flash-uncensored').nanogpt_payg_override, false);
    assert.equal(reqByModel.get('anthropic/claude-sonnet-4').nanogpt_payg_override, true);

    // Verify Blind Mode masking
    const blindTitles = await page.evaluate(() =>
      [...document.querySelectorAll('.sna-arena-card .sna-card-title')].map((el) => el.textContent),
    );
    assert.deepEqual(blindTitles, ['Candidate A', 'Candidate B', 'Candidate C']);

    // 6b. Test in-drawer Candidate `✏️ Revise` (streaming live into card) + `↩ Original` toggle
    const preCardReviseCount = generationRequests.length;
    await page.click('.sna-arena-card.sna-arena-card-active button[data-sna-arena-action="revise-toggle"]');
    await page.waitForSelector('[data-sna-role="card-revise-panel"]');
    await page.fill('[data-sna-card-revise-input]', 'Tighten the opening.');
    await page.click('[data-sna-role="card-revise-panel"] button[data-sna-arena-action="revise-run"]');
    await page.waitForSelector('.sna-arena-card.sna-arena-card-active .sna-revised-banner');
    const cardReviseReq = generationRequests.slice(preCardReviseCount).find((r) => r.kind === 'revise');
    assert.ok(cardReviseReq, 'Expected in-drawer candidate revise request');
    assert.equal(cardReviseReq.nanogpt_payg_override, false, 'In-drawer Sub Helper revise must force PAYG OFF');
    // Toggle back to Original so Stitch sees clean multi-paragraph Candidate A
    await page.click('.sna-arena-card.sna-arena-card-active button[data-sna-arena-action="revise-revert"]');
    const revertedBannerCount = await page.locator('.sna-arena-card.sna-arena-card-active .sna-revised-banner').count();
    assert.equal(revertedBannerCount, 0, '↩ Original toggle should restore original candidate text');

    // 7. Open `🧬 Stitch` tab inside Arena Drawer, combine Candidate A + Candidate B, and commit!
    await page.click('.sna-arena-mobile-tabs button.sna-arena-tab-stitch');
    await page.waitForSelector('[data-sna-component="stitch-workspace"]');
    // Swap block #2 (index 1) from Candidate A with a block from Candidate B
    await page.click('[data-sna-stitch-block="1"] button[data-sna-stitch-action="toggle-swap"]');
    await page.waitForSelector('[data-sna-role="swap-tray"]');
    await page.click('[data-sna-role="swap-tray"] button[data-sna-stitch-action="apply-swap"] >> nth=0');

    // Commit stitched response
    await page.click('button[data-sna-stitch-action="commit"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    const stitchedCommit = await page.evaluate(() => {
      const ctx = window.SillyTavern.getContext();
      return ctx.chat.at(-1);
    });
    assert.equal(stitchedCommit.swipes.length, 4, '3 Arena candidates + 1 stitched winner');
    assert.equal(stitchedCommit.swipe_id, 3, 'swipe_id should point to stitched winner');
    assert.equal(stitchedCommit.extra.stitched, true);
    assert.ok(stitchedCommit.extra.donors.length >= 2, 'Expected >= 2 donor models recorded');
    assert.ok(!stitchedCommit.mes.includes('[STRIP_ME]'), 'AI_OUTPUT regex should run on stitched commit');

    // 8. Switch active model to PAYG (`anthropic/claude-sonnet-4`), then run `✏️ Revise` via $0 Sub Helper!
    await page.click('.sna-curator-toolbar button[data-sna-tier="payg"]');
    await page.selectOption('#model_nanogpt_select', 'anthropic/claude-sonnet-4');

    const preReviseCount = generationRequests.length;
    await page.click('[data-sna-steer-action="open-revise"]');
    await page.waitForSelector('[data-sna-component="revise-sheet"]:not(.sna-hidden)');
    await page.fill('[data-sna-role="revise-feedback"]', 'Make her tone warmer.');
    await page.click('[data-sna-revise-action="run"]');
    await page.waitForFunction(() => {
      const box = document.querySelector('[data-sna-role="revise-preview"]');
      return box && box.textContent.includes('surgically revised reply');
    });

    // Verify Revise used Sub Helper with nanogpt_payg_override === false even though active model is PAYG!
    const reviseReq = generationRequests.slice(preReviseCount).find((r) => r.kind === 'revise');
    assert.ok(reviseReq, 'Expected surgical revise generation request');
    assert.equal(reviseReq.model, 'z-ai/glm-5.3-flash-uncensored');
    assert.equal(
      reviseReq.nanogpt_payg_override,
      false,
      'Sub Helper Revise must force nanogpt_payg_override: false ($0)',
    );

    await page.click('[data-sna-revise-action="save-swipe"]');
    await page.waitForSelector('[data-sna-component="revise-sheet"]', { state: 'hidden' });

    const afterRevise = await page.evaluate(() => {
      const ctx = window.SillyTavern.getContext();
      return {
        last: ctx.chat.at(-1),
        saveChatCalls: window.__saveChatCalls,
        unauthorizedChatMutations: window.__unauthorizedChatMutations,
      };
    });

    assert.equal(afterRevise.last.swipes.length, 5, 'Revise should append a new native swipe');
    assert.equal(afterRevise.last.swipe_id, 4);
    assert.equal(afterRevise.last.swipe_info[4].extra.revision_feedback, 'Make her tone warmer.');
    assert.equal(afterRevise.last.swipe_info[4].extra.model, 'z-ai/glm-5.3-flash-uncensored');
    assert.ok(!afterRevise.last.mes.includes('[STRIP_ME]'));
    assert.ok(afterRevise.saveChatCalls >= 3);

    // 9. Verify `🧬 Stitch` chip appears in Steering Bar and opens the Latest Swipes Stitch sheet cleanly
    const stitchChipCount = await page.locator('[data-sna-steer-action="open-stitch"]').count();
    assert.equal(stitchChipCount, 1, 'Steering Bar should show 🧬 Stitch chip for multi-swipe reply');
    await page.click('[data-sna-steer-action="open-stitch"]');
    await page.waitForSelector('[data-sna-component="stitch-sheet"]:not(.sna-hidden)');
    await page.click('[data-sna-component="stitch-sheet"] [data-sna-sheet-close]');
    await page.waitForSelector('[data-sna-component="stitch-sheet"]', { state: 'hidden' });

    // 9b. Verify Guided Regen (`1-Model Regen`) injects Director Note via CHAT_COMPLETION_PROMPT_READY and auto-clears
    await page.click('[data-sna-steer-action="toggle-note"]');
    await page.fill('[data-sna-role="director-note-input"]', 'End on a mysterious cliffhanger');
    await page.click('[data-sna-steer-action="regen"]');
    await page.waitForSelector('[data-sna-role="regen-chooser"]');
    await page.click('[data-sna-steer-action="regen-single"]');
    const singleModelCheck = await page.evaluate(() => ({
      prompts: window.__singleModelPrompts,
      noteAfter: window.SillyTavernNanoArena.getDirectorNote(),
      unauthorizedChatMutations: window.__unauthorizedChatMutations,
    }));
    assert.equal(singleModelCheck.prompts.length, 1);
    assert.ok(
      singleModelCheck.prompts[0].some((m) => String(m.content).includes('End on a mysterious cliffhanger')),
      'Single-model Guided Regen should inject Director Note via CHAT_COMPLETION_PROMPT_READY',
    );
    assert.equal(singleModelCheck.noteAfter, '', 'Director Note should auto-clear after single-model regen');

    // 10. CRITICAL: Verify ZERO unauthorized custom elements were ever inserted directly inside #chat
    assert.deepEqual(
      singleModelCheck.unauthorizedChatMutations,
      [],
      `Detected forbidden DOM mutation inside #chat: ${JSON.stringify(singleModelCheck.unauthorizedChatMutations)}`,
    );

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);

    console.log(
      `[Playwright E2E v2.0 PASS] Mobile 390x844 smoke test green! ` +
        `Legacy GG auto-removed, Director Note injected & auto-cleared across 3 concurrent models (${wallMs}ms, spread ${startSpreadMs}ms), ` +
        `Arena Stitch committed (${stitchedCommit.swipes.length} swipes), $0 Sub Helper Revise appended swipe #5, ` +
        `0 unauthorized #chat mutations.`,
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
