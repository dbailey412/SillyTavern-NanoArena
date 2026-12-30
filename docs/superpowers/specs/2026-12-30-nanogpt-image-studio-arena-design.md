# NanoArena v2.5.0 Design — NanoBar Slim-Down, NanoGPT Image Studio & 2–4 Image Arena

**Date:** 2026-12-30
**Target Repo:** `C:\Users\Wilsonpup\Projects\SillyTavern-NanoArena`
**Target Host:** TauriTavern v2.5.1 (`com.tauritavern.client` on Android `390×844`) & SillyTavern 1.19+

## 1. Intent & Why

Add fast, error-proof NanoGPT scene illustration (`🎨`) directly to NanoArena's Composer Steering Bar while slimming the bar down by removing two unused pills (`1st/2nd/3rd` Expand POV cycle and `✈️ Silent` send).

TauriTavern's default Image Generation panel buries model selection inside Extensions Settings, mixes ~195 image-to-image upscaler/utility endpoints in with the 95 real text-to-image models, hides `$0` Pro Subscription coverage vs. `$0.15–$0.55` PAYG studio pricing, leaves global `width × height` sliders stuck on unsupported dimensions when switching models, gives no visibility into model filter strictness, and only generates 1 model at a time.

## 2. Goals, Non-Goals & Constraints

### Goals
1. **Slimmer NanoBar (`-2` unused pills, `+1` `🎨` pill):**
   - Remove `1st/2nd/3rd` POV pill from `.sna-steering-bar` (keep `expandPov` defaulting to `'1st'`, configurable via dropdown in NanoArena Settings).
   - Remove `✈️ Silent` pill by default (`showSilentSendPill: false` checkbox in Settings).
   - Add **`🎨 Img`** pill (`[data-sna-role="steer-image-pill"]`, showing `🎨 Auto ●` when Auto-Illustrate is active) right after `⚡` Usage, keeping full `v2.3.2` touch-swipe isolation.
2. **Live NanoGPT Dual Image Catalog (`src/image-catalog.js`):**
   - Fetch `GET https://nano-gpt.com/api/subscription/v1/image-models` (Pro `$0` `dailyImages` models) and `GET https://nano-gpt.com/api/v1/images/models` in parallel with a 6-hour `localStorage` cache (`sna_nanogpt_image_catalog_v1`).
   - Hide non-generative utility endpoints (upscalers, background/text removers, segmenters, depth/matte/denoise tools such as `upscale`, `rmbg`, `remove-text`, `birefnet`, `sam-3`, `sam3`, `depth-pro`, `marigold`, `denoise`, `super-focus`, `restore`, `layer-decomposition`, `image-to-material`, `image-sr`, `cropper`) while keeping text-to-image AND creative character-reference models (`flux-pulid`, `ideogram-character`, `qwen-edit*`, `flux-3*`, `gpt-image*`, `seedream*`, `nano-banana*`) tagged with **`📸 Ref`** (`supportsReferenceImage: true`, `requiresReferenceImage: boolean`).
   - Show live tier & per-resolution price badges (`🟢 SUB · $0` vs. exact `🟡 $0.0085/img`, and `🔴 $0.27/img` highlight when `>= $0.10/img`).
3. **3-Tier Filter / Moderation Classification & Filter (`src/image-catalog.js`):**
   - Combine NanoGPT's API flag (`capabilities.nsfw`), model metadata/tags, and provider family into three filter badges + filter tabs:
     - **`🔓 Uncensored` (`uncensored`):** Models flagged `capabilities.nsfw === true` in NanoGPT's API or explicit uncensored adult-capable community checkpoints (`chroma`, `*uncensored*`, `lustify*`, `anima`, `morgana`, `illustrious*`, `noob*`, `pony*`).
     - **`🟠 Permissive` (`permissive`):** Open-weights diffusion models without hard commercial prompt walls (`z-image-turbo`, `hidream`, `qwen-image`, `flux-2-*`, `flux-3*`, `flux-pulid`, `flux-schnell`, `flux-lightning`, `flux-realism`, `juggernaut*`, `rev-animated`, `dreamshaper*`, `proteus`, `boltning`, `stoiqo*`, `hunyuan*`, `wan*`).
     - **`🔒 Strict` (`strict`):** Strictly moderated commercial APIs (`openai/*`, `gpt-image*`, `dall-e*`, `google/*`, `imagen*`, `nano-banana*`, `bria/*`, `ideogram*`, `recraft*`, `bytedance/*`, `seedream*`, `kling*`, `kwaivgi/*`, `luma/*`).
   - **Self-learning runtime safety tag:** If any model rejects a prompt with an HTTP 400/422 moderation refusal, record a device-local flag (`sna_image_filter_hits_v1` in `localStorage`) and display `⚠️ Filtered once` beside its badge.
