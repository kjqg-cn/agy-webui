import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  Download,
  FileAudio,
  FileDiff,
  FileText,
  FileVideo,
  FolderPlus,
  GitFork,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  Sparkles,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import {
  classifyMediaKind,
  MAX_SESSION_ADDITIONAL_DIRECTORIES,
  type ChatBlock,
  type ChatMessage,
  type CompactionInfo,
  type FilePreviewRequest,
  type PlanEntry,
  type SessionSnapshot,
  type SessionSummary,
  type TimingSource,
  type ToolCallItem,
  type TurnFinishStatus,
  type WorkspaceInfo,
} from '@shared/protocol';
import { api } from '../lib/api';
import { useChatOverlayGuard } from '../hooks/useChatOverlayGuard';
import {
  CHAT_REPIN_BOTTOM_PX,
  computeMessageJumpScrollTop,
  detectNewTailUserMessage,
  resolveNextChatPinnedState,
  resolvePrependScrollAction,
} from '../lib/chatScroll';
import { copyText } from '../lib/clipboard';
import { formatToolCardTitle, toDisplayRelativePath } from '../lib/fileLinks';
import { isSameWorkspacePath } from '../lib/sessionActivity';
import { resolveActiveTurnStartIndex } from '../lib/sessionWindow';
import { formatWorkspaceAccentDisplay, lockItemEnterPace } from '../lib/theme';
import {
  extractTurnChangedFiles,
  resolveAssistantTurnChangeBuckets,
  type TurnChangedFile,
} from '../lib/turnChanges';
import {
  formatCompactionMetaParts,
  formatDuration,
  formatFullLocalTime,
  formatLiveDuration,
  formatMessageTime,
  formatRelativeTime,
} from '../lib/format';
import type { ImagePreviewTarget } from './ImageLightbox';
import { MarkdownContent } from './MarkdownContent';

function formatAttachmentSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTurnStatusSuffix(status: TurnFinishStatus | undefined): string {
  if (status === 'cancelled') return '（已中止）';
  if (status === 'failed') return '（异常）';
  return '';
}

function isActiveTurnCompacting(session: SessionSnapshot): boolean {
  if (!session.isRunning || session.hasNewerMessages || session.messages.length === 0) return false;
  const startIdx = resolveActiveTurnStartIndex(session);
  if (startIdx < 0) return false;
  let lastCompactUserIdx = -1;
  for (let i = startIdx; i < session.messages.length; i += 1) {
    const m = session.messages[i];
    if (m.role === 'user') {
      const text = m.blocks
        .filter((b): b is Extract<ChatMessage['blocks'][number], { kind: 'text' }> => b.kind === 'text')
        .map((b) => b.text)
        .join('\n');
      if (/^\s*\/compact(?:\s|$)/i.test(text)) {
        lastCompactUserIdx = i;
      }
    }
  }
  if (lastCompactUserIdx < 0) return false;
  for (let i = lastCompactUserIdx + 1; i < session.messages.length; i += 1) {
    if (session.messages[i].role === 'assistant' && session.messages[i].blocks.length > 0) {
      return false;
    }
  }
  return true;
}

