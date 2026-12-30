import { countWords } from './arena-runner.js';
import { sharedOverlayDismiss } from './overlay-dismiss.js';
import {
  DISPLAY_REGEX_INFO_TEXT,
  applyPresetOutputRegexes,
} from './preset-assembler.js';
import {
  getSlotReasoningSelectSpec,
  normalizeReasoningEffort,
} from './reasoning.js';
import { runSurgicalRevise } from './revise-runner.js';
import {
  SAMPLER_PROFILE_META,
  applySamplersToActiveSettings,
} from './sampler-spice.js';
import {
  normalizeSamplerSpiceMode,
  saveExtensionSettings,
  updateArenaSlotReasoning,
} from './settings.js';
import { buildDonorsFromArenaRun, createStitchSession } from './stitch-engine.js';
import { mountStitchWorkspace } from './stitch-ui.js';
import { formatCardCostChip, formatCompactTokens } from './usage-tracker.js';
import { sharedWakeLock } from './wake-lock.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const RICH_HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?>/;

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'span',
  'div',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'main',
  'details',
  'summary',
  'blockquote',
  'q',
  'em',
  'i',
  'strong',
  'b',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'hr',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'pre',
  'code',
  'kbd',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
  'a',
  'img',
  'figure',
  'figcaption',
  'style',
  'svg',
  'path',
  'ellipse',
  'circle',
  'rect',
  'line',
  'polyline',
  'polygon',
  'g',
  'defs',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'mask',
  'use',
  'text',
  'tspan',
  'abbr',
  'time',
  'ruby',
  'rt',
  'rp',
]);

const STRIP_WITH_CONTENT_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'noscript',
  'template',
  'foreignobject',
  'meta',
  'link',
  'base',
  'title',
  'textarea',
  'select',
  'option',
]);

const ALLOWED_ATTRS = new Set([
  'id',
  'class',
  'style',
  'title',
  'open',
  'href',
  'src',
  'alt',
  'rel',
  'target',
  'colspan',
  'rowspan',
  'align',
  'dir',
  'lang',
  'role',
  'markdown',
  'viewbox',
  'xmlns',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'd',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'points',
  'width',
  'height',
  'opacity',
  'transform',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientunits',
  'gradienttransform',
  'clip-path',
  'mask',
  'preserveaspectratio',
  'xlink:href',
]);

const PURIFY_CONFIG = {
  FORCE_BODY: true,
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'base', 'meta', 'link'],
  FORBID_ATTR: ['srcdoc', 'formaction'],
  ADD_TAGS: [
    'style',
    'details',
    'summary',
    'svg',
    'path',
    'ellipse',
    'circle',
    'rect',
    'line',
    'polyline',
    'polygon',
    'g',
    'defs',
    'linearGradient',
    'radialGradient',
    'stop',
    'clipPath',
    'mask',
    'use',
    'text',
    'tspan',
    'q',
  ],
  ADD_ATTR: [
    'open',
    'target',
    'viewBox',
    'fill',
    'fill-opacity',
    'fill-rule',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'stroke-dasharray',
    'stroke-dashoffset',
    'stroke-opacity',
    'd',
    'cx',
    'cy',
    'r',
    'rx',
    'ry',
    'x',
    'y',
    'x1',
    'y1',
    'x2',
    'y2',
    'points',
    'width',
    'height',
    'opacity',
    'transform',
    'offset',
    'stop-color',
    'stop-opacity',
    'gradientUnits',
    'gradientTransform',
    'clip-path',
    'mask',
    'preserveAspectRatio',
    'aria-hidden',
    'aria-label',
    'role',
    'markdown',
  ],
};

