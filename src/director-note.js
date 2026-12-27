/**
 * Pure helper: inject an ephemeral 1-turn Director Note into a chat-completion `messages` array
 * at `depth` from the bottom (default `depth = 0` appends at the end) with configurable `role`.
 * Returns a new array when `mutate = false`, or mutates in place when `mutate = true`.
 */
export function injectDirectorNoteIntoMessages(
  messages,
  note,
  { role = 'system', depth = 0, mutate = false } = {},
) {
  const cleanNote = String(note || '').trim();
  if (!Array.isArray(messages)) return [];
  if (!cleanNote) return mutate ? messages : [...messages];

  const target = mutate ? messages : [...messages];
  const validRole = role === 'user' ? 'user' : 'system';
  const safeDepth = Number.isInteger(depth) && depth >= 0 ? depth : 0;
  const insertIdx = Math.max(0, target.length - safeDepth);

  target.splice(insertIdx, 0, {
    role: validRole,
    content: `[Director's Note for this turn only: ${cleanNote}]`,
  });

  return target;
}

/**
 * Shared ephemeral 1-turn Director Note store used by BOTH single-model Send
 * (`CHAT_COMPLETION_PROMPT_READY`) and Parallel Arena (`arena-runner.js`).
 */
export function createDirectorNoteStore({ onChange = null } = {}) {
  let currentNote = '';
  let boundEventSource = null;

  const store = {
    get() {
      return currentNote;
    },
    hasNote() {
      return currentNote.trim().length > 0;
    },
    set(value, { silent = false } = {}) {
      currentNote = String(value ?? '');
      if (!silent) {
        onChange?.(currentNote);
      }
    },
    clear({ silent = false } = {}) {
      if (!currentNote) return;
      currentNote = '';
      if (!silent) {
        onChange?.(currentNote);
      }
    },
    consume() {
      const trimmed = currentNote.trim();
      if (trimmed) {
        currentNote = '';
        onChange?.(currentNote);
      }
      return trimmed;
    },
    bindPromptReadyListener(context, getSettings) {
      const eventSource = context?.eventSource;
      const promptReadyEvt = context?.eventTypes?.CHAT_COMPLETION_PROMPT_READY;
      if (!eventSource || !promptReadyEvt || typeof eventSource.on !== 'function') return false;
      if (boundEventSource === eventSource) return true;
      boundEventSource = eventSource;

      eventSource.on(promptReadyEvt, (eventData) => {
        // Never consume during dryRun (Parallel Arena consumes it right after prompt capture)
        if (eventData?.dryRun) return;
        const note = store.consume();
        if (!note) return;
        const targetChat = Array.isArray(eventData?.chat)
          ? eventData.chat
          : Array.isArray(eventData?.messages)
            ? eventData.messages
            : null;
        if (!targetChat) return;
        const settings = typeof getSettings === 'function' ? getSettings() : {};
        injectDirectorNoteIntoMessages(targetChat, note, {
          role: settings?.directorNoteRole || 'system',
          depth: settings?.directorNoteDepth ?? 0,
          mutate: true,
        });
      });
      return true;
    },
  };

  return store;
}
