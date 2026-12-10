import type { ChatMessage, SessionUserPromptEntry } from '@shared/protocol';

export interface TextSelectionState {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: 'forward' | 'backward' | 'none' | null;
  shiftKey: boolean;
}

export interface TextSelectionTarget {
  start: number;
  end: number;
  direction: 'forward' | 'backward' | 'none';
}

export interface ComposerHistoryState {
  /** Offset from the newest sent user message (`0` = latest, `history.length - 1` = oldest loaded); `null` = draft mode. */
  offsetFromEnd: number | null;
  /** Unsent text saved immediately before entering history browsing. */
  draftSnapshot: string;
}

export const INITIAL_COMPOSER_HISTORY_STATE: ComposerHistoryState = {
  offsetFromEnd: null,
  draftSnapshot: '',
};

/**
 * When switching sessions while actively browsing recalled history (`offsetFromEnd !== null`),
 * withdraws the previous session's recalled prompt and restores the user's unsent draft snapshot.
 * Normal unsent drafts (`offsetFromEnd === null`) are preserved untouched.
 */
export function resolveComposerSessionSwitch(
  historyState: ComposerHistoryState,
  currentText: string
): { state: ComposerHistoryState; nextText: string; restoredDraft: boolean } {
  if (historyState.offsetFromEnd === null) {
    return { state: INITIAL_COMPOSER_HISTORY_STATE, nextText: currentText, restoredDraft: false };
  }
  return {
    state: INITIAL_COMPOSER_HISTORY_STATE,
    nextText: historyState.draftSnapshot,
    restoredDraft: true,
  };
}

export interface ComposerHistoryStepInput {
  direction: 'up' | 'down';
  state: ComposerHistoryState;
  history: readonly string[];
  currentText: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface ComposerHistoryStepResult {
  state: ComposerHistoryState;
  nextText: string;
  caretPos: number;
}

/**
 * Works around a Chromium/Blink `<textarea>` quirk on Windows where pressing `Ctrl + ArrowLeft`
 * at the beginning of a line (immediately after `\n`) gets stuck on the newline boundary instead
 * of moving up to the previous line.
 *
 * Returns the next selection range ONLY when the active caret is immediately after `\n`;
 * returns `null` everywhere else so native word-jump navigation remains untouched.
 */
export function computeCtrlLeftAcrossNewline(
  state: TextSelectionState
): TextSelectionTarget | null {
  const { text, selectionStart, selectionEnd, selectionDirection, shiftKey } = state;

  if (!shiftKey) {
    if (selectionStart !== selectionEnd) return null;
    if (selectionStart <= 0 || text[selectionStart - 1] !== '\n') return null;
    const nextPos = selectionStart - 1;
    return { start: nextPos, end: nextPos, direction: 'none' };
  }

  const isForward = selectionDirection === 'forward' && selectionStart !== selectionEnd;
  const anchor = isForward ? selectionStart : selectionEnd;
  const focus = isForward ? selectionEnd : selectionStart;
  if (focus <= 0 || text[focus - 1] !== '\n') return null;

  const nextFocus = focus - 1;
  if (nextFocus <= anchor) {
    return { start: nextFocus, end: anchor, direction: 'backward' };
  }
  return { start: anchor, end: nextFocus, direction: 'forward' };
}

function extractLoadedUserEntries(messages: readonly ChatMessage[] | undefined): SessionUserPromptEntry[] {
  if (!messages || messages.length === 0) return [];
  const entries: SessionUserPromptEntry[] = [];
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const textParts: string[] = [];
    for (const block of msg.blocks) {
      if (block.kind === 'text' && block.text) {
        textParts.push(block.text);
      }
    }
    const combined = textParts.join('\n');
    if (!combined.trim()) continue;
    entries.push({ id: msg.id, text: combined });
  }
  return entries;
}

function collapseAdjacentTexts(texts: readonly string[]): string[] {
  const result: string[] = [];
  for (const text of texts) {
    if (!text.trim()) continue;
    if (result.length > 0 && result[result.length - 1] === text) continue;
    result.push(text);
  }
  return result;
}

/**
 * Extracts sent user prompt texts from the active session's loaded messages (oldest -> newest).
 * Joins multiple text blocks with `\n`, ignores empty/attachment-only messages, and collapses
 * adjacent duplicates so repeated identical prompts do not stall `ArrowUp`.
 */
export function extractSessionUserHistory(messages: readonly ChatMessage[] | undefined): string[] {
  return collapseAdjacentTexts(extractLoadedUserEntries(messages).map((e) => e.text));
}

/**
 * Merges server-provided `recentUserPrompts` (from full server memory, up to 20 `{ id, text }` items)
 * with user prompts from the currently loaded `messages` window using stable message IDs so long
 * (>16KB) prompts filtered out of snapshots never break alignment or cause duplicates/reordering (R31-05).
 */