function decodeHtmlEntitiesBasic(str) {
  return String(str ?? '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&colon;/gi, ':')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function isSafeAttributeUrl(rawValue, { hashOnly = false, allowDataImage = false } = {}) {
  const decoded = decodeHtmlEntitiesBasic(rawValue)
    .replace(/[\u0000-\u0020\u007f-\u009f]+/g, '')
    .trim();
  if (!decoded) return false;
  if (hashOnly) {
    return /^#[A-Za-z0-9_.:-]+$/.test(decoded);
  }
  if (decoded.startsWith('#')) return true;
  if (decoded.startsWith('/') && !decoded.startsWith('//')) return true;
  if (/^(?:https?|mailto):/i.test(decoded)) return true;
  if (allowDataImage && /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(decoded)) {
    return true;
  }
  return false;
}

function sanitizeInlineStyleValue(styleStr) {
  return String(styleStr ?? '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/-moz-binding\s*:[^;]+;?/gi, '')
    .replace(/behavior\s*:[^;]+;?/gi, '')
    .replace(/url\s*\(\s*(['"]?)\s*(?!#)(?:[^)]*)\)/gi, '');
}

function splitTopLevelCommas(selectorText) {
  const parts = [];
  let cur = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = '';
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < selectorText.length) {
        cur += selectorText[++i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth += 1;
      cur += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
    } else if (ch === '[') {
      bracketDepth += 1;
      cur += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function scopeSelectorList(selectorText, scopeSelector) {
  if (!scopeSelector) return selectorText;
  return splitTopLevelCommas(selectorText)
    .map((rawSel) => {
      const sel = rawSel.trim();
      if (!sel) return '';
      if (sel.includes(scopeSelector)) return sel;
      // Rewrite :root / html / body into the card scope so preset CSS variables stay isolated!
      if (/^(?::root|html|body)(?=$|[\s>+~.:[#])/i.test(sel)) {
        return sel.replace(/^(?::root|html|body)/i, scopeSelector);
      }
      // Rewrite .mes_text selectors directly onto the scoped card content container
      if (/\.mes_text\b/.test(sel)) {
        return sel.replace(/\.mes_text\b/g, scopeSelector);
      }
      return `${scopeSelector} ${sel}`;
    })
    .filter(Boolean)
    .join(', ');
}

function scopeCssBlocks(css, scopeSelector) {
  let out = '';
  let i = 0;
  const len = css.length;

  while (i < len) {
    // Preserve comments verbatim
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) {
        out += css.slice(i);
        break;
      }
      out += css.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Preserve whitespace
    if (/\s/.test(css[i])) {
      out += css[i++];
      continue;
    }

    // Find next `{` or `;` at top level (respecting quotes/comments)
    const start = i;
    let quote = '';
    let braceIdx = -1;
    let semiIdx = -1;
    while (i < len) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < len) i += 2;
        else {
          if (ch === quote) quote = '';
          i += 1;
        }
        continue;
      }
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '{') {
        braceIdx = i;
        break;
      }
      if (ch === ';') {
        semiIdx = i;
        break;
      }
      i += 1;
    }

    if (semiIdx >= 0) {
      const stmt = css.slice(start, semiIdx + 1);
      if (!/^@(?:import|charset|namespace)\b/i.test(stmt.trim())) {
        out += stmt;
      }
      i = semiIdx + 1;
      continue;
    }

    if (braceIdx < 0) {
      out += css.slice(start);
      break;
    }

    const prelude = css.slice(start, braceIdx);
    // Find matching closing `}`
    let depth = 1;
    let j = braceIdx + 1;
    quote = '';
    while (j < len && depth > 0) {
      const ch = css[j];
      if (quote) {
        if (ch === '\\' && j + 1 < len) j += 2;
        else {
          if (ch === quote) quote = '';
          j += 1;
        }
        continue;
      }
      if (ch === '/' && css[j + 1] === '*') {
        const end = css.indexOf('*/', j + 2);
        j = end < 0 ? len : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j += 1;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      j += 1;
    }

    const body = css.slice(braceIdx + 1, depth === 0 ? j - 1 : j);
    const trimmedPrelude = prelude.trim();

    if (/^@(?:media|supports|container|layer|document)\b/i.test(trimmedPrelude)) {
      out += `${prelude}{${scopeCssBlocks(body, scopeSelector)}}`;
    } else if (/^@/.test(trimmedPrelude)) {
      // Leave @keyframes, @font-face, @property untouched (not selector rules)
      out += `${prelude}{${body}}`;
    } else {
      const trailingWs = prelude.match(/\s*$/)?.[0] || '';
      const scopedPrelude = scopeSelectorList(prelude, scopeSelector);
      out += `${scopedPrelude}${trailingWs}{${body}}`;
    }
    i = j;
  }

  return out;
}

/**
 * Sanitize and optionally scope a card's embedded `<style>` CSS so preset rules targeting
 * `.mes_text`, `:root`, or global classes NEVER bleed onto sibling Arena cards or main `#chat`,
 * and strip `@import` / external `url(...)` / legacy IE `expression(...)`.
 */
export function scopeCardCss(cssText, scopeSelector = '') {
  let cleaned = String(cssText ?? '')
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    .replace(/@charset\b[^;]*(?:;|$)/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/url\s*\(\s*(['"]?)\s*(?!#)(?:[^)]*)\)/gi, 'none')
    .replace(/<\/style/gi, '');

  if (scopeSelector) {
    cleaned = scopeCssBlocks(cleaned, scopeSelector);
  }
  return cleaned;
}

function sanitizeDomTree(rootEl, scopeSelector) {
  const nodes = [...rootEl.childNodes];
  for (const node of nodes) {
    if (node.nodeType === 8) {
      // Strip HTML comments
      node.remove();
      continue;
    }
    if (node.nodeType !== 1) continue;

    const tag = node.tagName.toLowerCase();
    if (STRIP_WITH_CONTENT_TAGS.has(tag)) {
      node.remove();
      continue;
    }

    if (!ALLOWED_TAGS.has(tag)) {
      // Unwrap unknown non-dangerous wrapper tags while sanitizing their children
      sanitizeDomTree(node, scopeSelector);
      const frag = node.ownerDocument.createDocumentFragment();
      while (node.firstChild) frag.appendChild(node.firstChild);
      node.replaceWith(frag);
      continue;
    }

    if (tag === 'style') {
      node.textContent = scopeCardCss(node.textContent || '', scopeSelector);
      // Remove all attributes from <style> except benign class/id/media/type
      for (const attr of [...node.attributes]) {
        const aName = attr.name.toLowerCase();
        if (!['id', 'class', 'media', 'type'].includes(aName)) {
          node.removeAttribute(attr.name);
        }
      }
      continue;
    }

    for (const attr of [...node.attributes]) {
      const aName = attr.name.toLowerCase();
      const aVal = attr.value;

      if (aName.startsWith('on')) {
        node.removeAttribute(attr.name);
        continue;
      }

      const isAllowed =
        ALLOWED_ATTRS.has(aName) || aName.startsWith('data-') || aName.startsWith('aria-');
      if (!isAllowed) {
        node.removeAttribute(attr.name);
        continue;
      }

      if (aName === 'style') {
        const safeStyle = sanitizeInlineStyleValue(aVal);
        if (safeStyle.trim()) node.setAttribute('style', safeStyle);
        else node.removeAttribute('style');
        continue;
      }

      if (aName === 'href' || aName === 'xlink:href' || aName === 'src') {
        const isUseTag = tag === 'use';
        const isImgSrc = tag === 'img' && aName === 'src';
        if (!isSafeAttributeUrl(aVal, { hashOnly: isUseTag, allowDataImage: isImgSrc })) {
          node.removeAttribute(attr.name);
        }
        continue;
      }

      if (aName === 'target' && aVal === '_blank') {
        node.setAttribute('rel', 'noopener noreferrer');
      }
    }

    sanitizeDomTree(node, scopeSelector);
  }
}

/**
 * Pure-JS state-machine allowlist HTML sanitizer for headless Node environments without DOMParser.
 * Handles `<img/src=x/onerror=...>`, `</script >`, unclosed `<iframe srcdoc=...>`,
 * `<svg onload=...>`, entity-encoded `jav&#x09;ascript:...`, external `<use>`, and `<style>` scoping.
 */
function sanitizeHtmlTokenizerFallback(rawHtml, scopeSelector) {
  const src = String(rawHtml ?? '');
  let out = '';
  let i = 0;
  const len = src.length;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      out += src.slice(i);
      break;
    }
    if (lt > i) {
      out += src.slice(i, lt);
    }

    // HTML comment
    if (src.startsWith('<!--', lt)) {
      const endComment = src.indexOf('-->', lt + 4);
      i = endComment < 0 ? len : endComment + 3;
      continue;
    }

    // Find closing `>` respecting quoted attribute values
    let gt = -1;
    let quote = '';
    for (let j = lt + 1; j < len; j++) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = j;
        break;
      }
    }

    if (gt < 0) {
      // Unclosed tag at EOF — drop it if dangerous, otherwise escape
      const head = src.slice(lt + 1).trim();
      const tagMatch = head.match(/^\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/);
      const tagName = tagMatch ? tagMatch[1].toLowerCase() : '';
      if (STRIP_WITH_CONTENT_TAGS.has(tagName) || !ALLOWED_TAGS.has(tagName)) {
        break;
      }
      out += escapeHtml(src.slice(lt));
      break;
    }

    const inside = src.slice(lt + 1, gt);
    const isClosing = /^\s*\//.test(inside);
    const nameMatch = inside.match(/^\s*\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!nameMatch) {
      out += '&lt;';
      i = lt + 1;
      continue;
    }

    const rawTagName = nameMatch[1];
    const tagLower = rawTagName.toLowerCase();

    if (STRIP_WITH_CONTENT_TAGS.has(tagLower)) {
      if (!isClosing) {
        // Consume until matching `</tagName ...>` (handles `</script >` whitespace too!) or EOF
        const closeRe = new RegExp(`<\\/\\s*${tagLower}\\s*>`, 'gi');
        closeRe.lastIndex = gt + 1;
        const m = closeRe.exec(src);
        i = m ? m.index + m[0].length : len;
      } else {
        i = gt + 1;
      }
      continue;
    }

    if (!ALLOWED_TAGS.has(tagLower)) {
      i = gt + 1;
      continue;
    }

    if (isClosing) {
      out += `</${rawTagName}>`;
      i = gt + 1;
      continue;
    }

    if (tagLower === 'style') {
      const closeRe = /<\/\s*style\s*>/gi;
      closeRe.lastIndex = gt + 1;
      const m = closeRe.exec(src);
      const cssRaw = m ? src.slice(gt + 1, m.index) : src.slice(gt + 1);
      out += `<style>${scopeCardCss(cssRaw, scopeSelector)}</style>`;
      i = m ? m.index + m[0].length : len;
      continue;
    }

    // Parse attributes cleanly (handles `/` used as attribute delimiter like `<img/src=x/onerror=1>`)
    const attrPart = inside.slice(nameMatch[0].length);
    const selfClosing = /\/\s*$/.test(attrPart);
    const attrSrc = selfClosing ? attrPart.replace(/\/\s*$/, '') : attrPart;
    const safeAttrs = [];

    let k = 0;
    while (k < attrSrc.length) {
      while (k < attrSrc.length && /[\s/]/.test(attrSrc[k])) k += 1;
      if (k >= attrSrc.length) break;

      const nameStart = k;
      while (k < attrSrc.length && !/[\s=/>]/.test(attrSrc[k])) k += 1;
      const attrName = attrSrc.slice(nameStart, k);
      if (!attrName) {
        k += 1;
        continue;
      }

      while (k < attrSrc.length && /\s/.test(attrSrc[k])) k += 1;
      let hasValue = false;
      let attrVal = '';
      if (attrSrc[k] === '=') {
        hasValue = true;
        k += 1;
        while (k < attrSrc.length && /\s/.test(attrSrc[k])) k += 1;
        if (attrSrc[k] === '"' || attrSrc[k] === "'") {
          const q = attrSrc[k++];
          const valStart = k;
          while (k < attrSrc.length && attrSrc[k] !== q) k += 1;
          attrVal = attrSrc.slice(valStart, k);
          if (attrSrc[k] === q) k += 1;
        } else {
          const valStart = k;
          while (k < attrSrc.length && !/[\s/>]/.test(attrSrc[k])) k += 1;
          attrVal = attrSrc.slice(valStart, k);
        }
      }

      const lowerAttr = attrName.toLowerCase();
      if (lowerAttr.startsWith('on')) continue;
      if (!ALLOWED_ATTRS.has(lowerAttr) && !lowerAttr.startsWith('data-') && !lowerAttr.startsWith('aria-')) {
        continue;
      }

      if (lowerAttr === 'style') {
        const cleanedStyle = sanitizeInlineStyleValue(attrVal);
        if (cleanedStyle.trim()) safeAttrs.push(`style="${escapeHtml(cleanedStyle)}"`);
        continue;
      }

      if (lowerAttr === 'href' || lowerAttr === 'xlink:href' || lowerAttr === 'src') {
        const isUseTag = tagLower === 'use';
        const isImgSrc = tagLower === 'img' && lowerAttr === 'src';
        if (!isSafeAttributeUrl(attrVal, { hashOnly: isUseTag, allowDataImage: isImgSrc })) {
          continue;
        }
      }

      if (hasValue) {
        safeAttrs.push(`${attrName}="${escapeHtml(decodeHtmlEntitiesBasic(attrVal))}"`);
      } else {
        safeAttrs.push(attrName);
      }
    }

    const attrStr = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
    out += `<${rawTagName}${attrStr}${selfClosing ? ' /' : ''}>`;
    i = gt + 1;
  }

  return out;
}

/**
 * Sanitize rich HTML preview output (preserving preset `<style>`, `<details>`, `<summary>`,
 * `<svg>`, and `data-*` HUD attributes while blocking ALL XSS vectors even when `DOMPurify`
 * is absent AND scoping every embedded `<style>` rule to `scopeSelector` so preset CSS never
 * bleeds across Arena cards or into main `#chat`).
 */
export function sanitizeRichPreviewHtml(html, { scopeSelector = '' } = {}) {
  let working = String(html ?? '');

  if (typeof globalThis.DOMPurify?.sanitize === 'function') {
    try {
      working = globalThis.DOMPurify.sanitize(working, PURIFY_CONFIG);
    } catch {
      // Proceed to our DOM/tokenizer allowlist sanitizer below
    }
  }

  // Always run our DOM-based allowlist walker (or tokenizer fallback in headless Node)
  // to enforce strict `<use>` / URL checks AND per-card `<style>` scoping!
  if (typeof globalThis.document?.implementation?.createHTMLDocument === 'function') {
    try {
      const inertDoc = globalThis.document.implementation.createHTMLDocument('');
      const container = inertDoc.createElement('div');
      container.innerHTML = working;
      sanitizeDomTree(container, scopeSelector);
      return container.innerHTML;
    } catch {
      // Fall through to tokenizer fallback
    }
  }

  return sanitizeHtmlTokenizerFallback(working, scopeSelector);
}

/**
 * While a candidate is actively streaming, strip any trailing unclosed `<style>` or `<svg>`
 * fragment so raw CSS / XML source never flashes as prose text or inflates live wordcount.
 */
export function stripTrailingUnclosedStyleOrSvg(text) {
  let out = String(text ?? '');
  for (const tag of ['style', 'svg']) {
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
    const closeRe = new RegExp(`<\\/\\s*${tag}\\s*>`, 'gi');
    let lastOpenIdx = -1;
    let lastCloseIdx = -1;
    let m;
    while ((m = openRe.exec(out)) !== null) lastOpenIdx = m.index;
    while ((m = closeRe.exec(out)) !== null) lastCloseIdx = m.index;
    if (lastOpenIdx > lastCloseIdx) {
      out = out.slice(0, lastOpenIdx);
    }
  }
  return out;
}

function formatInlineMarkdownChunk(escaped) {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em class="sna-rp-em">$2</em>')
    .replace(/&quot;([^&\n]+?)&quot;/g, '<q class="sna-rp-quote">&quot;$1&quot;</q>')
    .replace(/“([^”\n]+?)”/g, '<q class="sna-rp-quote">“$1”</q>');
}

/**
 * HTML-aware RP response formatter for Arena comparison cards:
 * - Plain prose: formats paragraphs, quoted dialogue, bold (**text**), and italics (*text*).
 * - Regex/HUD HTML (`DEUS EX MACHINA V5`, Nemo, Sola, etc.): preserves `<style>`, `<svg>`,
 *   `<details>`, and HTML tag attributes untouched while formatting Markdown and quotes
 *   inside prose text nodes, then sanitizes and scopes CSS via `sanitizeRichPreviewHtml`.
 */
export function formatRpHtml(rawText, { scopeSelector = '' } = {}) {
  if (!rawText) return '';
  const source = String(rawText);

  if (!RICH_HTML_TAG_RE.test(source)) {
    const escaped = escapeHtml(source);
    const paragraphs = escaped.split(/\n{2,}/);
    return paragraphs
      .map((para) => {
        const html = formatInlineMarkdownChunk(para).replace(/\n/g, '<br>');
        return `<p class="sna-rp-p">${html}</p>`;
      })
      .join('');
  }

  let working = source;
  const protectedBlocks = [];
  const stashBlock = (match) => {
    const idx = protectedBlocks.length;
    protectedBlocks.push(match);
    return `\uE000SNA${idx}\uE001`;
  };

  // Protect raw CSS, SVG, pre/code, and comments from Markdown/quote mutations
  working = working
    .replace(/<!--[\s\S]*?-->/g, stashBlock)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, stashBlock)
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, stashBlock)
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre\s*>/gi, stashBlock)
    .replace(/<code\b[^>]*>[\s\S]*?<\/code\s*>/gi, stashBlock);

  const tokens = working.split(/(<[^>]+>|\uE000SNA\d+\uE001)/g);
  const blockCloseRe =
    /^<\/(?:details|summary|div|section|article|aside|header|footer|table|thead|tbody|tr|td|th|ul|ol|li|blockquote|p|h[1-6])>$/i;
  let prevWasBlockOrStyle = true;

  const formattedTokens = tokens.map((tok) => {
    if (!tok) return '';
    if (/^\uE000SNA\d+\uE001$/.test(tok)) {
      prevWasBlockOrStyle = true;
      return tok;
    }
    if (tok.startsWith('<') && tok.endsWith('>')) {
      prevWasBlockOrStyle =
        blockCloseRe.test(tok) ||
        /^<(?:details|div|section|p|ul|ol|table|blockquote)\b/i.test(tok);
      return tok;
    }

    if (!/\S/.test(tok)) {
      return prevWasBlockOrStyle ? '' : ' ';
    }

    let textChunk = tok;
    if (prevWasBlockOrStyle) {
      textChunk = textChunk.replace(/^\s*\n+/, '');
    }
    prevWasBlockOrStyle = false;

    const escaped = escapeHtml(textChunk);
    return formatInlineMarkdownChunk(escaped)
      .replace(/\n{2,}/g, '<br><br>')
      .replace(/\n/g, '<br>');
  });

  const rehydrated = formattedTokens
    .join('')
    .replace(/\uE000SNA(\d+)\uE001/g, (_, idxStr) => protectedBlocks[Number(idxStr)] || '');

  return sanitizeRichPreviewHtml(rehydrated, { scopeSelector });
}

/**
 * Compute visible candidate display header respecting Blind Taste-Test Mode.
 * In Blind Mode, model name, preset name, AND sampler recipe/profile labels are ALL
 * masked until revealed or picked!
 */
export function getCandidateDisplayMeta(
  cand,
  isBlindMasked,
  { catalogMap = null, source = 'nanogpt' } = {},
) {
  if (isBlindMasked) {
    const hasSampler = Boolean(cand?.samplerSummary || cand?.samplerProfile);
    return {
      title: `Candidate ${cand.letter}`,
      subtitle: hasSampler
        ? 'Blind Taste-Test · Model, preset & samplers hidden'
        : 'Blind Taste-Test · Model & preset hidden',
      tierBadge: '<span class="sna-badge sna-badge-muted">🙈 Blind</span>',
      presetBadge: '',
      reasoningBadge: '',
      profileBadge: '',
      samplerBadge: '',
    };
  }

  const tierBadge =
    cand.tier === 'sub'
      ? '<span class="sna-badge sna-badge-sub">🟢 SUB</span>'
      : cand.tier === 'payg'
        ? `<span class="sna-badge sna-badge-payg">🟡 PAYG${cand.priceShort ? ` · ${escapeHtml(cand.priceShort)}` : ''}</span>`
        : '<span class="sna-badge sna-badge-muted">API</span>';

  const effectivePreset = cand.effectivePresetName || cand.presetName || '';
  const warnTitle = cand.companionWarning?.message
    ? ` title="${escapeHtml(cand.companionWarning.message)}"`
    : '';
  const warnSuffix = cand.companionWarning ? ' ⚠️' : '';
  const presetBadge = effectivePreset
    ? `<span class="sna-badge sna-badge-preset${cand.companionWarning ? ' sna-badge-warn' : ''}" data-sna-role="candidate-preset-badge"${warnTitle}>Preset: ${escapeHtml(effectivePreset)}${warnSuffix}</span>`
    : '';

  const modelMeta = catalogMap?.get?.(cand.modelId) || null;
  const rSpec = getSlotReasoningSelectSpec(
    modelMeta,
    cand.modelId,
    cand.reasoningEffort ?? cand.effectiveReasoningEffort ?? null,
    { source },
  );
  let reasoningBadge = '';
  if (rSpec.showSelect) {
    const optsHtml = rSpec.options
      .map(
        (opt) =>
          `<option value="${escapeHtml(opt.value)}" ${opt.value === rSpec.selectedValue ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`,
      )
      .join('');
    reasoningBadge = `<select class="sna-slot-reasoning-select sna-card-reasoning-select" data-sna-role="card-reasoning-select" data-sna-cand-id="${escapeHtml(cand.id)}" ${cand.status === 'streaming' ? 'disabled' : ''} title="Adjust reasoning effort for this card, then tap Retry">${optsHtml}</select>`;
  } else if (cand.reasoningLabel) {
    reasoningBadge = `<span class="sna-badge ${cand.reasoningLabel.startsWith('🔒') ? 'sna-badge-reasoning-req' : 'sna-badge-muted'}" data-sna-role="candidate-reasoning-badge">${escapeHtml(cand.reasoningLabel)}</span>`;
  } else if (rSpec.lockedBadgeOnly) {
    reasoningBadge = `<span class="sna-badge sna-badge-reasoning-req" data-sna-role="candidate-reasoning-badge">${escapeHtml(rSpec.lockedLabel)}</span>`;
  }

  const profileInfo = cand.samplerProfile ? SAMPLER_PROFILE_META[cand.samplerProfile] : null;
  const profileBadge = profileInfo
    ? `<span class="sna-badge sna-badge-sampler-profile" data-sna-role="candidate-profile-badge" title="${escapeHtml(profileInfo.label)}">${escapeHtml(profileInfo.badge)}</span>`
    : '';

  const samplerBadge = cand.samplerSummary
    ? `<span class="sna-badge sna-badge-sampler" data-sna-role="candidate-sampler-badge" title="Coupled sampler recipe for this roll">🎲 ${escapeHtml(cand.samplerSummary)}</span>`
    : '';

  return {
    title: cand.modelName || cand.modelId,
    subtitle: cand.modelId,
    tierBadge,
    presetBadge,
    reasoningBadge,
    profileBadge,
    samplerBadge,
  };
}

function getCandidatePreviewText(cand, context = null, rawOverride = null) {
  let sourceText = rawOverride !== null ? String(rawOverride) : String(cand?.content || '');
  if (!sourceText) return '';

  if (cand?.status === 'streaming') {
    sourceText = stripTrailingUnclosedStyleOrSvg(sourceText);
    if (!sourceText) return '';
  }

  const substituteParams =
    typeof context?.substituteParams === 'function'
      ? (str) => context.substituteParams(str)
      : null;

  if (
    cand?.presetObj &&
    Array.isArray(cand.presetObj?.extensions?.regex_scripts) &&
    cand.presetObj.extensions.regex_scripts.length > 0
  ) {
    let regexed = applyPresetOutputRegexes(sourceText, {
      presetObj: cand.presetObj,
      forDisplayOnly: true,
      depth: 0,
      substituteParams,
    });
    if (cand.status === 'streaming') {
      regexed = stripTrailingUnclosedStyleOrSvg(regexed);
    }
    return regexed;
  }
  return sourceText;
}

/**
 * Render chat-accurate rich HTML preview for an Arena candidate card:
 * - Active-preset completed cards route through TauriTavern / SillyTavern's native
 *   `context.messageFormatting()` + sanitizer when available.
 * - Custom-preset slots (or streaming deltas / standalone hosts) apply scoped preset
 *   output regexes followed by HTML-safe Markdown + sanitizer.
 * - Scopes all embedded `<style>` rules to `[data-sna-card-id="${cand.id}"] .sna-rp-content`
 *   when `cand.id` is present so Blind Preset Arena styles never bleed across cards or `#chat`.
 */
export function renderCandidatePreviewHtml(cand, context = null, { rawOverride = null } = {}) {
  const sourceText = rawOverride !== null ? String(rawOverride) : String(cand?.content || '');
  if (!sourceText) return '';

  const scopeSelector = cand?.id ? `[data-sna-card-id="${cand.id}"] .sna-rp-content` : '';

  if (
    rawOverride === null &&
    !cand.usesCustomPreset &&
    cand.status !== 'streaming' &&
    typeof context?.messageFormatting === 'function'
  ) {
    try {
      const formatted = context.messageFormatting(
        sourceText,
        context?.name2 || '',
        false,
        false,
      );
      if (typeof formatted === 'string' && formatted.trim()) {
        return sanitizeRichPreviewHtml(formatted, { scopeSelector });
      }
    } catch {
      // Fall back cleanly to scoped regex + HTML-safe rich formatter
    }
  }

  const previewText = getCandidatePreviewText(cand, context, rawOverride);
  return formatRpHtml(previewText, { scopeSelector });
}

export function createArenaDrawerController({
  getState,
  onPickWinner,
  onCommitStitched,
  onOpenCurator,
  onRequestSwapCandidate = null,
  onPersistRun = null,
  onMinimizeRun = null,
  onDiscardRun = null,
  onHelperUsage = null,
  doc = globalThis.document,
}) {
  let drawerEl = null;
  let toastEl = null;
  let currentRun = null;
  let activeCardIndex = 0;
  let stitchModeActive = false;
  let stitchSession = null;
  let stitchWorkspace = null;
  let timerId = null;
  let rafId = null;
  let renderPending = false;
  let touchStartX = null;
  let touchStartY = 0;
  let picking = false;

  // Mounted run DOM cache for C1 zero-thrash incremental patching
  let mountedRunId = null;
  let headerStructureSig = '';
  let tabsCountMounted = -1;
  let footerMountedSig = '';
  const cardDomMap = new Map(); // cand.id -> { el, cache }

  // Per-candidate inline Revise UI state (keyed by cand.id)
  const reviseUiState = new Map();

  function getCandReviseState(candId) {
    if (!reviseUiState.has(candId)) {
      const { settings } = getState();
      reviseUiState.set(candId, {
        open: false,
        feedback: '',
        draftContent: '',
        mode: settings?.reviseModelMode === 'active' ? 'active' : 'sub_helper',
        streaming: false,
        error: '',
        abortController: null,
      });
    }
    return reviseUiState.get(candId);
  }

  function abortAllRevises() {
    for (const st of reviseUiState.values()) {
      try {
        st.abortController?.abort();
      } catch {
        // Ignore
      }
    }
    reviseUiState.clear();
  }

  function cancelScheduledRender() {
    if (rafId !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(rafId);
      } else {
        clearTimeout(rafId);
      }
      rafId = null;
    }
    renderPending = false;
  }

  function scheduleRender({ immediate = false } = {}) {
    if (!drawerEl || !currentRun || drawerEl.classList.contains('sna-hidden')) return;
    if (immediate) {
      cancelScheduledRender();
      render();
      return;
    }
    if (renderPending) return;
    renderPending = true;
    const flush = () => {
      rafId = null;
      renderPending = false;
      if (!currentRun || !drawerEl || drawerEl.classList.contains('sna-hidden')) return;
      if (stitchModeActive) {
        patchHeaderAndTabs();
        syncStitchDonorsWithoutReset();
      } else {
        render();
      }
    };
    if (typeof globalThis.requestAnimationFrame === 'function') {
      rafId = globalThis.requestAnimationFrame(flush);
    } else {
      rafId = setTimeout(flush, 16);
    }
  }

  function ensureDrawer() {
    if (drawerEl && drawerEl.isConnected) return drawerEl;

    drawerEl = doc.createElement('div');
    drawerEl.className = 'sna-arena-drawer sna-hidden';
    drawerEl.setAttribute('data-sna-component', 'arena-drawer');
    drawerEl.setAttribute('role', 'dialog');
    drawerEl.setAttribute('aria-modal', 'true');
    drawerEl.setAttribute('aria-label', 'Parallel Multi-Model Arena');

    drawerEl.innerHTML = `
      <div class="sna-arena-shell">
        <header class="sna-arena-header" data-sna-slot="header"></header>
        <nav class="sna-arena-mobile-tabs" data-sna-slot="mobile-tabs" role="tablist"></nav>
        <main class="sna-arena-cards" data-sna-slot="cards"></main>
        <section class="sna-arena-stitch-panel sna-hidden" data-sna-slot="stitch-panel"></section>
        <footer class="sna-arena-drawer-footer sna-hidden" data-sna-slot="drawer-footer"></footer>
      </div>
    `;

    // Attach to document.body (NEVER #chat!)
    doc.body.appendChild(drawerEl);

    // Track focused inputs inside drawer so mobile Gboard compact rules preserve .sna-card-body height
    drawerEl.addEventListener('focusin', (event) => {
      if (event.target?.matches?.('input, textarea')) {
        drawerEl.classList.add('sna-drawer-ime-focused');
      }
    });
    drawerEl.addEventListener('focusout', () => {
      setTimeout(() => {
        const active = doc?.activeElement;
        if (!active || !drawerEl?.contains(active) || !active.matches?.('input, textarea')) {
          drawerEl?.classList.remove('sna-drawer-ime-focused');
        }
      }, 0);
    });

    drawerEl.addEventListener('click', async (event) => {
      const btn = event.target.closest('button[data-sna-arena-action]');
      if (!btn) return;
      event.preventDefault();
      await handleAction(btn);
    });

    drawerEl.addEventListener('change', (event) => {
      const cardReasonSel = event.target.closest('select[data-sna-role="card-reasoning-select"]');
      if (cardReasonSel && currentRun) {
        const candId = cardReasonSel.dataset.snaCandId;
        const cand = currentRun.candidates.find((c) => c.id === candId);
        if (cand) {
          const nextEffort = normalizeReasoningEffort(cardReasonSel.value);
          cand.reasoningEffort = nextEffort;
          const { settings, context } = getState();
          if (cand.slotId && Array.isArray(settings?.arenaSlots)) {
            updateArenaSlotReasoning(settings, cand.slotId, nextEffort);
            saveExtensionSettings(context);
          }
          onPersistRun?.(currentRun, { immediate: true });
          showToast(
            nextEffort
              ? `🧠 ${cand.modelName || cand.modelId}: reasoning set to ${nextEffort} — tap 🔄 Retry to re-run.`
              : `🧠 ${cand.modelName || cand.modelId}: reasoning set to Auto — tap 🔄 Retry to re-run.`,
          );
        }
        return;
      }

      const spiceSel = event.target.closest('select[data-sna-arena-select="samplerSpiceMode"]');
      if (spiceSel) {
        const { settings, context } = getState();
        settings.samplerSpiceMode = normalizeSamplerSpiceMode(spiceSel.value);
        saveExtensionSettings(context);
        showToast(
          settings.samplerSpiceMode === 'off'
            ? '🎲 Sampler Spice set to Off for future runs.'
            : `🎲 Sampler Spice set to ${settings.samplerSpiceMode === 'subtle' ? 'Subtle (±10%)' : 'Wildcard (Coupled Safe-Band)'} for next run.`,
        );
        return;
      }
      const toggle = event.target.closest('input[data-sna-arena-toggle]');
      if (!toggle) return;
      const { settings, context } = getState();
      if (toggle.dataset.snaArenaToggle === 'autoAdoptWinningPreset') {
        settings.autoAdoptWinningPreset = Boolean(toggle.checked);
        saveExtensionSettings(context);
      }
    });

    drawerEl.addEventListener('input', (event) => {
      const input = event.target.closest('[data-sna-card-revise-input]');
      if (!input) return;
      const candId = input.dataset.snaCardReviseInput;
      const rst = getCandReviseState(candId);
      rst.feedback = input.value;
      const runBtn = drawerEl.querySelector(
        `button[data-sna-arena-action="revise-run"][data-sna-cand-id="${candId}"]`,
      );
      if (runBtn) runBtn.disabled = rst.streaming || !rst.feedback.trim();
    });

    // Touch swipe left/right on mobile tabs mode (with interactive/selection guards!)
    const cardsContainer = drawerEl.querySelector('[data-sna-slot="cards"]');
    cardsContainer?.addEventListener(
      'touchstart',
      (e) => {
        touchStartX = null;
        if (!e.touches || e.touches.length !== 1) return;
        if (e.target?.closest?.('input, textarea, select, pre, code, table, button')) return;
        if (String(globalThis.getSelection?.() || '').length > 0) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      },
      { passive: true },
    );

    cardsContainer?.addEventListener(
      'touchend',
      (e) => {
        if (
          touchStartX === null ||
          !currentRun ||
          stitchModeActive ||
          !e.changedTouches ||
          e.changedTouches.length !== 1
        ) {
          touchStartX = null;
          return;
        }
        if (String(globalThis.getSelection?.() || '').length > 0) {
          touchStartX = null;
          return;
        }
        const { settings } = getState();
        if (settings.mobileArenaLayout === 'stack') {
          touchStartX = null;
          return;
        }
        const dx = e.changedTouches[0].clientX - touchStartX;
        const dy = e.changedTouches[0].clientY - touchStartY;
        touchStartX = null;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          if (dx < 0 && activeCardIndex < currentRun.candidates.length - 1) {
            activeCardIndex += 1;
            currentRun.activeCardIndex = activeCardIndex;
            onPersistRun?.(currentRun, { immediate: true });
            render();
          } else if (dx > 0 && activeCardIndex > 0) {
            activeCardIndex -= 1;
            currentRun.activeCardIndex = activeCardIndex;
            onPersistRun?.(currentRun, { immediate: true });
            render();
          }
        }
      },
      { passive: true },
    );

    return drawerEl;
  }

  function showToast(message) {
    if (!doc?.body) return;
    if (!toastEl || !toastEl.isConnected) {
      toastEl = doc.createElement('div');
      toastEl.className = 'sna-toast';
      toastEl.setAttribute('data-sna-component', 'toast');
      doc.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.classList.add('sna-toast-visible');
    clearTimeout(toastEl._hideTimer);
    toastEl._hideTimer = setTimeout(() => {
      toastEl?.classList.remove('sna-toast-visible');
    }, 4500);
  }

  function syncStitchDonorsWithoutReset() {
    if (!currentRun || !stitchSession) return;
    const { context } = getState();
    const donors = buildDonorsFromArenaRun(currentRun, { context });
    if (donors.length < 2) return;
    stitchSession.addOrUpdateDonors(donors);
    stitchWorkspace?.render();
  }

  function ensureStitchMounted() {
    if (!drawerEl || !currentRun) return;
    const panel = drawerEl.querySelector('[data-sna-slot="stitch-panel"]');
    if (!panel) return;

    const { context } = getState();
    const donors = buildDonorsFromArenaRun(currentRun, { context });
    if (donors.length < 2) return;

    if (!stitchSession) {
      stitchSession = createStitchSession({
        donors,
        granularity: 'paragraphs',
        initialBaseIndex: 0,
      });
      stitchWorkspace = mountStitchWorkspace({
        container: panel,
        session: stitchSession,
        commitLabel: '✓ Commit Stitched Response',
        showCleanupButton: false,
        doc,
        async onCommit({ text, donors: usedDonors }) {
          if (picking) return;
          picking = true;
          try {
            currentRun.abortAll();
            abortAllRevises();
            currentRun.revealed = true;
            const res = await onCommitStitched?.(currentRun, {
              text,
              donors: usedDonors,
            });
            discardRun({ notifyHost: false });
            if (res) {
              showToast(
                `Committed stitched response (${res.candidateCount} candidates also saved as swipes)!`,
              );
            }
          } catch (err) {
            showToast(`Failed to save stitched response: ${err?.message || err}`);
          } finally {
            picking = false;
          }
        },
      });
    } else {
      // Append newly finished cards or sync labels/revised text WITHOUT wiping in-progress Stitch edits!
      stitchSession.addOrUpdateDonors(donors);
      stitchWorkspace?.render();
    }
  }

  async function runCandidateRevise(candId) {
    if (!currentRun) return;
    const cand = currentRun.candidates.find((c) => c.id === candId);
    if (!cand || cand.status !== 'done') return;

    const rst = getCandReviseState(candId);
    if (rst.streaming || !rst.feedback.trim()) return;

    const { settings, context, catalogMap, openaiMod } = getState();
    const baseText = cand.content;
    if (typeof cand.originalContent !== 'string') {
      cand.originalContent = baseText;
    }

    rst.streaming = true;
    rst.draftContent = '';
    rst.error = '';
    rst.abortController = new AbortController();
    render();

    try {
      const res = await runSurgicalRevise({
        originalText: baseText,
        feedback: rst.feedback,
        modeOverride: rst.mode,
        catalogMap,
        settings,
        context,
        openaiMod,
        signal: rst.abortController.signal,
        onDelta({ content }) {
          // NEVER blank cand.content on reasoning-only SSE deltas! Stream into draftContent only.
          if (!content) return;
          rst.draftContent = content;
          const cardRef = cardDomMap.get(cand.id);
          if (cardRef) {
            const draftHtml = renderCandidatePreviewHtml(cand, context, { rawOverride: content });
            const contentEl = cardRef.el.querySelector('.sna-rp-content');
            if (contentEl) {
              contentEl.innerHTML = draftHtml;
            }
            const wcEl = cardRef.el.querySelector('[data-sna-wordcount]');
            if (wcEl) wcEl.textContent = `${countWords(draftHtml || content)}w`;
          }
        },
      });
      if (res?.costInfo) {
        onHelperUsage?.({
          helperAction: 'revise',
          modelId: res.modelId,
          costInfo: res.costInfo,
        });
      }
      if (res.content && res.content.trim()) {
        cand.content = res.content;
        cand.revisedContent = res.content;
        cand.isShowingRevised = true;
        cand.revisionFeedback = rst.feedback.trim();
        cand.revisionModelId = res.modelId;
        cand.wordCount = countWords(res.content);
        rst.open = false;
        rst.feedback = '';
        rst.draftContent = '';
        onPersistRun?.(currentRun, { immediate: true });
        if (stitchSession) {
          syncStitchDonorsWithoutReset();
        }
      } else {
        // Reasoning exhausted or empty response -> keep untouched baseText cleanly!
        cand.content = baseText;
        rst.draftContent = '';
        rst.error = 'Revise returned no text — original draft preserved.';
      }
    } catch (err) {
      // Restore untouched baseText cleanly on abort or error (never bricks card!)
      cand.content = baseText;
      rst.draftContent = '';
      if (err?.name !== 'AbortError') {
        rst.error = err?.message || String(err);
      }
    } finally {
      rst.streaming = false;
      rst.draftContent = '';
      rst.abortController = null;
      // Invalidate cached card content key so clean cand.content renders immediately
      const cardRef = cardDomMap.get(cand.id);
      if (cardRef) cardRef.cache.contentSig = '';
      render();
    }
  }

  async function handleAction(btn) {
    const action = btn.dataset.snaArenaAction;
    if (!currentRun && action !== 'close' && action !== 'discard') return;
    const { settings, context } = getState();

    // Closing via `✕` minimizes the drawer WITHOUT aborting in-flight streams or clearing saved results!
    if (action === 'close') {
      minimize({ showNotice: true });
      return;
    }
    if (action === 'discard') {
      discardRun({ notifyHost: true });
      showToast('Discarded Arena run.');
      return;
    }
    if (action === 'cancel-all') {
      currentRun.abortAll();
      onPersistRun?.(currentRun, { immediate: true });
      render();
      return;
    }
    if (action === 'abort-card') {
      const candId = btn.dataset.snaCandId;
      currentRun.abortCandidate(candId);
      render();
      return;
    }
    if (action === 'retry-card') {
      const candId = btn.dataset.snaCandId;
      const rst = getCandReviseState(candId);
      if (rst.streaming) return;
      if (typeof currentRun?.retryCandidate === 'function') {
        rst.open = false;
        rst.draftContent = '';
        rst.error = '';
        void currentRun.retryCandidate(candId);
        render();
        startTicker();
      }
      return;
    }
    if (action === 'swap-card-model') {
      const candId = btn.dataset.snaCandId;
      const rst = getCandReviseState(candId);
      if (rst.streaming) return;
      const cand = currentRun?.candidates?.find?.((c) => c.id === candId);
      if (!cand) return;
      const idx = currentRun.candidates.indexOf(cand);
      if (idx >= 0) {
        activeCardIndex = idx;
        currentRun.activeCardIndex = idx;
      }
      minimize({ showNotice: false });
      if (typeof onRequestSwapCandidate === 'function') {
        onRequestSwapCandidate(currentRun, cand);
      } else {
        onOpenCurator?.();
      }
      return;
    }
    if (action === 'reveal') {
      currentRun.revealed = true;
      onPersistRun?.(currentRun, { immediate: true });
      if (stitchModeActive) ensureStitchMounted();
      render();
      return;
    }
    if (action === 'toggle-layout') {
      settings.mobileArenaLayout = settings.mobileArenaLayout === 'stack' ? 'tabs' : 'stack';
      saveExtensionSettings(context);
      render();
      return;
    }
    if (action === 'select-tab') {
      const idx = Number(btn.dataset.snaIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < currentRun.candidates.length) {
        stitchModeActive = false;
        activeCardIndex = idx;
        currentRun.activeCardIndex = idx;
        onPersistRun?.(currentRun, { immediate: true });
        render();
      }
      return;
    }
    if (action === 'open-stitch-tab') {
      const doneCount = currentRun.candidates.filter(
        (c) => c.status === 'done' && c.content.trim(),
      ).length;
      if (doneCount < 2) return;
      stitchModeActive = !stitchModeActive || btn.dataset.snaForceOpen === '1';
      if (stitchModeActive) {
        ensureStitchMounted();
      }
      render();
      return;
    }
    if (action === 'edit-lineup') {
      // Minimize (keep uncommitted results resumable at top of Curator!) and open Curator
      minimize({ showNotice: false });
      onOpenCurator?.();
      return;
    }
    if (action === 'revise-toggle') {
      const candId = btn.dataset.snaCandId;
      const rst = getCandReviseState(candId);
      if (rst.streaming) return;
      rst.open = !rst.open;
      rst.error = '';
      render();
      if (rst.open) {
        drawerEl
          ?.querySelector?.(`[data-sna-card-revise-input="${candId}"]`)
          ?.focus?.();
      }
      return;
    }
    if (action === 'revise-mode') {
      const candId = btn.dataset.snaCandId;
      const rst = getCandReviseState(candId);
      if (rst.streaming) return;
      rst.mode = btn.dataset.snaReviseMode === 'active' ? 'active' : 'sub_helper';
      render();
      return;
    }
    if (action === 'revise-run') {
      await runCandidateRevise(btn.dataset.snaCandId);
      return;
    }
    if (action === 'revise-stop') {
      const rst = getCandReviseState(btn.dataset.snaCandId);
      rst.abortController?.abort();
      return;
    }
    if (action === 'revise-revert') {
      const candId = btn.dataset.snaCandId;
      const cand = currentRun.candidates.find((c) => c.id === candId);
      if (!cand || typeof cand.originalContent !== 'string') return;
      if (cand.isShowingRevised) {
        cand.content = cand.originalContent;
        cand.isShowingRevised = false;
      } else if (typeof cand.revisedContent === 'string') {
        cand.content = cand.revisedContent;
        cand.isShowingRevised = true;
      }
      cand.wordCount = countWords(cand.content);
      onPersistRun?.(currentRun, { immediate: true });
      if (stitchSession) syncStitchDonorsWithoutReset();
      render();
      return;
    }
    if (action === 'apply-samplers') {
      const candId = btn.dataset.snaCandId;
      const cand = currentRun.candidates.find((c) => c.id === candId);
      if (!cand || !cand.samplerOverrides || Object.keys(cand.samplerOverrides).length === 0) return;
      const { context: ctx, openaiMod } = getState();
      const res = applySamplersToActiveSettings(cand.samplerOverrides, {
        context: ctx,
        openaiMod,
        doc,
        regime: cand.samplerRegime || null,
      });
      if (res.applied) {
        showToast(`🎛 Applied samplers to active settings: ${cand.samplerSummary || res.summary}`);
      } else {
        showToast('No sampler overrides available to apply.');
      }
      return;
    }
    if (action === 'pick') {
      if (picking) return;
      const candId = btn.dataset.snaCandId;
      picking = true;
      try {
        currentRun.abortAll();
        abortAllRevises();
        currentRun.revealed = true;
        currentRun.pickedCandidateId = candId;
        const result = await onPickWinner?.(currentRun, candId);
        discardRun({ notifyHost: false });
        if (result?.winner) {
          const tierTag =
            result.winner.tier === 'sub'
              ? 'SUB'
              : result.winner.tier === 'payg'
                ? 'PAYG'
                : 'API';
          const swipeNote =
            result.otherCount > 0
              ? ` — ${result.otherCount} other response${result.otherCount === 1 ? '' : 's'} saved as swipes!`
              : '!';
          const presetNote = result.adoptedPreset
            ? ` · Active preset switched to ${result.adoptedPreset}`
            : result.winner.effectivePresetName && currentRun?.hasMixedPresets
              ? ` · Preset: ${result.winner.effectivePresetName}`
              : '';
          showToast(
            `Picked ${result.winner.modelName || result.winner.modelId} (${tierTag})${presetNote}${swipeNote}`,
          );
        }
      } catch (err) {
        showToast(`Failed to save response: ${err?.message || err}`);
      } finally {
        picking = false;
      }
    }
  }

  function startTicker() {
    stopTicker();
    timerId = setInterval(() => {
      if (!currentRun) {
        stopTicker();
        return;
      }
      const anyStreaming = currentRun.candidates.some((c) => c.status === 'streaming');
      if (!anyStreaming) {
        stopTicker();
        return;
      }
      const now = Date.now();
      for (const c of currentRun.candidates) {
        if (c.status === 'streaming') {
          c.elapsedMs = now - c.startedAt;
        }
      }
      if (drawerEl && !drawerEl.classList.contains('sna-hidden')) {
        renderTimersOnly();
      }
    }, 200);
  }

  function stopTicker() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function renderTimersOnly() {
    if (!drawerEl || !currentRun) return;
    for (const cand of currentRun.candidates) {
      const ref = cardDomMap.get(cand.id);
      const timerEl = ref?.timerEl || drawerEl.querySelector(`[data-sna-timer="${cand.id}"]`);
      if (timerEl) {
        timerEl.textContent = `${(cand.elapsedMs / 1000).toFixed(1)}s`;
      }
    }
  }

  function patchHeaderAndTabs() {
    if (!drawerEl || !currentRun) return;
    const { settings } = getState();
    const layout = settings.mobileArenaLayout === 'stack' ? 'stack' : 'tabs';
    const isBlindMasked = Boolean(currentRun.wasBlind && !currentRun.revealed);
    const anyStreaming = currentRun.candidates.some((c) => c.status === 'streaming');
    const doneCount = currentRun.candidates.filter(
      (c) => c.status === 'done' && c.content.trim().length > 0,
    ).length;
    const canStitch = doneCount >= 2;
    const curSpice = normalizeSamplerSpiceMode(settings.samplerSpiceMode);

    const headerSlot = drawerEl.querySelector('[data-sna-slot="header"]');
    if (headerSlot) {
      const sig = [
        currentRun.id,
        isBlindMasked ? 1 : 0,
        anyStreaming ? 1 : 0,
        canStitch ? 1 : 0,
        stitchModeActive ? 1 : 0,
        layout,
        curSpice,
        currentRun.hasMixedPresets ? 1 : 0,
        currentRun.hasCustomPreset ? 1 : 0,
        currentRun.hasSamplerSpice ? 1 : 0,
        currentRun.hasSamplerProfiles ? 1 : 0,
        currentRun.isReroll ? 1 : 0,
      ].join('|');

      if (sig !== headerStructureSig) {
        headerStructureSig = sig;
        const presetHeaderPill =
          currentRun.hasMixedPresets || currentRun.hasCustomPreset
            ? isBlindMasked
              ? '<span class="sna-chip">🎭 Blind Preset Test</span>'
              : '<span class="sna-chip">🎭 Preset Arena</span>'
            : '';
        const samplerHeaderPill = currentRun.hasSamplerSpice
          ? isBlindMasked
            ? '<span class="sna-chip">🎲 Blind Sampler Test</span>'
            : currentRun.hasSamplerProfiles
              ? '<span class="sna-chip">🎲 Sampler Arena</span>'
              : '<span class="sna-chip">🎲 Spice On</span>'
          : '';
        const rerollPill = currentRun.isReroll
          ? '<span class="sna-chip" data-sna-role="reroll-pill" title="Empty chat bar: rerolling the latest AI reply as new swipes">🔄 Reroll</span>'
          : '';

        headerSlot.innerHTML = `
          <div class="sna-arena-header-left">
            <strong class="sna-arena-heading">⚔️ Parallel Arena</strong>
            <span class="sna-arena-progress" data-sna-role="arena-progress">${doneCount}/${currentRun.candidates.length} ready</span>
            ${rerollPill}
            ${presetHeaderPill}
            ${samplerHeaderPill}
          </div>
          <div class="sna-arena-header-actions">
            <select
              class="sna-select-compact sna-spice-select"
              data-sna-arena-select="samplerSpiceMode"
              title="Sampler Spice mode for next Arena run"
              aria-label="Sampler Spice mode"
            >
              <option value="off" ${curSpice === 'off' ? 'selected' : ''}>🎲 Spice: Off</option>
              <option value="subtle" ${curSpice === 'subtle' ? 'selected' : ''}>🎲 Subtle (±10%)</option>
              <option value="wildcard" ${curSpice === 'wildcard' ? 'selected' : ''}>🎲 Wildcard</option>
            </select>
            ${
              canStitch
                ? `<button type="button" class="sna-btn sna-btn-sm ${stitchModeActive ? 'sna-btn-primary' : 'sna-btn-accent'}" data-sna-arena-action="open-stitch-tab">${stitchModeActive ? '← Cards' : '🧬 Stitch'}</button>`
                : ''
            }
            ${
              isBlindMasked
                ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-accent" data-sna-arena-action="reveal">👁 Reveal Models</button>`
                : ''
            }
            ${
              !stitchModeActive
                ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost sna-mobile-only" data-sna-arena-action="toggle-layout">
                    ${layout === 'stack' ? '▤ Tabs View' : '☰ Stack View'}
                  </button>`
                : ''
            }
            ${
              anyStreaming
                ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-danger" data-sna-arena-action="cancel-all">■ Cancel All</button>`
                : `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="edit-lineup">⚙ Lineup</button>`
            }
            <button type="button" class="sna-btn sna-btn-sm sna-btn-ghost sna-btn-discard" data-sna-arena-action="discard" title="Abort and discard this Arena run">🗑 Discard</button>
            <button type="button" class="sna-btn sna-btn-icon" data-sna-arena-action="close" title="Minimize Arena (keeps results &amp; streams active)" aria-label="Minimize Arena">✕</button>
          </div>
        `;
      } else {
        const progEl = headerSlot.querySelector('[data-sna-role="arena-progress"]');
        if (progEl) progEl.textContent = `${doneCount}/${currentRun.candidates.length} ready`;
      }
    }

    const tabsSlot = drawerEl.querySelector('[data-sna-slot="mobile-tabs"]');
    if (tabsSlot) {
      tabsSlot.classList.toggle('sna-hidden', layout === 'stack' && !stitchModeActive);
      const expectedTabs = currentRun.candidates.length;
      if (tabsCountMounted !== expectedTabs) {
        tabsCountMounted = expectedTabs;
        tabsSlot.innerHTML = currentRun.candidates
          .map(
            (_, idx) => `
              <button
                type="button"
                class="sna-arena-tab"
                data-sna-arena-action="select-tab"
                data-sna-index="${idx}"
                role="tab"
              ></button>
            `,
          )
          .join('') +
          `<button
            type="button"
            class="sna-arena-tab sna-arena-tab-stitch sna-hidden"
            data-sna-arena-action="open-stitch-tab"
            data-sna-force-open="1"
            role="tab"
          >🧬 Stitch</button>`;
      }

      const candTabBtns = tabsSlot.querySelectorAll('button[data-sna-arena-action="select-tab"]');
      currentRun.candidates.forEach((cand, idx) => {
        const btn = candTabBtns[idx];
        if (!btn) return;
        const meta = getCandidateDisplayMeta(cand, isBlindMasked);
        const statusDot =
          cand.status === 'streaming'
            ? '⏳'
            : cand.status === 'done'
              ? '✓'
              : cand.status === 'aborted'
                ? '■'
                : '⚠';
        const profileShort =
          cand.samplerProfile && SAMPLER_PROFILE_META[cand.samplerProfile]
            ? SAMPLER_PROFILE_META[cand.samplerProfile].shortLabel
            : '';
        const fullLabel = isBlindMasked
          ? `${statusDot} Candidate ${cand.letter}`
          : currentRun.hasSamplerProfiles && profileShort
            ? `${statusDot} ${cand.letter}: ${profileShort}`
            : currentRun.hasMixedPresets && cand.effectivePresetName
              ? `${statusDot} ${cand.letter}: ${cand.effectivePresetName}`
              : `${statusDot} ${cand.letter}: ${meta.title}`;
        const shortLabel = isBlindMasked
          ? `${statusDot} ${cand.letter}`
          : currentRun.hasSamplerProfiles && profileShort
            ? `${statusDot} ${cand.letter}: ${profileShort}`
            : currentRun.hasMixedPresets && cand.effectivePresetName
              ? `${statusDot} ${cand.letter}: ${cand.effectivePresetName}`
              : `${statusDot} ${cand.letter}: ${meta.title}`;
        const isActive = !stitchModeActive && idx === activeCardIndex;

        if (btn.textContent !== shortLabel) btn.textContent = shortLabel;
        if (btn.title !== fullLabel) btn.title = fullLabel;
        btn.classList.toggle('sna-arena-tab-active', isActive);
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      });

      const stitchTabBtn = tabsSlot.querySelector('button.sna-arena-tab-stitch');
      if (stitchTabBtn) {
        stitchTabBtn.classList.toggle('sna-hidden', !canStitch);
        stitchTabBtn.classList.toggle('sna-arena-tab-active', stitchModeActive);
        stitchTabBtn.setAttribute('aria-selected', stitchModeActive ? 'true' : 'false');
      }
    }
  }

  function ensureCardDomMounted(cardsSlot) {
    if (mountedRunId === currentRun.id && cardDomMap.size === currentRun.candidates.length) {
      return;
    }

    mountedRunId = currentRun.id;
    cardDomMap.clear();
    cardsSlot.innerHTML = '';

    for (const cand of currentRun.candidates) {
      const article = doc.createElement('article');
      article.className = 'sna-arena-card';
      article.dataset.snaCardId = cand.id;
      article.dataset.snaCardLetter = cand.letter;

      article.innerHTML = `
        <div class="sna-card-header">
          <div class="sna-card-identity">
            <div class="sna-card-title-row">
              <span class="sna-letter-pill">${escapeHtml(cand.letter)}</span>
              <span class="sna-card-title"></span>
            </div>
            <div class="sna-card-subtitle"></div>
          </div>
          <div class="sna-card-badges">
            <span class="sna-card-meta-badges" data-sna-card-part="meta-badges"></span>
            <span class="sna-chip" data-sna-timer="${escapeHtml(cand.id)}">0.0s</span>
            <span class="sna-chip" data-sna-wordcount="${escapeHtml(cand.id)}">0w</span>
            <span class="sna-chip sna-chip-cost sna-hidden" data-sna-cost="${escapeHtml(cand.id)}"></span>
          </div>
        </div>

        <div class="sna-card-body">
          <details class="sna-reasoning-box sna-hidden" data-sna-card-part="reasoning">
            <summary data-sna-card-part="reasoning-summary">🧠 Reasoning</summary>
            <div class="sna-reasoning-text" data-sna-card-part="reasoning-text"></div>
          </details>
          <div class="sna-card-banners" data-sna-card-part="banners"></div>
          <div class="sna-card-error sna-hidden" data-sna-card-part="error"></div>
          <div class="sna-rp-content mes_text" data-sna-card-part="content">
            <div class="sna-streaming-placeholder">Generating response…</div>
          </div>
        </div>

        <div class="sna-card-revise-slot" data-sna-card-part="revise"></div>
        <div class="sna-card-footer" data-sna-card-part="footer"></div>
      `;

      cardsSlot.appendChild(article);
      cardDomMap.set(cand.id, {
        el: article,
        titleEl: article.querySelector('.sna-card-title'),
        subtitleEl: article.querySelector('.sna-card-subtitle'),
        metaBadgesEl: article.querySelector('[data-sna-card-part="meta-badges"]'),
        timerEl: article.querySelector('[data-sna-timer]'),
        wcEl: article.querySelector('[data-sna-wordcount]'),
        costEl: article.querySelector('[data-sna-cost]'),
        reasoningDetailsEl: article.querySelector('[data-sna-card-part="reasoning"]'),
        reasoningSummaryEl: article.querySelector('[data-sna-card-part="reasoning-summary"]'),
        reasoningTextEl: article.querySelector('[data-sna-card-part="reasoning-text"]'),
        bannersEl: article.querySelector('[data-sna-card-part="banners"]'),
        errorEl: article.querySelector('[data-sna-card-part="error"]'),
        contentEl: article.querySelector('[data-sna-card-part="content"]'),
        reviseSlotEl: article.querySelector('[data-sna-card-part="revise"]'),
        footerEl: article.querySelector('[data-sna-card-part="footer"]'),
        cache: {
          headerSig: '',
          reasoningLen: -1,
          bannersSig: '',
          contentSig: '',
          errorSig: '',
          reviseSig: '',
          footerSig: '',
          lastWordCount: -1,
          lastCostSig: '',
        },
      });
    }
  }

  function patchSingleCard(cand, idx, isBlindMasked, context) {
    const ref = cardDomMap.get(cand.id);
    if (!ref) return;
    const { el, cache } = ref;
    const isMobileActive = idx === activeCardIndex;

    el.className = `sna-arena-card ${isMobileActive ? 'sna-arena-card-active' : ''} sna-status-${cand.status}`;

    // 1. Header identity & badges (only update if metadata/blind state changed)
    const { catalogMap } = getState();
    const headerSig = [
      isBlindMasked ? 1 : 0,
      cand.status === 'streaming' ? 1 : 0,
      cand.modelId,
      cand.modelName,
      cand.tier,
      cand.priceShort,
      cand.effectivePresetName,
      cand.reasoningEffort || '',
      cand.effectiveReasoningEffort || '',
      cand.reasoningLabel,
      cand.samplerProfile,
      cand.samplerSummary,
      cand.companionWarning?.kind || '',
      catalogMap?.has?.(cand.modelId) ? 1 : 0,
    ].join('|');
    if (headerSig !== cache.headerSig) {
      cache.headerSig = headerSig;
      const meta = getCandidateDisplayMeta(cand, isBlindMasked, {
        catalogMap,
        source: currentRun?.source || 'nanogpt',
      });
      ref.titleEl.textContent = meta.title;
      ref.subtitleEl.textContent = meta.subtitle;
      ref.metaBadgesEl.innerHTML = [
        meta.tierBadge,
        meta.presetBadge,
        meta.reasoningBadge,
        meta.profileBadge,
        meta.samplerBadge,
      ]
        .filter(Boolean)
        .join('');
    }

    // Timer updates lightweight textContent
    const elapsedStr = `${(cand.elapsedMs / 1000).toFixed(1)}s`;
    if (ref.timerEl.textContent !== elapsedStr) {
      ref.timerEl.textContent = elapsedStr;
    }

    // Subtle per-card cost chip on completed/stopped Arena cards (respecting Blind Mode)
    const showCostChip = Boolean(
      !isBlindMasked &&
        (cand.status === 'done' || cand.status === 'aborted') &&
        cand.costInfo,
    );
    const costLabel = showCostChip ? formatCardCostChip(cand.costInfo) : '';
    const costSig = showCostChip
      ? `${costLabel}|${cand.costInfo.billingMode}|${cand.costInfo.promptTokens}|${cand.costInfo.completionTokens}`
      : '';
    if (ref.costEl && costSig !== cache.lastCostSig) {
      cache.lastCostSig = costSig;
      if (costLabel) {
        ref.costEl.textContent = costLabel;
        ref.costEl.className = `sna-chip sna-chip-cost ${
          cand.costInfo.billingMode === 'sub' ? 'sna-chip-cost-sub' : 'sna-chip-cost-payg'
        }`;
        ref.costEl.title = `${formatCompactTokens(cand.costInfo.promptTokens)} in · ${formatCompactTokens(cand.costInfo.completionTokens)} out${cand.costInfo.isExactTokens ? ' (exact)' : ' (est)'}`;
      } else {
        ref.costEl.textContent = '';
        ref.costEl.className = 'sna-chip sna-chip-cost sna-hidden';
        ref.costEl.title = '';
      }
    }

    const canPick = cand.status === 'done' && cand.content.trim().length > 0;
    const rst = getCandReviseState(cand.id);
    const hasOriginal = typeof cand.originalContent === 'string';
    const isErrorOrAbort = cand.status === 'error' || cand.status === 'aborted';

    // 2. Persistent <details> Reasoning box (NEVER recreates DOM node -> keeps open state!)
    const reasoningStr = !isErrorOrAbort && cand.reasoning ? cand.reasoning : '';
    if (reasoningStr.length !== cache.reasoningLen) {
      cache.reasoningLen = reasoningStr.length;
      if (reasoningStr) {
        ref.reasoningDetailsEl.classList.remove('sna-hidden');
        ref.reasoningSummaryEl.textContent = `🧠 Reasoning (${reasoningStr.length} chars)`;
        ref.reasoningTextEl.textContent = reasoningStr;
      } else {
        ref.reasoningDetailsEl.classList.add('sna-hidden');
      }
    }

    // 3. Banners (partial / revised / missing preset)
    const bannersSig = isErrorOrAbort
      ? 'none'
      : [
          cand.partial ? cand.partialNotice : '',
          hasOriginal && cand.isShowingRevised ? cand.revisionFeedback || '1' : '',
          cand.missingPresetWarning || '',
        ].join('|');
    if (bannersSig !== cache.bannersSig) {
      cache.bannersSig = bannersSig;
      if (isErrorOrAbort) {
        ref.bannersEl.innerHTML = '';
      } else {
        const parts = [];
        if (cand.missingPresetWarning) {
          parts.push(
            `<div class="sna-callout sna-callout-warn" data-sna-role="missing-preset-banner">⚠️ ${escapeHtml(cand.missingPresetWarning)}</div>`,
          );
        }
        if (cand.partial && cand.partialNotice) {
          parts.push(
            `<div class="sna-callout sna-callout-warn sna-partial-banner" data-sna-role="partial-banner">⚠️ ${escapeHtml(cand.partialNotice)}</div>`,
          );
        }
        if (hasOriginal && cand.isShowingRevised) {
          parts.push(
            `<div class="sna-revised-banner">✏️ Revised${cand.revisionFeedback ? `: "${escapeHtml(cand.revisionFeedback)}"` : ''}</div>`,
          );
        }
        ref.bannersEl.innerHTML = parts.join('');
      }
    }

    // 4. Error vs Content (dirty-checked so already-finished sibling cards do ZERO work!)
    const canRetry = typeof currentRun?.retryCandidate === 'function';
    const canSwap =
      typeof onRequestSwapCandidate === 'function' ||
      typeof currentRun?.swapCandidateModel === 'function';
    if (isErrorOrAbort) {
      const errSig = `${cand.status}|${cand.error?.title || ''}|${cand.error?.message || ''}|${cand.error?.hint || ''}|${canRetry ? 1 : 0}|${canSwap ? 1 : 0}`;
      if (errSig !== cache.errorSig) {
        cache.errorSig = errSig;
        ref.errorEl.innerHTML = `
          <strong>${escapeHtml(cand.error?.title || 'Error')}</strong>
          <p>${escapeHtml(cand.error?.message || 'Generation failed.')}</p>
          ${cand.error?.hint ? `<p class="sna-card-hint">💡 ${escapeHtml(cand.error.hint)}</p>` : ''}
          ${
            canSwap || canRetry
              ? `<div class="sna-error-actions">
                  ${
                    canSwap
                      ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-primary" data-sna-arena-action="swap-card-model" data-sna-cand-id="${escapeHtml(cand.id)}">⇄ Swap Model &amp; Retry</button>`
                      : ''
                  }
                  ${
                    canRetry
                      ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="retry-card" data-sna-cand-id="${escapeHtml(cand.id)}">🔄 Retry Same</button>`
                      : ''
                  }
                </div>`
              : ''
          }
        `;
      }
      ref.errorEl.classList.remove('sna-hidden');
      ref.contentEl.classList.add('sna-hidden');
      if (cache.lastWordCount !== cand.wordCount) {
        cache.lastWordCount = cand.wordCount;
        ref.wcEl.textContent = `${cand.wordCount}w`;
      }
    } else {
      if (cache.errorSig) {
        cache.errorSig = '';
        ref.errorEl.innerHTML = '';
      }
      ref.errorEl.classList.add('sna-hidden');
      ref.contentEl.classList.remove('sna-hidden');

      const activeDisplayText =
        rst.streaming && rst.draftContent ? rst.draftContent : cand.content;
      const contentSig = `${cand.status}|${rst.streaming ? 1 : 0}|${activeDisplayText.length}|${activeDisplayText.slice(-32)}`;
      if (contentSig !== cache.contentSig) {
        cache.contentSig = contentSig;
        const renderedHtml = activeDisplayText
          ? renderCandidatePreviewHtml(cand, context, {
              rawOverride: rst.streaming && rst.draftContent ? rst.draftContent : null,
            })
          : '';
        ref.contentEl.innerHTML = renderedHtml
          ? renderedHtml
          : '<div class="sna-streaming-placeholder">Generating response…</div>';
        const displayWordCount = renderedHtml ? countWords(renderedHtml) : cand.wordCount;
        if (cache.lastWordCount !== displayWordCount) {
          cache.lastWordCount = displayWordCount;
          ref.wcEl.textContent = `${displayWordCount}w`;
        }
      }
    }

    // 5. Inline Revise Panel (NEVER destroys focused input while sibling cards stream!)
    const showRevisePanel = Boolean(canPick && rst.open);
    const reviseSig = showRevisePanel
      ? `open|${rst.mode}|${rst.streaming ? 1 : 0}|${rst.error}`
      : 'closed';
    if (reviseSig !== cache.reviseSig) {
      cache.reviseSig = reviseSig;
      if (!showRevisePanel) {
        ref.reviseSlotEl.innerHTML = '';
      } else {
        const existingInput = ref.reviseSlotEl.querySelector('[data-sna-card-revise-input]');
        const hadFocus = Boolean(existingInput && doc?.activeElement === existingInput);
        const selStart = hadFocus ? existingInput.selectionStart : null;
        const selEnd = hadFocus ? existingInput.selectionEnd : null;

        ref.reviseSlotEl.innerHTML = `
          <div class="sna-inline-revise-box" data-sna-role="card-revise-panel">
            <div class="sna-inline-revise-modes">
              <button
                type="button"
                class="sna-pill ${rst.mode === 'sub_helper' ? 'sna-pill-active' : ''}"
                data-sna-arena-action="revise-mode"
                data-sna-cand-id="${escapeHtml(cand.id)}"
                data-sna-revise-mode="sub_helper"
                ${rst.streaming ? 'disabled' : ''}
              >🟢 Sub Helper ($0)</button>
              <button
                type="button"
                class="sna-pill ${rst.mode === 'active' ? 'sna-pill-active' : ''}"
                data-sna-arena-action="revise-mode"
                data-sna-cand-id="${escapeHtml(cand.id)}"
                data-sna-revise-mode="active"
                ${rst.streaming ? 'disabled' : ''}
              >Active Model</button>
            </div>
            <input
              type="text"
              class="sna-steer-note-input"
              data-sna-card-revise-input="${escapeHtml(cand.id)}"
              value="${escapeHtml(rst.feedback)}"
              placeholder="Keep everything, just…"
              ${rst.streaming ? 'disabled' : ''}
            />
            ${rst.error ? `<div class="sna-card-error">${escapeHtml(rst.error)}</div>` : ''}
            <div class="sna-inline-revise-actions">
              ${
                rst.streaming
                  ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-danger" data-sna-arena-action="revise-stop" data-sna-cand-id="${escapeHtml(cand.id)}">■ Stop</button>`
                  : `<button type="button" class="sna-btn sna-btn-sm sna-btn-primary" data-sna-arena-action="revise-run" data-sna-cand-id="${escapeHtml(cand.id)}" ${rst.feedback.trim() ? '' : 'disabled'}>▶ Run Revise</button>`
              }
              <button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="revise-toggle" data-sna-cand-id="${escapeHtml(cand.id)}" ${rst.streaming ? 'disabled' : ''}>Cancel</button>
            </div>
          </div>
        `;

        if (hadFocus && !rst.streaming) {
          const freshInput = ref.reviseSlotEl.querySelector('[data-sna-card-revise-input]');
          freshInput?.focus?.();
          if (typeof selStart === 'number' && typeof freshInput?.setSelectionRange === 'function') {
            try {
              freshInput.setSelectionRange(selStart, selEnd ?? selStart);
            } catch {
              // Ignore
            }
          }
        }
      }
    }

    // 6. Card Footer (only rebuild when action states actually change!)
    const hasStreamedText = Boolean(cand.content && cand.content.trim().length > 0);
    const hasSamplers = Boolean(
      canPick &&
        !isBlindMasked &&
        cand.samplerOverrides &&
        Object.keys(cand.samplerOverrides).length > 0,
    );
    const footerSig = [
      cand.status,
      hasStreamedText ? 1 : 0,
      canPick ? 1 : 0,
      rst.open ? 1 : 0,
      rst.streaming ? 1 : 0,
      canRetry ? 1 : 0,
      canSwap ? 1 : 0,
      cand.partial ? 1 : 0,
      hasSamplers ? 1 : 0,
      hasOriginal ? 1 : 0,
      cand.isShowingRevised ? 1 : 0,
    ].join('|');

    if (footerSig !== cache.footerSig) {
      cache.footerSig = footerSig;
      if (cand.status === 'streaming') {
        ref.footerEl.innerHTML = `<button type="button" class="sna-btn sna-btn-danger sna-btn-block" data-sna-arena-action="abort-card" data-sna-cand-id="${escapeHtml(cand.id)}">${hasStreamedText ? '■ Stop &amp; Keep Draft' : '■ Abort'}</button>`;
      } else {
        ref.footerEl.innerHTML = `
          <div class="sna-card-footer-row">
            <button type="button" class="sna-btn sna-btn-primary sna-card-pick-btn" data-sna-arena-action="pick" data-sna-cand-id="${escapeHtml(cand.id)}" ${canPick && !rst.streaming ? '' : 'disabled'}>✓ Choose</button>
            <button type="button" class="sna-btn sna-btn-sm ${rst.open ? 'sna-btn-accent' : ''}" data-sna-arena-action="revise-toggle" data-sna-cand-id="${escapeHtml(cand.id)}" ${canPick && !rst.streaming ? '' : 'disabled'}>✏️ Revise</button>
            ${
              canRetry
                ? `<button type="button" class="sna-btn sna-btn-sm ${cand.partial || cand.status === 'error' || cand.status === 'aborted' ? 'sna-btn-accent' : 'sna-btn-ghost'}" data-sna-arena-action="retry-card" data-sna-cand-id="${escapeHtml(cand.id)}" ${rst.streaming ? 'disabled' : ''} title="Re-run just this candidate slot">🔄 Retry</button>`
                : ''
            }
            ${
              canSwap
                ? `<button type="button" class="sna-btn sna-btn-sm ${cand.status === 'error' || cand.status === 'aborted' ? 'sna-btn-accent' : 'sna-btn-ghost'}" data-sna-arena-action="swap-card-model" data-sna-cand-id="${escapeHtml(cand.id)}" ${rst.streaming ? 'disabled' : ''} title="Swap just this slot to a different model and regenerate">⇄ Swap</button>`
                : ''
            }
            ${
              hasSamplers
                ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="apply-samplers" data-sna-cand-id="${escapeHtml(cand.id)}" title="Apply Samplers to Active Settings">🎛 Apply Samplers</button>`
                : ''
            }
            ${
              hasOriginal
                ? `<button type="button" class="sna-btn sna-btn-sm sna-btn-ghost" data-sna-arena-action="revise-revert" data-sna-cand-id="${escapeHtml(cand.id)}" ${rst.streaming ? 'disabled' : ''} title="Toggle between original and revised version">${cand.isShowingRevised ? '↩ Original' : '↪ Revised'}</button>`
                : ''
            }
          </div>
        `;
      }
    }
  }

  function render() {
    if (!drawerEl || !currentRun) return;
    const { settings, context } = getState();
    const layout = settings.mobileArenaLayout === 'stack' ? 'stack' : 'tabs';
    const isBlindMasked = Boolean(currentRun.wasBlind && !currentRun.revealed);

    patchHeaderAndTabs();

    const cardsSlot = drawerEl.querySelector('[data-sna-slot="cards"]');
    const stitchPanel = drawerEl.querySelector('[data-sna-slot="stitch-panel"]');
    const footerSlot = drawerEl.querySelector('[data-sna-slot="drawer-footer"]');

    if (footerSlot) {
      const showPresetFooter = Boolean(
        !stitchModeActive && (currentRun.hasMixedPresets || currentRun.hasCustomPreset),
      );
      footerSlot.classList.toggle('sna-hidden', !showPresetFooter);
      const nextFooterSig = showPresetFooter
        ? `show|${settings.autoAdoptWinningPreset !== false ? 1 : 0}`
        : 'hide';
      if (nextFooterSig !== footerMountedSig) {
        footerMountedSig = nextFooterSig;
        if (showPresetFooter) {
          footerSlot.innerHTML = `
            <label class="sna-arena-adopt-toggle" title="${escapeHtml(DISPLAY_REGEX_INFO_TEXT)}">
              <input
                type="checkbox"
                data-sna-arena-toggle="autoAdoptWinningPreset"
                ${settings.autoAdoptWinningPreset !== false ? 'checked' : ''}
              />
              <span>Switch active preset to winner</span>
            </label>
            <span class="sna-arena-footer-note" data-sna-role="display-regex-note">${escapeHtml(DISPLAY_REGEX_INFO_TEXT)}</span>
          `;
        }
      }
    }

    if (stitchPanel) {
      stitchPanel.classList.toggle('sna-hidden', !stitchModeActive);
    }
    if (cardsSlot) {
      cardsSlot.classList.toggle('sna-hidden', stitchModeActive);
    }

    if (stitchModeActive) {
      ensureStitchMounted();
      return;
    }

    if (cardsSlot) {
      const nextClass = `sna-arena-cards sna-layout-${layout} sna-cols-${currentRun.candidates.length}`;
      if (cardsSlot.className !== nextClass) {
        cardsSlot.className = nextClass;
      }
      ensureCardDomMounted(cardsSlot);
      currentRun.candidates.forEach((cand, idx) => {
        patchSingleCard(cand, idx, isBlindMasked, context);
      });
    }
  }

  function openRun(runState, { initialCardIndex = 0 } = {}) {
    ensureDrawer();
    // Abort & release any prior active run before replacing it (prevents orphaned streams/wake locks!)
    if (currentRun && currentRun.id !== runState.id) {
      try {
        currentRun.abortAll?.();
      } catch {
        // Ignore
      }
      if (currentRun.id) {
        void sharedWakeLock.release(currentRun.id);
      }
    }

    currentRun = runState;
    activeCardIndex = Math.min(
      Math.max(0, Number(initialCardIndex) || 0),
      Math.max(0, (runState?.candidates?.length || 1) - 1),
    );
    currentRun.activeCardIndex = activeCardIndex;
    stitchModeActive = false;
    stitchSession = null;
    stitchWorkspace = null;
    mountedRunId = null;
    headerStructureSig = '';
    tabsCountMounted = -1;
    footerMountedSig = '';
    cardDomMap.clear();
    abortAllRevises();
    picking = false;

    drawerEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('arena-drawer', () => minimize({ showNotice: true }));
    render();
    startTicker();
  }

  function resumeRun(runState, { focusCardIndex = null } = {}) {
    ensureDrawer();
    const desiredIdx = Number.isInteger(focusCardIndex)
      ? focusCardIndex
      : Number.isInteger(runState?.activeCardIndex)
        ? runState.activeCardIndex
        : null;
    if (!currentRun || currentRun.id !== runState.id) {
      openRun(runState, { initialCardIndex: desiredIdx ?? 0 });
      return;
    }
    if (desiredIdx !== null) {
      activeCardIndex = Math.min(
        Math.max(0, desiredIdx),
        Math.max(0, (runState?.candidates?.length || 1) - 1),
      );
      currentRun.activeCardIndex = activeCardIndex;
      stitchModeActive = false;
    }
    drawerEl.classList.remove('sna-hidden');
    sharedOverlayDismiss.push('arena-drawer', () => minimize({ showNotice: true }));
    render();
    startTicker();
  }

  function updateRun(runState, { immediate = false } = {}) {
    if (!currentRun || currentRun.id !== runState.id) return;
    currentRun = runState;
    if (drawerEl && !drawerEl.classList.contains('sna-hidden')) {
      scheduleRender({ immediate });
    }
  }

  /**
   * Minimize / hide the Arena drawer WITHOUT destroying `currentRun`, aborting streams,
   * or deleting the `localStorage` recovery snapshot.
   */
  function minimize({ showNotice = false } = {}) {
    cancelScheduledRender();
    sharedOverlayDismiss.remove('arena-drawer');
    drawerEl?.classList.remove('sna-drawer-ime-focused');
    drawerEl?.classList.add('sna-hidden');
    if (currentRun) {
      onMinimizeRun?.(currentRun);
      if (showNotice) {
        const anyStreaming = currentRun.candidates.some((c) => c.status === 'streaming');
        showToast(
          anyStreaming
            ? 'Arena minimized (streams continue in background) — tap ⚔️ → ↩ Resume Last Arena.'
            : 'Arena minimized — tap ⚔️ → ↩ Resume Last Arena to reopen.',
        );
      }
    }
  }

  /**
   * Explicitly abort all streams, clear active run state & mounted DOM, and close drawer.
   */
  function discardRun({ notifyHost = false } = {}) {
    const oldRun = currentRun;
    cancelScheduledRender();
    stopTicker();
    abortAllRevises();
    sharedOverlayDismiss.remove('arena-drawer');
    if (oldRun) {
      try {
        oldRun.abortAll?.();
      } catch {
        // Ignore
      }
      if (oldRun.id) {
        void sharedWakeLock.release(oldRun.id);
      }
    }
    currentRun = null;
    stitchModeActive = false;
    stitchSession = null;
    stitchWorkspace = null;
    mountedRunId = null;
    headerStructureSig = '';
    tabsCountMounted = -1;
    footerMountedSig = '';
    cardDomMap.clear();
    drawerEl?.classList.remove('sna-drawer-ime-focused');
    drawerEl?.classList.add('sna-hidden');
    if (notifyHost) {
      onDiscardRun?.(oldRun);
    }
  }

  return {
    openRun,
    resumeRun,
    updateRun,
    minimize,
    discardRun,
    close: minimize,
    showToast,
    getCurrentRun: () => currentRun,
    isOpen: () => Boolean(currentRun && drawerEl && !drawerEl.classList.contains('sna-hidden')),
  };
}
