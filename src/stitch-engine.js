import {
  applyAiOutputRegex,
  buildSwipeCommitData,
  countWords,
  resolveArenaReplaceMessageIndex,
} from './arena-runner.js';
import { applyPresetOutputRegexes } from './preset-assembler.js';

export const JOINERS = ['\n\n', '\n', ' '];
export const JOINER_LABELS = {
  '\n\n': '¶',
  '\n': '↵',
  ' ': '␣',
};

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'fig',
  'no',
  'inc',
  'ltd',
  'corp',
  'gen',
  'col',
  'lt',
  'sgt',
  'capt',
  'cmdr',
  'rev',
  'hon',
  'est',
  'approx',
  'dept',
  'vol',
]);

/**
 * Split text into paragraph blocks on blank lines (`\n\s*\n+`).
 */
export function splitParagraphs(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  return normalized
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({
      kind: 'paragraph',
      text: p,
      defaultJoiner: '\n\n',
    }));
}

/**
 * Separate spoken dialogue (`"..."`, `“...”`, `«...»`) from narration/action blocks,
 * stashing `<...>` HTML tags first so HUD markup attributes (e.g. `<details class="dem-card">`)
 * are never shattered by dialogue quote matching.
 */
export function splitDialogue(text) {
  const paragraphs = splitParagraphs(text);
  const blocks = [];
  const quoteRe = /("[^"\n]+?"|“[^”\n]+?”|«[^»\n]+?»)/g;

  for (const para of paragraphs) {
    const stashedTags = [];
    const masked = para.text.replace(/<[^>]+>/g, (tag) => {
      const idx = stashedTags.length;
      stashedTags.push(tag);
      return `\uE005TAG${idx}\uE006`;
    });
    const restoreTags = (s) =>
      s.replace(/\uE005TAG(\d+)\uE006/g, (_, idxStr) => stashedTags[Number(idxStr)] || '');

    const paraSegments = [];
    let lastIndex = 0;
    quoteRe.lastIndex = 0;
    let match;

    while ((match = quoteRe.exec(masked)) !== null) {
      const before = restoreTags(masked.slice(lastIndex, match.index)).trim();
      if (before) {
        paraSegments.push({ kind: 'narration', text: before });
      }
      const spoken = restoreTags(match[0]).trim();
      if (spoken) {
        paraSegments.push({ kind: 'dialogue', text: spoken });
      }
      lastIndex = match.index + match[0].length;
    }

    const tail = restoreTags(masked.slice(lastIndex)).trim();
    if (tail) {
      paraSegments.push({ kind: 'narration', text: tail });
    }

    if (paraSegments.length === 0) {
      paraSegments.push({ kind: 'narration', text: para.text });
    }

    paraSegments.forEach((seg, idx) => {
      blocks.push({
        kind: seg.kind,
        text: seg.text,
        defaultJoiner: idx === paraSegments.length - 1 ? '\n\n' : ' ',
      });
    });
  }

  return blocks;
}

function isAbbreviationBeforePeriod(text, periodIdx) {
  const prefix = text.slice(0, periodIdx);
  // Match multi-letter abbreviation like "Mr", "Dr", "e.g"
  const wordMatch = prefix.match(/([A-Za-z]+(?:\.[A-Za-z]+)*)$/);
  if (!wordMatch) return false;
  const token = wordMatch[1].toLowerCase();
  if (ABBREVIATIONS.has(token)) return true;
  if (token === 'e.g' || token === 'i.e' || token === 'u.s' || token === 'a.m' || token === 'p.m') {
    return true;
  }
  // Single capital letter initial (e.g. "J. K. Rowling")
  if (wordMatch[1].length === 1 && /[A-Z]/.test(wordMatch[1])) {
    return true;
  }
  return false;
}

/**
 * Smart sentence splitter preserving common abbreviations (`Dr.`, `Mr.`, `e.g.`, initials)
 * and dialogue attribution tags (`"Wait!" she shouted.` stays together, whereas
 * `"Wait!" She turned.` splits into two sentences).
 */
