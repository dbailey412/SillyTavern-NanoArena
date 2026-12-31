import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyImageModerationTier,
  detectReferenceCapability,
  fetchNanoGptImageCatalog,
  formatImagePriceBadge,
  isUtilityNonGenImageModel,
  parseModelResolutions,
  parseResolutionOption,
  recordImageFilterHit,
  snapResolutionForModel,
  trimPromptToModelLimit,
} from '../../src/image-catalog.js';
import { normalizeSettings } from '../../src/settings.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
}

const SAMPLE_SUB_IMAGE_MODELS = {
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
      description: 'Uncensored text-to-image model with square, portrait, and landscape resolutions.',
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

const SAMPLE_ALL_IMAGE_MODELS = {
  data: [
    ...SAMPLE_SUB_IMAGE_MODELS.data,
    {
      id: 'bria/upscale-exact',
      name: 'Bria Upscale Exact',
      owned_by: 'bria',
      architecture: { modality: 'image->image', input_modalities: ['image'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: true, nsfw: false },
      pricing: { per_image: {}, starting_at: 0.08 },
      supported_parameters: {
        prompt_length: { status: 'not_applicable' },
        resolutions: ['scale'],
      },
      tags: ['image-to-image', 'upscale'],
    },
    {
      id: 'bria/rmbg-2.0',
      name: 'Bria Remove Background',
      owned_by: 'bria',
      architecture: { modality: 'image->image', input_modalities: ['image'], output_modalities: ['image'] },
      tags: ['background-removal'],
    },
    {
      id: 'qwen-image-3-uncensored',
      name: 'Qwen Image 3 Uncensored',
      owned_by: 'qwen',
      architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: false, nsfw: true },
      pricing: { per_image: { '1k': 0.012, '2k': 0.024 } },
      supported_parameters: { resolutions: ['1k', '2k'] },
      tags: ['text-to-image', 'nsfw'],
    },
    {
      id: 'flux-2-dev',
      name: 'Flux 2 Dev',
      owned_by: 'flux',
      architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: false, nsfw: false },
      pricing: { per_image: { '1024*1024': 0.0085 } },
      supported_parameters: { resolutions: ['1024*1024'] },
      tags: ['text-to-image'],
    },
    {
      id: 'wavespeed-ai/flux-pulid',
      name: 'Flux PuLID',
      owned_by: 'wavespeed',
      architecture: { modality: 'text+image->image', input_modalities: ['text', 'image'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: true, nsfw: false },
      pricing: { per_image: { '1024*1024': 0.03 } },
      supported_parameters: { resolutions: ['1024*1024'], max_input_images: 1 },
      tags: ['image-to-image', 'portrait', 'identity', 'flux'],
    },
    {
      id: 'ideogram-ai/ideogram-character',
      name: 'Ideogram Character',
      owned_by: 'ideogram',
      architecture: { modality: 'text+image->image', input_modalities: ['text', 'image'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: true, nsfw: false },
      pricing: { per_image: { auto: 0.15 } },
      supported_parameters: { resolutions: ['auto'], max_input_images: 6 },
      tags: ['image-to-image', 'character', 'ideogram'],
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
    {
      id: 'ideogram/v4/fast',
      name: 'Ideogram V4 Fast',
      owned_by: 'ideogram',
      architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
      capabilities: { image_generation: true, image_to_image: false, nsfw: false },
      pricing: { per_image: { auto: 0.04 } },
      supported_parameters: { resolutions: ['auto'] },
    },
  ],
};

test('v2.5.0 settings defaults hide Silent Send pill, show Image pill, and preserve 1st POV', () => {
  const settings = normalizeSettings({});
  assert.equal(settings.expandPov, '1st');
  assert.equal(settings.showSilentSendPill, false);
  assert.equal(settings.showImagePill, true);
  assert.equal(settings.imageStudio.mode, 'single');
  assert.equal(settings.imageStudio.activeModelId, 'z-image-turbo');
  assert.deepEqual(settings.imageStudio.arenaModelIds, ['z-image-turbo', 'chroma', 'hidream', 'qwen-image']);
  assert.equal(settings.imageStudio.useCardArtReference, true);
});

test('isUtilityNonGenImageModel hides upscalers/rmbg/segmenters while keeping T2I and creative Ref models', () => {
  assert.equal(isUtilityNonGenImageModel(SAMPLE_ALL_IMAGE_MODELS.data.find((m) => m.id === 'bria/upscale-exact')), true);
  assert.equal(isUtilityNonGenImageModel(SAMPLE_ALL_IMAGE_MODELS.data.find((m) => m.id === 'bria/rmbg-2.0')), true);
  assert.equal(isUtilityNonGenImageModel({ id: 'fal/sam-3', name: 'SAM 3' }), true);
  assert.equal(isUtilityNonGenImageModel({ id: 'depth-pro', name: 'Depth Pro' }), true);

  assert.equal(isUtilityNonGenImageModel(SAMPLE_SUB_IMAGE_MODELS.data[0]), false); // z-image-turbo
  assert.equal(isUtilityNonGenImageModel(SAMPLE_SUB_IMAGE_MODELS.data[1]), false); // chroma
  assert.equal(
    isUtilityNonGenImageModel(SAMPLE_ALL_IMAGE_MODELS.data.find((m) => m.id === 'wavespeed-ai/flux-pulid')),
    false,
  );
  assert.equal(
    isUtilityNonGenImageModel(SAMPLE_ALL_IMAGE_MODELS.data.find((m) => m.id === 'ideogram-ai/ideogram-character')),
    false,
  );
});

test('classifyImageModerationTier separates Uncensored, Permissive, Strict and learned Filtered once', () => {
  const storage = createMemoryStorage();
  const byId = new Map(SAMPLE_ALL_IMAGE_MODELS.data.map((m) => [m.id, m]));

  assert.equal(classifyImageModerationTier(byId.get('chroma')).tier, 'uncensored');
  assert.equal(classifyImageModerationTier(byId.get('qwen-image-3-uncensored')).tier, 'uncensored');
  assert.equal(classifyImageModerationTier(byId.get('z-image-turbo')).tier, 'permissive');
  assert.equal(classifyImageModerationTier(byId.get('hidream')).tier, 'permissive');
  assert.equal(classifyImageModerationTier(byId.get('flux-2-dev')).tier, 'permissive');
  assert.equal(classifyImageModerationTier(byId.get('dall-e-3-hd')).tier, 'strict');
  assert.equal(classifyImageModerationTier(byId.get('ideogram/v4/fast')).tier, 'strict');
  assert.equal(classifyImageModerationTier(byId.get('ideogram-ai/ideogram-character')).tier, 'strict');

  recordImageFilterHit('hidream', storage, 'HTTP 422 safety filter');
  const learnedHits = JSON.parse(storage.getItem('sna_image_filter_hits_v1'));
  const learnedMod = classifyImageModerationTier(byId.get('hidream'), learnedHits);
  assert.equal(learnedMod.tier, 'permissive');
  assert.equal(learnedMod.filteredOnce, true);
  assert.ok(learnedMod.badgeLabel.includes('⚠️ Filtered once'));
});

test('detectReferenceCapability tags creative Ref models and flags reference-required models', () => {
  const byId = new Map(SAMPLE_ALL_IMAGE_MODELS.data.map((m) => [m.id, m]));
  assert.deepEqual(detectReferenceCapability(byId.get('z-image-turbo')), {
    supportsReferenceImage: false,
    requiresReferenceImage: false,
  });
  assert.deepEqual(detectReferenceCapability(byId.get('wavespeed-ai/flux-pulid')), {
    supportsReferenceImage: true,
    requiresReferenceImage: true,
  });
  assert.deepEqual(detectReferenceCapability(byId.get('ideogram-ai/ideogram-character')), {
    supportsReferenceImage: true,
    requiresReferenceImage: true,
  });
  assert.deepEqual(detectReferenceCapability(byId.get('qwen-image')), {
    supportsReferenceImage: true,
    requiresReferenceImage: false,
  });
});

test('Resolution parsing (*, x, auto, 1k), per-size pricing, orientation snapping & prompt limit trimming', async () => {
  const storage = createMemoryStorage();
  const mockFetch = async (url) => {
    const body = url.includes('subscription') ? SAMPLE_SUB_IMAGE_MODELS : SAMPLE_ALL_IMAGE_MODELS;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const res = await fetchNanoGptImageCatalog({ fetchImpl: mockFetch, storage });
  assert.equal(res.fromCache, false);
  const byId = new Map(res.models.map((m) => [m.id, m]));

  // Utility models must be excluded
  assert.equal(byId.has('bria/upscale-exact'), false);
  assert.equal(byId.has('bria/rmbg-2.0'), false);
  // Sub vs PAYG tiers & pricing badges
  assert.equal(byId.get('z-image-turbo').tier, 'sub');
  assert.equal(formatImagePriceBadge(0.0119, 'sub').label, '🟢 SUB · $0');
  assert.equal(formatImagePriceBadge(0.0085, 'payg').tone, 'payg');
  assert.equal(formatImagePriceBadge(0.204, 'payg').tone, 'expensive');

  // Parse delimiter variants: `*`, `x`, `auto`, `1k`
  const starOpt = parseResolutionOption('1024*1536', byId.get('z-image-turbo').pricing);
  assert.equal(starOpt.width, 1024);
  assert.equal(starOpt.height, 1536);
  assert.equal(starOpt.wireValue, '1024*1536');
  assert.equal(starOpt.orientation, 'portrait');
  assert.equal(starOpt.priceUsd, 0.0119);

  const autoOpt = parseResolutionOption('auto', byId.get('ideogram-ai/ideogram-character').pricing);
  assert.equal(autoOpt.width, 1024);
  assert.equal(autoOpt.height, 1024);
  assert.equal(autoOpt.wireValue, 'auto');
  assert.equal(autoOpt.priceUsd, 0.15);

  const oneKOpt = parseResolutionOption('1k', byId.get('qwen-image-3-uncensored').pricing);
  assert.equal(oneKOpt.width, 1024);
  assert.equal(oneKOpt.height, 1024);
  assert.equal(oneKOpt.wireValue, '1k');
  assert.equal(oneKOpt.priceUsd, 0.012);

  // Per-size pricing on DALL-E-3 HD (1024x1024 = $0.136 vs 1024x1792 = $0.204)
  const dallePortrait = snapResolutionForModel(byId.get('dall-e-3-hd'), {
    preferredOrientation: 'portrait',
  });
  assert.equal(dallePortrait.wireValue, '1024x1792');
  assert.equal(dallePortrait.priceUsd, 0.204);

  // Heterogeneous Arena orientation snapping
  const zPortrait = snapResolutionForModel(byId.get('z-image-turbo'), {
    preferredOrientation: 'portrait',
  });
  assert.equal(zPortrait.orientation, 'portrait');
  assert.ok(zPortrait.wireValue.includes('*'), 'z-image-turbo preserves * delimiter');

  const chromaPortrait = snapResolutionForModel(byId.get('chroma'), {
    preferredOrientation: 'portrait',
  });
  assert.equal(chromaPortrait.orientation, 'portrait');
  assert.ok(chromaPortrait.wireValue.includes('x'), 'chroma preserves x delimiter');

  // Square-only model falls back cleanly when Portrait is requested
  const pulidFallback = snapResolutionForModel(byId.get('wavespeed-ai/flux-pulid'), {
    preferredOrientation: 'portrait',
  });
  assert.equal(pulidFallback.wireValue, '1024*1024');
  assert.equal(pulidFallback.width, 1024);

  // Cache hit on second call
  const cachedRes = await fetchNanoGptImageCatalog({ fetchImpl: mockFetch, storage });
  assert.equal(cachedRes.fromCache, true);
  assert.equal(cachedRes.models.length, res.models.length);

  // Prompt trimming on clause boundary to max_prompt_characters (1200 on z-image-turbo)
  const longPrompt = Array.from({ length: 40 }, (_, i) => `Detailed atmospheric visual clause number ${i + 1}, dramatic lantern lighting`).join('. ');
  assert.ok(longPrompt.length > 1500);
  const trimmed = trimPromptToModelLimit(longPrompt, byId.get('z-image-turbo'));
  assert.ok(trimmed.length <= 1200, `Expected <= 1200 chars, got ${trimmed.length}`);
  assert.ok(trimmed.length >= 800, 'Should trim near boundary without over-truncating');
  assert.ok(!trimmed.endsWith(','), 'Should not end with dangling comma');

  // Empty resolutions fallback
  const emptyRes = parseModelResolutions({ id: 'custom-minimal' });
  assert.equal(emptyRes.length, 1);
  assert.equal(emptyRes[0].wireValue, '1024x1024');
});

import {
  attachGeneratedImagesToChatMessage,
  buildImageScenePrompt,
  createAutoIllustrateCoordinator,
  discoverCharacterReferenceImages,
  extractOrGetCachedCardVisualSheet,
  generateSingleNanoGptImage,
  runParallelImageArena,
} from '../../src/image-runner.js';
import { createUsageTracker } from '../../src/usage-tracker.js';

test('discoverCharacterReferenceImages extracts portrait + Markdown & HTML images across greetings/description', () => {
  const ctx = {
    characterId: 0,
    name2: 'Megumin',
    getCharacterAvatar: () => '/characters/Megumin%231.png',
    characters: [
      {
        name: 'Megumin',
        avatar: 'Megumin#1.png',
        first_mes: 'Welcome! ![Guild Hall](https://cdn.example.com/guild.webp) and <img src="/user/images/hat.png" alt="Wizard Hat">',
        description: 'Crimson demon mage. ![Staff](https://cdn.example.com/staff.png) ![Dup](https://cdn.example.com/guild.webp)',
        data: {
          alternate_greetings: [
            'Scene 2 <img src="https://cdn.example.com/courtyard.jpg" alt="Courtyard">',
            'Unsafe <img src="javascript:alert(1)">',
          ],
        },
      },
    ],
  };

  const found = discoverCharacterReferenceImages(ctx);
  assert.equal(found.length, 5);
  assert.equal(found[0].isAvatar, true);
  assert.equal(found[0].url, '/characters/Megumin%231.png');
  assert.equal(found[1].url, 'https://cdn.example.com/guild.webp');
  assert.equal(found[1].label, 'Guild Hall');
  assert.equal(found[2].url, '/user/images/hat.png');
  assert.equal(found[2].label, 'Wizard Hat');
  assert.equal(found[3].url, 'https://cdn.example.com/courtyard.jpg');
  assert.equal(found[4].url, 'https://cdn.example.com/staff.png');
});

test('extractOrGetCachedCardVisualSheet calls $0 Sub Vision once, caches LRU, and falls back when absent', async () => {
  const storage = createMemoryStorage();
  const visionCalls = [];
  const ctx = {
    characterId: 0,
    name2: 'Megumin',
    characters: [
      {
        name: 'Megumin',
        avatar: 'Megumin.png',
        description: 'Short dark hair, crimson eyes, crimson cloak, pointed wizard hat.',
      },
    ],
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
  };

  const catalogModels = [
    {
      id: 'minimax/minimax-m3.1-flash',
      tier: 'sub',
      capabilities: { vision: true },
      architecture: { input_modalities: ['text', 'image'] },
    },
    {
      id: 'anthropic/claude-sonnet-4',
      tier: 'payg',
      capabilities: { vision: true },
      architecture: { input_modalities: ['text', 'image'] },
    },
  ];

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    visionCalls.push(body);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                'Anime cel-shaded art style, young crimson-eyed mage, short bob dark brown hair, oversized pointed black witch hat, crimson cloak with gold trim.',
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const first = await extractOrGetCachedCardVisualSheet({
    context: ctx,
    refImageUrl: 'https://cdn.example.com/megumin.png',
    catalogModels,
    storage,
    fetchImpl: mockFetch,
  });
  assert.equal(first.usedVision, true);
  assert.equal(first.fromCache, false);
  assert.equal(visionCalls.length, 1);
  assert.equal(visionCalls[0].model, 'minimax/minimax-m3.1-flash');
  assert.equal(visionCalls[0].nanogpt_payg_override, false);

  // Second call hits cache with zero extra network calls
  const second = await extractOrGetCachedCardVisualSheet({
    context: ctx,
    refImageUrl: 'https://cdn.example.com/megumin.png',
    catalogModels,
    storage,
    fetchImpl: mockFetch,
  });
  assert.equal(second.fromCache, true);
  assert.equal(visionCalls.length, 1);
  assert.equal(second.sheetText, first.sheetText);

  // When NO Sub Vision model exists, falls back to char.description (never calling PAYG Claude!)
  const fallbackRes = await extractOrGetCachedCardVisualSheet({
    context: ctx,
    refImageUrl: 'https://cdn.example.com/other.png',
    catalogModels: [catalogModels[1]], // PAYG only
    storage,
    fetchImpl: mockFetch,
  });
  assert.equal(fallbackRes.usedVision, false);
  assert.ok(fallbackRes.sheetText.includes('crimson cloak'));
  assert.equal(visionCalls.length, 1, 'Must never call a PAYG vision model');
});

test('buildImageScenePrompt uses $0 Sub Helper and falls back deterministically on failure', async () => {
  const ctx = {
    characterId: 0,
    name1: 'Dan',
    name2: 'Megumin',
    characters: [{ name: 'Megumin', description: 'Crimson mage with tall staff.' }],
    chat: [
      { is_user: false, is_system: false, name: 'Megumin', mes: 'She raised her staff toward the stormy twilight sky.' },
    ],
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
  };

  const helperCalls = [];
  const okFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    helperCalls.push(body);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'Crimson mage raising an ornate wooden staff against purple storm clouds, dramatic rim lighting.' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const drafted = await buildImageScenePrompt({
    context: ctx,
    stylePreset: 'anime',
    cardVisualSheet: 'crimson eyes, pointed hat',
    fetchImpl: okFetch,
  });
  assert.equal(drafted.usedHelper, true);
  assert.equal(helperCalls[0].nanogpt_payg_override, false);
  assert.ok(drafted.prompt.includes('ornate wooden staff'));

  // Failure falls back deterministically with zero PAYG escalation
  const failFetch = async () => new Response('Server error', { status: 500 });
  const fallback = await buildImageScenePrompt({
    context: ctx,
    stylePreset: 'dark_fantasy',
    cardVisualSheet: 'crimson eyes, pointed hat',
    fetchImpl: failFetch,
  });
  assert.equal(fallback.usedHelper, false);
  assert.ok(fallback.prompt.includes('crimson eyes, pointed hat'));
  assert.ok(fallback.prompt.includes('stormy twilight sky'));
  assert.ok(fallback.prompt.includes('dark fantasy'));
});

test('Mixed 4-model Image Arena routes T2I Sub models to /api/sd/nanogpt/generate and [📸 Ref] models to /api/v1/images with input_references + moderation learning', async () => {
  const storage = createMemoryStorage();
  const catRes = await fetchNanoGptImageCatalog({
    fetchImpl: async (url) =>
      new Response(JSON.stringify(url.includes('subscription') ? SAMPLE_SUB_IMAGE_MODELS : SAMPLE_ALL_IMAGE_MODELS), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    storage,
  });
  const imageCatalogMap = new Map(catRes.models.map((m) => [m.id, m]));

  const capturedCalls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    capturedCalls.push({ url, body });

    if (body.model === 'ideogram-ai/ideogram-character') {
      return new Response(
        JSON.stringify({ error: { message: 'Prompt rejected by safety policy moderation filter.' } }),
        { status: 422, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url === 'https://nano-gpt.com/api/v1/images') {
      return new Response(
        JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(
      JSON.stringify({ image: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const runState = await runParallelImageArena({
    modelIds: ['z-image-turbo', 'chroma', 'wavespeed-ai/flux-pulid', 'ideogram-ai/ideogram-character'],
    imageCatalogMap,
    prompt: 'Megumin standing in a lantern-lit tavern, anime cel shading.',
    preferredOrientation: 'portrait',
    useCardArtReference: true,
    refImageUrl: 'https://cdn.example.com/megumin.png',
    usageApiKey: 'sk-test-local-key',
    storage,
    fetchImpl: mockFetch,
  });

  assert.equal(runState.slots.length, 4);
  const byModel = new Map(capturedCalls.map((c) => [c.body.model, c]));

  // Pure text-to-image Sub models go to /api/sd/nanogpt/generate with snapped portrait dimensions
  assert.equal(byModel.get('z-image-turbo').url, '/api/sd/nanogpt/generate');
  assert.equal(byModel.get('z-image-turbo').body.num_steps, 9);
  assert.equal(byModel.get('z-image-turbo').body.scale, 1);
  assert.ok(byModel.get('z-image-turbo').body.height > byModel.get('z-image-turbo').body.width);

  assert.equal(byModel.get('chroma').url, '/api/sd/nanogpt/generate');
  assert.ok(byModel.get('chroma').body.height > byModel.get('chroma').body.width);

  // [📸 Ref] models go to POST https://nano-gpt.com/api/v1/images with input_references ONLY (no imageDataUrls!)
  const pulidCall = byModel.get('wavespeed-ai/flux-pulid');
  assert.equal(pulidCall.url, 'https://nano-gpt.com/api/v1/images');
  assert.deepEqual(pulidCall.body.input_references, ['https://cdn.example.com/megumin.png']);
  assert.equal(pulidCall.body.imageDataUrls, undefined, 'Never mix input_references with imageDataUrls');
  assert.equal(pulidCall.body.size, '1024*1024');

  // Ideogram 422 moderation refusal learns `⚠️ Filtered once` in storage!
  const ideoSlot = runState.slots.find((s) => s.modelId === 'ideogram-ai/ideogram-character');
  assert.equal(ideoSlot.status, 'error');
  assert.equal(ideoSlot.isModerationRefusal, true);
  const hits = JSON.parse(storage.getItem('sna_image_filter_hits_v1'));
  assert.equal(hits['ideogram-ai/ideogram-character'].count, 1);

  // Billing verification: Sub models billed $0 with positive subSavedUsd; PAYG flux-pulid billed $0.03
  const zSlot = runState.slots.find((s) => s.modelId === 'z-image-turbo');
  assert.equal(zSlot.result.billedUsd, 0);
  assert.equal(zSlot.result.subSavedUsd, 0.0119);
  const pulidSlot = runState.slots.find((s) => s.modelId === 'wavespeed-ai/flux-pulid');
  assert.equal(pulidSlot.result.billedUsd, 0.03);
  assert.equal(pulidSlot.result.usedDirectReference, true);
});

test('attachGeneratedImagesToChatMessage persists via saveBase64AsFile / /api/images/upload and appends extra.media swipes without overwriting prior media', async () => {
  let savedChatCount = 0;
  const appendedCalls = [];
  const uploadedPayloads = [];
  const ctx = {
    chatId: 'chat-img-1',
    name2: 'Megumin',
    chat: [
      {
        name: 'Megumin',
        is_user: false,
        is_system: false,
        mes: 'A quiet lantern-lit evening.',
        extra: {
          media: [{ url: '/user/images/existing_0.png', type: 'image', title: 'Prior Art' }],
          media_index: 0,
        },
      },
    ],
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    async saveChat() {
      savedChatCount += 1;
    },
  };

  // Path 1: saveBase64AsFile
  const res1 = await attachGeneratedImagesToChatMessage({
    images: [
      {
        modelId: 'z-image-turbo',
        modelName: 'Z Image Turbo',
        format: 'png',
        base64Data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        promptUsed: 'Lantern tavern portrait',
      },
    ],
    context: ctx,
    targetChatId: 'chat-img-1',
    saveBase64Impl: async (_b64, sub, name, fmt) => `/user/images/${sub}/${name}.${fmt}`,
    appendMediaImpl: (msg) => appendedCalls.push(msg.extra.media.length),
  });
  assert.equal(res1.attachedCount, 1);
  assert.equal(ctx.chat[0].extra.media.length, 2, 'Must append without overwriting prior media swipe');
  assert.equal(ctx.chat[0].extra.media[0].url, '/user/images/existing_0.png');
  assert.ok(ctx.chat[0].extra.media[1].url.startsWith('/user/images/Megumin/'));
  assert.equal(ctx.chat[0].extra.media_index, 1);
  assert.equal(savedChatCount, 1);
  assert.deepEqual(appendedCalls, [2]);

  // Path 2: fallback to POST /api/images/upload
  const res2 = await attachGeneratedImagesToChatMessage({
    images: [
      {
        modelId: 'chroma',
        modelName: 'Chroma',
        format: 'png',
        base64Data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        promptUsed: 'Chroma scene',
      },
    ],
    context: ctx,
    targetChatId: 'chat-img-1',
    saveBase64Impl: async () => {
      throw new Error('unavailable');
    },
    fetchImpl: async (url, init) => {
      uploadedPayloads.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ path: '/user/images/Megumin/chroma_uploaded.png' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    appendMediaImpl: (msg) => appendedCalls.push(msg.extra.media.length),
  });
  assert.equal(res2.attachedCount, 1);
  assert.equal(uploadedPayloads[0].url, '/api/images/upload');
  assert.equal(ctx.chat[0].extra.media.length, 3);
  assert.equal(ctx.chat[0].extra.media[2].url, '/user/images/Megumin/chroma_uploaded.png');
  assert.equal(ctx.chat[0].extra.media_index, 2);

  // Cross-chat guard refuses to attach if active chat changed!
  await assert.rejects(
    () =>
      attachGeneratedImagesToChatMessage({
        images: [{ modelId: 'chroma', base64Data: 'iVBOR', format: 'png' }],
        context: { ...ctx, chatId: 'chat-other-2' },
        targetChatId: 'chat-img-1',
      }),
    /Active chat changed/,
  );
});

test('usageTracker.recordImageGeneration tracks Sub $0 savings and PAYG image costs cleanly', () => {
  const tracker = createUsageTracker({ storage: createMemoryStorage() });

  const subTurn = tracker.recordImageGeneration({
    models: ['z-image-turbo', 'chroma', 'hidream', 'qwen-image'],
    imageCount: 4,
    billedUsd: 0,
    paygEquivalentUsd: 0.0727,
    subSavedUsd: 0.0727,
    isArena: true,
  });
  assert.equal(subTurn.kind, 'image');
  assert.equal(subTurn.isArena, true);
  assert.equal(subTurn.billedUsd, 0);
  assert.equal(subTurn.subSavedUsd, 0.0727);
  assert.equal(tracker.getSummary().pillLabel, '⚡ $0 Sub');

  const paygTurn = tracker.recordImageGeneration({
    models: ['dall-e-3-hd'],
    imageCount: 1,
    billedUsd: 0.204,
    paygEquivalentUsd: 0.204,
    subSavedUsd: 0,
    isArena: false,
  });
  assert.equal(paygTurn.billingMode, 'payg');
  const summary = tracker.getSummary();
  assert.equal(summary.sessionTurns, 2);
  assert.ok(Math.abs(summary.sessionBilledUsd - 0.204) < 1e-6);
  assert.ok(Math.abs(summary.sessionSubSavedUsd - 0.0727) < 1e-6);
  assert.equal(summary.recentTurns[0].kind, 'image');
  assert.ok(summary.pillLabel.includes('$0.204'));
});

test('Auto-Illustrate skips greeting_chapter & uncommitted Text Arena, enforces PAYG confirm, pauses on dailyImages=0, and fires once on commit', async () => {
  const storage = createMemoryStorage();
  const toasts = [];
  let dailyRemaining = 5;
  const fakeUsageTracker = {
    getApiKey: () => '',
    getSummary: () => ({
      account: {
        buckets: [{ key: 'dailyImages', remaining: dailyRemaining, limit: 100, degraded: false }],
      },
    }),
    recordImageGenerationCalls: [],
    recordImageGeneration(args) {
      this.recordImageGenerationCalls.push(args);
    },
    refreshAccountUsage: async () => ({ skipped: true }),
  };

  const imageCatalogMap = new Map([
    [
      'z-image-turbo',
      {
        id: 'z-image-turbo',
        name: 'Z Image Turbo',
        tier: 'sub',
        resolutions: [{ wireValue: '720*1280', width: 720, height: 1280, orientation: 'portrait', priceUsd: 0.0119 }],
      },
    ],
    [
      'dall-e-3-hd',
      {
        id: 'dall-e-3-hd',
        name: 'DALL-E-3 HD',
        tier: 'payg',
        resolutions: [{ wireValue: '1024x1792', width: 1024, height: 1792, orientation: 'portrait', priceUsd: 0.204 }],
      },
    ],
  ]);

  const ctx = {
    chatId: 'auto-chat-1',
    name1: 'Dan',
    name2: 'Megumin',
    characters: [{ name: 'Megumin', description: 'Crimson mage.' }],
    chat: [{ name: 'Megumin', is_user: false, is_system: false, mes: 'Initial greeting', swipe_id: 0 }],
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    saveChat: async () => {},
  };

  const mainState = {
    context: ctx,
    settings: normalizeSettings({}),
    catalogModels: [],
    openaiMod: null,
    activeArenaRun: null,
  };

  const sdCalls = [];
  const mockFetch = async (url, init) => {
    if (url === '/api/sd/nanogpt/generate') {
      sdCalls.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ image: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('helper unavailable', { status: 500 });
  };

  const autoCtrl = createAutoIllustrateCoordinator({
    getState: () => mainState,
    getImageState: () => ({ imageCatalogMap, selectedRefImageUrl: '' }),
    usageTracker: fakeUsageTracker,
    onToast: (m) => toasts.push(m),
    fetchImpl: mockFetch,
    storage,
    saveBase64Impl: async (_b, _s, name, fmt) => `/user/images/${name}.${fmt}`,
    appendMediaImpl: () => {},
  });

  // PAYG model requires confirmation
  mainState.settings.imageStudio.activeModelId = 'dall-e-3-hd';
  const deniedPayg = autoCtrl.setEnabled(true, { confirmFn: () => false });
  assert.equal(deniedPayg.enabled, false);
  assert.equal(deniedPayg.reason, 'payg_confirmation_required');

  // Switch back to Sub model -> enables cleanly
  mainState.settings.imageStudio.activeModelId = 'z-image-turbo';
  const enabledRes = autoCtrl.setEnabled(true);
  assert.equal(enabledRes.enabled, true);

  // 1) Must skip greeting_chapter!
  ctx.chat.push({
    name: 'Megumin',
    is_user: false,
    is_system: false,
    mes: 'Scene 2 greeting',
    swipe_id: 0,
    extra: { api: 'greeting_chapter' },
  });
  const greetRes = await autoCtrl.maybeIllustrateMessage({ messageIndex: 1, source: 'single' });
  assert.equal(greetRes.skipped, true);
  assert.equal(greetRes.reason, 'greeting_chapter');

  // 2) Must skip single-message event while Text Arena is uncommitted!
  mainState.activeArenaRun = { id: 'arena-1' };
  ctx.chat.push({
    name: 'Megumin',
    is_user: false,
    is_system: false,
    mes: 'Arena winner reply',
    swipe_id: 0,
    extra: { arena: true },
  });
  const blockedArena = await autoCtrl.maybeIllustrateMessage({ messageIndex: 2, source: 'single' });
  assert.equal(blockedArena.skipped, true);
  assert.equal(blockedArena.reason, 'uncommitted_text_arena');

  // 3) Once Text Arena commits, fires ONCE with activeModelId (even if studio tab is in arena mode!)
  mainState.activeArenaRun = null;
  mainState.settings.imageStudio.mode = 'arena';
  const commitRes = await autoCtrl.maybeIllustrateMessage({ messageIndex: 2, source: 'arena_commit' });
  assert.equal(commitRes.skipped, false);
  assert.equal(sdCalls.length, 1);
  assert.equal(sdCalls[0].model, 'z-image-turbo');
  assert.equal(ctx.chat[2].extra.media.length, 1);
  assert.equal(fakeUsageTracker.recordImageGenerationCalls.length, 1);

  // 4) Duplicate event for same messageIndex + swipe_id is ignored
  const dupRes = await autoCtrl.maybeIllustrateMessage({ messageIndex: 2, source: 'arena_commit' });
  assert.equal(dupRes.skipped, true);
  assert.equal(dupRes.reason, 'duplicate');

  // 5) Exhausted dailyImages === 0 automatically pauses Auto to protect PAYG balance!
  dailyRemaining = 0;
  ctx.chat.push({
    name: 'Megumin',
    is_user: false,
    is_system: false,
    mes: 'Another fresh reply after daily limit hit',
    swipe_id: 0,
  });
  const pausedRes = await autoCtrl.maybeIllustrateMessage({ messageIndex: 3, source: 'single' });
  assert.equal(pausedRes.skipped, true);
  assert.equal(pausedRes.reason, 'daily_images_exhausted');
  assert.equal(autoCtrl.isEnabled(), false, 'Auto-Illustrate must pause when dailyImages hits 0');
  assert.ok(toasts.some((t) => t.includes('Daily Sub images exhausted')));
});

test('HTTP 501 on /api/sd/nanogpt/generate falls back to NanoGPT direct OpenAI images endpoint when local key is saved', async () => {
  const calls = [];
  const storeMap = new Map();
  const storage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  };
  const fakeFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body, headers: init.headers || {} });
    if (String(url) === '/api/sd/nanogpt/generate') {
      return new Response(
        JSON.stringify({ error: 'Cloud provider endpoints are not implemented in this build.' }),
        { status: 501, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (String(url) === 'https://nano-gpt.com/api/v1/images/generations') {
      return new Response(
        JSON.stringify({ data: [{ b64_json: 'RkFMTEJBQ0tfUE5H' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // 1) With local NanoGPT key saved: transparently falls back to /api/v1/images/generations
  const res = await generateSingleNanoGptImage({
    modelId: 'z-image-turbo',
    modelMeta: { id: 'z-image-turbo', name: 'Z Image Turbo', tier: 'sub', minPaygUsd: 0.0119 },
    prompt: 'Moonlit tavern courtyard',
    negativePrompt: 'blurry',
    resolutionSpec: { width: 720, height: 1280, wireValue: '720*1280', priceUsd: 0.0119 },
    usageApiKey: 'sk-nano-test-key',
    storage,
    fetchImpl: fakeFetch,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/sd/nanogpt/generate');
  assert.equal(calls[1].url, 'https://nano-gpt.com/api/v1/images/generations');
  assert.equal(calls[1].body.model, 'z-image-turbo');
  assert.equal(calls[1].body.size, '720*1280');
  assert.equal(calls[1].body.negative_prompt, 'blurry');
  assert.equal(calls[1].headers.Authorization, 'Bearer sk-nano-test-key');
  assert.equal(res.base64Data, 'RkFMTEJBQ0tfUE5H');
  assert.equal(res.billedUsd, 0);
  assert.equal(res.subSavedUsd, 0.0119);

  // 2) Without local key: throws actionable guidance pointing to ⚡ Usage & Quota
  await assert.rejects(
    () =>
      generateSingleNanoGptImage({
        modelId: 'chroma',
        modelMeta: { id: 'chroma', name: 'Chroma', tier: 'sub' },
        prompt: 'Moonlit tavern courtyard',
        usageApiKey: '',
        storage,
        fetchImpl: fakeFetch,
      }),
    /Save your device-local NanoGPT API key in ⚡ Usage & Quota/,
  );
});

test('v2.5.2 sanitizeMessagesMediaForModel strips image_url for vision:false models, assistant turns on DeepSeek v4.1, and live media_inlining:false retries', async () => {
  const { sanitizeMessagesMediaForModel } = await import('../../src/preset-assembler.js');

  const multimodalMessages = [
    { role: 'system', content: 'Stay in character.' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'She leaned against the doorframe.' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA', detail: 'high' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this map.' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBB', detail: 'high' } },
      ],
    },
  ];

  // 1) Kimi K2.6 / Gemini Helium (vision: true) keep inline images intact
  const kimiMsgs = sanitizeMessagesMediaForModel(multimodalMessages, {
    modelId: 'moonshotai/kimi-k2.6',
    modelMeta: { capabilities: { vision: true } },
    baseSettings: { media_inlining: true },
  });
  assert.equal(Array.isArray(kimiMsgs[1].content), true);
  assert.equal(kimiMsgs[1].content.length, 2);
  assert.equal(kimiMsgs[2].content.length, 2);

  // 2) GLM 5.2 & DealignAI DeepSeek V4.1 (vision: false) strip image_url and collapse to plain string
  const glmMsgs = sanitizeMessagesMediaForModel(multimodalMessages, {
    modelId: 'z-ai/glm-5.2',
    modelMeta: { capabilities: { vision: false } },
    baseSettings: { media_inlining: true },
  });
  assert.equal(glmMsgs[1].content, 'She leaned against the doorframe.');
  assert.equal(glmMsgs[2].content, 'Look at this map.');

  // 3) Vision-capable DeepSeek V4.1 strips assistant-role image_url (from 🎨 Img) while preserving user-role image_url
  const dsVisionMsgs = sanitizeMessagesMediaForModel(multimodalMessages, {
    modelId: 'deepseek/deepseek-v4.1-flash-1214-uncensored',
    modelMeta: { capabilities: { vision: true } },
    baseSettings: { media_inlining: true },
  });
  assert.equal(dsVisionMsgs[1].content, 'She leaned against the doorframe.');
  assert.equal(Array.isArray(dsVisionMsgs[2].content), true);
  assert.equal(dsVisionMsgs[2].content.length, 2);

  // 4) Unchecking Send inline media (media_inlining: false) strips cached baselineMessages on Retry Same
  const retryMsgs = sanitizeMessagesMediaForModel(multimodalMessages, {
    modelId: 'moonshotai/kimi-k2.6',
    modelMeta: { capabilities: { vision: true } },
    baseSettings: { media_inlining: false },
  });
  assert.equal(retryMsgs[1].content, 'She leaned against the doorframe.');
  assert.equal(retryMsgs[2].content, 'Look at this map.');
});

test('v2.5.3 excludes classic 1-seedImage SDXL/Pony/Illustrious img2img checkpoints from 📸 Ref and adds Pony/Illustrious quality headers without re-appending multi-character card sheets', async () => {
  // 1) Classic SDXL/Pony/Illustrious checkpoints with image_to_image:true & max_input_images:1 must NOT get supportsReferenceImage:true
  const ponyRaw = {
    id: '2dn-pony-v2',
    name: '2DN Pony v2',
    architecture: { modality: 'text+image->image', input_modalities: ['text', 'image'], output_modalities: ['image'] },
    capabilities: { image_generation: true, image_to_image: true, nsfw: true },
    supported_parameters: { resolutions: ['1024x1408'], max_input_images: 1 },
  };
  const illusRaw = {
    id: 'wai-illustrious-sdxl',
    name: 'WAI Illustrious SDXL',
    architecture: { modality: 'text+image->image', input_modalities: ['text', 'image'], output_modalities: ['image'] },
    capabilities: { image_generation: true, image_to_image: true, nsfw: true },
    supported_parameters: { resolutions: ['1024x1408'], max_input_images: 1 },
  };
  assert.deepEqual(detectReferenceCapability(ponyRaw), {
    supportsReferenceImage: false,
    requiresReferenceImage: false,
  });
  assert.deepEqual(detectReferenceCapability(illusRaw), {
    supportsReferenceImage: false,
    requiresReferenceImage: false,
  });

  // 2) Running 2dn-pony-v2 & wai-illustrious-sdxl with useCardArtReference:true routes to Text-to-Image (NOT /api/v1/images img2img!)
  //    with score_9 / masterpiece headers + default negatives, and respects promptAlreadyIncludesCardSheet:true
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url) === '/api/sd/nanogpt/generate') {
      return new Response(JSON.stringify({ error: 'Not implemented' }), {
        status: 501,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ data: [{ b64_json: 'UE9OWV9QTkc=' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const catalogMap = new Map([
    ['2dn-pony-v2', { id: '2dn-pony-v2', name: '2DN Pony v2', tier: 'payg', supportsReferenceImage: false, minPaygUsd: 0.0051 }],
    ['wai-illustrious-sdxl', { id: 'wai-illustrious-sdxl', name: 'WAI Illustrious SDXL', tier: 'payg', supportsReferenceImage: false, minPaygUsd: 0.0051 }],
  ]);

  const run = await runParallelImageArena({
    modelIds: ['2dn-pony-v2', 'wai-illustrious-sdxl'],
    imageCatalogMap: catalogMap,
    prompt: 'Anime illustration, classroom 3-B, pink-haired Vicky and blonde Lola on a desk.',
    useCardArtReference: true,
    refImageUrl: 'https://cdn.example.com/your-bullies-3girls.png',
    cardVisualSheet: 'Three girls standing together: pink-haired Vicky, blonde Lola, and dark-haired Raven.',
    promptAlreadyIncludesCardSheet: true,
    usageApiKey: 'sk-local-test',
    fetchImpl: fakeFetch,
  });

  assert.equal(run.slots[0].status, 'done');
  assert.equal(run.slots[1].status, 'done');
  // Never hit /api/v1/images with input_references!
  assert.equal(calls.some((c) => c.url === 'https://nano-gpt.com/api/v1/images'), false);
  const directGenCalls = calls.filter((c) => c.url === 'https://nano-gpt.com/api/v1/images/generations');
  assert.equal(directGenCalls.length, 2);

  const ponyGen = directGenCalls.find((c) => c.body.model === '2dn-pony-v2');
  const illusGen = directGenCalls.find((c) => c.body.model === 'wai-illustrious-sdxl');
  assert.ok(ponyGen.body.prompt.startsWith('score_9, score_8_up, score_7_up, '));
  assert.ok(ponyGen.body.negative_prompt.includes('score_4'));
  assert.equal(ponyGen.body.prompt.includes('dark-haired Raven'), false, 'Must not re-append 3-girl card cover sheet');
  assert.ok(illusGen.body.prompt.startsWith('masterpiece, best quality, very aesthetic, '));
});



