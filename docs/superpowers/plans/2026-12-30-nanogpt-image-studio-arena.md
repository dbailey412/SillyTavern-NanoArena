# NanoGPT Image Studio, Card Art Reference & Image Arena (v2.5.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Implement this plan task-by-task using TDD. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Slim the NanoBar by removing the `1st/2nd/3rd` POV and `✈️ Silent` pills, and add a **`🎨 Img`** NanoBar button opening a mobile-first **NanoGPT Image Studio & 2–4 Model Image Arena** with live Sub/PAYG pricing, 3-tier filter badges (`🔓 Uncensored` / `🟠 Permissive` / `🔒 Strict`), error-proof per-model sizing, `🖼️ Use Card Art` reference (both `$0` Vision sheet and direct pixel `input_references`), `Auto`-Illustrate per reply, native `ChatSurface`-safe gallery media swipes, and `⚡` usage cost tracking.

**Architecture:** Vanilla ES modules with zero build step. `src/image-catalog.js` owns NanoGPT dual image catalog fetching, utility/upscaler filtering, 3-tier filter classification, resolution snapping, and per-size pricing; `src/image-runner.js` owns card-art discovery, `$0` Vision visual-sheet extraction, `$0` Sub Helper scene-to-prompt drafting, `/api/sd/nanogpt/generate` + `/api/v1/images` (`input_references`) single & parallel 2–4 Arena execution, and native `saveBase64AsFile` + `appendMediaToMessage` media swipe persistence; `src/image-ui.js` owns the body-mounted `[data-sna-component="image-sheet"]` modal.

**Tech Stack:** Vanilla ES2022 Modules, Node `node:test` unit runner, `playwright-core` `390×844` mobile Chromium E2E harness.

**Spec:** `docs/superpowers/specs/2026-12-30-nanogpt-image-studio-arena-design.md`

## Global Constraints

- `EXTENSION_VERSION = '2.5.0'` across `manifest.json`, `package.json`, and `src/constants.js`.
- Zero build step; all imports must use explicit `.js` relative paths.
- NEVER mount custom DOM inside `#chat` or as a direct child of `#sheld`. `[data-sna-component="image-sheet"]` mounts on `document.body` (`z-index: 30120`, registered with `sharedOverlayDismiss`).
- Preserve all `v2.3.2` NanoBar horizontal touch-scroll isolation (`data-swipe-ignore="true"` stamped on `.sna-steering-bar` and all descendants, passive `touch*` + `swiped-*` bubble stop, `8px` drag-vs-tap guard).
- Never tear down focused `<textarea>` / `<input>` elements on `input` events (Android Gboard focus rule).
- Never store raw multi-MB base64 strings directly in `context.chat` when `saveBase64AsFile` or `/api/images/upload` is available.
- Never store user API keys in `extension_settings`; reuse device-local `localStorage` (`sna_nanogpt_usage_key_v1`).

## Review Focus

1. **Resolution delimiter variants (`"1024*1024"` on `z-image-turbo` vs `"1024x1024"` on `chroma` vs `"auto"` on `qwen-image` vs `"1k"`):** `parseResolutionOption` must parse `*` and `x` into `{ width, height, wireValue, orientation }`, map `"auto"`/`"1k"` cleanly to `1024×1024` for `/api/sd/nanogpt/generate` while preserving `wireValue` for price lookup & `/api/v1/images`, and snap orientation across heterogeneous Arena models.
2. **Mixed Text-to-Image + `[📸 Ref]` Arena run with `🖼️ Use Card Art` ON:** Text-only Sub models (`z-image-turbo`, `chroma`) must receive the cached `$0` Vision sheet via `/api/sd/nanogpt/generate`, while `[📸 Ref]` models (`wavespeed-ai/flux-pulid`, `ideogram-ai/ideogram-character`) receive `input_references: [refUrlOrDataUrl]` via `POST https://nano-gpt.com/api/v1/images` (never mixing `input_references` with `imageDataUrls`).
3. **`Auto` Illustrate isolation during Text Arena & Sequential Greetings (`📖`):** `Auto` must never fire 4× on uncommitted Text Arena candidates and never fire on `extra.api === 'greeting_chapter'`; it fires once (`activeModelId`) on committed Text Arena winners (`onPickWinner`/`onCommitStitched`) and deduplicated single-model assistant replies (`messageIndex + swipe_id`).
4. **Exhausted `dailyImages` & PAYG `Auto` guard:** If `usageTracker` reports `dailyImages.remaining === 0` on a Sub model, `Auto` pauses and warns instead of silently spilling onto PAYG balance.
5. **Base64 file persistence & swipe append:** Attaching an image saves via `saveBase64AsFile` (or `POST /api/images/upload` fallback) and appends to `message.extra.media` (updating `media_index`) without overwriting prior image swipes on that message.

