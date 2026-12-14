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
  /** Optional DOM-measured visual line boundaries (for soft-wrapped text in history browsing mode). */
  onFirstVisualLine?: boolean;
  onLastVisualLine?: boolean;
  /** Optional DOM-measured check for whether a recalled single-paragraph entry will soft-wrap onto multiple visual lines. */
  isTextVisuallyMultiline?: (text: string) => boolean;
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
 * (>16KB) prompts filtered out of snapshots never break alignment or cause duplicates/reordering,
 * and detached historical windows (`hasNewerMessages === true`) stay chronologically ordered before
 * newer tail prompts (R31-05, R38-04).
 */
export function mergeSessionUserHistory(
  snapshotPrompts: readonly (SessionUserPromptEntry | string)[] | undefined,
  messages: readonly ChatMessage[] | undefined,
  options?: { hasNewerMessages?: boolean }
): string[] {
  const hasNewerMessages = Boolean(options?.hasNewerMessages);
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
    let lastMatchedSnapIdx = -1;
    for (const entry of loadedEntries) {
      const idx = snapIndexById.get(entry.id);
      if (idx !== undefined) {
        if (firstMatchedSnapIdx < 0) firstMatchedSnapIdx = idx;
        if (idx > lastMatchedSnapIdx) lastMatchedSnapIdx = idx;
      }
    }

    if (hasNewerMessages) {
      if (firstMatchedSnapIdx < 0) {
        // Detached historical window strictly earlier than the recent tail snapshot: oldest -> newest
        return collapseAdjacentTexts([
          ...loadedEntries.map((e) => e.text),
          ...structuredSnap.map((e) => e.text),
        ]);
      }
      // Detached window overlaps the recent tail snapshot: keep earlier prefix + window + newer tail suffix
      const prefix = structuredSnap.slice(0, firstMatchedSnapIdx);
      const suffix = structuredSnap.slice(lastMatchedSnapIdx + 1);
      return collapseAdjacentTexts([
        ...prefix.map((e) => e.text),
        ...loadedEntries.map((e) => e.text),
        ...suffix.map((e) => e.text),
      ]);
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
  if (hasNewerMessages) {
    for (let overlap = maxOverlap; overlap >= 1; overlap--) {
      let matches = true;
      for (let i = 0; i < overlap; i++) {
        if (loadedTexts[loadedTexts.length - overlap + i] !== snapTexts[i]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return collapseAdjacentTexts([...loadedTexts.slice(0, loadedTexts.length - overlap), ...snapTexts]);
      }
    }
    return collapseAdjacentTexts([...loadedTexts, ...snapTexts]);
  }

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

function computeRecalledCaretPos(
  text: string,
  direction: 'up' | 'down',
  isTextVisuallyMultiline?: (text: string) => boolean
): number {
  if (direction === 'up' && (text.includes('\n') || Boolean(isTextVisuallyMultiline?.(text)))) {
    return 0;
  }
  return text.length;
}

/**
 * Advances or rewinds per-session input history on `ArrowUp` / `ArrowDown`.
 * - In draft mode (`offsetFromEnd === null`), entering history requires a collapsed caret at offset `0`
 *   (empty input or very start of a non-empty draft) so typing/navigating inside soft-wrapped drafts never misfires.
 * - In history browsing mode (`offsetFromEnd !== null`), steps smoothly at visual (or logical) first/last line bounds.
 * Indexes from the end (`offsetFromEnd`) so prepending older paginated history never shifts
 * the active slot. Returns `null` when native caret movement should run untouched.
 */
export function stepComposerHistory(
  input: ComposerHistoryStepInput
): ComposerHistoryStepResult | null {
  const {
    direction,
    state,
    history,
    currentText,
    selectionStart,
    selectionEnd,
    onFirstVisualLine,
    onLastVisualLine,
    isTextVisuallyMultiline,
  } = input;
  if (history.length === 0) return null;
  if (selectionStart !== selectionEnd) return null;

  if (direction === 'up') {
    if (state.offsetFromEnd === null) {
      // Non-empty draft: only enter history when caret is at the very beginning (`0`)
      if (selectionStart !== 0) return null;
      const nextText = history[history.length - 1];
      return {
        state: {
          offsetFromEnd: 0,
          draftSnapshot: currentText,
        },
        nextText,
        caretPos: computeRecalledCaretPos(nextText, 'up', isTextVisuallyMultiline),
      };
    }

    const canStepUp =
      typeof onFirstVisualLine === 'boolean'
        ? onFirstVisualLine
        : isCaretOnFirstLine(currentText, selectionStart, selectionEnd);
    if (!canStepUp) return null;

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
      caretPos: computeRecalledCaretPos(nextText, 'up', isTextVisuallyMultiline),
    };
  }

  if (state.offsetFromEnd === null) return null;
  const canStepDown =
    typeof onLastVisualLine === 'boolean'
      ? onLastVisualLine
      : isCaretOnLastLine(currentText, selectionStart, selectionEnd);
  if (!canStepDown) return null;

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
    caretPos: computeRecalledCaretPos(nextText, 'down', isTextVisuallyMultiline),
  };
}

export interface ComposerLayoutState {
  /** True in State 3 (full-width top textarea + bottom toolbar). */
  expanded: boolean;
  /** True when user toggled the maximize button in State 3 for tall editing. */
  tall: boolean;
}

export const INITIAL_COMPOSER_LAYOUT_STATE: ComposerLayoutState = {
  expanded: false,
  tall: false,
};

/**
 * Resolves the 3-state hysteresis composer layout (unified across desktop & mobile):
 * - State 1/2 (compact single-row pill): empty or single short line with no attachments.
 * - State 3 (full-width dual-row card): triggered by newline, visual line wrap, or attachments.
 * - Hysteresis lock: once expanded to State 3, deleting characters never collapses back to State 2;
 *   only completely clearing the composer (text === '' && attachmentCount === 0) resets to State 1.
 */
export function resolveComposerLayoutState(
  prev: ComposerLayoutState,
  input: {
    text: string;
    attachmentCount: number;
    visuallyWrapped: boolean;
  }
): ComposerLayoutState {
  const isEmpty = input.text.length === 0 && input.attachmentCount === 0;
  if (isEmpty) {
    if (!prev.expanded && !prev.tall) return prev;
    return INITIAL_COMPOSER_LAYOUT_STATE;
  }
  if (prev.expanded) {
    return prev;
  }
  if (input.attachmentCount > 0 || input.text.includes('\n') || input.visuallyWrapped) {
    return { expanded: true, tall: false };
  }
  return prev;
}