4. **Error-Proof Per-Model Sizing & Parameter Guard (`src/image-catalog.js` + `src/image-runner.js`):**
   - Populate resolutions strictly from each model's live `supported_parameters.resolutions` (falling back to `pricing.per_image` keys, else `['1024x1024']`).
   - Label sizes by orientation (`Portrait`, `Square`, `Landscape`) and parse integer `width`/`height` (`"auto"` maps cleanly to `1024×1024`). When switching models or running heterogeneous models in Image Arena, auto-snap each model to its closest valid resolution for the selected orientation so invalid dimensions can never be sent.
   - Auto-trim outbound prompts to `supported_parameters.max_prompt_characters` (e.g. `1200` on `z-image-turbo`, `3000` on `hidream`) on clean clause boundaries.
   - Default `z-image-turbo` to `num_steps: 9, scale: 1` (and safe defaults per model family).
5. **Scene Prompting, Style Chips & Custom Prompt (`src/image-runner.js` + `src/image-ui.js`):**
   - **Illustrate Latest Scene (Default):** Uses `$0` Sub Helper (`z-ai/glm-5.3-flash-uncensored`, `nanogpt_payg_override: false`) to turn the latest reply + character visual description + style preset into a concise visual prompt in ~1s (`✨ Draft Prompt` to preview/edit first, or `🎨 Generate` in one tap). If the Sub Helper errors/times out, falls back deterministically to cleaned character appearance + latest scene action (never falling back to a PAYG text model).
   - **Custom Prompt:** Persistent Gboard-safe `<textarea>` (never rebuilt on `input`) + optional negative prompt.
   - **Style Chips:** `Match Card`, `Anime`, `Semi-Real`, `Photoreal`, `Cinematic`, `Dark Fantasy`.
6. **1-Model Gen, 2–4 Model `⚔️ Image Arena` & Native Gallery Attachment:**
   - **Transport:** Calls TauriTavern's native `POST /api/sd/nanogpt/generate` (`{ model, prompt, negative_prompt, num_steps, scale, width, height, resolution: "${width}x${height}", showExplicitContent: true, nImages: 1 }` → `{ image: "<base64>" }`, using stored `SECRET_KEYS.NANOGPT` with zero extra key setup), with fallback to `POST https://nano-gpt.com/api/v1/images/generations` if `/api/sd/nanogpt/generate` is 404 and a local key is saved.
   - **`⚔️ Image Arena (2–4 Models)`:** Includes 1-tap **`🟢 Sub 4-Pack ($0)`** (`z-image-turbo`, `chroma`, `hidream`, `qwen-image`) + custom 2–4 slots, parallel execution, 2×2 tap-to-zoom preview grid, per-card `🔄 Retry`, **`✓ Pick`**, and **`✓ Attach All as Swipes`**.
   - **ChatSurface-Safe Attachment:** Locks `targetChatId` + target message index at launch (latest assistant message, or latest non-system message if none); saves base64 to disk via `/scripts/utils.js` `saveBase64AsFile` (or `POST /api/images/upload` fallback); **appends** onto `message.extra.media` as a new media swipe (`media_index = media.length - 1`, never overwriting prior image swipes), calls `/script.js` `appendMediaToMessage(..., SCROLL_BEHAVIOR.KEEP)`, and runs `await context.saveChat()`. Zero custom DOM inside `#chat` or `#sheld`.
7. **`Auto` Illustrate Mode & `⚡` Billing Integration:**
   - **`Auto` Toggle (session-scoped, default OFF):** Always generates **1 image** with `activeModelId` (even if the Studio tab was viewing Arena), keyed by `messageIndex + swipe_id` on new assistant replies and deliberate regens (skipping `greeting_chapter`, and waiting until `✓ Choose` / `🧬 Commit Stitched` on Parallel Text Arena turns).
   - **Quota & PAYG Guards:** Requires explicit cost confirmation when enabling `Auto` on a PAYG model, warns/pauses `Auto` if live `dailyImages.remaining === 0` on a Sub model (so overage never silently bills PAYG), and logs image cost / Sub savings into `src/usage-tracker.js` (`⚡`).