export function splitSentences(text) {
  const paragraphs = splitParagraphs(text);
  const blocks = [];

  for (const para of paragraphs) {
    const raw = para.text;
    const sentences = [];
    let start = 0;
    let i = 0;

    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '.' || ch === '!' || ch === '?') {
        // Consume consecutive punctuation (e.g., "...", "?!", "!!")
        let endPunct = i;
        while (
          endPunct + 1 < raw.length &&
          (raw[endPunct + 1] === '.' || raw[endPunct + 1] === '!' || raw[endPunct + 1] === '?')
        ) {
          endPunct += 1;
        }

        const isEllipsis = ch === '.' && endPunct - i >= 2;
        const isSinglePeriod = ch === '.' && endPunct === i;

        // Consume optional closing quotes / brackets / markdown emphasis right after punctuation
        let endToken = endPunct;
        let sawClosingQuote = false;
        while (endToken + 1 < raw.length && /["”»')\]*]/.test(raw[endToken + 1])) {
          if (/["”»]/.test(raw[endToken + 1])) sawClosingQuote = true;
          endToken += 1;
        }

        // Look ahead past whitespace
        let nextIdx = endToken + 1;
        while (nextIdx < raw.length && /\s/.test(raw[nextIdx])) {
          nextIdx += 1;
        }

        const atEnd = nextIdx >= raw.length;
        const hasWhitespace = nextIdx > endToken + 1;
        const nextChar = atEnd ? '' : raw[nextIdx];

        let shouldSplit = false;
        if (atEnd) {
          shouldSplit = true;
        } else if (hasWhitespace) {
          if (isSinglePeriod && isAbbreviationBeforePeriod(raw, i)) {
            shouldSplit = false;
          } else if (sawClosingQuote) {
            // Dialogue attribution tag like `"Wait!" she whispered.` starts with lowercase -> do not split
            if (/[a-z]/.test(nextChar)) {
              shouldSplit = false;
            } else {
              shouldSplit = true;
            }
          } else if (isEllipsis) {
            // Split after ellipsis only if next token starts a new sentence/quote
            shouldSplit = /[A-Z"“«*—]/.test(nextChar);
          } else {
            shouldSplit = /[A-Z0-9"“«'(*—]/.test(nextChar);
          }
        }

        if (shouldSplit) {
          const piece = raw.slice(start, endToken + 1).trim();
          if (piece) sentences.push(piece);
          start = nextIdx;
          i = nextIdx;
          continue;
        }

        i = endToken + 1;
        continue;
      }

      i += 1;
    }

    const remainder = raw.slice(start).trim();
    if (remainder) sentences.push(remainder);

    if (sentences.length === 0) {
      sentences.push(raw);
    }

    sentences.forEach((sent, idx) => {
      blocks.push({
        kind: 'sentence',
        text: sent,
        defaultJoiner: idx === sentences.length - 1 ? '\n\n' : ' ',
      });
    });
  }

  return blocks;
}

export function splitTextByGranularity(text, granularity = 'paragraphs') {
  if (granularity === 'dialogue') return splitDialogue(text);
  if (granularity === 'sentences') return splitSentences(text);
  return splitParagraphs(text);
}

/**
 * Assemble an array of stitch blocks into a single text string using each block's joiner.
 */
export function assembleStitchBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  let out = '';
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i];
    out += blk.text;
    if (i < blocks.length - 1) {
      out += JOINERS.includes(blk.joiner) ? blk.joiner : '\n\n';
    }
  }
  return out;
}

/**
 * Build normalized donor descriptors from an Arena `runState`, honoring Blind Mode labels
 * and cleaning raw donor text through permanent preset `AI_OUTPUT` regexes (e.g. stripping `<thinking>`).
 */
export function buildDonorsFromArenaRun(runState, { context = null } = {}) {
  if (!runState || !Array.isArray(runState.candidates)) return [];
  const isBlindMasked = Boolean(runState.wasBlind && !runState.revealed);
  const substituteParams =
    typeof context?.substituteParams === 'function'
      ? (s) => context.substituteParams(s)
      : null;

  return runState.candidates
    .filter((c) => c.status === 'done' && typeof c.content === 'string' && c.content.trim())
    .map((c, idx) => {
      const presetName = c.effectivePresetName || c.presetName || '';
      const baseLabel = c.modelName || c.modelId;
      const revealedLabel =
        runState.hasMixedPresets && presetName ? `${baseLabel} · ${presetName}` : baseLabel;

      let cleanedText = c.content;
      if (
        c.presetObj &&
        Array.isArray(c.presetObj?.extensions?.regex_scripts) &&
        c.presetObj.extensions.regex_scripts.length > 0
      ) {
        cleanedText = applyPresetOutputRegexes(cleanedText, {
          presetObj: c.presetObj,
          forDisplayOnly: false,
          substituteParams,
        });
      }

      return {
        id: c.id,
        modelId: c.modelId,
        presetName,
        label: isBlindMasked ? `Candidate ${c.letter}` : revealedLabel,
        shortBadge: c.letter || String(idx + 1),
        tier: c.tier || 'unknown',
        text: cleanedText,
        colorIndex: idx % 4,
      };
    });
}

