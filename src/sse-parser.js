/**
 * Incremental SSE & JSON chat-completion response parser for NanoGPT / OpenAI-compatible backends.
 * Handles split network chunks, CRLF/LF line endings, `[DONE]` sentinels, `reasoning_content` /
 * `reasoning` fields, non-streaming JSON responses, and helpful NanoGPT upstream error hints.
 */

function toFiniteNonNegNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

/**
 * Normalize an OpenAI / NanoGPT `usage` payload from SSE or non-streaming JSON responses.
 */
export function extractUsageFromObject(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;

  const promptRaw = toFiniteNonNegNumber(rawUsage.prompt_tokens ?? rawUsage.input_tokens);
  const completionRaw = toFiniteNonNegNumber(
    rawUsage.completion_tokens ?? rawUsage.output_tokens,
  );
  const reasoningRaw = toFiniteNonNegNumber(
    rawUsage.reasoning_tokens ?? rawUsage.completion_tokens_details?.reasoning_tokens,
  );
  const cachedRaw = toFiniteNonNegNumber(
    rawUsage.prompt_tokens_details?.cached_tokens ??
      rawUsage.cached_tokens ??
      rawUsage.cache_read_input_tokens,
  );
  const totalRaw = toFiniteNonNegNumber(rawUsage.total_tokens);
  const costRaw = toFiniteNonNegNumber(rawUsage.cost);

  if (
    promptRaw === null &&
    completionRaw === null &&
    reasoningRaw === null &&
    cachedRaw === null &&
    totalRaw === null &&
    costRaw === null
  ) {
    return null;
  }

  const promptTokens = promptRaw ?? 0;
  const completionTokens = completionRaw ?? 0;
  const reasoningTokens = reasoningRaw ?? 0;
  const cachedTokens = cachedRaw ?? 0;
  const totalTokens = totalRaw ?? promptTokens + completionTokens;

  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    cachedTokens,
    totalTokens,
    rawCost: costRaw,
  };
}

export function extractDeltaFromChunk(obj) {
  if (!obj || typeof obj !== 'object') {
    return { content: '', reasoning: '', usage: null, error: null };
  }

  if (obj.error) {
    const msg =
      typeof obj.error === 'string'
        ? obj.error
        : obj.error.message || JSON.stringify(obj.error);
    return { content: '', reasoning: '', usage: null, error: msg };
  }

  const usage = extractUsageFromObject(obj.usage);

  const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
  if (!choice) {
    // Handle proxy/Anthropic-style streaming envelopes AND final usage-only SSE chunks (`choices: []`)
    if (typeof obj.content === 'string') {
      return { content: obj.content, reasoning: '', usage, error: null };
    }
    return { content: '', reasoning: '', usage, error: null };
  }

  const delta = choice.delta || choice.message || {};
  let content = '';
  if (typeof delta.content === 'string') {
    content = delta.content;
  } else if (Array.isArray(delta.content)) {
    content = delta.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  } else if (typeof choice.text === 'string') {
    content = choice.text;
  }

  let reasoning = '';
  if (typeof delta.reasoning_content === 'string') {
    reasoning = delta.reasoning_content;
  } else if (typeof delta.reasoning === 'string') {
    reasoning = delta.reasoning;
  } else if (typeof delta.thinking === 'string') {
    reasoning = delta.thinking;
  }

  return { content, reasoning, usage, error: null };
}

export function createSseParser({ onDelta, onDone, onError } = {}) {
  let buffer = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let finished = false;

  function processEventBlock(rawBlock) {
    const lines = rawBlock.split(/\r?\n/);
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;

    const payload = dataLines.join('\n').trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      finished = true;
      onDone?.({ content, reasoning, usage });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    const delta = extractDeltaFromChunk(parsed);
    if (delta.error) {
      onError?.(new Error(delta.error));
      return;
    }
    if (delta.usage) {
      usage = delta.usage;
    }
    if (delta.content || delta.reasoning) {
      content += delta.content;
      reasoning += delta.reasoning;
      onDelta?.({
        deltaContent: delta.content,
        deltaReasoning: delta.reasoning,
        content,
        reasoning,
        usage,
      });
    }
  }

  return {
    feed(chunkText) {
      if (finished || !chunkText) return;
      buffer += chunkText;

      // Split on blank line (\n\n or \r\n\r\n)
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const block of parts) {
        if (block.trim()) {
          processEventBlock(block);
        }
      }
    },

    flush() {
      if (!finished && buffer.trim()) {
        processEventBlock(buffer);
        buffer = '';
      }
      if (!finished) {
        finished = true;
        onDone?.({ content, reasoning, usage });
      }
      return { content, reasoning, usage };
    },

    getResult() {
      return { content, reasoning, usage };
    },
  };
}

export function parseNonStreamingJson(json) {
  const delta = extractDeltaFromChunk(json);
  if (delta.error) {
    throw new Error(delta.error);
  }
  return {
    content: delta.content,
    reasoning: delta.reasoning,
    usage: delta.usage,
  };
}

