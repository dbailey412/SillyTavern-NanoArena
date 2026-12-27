# SillyTavern-NanoArena v2.2.3 (`NanoGPT Curator & Arena`)

Zero-build-step client-side extension for **SillyTavern** and **TauriTavern (v2.5.1+ Android/Desktop)** combining:

1. **NanoGPT Dual-Catalog Curator & Auto-PAYG Billing Guard**
   - Fetches both public NanoGPT catalogs (`/api/subscription/v1/models` and `/api/v1/models?detailed=true`) with 6-hour `localStorage` caching.
   - Classifies every model as **🟢 SUB · Included** vs **🟡 PAYG · $in/$out per 1M** (plus `per_request` and `varies_by_modality` models).
   - Injects a compact filter toolbar directly inside `#nanogpt_form` (`All`, `Sub`, `PAYG`, `★ Favs`, `⚙ Curate / Hide`) and syncs live `model_list` metadata into `#model_nanogpt_select`.
   - Smart clutter filters (toggleable): hides dated snapshot duplicates when a canonical/newer alias exists and hides non-RP utility models (coding, OCR, embedding, audio, guardrails) without ever hiding starred favorites or the active model.
   - **Auto-PAYG Billing Guard**: automatically turns `#nanogpt_payg_override` **OFF** for subscription models and **ON** for PAYG models whenever you switch models or Connection Profiles.

2. **Per-Slot Model + Preset Pairing & Same-Model "Preset Arena" (v2.1.0)**
   - Every Arena slot (`Slot 1` – `Slot 4`) pairs a **Model** with an optional **Chat Completion Preset** (`★ Use Active Preset` or any installed preset discovered from `openai_setting_names` / `#settings_preset_openai`).
   - **Same-Model Preset Arena**: run the exact same model (e.g., `deepseek/deepseek-v4-pro-0813`) across 2–4 different presets (`Celia V5.4` vs `Freaky Frankenstein 5.8` vs `DEUS EX MACHINA V5.0`) simultaneously! Includes a 1-tap **`+ Same Model`** button and a quick **`🎭 Preset Arena (1 Model × N Presets)`** builder.
   - **Headless Per-Slot Prompt & Sampler Compilation**: compiles each custom preset's prompt order, macros, depth injections, and sampler parameters (`temp_openai`, `top_p`, `top_k`, `min_p`, `repetition_penalty`, `max_tokens`) concurrently without ever mutating global `oai_settings.preset_settings_openai` (using TauriTavern v2.5.1's native headless `assembleOpenAIChatCompletionPrompt` with a clean deterministic fallback assembler).
   - **Scoped Preset Regex Preview & Auto-Adopt Winning Preset**: previews each candidate card using that slot's `AI_OUTPUT` regexes, applies each candidate's permanent `AI_OUTPUT` regexes on swipe commit, persists `swipe_info[i].extra.preset` & `message.extra.preset`, tracks both **Model** and **Model × Preset Combo** win rates on the Leaderboard, and optionally switches TauriTavern's active preset to the Arena winner (`☑ Switch active preset to winner`).
   - **Blind Taste-Test Mode**: shuffles and masks **both** model names **and** preset names as `Candidate A / B / C / D` until you tap **Reveal Models** or pick a winner.
   - **Contextual In-UI Disclaimers (Zero Clutter When Unused)**:
     - Amber companion-extension callouts when mixing `Megumin*` (Chomusuke companion) or `Weep v4*` (global NoAss history flattening; `Weep v3.1` mixes freely).
     - Display-only styling regex note + footer toggle when custom/mixed presets are armed.
     - Mixed-preset / collapsible HUD tip banner inside `🧬 Stitch` only when donor formats differ.

3. **Mobile-First `🧬 Stitch` Tab & Latest-Swipes Stitcher (v2.0.0)**
   - Combine the best paragraphs, spoken dialogue/narration blocks, or sentences across Arena candidates or multi-swipe replies with thumb-friendly (`>= 44px`) 1-tap `🔄 Swap`, `↑`/`↓` reorder, `×` delete, `+ Insert`, joiner cycling (`¶` / `↵` / `␣`), `✏️ Raw Text` editing, and full Undo stack.
   - Works both directly inside the Arena Drawer (`🧬 Stitch` tab, activating automatically once `>= 2` candidates finish) and via **`🧬 Stitch Latest Swipes`** (`Save as New Swipe` or `Save & Clean Up`).