/**
 * Build normalized donor descriptors from an assistant message's `swipes[]` array.
 */
export function buildDonorsFromMessageSwipes(msg) {
  if (!msg) return [];
  const rawSwipes = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes : [msg.mes || ''];
  const swipeInfo = Array.isArray(msg.swipe_info) ? msg.swipe_info : [];
  const distinctPresets = new Set(
    swipeInfo.map((info) => info?.extra?.preset).filter((p) => typeof p === 'string' && p.trim()),
  );
  const showPresetInLabel = distinctPresets.size >= 2;
  return rawSwipes
    .map((text, idx) => {
      const info = swipeInfo[idx] || {};
      const modelId = info?.extra?.model || msg?.extra?.model || '';
      const presetName = info?.extra?.preset || msg?.extra?.preset || '';
      const shortModel = modelId ? modelId.split('/').pop() : '';
      let label = shortModel ? `Swipe #${idx + 1} (${shortModel})` : `Swipe #${idx + 1}`;
      if (showPresetInLabel && presetName) {
        label = `${label} · ${presetName}`;
      }
      return {
        id: `swipe-${idx}`,
        swipeIndex: idx,
        modelId: modelId || `swipe-${idx + 1}`,
        presetName,
        label,
        shortBadge: `#${idx + 1}`,
        tier: info?.extra?.arena_tier || 'unknown',
        text: String(text || ''),
        colorIndex: idx % 4,
      };
    })
    .filter((d) => d.text.trim().length > 0);
}

/**
 * Locate the latest assistant message in `context.chat` meeting `minSwipes`.
 */
export function findLatestAssistantMessage(chat, { minSwipes = 1 } = {}) {
  if (!Array.isArray(chat)) return null;
  for (let i = chat.length - 1; i >= 0; i--) {
    const msg = chat[i];
    if (!msg || msg.is_user || msg.is_system) continue;
    const swipeCount = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
    if (swipeCount >= minSwipes && (typeof msg.mes === 'string' || swipeCount > 1)) {
      return { index: i, message: msg, swipeCount };
    }
  }
  return null;
}

/**
 * Pure, mobile-first Stitch session state machine supporting:
 * - Live granularity switching (`paragraphs` | `dialogue` | `sentences`) without losing current draft
 * - Base donor switching (`Use as Base`)
 * - 1-tap inline Swap, reorder (`↑`/`↓`), delete (`×`), insert (`+`), joiner cycle (`¶`/`↵`/`␣`)
 * - 1-tap Raw Text toggle & full Undo stack
 */