8. **`🖼️ Use Card Art Reference` Toggle (`src/image-runner.js` + `src/image-ui.js`):**
   - **Auto-Discovered Card Images (`discoverCharacterReferenceImages(context)`):** Automatically lists the active character card's main portrait (`context.getCharacterAvatar?.(characterId)` or `/characters/${encodeURIComponent(char.avatar)}`) plus any inline Markdown `![alt](url)` or HTML `<img src="url">` images embedded in `first_mes`, `data.alternate_greetings`, `description`, or `mes_example` (deduplicated, up to 12 thumbnails in a horizontal selector strip when `🖼️ Use Card Art` is ON).
   - **Path A — `$0` Cached Vision Visual-Anchor Sheet (for pure text-to-image models including all 4 `$0` Sub models):** Sends the selected card image (`data:image/...` or `https://...`) once to a `$0` Sub Vision chat model (`tier === 'sub'` with `architecture.input_modalities` including `'image'`, preferring `minimax/minimax-m3.1-flash`, `nanogpt_payg_override: false`), caches the <=85-word visual/style sheet in `localStorage` (`sna_card_visual_sheets_v1`, LRU max 40), and injects it into `buildImageScenePrompt` (falling back gracefully to `char.description` if no vision model responds).
   - **Path B — Direct Pixel Reference (`POST https://nano-gpt.com/api/v1/images` with `input_references`):** When a `[📸 Ref]` model (`supportsReferenceImage: true`, e.g. `wavespeed-ai/flux-pulid`, `ideogram-ai/ideogram-character`, `qwen-edit-uncensored`, `blackforestlabs/flux-3/klein/text-to-image`, `blackforestlabs/flux-3.1/image`) is run with `🖼️ Use Card Art` ON (or `requiresReferenceImage: true`) and a device-local NanoGPT key is stored in `sna_nanogpt_usage_key_v1`, sends `{ model, prompt, input_references: [dataUrlOrHttpsUrl], size: snappedWireResolution, n: 1 }` directly to `https://nano-gpt.com/api/v1/images` (never mixing `input_references` with `imageDataUrls`) and parses either `data[0].b64_json` or `data[0].url`.

## 3. Approaches Considered

- **Approach A — Full `🎨 Image Studio + 2–4 Image Arena` inside NanoArena *(Approved Direction)***: Live dual image catalog, 3-tier moderation badges, error-proof per-model sizing, `$0` Sub Helper scene prompts, 1-Model + Auto + 2–4 Image Arena, native gallery media swipes, and `⚡` cost tracking.
- **Approach B — Thin Wrapper over Built-In `sd` Extension *(Rejected)***: Single-model only, collides with global `extension_settings.sd` resolution sliders, and burns active chat model context for prompt drafting.

## 4. Planned Files

- `src/constants.js`, `src/settings.js`: `v2.5.0`, image catalog endpoints/cache keys, `showSilentSendPill: false`, `imageStudio` settings.
- `src/image-catalog.js`: Dual image catalog fetch/cache, T2I filter, 3-tier moderation classifier + learned filter hits, per-model resolution/orientation snapper & price lookup, prompt length trimmer.
- `src/image-runner.js`: `$0` Sub Helper + deterministic fallback prompt builder, `/api/sd/nanogpt/generate` single & parallel Arena runner, `saveBase64AsFile` + `appendMediaToMessage` native swipe attachment.
- `src/image-ui.js`, `style.css`: Body-mounted `[data-sna-component="image-sheet"]` (`z-index: 30120`, `sharedOverlayDismiss`, Gboard-safe prompt input), 1-Model / `⚔️ Image Arena` tabs, 2×2 zoomable grid.
- `src/steering-bar.js`, `src/settings-panel.js`, `src/usage-tracker.js`, `index.js`: Remove POV & Silent pills from bar, add `🎨 Img` / `🎨 Auto ●` pill, wire `Auto` after single-model & committed Text Arena turns, wire `recordImageGeneration`.
- `tests/unit/image-studio.test.js`, `tests/e2e/playwright-smoke.mjs`: Full unit + `390×844` mobile Playwright E2E coverage.
