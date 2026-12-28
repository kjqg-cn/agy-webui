import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Cpu,
  FileAudio,
  FileCode2,
  FileText,
  FileVideo,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Minimize2,
  Paperclip,
  Plus,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  Slash,
  Square,
  X,
  Zap,
} from 'lucide-react';
import {
  classifyMediaKind,
  getWorkspaceMediaMimeByExt,
  isSafeInlineMediaMime,
  type AcpConfigOption,
  type AcpModesState,
  type AcpSlashCommand,
  type FilePreviewRequest,
  type PromptSnippet,
  type WorkspaceInfo,
  type WorkspaceMediaKind,
  type WorkspaceSearchEntry,
} from '@shared/protocol';
import type { PromptSendStage } from '../hooks/useAgyWebUI';
import { useChatOverlayGuard } from '../hooks/useChatOverlayGuard';
import { isSameWorkspacePath } from '../lib/sessionActivity';
import { formatWorkspaceAccentDisplay, lockControlEnterPace } from '../lib/theme';
import {
  parseLocalPanelSlashCommand,
  type LocalExtraSlashAction,
  type WorkspacePanelTab,
} from '../lib/workspacePanel';
import { api } from '../lib/api';
import { computeComposerPopoverMaxHeight } from '../lib/chatScroll';
import {
  computeCtrlLeftAcrossNewline,
  INITIAL_COMPOSER_HISTORY_STATE,
  INITIAL_COMPOSER_LAYOUT_STATE,
  resolveComposerLayoutState,
  resolveComposerSessionSwitch,
  stepComposerHistory,
  type ComposerHistoryState,
  type ComposerLayoutState,
} from '../lib/composerKeys';
import {
  insertSnippetAtCursor,
  resolveSnippetClickBehavior,
  selectQuickSlashCommands,
} from '../lib/promptSnippets';
import { CustomSelect } from './CustomSelect';
import type { ImagePreviewTarget } from './ImageLightbox';

interface ComposerProps {
  sessionId: string | null;
  cwd: string;
  additionalDirectories?: string[];
  workspaces?: WorkspaceInfo[];
  isRunning: boolean;
  disabled: boolean;
  submitDisabled?: boolean;
  configOptions: AcpConfigOption[];
  modes: AcpModesState | null;
  availableCommands: AcpSlashCommand[];
  userHistory?: string[];
  promptSnippets?: PromptSnippet[];
  promptSnippetsSynced?: boolean;
  onOpenSnippetsManager?: () => void;
  onSend: (
    text: string,
    files: File[],
    clientMessageId?: string,
    onStage?: (stage: PromptSendStage) => void
  ) => Promise<boolean>;
  onCancel: () => void;
  onSetConfig: (configId: string, value: string) => void;
  onSetMode: (modeId: string) => void;
  onOpenResume: () => void;
  onForkSession?: (
    initialPrompt?: string
  ) =>
    | Promise<
        | boolean
        | {
            ok: boolean;
            sessionId?: string;
            switchedToFork?: boolean;
            followUpSent?: boolean;
            followUpStatus?: 'none' | 'sent' | 'failed' | 'not_sent';
          }
      >
    | boolean;
  /** Unsent `/fork <followUp>` bound specifically to `sessionId` (only non-null when that target fork is open). */
  pendingForkFollowUp?: string | null;
  onStorePendingForkFollowUp?: (sessionId: string, text: string) => void;
  onConsumePendingForkFollowUp?: (sessionId: string) => void;
  onOpenWorkspacePanel?: (
    tab: WorkspacePanelTab,
    opts?: { outlineMode?: 'outline' | 'search'; query?: string }
  ) => void;
  onLocalSlashAction?: (action: LocalExtraSlashAction) => void;
  onPreviewImage: (img: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
  onRevokePreviewUrl?: (url: string) => void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onError?: (msg: string) => void;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

interface PendingAttachment {
  id: string;
  file: File;
  kind: 'image' | 'file';
  mediaKind?: WorkspaceMediaKind;
  resolvedMime?: string;
  previewUrl?: string;
}

const MAX_ATTACHMENTS = 5;
const MAX_SINGLE_FILE_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENTS_BYTES = 20 * 1024 * 1024;
// WebUI slash commands that accept optional arguments (or trigger side effects like /fork):
// selecting them from completion/menu inserts `/<cmd> ` so the user can type arguments instead of executing prematurely.
const WEBUI_ARG_COMMANDS = new Set(['fork', 'btw', 'files', 'diff', 'outline', 'search', 'model', 'effort']);
const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);
const SAFE_RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif)$/i;
const EMPTY_USER_HISTORY: string[] = [];
const EMPTY_PROMPT_SNIPPETS: PromptSnippet[] = [];
const EMPTY_ADDITIONAL_DIRS: string[] = [];
const EMPTY_WORKSPACES: WorkspaceInfo[] = [];

function createTextareaMeasureMirror(textarea: HTMLTextAreaElement, style: CSSStyleDeclaration): HTMLDivElement {
  const mirror = document.createElement('div');
  mirror.setAttribute('aria-hidden', 'true');
  mirror.style.position = 'fixed';
  mirror.style.top = '-9999px';
  mirror.style.left = '-9999px';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.boxSizing = 'border-box';
  mirror.style.width = `${textarea.clientWidth}px`;
  mirror.style.padding = style.padding;
  mirror.style.border = '0';
  mirror.style.font = style.font;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.wordSpacing = style.wordSpacing;
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  mirror.style.wordBreak = style.wordBreak;
  return mirror;
}

function measureTextareaVisualLineBoundary(
  textarea: HTMLTextAreaElement,
  pos: number
): { onFirstVisualLine: boolean; onLastVisualLine: boolean } {
  const value = textarea.value;
  if (!value) {
    return { onFirstVisualLine: true, onLastVisualLine: true };
  }
  const clampedPos = Math.max(0, Math.min(pos, value.length));
  const logicallyFirst = clampedPos === 0 || value.lastIndexOf('\n', clampedPos - 1) === -1;
  const logicallyLast = value.indexOf('\n', clampedPos) === -1;
  if (!logicallyFirst && !logicallyLast) {
    return { onFirstVisualLine: false, onLastVisualLine: false };
  }
  if (typeof window === 'undefined' || typeof document === 'undefined' || textarea.clientWidth <= 0) {
    return { onFirstVisualLine: logicallyFirst, onLastVisualLine: logicallyLast };
  }

  const style = window.getComputedStyle(textarea);
  const lineHeight = parseFloat(style.lineHeight) || 20;
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  if (!value.includes('\n') && textarea.scrollHeight <= padY + lineHeight * 1.5) {
    return { onFirstVisualLine: true, onLastVisualLine: true };
  }

  const mirror = createTextareaMeasureMirror(textarea, style);
  const firstMarker = document.createElement('span');
  firstMarker.textContent = '\u200b';
  const caretMarker = document.createElement('span');
  caretMarker.textContent = '\u200b';
  const lastMarker = document.createElement('span');
  lastMarker.textContent = '\u200b';

  mirror.appendChild(firstMarker);
  mirror.appendChild(document.createTextNode(value.slice(0, clampedPos)));
  mirror.appendChild(caretMarker);
  mirror.appendChild(document.createTextNode(value.slice(clampedPos)));
  mirror.appendChild(lastMarker);

  document.body.appendChild(mirror);
  try {
    const firstTop = firstMarker.getBoundingClientRect().top;
    const caretTop = caretMarker.getBoundingClientRect().top;
    const lastTop = lastMarker.getBoundingClientRect().top;
    const tolerance = Math.max(2, lineHeight * 0.35);
    return {
      onFirstVisualLine: logicallyFirst && Math.abs(caretTop - firstTop) <= tolerance,
      onLastVisualLine: logicallyLast && Math.abs(lastTop - caretTop) <= tolerance,
    };
  } finally {
    mirror.remove();
  }
}

function isTextVisuallyMultilineInTextarea(textarea: HTMLTextAreaElement, candidate: string): boolean {
  if (!candidate) return false;
  if (candidate.includes('\n')) return true;
  if (typeof window === 'undefined' || typeof document === 'undefined' || textarea.clientWidth <= 0) {
    return false;
  }
  const style = window.getComputedStyle(textarea);
  const lineHeight = parseFloat(style.lineHeight) || 20;
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const mirror = createTextareaMeasureMirror(textarea, style);
  mirror.textContent = candidate;
  document.body.appendChild(mirror);
  try {
    return mirror.scrollHeight > padY + lineHeight * 1.5;
  } finally {
    mirror.remove();
  }
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function createClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cm_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function triggerViewportResync(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('agy:resync-viewport'));
  }
}

