export const CHAT_SCROLL_UP_EPSILON_PX = 1;
export const CHAT_UNPIN_STREAMING_PX = 12;
export const CHAT_UNPIN_IDLE_PX = 48;
export const CHAT_REPIN_BOTTOM_PX = 32;

export interface ResolveChatPinInput {
  wasPinned: boolean;
  prevScrollTop: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  isRunning: boolean;
}

/**
 * Computes the next stick-to-bottom pin state on a scroll event.
 *
 * When already pinned, only unpins if `scrollTop` actually moved upward and
 * away from the bottom. This prevents queued async `scroll` events from
 * programmatic `scrollTop = scrollHeight` writes from unpinning when rapid
 * streaming chunks grow `scrollHeight` before the next layout pass runs.
 */
export function resolveNextChatPinnedState(input: ResolveChatPinInput): boolean {
  const { wasPinned, prevScrollTop, scrollTop, scrollHeight, clientHeight, isRunning } = input;
  const distFromBottom = scrollHeight - scrollTop - clientHeight;

  if (wasPinned) {
    const scrolledUp = scrollTop < prevScrollTop - CHAT_SCROLL_UP_EPSILON_PX;
    if (!scrolledUp) {
      return true;
    }
    const unpinThreshold = isRunning ? CHAT_UNPIN_STREAMING_PX : CHAT_UNPIN_IDLE_PX;
    return distFromBottom < unpinThreshold;
  }

  // Already unpinned: re-pin if literally at the bottom edge (e.g. clamped or content shrank to fit),
  // otherwise require an actual downward scroll into the bottom band (never re-pin while scrolling up, R25-01).
  if (distFromBottom <= CHAT_SCROLL_UP_EPSILON_PX) {
    return true;
  }
  const scrolledDown = scrollTop > prevScrollTop;
  return scrolledDown && distFromBottom <= CHAT_REPIN_BOTTOM_PX;
}

export interface ResolvePrependScrollInput {
  isCurrentlyPinned: boolean;
  hasNewUserMessage: boolean;
  currentScrollTop: number;
  currentScrollHeight: number;
  prevScrollHeight: number;
  prevAnchorOffset: number | null;
  nextAnchorOffset: number | null;
}

export type PrependScrollAction =
  | { kind: 'pin_bottom' }
  | { kind: 'preserve_position'; nextScrollTop: number };

/**
 * Decides how `ChatArea` should adjust scroll position when older history messages
 * are prepended at the top of the list (R28-02).
 *
 * Always honors the user's LIVE pin intent (e.g. sent a new message or scrolled back
 * to bottom while pagination was in-flight) instead of restoring a stale request-time
 * snapshot. Only shifts `scrollTop` to preserve reading position when the user is
 * still unpinned and browsing history.
 */
export function resolvePrependScrollAction(input: ResolvePrependScrollInput): PrependScrollAction {
  if (input.hasNewUserMessage || input.isCurrentlyPinned) {
    return { kind: 'pin_bottom' };
  }

  const delta =
    input.prevAnchorOffset !== null && input.nextAnchorOffset !== null
      ? input.nextAnchorOffset - input.prevAnchorOffset
      : Math.max(0, input.currentScrollHeight - input.prevScrollHeight);

  return {
    kind: 'preserve_position',
    nextScrollTop: Math.max(0, input.currentScrollTop + delta),
  };
}

export interface DetectNewTailUserMessageInput {
  messages: ReadonlyArray<{ id: string; role: string }>;
  prevTailUserId: string | null;
  isDetachedWindow: boolean;
  wasDetachedWindow: boolean;
  prependBoundaryMessageId: string | null;
}

export interface DetectNewTailUserMessageResult {
  tailUserId: string | null;
  hasNewUserMessage: boolean;
}

/**
 * Determines whether the latest `role === 'user'` message in the active window is a newly
 * appended user turn (which should auto-pin to bottom) vs. an older historical user turn
 * prepended at the top when the previous slice contained no user messages (e.g. a mobile
 * tail slice starting on a system compaction divider).
 */
export function detectNewTailUserMessage(
  input: DetectNewTailUserMessageInput
): DetectNewTailUserMessageResult {
  const { messages, prevTailUserId, isDetachedWindow, wasDetachedWindow, prependBoundaryMessageId } = input;
  let tailUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      tailUserIdx = i;
      break;
    }
  }
  const tailUserId = tailUserIdx >= 0 ? messages[tailUserIdx].id : null;
  if (isDetachedWindow || wasDetachedWindow || !tailUserId || tailUserId === prevTailUserId) {
    return { tailUserId, hasNewUserMessage: false };
  }
  if (prependBoundaryMessageId) {
    const boundaryIdx = messages.findIndex((m) => m.id === prependBoundaryMessageId);
    if (boundaryIdx > 0 && tailUserIdx < boundaryIdx) {
      return { tailUserId, hasNewUserMessage: false };
    }
  }
  return { tailUserId, hasNewUserMessage: true };
}

export interface ComputeJumpScrollTopInput {
  targetOffsetTop: number;
  containerClientHeight: number;
  containerScrollHeight: number;
  topMarginRatio?: number;
}

/**
 * Computes a comfortable target `scrollTop` when jumping to a specific message row
 * inside `ChatArea`, placing the target near the upper band of the viewport while
 * clamping safely within `[0, scrollHeight - clientHeight]`.
 */
export function computeMessageJumpScrollTop(input: ComputeJumpScrollTopInput): number {
  const {
    targetOffsetTop,
    containerClientHeight,
    containerScrollHeight,
    topMarginRatio = 0.18,
  } = input;
  const maxTop = Math.max(0, containerScrollHeight - containerClientHeight);
  const marginPx = Math.min(120, Math.max(16, Math.round(containerClientHeight * topMarginRatio)));
  return Math.max(0, Math.min(maxTop, Math.round(targetOffsetTop - marginPx)));
}

export interface ComputeCenteredScrollLeftInput {
  itemOffsetLeft: number;
  itemOffsetWidth: number;
  containerClientWidth: number;
  containerScrollWidth: number;
}

/**
 * Computes the horizontal `scrollLeft` needed to center an active tab button
 * inside a horizontally scrollable tab bar (e.g. `InfoModal` on mobile), using
 * layout metrics immune to CSS transform animations and clamped to valid bounds.
 */
export function computeCenteredScrollLeft(input: ComputeCenteredScrollLeftInput): number {
  const { itemOffsetLeft, itemOffsetWidth, containerClientWidth, containerScrollWidth } = input;
  const maxLeft = Math.max(0, containerScrollWidth - containerClientWidth);
  if (maxLeft === 0) return 0;
  const rawLeft = itemOffsetLeft - (containerClientWidth - itemOffsetWidth) / 2;
  return Math.max(0, Math.min(maxLeft, Math.round(rawLeft)));
}

/**
 * Computes a safe `maxHeight` for upward-opening Composer popovers (`@`, `/`, `⚡`)
 * so mobile soft keyboards or tall multi-line drafts never push the popover behind TopBar.
 */
export function computeComposerPopoverMaxHeight(
  availableAbovePx: number,
  preferredMaxPx: number,
  minHeightPx = 64
): number {
  if (!Number.isFinite(availableAbovePx)) return preferredMaxPx;
  const clampedAvailable = Math.max(minHeightPx, Math.floor(availableAbovePx));
  return Math.min(preferredMaxPx, clampedAvailable);
}