/**
 * Create a stall + wake-from-sleep watchdog around an arbitrary promise (such as
 * `fetch()`, `reader.read()`, `response.json()`, or `response.text()`).
 * Only shortens the timeout to `wakeGraceMs` when the tab/WebView was actually hidden
 * for at least `minHiddenForWakeMs` (default 10s), so brief 1-second notification pulls
 * or app switches never kill healthy deep-thinking streams.
 */
function runWithStreamWatchdog(
  runPromiseFn,
  {
    signal = null,
    chunkTimeoutMs = 75000,
    wakeGraceMs = 10000,
    minHiddenForWakeMs = undefined,
    doc = globalThis.document,
    nowFn = Date.now,
    onStallOrAbort = null,
  } = {},
) {
  if (!chunkTimeoutMs && !wakeGraceMs && !signal) {
    return runPromiseFn();
  }

  const effectiveMinHiddenMs =
    typeof minHiddenForWakeMs === 'number' && Number.isFinite(minHiddenForWakeMs)
      ? Math.max(0, minHiddenForWakeMs)
      : wakeGraceMs >= 1000
        ? 10000
        : 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let hiddenAt = doc?.visibilityState === 'hidden' ? nowFn() : 0;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof doc?.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        onStallOrAbort?.(err);
      } catch {
        // Ignore cleanup failure on half-closed WebView stream
      }
      reject(err);
    };

    const armTimer = (ms, reason) => {
      if (timer !== null) clearTimeout(timer);
      if (!ms || ms <= 0) return;
      timer = setTimeout(() => {
        // If screen is currently off/hidden, wait until user wakes the screen before declaring stall
        if (doc?.visibilityState === 'hidden') {
          if (!hiddenAt) hiddenAt = nowFn();
          armTimer(chunkTimeoutMs, reason);
          return;
        }
        const stallErr = new Error(
          reason === 'wake'
            ? 'Stream disconnected while screen was off.'
            : 'Stream stalled waiting for model tokens.',
        );
        stallErr.name = 'StreamStallError';
        stallErr.stalled = true;
        stallErr.stallReason = reason;
        fail(stallErr);
      }, ms);
    };

    function onVisibilityChange() {
      if (doc?.visibilityState === 'hidden') {
        if (!hiddenAt) hiddenAt = nowFn();
      } else if (doc?.visibilityState === 'visible' && hiddenAt > 0) {
        const hiddenDuration = Math.max(0, nowFn() - hiddenAt);
        hiddenAt = 0;
        if (hiddenDuration >= effectiveMinHiddenMs) {
          // Genuine screen-off/background sleep — give buffered chunks a grace window, then release frozen sockets
          armTimer(wakeGraceMs || 10000, 'wake');
        }
      }
    }

    function onAbort() {
      const abortErr =
        signal?.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('Aborted'), { name: 'AbortError' });
      fail(abortErr);
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }

    if (typeof doc?.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    armTimer(chunkTimeoutMs, 'timeout');

    Promise.resolve()
      .then(runPromiseFn)
      .then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
  });
}

/**
 * Wrap `fetch()` with the same pre-header stall + wake-from-sleep watchdog so sleeping
 * before the first HTTP header never hangs an Arena or Revise request forever.
 */