4. **Live-Streamed Surgical `✏️ Revise` with `$0` Sub Helper Option (v2.0.0)**
   - Available inside every completed Arena candidate card (with `↩ Original` / `↪ Revised` comparison toggle) and on the latest chat reply (`✏️ Revise Last Reply`).
   - Streams surgical edits live via SSE while keeping untouched paragraphs verbatim and never continuing past the original ending.
   - **Sub Helper (`$0`) routing**: defaults to a NanoGPT Subscription model (e.g. `z-ai/glm-5.3-flash-uncensored`) with `nanogpt_payg_override: false` forced automatically, so surgical fixes cost **$0.00** even when revising a PAYG draft.

5. **Compact Collapsible Composer Steering Bar (v2.0.0)**
   - Mounts cleanly above `#send_form` (strictly outside `#chat` for `ChatSurface` virtualization safety):
     - **`🎬 Note` (Director Note)**: 1-turn ephemeral scene cue injected into both normal single-model sends (`CHAT_COMPLETION_PROMPT_READY`) and Parallel Arena / Preset Arena runs, then auto-cleared.
     - **`👈 Regen` (Guided Regen)**: regenerates the latest reply using your Director Note or composer text (`1-Model Regen` or `⚔️ Arena Regen`), preserving swipes.
     - **`✍️ Expand` (Expand Outline)**: expands shorthand notes (or generates a natural next user beat) in `1st` / `2nd` / `3rd` person POV streaming live into `#send_textarea`, with 1-tap **`↩ Restore`** undo.
     - **`✈️ Silent` (Silent Send)**: submits your user message without triggering AI generation.
     - Quick access chips for **`✏️ Revise`** and **`🧬 Stitch`**.

6. **Model-Aware Coupled Sampler Spice & 1-Tap `🎲 Sampler Arena` (v2.2.0)**
   - Inspects both model family and NanoGPT's live `supported_parameters` / `sampling_parameters` catalog metadata to classify every model into a safe regime:
     - **`claude`**: varies `temperature` only (`[0.65, 1.0]`), strictly omitting `top_p` and unsupported penalties so Anthropic never throws a `400` conflict.
     - **`openai_reasoning`** (`o1` / `o3` / `o4` / `gpt-5` non-`chat-latest` or `reasoning_effort`-only catalog models): varies `reasoning_effort` (`low` | `medium` | `high`) and omits `temperature` / `top_p`.
     - **`thinking`** (`:thinking` variants): clamps `temperature` to `[0.65, 0.95]` with light `presence_penalty` (`[0.00, 0.20]`).
     - **`open_rp`** (`DeepSeek V4`, `GLM 5.x`, `Kimi`, `Qwen`, `Gemma`, `Llama`, `Mistral`, `MiniMax`, `Grok`): applies **Inverse Tail-Coupling** (Anti-Word-Soup math) where hotter temperatures automatically raise `min_p` (`[0.02, 0.12]`) and trim `top_p` (`[0.86, 0.98]`), with gentle `presence_penalty` / `frequency_penalty` and `repetition_penalty` strictly capped at `[1.00, 1.06]`.
   - **Global `🎲 Spice` Selector** (`Off` | `Subtle (±10%)` | `Wildcard (Coupled Safe-Band)`) inside the Curator Lineup bar, Arena Drawer header, and Extension Settings.
   - **1-Tap `🎲 Sampler Arena (3 Coupled Vibes)`**: populates 3 distinct slots on the active model + active preset (`❄️ Grounded / Crisp`, `⚖️ Preset Baseline`, `🔥 Expressive / Coupled-Hot`), masks sampler recipes & profile labels in Blind Mode until revealed/picked, persists `sampler_summary` + `sampler_overrides` in `swipe_info[i].extra` and `message.extra`, and adds a 1-tap **`🎛 Apply Samplers`** button on revealed cards to copy winning samplers directly into active `oai_settings`.

7. **Built-In 1-Tap `⬆ Self-Update` & Automatic `Preset-Auto-Guard` Git Source Healer (v2.2.0)**
   - Adds a compact **`⬆ Update`** button directly inside the Curator Modal header and **`⬆ Check for NanoArena Update`** (`v2.2.3`) inside Extension Settings, calling `/api/extensions/discover` + `/api/extensions/update` with automatic `third-party/` name fallback and auto-reload when a newer commit is pulled.
   - Automatically detects zip-imported `.git`-less `Preset-Auto-Guard` once on startup via `/api/extensions/version` (offline-safe with GitHub reachability preflight and pending-reinstall recovery), cleanly reinstalls it from `https://github.com/dbailey412/Preset-Auto-Guard` (preserving 100% of `extensionSettings.PresetAutoGuard`), and provides a manual **`🔧 Repair Preset-Auto-Guard Git Link`** button in Settings so TauriTavern's `Update all` runs error-free.

