/**
 * Unified Escape key + Android Back gesture (`popstate`) overlay dismissal stack.
 * Pushes at most one sentinel history state (`{ snaOverlayGuard: true }`) when any
 * NanoArena fullscreen dialog is open so Android's Back gesture closes/minimizes
 * the top overlay instead of navigating out of TauriTavern.
 */

export function createOverlayDismissManager({
  win = globalThis.window,
  doc = globalThis.document,
} = {}) {
  const stack = [];
  let listenersBound = false;

  function ensureHistoryGuard() {
    try {
      const hist = win?.history;
      if (!hist || typeof hist.pushState !== 'function') return;
      if (hist.state && hist.state.snaOverlayGuard === true) return;
      hist.pushState({ ...(hist.state && typeof hist.state === 'object' ? hist.state : {}), snaOverlayGuard: true }, '');
    } catch {
      // Ignore restricted history APIs (e.g. sandboxed iframes / opaque origins)
    }
  }

  function dismissTop(reason) {
    if (stack.length === 0) return false;
    const top = stack.pop();
    try {
      top.onDismiss?.({ reason });
    } catch {
      // Ignore handler errors
    }
    if (reason === 'popstate' && stack.length > 0) {
      // Keep a guard entry active for the remaining overlay underneath
      ensureHistoryGuard();
    }
    return true;
  }

  function ensureListeners() {
    if (listenersBound) return;
    listenersBound = true;

    doc?.addEventListener?.('keydown', (event) => {
      if (event.key !== 'Escape' || stack.length === 0) return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      dismissTop('escape');
    });

    win?.addEventListener?.('popstate', () => {
      if (stack.length === 0) return;
      dismissTop('popstate');
    });
  }

  function push(id, onDismiss) {
    if (!id || typeof onDismiss !== 'function') return;
    ensureListeners();
    const existingIdx = stack.findIndex((entry) => entry.id === id);
    if (existingIdx >= 0) {
      stack.splice(existingIdx, 1);
    }
    stack.push({ id, onDismiss });
    ensureHistoryGuard();
  }

  function remove(id) {
    if (!id) return;
    const idx = stack.findIndex((entry) => entry.id === id);
    if (idx >= 0) {
      stack.splice(idx, 1);
    }
  }

  return {
    push,
    remove,
    topId: () => (stack.length > 0 ? stack[stack.length - 1].id : null),
    size: () => stack.length,
  };
}

export const sharedOverlayDismiss = createOverlayDismissManager();