export function CompactionDivider({
  info,
  compact = false,
}: {
  info: CompactionInfo;
  compact?: boolean;
}) {
  const title = info.trigger === 'auto' ? '会话上下文已自动压缩' : '会话上下文已压缩';
  const metaParts = useMemo(() => formatCompactionMetaParts(info), [info]);
  const fullTime = formatFullLocalTime(info.timestamp);

  return (
    <div
      role="status"
      data-compaction-divider="true"
      data-compaction-trigger={info.trigger}
      title={fullTime ? `${title} · ${fullTime}` : title}
      className={compact ? 'my-1.5 px-1 py-1 text-center' : 'my-2 px-2 py-1.5 text-center'}
    >
      <div className="flex items-center gap-2.5">
        <div className="h-px flex-1 bg-slate-200/90 dark:bg-slate-800" />
        <div
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-indigo-500/20 bg-indigo-500/8 font-medium text-indigo-600 dark:border-sky-400/25 dark:bg-sky-500/10 dark:text-sky-300 ${
            compact ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-0.5 text-[11px]'
          }`}
        >
          <Sparkles className={compact ? 'h-2.5 w-2.5 shrink-0' : 'h-3 w-3 shrink-0'} />
          <span>{title}</span>
        </div>
        <div className="h-px flex-1 bg-slate-200/90 dark:bg-slate-800" />
      </div>
      {metaParts.length > 0 && (
        <div
          className={`mt-1 break-words leading-relaxed text-slate-500 tabular-nums dark:text-slate-400 ${
            compact ? 'text-[10px]' : 'text-[11px]'
          }`}
        >
          {metaParts.join(' · ')}
        </div>
      )}
    </div>
  );
}

function formatAssistantTimingLabel(opts: {
  timestamp?: string;
  durationMs?: number;
  isTurnFinal?: boolean;
  turnStatus?: TurnFinishStatus;
}): string {
  const timeText = formatMessageTime(opts.timestamp);
  const durText = formatDuration(opts.durationMs);
  const parts: string[] = [];
  if (timeText) parts.push(timeText);
  if (durText) {
    const prefix = opts.isTurnFinal ? '总耗时' : '已耗时';
    const suffix = opts.isTurnFinal ? formatTurnStatusSuffix(opts.turnStatus) : '';
    parts.push(`${prefix} ${durText}${suffix}`);
  }
  return parts.join(' · ');
}

function LiveElapsed({ startedAt, clockOffsetMs }: { startedAt: string; clockOffsetMs: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const elapsed = Math.max(0, nowMs - clockOffsetMs - startMs);
  return <span className="font-mono tabular-nums">{formatLiveDuration(elapsed)}</span>;
}

interface TimingPopoverProps {
  label: string;
  align?: 'left' | 'right';
  emphasized?: boolean;
  timestamp?: string;
  durationMs?: number;
  waitMs?: number;
  isTurnFinal?: boolean;
  timingSource?: TimingSource;
  turnStatus?: TurnFinishStatus;
  kind: 'user' | 'assistant';
}

function TimingPopover({
  label,
  align = 'left',
  emphasized = false,
  timestamp,
  durationMs,
  waitMs,
  isTurnFinal = false,
  timingSource,
  turnStatus,
  kind,
}: TimingPopoverProps) {
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const open = pinnedOpen || hoverOpen;
  const pinnedVisible = Boolean(label) && pinnedOpen;
  useChatOverlayGuard(pinnedVisible);

  useEffect(() => {
    if (!label && pinnedOpen) {
      setPinnedOpen(false);
    }
  }, [label, pinnedOpen]);

  useEffect(() => {
    if (!pinnedVisible) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPinnedOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pinnedVisible]);

  if (!label) return null;

  const fullTime = formatFullLocalTime(timestamp);
  const durText = formatDuration(durationMs);
  const hasBreakdown =
    kind === 'assistant' &&
    timingSource !== 'transcript' &&
    typeof durationMs === 'number' &&
    typeof waitMs === 'number';
  const netMs = hasBreakdown ? Math.max(0, durationMs - waitMs) : undefined;
  const statusLabel =
    turnStatus === 'cancelled' ? '已中止' : turnStatus === 'failed' ? '执行异常' : null;

  return (
    <div
      ref={wrapRef}
      className="relative inline-flex"
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') setHoverOpen(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setHoverOpen(false);
      }}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setPinnedOpen((v) => !v);
        }}
        className={`inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] tabular-nums transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 ${
          emphasized
            ? 'font-medium text-slate-500 dark:text-slate-400'
            : 'text-slate-400 dark:text-slate-500'
        }`}
        aria-expanded={open}
      >
        <span>{label}</span>
      </button>

      {open && (
        <div
          role="tooltip"
          className={`absolute bottom-full z-30 mb-1.5 w-60 rounded-xl border border-slate-200 bg-white/95 p-2.5 text-[11px] text-slate-600 shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-300 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {kind === 'user' ? (
            <div className="space-y-1">
              {fullTime && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 dark:text-slate-500">发送时间</span>
                  <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">{fullTime}</span>
                </div>
              )}
              {timingSource === 'transcript' && (
                <div className="pt-0.5 text-[10px] text-slate-400 dark:text-slate-500">来自 CLI 历史日志</div>
              )}
            </div>
          ) : (
            <div className="space-y-1">
              {durText && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 dark:text-slate-500">
                    {isTurnFinal ? '总耗时' : '已耗时'}
                  </span>
                  <span className="inline-flex items-center gap-1 font-mono font-medium tabular-nums text-slate-800 dark:text-slate-100">
                    {durText}
                    {statusLabel && (
                      <span
                        className={`rounded px-1 py-0.2 text-[10px] font-normal ${
                          turnStatus === 'failed'
                            ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {statusLabel}
                      </span>
                    )}
                  </span>
                </div>
              )}
              {hasBreakdown && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400 dark:text-slate-500">等待审批/提问</span>
                    <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
                      {waitMs === 0 ? '0s' : formatDuration(waitMs)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400 dark:text-slate-500">净执行耗时</span>
                    <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
                      {formatDuration(netMs)}
                    </span>
                  </div>
                </>
              )}
              {fullTime && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 dark:text-slate-500">
                    {isTurnFinal ? '完成时间' : '输出时间'}
                  </span>
                  <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">{fullTime}</span>
                </div>
              )}
              {timingSource === 'transcript' && (
                <div className="border-t border-slate-100 pt-1 text-[10px] leading-relaxed text-slate-400 dark:border-slate-800 dark:text-slate-500">
                  来自 CLI 历史日志，不含末段生成与等待拆项
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface ChatJumpTarget {
  messageId: string;
  seq: number;
}

interface ChatAreaProps {
  session: SessionSnapshot | null;
  sessionLoading: boolean;
  sessionBlockingLoad?: boolean;
  pendingSessionId?: string | null;
  sessionsLoading?: boolean;
  loadingOlderMessages: boolean;
  loadingNewerMessages?: boolean;
  clockOffsetMs: number;
  selectedWorkspaceName: string;
  selectedWorkspacePath?: string;
  workspaces?: WorkspaceInfo[];
  additionalDirectories?: string[];
  canManageAdditionalDirectories?: boolean;
  onUpdateAdditionalDirectories?: (dirs: string[]) => Promise<{ ok: boolean; error?: string }> | void;
  recentSessions: SessionSummary[];
  sideChatBadgeIds?: ReadonlySet<string>;
  draftEnteredViaVt?: boolean;
  jumpTarget?: ChatJumpTarget | null;
  pinBottomSeq?: number;
  onFocusComposer: () => void;
  onOpenSession: (sessionId: string, cwd: string, origin?: { x: number; y: number }) => void;
  onLoadOlderMessages: () => Promise<boolean> | void;
  onLoadNewerMessages?: () => Promise<boolean> | void;
  onReturnToLatest?: () => Promise<boolean> | void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (img: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
  isGitRepo?: boolean;
  onOpenGitDiff?: (filePath: string, targetCwd?: string) => void;
  forkingSession?: boolean;
  onForkFromMessage?: (acpMessageId: string) => void;
}

export function ChatArea({
  session,
  sessionLoading,
  sessionBlockingLoad = false,
  pendingSessionId = null,
  sessionsLoading = false,
  loadingOlderMessages,
  loadingNewerMessages = false,
  clockOffsetMs,
  selectedWorkspaceName,
  selectedWorkspacePath = '',
  workspaces = [],
  additionalDirectories = [],
  canManageAdditionalDirectories = false,
  onUpdateAdditionalDirectories,
  recentSessions,
  sideChatBadgeIds,
  draftEnteredViaVt = false,
  jumpTarget = null,
  pinBottomSeq = 0,
  onFocusComposer,
  onOpenSession,
  onLoadOlderMessages,
  onLoadNewerMessages,
  onReturnToLatest,
  onOpenFile,
  onPreviewImage,
  isGitRepo = false,
  onOpenGitDiff,
  forkingSession = false,
  onForkFromMessage,
}: ChatAreaProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [draftDirPickerOpen, setDraftDirPickerOpen] = useState(false);
  const pinnedToBottomRef = useRef(true);
  const prevClientHeightRef = useRef(0);
  const prevClientWidthRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const isRunningRef = useRef(Boolean(session?.isRunning));
  // Short post-turn / post-switch grace window so deferred Mermaid SVG or lazy images stay pinned at bottom,
  // while immediately cancelling on any user click/keydown inside content so expanding Thought/Tool cards never jumps away.
  const asyncTailSettleUntilRef = useRef(0);
  const lastUserMessageIdRef = useRef<string | null>(null);
  const smoothRafRef = useRef<number | null>(null);
  const smoothScrollingRef = useRef(false);
  const pendingJumpRef = useRef<ChatJumpTarget | null>(null);
  const appliedJumpSeqRef = useRef(0);
  const appliedPinBottomSeqRef = useRef(pinBottomSeq);
  const flashedMessageElRef = useRef<HTMLElement | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const wasDetachedWindowRef = useRef(false);
  const prevFirstMessageIdRef = useRef<string | null>(null);
  const prependAnchorRef = useRef<{
    firstId: string;
    firstOffsetTop: number | null;
    scrollHeight: number;
  } | null>(null);
  const prevScrollHeightRef = useRef(0);
  const wasLoadingOlderRef = useRef(false);
  const autoFillRoundsRef = useRef(0);
  const currentSessionIdRef = useRef<string | undefined>(undefined);
  const onLoadOlderRef = useRef(onLoadOlderMessages);
  useEffect(() => {
    currentSessionIdRef.current = session?.sessionId;
  }, [session?.sessionId]);
  useEffect(() => {
    onLoadOlderRef.current = onLoadOlderMessages;
  }, [onLoadOlderMessages]);
  useEffect(() => {
    const nextRunning = Boolean(session?.isRunning);
    if (isRunningRef.current && !nextRunning) {
      asyncTailSettleUntilRef.current = Date.now() + 1500;
    }
    isRunningRef.current = nextRunning;
  }, [session?.isRunning]);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const showBlockingSessionLoader = sessionLoading && sessionBlockingLoad;
  const isNonBlockingSwitch = sessionLoading && !sessionBlockingLoad;
  const [showDelayedSwitchPill, setShowDelayedSwitchPill] = useState(false);
  useEffect(() => {
    if (!isNonBlockingSwitch) {
      setShowDelayedSwitchPill(false);
      return;
    }
    const timer = window.setTimeout(() => setShowDelayedSwitchPill(true), 120);
    return () => window.clearTimeout(timer);
  }, [isNonBlockingSwitch]);
  const showSwitchPill = isNonBlockingSwitch && showDelayedSwitchPill;
  const pendingSessionTitle = useMemo(() => {
    if (!pendingSessionId) return '';
    return recentSessions.find((s) => s.sessionId === pendingSessionId)?.title?.trim() || '';
  }, [pendingSessionId, recentSessions]);
  const hasSessionContainer = !showBlockingSessionLoader && Boolean(session);
  const supportsViewTransition =
    typeof document !== 'undefined' &&
    typeof (document as Document & { startViewTransition?: unknown }).startViewTransition === 'function';

  const findMessageElement = useCallback((messageId: string): HTMLElement | null => {
    const contentEl = contentRef.current;
    if (!contentEl) return null;
    for (let i = 0; i < contentEl.children.length; i += 1) {
      const child = contentEl.children[i];
      if (child instanceof HTMLElement && child.dataset.messageId === messageId) {
        return child;
      }
    }
    return null;
  }, []);

  const clearMessageFlash = useCallback(() => {
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    if (flashedMessageElRef.current) {
      flashedMessageElRef.current.classList.remove('agy-return-flash');
      flashedMessageElRef.current = null;
    }
  }, []);

  const flashMessageElement = useCallback(
    (msgEl: HTMLElement) => {
      clearMessageFlash();
      if (!msgEl.isConnected) return;
      msgEl.classList.remove('agy-return-flash');
      void msgEl.offsetWidth;
      msgEl.classList.add('agy-return-flash');
      flashedMessageElRef.current = msgEl;
      flashTimerRef.current = window.setTimeout(() => {
        msgEl.classList.remove('agy-return-flash');
        if (flashedMessageElRef.current === msgEl) flashedMessageElRef.current = null;
        flashTimerRef.current = null;
      }, 1600);
    },
    [clearMessageFlash]
  );

  const measureMessageOffsetInContent = useCallback(
    (messageId: string): number | null => {
      const contentEl = contentRef.current;
      if (!contentEl) return null;
      const contentRect = contentEl.getBoundingClientRect();
      if (contentRect.height <= 0) return null;
      const child = findMessageElement(messageId);
      return child ? child.getBoundingClientRect().top - contentRect.top : null;
    },
    [findMessageElement]
  );

  const triggerLoadOlder = () => {
    if (!session?.hasMoreMessages || loadingOlderMessages) return;
    const el = containerRef.current;
    const firstId = session.messages[0]?.id;
    if (el && firstId) {
      prependAnchorRef.current = {
        firstId,
        firstOffsetTop: measureMessageOffsetInContent(firstId),
        scrollHeight: el.scrollHeight,
      };
    }
    onLoadOlderMessages();
  };

  const pinScrollToBottom = useCallback((el: HTMLDivElement) => {
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  const cancelSmoothScroll = useCallback(() => {
    if (smoothRafRef.current !== null) {
      window.cancelAnimationFrame(smoothRafRef.current);
      smoothRafRef.current = null;
    }
    smoothScrollingRef.current = false;
  }, []);

  useEffect(() => {
    return () => {
      cancelSmoothScroll();
      clearMessageFlash();
    };
  }, [cancelSmoothScroll, clearMessageFlash]);

  const scrollToMessageElement = useCallback(
    (el: HTMLDivElement, msgEl: HTMLElement) => {
      cancelSmoothScroll();
      if (pinnedToBottomRef.current) {
        pinnedToBottomRef.current = false;
        setPinnedToBottom(false);
      }
      const computeTargetTop = (container: HTMLDivElement, rowEl: HTMLElement): number => {
        const targetOffsetTop = rowEl.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
        return computeMessageJumpScrollTop({
          targetOffsetTop,
          containerClientHeight: container.clientHeight,
          containerScrollHeight: container.scrollHeight,
        });
      };

      const startTop = el.scrollTop;
      const desiredTop = computeTargetTop(el, msgEl);
      const prefersReduced =
        typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

      if (prefersReduced || Math.abs(desiredTop - startTop) <= 4) {
        el.scrollTop = desiredTop;
        lastScrollTopRef.current = el.scrollTop;
        flashMessageElement(msgEl);
        return;
      }

      smoothScrollingRef.current = true;
      const duration = Math.min(420, Math.max(220, Math.round(Math.abs(desiredTop - startTop) * 0.25)));
      const startTime = performance.now();

      const step = (now: number) => {
        if (!smoothScrollingRef.current) return;
        const container = containerRef.current;
        if (!container || !msgEl.isConnected) {
          cancelSmoothScroll();
          return;
        }
        const t = Math.max(0, Math.min(1, (now - startTime) / duration));
        const eased = 1 - (1 - t) ** 3;
        const liveTargetTop = computeTargetTop(container, msgEl);
        container.scrollTop = startTop + (liveTargetTop - startTop) * eased;
        lastScrollTopRef.current = container.scrollTop;

        if (t < 1) {
          smoothRafRef.current = window.requestAnimationFrame(step);
        } else {
          container.scrollTop = computeTargetTop(container, msgEl);
          lastScrollTopRef.current = container.scrollTop;
          smoothRafRef.current = null;
          smoothScrollingRef.current = false;
          flashMessageElement(msgEl);
        }
      };

      smoothRafRef.current = window.requestAnimationFrame(step);
    },
    [cancelSmoothScroll, flashMessageElement]
  );

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;

    // If the scroll viewport just resized (e.g. mobile virtual keyboard, composer wrap, approval bar,
    // or docked desktop outline drawer) before ResizeObserver fires, keep pinned users anchored
    // without falsely treating clamping as scroll-up.
    const prevH = prevClientHeightRef.current;
    const prevW = prevClientWidthRef.current;
    const heightChanged = prevH > 0 && el.clientHeight !== prevH;
    const widthChanged = prevW > 0 && el.clientWidth !== prevW;
    if (heightChanged || widthChanged) {
      const shrank = el.clientHeight < prevH || el.clientWidth < prevW;
      prevClientHeightRef.current = el.clientHeight;
      prevClientWidthRef.current = el.clientWidth;
      if (pinnedToBottomRef.current && !smoothScrollingRef.current) {
        if (shrank) {
          pinScrollToBottom(el);
        } else {
          lastScrollTopRef.current = el.scrollTop;
        }
        return;
      }
    } else {
      prevClientHeightRef.current = el.clientHeight;
      prevClientWidthRef.current = el.clientWidth;
    }

    const currentTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;

    if (smoothScrollingRef.current) return;

    const nextPinned = session?.hasNewerMessages
      ? false
      : resolveNextChatPinnedState({
          wasPinned: pinnedToBottomRef.current,
          prevScrollTop: prevTop,
          scrollTop: currentTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          isRunning: Boolean(session?.isRunning),
        });
    if (nextPinned !== pinnedToBottomRef.current) {
      pinnedToBottomRef.current = nextPinned;
      setPinnedToBottom(nextPinned);
    }

    // Auto-load older messages when actively scrolling upward near the top (never fires while pinned, animating, or landing on a jump)
    if (
      currentTop < 120 &&
      currentTop < prevTop &&
      !nextPinned &&
      el.scrollHeight > el.clientHeight + 20 &&
      session?.hasMoreMessages &&
      !loadingOlderMessages
    ) {
      triggerLoadOlder();
    }
  };

  const handleUserScrollIntent = () => {
    if (!smoothScrollingRef.current) return;
    cancelSmoothScroll();
    const el = containerRef.current;
    if (!el) return;
    lastScrollTopRef.current = el.scrollTop;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nextPinned = dist <= CHAT_REPIN_BOTTOM_PX;
    pinnedToBottomRef.current = nextPinned;
    setPinnedToBottom(nextPinned);
  };

  const handleScrollBtnPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    // Keep focus on the input ONLY when the mobile keyboard is actually open (or on desktop mouse).
    // On Android, calling preventDefault() while the keyboard is hidden can resurrect IME on a stale-focused textarea.
    const kbOpen = document.documentElement.dataset.keyboardOpen === '1';
    if (kbOpen || e.pointerType === 'mouse') {
      e.preventDefault();
    } else {
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
        active.blur();
      }
    }
  };

  const handleScrollBtnMouseDown = (e: React.MouseEvent<HTMLButtonElement>) => {
    const kbOpen = document.documentElement.dataset.keyboardOpen === '1';
    const isCoarse = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    if (kbOpen || !isCoarse) {
      e.preventDefault();
    }
  };

  const scrollToBottom = () => {
    const el = containerRef.current;
    if (!el) return;
    cancelSmoothScroll();

    const prefersReduced =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const startTop = el.scrollTop;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const delta = maxTop - startTop;

    if (prefersReduced || delta <= 4) {
      pinScrollToBottom(el);
      pinnedToBottomRef.current = true;
      setPinnedToBottom(true);
      return;
    }

    pinnedToBottomRef.current = true;
    setPinnedToBottom(true);
    smoothScrollingRef.current = true;

    const duration = Math.min(380, Math.max(240, Math.round(delta * 0.25)));
    const startTime = performance.now();

    const step = (now: number) => {
      if (!smoothScrollingRef.current) return;
      const target = containerRef.current;
      if (!target) {
        cancelSmoothScroll();
        return;
      }
      const t = Math.max(0, Math.min(1, (now - startTime) / duration));
      const eased = 1 - (1 - t) ** 3; // easeOutCubic
      const liveMaxTop = Math.max(0, target.scrollHeight - target.clientHeight);
      target.scrollTop = startTop + (liveMaxTop - startTop) * eased;
      lastScrollTopRef.current = target.scrollTop;

      if (t < 1) {
        smoothRafRef.current = window.requestAnimationFrame(step);
      } else {
        pinScrollToBottom(target);
        smoothRafRef.current = null;
        smoothScrollingRef.current = false;
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
      }
    };

    smoothRafRef.current = window.requestAnimationFrame(step);
  };

  // Follow container height changes (mobile keyboard open/close, composer wrap, approval bar) when pinned at bottom,
  // and follow inner content height growth (e.g. async layout/font/wrap shifts) while actively streaming.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    prevClientHeightRef.current = el.clientHeight;
    prevClientWidthRef.current = el.clientWidth;
    lastScrollTopRef.current = el.scrollTop;
    if (typeof ResizeObserver === 'undefined') return;

    const ro = new ResizeObserver((entries) => {
      let shouldPin = false;
      for (const entry of entries) {
        if (entry.target === el) {
          const nextH = el.clientHeight;
          const nextW = el.clientWidth;
          const prevH = prevClientHeightRef.current;
          const prevW = prevClientWidthRef.current;
          prevClientHeightRef.current = nextH;
          prevClientWidthRef.current = nextW;
          if ((nextH !== prevH || nextW !== prevW) && pinnedToBottomRef.current && !smoothScrollingRef.current) {
            shouldPin = true;
          }
        } else if (
          entry.target === contentRef.current &&
          pinnedToBottomRef.current &&
          !smoothScrollingRef.current &&
          (isRunningRef.current || Date.now() < asyncTailSettleUntilRef.current)
        ) {
          shouldPin = true;
        }
      }
      if (shouldPin) {
        pinScrollToBottom(el);
      }
      prevScrollHeightRef.current = el.scrollHeight;
    });
    const contentEl = contentRef.current;
    const cancelSettleOnInteract = () => {
      asyncTailSettleUntilRef.current = 0;
    };
    ro.observe(el);
    if (contentEl) {
      ro.observe(contentEl);
      contentEl.addEventListener('pointerdown', cancelSettleOnInteract, true);
      contentEl.addEventListener('keydown', cancelSettleOnInteract, true);
    }
    return () => {
      ro.disconnect();
      if (contentEl) {
        contentEl.removeEventListener('pointerdown', cancelSettleOnInteract, true);
        contentEl.removeEventListener('keydown', cancelSettleOnInteract, true);
      }
    };
  }, [hasSessionContainer, session?.sessionId, pinScrollToBottom]);

  // Jump to bottom synchronously before paint when switching sessions or remounting the scroll container
  useLayoutEffect(() => {
    cancelSmoothScroll();
    clearMessageFlash();
    asyncTailSettleUntilRef.current = Date.now() + 1500;
    pendingJumpRef.current = null;
    appliedPinBottomSeqRef.current = pinBottomSeq;
    prependAnchorRef.current = null;
    autoFillRoundsRef.current = 0;
    wasDetachedWindowRef.current = Boolean(session?.hasNewerMessages);
    prevFirstMessageIdRef.current = session?.messages?.[0]?.id ?? null;
    const msgs = session?.messages;
    let tailUserId: string | null = null;
    if (msgs) {
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i].role === 'user') {
          tailUserId = msgs[i].id;
          break;
        }
      }
    }
    lastUserMessageIdRef.current = tailUserId;
    if (!hasSessionContainer) return;
    const el = containerRef.current;
    if (!el) return;
    pinScrollToBottom(el);
    prevClientHeightRef.current = el.clientHeight;
    prevClientWidthRef.current = el.clientWidth;
    prevScrollHeightRef.current = el.scrollHeight;
    pinnedToBottomRef.current = true;
    setPinnedToBottom(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only reset tailUserId when switching sessions / remounting
  }, [session?.sessionId, hasSessionContainer, cancelSmoothScroll, clearMessageFlash, pinScrollToBottom]);

  // Clear any unconsumed prepend anchor once a pagination request finishes (e.g. error or empty page)
  useEffect(() => {
    if (wasLoadingOlderRef.current && !loadingOlderMessages) {
      prependAnchorRef.current = null;
    }
    wasLoadingOlderRef.current = loadingOlderMessages;
  }, [loadingOlderMessages]);

  // Synchronously preserve scroll position on prepend, auto-pin on newly sent user messages,
  // or stay pinned at bottom as messages/status stream in
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const msgs = session?.messages;

    const isDetachedWindow = Boolean(session?.hasNewerMessages);
    const wasDetachedWindow = wasDetachedWindowRef.current;
    const prevFirstId = prevFirstMessageIdRef.current;
    const currFirstId = msgs?.[0]?.id ?? null;
    const replacedDetachedWithTail =
      wasDetachedWindow &&
      !isDetachedWindow &&
      Boolean(prevFirstId && msgs && !msgs.some((m) => m.id === prevFirstId));
    wasDetachedWindowRef.current = isDetachedWindow;
    prevFirstMessageIdRef.current = currFirstId;

    const anchor = prependAnchorRef.current;
    const isPrepend = Boolean(
      anchor &&
        msgs &&
        msgs.length > 0 &&
        msgs[0].id !== anchor.firstId &&
        msgs.some((m) => m.id === anchor.firstId)
    );
    const prependBoundaryMessageId = isPrepend && anchor ? anchor.firstId : prevFirstId;
    const { tailUserId, hasNewUserMessage } = detectNewTailUserMessage({
      messages: msgs ?? [],
      prevTailUserId: lastUserMessageIdRef.current,
      isDetachedWindow,
      wasDetachedWindow,
      prependBoundaryMessageId,
    });
    if (hasNewUserMessage) {
      lastUserMessageIdRef.current = tailUserId;
      pendingJumpRef.current = null;
    } else if (tailUserId && tailUserId !== lastUserMessageIdRef.current) {
      // Keep tailUserId aligned across detached historical browsing and top-prepended history pages
      lastUserMessageIdRef.current = tailUserId;
    }

    const hasNewJumpTarget = Boolean(jumpTarget && jumpTarget.seq !== appliedJumpSeqRef.current);
    if (!jumpTarget) {
      pendingJumpRef.current = null;
    } else if (hasNewJumpTarget && jumpTarget) {
      appliedJumpSeqRef.current = jumpTarget.seq;
      pendingJumpRef.current = jumpTarget;
      prependAnchorRef.current = null;
      if (pinnedToBottomRef.current) {
        pinnedToBottomRef.current = false;
        setPinnedToBottom(false);
      }
    }

    const explicitReturnToLatest = pinBottomSeq !== appliedPinBottomSeqRef.current;
    if (explicitReturnToLatest) {
      appliedPinBottomSeqRef.current = pinBottomSeq;
    }

    if (explicitReturnToLatest && !hasNewJumpTarget) {
      pendingJumpRef.current = null;
      prependAnchorRef.current = null;
      cancelSmoothScroll();
      if (!isDetachedWindow) {
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
      }
      pinScrollToBottom(el);
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (pendingJumpRef.current && !hasNewUserMessage) {
      const targetEl = findMessageElement(pendingJumpRef.current.messageId);
      if (targetEl) {
        pendingJumpRef.current = null;
        prependAnchorRef.current = null;
        scrollToMessageElement(el, targetEl);
        prevScrollHeightRef.current = el.scrollHeight;
        return;
      }
      // Target message is still being fetched across pages: stay unpinned until it lands
      if (pinnedToBottomRef.current) {
        pinnedToBottomRef.current = false;
        setPinnedToBottom(false);
      }
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (replacedDetachedWithTail) {
      cancelSmoothScroll();
      pinnedToBottomRef.current = true;
      setPinnedToBottom(true);
      pinScrollToBottom(el);
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (isPrepend && anchor) {
      const action = resolvePrependScrollAction({
        isCurrentlyPinned: pinnedToBottomRef.current,
        hasNewUserMessage,
        currentScrollTop: el.scrollTop,
        currentScrollHeight: el.scrollHeight,
        prevScrollHeight: prevScrollHeightRef.current > 0 ? prevScrollHeightRef.current : anchor.scrollHeight,
        prevAnchorOffset: anchor.firstOffsetTop,
        nextAnchorOffset: measureMessageOffsetInContent(anchor.firstId),
      });
      prependAnchorRef.current = null;
      if (action.kind === 'pin_bottom') {
        cancelSmoothScroll();
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
        pinScrollToBottom(el);
      } else {
        el.scrollTop = action.nextScrollTop;
        lastScrollTopRef.current = el.scrollTop;
      }
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (hasNewUserMessage) {
      cancelSmoothScroll();
      pinnedToBottomRef.current = true;
      setPinnedToBottom(true);
      pinScrollToBottom(el);
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (isDetachedWindow) {
      if (pinnedToBottomRef.current) {
        pinnedToBottomRef.current = false;
        setPinnedToBottom(false);
      }
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (pinnedToBottomRef.current && !smoothScrollingRef.current) {
      pinScrollToBottom(el);
    }
    prevScrollHeightRef.current = el.scrollHeight;
  }, [
    session?.messages,
    session?.hasNewerMessages,
    session?.isRunning,
    session?.lastError,
    session?.pendingPermissions?.length,
    session?.pendingElicitations?.length,
    jumpTarget,
    pinBottomSeq,
    cancelSmoothScroll,
    findMessageElement,
    measureMessageOffsetInContent,
    pinScrollToBottom,
    scrollToMessageElement,
  ]);

  // Real DOM viewport fill: if the initial adaptive slice still doesn't fill at least one screen
  // (e.g. tall desktop or 4K portrait monitor), automatically top up older messages cleanly (capped at 3 rounds).
  useEffect(() => {
    if (
      !hasSessionContainer ||
      !session?.hasMoreMessages ||
      session?.hasNewerMessages ||
      loadingOlderMessages ||
      pendingJumpRef.current
    ) {
      return;
    }
    if (autoFillRoundsRef.current >= 3) return;
    const el = containerRef.current;
    if (!el || el.clientHeight <= 0) return;
    if (el.scrollHeight <= el.clientHeight + 80) {
      const firstId = session.messages[0]?.id;
      if (firstId) {
        prependAnchorRef.current = {
          firstId,
          firstOffsetTop: measureMessageOffsetInContent(firstId),
          scrollHeight: el.scrollHeight,
        };
      }
      const reqSid = session.sessionId;
      autoFillRoundsRef.current += 1;
      void Promise.resolve(onLoadOlderRef.current()).then((ok) => {
        // Stop auto-fill retries immediately if a request fails for the same active session
        if (ok === false && currentSessionIdRef.current === reqSid) {
          autoFillRoundsRef.current = 3;
        }
      });
    }
  }, [
    hasSessionContainer,
    session?.sessionId,
    session?.messages,
    session?.hasMoreMessages,
    session?.hasNewerMessages,
    loadingOlderMessages,
    measureMessageOffsetInContent,
  ]);

  const draftRecentSessions = useMemo(
    () => (sideChatBadgeIds?.size ? recentSessions.filter((s) => !sideChatBadgeIds.has(s.sessionId)) : recentSessions),
    [recentSessions, sideChatBadgeIds]
  );

  // Avoid double-fading draft "recent sessions" cards ONLY when this draft entry is actually
  // presented by a stage View Transition (e.g. desktop "+ 新建会话"); when VT is skipped
  // (mobile open sidebar, active overlay, or unsupported browser) or cards load asynchronously
  // after an empty/skeleton state, let the cards animate in cleanly via CSS.
  const draftRecentReadyKey = !session ? selectedWorkspacePath || selectedWorkspaceName || 'draft' : null;
  const [draftRecentReveal, setDraftRecentReveal] = useState<{
    key: string | null;
    animateCards: boolean;
  }>(() => ({
    key: draftRecentReadyKey,
    animateCards: Boolean(draftRecentReadyKey && draftRecentSessions.length === 0),
  }));
  const isNewDraftKey = draftRecentReveal.key !== draftRecentReadyKey;
  const nextAnimateCards = isNewDraftKey
    ? Boolean(draftRecentReadyKey && draftRecentSessions.length === 0)
    : draftRecentReveal.animateCards || Boolean(draftRecentReadyKey && draftRecentSessions.length === 0);
  if (isNewDraftKey || nextAnimateCards !== draftRecentReveal.animateCards) {
    setDraftRecentReveal({ key: draftRecentReadyKey, animateCards: nextAnimateCards });
  }
  const animateDraftRecentCards = !draftEnteredViaVt || nextAnimateCards;

  const sessionMessages = session?.messages;
  const turnChangeBuckets = useMemo(
    () => (sessionMessages ? resolveAssistantTurnChangeBuckets(sessionMessages) : null),
    [sessionMessages]
  );

  const switchProgressBar = isNonBlockingSwitch ? (
    <div
      aria-hidden="true"
      data-session-switch-progress="true"
      className="pointer-events-none absolute inset-x-0 top-0 z-30 h-[2.5px] overflow-hidden bg-indigo-500/15 dark:bg-indigo-400/15"
    >
      <div className="agy-switch-progress-bar h-full w-2/5 rounded-full" />
    </div>
  ) : null;

  const switchLabel = pendingSessionId
    ? pendingSessionTitle
      ? `正在切换至「${pendingSessionTitle}」`
      : '正在切换会话...'
    : '正在刷新会话...';

  const switchLoadingPill = showSwitchPill ? (
    <div className="pointer-events-none absolute inset-x-3 top-3.5 z-30 flex justify-center">
      <div
        role="status"
        aria-live="polite"
        data-session-switch-pill="true"
        className="agy-pop-down agy-switch-pill flex max-w-[min(24rem,100%)] items-center gap-2 rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-lg shadow-indigo-600/30 ring-1 ring-white/20 dark:bg-indigo-500 dark:shadow-indigo-950/60 dark:ring-white/15"
      >
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-white" />
        <span className="truncate">{switchLabel}</span>
      </div>
    </div>
  ) : null;

  if (showBlockingSessionLoader) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-slate-400">
        <Loader2 className="h-7 w-7 animate-spin text-indigo-500" />
        <span className="text-sm">正在加载会话记录...</span>
      </div>
    );
  }

  if (!session) {
    const showRecentBlock = draftRecentSessions.length > 0 || sessionsLoading;
    const showRecentSkeleton = sessionsLoading && draftRecentSessions.length === 0;
    return (
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {switchProgressBar}
        {switchLoadingPill}
        <div
          className={`flex flex-1 flex-col items-center overflow-y-auto px-4 pt-[clamp(2rem,14vh,7.5rem)] pb-8 ${
            showSwitchPill ? 'opacity-55 transition-opacity duration-150' : 'opacity-100'
          }`}
          style={{ scrollbarGutter: 'stable both-edges' }}
        >
          <div
            key={selectedWorkspacePath || selectedWorkspaceName || 'draft'}
            className={`${supportsViewTransition ? '' : 'agy-stage-enter '}w-full max-w-lg text-center`}
          >
          {/* Fixed top-anchored welcome header: 0px vertical shift regardless of recentSessions height */}
          <div className="space-y-5 sm:space-y-6">
            <img
              src="/icon.svg"
              alt="AGY"
              className="mx-auto h-14 w-14 rounded-2xl shadow-lg shadow-indigo-500/15 ring-1 ring-slate-900/10 dark:ring-indigo-500/30"
            />
            <div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                工作空间：{selectedWorkspaceName || '未选择'}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                可直接先在下方选好模型、思考强度与执行模式，发送首条消息时才会正式创建会话（不会产生空会话）
              </p>
            </div>

            <div className="flex justify-center">
              <button
                type="button"
                onClick={onFocusComposer}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.98]"
              >
                <MessageSquarePlus className="h-4 w-4" />
                在 {selectedWorkspaceName || '当前目录'} 开始对话
              </button>
            </div>

            {canManageAdditionalDirectories && onUpdateAdditionalDirectories && (() => {
              const candidateDirs = workspaces.filter(
                (w) =>
                  w.exists &&
                  (!selectedWorkspacePath || !isSameWorkspacePath(w.path, selectedWorkspacePath)) &&
                  !additionalDirectories.some((d) => isSameWorkspacePath(d, w.path))
              );
              const canAddMore =
                candidateDirs.length > 0 &&
                additionalDirectories.length < MAX_SESSION_ADDITIONAL_DIRECTORIES;
              return (
                <div className="mx-auto max-w-md space-y-2 text-left">
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {additionalDirectories.map((dirPath) => {
                      const matched = workspaces.find((w) => isSameWorkspacePath(w.path, dirPath));
                      const display = matched
                        ? formatWorkspaceAccentDisplay(matched, workspaces)
                        : { label: dirPath.replace(/\\/g, '/').split('/').pop() || dirPath, title: dirPath };
                      return (
                        <span
                          key={dirPath}
                          title={display.title}
                          className="inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 py-0.5 pr-1 pl-2 text-[11px] font-medium text-indigo-700 dark:border-sky-400/30 dark:bg-sky-500/12 dark:text-sky-200"
                        >
                          <span className="max-w-36 truncate">+ {display.label}</span>
                          <button
                            type="button"
                            onClick={() =>
                              void onUpdateAdditionalDirectories(
                                additionalDirectories.filter((d) => !isSameWorkspacePath(d, dirPath))
                              )
                            }
                            className="rounded-full p-0.5 transition hover:bg-indigo-500/20 dark:hover:bg-sky-500/25"
                            aria-label={`移除草稿附加目录 ${display.label}`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })}
                    {canAddMore && (
                      <button
                        type="button"
                        onClick={() => setDraftDirPickerOpen((v) => !v)}
                        aria-expanded={draftDirPickerOpen}
                        className="inline-flex items-center gap-1 rounded-full border border-dashed border-slate-300 bg-white/80 px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:border-indigo-400 hover:text-indigo-600 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:border-sky-400 dark:hover:text-sky-300"
                      >
                        <FolderPlus className="h-3 w-3" />
                        <span>
                          {draftDirPickerOpen
                            ? '收起附加目录'
                            : additionalDirectories.length > 0
                              ? '继续添加目录'
                              : '添加附加目录'}
                        </span>
                      </button>
                    )}
                  </div>

                  {draftDirPickerOpen && canAddMore && (
                    <div className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-slate-200/90 bg-white/95 p-1.5 shadow-sm dark:border-slate-800 dark:bg-slate-900/90">
                      <div className="px-2 py-0.5 text-[10px] text-slate-400 dark:text-slate-500">
                        选择其他受信任工作空间一并挂载到本次新会话（最多 {MAX_SESSION_ADDITIONAL_DIRECTORIES} 个）
                      </div>
                      {candidateDirs.map((ws) => {
                        const display = formatWorkspaceAccentDisplay(ws, workspaces);
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            onClick={() =>
                              void onUpdateAdditionalDirectories([...additionalDirectories, ws.path])
                            }
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-indigo-500/10 dark:hover:bg-sky-500/15"
                            title={ws.path}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium text-slate-800 dark:text-slate-100">
                                {display.label}
                              </div>
                              <div className="truncate font-mono text-[10px] text-slate-400 dark:text-slate-500">
                                {ws.path}
                              </div>
                            </div>
                            <span className="shrink-0 rounded bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:bg-sky-500/15 dark:text-sky-300">
                              + 挂载
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>

          <div
            className="agy-collapse-grid text-left"
            data-open={showRecentBlock ? 'true' : 'false'}
            aria-hidden={!showRecentBlock}
          >
            <div>
              <div className="pt-6">
                {showRecentSkeleton ? (
                  <div className="space-y-2" role="status" aria-label="正在加载最近会话">
                    <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      最近会话
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {[78, 66, 84, 70].map((w, idx) => (
                        <div
                          key={idx}
                          className="flex min-h-[72px] animate-pulse flex-col justify-between rounded-xl border border-slate-200/80 bg-white/80 p-3 dark:border-slate-800/80 dark:bg-slate-900/60"
                          style={{ animationDelay: `${idx * 70}ms` }}
                        >
                          <div
                            className="h-3.5 rounded bg-slate-200/85 dark:bg-slate-800/90"
                            style={{ width: `${w}%` }}
                          />
                          <div className="mt-2 flex items-center justify-between gap-2">
                            <div className="h-2.5 w-14 rounded bg-slate-200/65 dark:bg-slate-800/70" />
                            <div className="h-2.5 w-12 rounded bg-slate-200/55 dark:bg-slate-800/60" />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : draftRecentSessions.length > 0 ? (
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      最近会话
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {draftRecentSessions.slice(0, 4).map((s, idx) => {
                        const isPendingCard = Boolean(pendingSessionId && pendingSessionId === s.sessionId);
                        return (
                          <a
                            key={s.sessionId}
                            ref={animateDraftRecentCards ? lockItemEnterPace : undefined}
                            href={`#s=${encodeURIComponent(s.sessionId)}`}
                            aria-busy={isPendingCard || undefined}
                            style={
                              animateDraftRecentCards
                                ? ({ '--agy-stagger': `${idx * 30}ms` } as React.CSSProperties)
                                : undefined
                            }
                            onClick={(e) => {
                              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                              e.preventDefault();
                              const rect = e.currentTarget.getBoundingClientRect();
                              const origin =
                                e.clientX || e.clientY
                                  ? { x: e.clientX, y: e.clientY }
                                  : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                              onOpenSession(s.sessionId, s.cwd, origin);
                            }}
                            className={`${animateDraftRecentCards ? 'agy-item-in ' : ''}flex min-h-[72px] flex-col justify-between rounded-xl border p-3 text-left transition ${
                              isPendingCard
                                ? 'border-indigo-500/70 bg-indigo-500/8 ring-1 ring-indigo-500/25 dark:border-indigo-400/70 dark:bg-indigo-500/12'
                                : 'border-slate-200 bg-white hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-900/70'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="line-clamp-2 text-xs font-medium text-slate-800 dark:text-slate-100">
                                {s.title}
                              </div>
                              {isPendingCard && (
                                <span className="inline-flex shrink-0 items-center rounded-md bg-indigo-600/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 motion-safe:animate-pulse dark:bg-indigo-400/20 dark:text-indigo-200">
                                  切换中
                                </span>
                              )}
                            </div>
                            <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-slate-400">
                              <span className="min-w-0 truncate">{s.workspaceName}</span>
                              <span className="flex shrink-0 items-center gap-1 font-mono">
                                {s.size && (
                                  <>
                                    <span className="text-slate-400/90 dark:text-slate-500">{s.size}</span>
                                    <span className="opacity-50">·</span>
                                  </>
                                )}
                                <span>{formatRelativeTime(s.updatedAt)}</span>
                              </span>
                            </div>
                          </a>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex-1 overflow-hidden">
      {switchProgressBar}
      {switchLoadingPill}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        onTouchStart={handleUserScrollIntent}
        onWheel={handleUserScrollIntent}
        style={{ overflowAnchor: 'none' }}
        className={`agy-chat h-full overflow-y-auto px-3 py-4 sm:px-6 ${
          showSwitchPill ? 'opacity-55 transition-opacity duration-150' : 'opacity-100'
        }`}
      >
        <div
          ref={contentRef}
          key={supportsViewTransition ? undefined : session.sessionId}
          className={`${supportsViewTransition ? '' : 'agy-stage-enter '}agy-chat-column mx-auto max-w-4xl space-y-5 pb-6`}
        >
          {session.messages.length > 0 && session.hasMoreMessages && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={triggerLoadOlder}
                disabled={loadingOlderMessages}
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/90 px-3.5 py-1.5 text-xs font-medium text-slate-600 shadow-xs transition hover:border-indigo-400/60 hover:text-indigo-600 disabled:opacity-60 dark:border-slate-800 dark:bg-slate-900/90 dark:text-slate-300 dark:hover:border-indigo-500/50 dark:hover:text-indigo-300"
              >
                {loadingOlderMessages ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                    <span>正在加载更早记录...</span>
                  </>
                ) : (
                  <>
                    <ArrowUp className="h-3.5 w-3.5" />
                    <span>
                      加载更早记录
                      {!session.hasNewerMessages &&
                      typeof session.totalMessages === 'number' &&
                      session.totalMessages > session.messages.length
                        ? `（还有 ${session.totalMessages - session.messages.length} 条）`
                        : ''}
                    </span>
                  </>
                )}
              </button>
            </div>
          )}

          {session.messages.length > 0 &&
            !session.hasMoreMessages &&
            !session.hasNewerMessages &&
            (session.totalMessages ?? session.messages.length) > 6 && (
              <div className="text-center text-[11px] text-slate-400 dark:text-slate-500">
                已显示全部 {session.totalMessages ?? session.messages.length} 条记录
              </div>
            )}

          {session.messages.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
              会话已就绪（{session.cwd}），输入你的指令开始吧。输入{' '}
              <code className="rounded bg-slate-200/80 px-1 py-0.5 text-slate-700 dark:bg-slate-800 dark:text-slate-200">/</code>{' '}
              查看命令，输入{' '}
              <code className="rounded bg-slate-200/80 px-1 py-0.5 text-slate-700 dark:bg-slate-800 dark:text-slate-200">@</code>{' '}
              引用文件。
            </div>
          ) : (() => {
            const activeTurnStartIdx = resolveActiveTurnStartIndex(session);
            return session.messages.map((msg, msgIdx) => {
              const isLiveTrailingTurn = Boolean(
                session.isRunning &&
                  !session.hasNewerMessages &&
                  msgIdx === session.messages.length - 1
              );
              const isInActiveTurn = activeTurnStartIdx >= 0 && msgIdx >= activeTurnStartIdx;
              const changeBucket = msg.role === 'assistant' ? turnChangeBuckets?.get(msg.id) : undefined;
              return (
                <MessageBubble
                  key={msg.id}
                  sessionId={session.sessionId}
                  message={msg}
                  cwd={session.cwd}
                  additionalDirectories={session.additionalDirectories}
                  clockOffsetMs={clockOffsetMs}
                  isGitRepo={isGitRepo}
                  canRunLiveThoughts={isLiveTrailingTurn}
                  suppressTurnChanges={Boolean(changeBucket?.suppress)}
                  priorTurnBlocks={changeBucket?.priorBlocks}
                  onOpenFile={onOpenFile}
                  onOpenGitDiff={onOpenGitDiff}
                  onPreviewImage={onPreviewImage}
                  forkDisabled={Boolean(sessionLoading || forkingSession || isInActiveTurn)}
                  onForkFromMessage={onForkFromMessage}
                />
              );
            });
          })()}

          {session.hasNewerMessages && (
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {onLoadNewerMessages && (
                <button
                  type="button"
                  onClick={() => void onLoadNewerMessages()}
                  disabled={loadingNewerMessages}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/90 px-3.5 py-1.5 text-xs font-medium text-slate-600 shadow-xs transition hover:border-indigo-400/60 hover:text-indigo-600 disabled:opacity-60 dark:border-slate-800 dark:bg-slate-900/90 dark:text-slate-300 dark:hover:border-indigo-500/50 dark:hover:text-indigo-300"
                >
                  {loadingNewerMessages ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                      <span>正在加载更新记录...</span>
                    </>
                  ) : (
                    <>
                      <ArrowDown className="h-3.5 w-3.5" />
                      <span>加载更新记录</span>
                    </>
                  )}
                </button>
              )}
              {onReturnToLatest && (
                <button
                  type="button"
                  onClick={() => void onReturnToLatest()}
                  disabled={loadingNewerMessages}
                  className="inline-flex items-center gap-1.5 rounded-full border border-indigo-500/35 bg-indigo-500/10 px-3.5 py-1.5 text-xs font-medium text-indigo-600 shadow-xs transition hover:bg-indigo-500/20 disabled:opacity-60 dark:border-sky-400/35 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                  <span>{session.isRunning ? '回到最新（回复中）' : '回到最新'}</span>
                </button>
              )}
            </div>
          )}

          {session.isRunning && !session.hasNewerMessages && (() => {
            const waitingForUser =
              (session.pendingPermissions?.length || 0) + (session.pendingElicitations?.length || 0) > 0;
            const compacting = !waitingForUser && isActiveTurnCompacting(session);
            return (
              <div
                className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ${
                  waitingForUser
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-sky-500 dark:text-sky-400'
                }`}
              >
                {waitingForUser ? (
                  <Clock className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                )}
                <span>
                  {waitingForUser
                    ? '等待你的确认...'
                    : compacting
                      ? '正在压缩会话上下文...'
                      : 'Agent 正在执行中...'}
                </span>
                {session.turnStartedAt && (
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <span className="opacity-60">·</span>
                    <span>已耗时</span>
                    <LiveElapsed startedAt={session.turnStartedAt} clockOffsetMs={clockOffsetMs} />
                  </span>
                )}
                {!waitingForUser && (
                  <span className="text-[11px] opacity-75">
                    {compacting ? '（完成后将展示压缩摘要，可点击下方停止）' : '（可直接发消息插话，或点击下方停止）'}
                  </span>
                )}
              </div>
            );
          })()}

          {session.lastError && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-600 dark:text-rose-300">
              {session.lastError}
            </div>
          )}
        </div>
      </div>

      <button
        type="button"
        onPointerDown={handleScrollBtnPointerDown}
        onMouseDown={handleScrollBtnMouseDown}
        onClick={() => {
          if (session.hasNewerMessages && onReturnToLatest) {
            void onReturnToLatest();
          } else {
            scrollToBottom();
          }
        }}
        aria-hidden={pinnedToBottom && !session.hasNewerMessages}
        tabIndex={pinnedToBottom && !session.hasNewerMessages ? -1 : 0}
        className={`absolute right-4 bottom-4 flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg backdrop-blur transition-all duration-200 ease-out active:scale-95 ${
          session.hasNewerMessages
            ? 'border-indigo-500/40 bg-indigo-600 text-white hover:bg-indigo-500 dark:border-sky-400/40 dark:bg-indigo-600 dark:hover:bg-indigo-500'
            : 'border-slate-300 bg-white/95 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:bg-slate-800'
        } ${
          pinnedToBottom && !session.hasNewerMessages
            ? 'pointer-events-none translate-y-3 scale-95 opacity-0'
            : 'pointer-events-auto translate-y-0 scale-100 opacity-100'
        }`}
      >
        {session.hasNewerMessages && session.isRunning && (
          <span className="h-2 w-2 animate-pulse rounded-full bg-sky-300" />
        )}
        <ArrowDown className="h-3.5 w-3.5" />
        {session.hasNewerMessages ? '回到最新' : '回到底部'}
      </button>
    </div>
  );
}

