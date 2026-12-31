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
    { id: 'deepseek/deepseek-v4-flash:thinking', owned_by: 'deepseek' },
    { id: 'deepseek/deepseek-v4-pro-0813', owned_by: 'deepseek' },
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
      reasoning: { supported_efforts: ['none', 'high', 'max'], toggleable: true },
      supported_parameters: [
        'temperature',
        'top_p',
        'min_p',
        'presence_penalty',
        'frequency_penalty',
        'repetition_penalty',
        'reasoning_effort',
        'include_reasoning',
      ],
      sampling_parameters: {
        status: 'declared',
        supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty'],
      },
      subscription: { included: true },
    },
    {
      id: 'deepseek/deepseek-v4-flash:thinking',
      name: 'DeepSeek V4 Flash (Thinking)',
      context_length: 262144,
      pricing: { prompt: 0.1, completion: 0.4, currency: 'USD', unit: 'per_million_tokens' },
      capabilities: { reasoning: true, vision: false },
      reasoning: { supported_efforts: ['none', 'high', 'max'], toggleable: true },
      supported_parameters: ['temperature', 'reasoning_effort', 'include_reasoning'],
      subscription: { included: true },
    },
    {
      id: 'deepseek/deepseek-v4-pro-0813',
      name: 'DeepSeek V4 Pro',
      context_length: 262144,
      pricing: { prompt: 0.25, completion: 0.9, currency: 'USD', unit: 'per_million_tokens' },
      capabilities: { reasoning: true, vision: true },
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
      supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty'],
      sampling_parameters: {
        status: 'declared',
        supported_parameters: ['temperature', 'top_p', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty'],
      },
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
      capabilities: { reasoning: true, vision: false },
      reasoning: { supported_efforts: ['low', 'high', 'max'], toggleable: false },
      supported_parameters: ['include_reasoning', 'reasoning', 'reasoning_effort', 'temperature', 'top_p'],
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

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, 'base64');

const MOCK_SUB_IMAGE_CATALOG = {
  object: 'list',
  data: [
    {
      id: 'z-image-turbo',
      name: 'Z Image Turbo',
      owned_by: 'alibaba',
      architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: false, nsfw: false },
      pricing: {
        per_image: {
          '512*512': 0.0119,
          '1024*1024': 0.0119,
          '720*1280': 0.0119,
          '1024*1536': 0.0119,
          '1536*1024': 0.0119,
        },
      },
      supported_parameters: {
        max_prompt_characters: 1200,
        resolutions: ['512*512', '1024*1024', '720*1280', '1024*1536', '1536*1024'],
      },
      tags: ['text-to-image'],
    },
    {
      id: 'chroma',
      name: 'Chroma',
      owned_by: 'lodestones',
      description: 'Uncensored text-to-image model.',
      architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: false, nsfw: false },
      pricing: {
        per_image: {
          '1024x1024': 0.0255,
          '768x1024': 0.0255,
          '1024x1536': 0.0255,
          '1536x1024': 0.0255,
        },
      },
      supported_parameters: {
        max_prompt_characters: null,
        resolutions: ['1024x1024', '768x1024', '1024x1536', '1536x1024'],
      },
    },
    {
      id: 'hidream',
      name: 'Hidream',
      owned_by: 'hidream',
      architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: false, nsfw: false },
      pricing: {
        per_image: {
          '1024x1024': 0.0153,
          '832x1248': 0.0153,
          '1248x832': 0.0153,
        },
      },
      supported_parameters: {
        max_prompt_characters: 3000,
        resolutions: ['1024x1024', '832x1248', '1248x832'],
      },
    },
    {
      id: 'qwen-image',
      name: 'Qwen Image',
      owned_by: 'qwen',
      architecture: { modality: 'text+image->image', input_modalities: ['text', 'image'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: true, nsfw: false },
      pricing: {
        per_image: {
          auto: 0.02,
          '1024x1024': 0.02,
          '768x1024': 0.02,
          '1024x768': 0.02,
        },
      },
      supported_parameters: {
        max_prompt_characters: 3000,
        resolutions: ['auto', '1024x1024', '768x1024', '1024x768'],
        max_input_images: 3,
      },
    },
  ],
};

