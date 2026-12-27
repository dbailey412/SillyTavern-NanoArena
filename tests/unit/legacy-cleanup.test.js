import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LEGACY_GG_DISABLED_ID,
  LEGACY_GG_TOAST,
  cleanupLegacyGuidedGenerations,
} from '../../src/legacy-cleanup.js';
import { normalizeSettings } from '../../src/settings.js';

function makeMockDoc(nodes = []) {
  return {
    querySelectorAll() {
      return nodes;
    },
  };
}

test('cleanupLegacyGuidedGenerations discovers, retries delete, disables, hides DOM, and runs once', async () => {
  const calls = [];
  const toasts = [];
  let settingsSaved = 0;

  const ggButton = { id: 'gg_menu_button', style: { display: 'inline-flex' } };
  const ggExtra = { className: 'gg-button', style: { display: 'block' } };
  const doc = makeMockDoc([ggButton, ggExtra]);

  const context = {
    extensionSettings: { disabledExtensions: [] },
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'abc' }),
    saveSettingsDebounced() {
      settingsSaved += 1;
    },
  };
  const settings = normalizeSettings({});

  const mockFetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (url === '/api/extensions/discover') {
      return new Response(
        JSON.stringify([
          { name: 'third-party/SillyTavern-NanoArena', type: 'local' },
          { name: 'third-party/GuidedGenerations-Extension', type: 'local' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === '/api/extensions/delete') {
      const parsed = JSON.parse(init.body);
      // Simulate first call failing with third-party/ prefix, second call succeeding with stripped name
      if (parsed.extensionName === 'third-party/GuidedGenerations-Extension') {
        return new Response('Not found', { status: 404 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const result = await cleanupLegacyGuidedGenerations({
    context,
    settings,
    fetchImpl: mockFetch,
    doc,
    onToast: (m) => toasts.push(m),
  });

  assert.equal(result.found, true);
  assert.equal(result.deleted, true);
  assert.equal(result.deleteAttempts, 2);
  assert.equal(result.hiddenCount, 2);
  assert.equal(ggButton.style.display, 'none');
  assert.equal(ggExtra.style.display, 'none');
  assert.deepEqual(context.extensionSettings.disabledExtensions, [LEGACY_GG_DISABLED_ID]);
  assert.equal(settings.guidedGenerationsRemoved, true);
  assert.deepEqual(toasts, [LEGACY_GG_TOAST]);
  assert.ok(settingsSaved >= 1);

  // Verify retry body stripped third-party/ prefix
  assert.equal(calls[1].body.extensionName, 'third-party/GuidedGenerations-Extension');
  assert.equal(calls[2].body.extensionName, 'GuidedGenerations-Extension');

  // Second run without force is skipped (one-time flag)
  const second = await cleanupLegacyGuidedGenerations({
    context,
    settings,
    fetchImpl: mockFetch,
    doc,
  });
  assert.equal(second.skipped, true);
  assert.equal(calls.length, 3);
});

test('cleanupLegacyGuidedGenerations quietly sets flag when extension is absent, and supports force: true', async () => {
  const toasts = [];
  let discoverCalls = 0;
  const context = {
    extensionSettings: {},
    saveSettingsDebounced() {},
  };
  const settings = normalizeSettings({});

  const mockFetch = async (url) => {
    if (url === '/api/extensions/discover') {
      discoverCalls += 1;
      return new Response(JSON.stringify([{ name: 'third-party/SillyTavern-NanoArena', type: 'local' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const first = await cleanupLegacyGuidedGenerations({
    context,
    settings,
    fetchImpl: mockFetch,
    doc: makeMockDoc([]),
    onToast: (m) => toasts.push(m),
  });

  assert.equal(first.found, false);
  assert.equal(settings.guidedGenerationsRemoved, true);
  assert.equal(toasts.length, 0, 'No spam toast when extension is absent');
  assert.equal(discoverCalls, 1);

  // Manual force: true still queries discover
  const forced = await cleanupLegacyGuidedGenerations({
    context,
    settings,
    fetchImpl: mockFetch,
    doc: makeMockDoc([]),
    force: true,
  });
  assert.equal(forced.skipped, false);
  assert.equal(discoverCalls, 2);
});