8. **Chat-Accurate Rich HTML/HUD Previews, Per-Slot Reasoning Guardrails, Screen-Sleep Resilience & Persistent Arena Recovery (v2.2.1–v2.2.3)**
   - **Chat-Accurate Rich Preview Renderer (with Per-Card `<style>` Isolation & DOM Sanitization)**: routes completed active-preset Arena cards through native `context.messageFormatting()` + DOM-allowlist sanitizer inside `.sna-rp-content.mes_text` (scoping embedded `<style>` rules to `[data-sna-card-id="..."] .sna-rp-content` so Blind Preset Arena styles never bleed across cards or main `#chat`), strips trailing unclosed `<style>`/`<svg>` while streaming, and evaluates preset regex macros strictly on replacement templates (never over raw LLM output).
   - **rAF-Coalesced Per-Card Streaming DOM & Zero Focus Loss**: patches only dirty fields per card during concurrent SSE streaming (preserving sibling `scrollTop`, open `<details>` HUDs, `<select>` menus, and inline Revise typing), and keeps Steering Bar `🎬 Director Note` focus intact on every keystroke.
   - **Persistent & Reopenable Arena Recovery (v2.2.3)**: auto-persists active Arena runs (prose, reasoning, partial drafts, slot metadata, reroll/chat target) to `localStorage` keyed by `chatId`. Closing the Arena Drawer via `✕`, `Escape`, or Android Back minimizes it **without** destroying results or aborting in-flight streams (use explicit `🗑 Discard` to abort and clear), and shows a prominent **`↩ Resume Last Arena (N ready)`** banner at the top of Curator — even after a full TauriTavern WebView reload!
   - **`🧠 Reasoning` vs `🔒 Reasoning Required` Badges & Per-Slot Reasoning Control (v2.2.2–v2.2.3)**: inspects NanoGPT's live `reasoning` / `supported_efforts` / `toggleable` metadata (including `-thinking` suffixes and `🧠 On` for `include_reasoning`-only models), adds per-slot **`🧠`** reasoning controls, enforces Claude thinking (`temperature = 1.0`, no `top_p`) and `sampling_parameters.constraints` even when Sampler Spice is Off, and uses clean editor defaults (no RP `stop` strings) for Revise & Expand.
   - **Screen Wake Lock, Pre-Header Watchdog, Wake-Stall Salvage & Single-Card `🔄 Retry`**: holds a mobile Screen Wake Lock (safely re-acquiring when `sentinel.released` flips on resume), guards both pre-header `fetch()` and SSE reads without killing deep-thinking models on brief `<10s` app switches, preserves partial streamed prose (`■ Stop & Keep Draft`) as readable/pickable/revisable, and supports 1-tap **`🔄 Retry`** on both live and recovered cards.
   - **Mobile Ergonomics & TauriTavern DOM Safety**: mounts `.sna-steering-bar` inside `#send_form` (zero `#chat`/`#sheld` sibling mutations), protects `.sna-card-body` height when Android Gboard opens (`max-height: 560px`), provides `40–44px` slot remove tap targets, guards IME/mobile `Enter`, and supports `Escape` + Android Back (`popstate`) overlay dismissal.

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

- `npm run test:unit` — Live NanoGPT API schema verification + unit tests for catalog classification (including `supported_parameters` / `sampling_parameters`), smart filters, Auto-PAYG guard, SSE/JSON streaming, blind masking, per-slot preset pairing & headless prompt/sampler compilation, scoped regexes, auto-adopt preset, contextual disclaimers, Model-Aware Coupled Sampler Spice math across all 4 regimes, 1-Tap Sampler Arena + Apply Winning Samplers, 1-Tap Self-Update, Preset-Auto-Guard Git Healer, Stitch engine, Surgical Revise (`$0` Sub Helper routing), Director Note steering, and legacy GuidedGenerations cleanup.
- `npm run test:e2e` — Headless Playwright mobile-viewport (`390×844`) smoke test verifying `#chat` virtualization safety, automatic GuidedGenerations removal, automatic `.git`-less Preset-Auto-Guard GitHub healing, Curator syncing, Steering Bar (`🎬 Note`, `✍️ Expand` + `↩ Restore`, `✈️ Silent`), 3-model concurrent Arena + `🧬 Stitch` tab commit, `$0` Sub Helper `✏️ Revise` swipe persistence, Same-Model 3-Preset Blind Arena (`Celia V5.4` vs `Freaky Frankenstein 5.8` vs `DEUS EX MACHINA V5.0`) with Megumin warning, display-regex note, mixed-preset Stitch tip, scoped regex preview, winning preset auto-adoption, 1-Tap `⬆ Update`, and 1-Tap `🎲 Sampler Arena` Blind Mode -> Reveal -> `🎛 Apply Samplers` -> Pick.