export function mergeSessionUserHistory(
  snapshotPrompts: readonly (SessionUserPromptEntry | string)[] | undefined,
  messages: readonly ChatMessage[] | undefined
): string[] {
  const loadedEntries = extractLoadedUserEntries(messages);
  if (!snapshotPrompts || snapshotPrompts.length === 0) {
    return collapseAdjacentTexts(loadedEntries.map((e) => e.text));
  }

  const structuredSnap: SessionUserPromptEntry[] = [];
  const legacyStrings: string[] = [];
  for (const item of snapshotPrompts) {
    if (typeof item === 'string') {
      if (item.trim()) legacyStrings.push(item);
    } else if (item && typeof item.id === 'string' && item.id && typeof item.text === 'string' && item.text.trim()) {
      structuredSnap.push({ id: item.id, text: item.text });
    }
  }

  // Primary path: stable message-ID alignment (immune to skipped oversized prompts inside the loaded window)
  if (structuredSnap.length > 0) {
    if (loadedEntries.length === 0) {
      return collapseAdjacentTexts(structuredSnap.map((e) => e.text));
    }
    const snapIndexById = new Map<string, number>();
    for (let i = 0; i < structuredSnap.length; i++) {
      snapIndexById.set(structuredSnap[i].id, i);
    }
    let firstMatchedSnapIdx = -1;
    for (const entry of loadedEntries) {
      const idx = snapIndexById.get(entry.id);
      if (idx !== undefined) {
        firstMatchedSnapIdx = idx;
        break;
      }
    }
    const prefix =
      firstMatchedSnapIdx >= 0
        ? structuredSnap.slice(0, firstMatchedSnapIdx)
        : structuredSnap;
    return collapseAdjacentTexts([
      ...prefix.map((e) => e.text),
      ...loadedEntries.map((e) => e.text),
    ]);
  }

  // Defensive fallback for un-restarted older servers emitting plain `string[]`
  const snapTexts = collapseAdjacentTexts(legacyStrings);
  const loadedTexts = collapseAdjacentTexts(loadedEntries.map((e) => e.text));
  if (snapTexts.length === 0) return loadedTexts;
  if (loadedTexts.length === 0) return snapTexts;

  const maxOverlap = Math.min(snapTexts.length, loadedTexts.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      if (snapTexts[snapTexts.length - overlap + i] !== loadedTexts[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return collapseAdjacentTexts([...snapTexts.slice(0, snapTexts.length - overlap), ...loadedTexts]);
    }
  }

  return collapseAdjacentTexts([...snapTexts, ...loadedTexts]);
}

export function isCaretOnFirstLine(text: string, selectionStart: number, selectionEnd: number): boolean {
  if (selectionStart !== selectionEnd) return false;
  const pos = Math.max(0, Math.min(selectionStart, text.length));
  if (pos === 0) return true;
  return text.lastIndexOf('\n', pos - 1) === -1;
}

export function isCaretOnLastLine(text: string, selectionStart: number, selectionEnd: number): boolean {
  if (selectionStart !== selectionEnd) return false;
  const pos = Math.max(0, Math.min(selectionStart, text.length));
  return text.indexOf('\n', pos) === -1;
}

function computeRecalledCaretPos(text: string, direction: 'up' | 'down'): number {
  if (direction === 'up' && text.includes('\n')) {
    return 0;
  }
  return text.length;
}

/**
 * Advances or rewinds per-session input history on `ArrowUp` / `ArrowDown`.
 * Indexes from the end (`offsetFromEnd`) so prepending older paginated history never shifts
 * the active slot. Returns `null` when native caret movement should run untouched.
 */
export function stepComposerHistory(
  input: ComposerHistoryStepInput
): ComposerHistoryStepResult | null {
  const { direction, state, history, currentText, selectionStart, selectionEnd } = input;
  if (history.length === 0) return null;

  if (direction === 'up') {
    if (!isCaretOnFirstLine(currentText, selectionStart, selectionEnd)) return null;

    if (state.offsetFromEnd === null) {
      const nextText = history[history.length - 1];
      return {
        state: {
          offsetFromEnd: 0,
          draftSnapshot: currentText,
        },
        nextText,
        caretPos: computeRecalledCaretPos(nextText, 'up'),
      };
    }

    const clampedOffset = Math.max(0, Math.min(state.offsetFromEnd, history.length - 1));
    if (clampedOffset >= history.length - 1) {
      return null;
    }

    const nextOffset = clampedOffset + 1;
    const nextText = history[history.length - 1 - nextOffset];
    return {
      state: {
        offsetFromEnd: nextOffset,
        draftSnapshot: state.draftSnapshot,
      },
      nextText,
      caretPos: computeRecalledCaretPos(nextText, 'up'),
    };
  }

  if (state.offsetFromEnd === null) return null;
  if (!isCaretOnLastLine(currentText, selectionStart, selectionEnd)) return null;

  const clampedOffset = Math.max(0, Math.min(state.offsetFromEnd, history.length - 1));
  if (clampedOffset <= 0) {
    const restored = state.draftSnapshot;
    return {
      state: INITIAL_COMPOSER_HISTORY_STATE,
      nextText: restored,
      caretPos: restored.length,
    };
  }

  const nextOffset = clampedOffset - 1;
  const nextText = history[history.length - 1 - nextOffset];
  return {
    state: {
      offsetFromEnd: nextOffset,
      draftSnapshot: state.draftSnapshot,
    },
    nextText,
    caretPos: computeRecalledCaretPos(nextText, 'down'),
  };
}