function useIsTouchDevice(): boolean {
  const [isTouch, setIsTouch] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(pointer: coarse)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(pointer: coarse)');
    const onChange = (e: MediaQueryListEvent) => setIsTouch(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return isTouch;
}

export function Composer({
  sessionId,
  cwd,
  additionalDirectories = EMPTY_ADDITIONAL_DIRS,
  workspaces = EMPTY_WORKSPACES,
  isRunning,
  disabled,
  submitDisabled = false,
  configOptions,
  modes,
  availableCommands,
  userHistory = EMPTY_USER_HISTORY,
  promptSnippets = EMPTY_PROMPT_SNIPPETS,
  promptSnippetsSynced = false,
  onOpenSnippetsManager,
  onSend,
  onCancel,
  onSetConfig,
  onSetMode,
  onOpenResume,
  onForkSession,
  pendingForkFollowUp = null,
  onStorePendingForkFollowUp,
  onConsumePendingForkFollowUp,
  onOpenWorkspacePanel,
  onLocalSlashAction,
  onPreviewImage,
  onRevokePreviewUrl,
  onOpenFile,
  onError,
  inputRef,
}: ComposerProps) {
  const isTouchDevice = useIsTouchDevice();
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const [showAllSlash, setShowAllSlash] = useState(false);
  const [quickSlashOverflows, setQuickSlashOverflows] = useState(false);
  const [popoverAvailableHeight, setPopoverAvailableHeight] = useState<number | null>(null);
  const [quickPopoverGeometry, setQuickPopoverGeometry] = useState<{
    bottomOffset: number;
    availableHeight: number;
  } | null>(null);
  const [snippetFilter, setSnippetFilter] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendStage, setSendStage] = useState<PromptSendStage | null>(null);
  const [fileSuggestions, setFileSuggestions] = useState<WorkspaceSearchEntry[]>([]);
  const [activeMention, setActiveMention] = useState<{ start: number; query: string } | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [historyState, setHistoryState] = useState<ComposerHistoryState>(INITIAL_COMPOSER_HISTORY_STATE);
  const [layoutState, setLayoutState] = useState<ComposerLayoutState>(INITIAL_COMPOSER_LAYOUT_STATE);
  const [textareaBottomFade, setTextareaBottomFade] = useState(false);
  const historyStateRef = useRef<ComposerHistoryState>(INITIAL_COMPOSER_HISTORY_STATE);
  const textRef = useRef(text);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef || internalTextareaRef;
  const pendingCaretPosRef = useRef<number | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sessionIdRef = useRef<string | null>(sessionId);
  const sendingRef = useRef(false);
  const draftRevisionRef = useRef(0);
  const pendingSubmitRef = useRef<{ signature: string; clientMessageId: string } | null>(null);
  const failedForkFollowUpRef = useRef<{ sessionId: string; text: string } | null>(null);
  /** Tracks when the current composer text is an unsent `/fork <followUp>` bound strictly to a target fork session. */
  const boundForkFollowUpRef = useRef<{ sessionId: string; text: string } | null>(null);

  const setSendingSync = (next: boolean) => {
    sendingRef.current = next;
    setSending(next);
  };

  const setHistoryStateSync = (next: ComposerHistoryState) => {
    historyStateRef.current = next;
    setHistoryState(next);
  };

  useEffect(() => {
    textRef.current = text;
  }, [text]);

  useEffect(() => {
    const prevSid = sessionIdRef.current;
    sessionIdRef.current = sessionId;
    if (prevSid === sessionId) return;
    // If the composer currently holds an unsent follow-up bound to `prevSid`, park it back
    // onto `prevSid` and clear the shared input so it can never leak into or be sent to `sessionId`.
    const bound = boundForkFollowUpRef.current;
    if (bound && prevSid && bound.sessionId === prevSid) {
      boundForkFollowUpRef.current = null;
      const toPark = textRef.current.trim() || bound.text.trim();
      if (toPark) {
        onStorePendingForkFollowUp?.(prevSid, toPark);
      }
      textRef.current = '';
      setText('');
      setActiveMention(null);
      setFileSuggestions([]);
      setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
      setSlashDismissed(false);
      return;
    }
    const resolved = resolveComposerSessionSwitch(historyStateRef.current, textRef.current);
    historyStateRef.current = resolved.state;
    setHistoryState(resolved.state);
    if (resolved.restoredDraft) {
      textRef.current = resolved.nextText;
      setText(resolved.nextText);
      setActiveMention(null);
      setFileSuggestions([]);
    }
    setSlashDismissed(false);
  }, [sessionId, onStorePendingForkFollowUp]);

  // Hydrate an unsent `/fork <followUp>` bound to this fork session once it is opened (only when composer is empty & idle)
  useEffect(() => {
    if (!sessionId || !pendingForkFollowUp) return;
    if (sendingRef.current) return;
    if (textRef.current.trim().length > 0) return;
    draftRevisionRef.current += 1;
    boundForkFollowUpRef.current = { sessionId, text: pendingForkFollowUp };
    textRef.current = pendingForkFollowUp;
    setText(pendingForkFollowUp);
    setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
    setSlashDismissed(false);
    setActiveMention(null);
    pendingCaretPosRef.current = pendingForkFollowUp.length;
    onConsumePendingForkFollowUp?.(sessionId);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [sessionId, pendingForkFollowUp, onConsumePendingForkFollowUp, textareaRef]);

  useLayoutEffect(() => {
    const pos = pendingCaretPosRef.current;
    if (pos === null) return;
    pendingCaretPosRef.current = null;
    const el = textareaRef.current;
    if (!el) return;
    const clamped = Math.max(0, Math.min(pos, el.value.length));
    el.setSelectionRange(clamped, clamped, 'none');
    el.scrollTop = clamped === 0 ? 0 : el.scrollHeight;
  }, [text, historyState, textareaRef]);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const popoverAnchorRef = useRef<HTMLDivElement | null>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const quickMenuRef = useRef<HTMLDivElement | null>(null);
  const quickTriggerRef = useRef<HTMLButtonElement | null>(null);
  const quickSlashStripRef = useRef<HTMLDivElement | null>(null);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const onRevokePreviewUrlRef = useRef(onRevokePreviewUrl);

  useEffect(() => {
    onRevokePreviewUrlRef.current = onRevokePreviewUrl;
  }, [onRevokePreviewUrl]);

  const revokePreviewUrl = (url?: string) => {
    if (!url) return;
    if (onRevokePreviewUrlRef.current) {
      onRevokePreviewUrlRef.current(url);
    } else {
      URL.revokeObjectURL(url);
    }
  };

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // Revoke any remaining local ObjectURLs on unmount (deferring if still open in ImageLightbox)
  useEffect(() => {
    return () => {
      for (const att of attachmentsRef.current) {
        if (att.previewUrl) {
          if (onRevokePreviewUrlRef.current) {
            onRevokePreviewUrlRef.current(att.previewUrl);
          } else {
            URL.revokeObjectURL(att.previewUrl);
          }
        }
      }
    };
  }, []);

  // Re-sync viewport when user cancels the native mobile file/image picker
  useEffect(() => {
    const imgInput = imageInputRef.current;
    const fileInput = fileInputRef.current;
    const onCancelPicker = () => triggerViewportResync();
    imgInput?.addEventListener('cancel', onCancelPicker);
    fileInput?.addEventListener('cancel', onCancelPicker);
    return () => {
      imgInput?.removeEventListener('cancel', onCancelPicker);
      fileInput?.removeEventListener('cancel', onCancelPicker);
    };
  }, []);

  // Close attachment picker popover on outside click / Escape
  useEffect(() => {
    if (!attachMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (attachMenuRef.current && !attachMenuRef.current.contains(e.target as Node)) {
        setAttachMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAttachMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [attachMenuOpen]);

  // Close quick snippets & slash-bar popover on outside click / Escape
  useEffect(() => {
    if (!quickMenuOpen) {
      setSnippetFilter('');
      setShowAllSlash(false);
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (quickMenuRef.current?.contains(target) || quickTriggerRef.current?.contains(target)) {
        return;
      }
      setQuickMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQuickMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [quickMenuOpen]);

  const modelOpt = configOptions.find((o) => o.id === 'model' || o.category === 'model');
  const thoughtOpt = configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');

  // Slash menu active when input starts with `/` and has no whitespace yet
  const slashQuery = useMemo(() => {
    if (!text.startsWith('/') || /\s/.test(text)) return null;
    return text.slice(1).toLowerCase();
  }, [text]);

  const matchedCommands = useMemo(() => {
    if (slashQuery === null || slashDismissed) return [];
    return availableCommands.filter(
      (c) =>
        c.name.toLowerCase().includes(slashQuery) ||
        c.description.toLowerCase().includes(slashQuery) ||
        (c.aliases || []).some((a) => a.toLowerCase().includes(slashQuery))
    );
  }, [availableCommands, slashQuery, slashDismissed]);

  const quickSlashCommands = useMemo(
    () => selectQuickSlashCommands(availableCommands, 9),
    [availableCommands]
  );

  // Only display the horizontal swipe hint when the quick `/` strip actually overflows its container
  useLayoutEffect(() => {
    if (!quickMenuOpen) {
      setQuickSlashOverflows(false);
      return;
    }
    const el = quickSlashStripRef.current;
    if (!el) return;
    const measure = () => {
      setQuickSlashOverflows(el.scrollWidth > el.clientWidth + 2);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [quickMenuOpen, quickSlashCommands, availableCommands.length, showAllSlash]);

  const filteredSnippets = useMemo(() => {
    const q = snippetFilter.trim().toLowerCase();
    if (!q) return promptSnippets;
    return promptSnippets.filter(
      (s) => s.title.toLowerCase().includes(q) || s.content.toLowerCase().includes(q)
    );
  }, [promptSnippets, snippetFilter]);

  const anyUpwardPopoverOpen =
    quickMenuOpen ||
    matchedCommands.length > 0 ||
    Boolean(activeMention && fileSuggestions.length > 0);
  useChatOverlayGuard(attachMenuOpen || anyUpwardPopoverOpen);

  // Measure real visible space above Composer (`@` / `/` stay above the full input block so typing remains visible)
  // and directly above the `⚡` trigger button for the quick-commands popover (just like the `📎` attachment menu,
  // so tall drafts, expanded input mode, attachments, or mobile keyboards never crush the quick card).
  useLayoutEffect(() => {
    if (!anyUpwardPopoverOpen) {
      setPopoverAvailableHeight(null);
      setQuickPopoverGeometry(null);
      return;
    }
    const rootEl = composerRootRef.current;
    const anchorEl = popoverAnchorRef.current;
    if (!rootEl || !anchorEl) return;

    let clipContainer: HTMLElement | null = rootEl.parentElement;
    while (clipContainer && clipContainer !== document.documentElement) {
      const oy = window.getComputedStyle(clipContainer).overflowY;
      if (oy === 'hidden' || oy === 'clip') break;
      clipContainer = clipContainer.parentElement;
    }

    const measure = () => {
      const anchorRect = anchorEl.getBoundingClientRect();
      const clipTop =
        clipContainer && clipContainer !== document.documentElement
          ? clipContainer.getBoundingClientRect().top
          : 0;
      // Reserve 8px for bottom margin (mb-2) + 8px top breathing room
      setPopoverAvailableHeight(Math.floor(anchorRect.top - clipTop - 16));

      if (quickMenuOpen && quickTriggerRef.current) {
        const triggerRect = quickTriggerRef.current.getBoundingClientRect();
        const bottomOffset = Math.max(0, Math.round(anchorRect.bottom - triggerRect.top + 8));
        const availableHeight = Math.floor(triggerRect.top - clipTop - 16);
        setQuickPopoverGeometry((prev) =>
          prev && prev.bottomOffset === bottomOffset && prev.availableHeight === availableHeight
            ? prev
            : { bottomOffset, availableHeight }
        );
      } else {
        setQuickPopoverGeometry(null);
      }
    };

    measure();
    const vv = window.visualViewport;
    window.addEventListener('resize', measure);
    vv?.addEventListener('resize', measure);
    vv?.addEventListener('scroll', measure);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(rootEl);
      if (clipContainer && clipContainer !== document.documentElement) {
        ro.observe(clipContainer);
      }
    }

    return () => {
      window.removeEventListener('resize', measure);
      vv?.removeEventListener('resize', measure);
      vv?.removeEventListener('scroll', measure);
      ro?.disconnect();
    };
  }, [anyUpwardPopoverOpen, quickMenuOpen, text, attachments.length, layoutState.expanded, layoutState.tall]);

  // Synchronously resolve 3-state hysteresis composer layout before paint:
  // State 1/2 (compact single-row pill) -> State 3 (full-width top textarea + bottom toolbar)
  // on newline, visual line wrap, or attachments; only resets to State 1 when completely empty.
  useLayoutEffect(() => {
    const syncLayout = () => {
      if (text.length === 0 && attachments.length === 0) {
        setLayoutState((prev) =>
          resolveComposerLayoutState(prev, { text: '', attachmentCount: 0, visuallyWrapped: false })
        );
        return;
      }
      if (layoutState.expanded || sending) return;
      if (attachments.length > 0 || text.includes('\n')) {
        setLayoutState((prev) =>
          resolveComposerLayoutState(prev, { text, attachmentCount: attachments.length, visuallyWrapped: true })
        );
        return;
      }
      const mirrorEl = mirrorRef.current;
      let visuallyWrapped = false;
      if (mirrorEl && typeof window !== 'undefined') {
        const style = window.getComputedStyle(mirrorEl);
        const lineHeight = parseFloat(style.lineHeight) || 20;
        const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
        visuallyWrapped = mirrorEl.scrollHeight > padY + lineHeight * 1.4;
      }
      if (visuallyWrapped) {
        setLayoutState((prev) =>
          resolveComposerLayoutState(prev, { text, attachmentCount: attachments.length, visuallyWrapped: true })
        );
      }
    };

    syncLayout();
    if (!layoutState.expanded && text.length > 0 && typeof window !== 'undefined') {
      window.addEventListener('resize', syncLayout);
      return () => window.removeEventListener('resize', syncLayout);
    }
  }, [text, attachments.length, layoutState.expanded, sending]);

  const syncTextareaFade = (el: HTMLTextAreaElement | null) => {
    if (!el || !layoutState.expanded) {
      setTextareaBottomFade(false);
      return;
    }
    const next = el.scrollHeight - el.scrollTop - el.clientHeight > 4;
    setTextareaBottomFade((prev) => (prev === next ? prev : next));
  };

  useLayoutEffect(() => {
    const sync = () => syncTextareaFade(textareaRef.current);
    sync();
    if (!layoutState.expanded || typeof window === 'undefined') return;
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- textareaRef is stable; re-check when content/layout changes
  }, [text, layoutState.expanded, layoutState.tall]);

  // Mirror text for zero-collapse CSS Grid textarea auto-grow (avoids `height = 'auto'` reflow thrash
  // that temporarily expands ChatArea and clamps its scrollTop upward, falsely unpinning stick-to-bottom).
  const mirrorText = !text ? '\u200b' : text.endsWith('\n') ? `${text}\u200b` : text;

  const buildDraftDirsSignature = (
    targetSessionId: string | null,
    targetCwd: string | undefined,
    dirs: readonly string[]
  ): string[] => {
    if (targetSessionId) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of dirs) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (targetCwd && isSameWorkspacePath(trimmed, targetCwd)) continue;
      let norm = trimmed.replace(/\\/g, '/');
      if (/^\/[A-Za-z]:\//.test(norm)) norm = norm.slice(1);
      if (norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm)) {
        norm = norm.replace(/\/+$/, '');
      }
      const key = /^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
    out.sort();
    return out;
  };

  // Stable directory array keyed by serialized contents so unrelated streaming chunks never reset `@` search debounce
  const additionalDirsSearchKey = useMemo(
    () => (additionalDirectories.length > 0 ? additionalDirectories.join('\0') : ''),
    [additionalDirectories]
  );
  const stableAdditionalDirectories = useMemo(
    () => (additionalDirsSearchKey ? additionalDirsSearchKey.split('\0') : []),
    [additionalDirsSearchKey]
  );

  // Debounced `@` file search across primary workspace and attached additional directories
  useEffect(() => {
    if (!activeMention || !cwd) {
      setFileSuggestions([]);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .searchFiles(cwd, activeMention.query, controller.signal, stableAdditionalDirectories)
        .then((res) => {
          if (cancelled) return;
          const entries: WorkspaceSearchEntry[] =
            res.entries && res.entries.length > 0
              ? res.entries
              : (res.files || []).map((filePath) => ({ path: filePath, cwd }));
          setFileSuggestions(entries);
          setSelectedIndex(0);
        })
        .catch(() => {
          if (!cancelled) setFileSuggestions([]);
        });
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeMention, cwd, stableAdditionalDirectories]);

  const detectMention = (value: string, cursorPos: number) => {
    const before = value.slice(0, cursorPos);
    const match = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (match) {
      const start = before.length - match[1].length - 1;
      setActiveMention({ start, query: match[1] });
    } else {
      setActiveMention(null);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    draftRevisionRef.current += 1;
    textRef.current = val;
    setText(val);
    if (boundForkFollowUpRef.current) {
      if (!val.trim()) {
        // User explicitly cleared the bound follow-up -> release the target-fork constraint
        boundForkFollowUpRef.current = null;
      } else if (boundForkFollowUpRef.current.sessionId === sessionIdRef.current) {
        boundForkFollowUpRef.current = { sessionId: boundForkFollowUpRef.current.sessionId, text: val };
      }
    }
    setSelectedIndex(0);
    setSlashDismissed(false);
    setQuickMenuOpen(false);
    setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
    detectMention(val, e.target.selectionStart ?? val.length);
  };

  const tryHandleLocalPanelSlash = (rawCommand: string): { handled: boolean; forkPrompt?: string } => {
    const action = parseLocalPanelSlashCommand(rawCommand);
    if (!action) return { handled: false };
    if (action.kind === 'resume') {
      onOpenResume();
      return { handled: true };
    }
    if (action.kind === 'fork') {
      if (!onForkSession) return { handled: false };
      return { handled: true, forkPrompt: action.prompt ?? '' };
    }
    if (action.kind === 'panel') {
      if (!onOpenWorkspacePanel) return { handled: false };
      onOpenWorkspacePanel(action.tab, {
        outlineMode: action.outlineMode,
        query: action.query,
      });
      return { handled: true };
    }
    if (!onLocalSlashAction) return { handled: false };
    onLocalSlashAction(action);
    return { handled: true };
  };

  const runForkCommand = async (forkPrompt?: string): Promise<boolean> => {
    if (!onForkSession) return false;
    failedForkFollowUpRef.current = null;
    setAttachMenuOpen(false);
    setQuickMenuOpen(false);
    setSendingSync(true);
    setSendStage({ phase: 'sending' });
    try {
      const result = await onForkSession(forkPrompt || undefined);
      if (typeof result === 'boolean') return result;
      const stayedOnForkWithFailedFollowUp =
        result.switchedToFork !== false &&
        (result.followUpStatus === 'failed' ||
          (result.followUpStatus === undefined && result.followUpSent === false));
      if (result.ok && stayedOnForkWithFailedFollowUp && forkPrompt?.trim()) {
        // Fork succeeded AND stayed on the new branch, but the follow-up failed to send:
        // preserve ONLY the plain follow-up text bound to the new branch so switching away later
        // parks it back onto that branch instead of leaking into another session.
        const targetSid = result.sessionId || sessionIdRef.current || '';
        if (targetSid) {
          failedForkFollowUpRef.current = { sessionId: targetSid, text: forkPrompt.trim() };
        }
      }
      return Boolean(result.ok);
    } finally {
      setSendingSync(false);
      setSendStage(null);
    }
  };

  const applyPostForkTextUpdate = () => {
    const failedFollowUp = failedForkFollowUpRef.current;
    failedForkFollowUpRef.current = null;
    if (failedFollowUp) {
      if (sessionIdRef.current === failedFollowUp.sessionId) {
        boundForkFollowUpRef.current = failedFollowUp;
        textRef.current = failedFollowUp.text;
        setText(failedFollowUp.text);
        pendingCaretPosRef.current = failedFollowUp.text.length;
      } else {
        // User navigated away before post-fork update applied: bind to target fork and clear current composer
        boundForkFollowUpRef.current = null;
        onStorePendingForkFollowUp?.(failedFollowUp.sessionId, failedFollowUp.text);
        textRef.current = '';
        setText('');
      }
    } else {
      boundForkFollowUpRef.current = null;
      textRef.current = '';
      setText('');
    }
  };

  const applySlashCommand = (cmd: AcpSlashCommand, mode: 'complete' | 'select' = 'select') => {
    setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
    setSlashDismissed(false);
    setQuickMenuOpen(false);
    const trimmedStart = text.trimStart();
    const isSlashInput = trimmedStart.startsWith('/');
    const shouldOnlyComplete =
      mode === 'complete' || cmd.source !== 'webui' || WEBUI_ARG_COMMANDS.has(cmd.name.toLowerCase());

    if (shouldOnlyComplete) {
      if (disabled || sending) return;
      const nextText = !isSlashInput && text.trim().length > 0 ? `/${cmd.name} ${text}` : `/${cmd.name} `;
      setText(nextText);
      pendingCaretPosRef.current = cmd.name.length + 2;
      textareaRef.current?.focus();
      return;
    }

    if (sending || disabled || submitDisabled) return;
    const localSlash = tryHandleLocalPanelSlash(`/${cmd.name}`);
    if (localSlash.handled) {
      if (localSlash.forkPrompt !== undefined) {
        void runForkCommand(localSlash.forkPrompt).then((ok) => {
          if (ok && isSlashInput) applyPostForkTextUpdate();
        });
        return;
      }
      if (isSlashInput) setText('');
      return;
    }
    if (isSlashInput) setText('');
    void onSend(`/${cmd.name}`, []);
  };

  const handleSelectSnippet = async (snippet: PromptSnippet, forceInsert = false) => {
    if (sending) return;
    const behavior = resolveSnippetClickBehavior(snippet, text, attachments.length, forceInsert);

    if (behavior === 'send') {
      if (disabled || submitDisabled) return;
      setQuickMenuOpen(false);
      const localSlash = tryHandleLocalPanelSlash(snippet.content);
      if (localSlash.handled) {
        if (localSlash.forkPrompt !== undefined) {
          const ok = await runForkCommand(localSlash.forkPrompt);
          if (ok) {
            applyPostForkTextUpdate();
            setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
            setSlashDismissed(false);
          } else {
            setText(snippet.content);
            pendingCaretPosRef.current = snippet.content.length;
          }
          return;
        }
        setText('');
        setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
        setSlashDismissed(false);
        return;
      }
      const snippetDraftDirs = buildDraftDirsSignature(sessionId, cwd, additionalDirectories);
      const snippetSignature = JSON.stringify([sessionId ?? '', cwd, snippetDraftDirs, snippet.content, []]);
      const clientMessageId =
        pendingSubmitRef.current && pendingSubmitRef.current.signature === snippetSignature
          ? pendingSubmitRef.current.clientMessageId
          : createClientMessageId();
      pendingSubmitRef.current = { signature: snippetSignature, clientMessageId };
      const snippetDraftRev = draftRevisionRef.current;
      setSendingSync(true);
      setSendStage({ phase: 'sending' });
      try {
        const ok = await onSend(snippet.content, [], clientMessageId, setSendStage);
        if (ok) {
          pendingSubmitRef.current = null;
          if (draftRevisionRef.current === snippetDraftRev && !boundForkFollowUpRef.current) {
            textRef.current = '';
            setText('');
          }
          setActiveMention(null);
          setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
          setSlashDismissed(false);
        } else {
          // Preserve snippet text and idempotency key on failure so retrying with the same
          // session & draft directories never duplicates messages, while changing draft directories
          // invalidates the signature and issues a fresh request ID.
          const latestSessionId = sessionIdRef.current;
          pendingSubmitRef.current = {
            signature: JSON.stringify([
              latestSessionId ?? '',
              cwd,
              latestSessionId ? [] : snippetDraftDirs,
              snippet.content,
              [],
            ]),
            clientMessageId,
          };
          draftRevisionRef.current += 1;
          textRef.current = snippet.content;
          setText(snippet.content);
          pendingCaretPosRef.current = snippet.content.length;
        }
      } finally {
        setSendingSync(false);
        setSendStage(null);
      }
      return;
    }

    setQuickMenuOpen(false);
    const el = textareaRef.current;
    const selStart = el?.selectionStart ?? text.length;
    const selEnd = el?.selectionEnd ?? selStart;
    const { nextText, caretPos } = insertSnippetAtCursor(text, selStart, selEnd, snippet.content);
    setText(nextText);
    setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
    setActiveMention(null);
    setFileSuggestions([]);
    setSlashDismissed(true);
    pendingCaretPosRef.current = caretPos;
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const applyFileMention = (entry: WorkspaceSearchEntry) => {
    if (!activeMention) return;
    const el = textareaRef.current;
    const cursorPos = el?.selectionStart ?? text.length;
    const isExtraDir = Boolean(entry.cwd && cwd && !isSameWorkspacePath(entry.cwd, cwd));
    const insertedPath = isExtraDir && entry.cwd
      ? `${entry.cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/${entry.path}`
      : entry.path;
    const next = `${text.slice(0, activeMention.start)}@${insertedPath} ${text.slice(cursorPos)}`;
    setText(next);
    setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
    setSlashDismissed(false);
    setActiveMention(null);
    setFileSuggestions([]);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleSend = async () => {
    if (disabled || submitDisabled || sending) return;
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    // Defense in depth: never allow a follow-up bound to another fork session to be sent to the current session
    const activeBound = boundForkFollowUpRef.current;
    if (activeBound && activeBound.sessionId !== sessionIdRef.current) {
      boundForkFollowUpRef.current = null;
      const toPark = trimmed || activeBound.text.trim();
      if (toPark) {
        onStorePendingForkFollowUp?.(activeBound.sessionId, toPark);
      }
      textRef.current = '';
      setText('');
      return;
    }
    if (attachments.length === 0) {
      const localSlash = tryHandleLocalPanelSlash(trimmed);
      if (localSlash.handled) {
        if (localSlash.forkPrompt !== undefined) {
          const ok = await runForkCommand(localSlash.forkPrompt);
          if (ok) {
            applyPostForkTextUpdate();
            setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
            setSlashDismissed(false);
          }
          return;
        }
        boundForkFollowUpRef.current = null;
        textRef.current = '';
        setText('');
        setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
        setSlashDismissed(false);
        return;
      }
    }
    const boundTargetAtSend = activeBound?.sessionId ?? null;
    const submitDraftRev = draftRevisionRef.current;
    const payloadText = text;
    const payloadItems = attachments;
    const payloadIds = new Set(payloadItems.map((a) => a.id));
    const payloadFiles = payloadItems.map((a) => a.file);
    const submitDraftDirs = buildDraftDirsSignature(sessionId, cwd, additionalDirectories);
    const submitSignature = JSON.stringify([
      sessionId ?? '',
      cwd,
      submitDraftDirs,
      payloadText,
      payloadItems.map((a) => a.id),
    ]);
    const clientMessageId =
      pendingSubmitRef.current && pendingSubmitRef.current.signature === submitSignature
        ? pendingSubmitRef.current.clientMessageId
        : createClientMessageId();
    pendingSubmitRef.current = { signature: submitSignature, clientMessageId };
    setAttachMenuOpen(false);
    setQuickMenuOpen(false);
    setSendingSync(true);
    setSendStage(
      payloadFiles.length > 0
        ? { phase: 'uploading', uploaded: 0, total: payloadFiles.length }
        : { phase: 'sending' }
    );
    try {
      const ok = await onSend(payloadText, payloadFiles, clientMessageId, setSendStage);
      if (ok) {
        pendingSubmitRef.current = null;
        if (boundTargetAtSend) {
          if (boundForkFollowUpRef.current?.sessionId === boundTargetAtSend && draftRevisionRef.current === submitDraftRev) {
            boundForkFollowUpRef.current = null;
          }
          onConsumePendingForkFollowUp?.(boundTargetAtSend);
        }
        for (const item of payloadItems) {
          revokePreviewUrl(item.previewUrl);
        }
        if (draftRevisionRef.current === submitDraftRev) {
          textRef.current = '';
          setText('');
        }
        setAttachments((prev) => prev.filter((a) => !payloadIds.has(a.id)));
        setActiveMention(null);
        setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
        setSlashDismissed(false);
      } else {
        // Rebind signature to current sessionId in case a draft submit created a new session before timing out;
        // if still in draft mode, keep the exact submitted draft directories so editing dirs mints a new ID.
        const latestSessionId = sessionIdRef.current;
        if (boundTargetAtSend && latestSessionId !== boundTargetAtSend) {
          boundForkFollowUpRef.current = null;
          if (payloadText.trim()) {
            onStorePendingForkFollowUp?.(boundTargetAtSend, payloadText.trim());
          }
          if (draftRevisionRef.current === submitDraftRev) {
            textRef.current = '';
            setText('');
          }
          pendingSubmitRef.current = null;
        } else {
          pendingSubmitRef.current = {
            signature: JSON.stringify([
              latestSessionId ?? '',
              cwd,
              latestSessionId ? [] : submitDraftDirs,
              payloadText,
              payloadItems.map((a) => a.id),
            ]),
            clientMessageId,
          };
        }
      }
    } finally {
      setSendingSync(false);
      setSendStage(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    // Handle popover keyboard navigation
    if (matchedCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((i) => (i + 1) % matchedCommands.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((i) => (i - 1 + matchedCommands.length) % matchedCommands.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        const chosen = matchedCommands[selectedIndex] || matchedCommands[0];
        if (!chosen) return;
        if (e.key === 'Tab') {
          applySlashCommand(chosen, 'complete');
          return;
        }
        const trimmedLower = text.trim().toLowerCase();
        const exactMatch =
          trimmedLower === `/${chosen.name.toLowerCase()}` ||
          Boolean(chosen.aliases?.some((alias) => trimmedLower === `/${alias.toLowerCase()}`));
        if (exactMatch) {
          setSlashDismissed(true);
          void handleSend();
          return;
        }
        applySlashCommand(chosen, 'select');
        return;
      }
    }

    if (activeMention && fileSuggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((i) => (i + 1) % fileSuggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((i) => (i - 1 + fileSuggestions.length) % fileSuggestions.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        applyFileMention(fileSuggestions[selectedIndex] || fileSuggestions[0]);
        return;
      }
    }

    if (e.key === 'Escape' && (activeMention || matchedCommands.length > 0)) {
      e.preventDefault();
      setActiveMention(null);
      setSlashDismissed(true);
      return;
    }

    // Per-session Up/Down input history navigation (never hijacks menus, selections, modifiers, or mid-multiline lines)
    if (
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      !disabled &&
      !submitDisabled &&
      !sending &&
      !activeMention &&
      matchedCommands.length === 0 &&
      userHistory.length > 0
    ) {
      const target = e.currentTarget;
      const selStart = target.selectionStart ?? 0;
      const selEnd = target.selectionEnd ?? 0;
      const visualBoundary =
        historyState.offsetFromEnd !== null && selStart === selEnd
          ? measureTextareaVisualLineBoundary(target, selStart)
          : undefined;
      const step = stepComposerHistory({
        direction: e.key === 'ArrowUp' ? 'up' : 'down',
        state: historyState,
        history: userHistory,
        currentText: target.value,
        selectionStart: selStart,
        selectionEnd: selEnd,
        onFirstVisualLine: visualBoundary?.onFirstVisualLine,
        onLastVisualLine: visualBoundary?.onLastVisualLine,
        isTextVisuallyMultiline: (candidate) => isTextVisuallyMultilineInTextarea(target, candidate),
      });
      if (step) {
        e.preventDefault();
        pendingCaretPosRef.current = step.caretPos;
        setHistoryStateSync(step.state);
        setText(step.nextText);
        setActiveMention(null);
        setFileSuggestions([]);
        setSlashDismissed(true);
        return;
      }
    }

    // Work around Chromium/Windows textarea quirk where Ctrl+ArrowLeft stalls at line start after `\n`
    if (e.key === 'ArrowLeft' && e.ctrlKey && !e.altKey && !e.metaKey) {
      const target = e.currentTarget;
      const nextSel = computeCtrlLeftAcrossNewline({
        text: target.value,
        selectionStart: target.selectionStart ?? 0,
        selectionEnd: target.selectionEnd ?? 0,
        selectionDirection: target.selectionDirection,
        shiftKey: e.shiftKey,
      });
      if (nextSel) {
        e.preventDefault();
        target.setSelectionRange(nextSel.start, nextSel.end, nextSel.direction);
        return;
      }
    }

    // On mobile/touch virtual keyboards (no Shift+Enter), Enter inserts a newline naturally;
    // users tap the Send button. On desktop physical keyboards, Enter sends and Shift+Enter inserts a newline.
    if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice) {
      e.preventDefault();
      void handleSend();
    }
  };

  const addFiles = (files: FileList | File[]) => {
    if (sending) return;
    const list = Array.from(files);
    if (list.length === 0) return;

    let projectedBytes = attachmentsRef.current.reduce((acc, a) => acc + a.file.size, 0);
    let remainingSlots = MAX_ATTACHMENTS - attachmentsRef.current.length;

    if (remainingSlots <= 0) {
      onError?.(`单条消息最多附加 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }

    const added: PendingAttachment[] = [];
    for (const file of list) {
      if (remainingSlots <= 0) {
        onError?.(`超出上限，已仅保留前 ${MAX_ATTACHMENTS} 个附件`);
        break;
      }
      if (file.size === 0) {
        onError?.(`文件「${file.name || '未命名'}」为空，已跳过`);
        continue;
      }
      if (file.size > MAX_SINGLE_FILE_BYTES) {
        onError?.(`附件「${file.name}」超过 15 MB 限制，已跳过`);
        continue;
      }
      if (projectedBytes + file.size > MAX_TOTAL_ATTACHMENTS_BYTES) {
        onError?.('附件总大小超过 20 MB 限制，请减少附件或压缩后重试');
        continue;
      }
      projectedBytes += file.size;
      remainingSlots -= 1;
      const rawMime = (file.type || '').split(';')[0].trim().toLowerCase();
      const mimeLower = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      const isRasterImage =
        SAFE_RASTER_IMAGE_MIMES.has(mimeLower) ||
        ((!mimeLower || mimeLower === 'application/octet-stream') &&
          SAFE_RASTER_IMAGE_EXT_RE.test(file.name || ''));
      const mediaKind = isRasterImage ? undefined : (classifyMediaKind(mimeLower, file.name) ?? undefined);
      const resolvedMime =
        mediaKind && (!mimeLower || mimeLower === 'application/octet-stream' || !isSafeInlineMediaMime(mimeLower))
          ? (getWorkspaceMediaMimeByExt(file.name || '') ?? (mimeLower || undefined))
          : mimeLower || undefined;
      const previewUrl = isRasterImage
        ? URL.createObjectURL(file)
        : mediaKind
          ? URL.createObjectURL(
              resolvedMime && resolvedMime !== file.type ? new Blob([file], { type: resolvedMime }) : file
            )
          : undefined;
      added.push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        file,
        kind: isRasterImage ? 'image' : 'file',
        ...(mediaKind ? { mediaKind } : {}),
        ...(resolvedMime ? { resolvedMime } : {}),
        previewUrl,
      });
    }

    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added]);
    }
  };

  const removeAttachment = (id: string) => {
    if (sending) return;
    const target = attachmentsRef.current.find((a) => a.id === id);
    setAttachments((prev) => prev.filter((a) => a.id !== id));
    if (target?.previewUrl) {
      revokePreviewUrl(target.previewUrl);
    }
  };

  const openPicker = (ref: React.RefObject<HTMLInputElement | null>) => {
    if (sending) return;
    setAttachMenuOpen(false);
    if (isTouchDevice) {
      // Blur textarea cleanly BEFORE launching native mobile picker so returning never traps --app-height
      textareaRef.current?.blur();
      triggerViewportResync();
    }
    ref.current?.click();
  };

  const previewPendingFile = async (att: PendingAttachment, sourceEl?: HTMLElement) => {
    const { file, mediaKind, resolvedMime, previewUrl } = att;
    if (mediaKind && previewUrl) {
      onPreviewImage(
        {
          kind: mediaKind,
          src: previewUrl,
          name: file.name,
          copyPath: file.name,
          size: file.size,
          mimeType: resolvedMime || file.type || undefined,
          downloadUrl: previewUrl,
          openInNewTabUrl: previewUrl,
        },
        sourceEl
      );
      return;
    }
    const maxPreviewBytes = 512 * 1024;
    try {
      const slice = file.slice(0, maxPreviewBytes);
      const buf = new Uint8Array(await slice.arrayBuffer());
      const sampleLen = Math.min(buf.length, 8192);
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          onError?.(`「${file.name}」为二进制文件，发送后可由 Agent 读取分析`);
          return;
        }
      }
      const content = new TextDecoder('utf-8', { fatal: false }).decode(buf);
      onOpenFile(
        {
          path: file.name,
          localContent: {
            content,
            truncated: file.size > maxPreviewBytes,
            isMarkdown: /\.(md|markdown|mdx)$/i.test(file.name),
          },
        },
        sourceEl
      );
    } catch {
      onError?.(`无法预览文件「${file.name}」`);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      e.preventDefault();
      if (!sending) addFiles(items);
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (sending) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      if (!dragActive) setDragActive(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setDragActive(false);
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      if (!sending) addFiles(files);
    }
  };

  // Prevent tapping toolbar blanks/buttons or popover items from stealing focus from textarea
  // (avoids closing/bouncing the mobile soft keyboard while typing; real modal/picker actions blur explicitly).
  const preserveTextareaFocusOnMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('input, textarea')) return;
    if (document.activeElement === textareaRef.current) {
      e.preventDefault();
    }
  };

  const handleInputBoxClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || sending) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea')) return;
    textareaRef.current?.focus();
  };

  const isDesktopViewport = typeof window !== 'undefined' && window.innerWidth >= 640;
  const quickAvailableHeight = quickPopoverGeometry?.availableHeight ?? popoverAvailableHeight;
  const quickPopoverMaxHeight =
    quickAvailableHeight !== null
      ? computeComposerPopoverMaxHeight(quickAvailableHeight, isDesktopViewport ? 384 : 320)
      : undefined;
  const slashPopoverMaxHeight =
    popoverAvailableHeight !== null
      ? computeComposerPopoverMaxHeight(popoverAvailableHeight, 256)
      : undefined;
  const mentionPopoverMaxHeight =
    popoverAvailableHeight !== null
      ? computeComposerPopoverMaxHeight(popoverAvailableHeight, 240)
      : undefined;

  return (
    <div
      ref={composerRootRef}
      className="agy-composer safe-pb relative shrink-0 border-t border-slate-200 bg-white px-3 pt-2.5 dark:border-slate-800 dark:bg-slate-900 sm:px-6"
    >
      <div ref={popoverAnchorRef} className="agy-composer-inner relative mx-auto max-w-4xl">
        {/* Quick Snippets & Common Slash Commands Popover (anchored directly above the ⚡ button like 📎) */}
        {quickMenuOpen && (
          <div
            ref={quickMenuRef}
            role="dialog"
            aria-label="快捷短语与常用指令"
            onMouseDown={preserveTextareaFocusOnMouseDown}
            style={{
              ...(quickPopoverMaxHeight !== undefined ? { maxHeight: `${quickPopoverMaxHeight}px` } : {}),
              ...(quickPopoverGeometry !== null ? { bottom: `${quickPopoverGeometry.bottomOffset}px` } : {}),
            }}
            className={`agy-pop-up absolute right-0 left-0 z-40 flex max-h-80 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white/98 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/98 sm:max-h-96 ${
              quickPopoverGeometry === null ? 'bottom-full mb-2' : ''
            }`}
          >
            {/* Unified scrollable body (slash strip + search + snippets) so cramped mobile viewports never trap the list in a tiny slit */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {/* Common Slash Commands Horizontal Strip */}
              <div className="border-b border-slate-200/80 px-3 py-2 dark:border-slate-800">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  <span className="flex items-center gap-1">
                    <Slash className="h-3 w-3" />
                    常用指令
                  </span>
                  {quickSlashOverflows && !showAllSlash && (
                    <span className="font-normal normal-case tracking-normal text-slate-400">
                      左右滑动查看更多
                    </span>
                  )}
                </div>
                <div ref={quickSlashStripRef} className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                  {quickSlashCommands.map((cmd) => {
                    const cmdDisabled =
                      disabled ||
                      sending ||
                      (cmd.source === 'webui' && !WEBUI_ARG_COMMANDS.has(cmd.name.toLowerCase()) && Boolean(submitDisabled));
                    return (
                      <button
                        key={cmd.name}
                        type="button"
                        disabled={cmdDisabled}
                        onClick={() => applySlashCommand(cmd, 'select')}
                        title={cmd.description}
                        className="inline-flex shrink-0 items-center rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs font-medium text-slate-700 transition hover:border-indigo-400 hover:bg-indigo-500/10 hover:text-indigo-700 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200 dark:hover:border-indigo-500/60 dark:hover:bg-indigo-500/20 dark:hover:text-indigo-200"
                      >
                        /{cmd.name}
                      </button>
                    );
                  })}
                  {availableCommands.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllSlash((v) => !v)}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                        showAllSlash
                          ? 'border-indigo-500 bg-indigo-500/15 text-indigo-700 dark:text-indigo-200'
                          : 'border-dashed border-slate-300 text-slate-500 hover:border-indigo-400 hover:text-indigo-600 dark:border-slate-700 dark:text-slate-400 dark:hover:border-indigo-500/60 dark:hover:text-indigo-300'
                      }`}
                    >
                      <span>{showAllSlash ? '返回短语' : `全部 / (${availableCommands.length})`}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Prompt Snippets Search (shown when > 6 snippets and not viewing all slash commands) */}
              {!showAllSlash && promptSnippets.length > 6 && (
                <div className="border-b border-slate-200/70 px-3 py-1.5 dark:border-slate-800">
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={snippetFilter}
                      onChange={(e) => setSnippetFilter(e.target.value)}
                      placeholder="筛选快捷短语..."
                      className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1 pr-7 pl-8 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                    {snippetFilter && (
                      <button
                        type="button"
                        onClick={() => setSnippetFilter('')}
                        className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                        aria-label="清空短语筛选"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Prompt Snippets List or Full Slash Commands List */}
              <div className="p-1.5">
              {showAllSlash ? (
                <div className="space-y-0.5">
                  {availableCommands.map((cmd) => {
                    const cmdDisabled =
                      disabled ||
                      sending ||
                      (cmd.source === 'webui' && !WEBUI_ARG_COMMANDS.has(cmd.name.toLowerCase()) && Boolean(submitDisabled));
                    return (
                      <button
                        key={cmd.name}
                        type="button"
                        disabled={cmdDisabled}
                        onClick={() => applySlashCommand(cmd, 'select')}
                        className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-slate-200 dark:hover:bg-slate-800/90"
                      >
                        <div className="min-w-0">
                          <span className="font-mono font-semibold">/{cmd.name}</span>
                          <span className="ml-2 text-slate-500 dark:text-slate-400">{cmd.description}</span>
                        </div>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            cmd.source === 'acp'
                              ? 'bg-sky-500/15 text-sky-600 dark:text-sky-300'
                              : 'bg-purple-500/15 text-purple-600 dark:text-purple-300'
                          }`}
                        >
                          {cmd.source === 'acp' ? 'ACP' : 'WebUI'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : promptSnippets.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-slate-500 dark:text-slate-400">
                  暂无快捷短语，可点击右下角「管理短语」添加。
                </div>
              ) : filteredSnippets.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-slate-500 dark:text-slate-400">
                  未找到匹配的短语。
                </div>
              ) : (
                <div className="space-y-0.5">
                  {filteredSnippets.map((snippet) => {
                    const effectiveMode = resolveSnippetClickBehavior(
                      snippet,
                      text,
                      attachments.length,
                      false
                    );
                    const downgradedFromSend = snippet.mode === 'send' && effectiveMode === 'insert';
                    return (
                      <div
                        key={snippet.id}
                        className="group flex items-center gap-1 rounded-xl transition hover:bg-slate-100 dark:hover:bg-slate-800/90"
                      >
                        <button
                          type="button"
                          disabled={disabled || sending || (submitDisabled && effectiveMode === 'send')}
                          onClick={() => void handleSelectSnippet(snippet, false)}
                          className="min-w-0 flex-1 px-2.5 py-2 text-left disabled:opacity-40"
                          title={
                            downgradedFromSend
                              ? '当前已有草稿或附件，点击将改为插入到光标处'
                              : snippet.mode === 'send'
                                ? '点击立即发送'
                                : '点击插入到输入框光标处'
                          }
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-slate-800 dark:text-slate-100">
                              {snippet.title}
                            </span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                effectiveMode === 'send'
                                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-slate-200/80 text-slate-600 dark:bg-slate-700/80 dark:text-slate-300'
                              }`}
                            >
                              {effectiveMode === 'send'
                                ? '直发'
                                : downgradedFromSend
                                  ? '插入(有草稿)'
                                  : '插入'}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                            {snippet.content}
                          </div>
                        </button>
                        {effectiveMode === 'send' && (
                          <button
                            type="button"
                            disabled={disabled || sending}
                            onClick={() => void handleSelectSnippet(snippet, true)}
                            className="mr-1.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-200 hover:text-indigo-600 disabled:opacity-40 dark:hover:bg-slate-700 dark:hover:text-indigo-300"
                            title="仅插入输入框（不直接发送）"
                            aria-label={`仅插入短语 ${snippet.title}`}
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              </div>
            </div>

            {/* Footer */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-200/80 bg-slate-50/80 px-3 py-1.5 text-[11px] dark:border-slate-800 dark:bg-slate-950/60">
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  promptSnippetsSynced
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                }`}
              >
                {promptSnippetsSynced ? '跨端同步' : '本地缓存'}
              </span>
              {onOpenSnippetsManager && (
                <button
                  type="button"
                  onClick={() => {
                    setQuickMenuOpen(false);
                    textareaRef.current?.blur();
                    triggerViewportResync();
                    onOpenSnippetsManager();
                  }}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-indigo-600 transition hover:bg-indigo-500/10 dark:text-indigo-300"
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  <span>管理短语</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Slash Commands Popover */}
        {!quickMenuOpen && matchedCommands.length > 0 && (
          <div
            onMouseDown={preserveTextareaFocusOnMouseDown}
            style={slashPopoverMaxHeight !== undefined ? { maxHeight: `${slashPopoverMaxHeight}px` } : undefined}
            className="agy-pop-up absolute right-0 bottom-full left-0 z-40 mb-2 flex max-h-64 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white/95 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95"
          >
            <div className="flex shrink-0 items-center gap-1.5 px-3.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              <Slash className="h-3 w-3" />
              指令补全
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
              {matchedCommands.map((cmd, idx) => (
                <button
                  key={cmd.name}
                  type="button"
                  onClick={() => applySlashCommand(cmd)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                    idx === selectedIndex
                      ? 'bg-indigo-600/15 text-indigo-700 dark:text-indigo-200'
                      : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="min-w-0">
                    <span className="font-mono font-semibold">/{cmd.name}</span>
                    <span className="ml-2 text-slate-500 dark:text-slate-400">{cmd.description}</span>
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      cmd.source === 'acp'
                        ? 'bg-sky-500/15 text-sky-600 dark:text-sky-300'
                        : 'bg-purple-500/15 text-purple-600 dark:text-purple-300'
                    }`}
                  >
                    {cmd.source === 'acp' ? 'ACP' : 'WebUI'}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* @ File Mention Popover */}
        {!quickMenuOpen && activeMention && fileSuggestions.length > 0 && (
          <div
            onMouseDown={preserveTextareaFocusOnMouseDown}
            style={mentionPopoverMaxHeight !== undefined ? { maxHeight: `${mentionPopoverMaxHeight}px` } : undefined}
            className="agy-pop-up absolute right-0 bottom-full left-0 z-40 mb-2 flex max-h-60 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white/95 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95"
          >
            <div className="flex shrink-0 items-center gap-1.5 px-3.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              <FileCode2 className="h-3 w-3" />
              {additionalDirectories.length > 0 ? '引用工作区与附加目录文件' : '引用工作区文件'}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
              {fileSuggestions.map((entry, idx) => {
                const isExtra = Boolean(entry.cwd && cwd && !isSameWorkspacePath(entry.cwd, cwd));
                const extraWs = isExtra && entry.cwd
                  ? workspaces.find((w) => isSameWorkspacePath(w.path, entry.cwd!))
                  : undefined;
                const extraLabel = isExtra
                  ? extraWs
                    ? formatWorkspaceAccentDisplay(extraWs, workspaces).label
                    : entry.workspaceName || entry.cwd?.replace(/\\/g, '/').split('/').pop() || ''
                  : '';
                return (
                  <button
                    key={`${entry.cwd || ''}\0${entry.path}`}
                    type="button"
                    onClick={() => applyFileMention(entry)}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-xs transition ${
                      idx === selectedIndex
                        ? 'bg-indigo-600/15 text-indigo-700 dark:text-indigo-200'
                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
                    }`}
                  >
                    <span className="min-w-0 truncate">{entry.path}</span>
                    {extraLabel && (
                      <span
                        className="shrink-0 rounded bg-indigo-500/12 px-1.5 py-0.5 font-sans text-[10px] font-medium text-indigo-600 dark:bg-sky-500/18 dark:text-sky-300"
                        title={entry.cwd}
                      >
                        {extraLabel}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Control Bar: Compact, content-hugging pills on one balanced horizontal row (wraps gracefully only below 360px) */}
        {(modelOpt || thoughtOpt || modes) && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 min-[360px]:flex-nowrap">
            {modelOpt && (
              <CustomSelect
                value={modelOpt.currentValue}
                onChange={(val) => onSetConfig(modelOpt.id, val)}
                ariaLabel="选择模型"
                icon={<Cpu className="h-3.5 w-3.5" />}
                placement="top"
                align="left"
                wrapperClassName="min-w-0 max-w-[46%] sm:max-w-56"
                triggerClassName="max-w-full"
                menuWidthClass="min-w-60 max-w-[85vw] sm:max-w-80"
                options={modelOpt.options.map((opt) => ({
                  value: opt.value,
                  label: opt.name,
                  description: opt.description,
                }))}
              />
            )}

            {thoughtOpt && (
              <CustomSelect
                value={thoughtOpt.currentValue}
                onChange={(val) => onSetConfig(thoughtOpt.id, val)}
                ariaLabel="思考深度"
                icon={<Brain className="h-3.5 w-3.5" />}
                prefix="思考:"
                hidePrefixOnMobile
                placement="top"
                align="left"
                wrapperClassName="shrink-0"
                menuWidthClass="min-w-40 max-w-60"
                options={thoughtOpt.options.map((opt) => ({
                  value: opt.value,
                  label: opt.value.toLowerCase() === 'xhigh' ? 'XHigh' : opt.name,
                  description: opt.description,
                }))}
              />
            )}

            {modes && modes.availableModes.length > 0 && (
              <CustomSelect
                value={modes.currentModeId}
                onChange={(val) => onSetMode(val)}
                ariaLabel="执行模式"
                icon={<ShieldCheck className="h-3.5 w-3.5" />}
                prefix="模式:"
                hidePrefixOnMobile
                placement="top"
                align="right"
                wrapperClassName="shrink-0"
                menuWidthClass="min-w-56 max-w-[82vw] sm:max-w-72"
                options={modes.availableModes.map((m) => ({
                  value: m.id,
                  label: m.name,
                  description: m.description,
                }))}
              />
            )}
          </div>
        )}

        {/* Unconsumed bound `/fork <followUp>` notice when the target fork opened while composer already had a draft */}
        {sessionId && pendingForkFollowUp && (
          <div
            role="status"
            aria-live="polite"
            className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-1.5 text-xs text-indigo-700 dark:border-sky-400/30 dark:bg-sky-500/10 dark:text-sky-200"
          >
            <span className="min-w-0 truncate" title={pendingForkFollowUp}>
              该分叉有未发送的追问：{pendingForkFollowUp}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={sending}
                onClick={() => {
                  if (sendingRef.current) return;
                  draftRevisionRef.current += 1;
                  boundForkFollowUpRef.current = { sessionId, text: pendingForkFollowUp };
                  textRef.current = pendingForkFollowUp;
                  setText(pendingForkFollowUp);
                  setHistoryStateSync(INITIAL_COMPOSER_HISTORY_STATE);
                  setSlashDismissed(false);
                  pendingCaretPosRef.current = pendingForkFollowUp.length;
                  onConsumePendingForkFollowUp?.(sessionId);
                  window.requestAnimationFrame(() => textareaRef.current?.focus());
                }}
                className="rounded-md bg-indigo-600 px-2 py-0.5 text-[11px] font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
              >
                填入追问
              </button>
              <button
                type="button"
                disabled={sending}
                onClick={() => {
                  if (sendingRef.current) return;
                  onConsumePendingForkFollowUp?.(sessionId);
                }}
                className="rounded p-0.5 hover:bg-indigo-500/15 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-sky-500/20"
                aria-label="忽略未发送的分叉追问"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Pending Attachment Previews (click image thumbnail to view original; click text file to preview) */}
        {attachments.length > 0 && (
          <div className={`mb-2 flex flex-wrap items-center gap-2 transition-opacity ${sending ? 'opacity-70' : ''}`}>
            {attachments.map((att) =>
              att.kind === 'image' && att.previewUrl ? (
                <div key={att.id} className="group relative">
                  <button
                    type="button"
                    onClick={(e) =>
                      onPreviewImage(
                        {
                          kind: 'image',
                          src: att.previewUrl!,
                          name: att.file.name,
                          copyPath: att.file.name,
                          size: att.file.size,
                          mimeType: att.file.type || undefined,
                        },
                        e.currentTarget
                      )
                    }
                    className="block overflow-hidden rounded-lg border border-slate-300 transition hover:ring-2 hover:ring-indigo-500/50 dark:border-slate-700"
                    title="点击查看原图"
                    aria-label={`查看原图：${att.file.name}`}
                  >
                    <img
                      src={att.previewUrl}
                      alt={att.file.name || 'image'}
                      className="h-16 w-16 object-cover"
                    />
                  </button>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => removeAttachment(att.id)}
                    className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-slate-900 text-white shadow disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label="移除图片"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <div
                  key={att.id}
                  className="flex max-w-[220px] items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-100/90 py-1.5 pr-1.5 pl-2.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200"
                >
                  <button
                    type="button"
                    onClick={(e) => void previewPendingFile(att, e.currentTarget.parentElement ?? e.currentTarget)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-indigo-600 dark:hover:text-indigo-300"
                    title={
                      att.mediaKind === 'audio'
                        ? '点击播放音频附件'
                        : att.mediaKind === 'video'
                          ? '点击播放视频附件'
                          : att.mediaKind === 'pdf'
                            ? '点击预览 PDF 附件'
                            : '点击预览文本附件'
                    }
                  >
                    {att.mediaKind === 'audio' ? (
                      <FileAudio className="h-3.5 w-3.5 shrink-0 text-violet-500 dark:text-violet-400" />
                    ) : att.mediaKind === 'video' ? (
                      <FileVideo className="h-3.5 w-3.5 shrink-0 text-rose-500 dark:text-rose-400" />
                    ) : att.mediaKind === 'pdf' ? (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-orange-500 dark:text-orange-400" />
                    ) : (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                    )}
                    <div className="min-w-0">
                      <div className="truncate font-medium">{att.file.name}</div>
                      <div className="font-mono text-[10px] text-slate-400">{formatFileSize(att.file.size)}</div>
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => removeAttachment(att.id)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-slate-400 transition hover:bg-slate-200 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-slate-700 dark:hover:text-white"
                    aria-label={`移除附件 ${att.file.name}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )
            )}
          </div>
        )}

        {/* Input Box: unified 3-state hysteresis layout (States 1/2: single-row pill -> State 3: full-width dual-row card with ⤢ expand) */}
        <div
          onMouseDown={preserveTextareaFocusOnMouseDown}
          onClick={handleInputBoxClick}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`agy-composer-box flex border bg-slate-50 transition-[border-color,box-shadow,border-radius] focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20 dark:bg-slate-950 ${
            layoutState.expanded
              ? 'flex-wrap items-end gap-x-2 gap-y-0.5 rounded-2xl px-3 pt-2 pb-1.5'
              : 'flex-nowrap items-center gap-1.5 rounded-[26px] px-2 py-1.5 sm:gap-2 sm:px-2.5'
          } ${
            dragActive
              ? 'border-indigo-500 ring-2 ring-indigo-500/30'
              : 'border-slate-300 dark:border-slate-700'
          }`}
        >
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = '';
              triggerViewportResync();
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = '';
              triggerViewportResync();
            }}
          />

          <div
            className={`flex shrink-0 items-center gap-1 sm:gap-1.5 ${
              layoutState.expanded ? 'order-2' : 'order-1'
            }`}
          >
            <div ref={attachMenuRef} className="relative shrink-0">
              {attachMenuOpen && (
                <div className="agy-pop-up absolute bottom-full left-0 z-40 mb-2 w-40 rounded-xl border border-slate-200 bg-white/95 p-1 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95">
                  <button
                    type="button"
                    onClick={() => openPicker(imageInputRef)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <ImageIcon className="h-3.5 w-3.5 text-sky-500" />
                    <span>图片 / 相册</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openPicker(fileInputRef)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <FileText className="h-3.5 w-3.5 text-indigo-500" />
                    <span>选择文件</span>
                  </button>
                </div>
              )}
              <button
                type="button"
                disabled={disabled || sending}
                onClick={() => {
                  setQuickMenuOpen(false);
                  setAttachMenuOpen((v) => !v);
                }}
                className={`flex h-8 w-8 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  attachMenuOpen
                    ? 'bg-indigo-600/15 text-indigo-600 dark:text-indigo-300'
                    : 'text-slate-500 hover:bg-slate-200 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                }`}
                title="添加图片或文件附件"
                aria-label="添加图片或文件附件"
                aria-expanded={attachMenuOpen}
              >
                <Paperclip className="h-4 w-4" />
              </button>
            </div>

            <button
              ref={quickTriggerRef}
              type="button"
              disabled={disabled || sending}
              onClick={() => {
                setAttachMenuOpen(false);
                setQuickMenuOpen((v) => !v);
              }}
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${
                quickMenuOpen
                  ? 'bg-indigo-600/15 text-indigo-600 dark:text-indigo-300'
                  : 'text-slate-500 hover:bg-slate-200 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
              }`}
              title="快捷短语与常用 / 指令"
              aria-label="快捷短语与常用指令"
              aria-expanded={quickMenuOpen}
            >
              <Zap className="h-4 w-4" />
            </button>
          </div>

          <div
            className={`relative flex min-w-0 items-start ${
              layoutState.expanded ? 'order-1 -mr-2.5 basis-full' : 'order-2 flex-1 px-0.5'
            }`}
          >
            <div
              className={`grid min-w-0 flex-1 grid-cols-1 ${
                layoutState.tall
                  ? 'min-h-[34dvh] max-h-[50dvh] sm:min-h-[38dvh] sm:max-h-[58dvh]'
                  : layoutState.expanded
                    ? 'max-h-36 sm:max-h-52'
                    : 'max-h-10'
              }`}
            >
              <div
                ref={mirrorRef}
                aria-hidden="true"
                className={`pointer-events-none invisible col-start-1 row-start-1 min-w-0 select-none overflow-hidden whitespace-pre-wrap break-words text-sm leading-5 ${
                  layoutState.tall
                    ? 'min-h-[34dvh] max-h-[50dvh] pt-0.5 pr-3 sm:min-h-[38dvh] sm:max-h-[58dvh]'
                    : layoutState.expanded
                      ? 'min-h-6 max-h-36 pt-0.5 pr-3 sm:max-h-52'
                      : 'max-h-10 py-1.5'
                }`}
              >
                {mirrorText}
              </div>
              <textarea
                ref={textareaRef}
                rows={1}
                enterKeyHint={isTouchDevice ? 'enter' : 'send'}
                value={text}
                onChange={handleChange}
                onScroll={(e) => syncTextareaFade(e.currentTarget)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onFocus={() => {
                  if (isTouchDevice && typeof window !== 'undefined') {
                    window.setTimeout(() => window.scrollTo(0, 0), 80);
                  }
                }}
                disabled={disabled}
                readOnly={sending}
                placeholder={
                  isRunning
                    ? '运行中：输入可插话纠偏...'
                    : '输入任务、/指令 或 @文件...'
                }
                className={`col-start-1 row-start-1 h-full min-w-0 w-full resize-none overflow-y-auto bg-transparent text-sm leading-5 text-slate-900 outline-none placeholder:text-slate-400 dark:text-slate-100 ${
                  layoutState.tall
                    ? 'min-h-[34dvh] max-h-[50dvh] pt-0.5 pr-3 sm:min-h-[38dvh] sm:max-h-[58dvh]'
                    : layoutState.expanded
                      ? 'min-h-6 max-h-36 pt-0.5 pr-3 sm:max-h-52'
                      : 'max-h-10 py-1.5'
                } ${textareaBottomFade && layoutState.expanded ? 'agy-textarea-fade-bottom' : ''}`}
              />
            </div>
          </div>

          <div
            className={`order-3 flex shrink-0 items-center gap-1.5 ${
              layoutState.expanded ? 'ml-auto' : ''
            }`}
          >
            {layoutState.expanded && (
              <button
                type="button"
                disabled={disabled}
                onClick={() => setLayoutState((prev) => ({ ...prev, tall: !prev.tall }))}
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  layoutState.tall
                    ? 'bg-indigo-600/15 text-indigo-600 dark:text-indigo-300'
                    : 'text-slate-500 hover:bg-slate-200 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                }`}
                title={layoutState.tall ? '还原输入区高度' : '放大输入区'}
                aria-label={layoutState.tall ? '还原输入区高度' : '放大输入区'}
                aria-pressed={layoutState.tall}
              >
                {layoutState.tall ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
            )}
            {isRunning && !submitDisabled && (
              <button
                ref={lockControlEnterPace}
                type="button"
                onClick={onCancel}
                className="agy-control-in flex h-8 items-center gap-1 rounded-full bg-rose-600 px-2.5 text-xs font-medium text-white transition hover:bg-rose-500"
                title="中断当前任务"
              >
                <Square className="h-3 w-3 fill-current" />
                <span className="hidden sm:inline">停止</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={disabled || submitDisabled || sending || (!text.trim() && attachments.length === 0)}
              aria-busy={sending || submitDisabled}
              className={`flex h-8 items-center gap-1.5 rounded-full bg-indigo-600 px-2.5 text-xs font-medium text-white transition hover:bg-indigo-500 sm:px-3 ${
                sending
                  ? 'cursor-wait opacity-85'
                  : submitDisabled
                    ? 'cursor-wait opacity-75'
                    : 'disabled:cursor-not-allowed disabled:opacity-40'
              }`}
              title={
                sending
                  ? sendStage?.phase === 'uploading'
                    ? '正在上传附件...'
                    : sendStage?.phase === 'creating'
                      ? '正在创建会话...'
                      : '正在发送消息...'
                  : submitDisabled
                    ? '会话加载中，暂不可发送'
                    : isRunning
                      ? '插话纠偏 (Steer)'
                      : '发送'
              }
            >
              {sending ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="whitespace-nowrap">
                    {sendStage?.phase === 'uploading'
                      ? sendStage.total > 1
                        ? `上传 ${sendStage.uploaded}/${sendStage.total}`
                        : '上传中...'
                      : sendStage?.phase === 'creating'
                        ? '建会话...'
                        : '发送中...'}
                  </span>
                </>
              ) : submitDisabled ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="hidden whitespace-nowrap sm:inline">加载中</span>
                </>
              ) : (
                <>
                  <Send className="h-3.5 w-3.5" />
                  <span
                    key={isRunning ? 'steer' : 'send'}
                    ref={lockControlEnterPace}
                    className="agy-control-in hidden sm:inline"
                  >
                    {isRunning ? '插话' : '发送'}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