const MessageBubble = React.memo(function MessageBubble({
  sessionId,
  message,
  cwd,
  additionalDirectories,
  clockOffsetMs,
  isGitRepo,
  canRunLiveThoughts,
  suppressTurnChanges = false,
  priorTurnBlocks,
  onOpenFile,
  onOpenGitDiff,
  onPreviewImage,
  forkDisabled = false,
  onForkFromMessage,
}: {
  sessionId: string;
  message: ChatMessage;
  cwd: string;
  additionalDirectories?: readonly string[];
  clockOffsetMs: number;
  isGitRepo: boolean;
  canRunLiveThoughts: boolean;
  suppressTurnChanges?: boolean;
  priorTurnBlocks?: readonly ChatBlock[];
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onOpenGitDiff?: (filePath: string, targetCwd?: string) => void;
  onPreviewImage: (img: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
  forkDisabled?: boolean;
  onForkFromMessage?: (acpMessageId: string) => void;
}) {
  const changedFiles = useMemo(() => {
    if (message.role !== 'assistant' || suppressTurnChanges) return [];
    if (!priorTurnBlocks || priorTurnBlocks.length === 0) {
      return extractTurnChangedFiles(message.blocks, cwd, additionalDirectories);
    }
    return extractTurnChangedFiles([...priorTurnBlocks, ...message.blocks], cwd, additionalDirectories);
  }, [message.role, message.blocks, cwd, additionalDirectories, suppressTurnChanges, priorTurnBlocks]);

  if (message.role === 'system') {
    const compactionBlocks = message.blocks.filter(
      (b): b is Extract<ChatMessage['blocks'][number], { kind: 'compaction' }> => b.kind === 'compaction'
    );
    if (compactionBlocks.length > 0) {
      return (
        <div data-message-id={message.id}>
          {compactionBlocks.map((b) => (
            <CompactionDivider key={b.id} info={b.compaction} />
          ))}
        </div>
      );
    }
    const sysText = message.blocks
      .filter((b): b is Extract<ChatMessage['blocks'][number], { kind: 'text' }> => b.kind === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!sysText) return null;
    return (
      <div
        data-message-id={message.id}
        className="my-1.5 text-center text-[11px] text-slate-400 dark:text-slate-500"
      >
        {sysText}
      </div>
    );
  }

  if (message.role === 'user') {
    const userTimeLabel = formatMessageTime(message.timestamp);
    return (
      <div data-message-id={message.id} className="agy-msg-user-wrap flex flex-col items-end rounded-2xl">
        <div className="agy-msg-user max-w-[90%] space-y-2 rounded-2xl rounded-tr-sm border border-[#c7dffb] bg-[#e8f3fe] px-4 py-2.5 text-sm text-slate-900 shadow-xs selection:bg-blue-500/30 dark:border-[#2a3f63] dark:bg-[#1a2942] dark:text-slate-100 dark:selection:bg-sky-400/35 sm:max-w-[78%]">
          {message.blocks.map((block) => {
            if (block.kind === 'text') {
              return (
                <div key={block.id} className="whitespace-pre-wrap break-words leading-relaxed">
                  {block.text}
                </div>
              );
            }
            if (block.kind === 'image') {
              const imgSrc = block.attachmentId
                ? api.getAttachmentUrl(block.attachmentId)
                : block.data
                  ? `data:${block.mimeType};base64,${block.data}`
                  : '';
              const downloadUrl = block.attachmentId ? api.getAttachmentUrl(block.attachmentId, true) : undefined;
              const sizeStr = formatAttachmentSize(block.size);
              return (
                <button
                  key={block.id}
                  type="button"
                  disabled={!imgSrc}
                  onClick={(e) => {
                    if (!imgSrc) return;
                    onPreviewImage(
                      {
                        kind: 'image',
                        src: imgSrc,
                        name: block.name || '图片附件',
                        copyPath: block.name || undefined,
                        size: block.size,
                        mimeType: block.mimeType,
                        downloadUrl,
                      },
                      e.currentTarget
                    );
                  }}
                  className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-left text-xs text-slate-800 transition hover:bg-white active:scale-[0.99] disabled:opacity-60 dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-100 dark:hover:bg-slate-900"
                  title="点击懒加载查看原图"
                >
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#dcecfc] dark:bg-slate-800">
                    <ImageIcon className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{block.name || '图片附件'}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                      {sizeStr && <span className="font-mono">{sizeStr}</span>}
                      {sizeStr && <span className="opacity-50">·</span>}
                      <span>点击查看原图</span>
                    </div>
                  </div>
                </button>
              );
            }
            if (block.kind === 'file') {
              const sizeStr = formatAttachmentSize(block.size);
              const mediaKind = classifyMediaKind(block.mimeType, block.name);
              if (mediaKind && block.attachmentId) {
                const mediaUrl = api.getAttachmentUrl(block.attachmentId);
                const downloadUrl = api.getAttachmentUrl(block.attachmentId, true);
                const mediaMeta =
                  mediaKind === 'audio'
                    ? {
                        label: '音频',
                        hint: '点击播放音频',
                        icon: <FileAudio className="h-4 w-4 text-violet-600 dark:text-violet-400" />,
                      }
                    : mediaKind === 'video'
                      ? {
                          label: '视频',
                          hint: '点击播放视频',
                          icon: <FileVideo className="h-4 w-4 text-rose-600 dark:text-rose-400" />,
                        }
                      : {
                          label: 'PDF',
                          hint: '点击预览 PDF',
                          icon: <FileText className="h-4 w-4 text-orange-600 dark:text-orange-400" />,
                        };
                return (
                  <div
                    key={block.id}
                    className="flex w-full max-w-xs items-center overflow-hidden rounded-xl border border-[#c7dffb] bg-white/80 text-xs text-slate-800 transition hover:bg-white dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-100 dark:hover:bg-slate-900"
                  >
                    <button
                      type="button"
                      onClick={(e) =>
                        onPreviewImage(
                          {
                            kind: mediaKind,
                            src: mediaUrl,
                            name: block.name,
                            copyPath: block.name,
                            size: block.size,
                            mimeType: block.mimeType,
                            downloadUrl,
                            openInNewTabUrl: mediaUrl,
                          },
                          e.currentTarget.parentElement ?? e.currentTarget
                        )
                      }
                      className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left active:scale-[0.99]"
                      title={mediaMeta.hint}
                    >
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#dcecfc] dark:bg-slate-800">
                        {mediaMeta.icon}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{block.name}</div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                          <span className="font-medium">{mediaMeta.label}</span>
                          {sizeStr && <span className="opacity-50">·</span>}
                          {sizeStr && <span className="font-mono">{sizeStr}</span>}
                          <span className="opacity-50">·</span>
                          <span>{mediaMeta.hint}</span>
                        </div>
                      </div>
                    </button>
                    <a
                      href={downloadUrl}
                      download={block.name}
                      className="flex h-full shrink-0 items-center justify-center border-l border-[#c7dffb]/80 px-2.5 py-2 text-slate-500 transition hover:bg-[#dcecfc]/60 hover:text-indigo-600 dark:border-[#2e456b] dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-sky-300"
                      title={`下载 ${block.name}`}
                      aria-label={`下载 ${block.name}`}
                    >
                      <Download className="h-3.5 w-3.5" />
                    </a>
                  </div>
                );
              }
              if (block.isText && block.attachmentId) {
                return (
                  <button
                    key={block.id}
                    type="button"
                    onClick={(e) => onOpenFile({ path: block.name, attachmentId: block.attachmentId }, e.currentTarget)}
                    className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-left text-xs text-slate-800 transition hover:bg-white active:scale-[0.99] dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-100 dark:hover:bg-slate-900"
                    title="点击懒加载预览文件内容"
                  >
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#dcecfc] dark:bg-slate-800">
                      <FileText className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{block.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                        {sizeStr && <span className="font-mono">{sizeStr}</span>}
                        {sizeStr && <span className="opacity-50">·</span>}
                        <span>点击预览</span>
                      </div>
                    </div>
                  </button>
                );
              }
              if (block.attachmentId) {
                return (
                  <a
                    key={block.id}
                    href={api.getAttachmentUrl(block.attachmentId, true)}
                    download={block.name}
                    className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-left text-xs text-slate-800 transition hover:bg-white active:scale-[0.99] dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-100 dark:hover:bg-slate-900"
                    title="点击下载附件"
                  >
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#dcecfc] dark:bg-slate-800">
                      <Download className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{block.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                        {sizeStr && <span className="font-mono">{sizeStr}</span>}
                        {sizeStr && <span className="opacity-50">·</span>}
                        <span>点击下载</span>
                      </div>
                    </div>
                  </a>
                );
              }
              return (
                <div
                  key={block.id}
                  className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-xs text-slate-700 dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-200"
                >
                  <FileText className="h-4 w-4 shrink-0" />
                  <span className="truncate">{block.name}</span>
                </div>
              );
            }
            return null;
          })}
        </div>
        {userTimeLabel && (
          <div className="mt-1 px-1">
            <TimingPopover
              kind="user"
              align="right"
              label={userTimeLabel}
              timestamp={message.timestamp}
              timingSource={message.timingSource}
            />
          </div>
        )}
      </div>
    );
  }

  const hasFinalTextCard = message.blocks.some((b) => b.kind === 'text' && b.isTurnFinal);
  let lastTextBlockIdx = -1;
  for (let i = message.blocks.length - 1; i >= 0; i -= 1) {
    if (message.blocks[i].kind === 'text') {
      lastTextBlockIdx = i;
      break;
    }
  }
  const canForkTurn = Boolean(message.acpMessageId && onForkFromMessage);
  const turnSummaryLabel =
    !hasFinalTextCard && message.durationMs !== undefined
      ? formatAssistantTimingLabel({
          timestamp: message.completedAt || message.timestamp,
          durationMs: message.durationMs,
          isTurnFinal: true,
          turnStatus: message.turnStatus,
        })
      : '';

  return (
    <div data-message-id={message.id} className="agy-msg-assistant space-y-2.5 rounded-2xl">
      {message.blocks.map((block, blockIdx) => {
        if (block.kind === 'thought') {
          return (
            <ThoughtCard
              key={block.id}
              text={block.text}
              startedAt={block.startedAt}
              completedAt={block.completedAt}
              durationMs={block.durationMs}
              canBeLive={canRunLiveThoughts && blockIdx === message.blocks.length - 1}
              clockOffsetMs={clockOffsetMs}
            />
          );
        }
        if (block.kind === 'tool') {
          return (
            <ToolCard
              key={block.id}
              sessionId={sessionId}
              tool={block.tool}
              cwd={cwd}
              additionalDirectories={additionalDirectories}
              clockOffsetMs={clockOffsetMs}
              onOpenFile={onOpenFile}
            />
          );
        }
        if (block.kind === 'plan') {
          return <PlanCard key={block.id} entries={block.entries} />;
        }
        if (block.kind === 'text') {
          return (
            <AssistantTextCard
              key={block.id}
              text={block.text}
              cwd={cwd}
              timestamp={block.timestamp}
              elapsedMs={block.elapsedMs}
              waitMs={block.waitMs}
              isTurnFinal={block.isTurnFinal}
              timingSource={block.timingSource}
              turnStatus={block.isTurnFinal ? message.turnStatus : undefined}
              onOpenFile={onOpenFile}
              onPreviewImage={onPreviewImage}
              forkMessageId={
                canForkTurn && blockIdx === lastTextBlockIdx ? message.acpMessageId : undefined
              }
              onForkFromMessage={onForkFromMessage}
              forkDisabled={forkDisabled}
            />
          );
        }
        return null;
      })}
      {changedFiles.length > 0 && (
        <TurnChangesBar
          files={changedFiles}
          cwd={cwd}
          isGitRepo={isGitRepo}
          onOpenFile={onOpenFile}
          onOpenGitDiff={onOpenGitDiff}
        />
      )}
      {(turnSummaryLabel || (canForkTurn && lastTextBlockIdx === -1)) && (
        <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
          <div>
            {turnSummaryLabel && (
              <TimingPopover
                kind="assistant"
                align="left"
                emphasized
                label={turnSummaryLabel}
                timestamp={message.completedAt || message.timestamp}
                durationMs={message.durationMs}
                waitMs={message.waitMs}
                isTurnFinal
                timingSource={message.timingSource}
                turnStatus={message.turnStatus}
              />
            )}
          </div>
          {canForkTurn && lastTextBlockIdx === -1 && message.acpMessageId && (
            <button
              type="button"
              disabled={forkDisabled}
              onClick={() => onForkFromMessage?.(message.acpMessageId!)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-100 hover:text-indigo-600 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-sky-300"
              title="从该回合分叉为新会话（共享同一本地工作目录，不会回滚磁盘文件）"
              aria-label="从该回合分叉为新会话"
            >
              <GitFork className="h-3 w-3" />
              <span>从此分叉</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
});

const AssistantTextCard = React.memo(function AssistantTextCard({
  text,
  cwd,
  timestamp,
  elapsedMs,
  waitMs,
  isTurnFinal,
  timingSource,
  turnStatus,
  onOpenFile,
  onPreviewImage,
  forkMessageId,
  onForkFromMessage,
  forkDisabled = false,
}: {
  text: string;
  cwd?: string;
  timestamp?: string;
  elapsedMs?: number;
  waitMs?: number;
  isTurnFinal?: boolean;
  timingSource?: TimingSource;
  turnStatus?: TurnFinishStatus;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage?: (img: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
  forkMessageId?: string;
  onForkFromMessage?: (acpMessageId: string) => void;
  forkDisabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  const timingLabel = formatAssistantTimingLabel({
    timestamp,
    durationMs: elapsedMs,
    isTurnFinal,
    turnStatus,
  });

  return (
    <div className="group rounded-2xl border border-slate-200/80 bg-white px-4 py-3 text-sm text-slate-800 shadow-xs dark:border-slate-800/80 dark:bg-slate-900/75 dark:text-slate-100">
      <div className="agy-md">
        <MarkdownContent
          text={text}
          workspaceCwd={cwd}
          onOpenFile={onOpenFile}
          onPreviewImage={onPreviewImage}
        />
      </div>
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-100 pt-1.5 dark:border-slate-800/70">
        <div>
          {timingLabel && (
            <TimingPopover
              kind="assistant"
              align="left"
              emphasized={Boolean(isTurnFinal)}
              label={timingLabel}
              timestamp={timestamp}
              durationMs={elapsedMs}
              waitMs={waitMs}
              isTurnFinal={Boolean(isTurnFinal)}
              timingSource={timingSource}
              turnStatus={turnStatus}
            />
          )}
        </div>
        <div className="flex items-center gap-1">
          {forkMessageId && onForkFromMessage && (
            <button
              type="button"
              disabled={forkDisabled}
              onClick={() => onForkFromMessage(forkMessageId)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-100 hover:text-indigo-600 active:scale-95 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-sky-300"
              title="从该回合分叉为新会话（共享同一本地工作目录，不会回滚磁盘文件）"
              aria-label="从该回合分叉为新会话"
            >
              <GitFork className="h-3 w-3" />
              <span>从此分叉</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 active:scale-95 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            title="复制本条回复"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>
    </div>
  );
});

const ThoughtCard = React.memo(function ThoughtCard({
  text,
  startedAt,
  completedAt,
  durationMs,
  canBeLive,
  clockOffsetMs,
}: {
  text: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  canBeLive: boolean;
  clockOffsetMs: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const isThoughtRunning = Boolean(canBeLive && startedAt && !completedAt && durationMs === undefined);
  const thoughtDurationLabel = !isThoughtRunning ? formatDuration(durationMs) : '';
  const thoughtTimingTitle =
    startedAt && completedAt
      ? `${formatFullLocalTime(startedAt)} → ${formatFullLocalTime(completedAt)}`
      : startedAt
        ? `开始于 ${formatFullLocalTime(startedAt)}`
        : undefined;

  return (
    <div className="rounded-xl border border-slate-200/80 bg-slate-100/70 dark:border-slate-800 dark:bg-slate-900/50">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
      >
        {isThoughtRunning ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-purple-400" />
        ) : (
          <Brain className="h-3.5 w-3.5 shrink-0 text-purple-400" />
        )}
        <span className="shrink-0 font-medium">思考过程</span>
        <span className="min-w-0 flex-1 truncate text-[11px] opacity-70">
          ({text.length} 字符)
        </span>
        {isThoughtRunning && startedAt ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-sky-500 dark:text-sky-400"
            title={thoughtTimingTitle}
          >
            <LiveElapsed startedAt={startedAt} clockOffsetMs={clockOffsetMs} />
          </span>
        ) : thoughtDurationLabel ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500"
            title={thoughtTimingTitle}
          >
            {thoughtDurationLabel}
          </span>
        ) : null}
        <span className="shrink-0">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded && (
        <div className="max-h-72 overflow-y-auto border-t border-slate-200/70 px-3 py-2.5 text-xs leading-relaxed whitespace-pre-wrap text-slate-600 dark:border-slate-800 dark:text-slate-400">
          {text}
        </div>
      )}
    </div>
  );
});

const ToolCard = React.memo(function ToolCard({
  sessionId,
  tool,
  cwd,
  additionalDirectories,
  clockOffsetMs,
  onOpenFile,
}: {
  sessionId: string;
  tool: ToolCallItem;
  cwd: string;
  additionalDirectories?: readonly string[];
  clockOffsetMs: number;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detailTool, setDetailTool] = useState<ToolCallItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const lastAttemptKeyRef = useRef<string | null>(null);

  // Lazy-fetch stripped tool payload when expanded, and re-fetch if tool status transitions (e.g. in_progress -> completed)
  useEffect(() => {
    if (!expanded || !tool.detailOmitted) return;
    const targetKey = `${sessionId}:${tool.toolCallId}:${tool.status || ''}:${retrySeq}`;
    if (lastAttemptKeyRef.current === targetKey) return;
    lastAttemptKeyRef.current = targetKey;
    let cancelled = false;
    let settled = false;
    setDetailLoading(true);
    setDetailError(null);
    void api
      .getToolCallDetail(sessionId, tool.toolCallId, cwd)
      .then((res) => {
        if (!cancelled) setDetailTool(res.tool);
      })
      .catch((err) => {
        if (!cancelled) setDetailError(err instanceof Error ? err.message : '加载工具详情失败');
      })
      .finally(() => {
        settled = true;
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      if (!settled && lastAttemptKeyRef.current === targetKey) {
        lastAttemptKeyRef.current = null;
      }
    };
  }, [expanded, tool.detailOmitted, tool.toolCallId, tool.status, sessionId, cwd, retrySeq]);

  const matchedDetail = detailTool && detailTool.toolCallId === tool.toolCallId ? detailTool : null;
  const effectiveTool: ToolCallItem = !tool.detailOmitted
    ? tool
    : matchedDetail
      ? { ...matchedDetail, status: tool.status, title: tool.title || matchedDetail.title }
      : tool;

  const statusLower = (tool.status || '').toLowerCase();
  const isDone = statusLower === 'completed' || statusLower === 'done';
  const isFailed =
    statusLower === 'failed' || statusLower === 'error' || statusLower === 'cancelled' || statusLower === 'canceled';
  const isToolRunning = !isDone && !isFailed && !tool.completedAt;
  const toolDurationLabel = !isToolRunning ? formatDuration(tool.durationMs) : '';
  const toolTimingTitle =
    tool.startedAt && tool.completedAt
      ? `${formatFullLocalTime(tool.startedAt)} → ${formatFullLocalTime(tool.completedAt)}`
      : tool.startedAt
        ? `开始于 ${formatFullLocalTime(tool.startedAt)}`
        : undefined;

  const statusIcon = isDone ? (
    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
  ) : isFailed ? (
    <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
  ) : (
    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
  );

  const displayTitle = formatToolCardTitle(tool.title, cwd, tool.name, tool.kind, additionalDirectories);

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/90 dark:border-slate-800 dark:bg-slate-900/60">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-slate-100/80 dark:hover:bg-slate-800/60"
      >
        {statusIcon}
        <Terminal className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span className="shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
          {tool.name}
        </span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300"
          title={tool.title}
        >
          {displayTitle}
        </span>
        {isToolRunning && tool.startedAt ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-sky-500 dark:text-sky-400"
            title={toolTimingTitle}
          >
            <LiveElapsed startedAt={tool.startedAt} clockOffsetMs={clockOffsetMs} />
          </span>
        ) : toolDurationLabel ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500"
            title={toolTimingTitle}
          >
            {toolDurationLabel}
          </span>
        ) : null}
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-slate-200 p-3 text-xs dark:border-slate-800">
          {detailLoading && (
            <div className="flex items-center gap-2 py-1 text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
              <span>正在加载工具详情...</span>
            </div>
          )}

          {detailError && !detailLoading && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-rose-600 dark:text-rose-300">
              <span className="truncate">{detailError}</span>
              <button
                type="button"
                onClick={() => setRetrySeq((n) => n + 1)}
                className="shrink-0 rounded bg-rose-500/20 px-2 py-0.5 font-medium hover:bg-rose-500/30"
              >
                重试
              </button>
            </div>
          )}

          {effectiveTool.locations && effectiveTool.locations.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {effectiveTool.locations.map((loc, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={(e) => onOpenFile({ path: loc.path, cwd, startLine: loc.line, endLine: loc.line }, e.currentTarget)}
                  className="rounded bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-600 transition hover:bg-indigo-500/20 dark:text-indigo-300"
                  title={loc.path}
                >
                  {toDisplayRelativePath(loc.path, cwd)}
                  {loc.line ? `:${loc.line}` : ''}
                </button>
              ))}
            </div>
          )}

          {effectiveTool.rawInput !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Input
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                {formatToolPayload(effectiveTool.rawInput)}
              </pre>
            </div>
          )}

          {effectiveTool.content && effectiveTool.content.length > 0 && (
            <div className="space-y-1.5">
              {effectiveTool.content.map((item, idx) => {
                if (item.type === 'diff') {
                  return (
                    <div key={idx} className="overflow-hidden rounded-lg border border-slate-700">
                      {item.path && (
                        <div
                          className="bg-slate-800 px-2.5 py-1 font-mono text-[10px] text-slate-300"
                          title={item.path}
                        >
                          Diff: {toDisplayRelativePath(item.path, cwd)}
                        </div>
                      )}
                      <pre className="max-h-64 overflow-auto bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                        {item.oldText ? `- ${item.oldText.slice(0, 1500)}\n` : ''}
                        {item.newText ? `+ ${item.newText.slice(0, 1500)}` : ''}
                      </pre>
                    </div>
                  );
                }
                const textVal = item.text || item.content?.text;
                if (!textVal) return null;
                return (
                  <pre
                    key={idx}
                    className="max-h-60 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200"
                  >
                    {textVal.slice(0, 6000)}
                  </pre>
                );
              })}
            </div>
          )}

          {effectiveTool.rawOutput !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Output
              </div>
              <pre className="max-h-64 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                {formatToolPayload(effectiveTool.rawOutput)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const CHANGE_KIND_META: Record<
  TurnChangedFile['changeKind'],
  { label: string; badgeClass: string }
> = {
  created: {
    label: '新增',
    badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  modified: {
    label: '修改',
    badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
  deleted: {
    label: '删除',
    badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
};

const TurnChangesBar = React.memo(function TurnChangesBar({
  files,
  cwd,
  isGitRepo,
  onOpenFile,
  onOpenGitDiff,
}: {
  files: TurnChangedFile[];
  cwd: string;
  isGitRepo: boolean;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onOpenGitDiff?: (filePath: string, targetCwd?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  let createdCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;
  for (const f of files) {
    if (f.changeKind === 'created') createdCount += 1;
    else if (f.changeKind === 'deleted') deletedCount += 1;
    else modifiedCount += 1;
  }
  const hasNonModify = createdCount > 0 || deletedCount > 0;
  const summaryTitle = hasNonModify
    ? `本轮变更了 ${files.length} 个文件`
    : `本轮修改了 ${files.length} 个文件`;

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/90 dark:border-slate-800 dark:bg-slate-900/60">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-slate-100/80 dark:hover:bg-slate-800/60"
      >
        <FileDiff className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
        <span className="min-w-0 truncate font-medium text-slate-700 dark:text-slate-200">
          {summaryTitle}
        </span>
        {hasNonModify && (
          <span className="flex shrink-0 items-center gap-1 font-mono text-[10px] font-medium">
            {createdCount > 0 && (
              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
                +{createdCount}
              </span>
            )}
            {modifiedCount > 0 && (
              <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-700 dark:text-sky-300">
                ~{modifiedCount}
              </span>
            )}
            {deletedCount > 0 && (
              <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-700 dark:text-rose-300">
                -{deletedCount}
              </span>
            )}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-slate-400 dark:text-slate-500">
          <span className="hidden sm:inline">{expanded ? '收起' : '展开'}</span>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>

      {expanded && (
        <div className="divide-y divide-slate-200/70 border-t border-slate-200/80 bg-white/75 dark:divide-slate-800/70 dark:border-slate-800 dark:bg-slate-950/35">
          {files.map((item) => {
            const meta = CHANGE_KIND_META[item.changeKind];
            const canPreview = item.changeKind !== 'deleted';
            const isExtraRoot = Boolean(item.workspaceCwd && !isSameWorkspacePath(item.workspaceCwd, cwd));
            const canDiff = (isGitRepo || isExtraRoot) && item.inWorkspace && Boolean(onOpenGitDiff);
            return (
              <div
                key={item.path}
                className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2 text-xs sm:flex-nowrap"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${meta.badgeClass}`}
                  >
                    {meta.label}
                  </span>
                  <span
                    className={`min-w-0 truncate font-mono text-[11px] text-slate-700 dark:text-slate-200 ${
                      item.changeKind === 'deleted' ? 'line-through opacity-75' : ''
                    }`}
                    title={item.path}
                  >
                    {item.displayPath}
                  </span>
                  {!item.inWorkspace && (
                    <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                      工作区外
                    </span>
                  )}
                  {item.editCount > 1 && (
                    <span
                      className="shrink-0 rounded bg-slate-200/80 px-1 py-0.5 font-mono text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                      title={`本轮共变更 ${item.editCount} 次`}
                    >
                      ×{item.editCount}
                    </span>
                  )}
                </div>

                {(canPreview || canDiff) && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {canPreview && (
                      <button
                        type="button"
                        onClick={(e) =>
                          onOpenFile(
                            {
                              path: item.path,
                              cwd: item.workspaceCwd || cwd,
                              ...(item.startLine ? { startLine: item.startLine, endLine: item.startLine } : {}),
                            },
                            e.currentTarget
                          )
                        }
                        className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 active:scale-95 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                      >
                        查看文件
                      </button>
                    )}
                    {canDiff && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenGitDiff?.(item.workspaceRelativePath || item.displayPath, item.workspaceCwd || cwd)
                        }
                        className="rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-500/20 active:scale-95 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25"
                      >
                        查看 Diff
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});

const PlanCard = React.memo(function PlanCard({ entries }: { entries: PlanEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/5 p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-300">
        <ListChecks className="h-4 w-4" />
        执行计划
      </div>
      <div className="space-y-1.5">
        {entries.map((entry, idx) => {
          const st = entry.status.toLowerCase();
          return (
            <div key={idx} className="flex items-start gap-2 text-xs">
              {st === 'completed' || st === 'done' ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
              ) : st === 'in_progress' ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
              ) : (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
              )}
              <span className={st === 'completed' || st === 'done' ? 'text-slate-400 line-through' : 'text-slate-700 dark:text-slate-200'}>
                {entry.content}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function formatToolPayload(val: unknown): string {
  if (typeof val === 'string') return val.slice(0, 6000);
  if (val && typeof val === 'object' && 'output' in val && typeof (val as { output?: unknown }).output === 'string') {
    return (val as { output: string }).output.slice(0, 6000);
  }
  try {
    return JSON.stringify(val, null, 2).slice(0, 6000);
  } catch {
    return String(val);
  }
}
