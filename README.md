# SillyTavern-NanoArena v2.0.0 (`NanoGPT Curator & Arena`)

Zero-build-step client-side extension for **SillyTavern** and **TauriTavern (v2.5.1+ Android/Desktop)** combining:

1. **NanoGPT Dual-Catalog Curator & Auto-PAYG Billing Guard**
   - Fetches both public NanoGPT catalogs (`/api/subscription/v1/models` and `/api/v1/models?detailed=true`) with 6-hour `localStorage` caching.
   - Classifies every model as **🟢 SUB · Included** vs **🟡 PAYG · $in/$out per 1M** (plus `per_request` and `varies_by_modality` models).
   - Injects a compact filter toolbar directly inside `#nanogpt_form` (`All`, `Sub`, `PAYG`, `★ Favs`, `⚙ Curate / Hide`) and syncs live `model_list` metadata into `#model_nanogpt_select`.
   - Smart clutter filters (toggleable): hides dated snapshot duplicates when a canonical/newer alias exists and hides non-RP utility models (coding, OCR, embedding, audio, guardrails) without ever hiding starred favorites or the active model.
   - **Auto-PAYG Billing Guard**: automatically turns `#nanogpt_payg_override` **OFF** for subscription models and **ON** for PAYG models whenever you switch models or Connection Profiles.

2. **Parallel Multi-Model Arena (`2–4` Concurrent Models)**
   - Runs 2–4 models simultaneously (`~1×` wall-clock wait) against the exact assembled SillyTavern prompt (preset order, character card, persona, World Info, macros, regexes) with live SSE streaming and optional reasoning display.
   - **Mobile-first drawer** (`< 768px` swipeable pill tabs + `Stack / Tabs` toggle; `>= 768px` responsive side-by-side grid), zero DOM injection inside `#chat` (100% compatible with TauriTavern `ChatSurface` virtualization).
   - **Blind Taste-Test Mode**: shuffles and masks models as `Candidate A / B / C / D` until you tap **Reveal Models** or pick a winner, tracking your personal win rates in the **Arena Leaderboard**.
   - **Native Swipes Commit**: picking a winner saves every successful candidate as a native SillyTavern swipe (`swipes` + `swipe_info` + `swipe_id`) via `await context.saveChat()`.

3. **Mobile-First `🧬 Stitch` Tab & Latest-Swipes Stitcher (v2.0.0)**
   - Combine the best paragraphs, spoken dialogue/narration blocks, or sentences across Arena candidates or multi-swipe replies with thumb-friendly (`>= 44px`) 1-tap `🔄 Swap`, `↑`/`↓` reorder, `×` delete, `+ Insert`, joiner cycling (`¶` / `↵` / `␣`), `✏️ Raw Text` editing, and full Undo stack.
   - Works both directly inside the Arena Drawer (`🧬 Stitch` tab, activating automatically once `>= 2` candidates finish) and via **`🧬 Stitch Latest Swipes`** (`Save as New Swipe` or `Save & Clean Up`).

4. **Live-Streamed Surgical `✏️ Revise` with `$0` Sub Helper Option (v2.0.0)**
   - Available inside every completed Arena candidate card (with `↩ Original` / `↪ Revised` comparison toggle) and on the latest chat reply (`✏️ Revise Last Reply`).
   - Streams surgical edits live via SSE while keeping untouched paragraphs verbatim and never continuing past the original ending.
   - **Sub Helper (`$0`) routing**: defaults to a NanoGPT Subscription model (e.g. `z-ai/glm-5.3-flash-uncensored`) with `nanogpt_payg_override: false` forced automatically, so surgical fixes cost **$0.00** even when revising a PAYG draft.

5. **Compact Collapsible Composer Steering Bar (v2.0.0)**
   - Mounts cleanly above `#send_form` (strictly outside `#chat` for `ChatSurface` virtualization safety):
     - **`🎬 Note` (Director Note)**: 1-turn ephemeral scene cue injected into both normal single-model sends (`CHAT_COMPLETION_PROMPT_READY`) and Parallel Arena runs, then auto-cleared.
     - **`👈 Regen` (Guided Regen)**: regenerates the latest reply using your Director Note or composer text (`1-Model Regen` or `⚔️ Arena Regen`), preserving swipes.
     - **`✍️ Expand` (Expand Outline)**: expands shorthand notes (or generates a natural next user beat) in `1st` / `2nd` / `3rd` person POV streaming live into `#send_textarea`, with 1-tap **`↩ Restore`** undo.
     - **`✈️ Silent` (Silent Send)**: submits your user message without triggering AI generation.
     - Quick access chips for **`✏️ Revise`** and **`🧬 Stitch`**.

6. **Automatic One-Time Legacy `GuidedGenerations-Extension` Cleanup (v2.0.0)**
   - Automatically detects and removes legacy `GuidedGenerations-Extension` on startup via `/api/extensions/discover` + `/api/extensions/delete`, disables it in `disabledExtensions`, hides any already-rendered `#gg_*` / `.gg-*` controls, and provides a manual button in Extension Settings.

## Installation (1-Tap Git URL)

In **TauriTavern** or **SillyTavern** -> **Extensions** -> **Install Extension**, paste:

```text
https://github.com/dbailey412/SillyTavern-NanoArena
```

No build step or server plugin required — ready-to-run vanilla ES modules are served directly from repo root (`manifest.json`, `index.js`, `style.css`, `src/*`).

## Development & Automated Tests

```bash
npm install
npm test
```

- `npm run test:unit` — Live NanoGPT API schema verification + unit tests for catalog classification, smart filters, Auto-PAYG guard, SSE/JSON streaming, blind masking, Stitch engine, Surgical Revise (`$0` Sub Helper routing), Director Note steering, and legacy GuidedGenerations cleanup.
- `npm run test:e2e` — Headless Playwright mobile-viewport (`390×844`) smoke test verifying `#chat` virtualization safety, automatic GuidedGenerations removal, Curator syncing, Steering Bar (`🎬 Note`, `✍️ Expand` + `↩ Restore`, `✈️ Silent`), 3-model concurrent Arena + `🧬 Stitch` tab commit, and `$0` Sub Helper `✏️ Revise` swipe persistence.
