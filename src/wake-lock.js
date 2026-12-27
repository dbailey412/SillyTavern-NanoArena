/**
 * Automatic Screen Wake Lock manager for active Arena & Revise SSE streams on mobile devices.
 * Prevents Android WebView from auto-sleeping mid-generation due to screen inactivity timeout,
 * re-acquires on visibility return if streams are still active, and releases immediately once idle.
 */

export function createWakeLockController({
  nav = globalThis.navigator,
  doc = globalThis.document,
} = {}) {
  const activeTokens = new Set();
  let sentinel = null;
  let acquiring = false;
  let pendingReacquire = false;
  let listenerBound = false;

  async function requestSentinel() {
    if (sentinel && sentinel.released) {
      sentinel = null;
    }
    if (acquiring) {
      if (activeTokens.size > 0 && (!doc?.visibilityState || doc.visibilityState === 'visible')) {
        pendingReacquire = true;
      }
      return;
    }
    if ((sentinel && !sentinel.released) || activeTokens.size === 0) return;
    if (!nav?.wakeLock || typeof nav.wakeLock.request !== 'function') return;
    if (doc?.visibilityState && doc.visibilityState !== 'visible') return;

    acquiring = true;
    pendingReacquire = false;
    try {
      const lock = await nav.wakeLock.request('screen');
      if (activeTokens.size === 0) {
        try {
          await lock.release?.();
        } catch {
          // Ignore
        }
        return;
      }
      sentinel = lock;
      sentinel.addEventListener?.('release', () => {
        if (sentinel === lock) {
          sentinel = null;
        }
      });
    } catch {
      // Wake Lock rejected (e.g. low battery saver or background tab) — non-fatal
    } finally {
      acquiring = false;
      if (
        pendingReacquire &&
        activeTokens.size > 0 &&
        (!sentinel || sentinel.released) &&
        (!doc?.visibilityState || doc.visibilityState === 'visible')
      ) {
        pendingReacquire = false;
        void requestSentinel();
      }
    }
  }

  function ensureVisibilityListener() {
    if (listenerBound || typeof doc?.addEventListener !== 'function') return;
    listenerBound = true;
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'visible' && activeTokens.size > 0) {
        if (sentinel && sentinel.released) {
          sentinel = null;
        }
        if (acquiring) {
          pendingReacquire = true;
        } else if (!sentinel) {
          void requestSentinel();
        }
      }
    });
  }

  async function acquire(token = 'default') {
    activeTokens.add(token);
    ensureVisibilityListener();
    await requestSentinel();
  }

  async function release(token = 'default') {
    activeTokens.delete(token);
    if (activeTokens.size === 0 && sentinel) {
      const current = sentinel;
      sentinel = null;
      try {
        await current.release?.();
      } catch {
        // Ignore
      }
    }
  }

  return {
    acquire,
    release,
    isActive: () => Boolean(sentinel && !sentinel.released),
    activeCount: () => activeTokens.size,
  };
}

export const sharedWakeLock = createWakeLockController();
