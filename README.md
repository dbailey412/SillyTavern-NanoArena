# SillyTavern-NanoArena (`NanoGPT Curator & Arena`)

Zero-build-step client-side extension for **SillyTavern** and **TauriTavern (v2.5.1+ Android/Desktop)** that combines:

1. **NanoGPT Dual-Catalog Curator & Auto-PAYG Billing Guard**
   - Fetches both public NanoGPT catalogs (`/api/subscription/v1/models` and `/api/v1/models?detailed=true`) with 6-hour `localStorage` caching.
   - Cleanly classifies every model as **🟢 SUB · Included** vs **🟡 PAYG · $in/$out per 1M** (plus `per_request` and `varies_by_modality` models).
   - Injects a compact filter toolbar directly inside `#nanogpt_form` (`All`, `Sub`, `PAYG`, `★ Favs`, `⚙ Curate / Hide`) and syncs live `model_list` metadata into `#model_nanogpt_select`.
   - Smart clutter filters (toggleable): hides dated snapshot duplicates when a canonical/newer alias exists and hides non-RP utility models (coding, OCR, embedding, audio, guardrails) without ever hiding starred favorites or the active model.
   - **Auto-PAYG Billing Guard**: automatically turns `#nanogpt_payg_override` **OFF** for subscription models and **ON** for PAYG models whenever you switch models or Connection Profiles.

2. **Parallel Multi-Model Arena (`2–4` Concurrent Models)**
   - Runs 2–4 models simultaneously (`~1×` wall-clock wait) against the exact assembled SillyTavern prompt (preset order, character card, persona, World Info, macros, regexes) with live SSE streaming and optional reasoning display.
   - **Mobile-first drawer** (`< 768px` swipeable pill tabs + `Stack / Tabs` toggle; `>= 768px` responsive side-by-side grid), zero DOM injection inside `#chat` (100% compatible with TauriTavern `ChatSurface` virtualization).
   - **Blind Taste-Test Mode**: shuffles and masks models as `Candidate A / B / C / D` until you tap **Reveal Models** or pick a winner, tracking your personal win rates in the **Arena Leaderboard**.
   - **Native Swipes Commit**: picking a winner saves every successful candidate as a native SillyTavern swipe (`swipes` + `swipe_info` + `swipe_id`) via `SillyTavern.getContext().saveChat()`.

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

- `npm run test:unit` — Live NanoGPT API schema verification + unit tests for catalog classification, smart filters, Auto-PAYG billing guard, SSE/JSON streaming parser, blind masking, and native `swipes` commit.
- `npm run test:e2e` — Headless Playwright mobile-viewport (`390×844`) smoke test verifying `#chat` virtualization safety, Curator `#model_nanogpt_select` + `#nanogpt_payg_override` syncing, and 3-model concurrent Arena streaming + blind reveal + swipe persistence.