---

### Task 1: Constants, Settings & NanoBar Slim-Down (`1st/2nd/3rd` + `✈️ Silent` Removed, `🎨 Img` Added)

**Files:**
- Modify: `manifest.json`, `package.json`, `src/constants.js`, `src/settings.js`, `src/steering-bar.js`, `src/settings-panel.js`

**Interfaces:**
- Produces in `src/constants.js`: `EXTENSION_VERSION = '2.5.0'`, `NANOGPT_SUB_IMAGE_URL = 'https://nano-gpt.com/api/subscription/v1/image-models'`, `NANOGPT_IMAGE_MODELS_URL = 'https://nano-gpt.com/api/v1/images/models'`, `NANOGPT_DIRECT_IMAGES_URL = 'https://nano-gpt.com/api/v1/images'`, `IMAGE_CATALOG_CACHE_KEY = 'sna_nanogpt_image_catalog_v1'`, `IMAGE_FILTER_HITS_KEY = 'sna_image_filter_hits_v1'`, `CARD_VISUAL_SHEETS_KEY = 'sna_card_visual_sheets_v1'`, and `DEFAULT_SETTINGS.showSilentSendPill = false`, `DEFAULT_SETTINGS.showImagePill = true`, `DEFAULT_SETTINGS.imageStudio = { mode: 'single', activeModelId: 'z-image-turbo', arenaModelIds: ['z-image-turbo', 'chroma', 'hidream', 'qwen-image'], preferredOrientation: 'portrait', selectedResolutions: {}, stylePreset: 'match_card', useCardArtReference: true, autoAttachSingle: true }`.
- Produces in `src/steering-bar.js`: removes `cycle-pov` pill unconditionally, renders `silent-send` pill ONLY when `settings.showSilentSendPill === true`, and renders `[data-sna-role="steer-image-pill"]` (`data-sna-steer-action="open-image"`, label `🎨 Auto ●` when `isAutoImageEnabled()` else `🎨 Img`) right after `[data-sna-role="steer-usage-pill"]`.
- Produces in `src/settings-panel.js`: adds `Expand Outline POV` `<select data-sna-setting="expandPov">` (`1st`/`2nd`/`3rd`), `showImagePill` & `showSilentSendPill` checkboxes, and `🎨 Image Studio` quick-open button.

- [ ] **Step 1:** Update `manifest.json`, `package.json`, `src/constants.js`, and `src/settings.js` (`normalizeSettings` deep-normalizes `imageStudio`, `showSilentSendPill`, `showImagePill`).
- [ ] **Step 2:** Update `src/steering-bar.js` and `src/settings-panel.js` to remove POV & Silent pills from default NanoBar and add `🎨 Img` / Settings POV selector.

---

### Task 2: Dual NanoGPT Image Catalog, 3-Tier Filter Classifier & Per-Model Resolution Snapper

**Files:**
- Create: `src/image-catalog.js`
- Test: `tests/unit/image-studio.test.js`