export function createStitchSession({ donors = [], granularity = 'paragraphs', initialBaseIndex = 0 } = {}) {
  let uidCounter = 1;
  const nextUid = () => `sb-${uidCounter++}`;

  const cleanDonors = donors.map((d, idx) => ({
    id: d.id || `donor-${idx}`,
    modelId: d.modelId || d.id || `donor-${idx}`,
    presetName: d.presetName || '',
    label: d.label || `Source ${idx + 1}`,
    shortBadge: d.shortBadge || String(idx + 1),
    tier: d.tier || 'unknown',
    text: String(d.text || ''),
    colorIndex: Number.isInteger(d.colorIndex) ? d.colorIndex : idx % 4,
  }));

  const state = {
    granularity: ['paragraphs', 'dialogue', 'sentences'].includes(granularity)
      ? granularity
      : 'paragraphs',
    donors: cleanDonors,
    donorBlocks: new Map(),
    baseDonorId: null,
    blocks: [],
    rawMode: false,
    rawText: '',
    undoStack: [],
  };

  function recomputeDonorBlocks() {
    state.donorBlocks = new Map();
    for (const donor of state.donors) {
      const split = splitTextByGranularity(donor.text, state.granularity).map((seg, idx) => ({
        index: idx,
        donorId: donor.id,
        donorBadge: donor.shortBadge,
        donorLabel: donor.label,
        donorColorIndex: donor.colorIndex,
        kind: seg.kind,
        text: seg.text,
        joiner: seg.defaultJoiner,
      }));
      state.donorBlocks.set(donor.id, split);
    }
  }

  function snapshot() {
    return {
      granularity: state.granularity,
      baseDonorId: state.baseDonorId,
      rawMode: state.rawMode,
      rawText: state.rawText,
      blocks: state.blocks.map((b) => ({ ...b })),
    };
  }

  function pushUndo() {
    state.undoStack.push(snapshot());
    if (state.undoStack.length > 50) {
      state.undoStack.shift();
    }
  }

  function makeBlocksFromDonor(donor) {
    const srcBlocks = state.donorBlocks.get(donor.id) || [];
    return srcBlocks.map((b) => ({
      uid: nextUid(),
      donorId: donor.id,
      donorBadge: donor.shortBadge,
      donorColorIndex: donor.colorIndex,
      kind: b.kind,
      text: b.text,
      joiner: b.joiner,
    }));
  }

  function resplitCurrentDraftToGranularity(newGranularity) {
    // If currently in rawMode, parse rawText directly
    if (state.rawMode) {
      const segments = splitTextByGranularity(state.rawText, newGranularity);
      state.blocks = segments.map((seg) => ({
        uid: nextUid(),
        donorId: 'custom',
        donorBadge: 'Edit',
        donorColorIndex: 3,
        kind: seg.kind,
        text: seg.text,
        joiner: seg.defaultJoiner,
      }));
      return;
    }

    if (newGranularity === 'paragraphs') {
      // Group consecutive blocks separated by non-paragraph joiners into paragraphs
      const grouped = [];
      let currentGroup = [];
      for (let i = 0; i < state.blocks.length; i++) {
        const blk = state.blocks[i];
        currentGroup.push(blk);
        const isLast = i === state.blocks.length - 1;
        if (isLast || blk.joiner === '\n\n') {
          const text = assembleStitchBlocks(currentGroup);
          const uniqueDonors = [...new Set(currentGroup.map((b) => b.donorId))];
          const first = currentGroup[0];
          grouped.push({
            uid: nextUid(),
            donorId: uniqueDonors.length === 1 ? first.donorId : 'mixed',
            donorBadge: uniqueDonors.length === 1 ? first.donorBadge : 'Mix',
            donorColorIndex: first.donorColorIndex,
            kind: 'paragraph',
            text,
            joiner: '\n\n',
          });
          currentGroup = [];
        }
      }
      state.blocks = grouped;
      return;
    }

    // Re-split each existing block individually so donor attribution & edits are preserved!
    const nextBlocks = [];
    for (const blk of state.blocks) {
      const pieces = splitTextByGranularity(blk.text, newGranularity);
      if (pieces.length === 0) continue;
      pieces.forEach((piece, idx) => {
        const isLastPiece = idx === pieces.length - 1;
        nextBlocks.push({
          uid: nextUid(),
          donorId: blk.donorId,
          donorBadge: blk.donorBadge,
          donorColorIndex: blk.donorColorIndex,
          kind: piece.kind,
          text: piece.text,
          joiner: isLastPiece ? blk.joiner : piece.defaultJoiner,
        });
      });
    }
    state.blocks = nextBlocks;
  }

  recomputeDonorBlocks();
  if (state.donors.length > 0) {
    const baseIdx = Math.min(Math.max(0, initialBaseIndex), state.donors.length - 1);
    const baseDonor = state.donors[baseIdx];
    state.baseDonorId = baseDonor.id;
    state.blocks = makeBlocksFromDonor(baseDonor);
    state.rawText = assembleStitchBlocks(state.blocks);
  }

  return {
    getState() {
      return state;
    },

    getDonors() {
      return state.donors;
    },

    getDonorBlocks(donorId) {
      return state.donorBlocks.get(donorId) || [];
    },

    getBlocks() {
      return state.blocks;
    },

    getGranularity() {
      return state.granularity;
    },

    isRawMode() {
      return state.rawMode;
    },

    getAssembledText() {
      return state.rawMode ? state.rawText : assembleStitchBlocks(state.blocks);
    },

    getWordCount() {
      return countWords(this.getAssembledText());
    },

    getUsedDonorIds() {
      const ids = new Set();
      for (const blk of state.blocks) {
        if (blk.donorId && blk.donorId !== 'custom' && blk.donorId !== 'mixed') {
          ids.add(blk.donorId);
        }
      }
      if (ids.size === 0 && state.baseDonorId) {
        ids.add(state.baseDonorId);
      }
      return [...ids];
    },

    getUsedDonorModelIds() {
      const idSet = new Set(this.getUsedDonorIds());
      const models = [];
      for (const d of state.donors) {
        if (idSet.has(d.id)) models.push(d.modelId || d.label);
      }
      return models.length > 0 ? models : state.donors.map((d) => d.modelId || d.label);
    },

    canUndo() {
      return state.undoStack.length > 0;
    },

    undoDepth() {
      return state.undoStack.length;
    },

    updateDonorLabels(updatedDonors) {
      const byId = new Map(updatedDonors.map((d) => [d.id, d]));
      for (const d of state.donors) {
        const fresh = byId.get(d.id);
        if (fresh) {
          d.label = fresh.label;
          d.shortBadge = fresh.shortBadge;
          d.modelId = fresh.modelId;
          d.presetName = fresh.presetName || d.presetName || '';
          d.tier = fresh.tier;
        }
      }
      recomputeDonorBlocks();
    },

    /**
     * Append newly finished Arena donors (or refresh donor metadata/text) WITHOUT resetting
     * the user's in-progress stitched blocks or undo history!
     */
    addOrUpdateDonors(incomingDonors) {
      if (!Array.isArray(incomingDonors) || incomingDonors.length === 0) return;
      const existingById = new Map(state.donors.map((d) => [d.id, d]));
      for (let i = 0; i < incomingDonors.length; i++) {
        const d = incomingDonors[i];
        if (!d?.id) continue;
        const existing = existingById.get(d.id);
        if (existing) {
          existing.label = d.label || existing.label;
          existing.shortBadge = d.shortBadge || existing.shortBadge;
          existing.modelId = d.modelId || existing.modelId;
          existing.presetName = d.presetName || existing.presetName || '';
          existing.tier = d.tier || existing.tier;
          if (typeof d.text === 'string' && d.text.trim()) {
            existing.text = d.text;
          }
        } else {
          const added = {
            id: d.id,
            modelId: d.modelId || d.id,
            presetName: d.presetName || '',
            label: d.label || `Source ${state.donors.length + 1}`,
            shortBadge: d.shortBadge || String(state.donors.length + 1),
            tier: d.tier || 'unknown',
            text: String(d.text || ''),
            colorIndex: Number.isInteger(d.colorIndex) ? d.colorIndex : state.donors.length % 4,
          };
          state.donors.push(added);
          existingById.set(added.id, added);
        }
      }
      recomputeDonorBlocks();
    },

    useAsBase(donorIdOrIndex) {
      const donor =
        typeof donorIdOrIndex === 'number'
          ? state.donors[donorIdOrIndex]
          : state.donors.find((d) => d.id === donorIdOrIndex);
      if (!donor) return false;
      pushUndo();
      state.baseDonorId = donor.id;
      state.rawMode = false;
      state.blocks = makeBlocksFromDonor(donor);
      state.rawText = assembleStitchBlocks(state.blocks);
      return true;
    },

    setGranularity(newGranularity) {
      if (!['paragraphs', 'dialogue', 'sentences'].includes(newGranularity)) return false;
      if (newGranularity === state.granularity) return false;
      pushUndo();
      state.granularity = newGranularity;
      recomputeDonorBlocks();
      resplitCurrentDraftToGranularity(newGranularity);
      state.rawText = this.getAssembledText();
      return true;
    },

    swapBlock(blockIndex, donorId, donorBlockIndex) {
      if (blockIndex < 0 || blockIndex >= state.blocks.length) return false;
      const dBlocks = state.donorBlocks.get(donorId);
      const replacement = dBlocks?.[donorBlockIndex];
      if (!replacement) return false;
      pushUndo();
      const prev = state.blocks[blockIndex];
      state.blocks[blockIndex] = {
        uid: nextUid(),
        donorId: replacement.donorId,
        donorBadge: replacement.donorBadge,
        donorColorIndex: replacement.donorColorIndex,
        kind: replacement.kind,
        text: replacement.text,
        joiner: prev.joiner,
      };
      state.rawText = assembleStitchBlocks(state.blocks);
      return true;
    },

    moveBlock(blockIndex, delta) {
      const target = blockIndex + delta;
      if (
        blockIndex < 0 ||
        blockIndex >= state.blocks.length ||
        target < 0 ||
        target >= state.blocks.length ||
        delta === 0
      ) {
        return false;
      }
      pushUndo();
      const [item] = state.blocks.splice(blockIndex, 1);
      state.blocks.splice(target, 0, item);
      state.rawText = assembleStitchBlocks(state.blocks);
      return true;
    },

    deleteBlock(blockIndex) {
      if (blockIndex < 0 || blockIndex >= state.blocks.length) return false;
      pushUndo();
      state.blocks.splice(blockIndex, 1);
      state.rawText = assembleStitchBlocks(state.blocks);
      return true;
    },

    insertBlock(afterIndex, donorId, donorBlockIndex) {
      const dBlocks = state.donorBlocks.get(donorId);
      const sourceBlk = dBlocks?.[donorBlockIndex];
      if (!sourceBlk) return false;
      pushUndo();
      const insertAt =
        typeof afterIndex === 'number' && afterIndex >= -1
          ? Math.min(afterIndex + 1, state.blocks.length)
          : state.blocks.length;
      state.blocks.splice(insertAt, 0, {
        uid: nextUid(),
        donorId: sourceBlk.donorId,
        donorBadge: sourceBlk.donorBadge,
        donorColorIndex: sourceBlk.donorColorIndex,
        kind: sourceBlk.kind,
        text: sourceBlk.text,
        joiner: sourceBlk.joiner,
      });
      state.rawText = assembleStitchBlocks(state.blocks);
      return true;
    },

    cycleJoiner(blockIndex) {
      if (blockIndex < 0 || blockIndex >= state.blocks.length) return null;
      pushUndo();
      const cur = state.blocks[blockIndex].joiner;
      const idx = JOINERS.indexOf(cur);
      const next = JOINERS[(idx + 1) % JOINERS.length];
      state.blocks[blockIndex].joiner = next;
      state.rawText = assembleStitchBlocks(state.blocks);
      return next;
    },

    toggleRawMode(forceValue = null) {
      const target = forceValue === null ? !state.rawMode : Boolean(forceValue);
      if (target === state.rawMode) return state.rawMode;
      pushUndo();
      if (target) {
        state.rawText = assembleStitchBlocks(state.blocks);
        state.rawMode = true;
      } else {
        const parsed = splitTextByGranularity(state.rawText, state.granularity);
        state.blocks = parsed.map((seg) => ({
          uid: nextUid(),
          donorId: 'custom',
          donorBadge: 'Edit',
          donorColorIndex: 3,
          kind: seg.kind,
          text: seg.text,
          joiner: seg.defaultJoiner,
        }));
        state.rawMode = false;
      }
      return state.rawMode;
    },

    setRawText(text) {
      const next = String(text ?? '');
      if (next === state.rawText) return;
      if (!state.rawMode) {
        pushUndo();
        state.rawMode = true;
      }
      state.rawText = next;
    },

    commitRawTextEdit(text) {
      pushUndo();
      state.rawMode = true;
      state.rawText = String(text ?? '');
    },

    getSwapCandidatesForBlock(blockIndex) {
      const target = state.blocks[blockIndex];
      if (!target) return [];
      const results = [];
      for (const donor of state.donors) {
        if (donor.id === target.donorId) continue;
        const list = state.donorBlocks.get(donor.id) || [];
        for (const blk of list) {
          const sameIndex = blk.index === blockIndex;
          const sameKind = blk.kind === target.kind;
          results.push({
            ...blk,
            score: (sameIndex ? 2 : 0) + (sameKind ? 1 : 0),
          });
        }
      }
      results.sort((a, b) => b.score - a.score || a.index - b.index);
      return results;
    },

    undo() {
      const prev = state.undoStack.pop();
      if (!prev) return false;
      const granularityChanged = prev.granularity !== state.granularity;
      state.granularity = prev.granularity;
      state.baseDonorId = prev.baseDonorId;
      state.rawMode = prev.rawMode;
      state.rawText = prev.rawText;
      state.blocks = prev.blocks;
      if (granularityChanged) {
        recomputeDonorBlocks();
      }
      return true;
    },
  };
}