export async function fetchWithWatchdog(
  fetchImpl,
  url,
  init = {},
  {
    signal = init?.signal || null,
    chunkTimeoutMs = 75000,
    wakeGraceMs = 10000,
    minHiddenForWakeMs = undefined,
    doc = globalThis.document,
    nowFn = Date.now,
  } = {},
) {
  const localAc = new AbortController();
  const onExternalAbort = () => {
    try {
      localAc.abort(
        signal?.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('Aborted'), { name: 'AbortError' }),
      );
    } catch {
      // Ignore
    }
  };
  if (signal?.aborted) {
    onExternalAbort();
  } else if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    return await runWithStreamWatchdog(
      () => fetchImpl(url, { ...init, signal: localAc.signal }),
      {
        signal,
        chunkTimeoutMs,
        wakeGraceMs,
        minHiddenForWakeMs,
        doc,
        nowFn,
        onStallOrAbort(err) {
          try {
            localAc.abort(err);
          } catch {
            // Ignore
          }
        },
      },
    );
  } finally {
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Read a single chunk from `reader.read()` with an inactivity + wake-from-sleep watchdog
 * so Android WebView background suspension (screen-off) never hangs an SSE stream forever.
 */
async function readChunkWithWatchdog(
  reader,
  {
    signal = null,
    chunkTimeoutMs = 75000,
    wakeGraceMs = 10000,
    minHiddenForWakeMs = undefined,
    doc = globalThis.document,
    nowFn = Date.now,
  } = {},
) {
  return runWithStreamWatchdog(() => reader.read(), {
    signal,
    chunkTimeoutMs,
    wakeGraceMs,
    minHiddenForWakeMs,
    doc,
    nowFn,
    onStallOrAbort(err) {
      void reader.cancel?.(err);
    },
  });
}

/**
 * Consume a Fetch `Response` (streaming SSE or JSON) and deliver incremental updates.
 */
export async function readChatCompletionResponse(
  response,
  {
    onDelta,
    signal = null,
    chunkTimeoutMs = 75000,
    wakeGraceMs = 10000,
    minHiddenForWakeMs = undefined,
    doc = globalThis.document,
    nowFn = Date.now,
  } = {},
) {
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();

  if (!response.ok) {
    let rawBody = '';
    try {
      rawBody = await runWithStreamWatchdog(() => response.text(), {
        signal,
        chunkTimeoutMs,
        wakeGraceMs,
        minHiddenForWakeMs,
        doc,
        nowFn,
      });
    } catch {
      rawBody = '';
    }
    let parsedMsg = rawBody;
    try {
      const parsed = JSON.parse(rawBody);
      parsedMsg = parsed?.error?.message || parsed?.message || parsed?.error || rawBody;
    } catch {
      // Keep raw text
    }
    const err = new Error(parsedMsg || `HTTP ${response.status}`);
    err.status = response.status;
    err.rawBody = rawBody;
    throw err;
  }

  // Non-streaming JSON response
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const json = await runWithStreamWatchdog(() => response.json(), {
      signal,
      chunkTimeoutMs,
      wakeGraceMs,
      minHiddenForWakeMs,
      doc,
      nowFn,
    });
    const result = parseNonStreamingJson(json);
    if (result.content || result.reasoning) {
      onDelta?.({
        deltaContent: result.content,
        deltaReasoning: result.reasoning,
        content: result.content,
        reasoning: result.reasoning,
        usage: result.usage,
      });
    }
    return result;
  }

  // Stream SSE body if readable stream is available
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let streamError = null;
    const parser = createSseParser({
      onDelta,
      onError(err) {
        streamError = err;
      },
    });

    try {
      while (true) {
        const { value, done } = await readChunkWithWatchdog(reader, {
          signal,
          chunkTimeoutMs,
          wakeGraceMs,
          minHiddenForWakeMs,
          doc,
          nowFn,
        });
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        parser.feed(chunk);
        if (streamError) throw streamError;
      }
      const tail = decoder.decode();
      if (tail) parser.feed(tail);
      const result = parser.flush();
      if (streamError) throw streamError;
      return result;
    } catch (err) {
      try {
        await reader.cancel?.(err);
      } catch {
        // Ignore cancel failure
      }
      throw err;
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore releaseLock failure
      }
    }
  }

  // Fallback for environments returning full text body
  const text = await runWithStreamWatchdog(() => response.text(), {
    signal,
    chunkTimeoutMs,
    wakeGraceMs,
    minHiddenForWakeMs,
    doc,
    nowFn,
  });
  if (text.trim().startsWith('{')) {
    const result = parseNonStreamingJson(JSON.parse(text));
    if (result.content || result.reasoning) {
      onDelta?.({
        deltaContent: result.content,
        deltaReasoning: result.reasoning,
        content: result.content,
        reasoning: result.reasoning,
        usage: result.usage,
      });
    }
    return result;
  }

  let streamError = null;
  const parser = createSseParser({
    onDelta,
    onError(err) {
      streamError = err;
    },
  });
  parser.feed(text);
  const result = parser.flush();
  if (streamError) throw streamError;
  return result;
}

/**
 * Produce a helpful, user-facing error message + hint for common NanoGPT / API errors.
 */
export function classifyGenerationError(err, { tier = null, source = 'nanogpt' } = {}) {
  const status = err?.status || null;
  const message = String(err?.message || err || 'Request failed');
  const lower = message.toLowerCase();

  if (err?.stalled || err?.name === 'StreamStallError') {
    return {
      title: 'Stream Interrupted (Screen Sleep / Timeout)',
      message,
      hint: 'Android pauses WebView network streams while the screen is off. Tap 🔄 Retry on this card to regenerate it.',
      aborted: false,
      stalled: true,
    };
  }

  if (err?.name === 'AbortError' || lower.includes('aborted')) {
    return {
      title: 'Cancelled',
      message: 'Generation cancelled by user.',
      hint: '',
      aborted: true,
      stalled: false,
    };
  }

  const looksLikeSubRestriction =
    source === 'nanogpt' &&
    (status === 403 || status === 400 || status === 402) &&
    (tier === 'payg' ||
      lower.includes('subscription') ||
      lower.includes('payg') ||
      lower.includes('balance') ||
      lower.includes('insufficient') ||
      lower.includes('not included') ||
      lower.includes('not allowed') ||
      lower.includes('restricted'));

  if (looksLikeSubRestriction) {
    return {
      title: `NanoGPT Billing / Access (${status || 'Blocked'})`,
      message,
      hint: 'This looks like a PAYG model blocked by your NanoGPT account settings or balance. Check NanoGPT website settings (disable "Subscription-only models" restriction) or top up your PAYG balance — other Arena models continue unaffected.',
      aborted: false,
    };
  }

  if (status === 429 || lower.includes('rate limit')) {
    return {
      title: 'Rate Limited (429)',
      message,
      hint: 'Provider rate limit hit while running parallel requests. You can retry with fewer concurrent models.',
      aborted: false,
    };
  }

  return {
    title: status ? `Error (${status})` : 'Generation Error',
    message,
    hint: '',
    aborted: false,
  };
}