**Interfaces:**
- Produces:
  - `fetchNanoGptImageCatalog({ forceRefresh, fetchImpl, storage }) -> Promise<{ models, fetchedAt, fromCache, error }>`
  - `classifyImageModerationTier(rawModel, filterHitsMap) -> { tier: 'uncensored'|'permissive'|'strict', badgeLabel: string, filteredOnce: boolean }`
  - `isUtilityNonGenImageModel(rawModel) -> boolean`
  - `detectReferenceCapability(rawModel) -> { supportsReferenceImage: boolean, requiresReferenceImage: boolean }`
  - `parseModelResolutions(rawModel) -> Array<{ wireValue: string, width: number, height: number, orientation: 'portrait'|'square'|'landscape', label: string, priceUsd: number|null }>`
  - `snapResolutionForModel(modelMeta, { preferredWireValue, preferredOrientation }) -> { wireValue, width, height, orientation, label, priceUsd }`
  - `trimPromptToModelLimit(prompt, modelMeta) -> string`
  - `recordImageFilterHit(modelId, storage)`

- [ ] **Step 1:** Write unit tests in `tests/unit/image-studio.test.js` covering utility upscaler filtering (`bria/upscale-exact` hidden vs `z-image-turbo`, `chroma`, `wavespeed-ai/flux-pulid`, `ideogram-ai/ideogram-character` kept), 3-tier classification (`chroma` & `qwen-image-3-uncensored` -> `uncensored`; `z-image-turbo` & `hidream` & `flux-2-dev` -> `permissive`; `dall-e-3-hd` & `ideogram/v4/fast` -> `strict`), learned filter hit (`⚠️ Filtered once`), `"1024*1024"` vs `"1024x1024"` vs `"auto"` resolution snapping + per-size pricing, and `max_prompt_characters` clause trimming (`1200` on `z-image-turbo`).
- [ ] **Step 2:** Implement `src/image-catalog.js` and verify `node --test tests/unit/image-studio.test.js` passes.

---

### Task 3: Card Art Discovery, `$0` Vision Visual Sheet, Scene Prompting, Image Runner & Native Gallery Attachment

**Files:**
- Create: `src/image-runner.js`
- Modify: `src/usage-tracker.js`
- Test: `tests/unit/image-studio.test.js`

**Interfaces:**
- Produces in `src/image-runner.js`:
  - `STYLE_PRESETS`: `{ match_card, anime, semi_real, photoreal, cinematic, dark_fantasy }`
  - `discoverCharacterReferenceImages(context) -> Array<{ id, url, label, isAvatar }>`
  - `extractOrGetCachedCardVisualSheet({ context, refImageUrl, catalogModels, openaiMod, storage, fetchImpl, forceRefresh }) -> Promise<{ sheetText: string, fromCache: boolean, usedVision: boolean }>`
  - `buildImageScenePrompt({ context, catalogModels, openaiMod, stylePreset, cardVisualSheet, useSubHelper, fetchImpl, signal }) -> Promise<{ prompt: string, usedHelper: boolean }>`
  - `generateSingleNanoGptImage({ modelId, modelMeta, prompt, negativePrompt, resolutionSpec, steps, scale, useCardArtReference, refImageUrl, usageApiKey, context, storage, fetchImpl, signal }) -> Promise<{ modelId, modelName, format, base64Data, imageUrl, width, height, wireResolution, tier, billedUsd, paygEquivalentUsd, subSavedUsd, usedDirectReference, elapsedMs }>`
  - `runParallelImageArena({ modelIds, imageCatalogMap, prompt, negativePrompt, preferredOrientation, useCardArtReference, refImageUrl, usageApiKey, context, storage, fetchImpl, signal, onUpdate }) -> Promise<ImageArenaRunState>`
  - `attachGeneratedImagesToChatMessage({ images, context, targetChatId, targetMessageIndex, doc, saveBase64Impl, appendMediaImpl, fetchImpl }) -> Promise<{ attachedCount: number, urls: string[] }>`
- Produces in `src/usage-tracker.js`:
  - `recordImageGeneration({ models, imageCount, billedUsd, paygEquivalentUsd, subSavedUsd, isArena })` updating `lastTurn` / `sessionBilledUsd` / `sessionSubSavedUsd` and `recentTurns` (`kind: 'image'`).