/**
 * Commit a stitched Arena draft alongside all successful Arena candidates as native `swipes`,
 * with `swipe_id` pointing to the stitched winner and `extra.stitched = true`, `extra.donors = [...]`.
 */
export async function commitArenaStitchedResult({
  runState,
  stitchedText,
  donorIds = [],
  context,
  regexTransform = applyAiOutputRegex,
}) {
  const cleanText = String(stitchedText || '').trim();
  if (!cleanText) {
    throw new Error('Stitched draft is empty.');
  }

  if (
    runState?.chatId !== null &&
    runState?.chatId !== undefined &&
    context?.chatId !== null &&
    context?.chatId !== undefined &&
    String(runState.chatId) !== String(context.chatId)
  ) {
    throw new Error(
      'Active chat changed since this Arena run started. Switch back to that chat to commit.',
    );
  }

  const baseCommit = await buildSwipeCommitData({
    candidates: runState.candidates,
    chosenCandidateId: runState.candidates.find((c) => c.status === 'done')?.id,
    source: runState.source,
    characterName: context?.name2 || 'Assistant',
    regexTransform,
    context,
  });

  const processedStitched = await regexTransform(cleanText);
  const nowIso = new Date().toISOString();
  const uniqueDonors = [...new Set(donorIds.filter(Boolean))];

  const stitchedSwipeInfo = {
    send_date: nowIso,
    gen_started: new Date(runState.startedAt || Date.now()).toISOString(),
    gen_finished: nowIso,
    extra: {
      api: runState.source,
      arena: true,
      model: 'stitched',
      stitched: true,
      donors: uniqueDonors,
    },
  };

  const swipes = [...baseCommit.message.swipes, processedStitched];
  const swipeInfo = [...baseCommit.message.swipe_info, stitchedSwipeInfo];
  const stitchedIdx = swipes.length - 1;

  const message = {
    name: context?.name2 || 'Assistant',
    is_user: false,
    is_system: false,
    send_date: nowIso,
    mes: processedStitched,
    swipe_id: stitchedIdx,
    swipes,
    swipe_info: swipeInfo,
    extra: {
      api: runState.source,
      arena: true,
      model: 'stitched',
      stitched: true,
      donors: uniqueDonors,
    },
  };

  if (Array.isArray(context?.chat)) {
    const replaceIdx = resolveArenaReplaceMessageIndex(context.chat, runState);

    if (replaceIdx >= 0) {
      const targetMsg = context.chat[replaceIdx];
      const existingSwipes =
        Array.isArray(targetMsg.swipes) && targetMsg.swipes.length > 0
          ? [...targetMsg.swipes]
          : [targetMsg.mes || ''];
      const existingInfo = Array.isArray(targetMsg.swipe_info)
        ? [...targetMsg.swipe_info]
        : existingSwipes.map(() => ({
            send_date: targetMsg.send_date || nowIso,
            extra: {},
          }));

      const baseOffset = existingSwipes.length;
      targetMsg.swipes = [...existingSwipes, ...swipes];
      targetMsg.swipe_info = [...existingInfo, ...swipeInfo];
      targetMsg.swipe_id = baseOffset + stitchedIdx;
      targetMsg.mes = processedStitched;
      targetMsg.send_date = nowIso;
      targetMsg.extra = { ...(targetMsg.extra || {}), ...message.extra };

      if (typeof context.saveChat === 'function') {
        await context.saveChat();
      }
      if (typeof context.reloadCurrentChat === 'function') {
        await context.reloadCurrentChat();
      }
      if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_SWIPED) {
        await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, replaceIdx);
      }
      if (context?.eventSource?.emit && context?.eventTypes?.CHARACTER_MESSAGE_RENDERED) {
        await context.eventSource.emit(context.eventTypes.CHARACTER_MESSAGE_RENDERED, replaceIdx);
      }
    } else {
      context.chat.push(message);
      const newIdx = context.chat.length - 1;
      if (typeof context.saveChat === 'function') {
        await context.saveChat();
      }
      if (typeof context.addOneMessage === 'function') {
        context.addOneMessage(message);
      } else if (typeof context.reloadCurrentChat === 'function') {
        await context.reloadCurrentChat();
      }
      if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_RECEIVED) {
        await context.eventSource.emit(context.eventTypes.MESSAGE_RECEIVED, newIdx);
      }
      if (context?.eventSource?.emit && context?.eventTypes?.CHARACTER_MESSAGE_RENDERED) {
        await context.eventSource.emit(context.eventTypes.CHARACTER_MESSAGE_RENDERED, newIdx);
      }
    }
  } else if (typeof context?.saveChat === 'function') {
    await context.saveChat();
  }

  return {
    message,
    stitchedIndex: stitchedIdx,
    candidateCount: baseCommit.successful.length,
    donors: uniqueDonors,
  };
}