const MOCK_ALL_IMAGE_CATALOG = {
  object: 'list',
  data: [
    ...MOCK_SUB_IMAGE_CATALOG.data,
    {
      id: 'bria/upscale-exact',
      name: 'Bria Upscale Exact',
      owned_by: 'bria',
      architecture: { modality: 'image->image', input_modalities: ['image'], output_modalities: ['image'] },
      tags: ['image-to-image', 'upscale'],
      supported_parameters: { prompt_length: { status: 'not_applicable' }, resolutions: ['scale'] },
    },
    {
      id: 'wavespeed-ai/flux-pulid',
      name: 'Flux PuLID',
      owned_by: 'wavespeed',
      architecture: { modality: 'text+image->image', input_modalities: ['text', 'image'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: true, nsfw: false },
      pricing: { per_image: { '1024*1024': 0.03 } },
      supported_parameters: { resolutions: ['1024*1024'], max_input_images: 1 },
      tags: ['image-to-image', 'portrait', 'flux'],
    },
    {
      id: 'dall-e-3-hd',
      name: 'DALL-E-3 HD',
      owned_by: 'openai',
      architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: false, nsfw: false },
      pricing: { per_image: { '1024x1024': 0.136, '1024x1792': 0.204, '1792x1024': 0.204 } },
      supported_parameters: { resolutions: ['1024x1024', '1024x1792', '1792x1024'] },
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
    #sheld { display: flex; flex-direction: column; margin-bottom: 12px; }
    #chat { min-height: 120px; border: 1px solid #30363d; padding: 8px; margin-bottom: 8px; }
    .mes { padding: 6px 8px; margin-bottom: 6px; border-radius: 6px; background: #161b22; }
    #send_form { display: flex; gap: 6px; align-items: center; }
    #send_textarea { flex: 1; min-height: 44px; }
    #rightSendForm { display: flex; align-items: center; gap: 4px; }
    #nanogpt_form { padding: 10px; border: 1px solid #30363d; border-radius: 8px; margin-bottom: 12px; }
    #model_nanogpt_select { width: 100%; min-height: 38px; margin-bottom: 8px; }
    .inline-drawer-content { display: none; }
    .inline-drawer-content.open { display: block; }
  </style>
</head>
<body>
  <div id="sheld">
    <div id="chat"></div>

    <form id="send_form">
      <div id="leftSendForm">
        <button id="gg_menu_button" class="gg-button" type="button">Legacy GG</button>
      </div>
      <textarea id="send_textarea" placeholder="Type RP message..."></textarea>
      <div id="rightSendForm">
        <button id="send_but" type="button">Send</button>
      </div>
    </form>
  </div>

  <div id="nanogpt_form" data-source="nanogpt">
    <select id="settings_preset_openai">
      <option value="Default" selected>Default</option>
      <option value="Celia V5.4">Celia V5.4</option>
      <option value="Freaky Frankenstein 5.8">Freaky Frankenstein 5.8</option>
      <option value="DEUS EX MACHINA V5.0">DEUS EX MACHINA V5.0</option>
      <option value="Megumin Suite v2">Megumin Suite v2</option>
      <option value="Weep v4.2">Weep v4.2</option>
      <option value="Weep v3.1">Weep v3.1</option>
    </select>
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
    window.__unauthorizedSheldMutations = [];
    window.__saveChatCalls = 0;
    window.__singleModelPrompts = [];
    window.__adoptedPresets = [];
    window.__appendMediaCalls = [];

    // Simulate SillyTavern's native delegated .inline-drawer-toggle handler!
    document.addEventListener('click', (ev) => {
      const toggle = ev.target.closest('.inline-drawer-toggle');
      if (!toggle) return;
      const drawer = toggle.closest('.inline-drawer');
      const content = drawer?.querySelector('.inline-drawer-content');
      if (content) content.classList.toggle('open');
    });

    const chatEl = document.getElementById('chat');
    const sheldEl = document.getElementById('sheld');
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

    const sheldObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node.nodeType === 1) {
            window.__unauthorizedSheldMutations.push({
              tag: node.tagName,
              className: node.className,
              id: node.id,
            });
          }
        }
      }
    });
    sheldObserver.observe(sheldEl, { childList: true });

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
      CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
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
      const idx = chat.indexOf(msg);
      if (idx >= 0) div.setAttribute('mesid', String(idx));
      div.dataset.nativeMes = '1';
      div.dataset.isUser = String(Boolean(msg.is_user));
      const mesText = document.createElement('div');
      mesText.className = 'mes_text';
      mesText.innerHTML = msg.name + ': <q>' + String(msg.mes || '').replace(/</g, '&lt;') + '</q>';
      div.appendChild(mesText);
      chatEl.appendChild(div);
    }

    addOneMessage(chat[0]);

    const context = {
      chatId: 'mock-chat-1',
      name1: 'Dan',
      name2: 'Megumin',
      chat,
      chatCompletionSettings: openaiMod.oai_settings,
      extensionSettings: { disabledExtensions: [] },
      powerUserSettings: { send_on_enter: true },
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
  const imageGenRequests = [];
  const imageUploadRequests = [];
  const failNextModels = new Set();
  const legacyCalls = { discover: 0, deletes: [], versions: [], installs: [], updates: [] };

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
          { name: 'third-party/Preset-Auto-Guard', type: 'local' },
        ]),
      );
      return;
    }

    if (urlPath === '/api/extensions/version' && req.method === 'POST') {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += chunk;
      const body = JSON.parse(bodyStr || '{}');
      legacyCalls.versions.push(body);
      if (String(body.extensionName || '').includes('Preset-Auto-Guard')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'Extension source metadata is missing. Reinstall this extension to enable updates.',
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          currentBranchName: 'main',
          currentCommitHash: 'abc1234',
          isUpToDate: true,
          remoteUrl: 'https://github.com/dbailey412/SillyTavern-NanoArena',
        }),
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

    if (urlPath === '/api/extensions/install' && req.method === 'POST') {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += chunk;
      const body = JSON.parse(bodyStr || '{}');
      legacyCalls.installs.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          display_name: 'Preset Auto-Guard',
          version: '1.2.0',
          folderName: 'Preset-Auto-Guard',
        }),
      );
      return;
    }

    if (urlPath === '/api/extensions/update' && req.method === 'POST') {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += chunk;
      const body = JSON.parse(bodyStr || '{}');
      legacyCalls.updates.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ isUpToDate: true, shortCommitHash: 'v220abc' }));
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
          preset_settings_openai: 'Default',
          reasoning_effort: 'none',
          show_thoughts: false,
          temp_openai: 0.9,
          openai_max_tokens: 512,
          stream_openai: true,
        };
        function makeMockPreset(name, sysPrompt, temp, regexScripts = []) {
          return {
            name,
            temp_openai: temp,
            top_p_openai: 0.95,
            openai_max_tokens: 512,
            prompts: [
              { identifier: 'main', name: 'Main', role: 'system', content: sysPrompt, enabled: true },
              { identifier: 'chatHistory', name: 'Chat History', marker: true, enabled: true },
            ],
            prompt_order: [
              {
                character_id: 100001,
                order: [
                  { identifier: 'main', enabled: true },
                  { identifier: 'chatHistory', enabled: true },
                ],
              },
            ],
            extensions: { regex_scripts: regexScripts },
          };
        }
        export const openai_setting_names = {
          'Default': 0,
          'Celia V5.4': 1,
          'Freaky Frankenstein 5.8': 2,
          'DEUS EX MACHINA V5.0': 3,
          'Megumin Suite v2': 4,
          'Weep v4.2': 5,
          'Weep v3.1': 6,
        };
        export const openai_settings = [
          makeMockPreset('Default', 'DEFAULT_PRESET_PROMPT', 0.9),
          makeMockPreset('Celia V5.4', 'PRESET_CELIA_PROMPT', 1.05, [
            { findRegex: '/\\\\[CELIA_PERM\\\\]/g', replaceString: '', placement: [2], disabled: false, markdownOnly: false, promptOnly: false },
            { findRegex: '/\\\\[CELIA_DISP\\\\]/g', replaceString: '★', placement: [2], disabled: false, markdownOnly: true, promptOnly: false },
          ]),
          makeMockPreset('Freaky Frankenstein 5.8', 'PRESET_FRANKENSTEIN_PROMPT', 1.25),
          makeMockPreset('DEUS EX MACHINA V5.0', 'PRESET_DEUS_PROMPT', 0.72, [
            {
              findRegex: '/<scene_plan>([\\\\s\\\\S]*?)<\\\\/scene_plan>/gi',
              replaceString:
                '<style>.mes_text q{color:rgb(255, 0, 128);}.dem-card{background:rgb(51, 40, 78);/* Unfold HUD */color:rgb(236, 229, 218);padding:8px;border-radius:10px;}</style><details class="dem-card" open><summary>Scene Plan</summary><div class="dem-card__body">$1</div></details>',
              placement: [2],
              disabled: false,
              markdownOnly: true,
              promptOnly: false,
            },
          ]),
          makeMockPreset('Megumin Suite v2', 'PRESET_MEGUMIN_PROMPT', 0.95),
          makeMockPreset('Weep v4.2', 'PRESET_WEEP4_PROMPT', 1.0),
          makeMockPreset('Weep v3.1', 'PRESET_WEEP3_PROMPT', 1.0),
        ];
        export async function createGenerationParameters(settings, model, _type, messages) {
          return {
            stream: true,
            canMultiSwipe: true,
            generate_data: {
              model,
              messages,
              temperature: settings.temp_openai,
              ...(settings.reasoning_effort ? { reasoning_effort: settings.reasoning_effort } : {}),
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

    if (urlPath === '/scripts/preset-manager.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`
        import { oai_settings } from '/scripts/openai.js';
        export function getPresetManager(type) {
          if (type !== 'openai') return null;
          return {
            async selectPreset(name) {
              oai_settings.preset_settings_openai = name;
              const sel = document.getElementById('settings_preset_openai');
              if (sel) sel.value = name;
              window.__adoptedPresets.push(name);
            },
          };
        }
      `);
      return;
    }

    if (urlPath === '/api/sd/nanogpt/generate' && req.method === 'POST') {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += chunk;
      const body = JSON.parse(bodyStr || '{}');
      imageGenRequests.push({ endpoint: 'sd', ...body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ image: TINY_PNG_B64 }));
      return;
    }

    if (urlPath === '/api/images/upload' && req.method === 'POST') {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += chunk;
      const body = JSON.parse(bodyStr || '{}');
      imageUploadRequests.push(body);
      const savedPath = `/user/images/${body.ch_name || 'NanoArena'}/${body.filename || 'img'}.${body.format || 'png'}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ path: savedPath }));
      return;
    }

    if (urlPath.startsWith('/characters/') || urlPath.startsWith('/user/images/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(TINY_PNG_BUF);
      return;
    }

    if (urlPath === '/scripts/utils.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`
        export async function saveBase64AsFile(base64, subFolder, fileName, format) {
          const res = await fetch('/api/images/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ image: base64, format, ch_name: subFolder, filename: fileName }),
          });
          const data = await res.json();
          return data.path;
        }
      `);
      return;
    }

    if (urlPath === '/script.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`
        export const SCROLL_BEHAVIOR = { KEEP: 'keep' };
        export function appendMediaToMessage(msg, _mesEl, scrollBehavior) {
          window.__appendMediaCalls.push({
            mediaCount: Array.isArray(msg?.extra?.media) ? msg.extra.media.length : 0,
            mediaIndex: msg?.extra?.media_index,
            scrollBehavior,
          });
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
      const isVisionSheet = firstSys.includes('visual reference sheets');
      const isImagePromptDraft = firstSys.includes('visual prompts for AI image generation');

      generationRequests.push({
        model: body.model,
        temperature: body.temperature,
        top_p: body.top_p,
        min_p: body.min_p,
        presence_penalty: body.presence_penalty,
        frequency_penalty: body.frequency_penalty,
        repetition_penalty: body.repetition_penalty,
        reasoning_effort: body.reasoning_effort,
        nanogpt_payg_override: body.nanogpt_payg_override,
        stream_options: body.stream_options,
        messages: body.messages || [],
        messagesCount: body.messages?.length || 0,
        startedAt,
        kind: isVisionSheet
          ? 'vision_sheet'
          : isImagePromptDraft
            ? 'image_prompt'
            : isRevise
              ? 'revise'
              : isExpand
                ? 'expand'
                : 'arena',
      });

      if (isVisionSheet) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    'Anime cel-shaded mage, crimson eyes, short dark bob hair, oversized witch hat, crimson cloak with gold trim.',
                },
              },
            ],
          }),
        );
        return;
      }

      if (isImagePromptDraft) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    'Megumin standing inside a warm lantern-lit guild hall, crimson eyes gleaming, pointed witch hat, anime cel-shaded illustration.',
                },
              },
            ],
          }),
        );
        return;
      }

      if (failNextModels.has(body.model)) {
        failNextModels.delete(body.model);
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: {
              message:
                'NanoGPT endpoint failed with status 503: The requested service is temporarily unavailable. Please try again later.',
            },
          }),
        );
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      let chunks;
      let reasoningChunks = [];
      let delay = isRevise || isExpand ? 35 : 90;
      const lastUserText = String(body.messages?.[body.messages.length - 1]?.content || '');

      if (isRevise && lastUserText.includes('ONLY_REASON_THEN_WAIT')) {
        // Simulates reasoning-only SSE deltas (for H2 abort/stop test)
        reasoningChunks = ['Thinking step 1... ', 'Thinking step 2... ', 'Thinking step 3... '];
        chunks = ['Final text after long thinking.'];
        delay = 140;
      } else if (isRevise) {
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
      } else if (firstSys.includes('PRESET_CELIA_PROMPT')) {
        chunks = [
          `[CELIA_PERM] [CELIA_DISP] Celia atmospheric opening.\n\n`,
          `"Celia lyrical dialogue!"`,
        ];
      } else if (firstSys.includes('PRESET_FRANKENSTEIN_PROMPT')) {
        chunks = [
          `<details><summary>HUD</summary>Mood: Wild</details>\n\n`,
          `Frankenstein vivid prose.`,
        ];
      } else if (firstSys.includes('PRESET_DEUS_PROMPT')) {
        chunks = [
          `<scene_plan>Track rain ambiance and tactical exits.</scene_plan>\n\n`,
          `*Deus Ex Machina crisp scene.*\n\n`,
          `"Deus tactical response."`,
        ];
      } else if (body.model === 'anthropic/claude-sonnet-4' && lastUserText.includes('SLOW_SIBLING_TEST')) {
        // Slow streaming Card C while Card A finishes early (tests C1 zero-thrash streaming!)
        chunks = [
          'Slow chunk 1... ',
          'Slow chunk 2... ',
          'Slow chunk 3... ',
          'Slow chunk 4... ',
          'Slow chunk 5... ',
          'Slow chunk 6 done!',
        ];
        delay = 140;
      } else {
        reasoningChunks = ['Initial planning thought for ' + body.model];
        chunks = [
          `[STRIP_ME] Opening paragraph from ${body.model}.\n\nLine 2.\n\nLine 3.\n\nLine 4.\n\nLine 5.\n\nLine 6.\n\nLine 7.\n\nLine 8.\n\nLine 9.\n\nLine 10.\n\n`,
          `"Second paragraph dialogue from `,
          `${body.model}!"`,
        ];
        if (lastUserText.includes('SLOW_SIBLING_TEST')) delay = 25;
      }

      for (const rPiece of reasoningChunks) {
        if (res.writableEnded) break;
        await new Promise((r) => setTimeout(r, delay));
        if (res.writableEnded) break;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: rPiece } }] })}\n\n`);
      }
      for (const piece of chunks) {
        if (res.writableEnded) break;
        await new Promise((r) => setTimeout(r, delay));
        if (res.writableEnded) break;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            choices: [],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 280,
              total_tokens: 1480,
            },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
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
        imageGenRequests,
        imageUploadRequests,
        failNextModels,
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
  const {
    server,
    baseUrl,
    generationRequests,
    imageGenRequests,
    imageUploadRequests,
    failNextModels,
    legacyCalls,
  } = await startMockServer();
  const directImageRequests = [];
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
      if (msg.type() === 'error') {
        const locUrl = msg.location()?.url || '';
        // Ignore the single intentional HTTP 400 from mocked `/api/extensions/version`
        // simulating `.git`-less `Preset-Auto-Guard`
        if (
          locUrl.endsWith('/api/extensions/version') &&
          msg.text().includes('status of 400')
        ) {
          return;
        }
        if (
          locUrl.endsWith('/api/backends/chat-completions/generate') &&
          msg.text().includes('status of 503')
        ) {
          return;
        }
        consoleErrors.push(msg.text());
      }
    });

    await page.route('https://raw.githubusercontent.com/dbailey412/Preset-Auto-Guard/main/manifest.json', (route) => {
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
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
    await page.route('https://nano-gpt.com/api/subscription/v1/image-models', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MOCK_SUB_IMAGE_CATALOG),
      });
    });
    await page.route('https://nano-gpt.com/api/v1/images/models', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MOCK_ALL_IMAGE_CATALOG),
      });
    });
    await page.route('https://nano-gpt.com/api/v1/images', async (route) => {
      const body = route.request().postDataJSON?.() || {};
      directImageRequests.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }),
      });
    });
    await page.route('https://cdn.example.com/**', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: TINY_PNG_BUF,
      });
    });
    await page.route('https://nano-gpt.com/api/subscription/v1/usage', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          active: true,
          state: 'active',
          limits: {
            tokens: 60000000,
            weeklyInputTokens: 20000000,
            dailyInputTokens: 5000000,
            dailyImages: 100,
          },
          tokens: {
            used: 11750000,
            remaining: 48250000,
            percentUsed: 0.195833,
            resetAt: Date.now() + 10 * 24 * 60 * 60 * 1000,
          },
          weeklyInputTokens: {
            used: 4200000,
            remaining: 15800000,
            percentUsed: 0.21,
            resetAt: Date.now() + 3 * 24 * 60 * 60 * 1000,
          },
          dailyInputTokens: {
            used: 600000,
            remaining: 4400000,
            percentUsed: 0.12,
            resetAt: Date.now() + 8 * 60 * 60 * 1000,
          },
          dailyImages: {
            used: 4,
            remaining: 96,
            percentUsed: 0.04,
            resetAt: Date.now() + 8 * 60 * 60 * 1000,
          },
        }),
      });
    });
    await page.route('https://nano-gpt.com/api/check-balance', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          usd_balance: '14.8025',
          nano_balance: '1.5000',
        }),
      });
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Wait for catalog load & automatic Preset-Auto-Guard Git healer
    await page.waitForSelector('.sna-curator-toolbar [data-sna-role="billing-badge"]');
    await page.waitForFunction(() => window.SillyTavernNanoArena?.getState()?.catalogModels?.length === 8);
    await page.waitForFunction(
      () => window.SillyTavernNanoArena?.getState()?.settings?.presetAutoGuardGitHealed === true,
    );

    // 1. Verify one-time GuidedGenerations cleanup was removed in v2.2.1 while Preset-Auto-Guard Git Healer works
    assert.ok(legacyCalls.discover >= 1, 'Expected /api/extensions/discover called for git healer');
    assert.equal(
      legacyCalls.deletes.some((d) => String(d.extensionName).includes('GuidedGenerations')),
      false,
      'One-time GuidedGenerations auto-delete should no longer run in v2.2.1',
    );
    assert.ok(
      legacyCalls.versions.some((v) => String(v.extensionName).includes('Preset-Auto-Guard')),
      'Expected /api/extensions/version checked for Preset-Auto-Guard',
    );
    assert.ok(
      legacyCalls.deletes.some((d) => String(d.extensionName).includes('Preset-Auto-Guard')),
      'Expected .git-less Preset-Auto-Guard deleted prior to GitHub reinstall',
    );
    assert.equal(legacyCalls.installs.length, 1, 'Expected /api/extensions/install called once for Preset-Auto-Guard');
    assert.equal(
      legacyCalls.installs[0].url,
      'https://github.com/dbailey412/Preset-Auto-Guard',
      'Preset-Auto-Guard must be reinstalled from https://github.com/dbailey412/Preset-Auto-Guard',
    );

    // 2. Verify Curator v1.0.0 features: model_list sync, filter pills, Auto-PAYG Billing Guard
    const syncedListLen = await page.evaluate(() => window.__openaiMod.model_list.length);
    assert.equal(syncedListLen, 8);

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

    // 3. [M5] Verify Composer Steering Bar mounts INSIDE #send_form (ZERO #chat and ZERO #sheld sibling mutations!)
    const steeringMount = await page.evaluate(() => {
      const bar = document.querySelector('[data-sna-component="steering-bar"]');
      const chat = document.getElementById('chat');
      const sendForm = document.getElementById('send_form');
      return {
        exists: Boolean(bar),
        insideChat: Boolean(bar && chat.contains(bar)),
        insideSendForm: Boolean(bar && sendForm.contains(bar)),
        sheldMutations: window.__unauthorizedSheldMutations,
      };
    });
    assert.equal(steeringMount.exists, true);
    assert.equal(steeringMount.insideChat, false, 'Steering Bar must NEVER be inside #chat');
    assert.equal(steeringMount.insideSendForm, true, 'Steering Bar must mount inside #send_form');
    assert.deepEqual(steeringMount.sheldMutations, [], 'Must NEVER mutate #sheld children');

    // 3b. [M5] Verify .inline-drawer-toggle opens settings drawer cleanly without double-toggle conflict
    await page.click('.sna-settings-drawer .inline-drawer-toggle');
    const drawerOpenCheck = await page.evaluate(() => {
      const content = document.querySelector('.sna-settings-drawer .inline-drawer-content');
      return {
        hasOpen: content.classList.contains('open'),
        display: getComputedStyle(content).display,
      };
    });
    assert.equal(drawerOpenCheck.hasOpen, true);
    assert.equal(drawerOpenCheck.display, 'block', '.inline-drawer-toggle must open cleanly via native handler');

    // 4. v2.5.0 Slim NanoBar check (POV & Silent pills absent by default; 🎨 Img present) + Expand Outline (POV via Settings) + Restore Undo + optional Silent Send
    const slimBarCheck = await page.evaluate(() => ({
      povPillCount: document.querySelectorAll('[data-sna-steer-action="cycle-pov"]').length,
      silentPillCount: document.querySelectorAll('[data-sna-steer-action="silent-send"]').length,
      imgPillText: document.querySelector('[data-sna-role="steer-image-pill"]')?.textContent || '',
      defaultExpandPov: window.SillyTavernNanoArena.getState().settings.expandPov,
    }));
    assert.equal(slimBarCheck.povPillCount, 0, 'v2.5.0 must remove 1st/2nd/3rd POV pill from NanoBar');
    assert.equal(slimBarCheck.silentPillCount, 0, 'v2.5.0 must hide ✈️ Silent pill on NanoBar by default');
    assert.equal(slimBarCheck.imgPillText, '🎨 Img', 'v2.5.0 must show 🎨 Img pill on NanoBar');
    assert.equal(slimBarCheck.defaultExpandPov, '1st', 'expandPov must default to 1st person');

    await page.fill('#send_textarea', 'enter tavern in rain');
    await page.selectOption('.sna-settings-drawer select[data-sna-setting="expandPov"]', '2nd');
    await page.click('[data-sna-steer-action="expand"]');
    await page.waitForFunction(() =>
      document.getElementById('send_textarea').value.includes('oak tavern door'),
    );
    await page.click('[data-sna-steer-action="restore-expand"]');
    const restoredOutline = await page.inputValue('#send_textarea');
    assert.equal(restoredOutline, 'enter tavern in rain', 'Restore Undo should revert outline');

    // Optional Silent Send toggle in Settings reveals ✈️ Silent pill and submits silently, then hides again
    await page.check('.sna-settings-drawer input[data-sna-setting="showSilentSendPill"]');
    await page.waitForSelector('[data-sna-steer-action="silent-send"]');
    await page.click('[data-sna-steer-action="silent-send"]');
    const afterSilent = await page.evaluate(() => ({
      textarea: document.getElementById('send_textarea').value,
      lastMsg: window.SillyTavern.getContext().chat.at(-1),
    }));
    assert.equal(afterSilent.textarea, '');
    assert.equal(afterSilent.lastMsg.is_user, true);
    assert.equal(afterSilent.lastMsg.mes, 'enter tavern in rain');
    await page.uncheck('.sna-settings-drawer input[data-sna-setting="showSilentSendPill"]');
    assert.equal(await page.locator('[data-sna-steer-action="silent-send"]').count(), 0);

    // 5. Open Curator modal, verify z-index > 30000, >=44px mobile touch targets, unified scroll + collapsible lineup, arm 3 models, enable Blind Mode
    await page.click('.sna-curator-toolbar button[data-sna-action="open-curator"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    const curatorLayoutCheck = await page.evaluate(() => {
      const modal = document.querySelector('[data-sna-component="curator-modal"]');
      const scrollBox = modal.querySelector('[data-sna-role="modal-scroll"]');
      const badge = modal.querySelector('.sna-badge');
      return {
        zIndex: Number(getComputedStyle(modal).zIndex),
        scrollBoxHeight: scrollBox.getBoundingClientRect().height,
        badgeWhiteSpace: getComputedStyle(badge).whiteSpace,
        btnHeight: modal.querySelector('[data-sna-modal-action="arena-toggle"]').getBoundingClientRect().height,
      };
    });
    assert.ok(curatorLayoutCheck.zIndex >= 30100, `Expected Curator z-index >= 30100, got ${curatorLayoutCheck.zIndex}`);
    assert.ok(
      curatorLayoutCheck.scrollBoxHeight >= 740,
      `Expected unified mobile scroll viewport >= 740px on 844px screen, got ${curatorLayoutCheck.scrollBoxHeight}px`,
    );
    assert.equal(curatorLayoutCheck.badgeWhiteSpace, 'nowrap', '.sna-badge must have white-space: nowrap');
    assert.ok(curatorLayoutCheck.btnHeight >= 44, `Expected touch target >= 44px, got ${curatorLayoutCheck.btnHeight}px`);

    // Verify v2.2.2 distinct `🧠 Reasoning` vs `🔒 Reasoning Required` catalog badges!
    const reasoningCatalogCheck = await page.evaluate(() => {
      const flashCard = document.querySelector('[data-sna-model-card="deepseek/deepseek-v4-flash"]');
      const thinkCard = document.querySelector('[data-sna-model-card="deepseek/deepseek-v4-flash:thinking"]');
      const glmCard = document.querySelector('[data-sna-model-card="z-ai/glm-5.3-flash-uncensored"]');
      return {
        flashOpt: Boolean(flashCard?.querySelector('[data-sna-role="reasoning-opt-badge"]')),
        thinkReq: thinkCard?.querySelector('[data-sna-role="reasoning-req-badge"]')?.textContent || '',
        glmReq: glmCard?.querySelector('[data-sna-role="reasoning-req-badge"]')?.textContent || '',
      };
    });
    assert.equal(reasoningCatalogCheck.flashOpt, true, 'DeepSeek V4 Flash should show optional 🧠 Reasoning badge');
    assert.ok(
      reasoningCatalogCheck.thinkReq.includes('Reasoning Required'),
      'DeepSeek V4 Flash (Thinking) must show 🔒 Reasoning Required badge',
    );
    assert.ok(
      reasoningCatalogCheck.glmReq.includes('Reasoning Required'),
      'GLM 5.3 Flash Uncensored (toggleable: false) must show 🔒 Reasoning Required badge',
    );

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

    // Verify per-slot reasoning selector up top in Arena Lineup: set Slot #1 (DeepSeek V4 Flash) to 'high'!
    await page.selectOption('[data-sna-role="slot-reasoning-select"] >> nth=0', 'high');

    // [N1] Verify `.sna-slot-x` touch target >= 40px on mobile
    const slotXRect = await page.evaluate(() => {
      const el = document.querySelector('.sna-slot-x');
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    assert.ok(slotXRect.width >= 40 && slotXRect.height >= 40, `Expected .sna-slot-x >= 40px, got ${slotXRect.width}x${slotXRect.height}`);

    // Verify collapsible `⚔️ Arena Lineup (3/4)` toggle collapses & re-expands slot list cleanly
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="toggle-lineup-collapse"]');
    const collapsedHidden = await page.evaluate(() =>
      document.querySelector('[data-sna-role="arena-slots-list"]').classList.contains('sna-hidden'),
    );
    assert.equal(collapsedHidden, true, 'Tapping Arena Lineup header should collapse slot rows');
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="toggle-lineup-collapse"]');
    const expandedHidden = await page.evaluate(() =>
      document.querySelector('[data-sna-role="arena-slots-list"]').classList.contains('sna-hidden'),
    );
    assert.equal(expandedHidden, false, 'Tapping Arena Lineup header again should expand slot rows');

    await page.check('[data-sna-component="curator-modal"] input[data-sna-toggle="blindMode"]');
    // [N2] Test Escape key closes Curator Modal cleanly!
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-sna-component="curator-modal"]', { state: 'hidden' });

    // 6. [C4] Type 1-turn Director Note via `pressSequentially` (proves keystroke 1 NEVER destroys input or drops focus!)
    await page.click('[data-sna-steer-action="toggle-note"]');
    const directorInput = page.locator('[data-sna-role="director-note-input"]');
    await directorInput.click();
    await directorInput.pressSequentially('Have her notice the mud on his boots', { delay: 10 });
    const directorCheck = await page.evaluate(() => {
      const inp = document.querySelector('[data-sna-role="director-note-input"]');
      return {
        value: inp?.value || '',
        focused: document.activeElement === inp,
        hasDot: Boolean(document.querySelector('[data-sna-steer-action="toggle-note"] .sna-active-dot')),
        hasClear: Boolean(document.querySelector('button[data-sna-steer-action="clear-note"]')),
      };
    });
    assert.equal(directorCheck.value, 'Have her notice the mud on his boots', 'Director Note must capture every sequential keystroke');
    assert.equal(directorCheck.focused, true, 'Director Note input must retain focus across keystrokes');
    assert.equal(directorCheck.hasDot, true, 'Director Note active indicator dot should be visible');
    assert.equal(directorCheck.hasClear, true, 'Inline clear button should appear without recreating input');

    const preArenaReqCount = generationRequests.length;
    await page.fill('#send_textarea', 'Tell me a vivid tavern opening.');

    // v2.2.2: Chat-bar `⚔️3` button opens Curator & Lineup rather than immediately starting generation!
    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    assert.equal(
      generationRequests.length,
      preArenaReqCount,
      'Tapping chat-bar ⚔️ button must open Curator & Lineup without firing generation immediately',
    );

    const wallStart = Date.now();
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="arena-launch"]');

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

    // Verify per-model PAYG override AND per-slot / auto-clamped reasoning_effort on Arena requests
    const reqByModel = new Map(arenaReqs.map((r) => [r.model, r]));
    assert.equal(reqByModel.get('deepseek/deepseek-v4-flash').nanogpt_payg_override, false);
    assert.equal(
      reqByModel.get('deepseek/deepseek-v4-flash').reasoning_effort,
      'max',
      'Per-slot reasoning dropdown "high" should encode as ST "max" (NanoGPT wire "high") on DeepSeek V4 Flash',
    );
    assert.equal(reqByModel.get('z-ai/glm-5.3-flash-uncensored').nanogpt_payg_override, false);
    assert.equal(
      reqByModel.get('z-ai/glm-5.3-flash-uncensored').reasoning_effort,
      'medium',
      'Reasoning-Required GLM 5.3 Flash must auto-clamp preset off to NanoGPT wire "low" (ST "medium")',
    );
    assert.equal(reqByModel.get('anthropic/claude-sonnet-4').nanogpt_payg_override, true);
    assert.equal(
      reqByModel.get('anthropic/claude-sonnet-4').reasoning_effort,
      undefined,
      'Non-reasoning model must have stray reasoning_effort="none" stripped',
    );

    // Verify Blind Mode masking
    const blindTitles = await page.evaluate(() =>
      [...document.querySelectorAll('.sna-arena-card .sna-card-title')].map((el) => el.textContent),
    );
    assert.deepEqual(blindTitles, ['Candidate A', 'Candidate B', 'Candidate C']);

    // 6b. Test in-drawer Candidate `✏️ Revise` using `pressSequentially` + [H2] reasoning-only delta + Stop safety + [M5] Gboard 460px viewport!
    const preCardReviseCount = generationRequests.length;
    await page.click('.sna-arena-card.sna-arena-card-active button[data-sna-arena-action="revise-toggle"]');
    await page.waitForSelector('[data-sna-role="card-revise-panel"]');

    // [M5] Simulate Android Gboard shrinking WebView to 390x460 while Revise input is focused!
    const activeReviseInput = page.locator('.sna-arena-card.sna-arena-card-active [data-sna-card-revise-input]');
    await activeReviseInput.click();
    await page.setViewportSize({ width: 390, height: 460 });
    const gboardBodyHeight = await page.evaluate(() =>
      document.querySelector('.sna-arena-card.sna-arena-card-active .sna-card-body').getBoundingClientRect().height,
    );
    assert.ok(
      gboardBodyHeight >= 96,
      `Gboard 460px viewport must keep .sna-card-body >= 96px (got ${gboardBodyHeight}px)`,
    );
    await page.setViewportSize({ width: 390, height: 844 });

    // [H2] Run a reasoning-only Revise and tap Stop mid-thinking -> MUST preserve original card content & keep Choose enabled!
    const origTextBeforeStop = await page.evaluate(
      () => document.querySelector('.sna-arena-card.sna-arena-card-active .sna-rp-content').textContent,
    );
    await activeReviseInput.pressSequentially('ONLY_REASON_THEN_WAIT', { delay: 5 });
    await page.click('[data-sna-role="card-revise-panel"] button[data-sna-arena-action="revise-run"]');
    await page.waitForSelector('[data-sna-role="card-revise-panel"] button[data-sna-arena-action="revise-stop"]');
    await page.waitForTimeout(180);
    await page.click('[data-sna-role="card-revise-panel"] button[data-sna-arena-action="revise-stop"]');
    await page.waitForSelector('[data-sna-role="card-revise-panel"] button[data-sna-arena-action="revise-run"]');
    const afterReasoningStop = await page.evaluate(() => ({
      text: document.querySelector('.sna-arena-card.sna-arena-card-active .sna-rp-content').textContent,
      chooseDisabled: document.querySelector('.sna-arena-card.sna-arena-card-active button[data-sna-arena-action="pick"]').disabled,
    }));
    assert.equal(afterReasoningStop.text, origTextBeforeStop, 'Stopping during reasoning-only Revise must NOT blank card prose');
    assert.equal(afterReasoningStop.chooseDisabled, false, 'Choose button must remain enabled after stopping Revise');

    // Now run normal surgical Revise using pressSequentially
    await activeReviseInput.fill('');
    await activeReviseInput.pressSequentially('Tighten the opening.', { delay: 8 });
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

    // 10. v2.1.0 E2E: Contextual Megumin warning + Same-Model 3-Preset Blind Arena + Scoped Regex + Stitch Tip + Auto-Adopt Winning Preset!
    await page.click('.sna-curator-toolbar button[data-sna-action="open-curator"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');

    // Select Megumin Suite v2 in Slot #1 -> verify amber Megumin warning + display-regex info note appear
    const firstSlotSelect = '[data-sna-role="slot-preset-select"] >> nth=0';
    await page.selectOption(firstSlotSelect, 'Megumin Suite v2');
    const megWarnText = await page.textContent(
      '[data-sna-role="companion-warning"][data-sna-warn-kind="megumin"]',
    );
    assert.ok(megWarnText && megWarnText.includes('Chomusuke'), 'Megumin companion warning should appear');
    const dispInfoCount = await page.locator('[data-sna-role="display-regex-info"]').count();
    assert.equal(dispInfoCount, 1, 'Display-regex info note should appear when custom preset is selected');

    // Open "🎭 Preset Arena" quick builder to configure Same-Model 3-Preset Arena:
    // deepseek/deepseek-v4-pro-0813 × (Celia V5.4, Freaky Frankenstein 5.8, DEUS EX MACHINA V5.0)
    await page.click('button[data-sna-modal-action="toggle-preset-builder"]');
    await page.waitForSelector('[data-sna-role="preset-builder"]');
    await page.selectOption('[data-sna-role="preset-builder-model"]', 'deepseek/deepseek-v4-pro-0813');

    // Uncheck any pre-checked presets one by one (handles live re-render), then check the exact 3 target presets
    while ((await page.locator('input[data-sna-role="preset-builder-check"]:checked').count()) > 0) {
      await page.locator('input[data-sna-role="preset-builder-check"]:checked').first().uncheck();
    }
    for (const pName of ['Celia V5.4', 'Freaky Frankenstein 5.8', 'DEUS EX MACHINA V5.0']) {
      await page.check(`input[data-sna-role="preset-builder-check"][value="${pName}"]`);
    }
    // Ensure Blind Mode is enabled
    await page.check('[data-sna-component="curator-modal"] input[data-sna-toggle="blindMode"]');

    const prePresetArenaCount = generationRequests.length;
    await page.click('button[data-sna-modal-action="run-preset-builder"]');

    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 3);

    const presetReqs = generationRequests.slice(prePresetArenaCount).filter((r) => r.kind === 'arena');
    assert.equal(presetReqs.length, 3, 'Expected 3 concurrent same-model preset requests');
    assert.ok(
      presetReqs.every((r) => r.model === 'deepseek/deepseek-v4-pro-0813'),
      'All 3 Preset Arena requests should target deepseek/deepseek-v4-pro-0813',
    );
    const presetTemps = presetReqs.map((r) => r.temperature).sort((a, b) => a - b);
    assert.deepEqual(presetTemps, [0.72, 1.05, 1.25], 'Expected 3 distinct preset temperatures');
    const presetSysPrompts = presetReqs.map((r) => r.messages[0]?.content || '');
    assert.ok(presetSysPrompts.some((s) => s.includes('PRESET_CELIA_PROMPT')));
    assert.ok(presetSysPrompts.some((s) => s.includes('PRESET_FRANKENSTEIN_PROMPT')));
    assert.ok(presetSysPrompts.some((s) => s.includes('PRESET_DEUS_PROMPT')));

    // Verify global active preset was NOT mutated during parallel compilation
    const activePresetDuringRun = await page.evaluate(
      () => window.__openaiMod.oai_settings.preset_settings_openai,
    );
    assert.equal(activePresetDuringRun, 'Default', 'Global active preset must remain untouched before picking');

    // Verify Blind Mode masks BOTH model name AND preset name on all cards before reveal
    const blindCardHeaders = await page.evaluate(() =>
      [...document.querySelectorAll('.sna-arena-card .sna-card-header')].map((el) => el.textContent),
    );
    for (const hdr of blindCardHeaders) {
      assert.ok(!hdr.includes('Celia'), 'Blind Mode must mask Celia preset name');
      assert.ok(!hdr.includes('Frankenstein'), 'Blind Mode must mask Frankenstein preset name');
      assert.ok(!hdr.includes('DEUS'), 'Blind Mode must mask DEUS preset name');
      assert.ok(!hdr.includes('DeepSeek'), 'Blind Mode must mask model name');
    }

    // Verify Arena Drawer footer shows Switch active preset toggle + display-regex disclaimer
    const footerInfo = await page.evaluate(() => ({
      toggleChecked: document.querySelector('input[data-sna-arena-toggle="autoAdoptWinningPreset"]')?.checked,
      noteText: document.querySelector('[data-sna-role="display-regex-note"]')?.textContent || '',
    }));
    assert.equal(footerInfo.toggleChecked, true, 'Auto-adopt winning preset toggle should default ON');
    assert.ok(footerInfo.noteText.includes('Display-only styling regexes'));

    // Open Stitch tab -> verify mixed-preset Stitch tip banner appears!
    await page.click('.sna-arena-mobile-tabs button.sna-arena-tab-stitch');
    await page.waitForSelector('[data-sna-role="stitch-mixed-tip"]');
    const stitchTipText = await page.textContent('[data-sna-role="stitch-mixed-tip"]');
    assert.ok(stitchTipText.includes('Mixed preset formats detected'));

    // Switch back to Cards, reveal models & presets, verify Celia scoped display regex preview, then pick Celia V5.4!
    await page.click('.sna-arena-header button[data-sna-arena-action="open-stitch-tab"]');
    await page.click('button[data-sna-arena-action="reveal"]');

    const revealedBadges = await page.evaluate(() =>
      [...document.querySelectorAll('[data-sna-role="candidate-preset-badge"]')].map((el) => el.textContent),
    );
    assert.ok(revealedBadges.some((b) => b.includes('Preset: Celia V5.4')));
    assert.ok(revealedBadges.some((b) => b.includes('Preset: Freaky Frankenstein 5.8')));
    assert.ok(revealedBadges.some((b) => b.includes('Preset: DEUS EX MACHINA V5.0')));

    // Verify Celia card preview applied scoped display regex (`[CELIA_DISP]` -> `★`, `[CELIA_PERM]` stripped)
    const celiaCardInfo = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.sna-arena-card')];
      const celiaCard = cards.find((c) => c.textContent.includes('Preset: Celia V5.4'));
      return {
        candId: celiaCard?.dataset.snaCardId || '',
        bodyText: celiaCard?.querySelector('.sna-card-body')?.textContent || '',
      };
    });
    assert.ok(celiaCardInfo.candId, 'Could not locate Celia candidate card');
    assert.ok(celiaCardInfo.bodyText.includes('★'), 'Celia scoped markdownOnly display regex should preview');
    assert.ok(!celiaCardInfo.bodyText.includes('[CELIA_PERM]'), 'Celia permanent regex should strip token in preview');

    // Switch to the DEUS EX MACHINA V5.0 mobile tab so its card is active & laid out on screen
    const deusCardIdx = await page.evaluate(() =>
      [...document.querySelectorAll('.sna-arena-card')].findIndex((c) =>
        c.textContent.includes('Preset: DEUS EX MACHINA V5.0'),
      ),
    );
    assert.ok(deusCardIdx >= 0, 'Expected DEUS EX MACHINA V5.0 card');
    await page.click(`.sna-arena-mobile-tabs button[data-sna-arena-action="select-tab"][data-sna-index="${deusCardIdx}"]`);

    // v2.2.1 E2E checks: DEUS EX MACHINA V5.0 rich HTML/CSS preview + non-overlapping tabs & wrapped header buttons!
    const v221DrawerCheck = await page.evaluate(() => {
      const drawer = document.querySelector('[data-sna-component="arena-drawer"]');
      const cards = [...document.querySelectorAll('.sna-arena-card')];
      const deusCard = cards.find((c) => c.textContent.includes('Preset: DEUS EX MACHINA V5.0'));
      const demDetails = deusCard?.querySelector('details.dem-card');
      const rpContent = deusCard?.querySelector('.sna-rp-content');
      const tabs = [...drawer.querySelectorAll('.sna-arena-tab')];
      const tabRects = tabs.map((t) => {
        const r = t.getBoundingClientRect();
        const cs = getComputedStyle(t);
        return {
          left: r.left,
          right: r.right,
          overflow: cs.overflow,
          textOverflow: cs.textOverflow,
        };
      });
      let tabsOverlap = false;
      for (let i = 0; i < tabRects.length - 1; i++) {
        if (tabRects[i].right > tabRects[i + 1].left + 0.5) {
          tabsOverlap = true;
        }
      }
      const headerBtns = [...drawer.querySelectorAll('.sna-arena-header-actions > *')];
      const headerClipped = headerBtns.some((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1);
      });

      const deusQ = deusCard?.querySelector('.sna-rp-content q');
      const celiaCard = cards.find((c) => c.textContent.includes('Preset: Celia V5.4'));
      const celiaQ = celiaCard?.querySelector('.sna-rp-content q');
      const chatQ = document.querySelector('#chat .mes_text q');

      return {
        drawerZIndex: Number(getComputedStyle(drawer).zIndex),
        hasMesTextClass: Boolean(rpContent?.classList.contains('mes_text')),
        hasDemDetails: Boolean(demDetails),
        demBgColor: demDetails ? getComputedStyle(demDetails).backgroundColor : '',
        deusQColor: deusQ ? getComputedStyle(deusQ).color : '',
        celiaQColor: celiaQ ? getComputedStyle(celiaQ).color : '',
        chatQColor: chatQ ? getComputedStyle(chatQ).color : '',
        deusVisibleText: rpContent?.innerText || '',
        tabsOverlap,
        allTabsHiddenOverflow: tabRects.every((t) => t.overflow === 'hidden' && t.textOverflow === 'ellipsis'),
        headerClipped,
      };
    });
    assert.ok(v221DrawerCheck.drawerZIndex >= 30110, 'Arena drawer z-index must be >= 30110');
    assert.equal(v221DrawerCheck.hasMesTextClass, true, '.sna-rp-content must include .mes_text');
    assert.equal(v221DrawerCheck.hasDemDetails, true, 'DEUS EX MACHINA card must render real <details class="dem-card">');
    assert.equal(
      v221DrawerCheck.demBgColor,
      'rgb(51, 40, 78)',
      'DEUS EX MACHINA <style> block must style .dem-card instead of rendering as escaped text',
    );
    assert.equal(
      v221DrawerCheck.deusQColor,
      'rgb(255, 0, 128)',
      'DEUS scoped .mes_text q rule must apply inside DEUS card',
    );
    assert.notEqual(
      v221DrawerCheck.celiaQColor,
      'rgb(255, 0, 128)',
      '[C2] DEUS .mes_text <style> must NOT bleed onto sibling Celia card!',
    );
    assert.notEqual(
      v221DrawerCheck.chatQColor,
      'rgb(255, 0, 128)',
      '[C2] DEUS .mes_text <style> must NOT bleed into main #chat!',
    );
    assert.ok(
      !v221DrawerCheck.deusVisibleText.includes('Unfold HUD') &&
        !v221DrawerCheck.deusVisibleText.includes('.dem-card{'),
      `Raw CSS leaked into visible card text: ${v221DrawerCheck.deusVisibleText}`,
    );
    assert.equal(v221DrawerCheck.tabsOverlap, false, 'Arena mobile tabs must never overlap adjacent pills');
    assert.equal(v221DrawerCheck.allTabsHiddenOverflow, true, 'Arena mobile tabs must clip/ellipsize overflow');
    assert.equal(v221DrawerCheck.headerClipped, false, 'Arena header action controls must wrap within 390px viewport');

    // Pick Celia V5.4 as winner -> verify preset adopted & swipe_info.extra.preset persisted!
    await page.evaluate((id) => {
      const btn = document.querySelector(
        `button[data-sna-arena-action="pick"][data-sna-cand-id="${id}"]`,
      );
      btn?.click();
    }, celiaCardInfo.candId);
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    const finalPresetCheck = await page.evaluate(() => {
      const ctx = window.SillyTavern.getContext();
      const last = ctx.chat.at(-1);
      const settings = window.SillyTavernNanoArena.getState().settings;
      return {
        adoptedPresets: window.__adoptedPresets,
        activePresetNow: window.__openaiMod.oai_settings.preset_settings_openai,
        winnerPresetExtra: last?.extra?.preset || '',
        swipePresets: (last?.swipe_info || []).map((s) => s?.extra?.preset).filter(Boolean),
        comboCount: Object.keys(settings?.comboLeaderboard || {}).length,
        unauthorizedChatMutations: window.__unauthorizedChatMutations,
      };
    });

    assert.ok(
      finalPresetCheck.adoptedPresets.includes('Celia V5.4'),
      'presetManager.selectPreset should adopt winning Celia V5.4 preset',
    );
    assert.equal(finalPresetCheck.activePresetNow, 'Celia V5.4');
    assert.equal(finalPresetCheck.winnerPresetExtra, 'Celia V5.4');
    assert.ok(finalPresetCheck.swipePresets.includes('Celia V5.4'));
    assert.ok(finalPresetCheck.swipePresets.includes('Freaky Frankenstein 5.8'));
    assert.ok(finalPresetCheck.swipePresets.includes('DEUS EX MACHINA V5.0'));
    assert.equal(finalPresetCheck.comboCount, 3, 'Combo leaderboard should track all 3 tested Model×Preset combos');

    // 11. v2.2.0 E2E: Built-In 1-Tap `⬆ Update` button + `🎲 Sampler Arena (3 Coupled Vibes)` Blind Mode -> Reveal -> Apply Samplers -> Pick!
    await page.click('.sna-curator-toolbar button[data-sna-action="open-curator"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');

    // 11a. Click `⬆ Update` inside Curator header -> verify `/api/extensions/update` called cleanly & toast shown
    const preUpdateCalls = legacyCalls.updates.length;
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="self-update"]');
    await page.waitForFunction(() => {
      const t = document.querySelector('[data-sna-component="toast"]');
      return t && t.textContent.includes('NanoArena v2.5.2 is already on the latest commit');
    });
    assert.equal(legacyCalls.updates.length, preUpdateCalls + 1, 'Expected /api/extensions/update called once');

    // 11b. Select a deepseek open_rp model as active via Curator modal `Use` button and tap 1-Tap `🎲 Sampler Arena`
    await page.click(
      '[data-sna-component="curator-modal"] button[data-sna-modal-action="use"][data-sna-model-id="deepseek/deepseek-v4-flash"]',
    );
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="build-sampler-arena"]');

    const samplerSlotProfiles = await page.evaluate(() =>
      window.SillyTavernNanoArena.getState().settings.arenaSlots.map((s) => s.samplerProfile),
    );
    assert.deepEqual(
      samplerSlotProfiles,
      ['grounded', 'balanced', 'expressive'],
      '1-Tap Sampler Arena should populate 3 coupled profile slots',
    );

    // Ensure Blind Mode is checked, then launch Sampler Arena!
    await page.check('[data-sna-component="curator-modal"] input[data-sna-toggle="blindMode"]');
    const preSamplerArenaCount = generationRequests.length;
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="arena-launch"]');

    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 3);

    const samplerReqs = generationRequests.slice(preSamplerArenaCount).filter((r) => r.kind === 'arena');
    assert.equal(samplerReqs.length, 3, 'Expected 3 concurrent Sampler Arena requests');
    const samplerTemps = samplerReqs.map((r) => r.temperature).sort((a, b) => a - b);
    assert.equal(samplerTemps[0], 0.78, 'Expected Grounded profile temp 0.78');
    assert.equal(samplerTemps[2], 1.2, 'Expected Expressive profile temp 1.20');
    const hotSamplerReq = samplerReqs.find((r) => r.temperature === 1.2);
    assert.equal(hotSamplerReq.min_p, 0.09, 'Expressive profile must couple min_p=0.09');
    assert.equal(hotSamplerReq.top_p, 0.89, 'Expressive profile must couple top_p=0.89');

    // Verify Blind Mode hides sampler recipes AND profile labels until revealed
    const blindSamplerCheck = await page.evaluate(() => ({
      samplerBadges: document.querySelectorAll('[data-sna-role="candidate-sampler-badge"]').length,
      profileBadges: document.querySelectorAll('[data-sna-role="candidate-profile-badge"]').length,
      applyBtns: document.querySelectorAll('button[data-sna-arena-action="apply-samplers"]').length,
    }));
    assert.equal(blindSamplerCheck.samplerBadges, 0, 'Blind Mode must mask sampler recipe badges');
    assert.equal(blindSamplerCheck.profileBadges, 0, 'Blind Mode must mask profile labels');
    assert.equal(blindSamplerCheck.applyBtns, 0, 'Apply Samplers button must stay hidden while blind');

    // Reveal -> verify sampler recipes & profile labels appear, test 1-Tap `🎛 Apply Samplers` on Expressive card, then Pick!
    await page.click('button[data-sna-arena-action="reveal"]');
    const revealedSamplerInfo = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.sna-arena-card')];
      const exprCard = cards.find((c) => c.textContent.includes('Expressive'));
      return {
        samplerBadges: document.querySelectorAll('[data-sna-role="candidate-sampler-badge"]').length,
        profileBadges: document.querySelectorAll('[data-sna-role="candidate-profile-badge"]').length,
        exprCandId: exprCard?.dataset.snaCardId || '',
        exprBadgeText: exprCard?.querySelector('[data-sna-role="candidate-sampler-badge"]')?.textContent || '',
      };
    });
    assert.equal(revealedSamplerInfo.samplerBadges, 3, 'All 3 sampler recipes should appear after reveal');
    assert.equal(revealedSamplerInfo.profileBadges, 3, 'All 3 profile labels should appear after reveal');
    assert.ok(revealedSamplerInfo.exprBadgeText.includes('T:1.20'), 'Expressive recipe should show T:1.20');

    // Click 1-Tap `🎛 Apply Samplers` on Expressive card -> verify oai_settings updated!
    await page.evaluate((id) => {
      document
        .querySelector(`button[data-sna-arena-action="apply-samplers"][data-sna-cand-id="${id}"]`)
        ?.click();
    }, revealedSamplerInfo.exprCandId);
    const appliedOai = await page.evaluate(() => ({
      temp: window.__openaiMod.oai_settings.temp_openai,
      topP: window.__openaiMod.oai_settings.top_p_openai,
      minP: window.__openaiMod.oai_settings.min_p_openai,
      pres: window.__openaiMod.oai_settings.presence_penalty_openai,
    }));
    assert.equal(appliedOai.temp, 1.2);
    assert.equal(appliedOai.topP, 0.89);
    assert.equal(appliedOai.minP, 0.09);
    assert.equal(appliedOai.pres, 0.22);

    // Pick Expressive winner -> verify sampler_summary & sampler_overrides persisted on message & swipe_info
    await page.evaluate((id) => {
      document
        .querySelector(`button[data-sna-arena-action="pick"][data-sna-cand-id="${id}"]`)
        ?.click();
    }, revealedSamplerInfo.exprCandId);
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    const finalV22Check = await page.evaluate(() => {
      const ctx = window.SillyTavern.getContext();
      const last = ctx.chat.at(-1);
      return {
        samplerSummary: last?.extra?.sampler_summary || '',
        samplerTemp: last?.extra?.sampler_overrides?.temperature || null,
        swipeSamplerCount: (last?.swipe_info || []).filter((s) => Boolean(s?.extra?.sampler_summary)).length,
        unauthorizedChatMutations: window.__unauthorizedChatMutations,
      };
    });
    assert.ok(finalV22Check.samplerSummary.includes('T:1.20'));
    assert.equal(finalV22Check.samplerTemp, 1.2);
    assert.ok(finalV22Check.swipeSamplerCount >= 3);

    // 12. [C1] + [N2] + Persistent & Reopenable Arena Recovery E2E:
    //     a) Sibling slow streaming preserves Card A scrollTop, open <details>, and Revise pressSequentially!
    //     b) Closing Arena via ✕ or Android Back minimizes WITHOUT destroying results!
    //     c) Full WebView reload restores '↩ Resume Last Arena (N ready)' from localStorage, supports 🔄 Retry & Commit, and auto-clears!
    await page.evaluate(() => {
      const st = window.SillyTavernNanoArena.getState();
      st.settings.blindMode = false;
      st.settings.arenaSlots = [
        { id: 'rec-1', modelId: 'deepseek/deepseek-v4-flash', presetName: null, reasoningEffort: null },
        { id: 'rec-2', modelId: 'anthropic/claude-sonnet-4', presetName: null, reasoningEffort: null },
      ];
      st.settings.arenaModels = ['deepseek/deepseek-v4-flash', 'anthropic/claude-sonnet-4'];
    });
    await page.fill('#send_textarea', 'SLOW_SIBLING_TEST run concurrent streaming');
    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="arena-launch"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');

    // Wait for fast Card A (deepseek-v4-flash) to finish while slow Card B (claude-sonnet-4) is STILL streaming!
    await page.waitForFunction(() => {
      const cards = [...document.querySelectorAll('.sna-arena-card')];
      return cards[0]?.classList.contains('sna-status-done') && cards[1]?.classList.contains('sna-status-streaming');
    });

    // Open Card A's <details> reasoning, scroll .sna-card-body, open inline Revise, and type via pressSequentially while Card B streams!
    await page.evaluate(() => {
      const cardA = document.querySelectorAll('.sna-arena-card')[0];
      const details = cardA.querySelector('details.sna-reasoning-box');
      if (details) details.open = true;
      const body = cardA.querySelector('.sna-card-body');
      body.style.maxHeight = '100px';
      body.scrollTop = 42;
    });
    await page.click('.sna-arena-card >> nth=0 >> button[data-sna-arena-action="revise-toggle"]');
    const siblingReviseInp = page.locator('.sna-arena-card >> nth=0 >> [data-sna-card-revise-input]');
    await siblingReviseInp.click();
    await siblingReviseInp.pressSequentially('Still typing while sibling streams!', { delay: 18 });

    // Wait for slow Card B to finish streaming too
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 2);

    const c1Stability = await page.evaluate(() => {
      const cardA = document.querySelectorAll('.sna-arena-card')[0];
      const inp = cardA.querySelector('[data-sna-card-revise-input]');
      return {
        scrollTop: cardA.querySelector('.sna-card-body').scrollTop,
        detailsOpen: Boolean(cardA.querySelector('details.sna-reasoning-box')?.open),
        inputValue: inp?.value || '',
        inputFocused: document.activeElement === inp,
      };
    });
    assert.ok(c1Stability.scrollTop >= 35, `[C1] Sibling SSE streaming reset Card A scrollTop to ${c1Stability.scrollTop}`);
    assert.equal(c1Stability.detailsOpen, true, '[C1] Sibling SSE streaming collapsed open <details> on Card A');
    assert.equal(c1Stability.inputValue, 'Still typing while sibling streams!', '[C1] Sibling SSE streaming dropped Revise keystrokes');
    assert.equal(c1Stability.inputFocused, true, '[C1] Sibling SSE streaming dropped Revise input focus');

    // [N2] + Minimize: Android Back (`history.back()` / `popstate`) minimizes Arena WITHOUT destroying the run!
    await page.evaluate(() => window.history.back());
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    // Open Curator -> verify prominent `↩ Resume Last Arena (2 ready)` button is visible!
    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    const resumeBtnText1 = await page.textContent('[data-sna-role="resume-arena-btn"]');
    assert.ok(
      resumeBtnText1 && resumeBtnText1.includes('Resume Last Arena (2 ready)'),
      `Expected '↩ Resume Last Arena (2 ready)' button after minimize, got: ${resumeBtnText1}`,
    );

    // Click Resume -> reopens in-memory Arena Drawer with both cards intact!
    await page.click('[data-sna-role="resume-arena-btn"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    assert.equal(await page.locator('.sna-arena-card.sna-status-done').count(), 2);

    // Now simulate a FULL TauriTavern black-screen WebView reload!
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.SillyTavernNanoArena?.getState()?.catalogModels?.length === 8);

    // Open Curator -> verify `↩ Resume Last Arena (2 ready)` was recovered from localStorage!
    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    const resumeBtnTextReload = await page.textContent('[data-sna-role="resume-arena-btn"]');
    assert.ok(
      resumeBtnTextReload && resumeBtnTextReload.includes('Resume Last Arena (2 ready)'),
      `Expected localStorage recovery button after full page reload, got: ${resumeBtnTextReload}`,
    );

    // Resume from localStorage snapshot, commit winner, and verify snapshot auto-clears!
    await page.click('[data-sna-role="resume-arena-btn"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    assert.equal(await page.locator('.sna-arena-card.sna-status-done').count(), 2);

    // Verify single-card Retry works even on a localStorage-restored card!
    const preRetryCount = generationRequests.length;
    await page.click('.sna-arena-card >> nth=0 >> button[data-sna-arena-action="retry-card"]');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 2);
    assert.ok(generationRequests.length > preRetryCount, 'Single-card Retry must work on localStorage-restored run');

    // Commit recovered winner -> snapshot must auto-clear!
    await page.click('.sna-arena-card >> nth=0 >> button[data-sna-arena-action="pick"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    const resumeAfterCommit = await page.locator('[data-sna-role="resume-arena-btn"]').count();
    assert.equal(resumeAfterCommit, 0, 'Saved Arena snapshot must auto-clear after committing winner');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-sna-component="curator-modal"]', { state: 'hidden' });

    // 12b. [H8] Armed Arena Mode on mobile touch viewport must NOT hijack bare Enter in #send_textarea,
    //      and [H1] CHAT_CHANGED clears Director Note & isolates per-chat Arena snapshots + explicit Discard works!
    const preEnterCount = generationRequests.length;
    await page.evaluate(() => {
      const st = window.SillyTavernNanoArena.getState();
      st.settings.arenaSlots = [
        { id: 'h8-1', modelId: 'deepseek/deepseek-v4-flash', presetName: null, reasoningEffort: null },
        { id: 'h8-2', modelId: 'z-ai/glm-5.3-flash-uncensored', presetName: null, reasoningEffort: null },
      ];
      st.settings.arenaModels = ['deepseek/deepseek-v4-flash', 'z-ai/glm-5.3-flash-uncensored'];
      st.settings.armedArenaMode = true;
      window.SillyTavernNanoArena.setDirectorNote('Stale note from chat 1');
    });
    await page.fill('#send_textarea', 'Line one');
    await page.focus('#send_textarea');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(80);
    assert.equal(
      generationRequests.length,
      preEnterCount,
      '[H8] Mobile coarse-pointer Enter in #send_textarea must NOT hijack into Arena launch',
    );
    await page.evaluate(() => {
      window.SillyTavernNanoArena.getState().settings.armedArenaMode = false;
    });

    // Launch a fresh run on mock-chat-1, switch chat -> verify Director Note cleared & mock-chat-2 sees NO mock-chat-1 snapshot,
    // then switch back to mock-chat-1 -> verify snapshot IS preserved and explicit 🗑 Discard clears it!
    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="arena-launch"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 2);

    // Emit CHAT_CHANGED to mock-chat-2
    await page.evaluate(async () => {
      const ctx = window.SillyTavern.getContext();
      ctx.chatId = 'mock-chat-2';
      await ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, 'mock-chat-2');
    });
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });
    const chat2Check = await page.evaluate(() => ({
      note: window.SillyTavernNanoArena.getDirectorNote(),
      resume: window.SillyTavernNanoArena.getResumableArenaSummary(),
    }));
    assert.equal(chat2Check.note, '', '[H1] CHAT_CHANGED must clear Director Note');
    assert.equal(chat2Check.resume.hasResumable, false, '[H1] mock-chat-2 must not see mock-chat-1 snapshot');

    // Switch back to mock-chat-1 -> snapshot is still saved -> click Resume -> click explicit 🗑 Discard -> verify cleared!
    await page.evaluate(async () => {
      const ctx = window.SillyTavern.getContext();
      ctx.chatId = 'mock-chat-1';
      await ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, 'mock-chat-1');
    });
    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-role="resume-arena-btn"]');
    await page.click('[data-sna-role="resume-arena-btn"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.click('button[data-sna-arena-action="discard"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });
    const afterDiscard = await page.evaluate(() => window.SillyTavernNanoArena.getResumableArenaSummary());
    assert.equal(afterDiscard.hasResumable, false, 'Explicit Discard must clear saved Arena snapshot');

    // 12f. v2.2.5 Single-Card Model Swap & Lineup-Replacement Regen (20307.png):
    // Configure 2-slot non-blind lineup where Slot 2 (deepseek-v4-pro-0813) fails with HTTP 503
    await page.evaluate(() => {
      const st = window.SillyTavernNanoArena.getState();
      st.settings.blindMode = false;
      st.settings.samplerSpiceMode = 'off';
      st.settings.arenaSlots = [
        { id: 'swap-s1', modelId: 'z-ai/glm-5.3-flash-uncensored', presetName: null },
        { id: 'swap-s2', modelId: 'deepseek/deepseek-v4-pro-0813', presetName: null },
      ];
    });
    failNextModels.add('deepseek/deepseek-v4-pro-0813');
    await page.evaluate(() => window.SillyTavernNanoArena.launchArena(null, { skipUserSubmit: true }));
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(
      () =>
        document.querySelectorAll('.sna-arena-card.sna-status-done').length === 1 &&
        document.querySelectorAll('.sna-arena-card.sna-status-error').length === 1,
    );

    // Path A: Manual flow from 20307.png -> hit ✕, remove failed DS Pro, add Claude Sonnet 4, tap Resume -> auto-swaps & regens ONLY Card B!
    await page.click('[data-sna-component="arena-drawer"] button[data-sna-arena-action="close"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });
    await page.click('[data-sna-component="sendbar-arena-btn"]');
    await page.waitForSelector('[data-sna-component="curator-modal"]:not(.sna-hidden)');
    await page.fill('[data-sna-component="curator-modal"] [data-sna-role="search"]', '');
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="tab"][data-sna-tab="all"]');

    // Remove failed DS Pro slot and add Claude Sonnet 4
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="arena-remove-slot"][data-sna-slot-id="swap-s2"]');
    await page.click('[data-sna-component="curator-modal"] button[data-sna-modal-action="arena-toggle"][data-sna-model-id="anthropic/claude-sonnet-4"]');

    const resumeBtnLabel = await page.textContent('[data-sna-role="resume-arena-btn"]');
    assert.ok(
      resumeBtnLabel.includes('Resume & Run Swapped') && resumeBtnLabel.includes('Claude Sonnet 4'),
      `Expected Resume banner to announce pending lineup swap, got: ${resumeBtnLabel}`,
    );

    const reqCountBeforeManualSwap = generationRequests.length;
    await page.click('[data-sna-role="resume-arena-btn"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 2);
    assert.equal(
      generationRequests.length,
      reqCountBeforeManualSwap + 1,
      'Manual lineup swap on Resume must regenerate ONLY the 1 swapped card',
    );
    assert.equal(generationRequests[generationRequests.length - 1].model, 'anthropic/claude-sonnet-4');

    // Path B: Direct 1-tap `⇄ Swap` button right on Card B -> Curator Swap Mode -> `⇄ Swap B & Run`!
    const reqCountBeforeDirectSwap = generationRequests.length;
    await page.click('.sna-arena-card.sna-arena-card-active button[data-sna-arena-action="swap-card-model"]');
    await page.waitForSelector('[data-sna-role="swap-candidate-banner"]');
    await page.click(
      '[data-sna-component="curator-modal"] button[data-sna-modal-action="confirm-swap-model"][data-sna-model-id="deepseek/deepseek-v4-flash"]',
    );
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => {
      const activeTitle = document.querySelector('.sna-arena-card.sna-arena-card-active .sna-card-title')?.textContent || '';
      const allDone = document.querySelectorAll('.sna-arena-card.sna-status-done').length === 2;
      return allDone && activeTitle.includes('DeepSeek V4 Flash');
    });
    assert.equal(
      generationRequests.length,
      reqCountBeforeDirectSwap + 1,
      'Direct in-card ⇄ Swap must regenerate ONLY the 1 swapped card',
    );
    assert.equal(generationRequests[generationRequests.length - 1].model, 'deepseek/deepseek-v4-flash');
    await page.click('button[data-sna-arena-action="discard"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    // 12g. v2.3.1 Sequential Alternate Greetings w/ Continuous Ongoing Memory + TauriTavern `st-context.js` Fresh Snapshot & Shallow Hydration:
    // Verify 0 clutter when character has no alternate_greetings
    const preGreetPillCount = await page.locator('[data-sna-role="steer-greetings-pill"]').count();
    assert.equal(preGreetPillCount, 0, 'Steering Bar must hide 📖 pill on single-greeting cards');

    // Simulate TauriTavern v2.5.1 `/scripts/st-context.js`:
    // - `SillyTavern.getContext()` returns a NEW object literal on every call (so NanoArena's boot-time `state.context` had `characterId: undefined`).
    // - Opening a character sets `this_chid = 0` on a `shallow: true` stub (`alternate_greetings` absent until `unshallowCharacter(0)` resolves) and fires `CHAT_CHANGED`.
    const preSceneChatLen = await page.evaluate(async () => {
      const baseCtx = window.SillyTavern.getContext();
      // Leave `baseCtx.characterId = undefined` on the old boot object to prove NanoArena never relies on a stale boot snapshot!
      baseCtx.characterId = undefined;

      let liveThisChid = 0;
      window.__unshallowCalls = 0;
      const liveCharacters = [
        {
          name: 'Megumin',
          avatar: 'Megumin#1.png',
          shallow: true,
          first_mes: 'Welcome, traveler!',
          data: {},
        },
      ];

      window.SillyTavern.getContext = () => ({
        ...baseCtx,
        characterId: liveThisChid,
        groupId: null,
        name2: liveCharacters[liveThisChid]?.name || 'Assistant',
        characters: liveCharacters,
        async unshallowCharacter(chid) {
          window.__unshallowCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          liveCharacters[chid].shallow = false;
          liveCharacters[chid].data = {
            alternate_greetings: [
              '**Scene 2: Crimson Guild Hall**\n\n![Guild Hall Art](https://cdn.example.com/guild-hall.png)\n\n"Morning {{user}}! Ready for our second quest together?" {{char}} grins.',
              '**Scene 3: Castle Courtyard**\n\n"Final test of Explosion magic, {{user}}!"',
            ],
          };
        },
      });

      await baseCtx.eventSource.emit(baseCtx.eventTypes.CHAT_CHANGED, baseCtx.chatId);
      return baseCtx.chat.length;
    });

    await page.waitForSelector('[data-sna-role="steer-greetings-pill"]');
    assert.equal(await page.textContent('[data-sna-role="steer-greetings-pill"]'), '📖 1/3');

    // Verify `unshallowCharacter(0)` ran AND `📖 1/3` is pinned FIRST in `.sna-steer-row` (fully visible inside 390px phone viewport without horizontal scrolling!)
    const pillPlacement = await page.evaluate(() => {
      const greetEl = document.querySelector('[data-sna-role="steer-greetings-pill"]');
      const noteEl = document.querySelector('[data-sna-steer-action="toggle-note"]');
      const gr = greetEl.getBoundingClientRect();
      const nr = noteEl.getBoundingClientRect();
      return {
        unshallowCalls: window.__unshallowCalls,
        greetLeft: gr.left,
        greetRight: gr.right,
        greetWidth: gr.width,
        noteLeft: nr.left,
        viewportWidth: window.innerWidth,
      };
    });
    assert.equal(pillPlacement.unshallowCalls, 1, 'CHAT_CHANGED must unshallow lazy character card');
    assert.ok(
      pillPlacement.greetWidth > 20 &&
        pillPlacement.greetLeft >= 0 &&
        pillPlacement.greetRight <= pillPlacement.viewportWidth,
      `📖 1/3 pill must be visible on 390px phone screen without scrolling, got left=${pillPlacement.greetLeft}, right=${pillPlacement.greetRight}`,
    );
    assert.ok(
      pillPlacement.greetLeft < pillPlacement.noteLeft,
      '📖 1/3 pill must be positioned ahead of 🎬 Note pill so mobile overflow never clips it',
    );

    // Tap 📖 1/3 -> open Scenes sheet -> type custom time-skip note sequentially (Gboard focus check!) -> Start Scene 2!
    await page.click('[data-sna-role="steer-greetings-pill"]');
    await page.waitForSelector('[data-sna-component="greetings-sheet"]:not(.sna-hidden)');
    const transInput = page.locator('[data-sna-role="greet-transition-input"]');
    await transInput.click();
    await transInput.pressSequentially('*[Next morning at the guild hall]*', { delay: 8 });
    const transStillFocused = await page.evaluate(
      () => document.activeElement?.getAttribute('data-sna-role') === 'greet-transition-input',
    );
    assert.equal(transStillFocused, true, 'Typing transition note must never drop input focus');

    await page.click('[data-sna-component="greetings-sheet"] button[data-sna-greet-action="start-scene"][data-sna-greet-index="1"]');
    await page.waitForSelector('[data-sna-component="greetings-sheet"]', { state: 'hidden' });

    const postSceneCheck = await page.evaluate(() => {
      const ctx = window.SillyTavern.getContext();
      return {
        chatLen: ctx.chat.length,
        firstMes: ctx.chat[0]?.mes,
        transMes: ctx.chat[ctx.chat.length - 2]?.mes,
        transIsUser: ctx.chat[ctx.chat.length - 2]?.is_user,
        scene2Mes: ctx.chat[ctx.chat.length - 1]?.mes,
        scene2IsUser: ctx.chat[ctx.chat.length - 1]?.is_user,
      };
    });
    assert.equal(postSceneCheck.chatLen, preSceneChatLen + 2, 'Should append transition beat + Scene 2 greeting');
    assert.equal(postSceneCheck.firstMes, 'Welcome, traveler!', 'Earlier chat memory must remain intact');
    assert.equal(postSceneCheck.transIsUser, true);
    assert.equal(postSceneCheck.transMes, '*[Next morning at the guild hall]*');
    assert.equal(postSceneCheck.scene2IsUser, false);
    assert.ok(postSceneCheck.scene2Mes.includes('Morning Dan! Ready for our second quest together?'));
    assert.equal(await page.textContent('[data-sna-role="steer-greetings-pill"]'), '📖 2/3');

    // Reopen 📖 2/3 -> tap ↩ Undo Last Scene -> verify atomic rollback to 📖 1/3!
    await page.click('[data-sna-role="steer-greetings-pill"]');
    await page.waitForSelector('[data-sna-role="greet-undo-bar"]');
    await page.click('button[data-sna-greet-action="undo-last-scene"]');
    await page.click('button[data-sna-greet-action="close"]');
    assert.equal(await page.textContent('[data-sna-role="steer-greetings-pill"]'), '📖 1/3');
    const afterUndoLen = await page.evaluate(() => window.SillyTavern.getContext().chat.length);
    assert.equal(afterUndoLen, preSceneChatLen, 'Undo must remove both Scene 2 greeting and paired transition beat');

    // 12h. v2.3.2 NanoBar Horizontal Scroll Swipe Isolation:
    // Mount SillyTavern's exact `swiped-events.js` + `RossAscends-mods.js` document gesture listeners:
    // 1) Scrolling horizontally on the NanoBar (or #send_form) must trigger ZERO message/greeting swipes and ZERO accidental button taps.
    // 2) Swiping horizontally ABOVE the bar (inside #chat) MUST still trigger SillyTavern's message swipe normally!
    const swipeIsolationCheck = await page.evaluate(() => {
      let hostMessageSwipes = 0;
      let startEl = null;
      let xDown = null;
      let yDown = null;

      function getNearestAttr(el, attr, defVal) {
        while (el && el !== document.documentElement) {
          const val = el.getAttribute?.(attr);
          if (val) return val;
          el = el.parentNode;
        }
        return defVal;
      }

      const onDocTouchStart = (e) => {
        if (getNearestAttr(e.target, 'data-swipe-ignore', 'false') === 'true') return;
        startEl = e.target;
        xDown = e.touches?.[0]?.clientX ?? null;
        yDown = e.touches?.[0]?.clientY ?? null;
      };
      const onDocTouchEnd = (e) => {
        if (!startEl || startEl !== e.target || xDown === null || yDown === null) return;
        const endX = e.changedTouches?.[0]?.clientX ?? xDown;
        const endY = e.changedTouches?.[0]?.clientY ?? yDown;
        const dx = xDown - endX;
        const dy = yDown - endY;
        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 20) {
          const type = dx > 0 ? 'swiped-left' : 'swiped-right';
          startEl.dispatchEvent(new CustomEvent(type, { bubbles: true, cancelable: true }));
        }
        startEl = null;
        xDown = null;
        yDown = null;
      };
      const onRossSwipe = (e) => {
        if (e.target?.closest?.('#sheld')) {
          hostMessageSwipes += 1;
        }
      };

      document.addEventListener('touchstart', onDocTouchStart, false);
      document.addEventListener('touchend', onDocTouchEnd, false);
      document.addEventListener('swiped-left', onRossSwipe, false);
      document.addEventListener('swiped-right', onRossSwipe, false);

      function fireHorizontalTouchSwipe(targetEl, startX, endX, y = 800, fireSyntheticClick = false) {
        const mkTouch = (cx) => ({ clientX: cx, clientY: y });
        const ts = new Event('touchstart', { bubbles: true, cancelable: true });
        Object.defineProperty(ts, 'touches', { value: [mkTouch(startX)] });
        Object.defineProperty(ts, 'changedTouches', { value: [mkTouch(startX)] });
        targetEl.dispatchEvent(ts);

        const tm = new Event('touchmove', { bubbles: true, cancelable: true });
        Object.defineProperty(tm, 'touches', { value: [mkTouch(endX)] });
        Object.defineProperty(tm, 'changedTouches', { value: [mkTouch(endX)] });
        targetEl.dispatchEvent(tm);

        const te = new Event('touchend', { bubbles: true, cancelable: true });
        Object.defineProperty(te, 'touches', { value: [] });
        Object.defineProperty(te, 'changedTouches', { value: [mkTouch(endX)] });
        targetEl.dispatchEvent(te);

        if (fireSyntheticClick) {
          targetEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
      }

      try {
        const greetPill = document.querySelector('[data-sna-role="steer-greetings-pill"]');
        const regenPill = document.querySelector('[data-sna-steer-action="regen"]');
        const sendForm = document.getElementById('send_form');
        const chatMes = document.querySelector('#chat .mes') || document.getElementById('chat');

        // A. Horizontal scroll drag starting right on 📖 1/3 and 👈 Regen (even with a synthetic post-drag click!)
        fireHorizontalTouchSwipe(greetPill, 180, 70, 800, true);
        fireHorizontalTouchSwipe(regenPill, 80, 200, 800, true);
        // B. Even if swiped-left were dispatched directly inside #send_form / NanoBar, RossAscends-mods must NOT receive it
        greetPill.dispatchEvent(new CustomEvent('swiped-left', { bubbles: true, cancelable: true }));
        sendForm.dispatchEvent(new CustomEvent('swiped-right', { bubbles: true, cancelable: true }));

        const swipesFromBar = hostMessageSwipes;
        const greetSheetOpenedByDrag = !document
          .querySelector('[data-sna-component="greetings-sheet"]')
          ?.classList.contains('sna-hidden');
        const regenMenuOpenedByDrag = Boolean(
          document.querySelector('[data-sna-role="regen-chooser"]'),
        );

        // C. Horizontal swipe ABOVE the bar inside #chat MUST still reach RossAscends-mods normally!
        fireHorizontalTouchSwipe(chatMes, 260, 120, 350, false);
        const swipesAfterChatGesture = hostMessageSwipes;

        return {
          swipesFromBar,
          greetSheetOpenedByDrag,
          regenMenuOpenedByDrag,
          swipesAfterChatGesture,
          barIgnoreAttr: document
            .querySelector('[data-sna-component="steering-bar"]')
            ?.getAttribute('data-swipe-ignore'),
          pillIgnoreAttr: greetPill?.getAttribute('data-swipe-ignore'),
        };
      } finally {
        document.removeEventListener('touchstart', onDocTouchStart, false);
        document.removeEventListener('touchend', onDocTouchEnd, false);
        document.removeEventListener('swiped-left', onRossSwipe, false);
        document.removeEventListener('swiped-right', onRossSwipe, false);
      }
    });

    assert.equal(swipeIsolationCheck.barIgnoreAttr, 'true');
    assert.equal(swipeIsolationCheck.pillIgnoreAttr, 'true');
    assert.equal(
      swipeIsolationCheck.swipesFromBar,
      0,
      'Scrolling NanoBar or swiping inside #send_form must trigger 0 greeting/reply swipes',
    );
    assert.equal(
      swipeIsolationCheck.greetSheetOpenedByDrag,
      false,
      'Dragging horizontally across 📖 1/3 must not open Scenes sheet',
    );
    assert.equal(
      swipeIsolationCheck.regenMenuOpenedByDrag,
      false,
      'Dragging horizontally across 👈 Regen must not trigger Regen menu',
    );
    assert.equal(
      swipeIsolationCheck.swipesAfterChatGesture,
      1,
      'Swiping ABOVE the NanoBar in #chat must still trigger SillyTavern message swipes normally',
    );

    // 12i. v2.4.0 Compact NanoGPT Per-Reply Cost + Live 60M Sub Quota & USD Balance Tracker:
    // 1) Verify ⚡ Usage pill is visible within the 390px phone viewport without horizontal scrolling
    //    and already tracked prior Arena / Revise turns (plus stream_options.include_usage was sent!)
    const usagePillPlacement = await page.evaluate(() => {
      const usageEl = document.querySelector('[data-sna-role="steer-usage-pill"]');
      const greetEl = document.querySelector('[data-sna-role="steer-greetings-pill"]');
      const noteEl = document.querySelector('[data-sna-steer-action="toggle-note"]');
      const ur = usageEl?.getBoundingClientRect();
      const gr = greetEl?.getBoundingClientRect();
      const nr = noteEl?.getBoundingClientRect();
      return {
        exists: Boolean(usageEl),
        text: usageEl?.textContent || '',
        ignoreAttr: usageEl?.getAttribute('data-swipe-ignore'),
        left: ur?.left ?? -1,
        right: ur?.right ?? 9999,
        width: ur?.width ?? 0,
        greetRight: gr?.right ?? 0,
        noteLeft: nr?.left ?? 0,
        viewportWidth: window.innerWidth,
        summary: window.SillyTavernNanoArena.getUsageSummary(),
      };
    });
    assert.equal(usagePillPlacement.exists, true, '⚡ Usage pill must be rendered in NanoBar');
    assert.equal(usagePillPlacement.ignoreAttr, 'true', '⚡ Usage pill must inherit data-swipe-ignore=true');
    assert.ok(
      usagePillPlacement.width > 30 &&
        usagePillPlacement.left >= 0 &&
        usagePillPlacement.right <= usagePillPlacement.viewportWidth,
      `⚡ Usage pill must be fully visible inside 390px viewport without scrolling, got left=${usagePillPlacement.left}, right=${usagePillPlacement.right}`,
    );
    assert.ok(
      usagePillPlacement.left >= usagePillPlacement.greetRight - 1 &&
        usagePillPlacement.right <= usagePillPlacement.noteLeft + 1,
      '⚡ Usage pill must sit cleanly right after 📖 X/N and ahead of 🎬 Note',
    );
    assert.ok(
      usagePillPlacement.summary.sessionTurns >= 1,
      'Prior Arena/Revise turns must be tracked in usage summary',
    );
    assert.ok(
      generationRequests.some((r) => r.stream_options?.include_usage === true),
      'NanoGPT streaming requests must include stream_options: { include_usage: true }',
    );

    // 2) Verify non-blind Arena cards display subtle per-card cost chips ($0 Sub vs ~$ PAYG)
    await page.evaluate(() => {
      const st = window.SillyTavernNanoArena.getState();
      st.settings.blindMode = false;
      st.settings.samplerSpiceMode = 'off';
      st.settings.arenaSlots = [
        { id: 'cost-s1', modelId: 'deepseek/deepseek-v4-flash', presetName: null },
        { id: 'cost-s2', modelId: 'anthropic/claude-sonnet-4', presetName: null },
      ];
    });
    await page.evaluate(() => window.SillyTavernNanoArena.launchArena(null, { skipUserSubmit: true }));
    await page.waitForSelector('[data-sna-component="arena-drawer"]:not(.sna-hidden)');
    await page.waitForFunction(() => document.querySelectorAll('.sna-arena-card.sna-status-done').length === 2);

    const cardCostChips = await page.evaluate(() =>
      [...document.querySelectorAll('.sna-arena-card [data-sna-cost]')].map((el) => ({
        text: el.textContent,
        hidden: el.classList.contains('sna-hidden'),
      })),
    );
    assert.equal(cardCostChips.length, 2);
    assert.ok(cardCostChips.every((c) => !c.hidden), 'Non-blind finished Arena cards must display cost chips');
    assert.ok(cardCostChips.some((c) => c.text === '$0 Sub'), `Expected Sub card chip '$0 Sub', got ${JSON.stringify(cardCostChips)}`);
    assert.ok(cardCostChips.some((c) => c.text.startsWith('~$0.00')), `Expected PAYG card chip '~$0.00...', got ${JSON.stringify(cardCostChips)}`);
    await page.click('button[data-sna-arena-action="discard"]');
    await page.waitForSelector('[data-sna-component="arena-drawer"]', { state: 'hidden' });

    // 3) Verify single-model reply tracking deduplicates MESSAGE_RECEIVED + CHARACTER_MESSAGE_RENDERED
    const singleReplyCheck = await page.evaluate(async () => {
      const beforeTurns = window.SillyTavernNanoArena.getUsageSummary().sessionTurns;
      const ctx = window.SillyTavern.getContext();
      window.__openaiMod.oai_settings.nanogpt_model = 'anthropic/claude-sonnet-4';
      window.__openaiMod.oai_settings.nanogpt_payg_override = true;
      const newMsg = {
        name: 'Megumin',
        is_user: false,
        is_system: false,
        send_date: '2026-12-30T16:15:00Z',
        mes: 'A crisp single-model PAYG reply from Claude Sonnet 4.',
        swipe_id: 0,
        extra: { model: 'anthropic/claude-sonnet-4', token_count: 180 },
      };
      ctx.chat.push(newMsg);
      ctx.addOneMessage(newMsg);
      const newIdx = ctx.chat.length - 1;
      await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, newIdx);
      await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, newIdx);
      const after = window.SillyTavernNanoArena.getUsageSummary();
      return {
        beforeTurns,
        afterTurns: after.sessionTurns,
        lastKind: after.lastTurn?.kind,
        lastBilled: after.lastTurn?.billedUsd,
        pillText: document.querySelector('[data-sna-role="steer-usage-pill"]')?.textContent || '',
      };
    });
    assert.equal(
      singleReplyCheck.afterTurns,
      singleReplyCheck.beforeTurns + 1,
      'MESSAGE_RECEIVED + CHARACTER_MESSAGE_RENDERED on same reply must count as 1 turn, not 2',
    );
    assert.equal(singleReplyCheck.lastKind, 'chat');
    assert.ok(singleReplyCheck.lastBilled > 0, 'PAYG single-model reply should compute positive billedUsd');
    assert.ok(singleReplyCheck.pillText.includes('~$'), `Expected PAYG pill text, got: ${singleReplyCheck.pillText}`);

    // 4) Open body-level [data-sna-component="usage-sheet"], verify z-index & Gboard focus via pressSequentially,
    //    connect API key, verify localStorage-only isolation & live NanoBar pill update (48.3M + $14.80)!
    await page.click('[data-sna-role="steer-usage-pill"]');
    await page.waitForSelector('[data-sna-component="usage-sheet"]:not(.sna-hidden)');

    const usageSheetMount = await page.evaluate(() => {
      const sheet = document.querySelector('[data-sna-component="usage-sheet"]');
      return {
        parentTag: sheet?.parentElement?.tagName,
        zIndex: Number(getComputedStyle(sheet).zIndex),
        insideChat: Boolean(document.getElementById('chat')?.contains(sheet)),
        insideSheld: Boolean(document.getElementById('sheld')?.contains(sheet)),
      };
    });
    assert.equal(usageSheetMount.parentTag, 'BODY', 'usage-sheet must mount directly on document.body');
    assert.ok(usageSheetMount.zIndex >= 30120, `Expected usage-sheet z-index >= 30120, got ${usageSheetMount.zIndex}`);
    assert.equal(usageSheetMount.insideChat, false);
    assert.equal(usageSheetMount.insideSheld, false);

    const apiKeyInput = page.locator('[data-sna-role="usage-api-key-input"]');
    await apiKeyInput.click();
    await apiKeyInput.pressSequentially('sk-nanogpt-test-key-60m', { delay: 8 });
    const keyFocusCheck = await page.evaluate(() => {
      const inp = document.querySelector('[data-sna-role="usage-api-key-input"]');
      return {
        value: inp?.value || '',
        focused: document.activeElement === inp,
      };
    });
    assert.equal(keyFocusCheck.value, 'sk-nanogpt-test-key-60m', 'API key input must capture all sequential keystrokes');
    assert.equal(keyFocusCheck.focused, true, 'API key input must retain Gboard focus while typing');

    await page.click('[data-sna-role="usage-save-key-btn"]');
    await page.waitForFunction(() => {
      const pill = document.querySelector('[data-sna-role="steer-usage-pill"]');
      return pill && pill.textContent.includes('48.3M') && pill.textContent.includes('$14.80');
    });

    const connectedUsageCheck = await page.evaluate(() => ({
      pillText: document.querySelector('[data-sna-role="steer-usage-pill"]')?.textContent || '',
      storedKey: localStorage.getItem('sna_nanogpt_usage_key_v1'),
      settingsJson: JSON.stringify(window.SillyTavernNanoArena.getState().settings),
      usdBalanceEl: document.querySelector('[data-sna-role="usage-usd-balance"]')?.textContent || '',
      bucketCount: document.querySelectorAll('[data-sna-usage-bucket]').length,
      detailsOpen: document.querySelector('[data-sna-role="usage-key-details"]')?.open,
    }));
    assert.ok(connectedUsageCheck.pillText.includes('48.3M'), `Expected 48.3M in pill, got ${connectedUsageCheck.pillText}`);
    assert.ok(connectedUsageCheck.pillText.includes('$14.80'), `Expected $14.80 in pill, got ${connectedUsageCheck.pillText}`);
    assert.equal(connectedUsageCheck.storedKey, 'sk-nanogpt-test-key-60m');
    assert.equal(
      connectedUsageCheck.settingsJson.includes('sk-nanogpt-test-key-60m'),
      false,
      'API key must NEVER leak into extension_settings',
    );
    assert.equal(connectedUsageCheck.usdBalanceEl, '$14.80');
    assert.equal(connectedUsageCheck.bucketCount, 4, 'All 4 quota buckets should render inside usage-sheet');
    assert.equal(connectedUsageCheck.detailsOpen, false, 'API key <details> should auto-collapse once connected');

    // Escape closes usage-sheet via sharedOverlayDismiss
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-sna-component="usage-sheet"]', { state: 'hidden' });

    // 12j. v2.5.0 Mobile 390x844 NanoGPT Image Studio, Card Art Reference, 4-Model Image Arena & Auto-Illustrate:
    const imgPillPlacement = await page.evaluate(() => {
      const imgEl = document.querySelector('[data-sna-role="steer-image-pill"]');
      const usageEl = document.querySelector('[data-sna-role="steer-usage-pill"]');
      const noteEl = document.querySelector('[data-sna-steer-action="toggle-note"]');
      const ir = imgEl?.getBoundingClientRect();
      const ur = usageEl?.getBoundingClientRect();
      const nr = noteEl?.getBoundingClientRect();
      return {
        exists: Boolean(imgEl),
        text: imgEl?.textContent || '',
        ignoreAttr: imgEl?.getAttribute('data-swipe-ignore'),
        left: ir?.left ?? -1,
        right: ir?.right ?? 9999,
        usageRight: ur?.right ?? 0,
        noteLeft: nr?.left ?? 0,
      };
    });
    assert.equal(imgPillPlacement.exists, true, '🎨 Img pill must render in NanoBar');
    assert.equal(imgPillPlacement.text, '🎨 Img');
    assert.equal(imgPillPlacement.ignoreAttr, 'true', '🎨 Img pill must inherit data-swipe-ignore=true');
    assert.ok(
      imgPillPlacement.left >= imgPillPlacement.usageRight - 1 &&
        imgPillPlacement.right <= imgPillPlacement.noteLeft + 1,
      '🎨 Img pill must sit directly after ⚡ Usage and before 🎬 Note',
    );

    // Tap 🎨 Img -> opens body-mounted [data-sna-component="image-sheet"] (z-index >= 30120)
    await page.click('[data-sna-role="steer-image-pill"]');
    await page.waitForSelector('[data-sna-component="image-sheet"]:not(.sna-hidden)');
    await page.waitForSelector('[data-sna-image-model-card="chroma"]');

    const imgSheetCheck = await page.evaluate(() => {
      const sheet = document.querySelector('[data-sna-component="image-sheet"]');
      const chromaMod = document
        .querySelector('[data-sna-image-model-card="chroma"] [data-sna-role="image-mod-badge"]')
        ?.textContent || '';
      const dalleMod = document
        .querySelector('[data-sna-image-model-card="dall-e-3-hd"] [data-sna-role="image-mod-badge"]')
        ?.textContent || '';
      const pulidRef = document
        .querySelector('[data-sna-image-model-card="wavespeed-ai/flux-pulid"] [data-sna-role="image-ref-badge"]')
        ?.textContent || '';
      const utilityCardCount = document.querySelectorAll('[data-sna-image-model-card="bria/upscale-exact"]').length;
      const refThumbs = [...document.querySelectorAll('[data-sna-role="card-art-strip"] .sna-img-ref-thumb')].map(
        (el) => el.dataset.snaRefUrl,
      );
      const resOptions = [...document.querySelectorAll('[data-sna-role="image-resolution-select"] option')].map(
        (o) => o.value,
      );
      return {
        parentTag: sheet?.parentElement?.tagName,
        zIndex: Number(getComputedStyle(sheet).zIndex),
        insideChat: Boolean(document.getElementById('chat')?.contains(sheet)),
        insideSheld: Boolean(document.getElementById('sheld')?.contains(sheet)),
        chromaMod,
        dalleMod,
        pulidRef,
        utilityCardCount,
        refThumbs,
        resOptions,
      };
    });
    assert.equal(imgSheetCheck.parentTag, 'BODY', 'image-sheet must mount directly on document.body');
    assert.ok(imgSheetCheck.zIndex >= 30120, `Expected image-sheet z-index >= 30120, got ${imgSheetCheck.zIndex}`);
    assert.equal(imgSheetCheck.insideChat, false);
    assert.equal(imgSheetCheck.insideSheld, false);
    assert.ok(imgSheetCheck.chromaMod.includes('🔓 Uncensored'), `Expected 🔓 Uncensored on Chroma, got ${imgSheetCheck.chromaMod}`);
    assert.ok(imgSheetCheck.dalleMod.includes('🔒 Strict'), `Expected 🔒 Strict on DALL-E-3 HD, got ${imgSheetCheck.dalleMod}`);
    assert.ok(imgSheetCheck.pulidRef.includes('📸 Ref'), `Expected 📸 Ref on Flux PuLID, got ${imgSheetCheck.pulidRef}`);
    assert.equal(imgSheetCheck.utilityCardCount, 0, 'Utility upscaler bria/upscale-exact must be hidden');
    assert.equal(imgSheetCheck.refThumbs.length, 2, 'Must discover both character portrait and embedded greeting image');
    assert.ok(imgSheetCheck.refThumbs.some((u) => u.includes('Megumin')));
    assert.ok(imgSheetCheck.refThumbs.some((u) => u.includes('guild-hall.png')));
    assert.ok(imgSheetCheck.resOptions.includes('720*1280'), 'z-image-turbo must populate live *-delimited resolutions');

    // Verify Gboard focus preservation while typing sequentially into [data-sna-role="image-prompt-input"]
    const imgPromptInput = page.locator('[data-sna-role="image-prompt-input"]');
    await imgPromptInput.click();
    await imgPromptInput.pressSequentially('Lantern-lit crimson mage guild hall portrait', { delay: 6 });
    const imgPromptFocus = await page.evaluate(() => {
      const ta = document.querySelector('[data-sna-role="image-prompt-input"]');
      return { value: ta?.value || '', focused: document.activeElement === ta };
    });
    assert.equal(imgPromptFocus.value, 'Lantern-lit crimson mage guild hall portrait');
    assert.equal(imgPromptFocus.focused, true, 'Typing custom image prompt must preserve Gboard focus');

    // Switch to ⚔️ Image Arena, click 🟢 Sub 4-Pack ($0), run 4-model parallel Image Arena!
    const preSdCount = imageGenRequests.length;
    const preDirectCount = directImageRequests.length;
    const preUploadCount = imageUploadRequests.length;
    const preUsageTurns = await page.evaluate(() => window.SillyTavernNanoArena.getUsageSummary().sessionTurns);

    await page.click('[data-sna-component="image-sheet"] button[data-sna-image-action="set-mode"][data-sna-mode="arena"]');
    await page.click('[data-sna-component="image-sheet"] button[data-sna-image-action="apply-sub-pack"]');
    await page.click('[data-sna-component="image-sheet"] button[data-sna-image-action="run-generate"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-sna-component="image-sheet"] .sna-img-status-done').length === 4,
    );

    // 3 pure T2I Sub models hit /api/sd/nanogpt/generate; qwen-image (supportsReferenceImage + local key saved in 12i) hits /api/v1/images with input_references!
    assert.equal(imageGenRequests.length - preSdCount, 3, 'Expected 3 T2I Sub models on /api/sd/nanogpt/generate');
    assert.equal(directImageRequests.length - preDirectCount, 1, 'Expected qwen-image Ref model on /api/v1/images');
    assert.ok(
      Array.isArray(directImageRequests.at(-1)?.input_references) &&
        directImageRequests.at(-1).input_references.length === 1,
      'Direct Ref call must send input_references',
    );
    assert.equal(directImageRequests.at(-1).imageDataUrls, undefined, 'Never mix input_references with imageDataUrls');

    // Verify tap-to-zoom opens zoom overlay, then close zoom and click ✓ Pick on first card -> appends to msg.extra.media!
    await page.click('[data-sna-component="image-sheet"] [data-sna-image-action="zoom-slot"] >> nth=0');
    await page.waitForSelector('[data-sna-role="image-zoom-overlay"]');
    await page.click('[data-sna-image-action="close-zoom"]');
    await page.waitForSelector('[data-sna-role="image-zoom-overlay"]', { state: 'hidden' });

    await page.click('[data-sna-component="image-sheet"] [data-sna-image-action="attach-slot"] >> nth=0');
    await page.waitForFunction(
      () => (window.SillyTavern.getContext().chat.at(-1)?.extra?.media?.length || 0) >= 1,
    );

    const postAttachCheck = await page.evaluate(() => {
      const last = window.SillyTavern.getContext().chat.at(-1);
      const usage = window.SillyTavernNanoArena.getUsageSummary();
      return {
        mediaLen: last?.extra?.media?.length || 0,
        mediaUrl: last?.extra?.media?.[0]?.url || '',
        mediaIndex: last?.extra?.media_index,
        appendCalls: window.__appendMediaCalls.length,
        usageTurns: usage.sessionTurns,
        lastKind: usage.lastTurn?.kind,
      };
    });
    assert.equal(postAttachCheck.mediaLen, 1);
    assert.ok(postAttachCheck.mediaUrl.startsWith('/user/images/'), `Saved URL should be disk path, got ${postAttachCheck.mediaUrl}`);
    assert.equal(postAttachCheck.mediaIndex, 0);
    assert.ok(imageUploadRequests.length > preUploadCount, 'Image should persist via saveBase64AsFile / /api/images/upload');
    assert.ok(postAttachCheck.appendCalls >= 1, 'Native appendMediaToMessage should be invoked');
    assert.ok(postAttachCheck.usageTurns > preUsageTurns, 'Image Arena must update ⚡ usage tracker');
    assert.equal(postAttachCheck.lastKind, 'image');

    // Enable Auto-Illustrate -> verify NanoBar pill switches to `🎨 Auto ●` -> emit new assistant reply -> auto-attaches 1 image!
    await page.click('[data-sna-role="image-auto-toggle"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-sna-component="image-sheet"]', { state: 'hidden' });

    assert.equal(
      await page.textContent('[data-sna-role="steer-image-pill"]'),
      '🎨 Auto ●',
      'NanoBar image pill must show 🎨 Auto ● when Auto-Illustrate is enabled',
    );

    const preAutoSdCount = imageGenRequests.length;
    await page.evaluate(async () => {
      const ctx = window.SillyTavern.getContext();
      const autoReply = {
        name: 'Megumin',
        is_user: false,
        is_system: false,
        send_date: '2026-12-30T16:45:00Z',
        mes: 'Explosion magic shimmered across the sunset horizon as Megumin tipped her hat.',
        swipe_id: 0,
        extra: { model: 'deepseek/deepseek-v4-flash' },
      };
      ctx.chat.push(autoReply);
      ctx.addOneMessage(autoReply);
      const newIdx = ctx.chat.length - 1;
      await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, newIdx);
    });

    await page.waitForFunction(
      () => (window.SillyTavern.getContext().chat.at(-1)?.extra?.media?.length || 0) === 1,
    );
    assert.equal(
      imageGenRequests.length,
      preAutoSdCount + 1,
      'Auto-Illustrate must generate strictly 1 image with activeModelId even when Studio tab was in Arena mode',
    );
    assert.equal(imageGenRequests.at(-1).model, 'z-image-turbo');

    // 13. CRITICAL: Verify ZERO unauthorized custom elements were ever inserted inside #chat OR #sheld!
    const finalDomSafety = await page.evaluate(() => ({
      unauthorizedChatMutations: window.__unauthorizedChatMutations,
      unauthorizedSheldMutations: window.__unauthorizedSheldMutations,
    }));
    assert.deepEqual(
      finalDomSafety.unauthorizedChatMutations,
      [],
      `Detected forbidden DOM mutation inside #chat: ${JSON.stringify(finalDomSafety.unauthorizedChatMutations)}`,
    );
    assert.deepEqual(
      finalDomSafety.unauthorizedSheldMutations,
      [],
      `Detected forbidden DOM mutation inside #sheld: ${JSON.stringify(finalDomSafety.unauthorizedSheldMutations)}`,
    );

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);

    console.log(
      `[Playwright E2E v2.5.0 PASS] Mobile 390x844 smoke test green! ` +
        `v1-v2.5.0 flows verified: slimmed NanoBar (-POV/-Silent, +🎨 Img), Image Studio + 3-tier moderation, ` +
        `Card Art Reference + 4-Model Image Arena + Auto-Illustrate + native gallery swipes, ` +
        `0 unauthorized #chat/#sheld mutations.`,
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