- [ ] **Step 1:** Add unit tests in `tests/unit/image-studio.test.js` for `discoverCharacterReferenceImages` (avatar + markdown `![](...)` + `<img src="...">` across greetings), `$0` Vision visual sheet caching + fallback, mixed 4-model Image Arena (Sub `/api/sd/nanogpt/generate` + `[📸 Ref]` `POST https://nano-gpt.com/api/v1/images` with `input_references`), moderation-refusal auto-tagging, `attachGeneratedImagesToChatMessage` (`saveBase64AsFile` / `/api/images/upload` + `extra.media` swipe append without overwriting existing media), and `usageTracker.recordImageGeneration`.
- [ ] **Step 2:** Implement `src/image-runner.js` and `recordImageGeneration` in `src/usage-tracker.js`, then verify unit tests pass.

---

### Task 4: Mobile Image Studio & Image Arena Sheet UI, Auto-Illustrate Wiring & Playwright E2E

**Files:**
- Create: `src/image-ui.js`
- Modify: `index.js`, `style.css`, `tests/e2e/playwright-smoke.mjs`

**Interfaces:**
- Produces `createImageStudioSheetController({ getState, getImageState, usageTracker, onStateChanged, onToast, doc })` in `src/image-ui.js`:
  - Body-mounted `[data-sna-component="image-sheet"]` (`z-index: 30120`, registered with `sharedOverlayDismiss`).
  - Header with `1-Model` vs `⚔️ Image Arena` mode switch + `Auto` per-reply toggle (`[data-sna-image-action="toggle-auto"]` with PAYG confirmation & `dailyImages.remaining === 0` guard).
  - Filter row: Tier (`All` / `🟢 Sub` / `🟡 PAYG`) + Moderation (`All` / `🔓 Uncensored` / `🟠 Permissive` / `🔒 Strict`) + search input + model picker / `🟢 Sub 4-Pack ($0)` quick button.
  - Orientation (`Portrait` / `Square` / `Landscape`) & valid per-model resolution `<select>` showing exact `$0` or `$X.XXXX/img`.
  - `🖼️ Use Card Art` toggle + thumbnail strip of discovered card images + Style chips (`Match Card`, `Anime`, `Semi-Real`, `Photoreal`, `Cinematic`, `Dark Fantasy`).
  - Persistent Gboard-safe prompt `<textarea data-sna-role="image-prompt-input">` (`✨ Draft Scene Prompt` + `🎨 Generate` / `⚔️ Run Image Arena`), 2×2 tap-to-zoom result grid, single-card `🔄 Retry`, `✓ Pick & Attach`, and `✓ Attach All as Swipes`.
- Wires `index.js`: lazy/async image catalog load, `Auto` Illustrate trigger on deduplicated `CHARACTER_MESSAGE_RENDERED` (skipping `greeting_chapter` & uncommitted Text Arena) and after `onPickWinner` / `onCommitStitched`, and exposes `openImageStudio`, `refreshImageCatalog`, `setAutoIllustrate`, `getImageStudioState` on `window.SillyTavernNanoArena`.

- [ ] **Step 1:** Implement `src/image-ui.js`, responsive mobile styles in `style.css`, and wiring in `index.js`.
- [ ] **Step 2:** Update `tests/e2e/playwright-smoke.mjs`:
  - Update version check to `v2.5.0` and adjust any earlier POV-pill test assertions to use Settings `expandPov` (verifying `1st/2nd/3rd` and `✈️ Silent` pills are absent from `.sna-steering-bar`!).
  - Mock NanoGPT image catalog routes, `/api/sd/nanogpt/generate`, `/api/images/upload`, and `https://nano-gpt.com/api/v1/images`.
  - Add section `12j` testing: `🎨 Img` pill visible & swipe-isolated on `390×844` viewport, 3-tier moderation badges (`🔓 Uncensored` on `chroma`), per-model resolution snapping, `🖼️ Use Card Art` discovery of avatar + embedded greeting image, Gboard focus preservation on `pressSequentially` in `[data-sna-role="image-prompt-input"]`, 4-model `⚔️ Image Arena` parallel run + `✓ Pick & Attach` appending to `msg.extra.media`, `Auto` mode (`🎨 Auto ●`) illustrating a new reply automatically, `⚡` usage cost update, and `0` unauthorized `#chat`/`#sheld` DOM mutations.
- [ ] **Step 3:** Run `npm run test:unit` and `npm run test:e2e` to 100% green (`0` failures), leaving changes cleanly in the working tree for final review and release push.