/**
 * Commit a stitched draft back onto an existing multi-swipe assistant message in `context.chat`.
 * Supports `Save as New Swipe` (`cleanupUnused = false`) or `Save & Clean Up` (`cleanupUnused = true`).
 */
export async function commitSwipesStitchedResult({
  messageIndex,
  stitchedText,
  donorIds = [],
  cleanupUnused = false,
  context,
  expectedChatId = null,
  expectedMessageRef = null,
  regexTransform = applyAiOutputRegex,
}) {
  const cleanText = String(stitchedText || '').trim();
  if (!cleanText) {
    throw new Error('Stitched draft is empty.');
  }

  if (
    expectedChatId !== null &&
    expectedChatId !== undefined &&
    context?.chatId !== null &&
    context?.chatId !== undefined &&
    String(expectedChatId) !== String(context.chatId)
  ) {
    throw new Error('Active chat changed since Stitch opened. Switch back before saving.');
  }

  if (!Array.isArray(context?.chat)) {
    throw new Error('Target assistant message not found in chat.');
  }

  let resolvedIndex = messageIndex;
  if (expectedMessageRef) {
    if (
      typeof resolvedIndex === 'number' &&
      resolvedIndex >= 0 &&
      context.chat[resolvedIndex] === expectedMessageRef
    ) {
      // Exact match
    } else {
      resolvedIndex = context.chat.indexOf(expectedMessageRef);
    }
  }

  if (resolvedIndex < 0 || resolvedIndex >= context.chat.length) {
    throw new Error('Target assistant message not found in chat.');
  }

  const msg = context.chat[resolvedIndex];
  if (!msg || msg.is_user || msg.is_system) {
    throw new Error('Target message is not an assistant reply.');
  }
  const processed = await regexTransform(cleanText);
  const nowIso = new Date().toISOString();
  const uniqueDonors = [...new Set(donorIds.filter(Boolean))];
  const stitchedInfo = {
    send_date: nowIso,
    extra: {
      api: msg?.extra?.api || 'nanogpt',
      model: 'stitched',
      stitched: true,
      donors: uniqueDonors,
    },
  };

  if (cleanupUnused) {
    msg.swipes = [processed];
    msg.swipe_info = [stitchedInfo];
    msg.swipe_id = 0;
  } else {
    const existingSwipes =
      Array.isArray(msg.swipes) && msg.swipes.length > 0 ? [...msg.swipes] : [msg.mes || ''];
    const existingInfo = Array.isArray(msg.swipe_info)
      ? [...msg.swipe_info]
      : existingSwipes.map(() => ({ send_date: msg.send_date || nowIso, extra: {} }));

    existingSwipes.push(processed);
    existingInfo.push(stitchedInfo);
    msg.swipes = existingSwipes;
    msg.swipe_info = existingInfo;
    msg.swipe_id = existingSwipes.length - 1;
  }

  msg.mes = processed;
  msg.send_date = nowIso;
  msg.extra = {
    ...(msg.extra || {}),
    stitched: true,
    donors: uniqueDonors,
  };

  if (typeof context.saveChat === 'function') {
    await context.saveChat();
  }
  if (typeof context.reloadCurrentChat === 'function') {
    await context.reloadCurrentChat();
  }
  if (context?.eventSource?.emit && context?.eventTypes?.MESSAGE_SWIPED) {
    await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, resolvedIndex);
  }
  if (context?.eventSource?.emit && context?.eventTypes?.CHARACTER_MESSAGE_RENDERED) {
    await context.eventSource.emit(context.eventTypes.CHARACTER_MESSAGE_RENDERED, resolvedIndex);
  }

  return {
    messageIndex: resolvedIndex,
    swipeId: msg.swipe_id,
    swipeCount: msg.swipes.length,
    cleanedUp: Boolean(cleanupUnused),
    donors: uniqueDonors,
  };
}
