import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUp,
  ArrowUpRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitFork,
  Loader2,
  MessagesSquare,
  RotateCcw,
  Square,
  Terminal,
} from 'lucide-react';
import type {
  ChatMessage,
  FilePreviewRequest,
  PendingElicitation,
  PendingPermission,
  SessionSnapshot,
} from '@shared/protocol';
import { copyText } from '../lib/clipboard';
import { formatToolCardTitle } from '../lib/fileLinks';
import { extractSideChatMessages, type SideChatBinding } from '../lib/workspacePanel';
import { CompactionDivider } from './ChatArea';
import { ElicitationBar } from './ElicitationBar';
import type { ImagePreviewTarget } from './ImageLightbox';
import { MarkdownContent } from './MarkdownContent';
import { PermissionBar } from './PermissionBar';

export interface SideChatPromptRequest {
  prompt: string;
  seq: number;
}

export interface SideChatPaneProps {
  active: boolean;
  parentSessionId: string | null;
  parentSessionTitle: string;
  parentIsRunning: boolean;
  parentHasCompletedTurn?: boolean;
  parentHasPlanMode?: boolean;
  cwd: string;
  sideChatSession: SessionSnapshot | null;
  binding: SideChatBinding | null;
  loading: boolean;
  sending: boolean;
  error: string | null;
  requestedPrompt?: SideChatPromptRequest | null;
  pendingPermissions: PendingPermission[];
  pendingElicitations: PendingElicitation[];
  onEnsureLoaded: () => Promise<boolean> | void;
  onSendPrompt: (text: string) => Promise<boolean>;
  onCancelTurn: () => void;
  onResetSideChat: () => void;
  onPromoteToMain: () => void;
  onRespondPermission: (
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string
  ) => void;
  onRespondElicitation: (
    sessionId: string,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ) => void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage?: (img: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
}

const SideChatThought = React.memo(function SideChatThought({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="rounded-xl border border-slate-200/80 bg-slate-50/80 text-[11px] dark:border-slate-800 dark:bg-slate-950/60">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
      >
        {expanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
        <Brain className="h-3 w-3 shrink-0 text-indigo-500/80 dark:text-sky-400/80" />
        <span>思考过程</span>
      </button>
      {expanded && (
        <div className="border-t border-slate-200/70 px-2.5 py-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-600 dark:border-slate-800/80 dark:text-slate-300">
          {text}
        </div>
      )}
    </div>
  );
});

const SideChatMessageItem = React.memo(function SideChatMessageItem({
  message,
  cwd,
  onOpenFile,
  onPreviewImage,
}: {
  message: ChatMessage;
  cwd: string;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage?: (img: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
}) {
  const [copiedBlockId, setCopiedBlockId] = useState<string | null>(null);

  if (message.role === 'system') {
    const compactionBlocks = message.blocks.filter(
      (b): b is Extract<ChatMessage['blocks'][number], { kind: 'compaction' }> => b.kind === 'compaction'
    );
    if (compactionBlocks.length > 0) {
      return (
        <div>
          {compactionBlocks.map((b) => (
            <CompactionDivider key={b.id} info={b.compaction} compact />
          ))}
        </div>
      );
    }
    return null;
  }

  if (message.role === 'user') {
    const userText = message.blocks
      .filter((b): b is Extract<ChatMessage['blocks'][number], { kind: 'text' }> => b.kind === 'text')
      .map((b) => b.text)
      .join('\n');
    return (
      <div className="flex justify-end">
        <div className="max-w-[88%] rounded-2xl rounded-tr-sm border border-[#c7dffb] bg-[#e8f3fe] px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-slate-900 dark:border-[#2a3f63] dark:bg-[#1a2942] dark:text-slate-100">
          {userText || '（附件消息）'}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {message.blocks.map((block) => {
        if (block.kind === 'thought') {
          return <SideChatThought key={block.id} text={block.text} />;
        }
        if (block.kind === 'tool') {
          const title = formatToolCardTitle(block.tool.title || block.tool.name, cwd, block.tool.name, block.tool.kind);
          const running = block.tool.status === 'pending' || block.tool.status === 'in_progress';
          return (
            <div
              key={block.id}
              className="flex items-center gap-1.5 rounded-lg border border-slate-200/80 bg-slate-50/70 px-2.5 py-1.5 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-300"
            >
              {running ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-indigo-500" />
              ) : (
                <Terminal className="h-3 w-3 shrink-0 text-slate-400" />
              )}
              <span className="min-w-0 flex-1 truncate font-mono">{title}</span>
            </div>
          );
        }
        if (block.kind === 'text') {
          const copied = copiedBlockId === block.id;
          return (
            <div
              key={block.id}
              className="rounded-xl border border-slate-200/80 bg-white px-3 py-2.5 text-xs text-slate-800 shadow-2xs dark:border-slate-800 dark:bg-slate-900/80 dark:text-slate-100"
            >
              <div className="agy-md text-xs">
                <MarkdownContent
                  text={block.text}
                  workspaceCwd={cwd}
                  onOpenFile={onOpenFile}
                  onPreviewImage={onPreviewImage}
                />
              </div>
              <div className="mt-1.5 flex justify-end border-t border-slate-100 pt-1 dark:border-slate-800/70">
                <button
                  type="button"
                  onClick={() => {
                    void copyText(block.text).then((ok) => {
                      if (!ok) return;
                      setCopiedBlockId(block.id);
                      window.setTimeout(() => setCopiedBlockId((curr) => (curr === block.id ? null : curr)), 1500);
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                  title="复制回复"
                >
                  {copied ? <Check className="h-2.5 w-2.5 text-emerald-500" /> : <Copy className="h-2.5 w-2.5" />}
                  <span>{copied ? '已复制' : '复制'}</span>
                </button>
              </div>
            </div>
          );
        }
        return null;
      })}
    </div>
  );
});

export function SideChatPane({
  active,
  parentSessionId,
  parentSessionTitle,
  parentIsRunning,
  parentHasCompletedTurn = true,
  parentHasPlanMode = false,
  cwd,
  sideChatSession,
  binding,
  loading,
  sending,
  error,
  requestedPrompt = null,
  pendingPermissions,
  pendingElicitations,
  onEnsureLoaded,
  onSendPrompt,
  onCancelTurn,
  onResetSideChat,
  onPromoteToMain,
  onRespondPermission,
  onRespondElicitation,
  onOpenFile,
  onPreviewImage,
}: SideChatPaneProps) {
  const [input, setInput] = useState('');
  const draftByParentRef = useRef<Map<string, string>>(new Map());
  const draftRevisionByParentRef = useRef<Map<string, number>>(new Map());
  const appliedPromptSeqRef = useRef<number>(requestedPrompt?.seq ?? 0);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const latestRef = useRef({
    onEnsureLoaded,
    onSendPrompt,
    parentSessionId,
    binding,
    parentIsRunning,
    parentHasCompletedTurn,
  });

  useLayoutEffect(() => {
    latestRef.current = {
      onEnsureLoaded,
      onSendPrompt,
      parentSessionId,
      binding,
      parentIsRunning,
      parentHasCompletedTurn,
    };
  });

  // Isolate side-chat draft text per parent session so switching main sessions never cross-contaminates drafts
  useEffect(() => {
    setInput(parentSessionId ? (draftByParentRef.current.get(parentSessionId) ?? '') : '');
    pinnedRef.current = true;
  }, [parentSessionId]);

  const updateInputForParent = (value: string, targetParentId: string | null = latestRef.current.parentSessionId) => {
    if (targetParentId) {
      const nextRev = (draftRevisionByParentRef.current.get(targetParentId) ?? 0) + 1;
      draftRevisionByParentRef.current.set(targetParentId, nextRev);
      if (value) {
        draftByParentRef.current.set(targetParentId, value);
      } else {
        draftByParentRef.current.delete(targetParentId);
      }
    }
    if (latestRef.current.parentSessionId === targetParentId) {
      setInput(value);
    }
  };

  // Auto-resize side-chat textarea between single-line 24px and max-h-28 (112px)
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 24), 112);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > 112 ? 'auto' : 'hidden';
  }, [input, active]);

  const bindingSideSessionId = binding?.sideSessionId ?? null;
  useEffect(() => {
    if (active && parentSessionId && bindingSideSessionId) {
      void latestRef.current.onEnsureLoaded();
    }
  }, [active, parentSessionId, bindingSideSessionId]);

  useEffect(() => {
    if (!requestedPrompt || requestedPrompt.seq === appliedPromptSeqRef.current) return;
    appliedPromptSeqRef.current = requestedPrompt.seq;
    const trimmed = requestedPrompt.prompt.trim();
    if (!trimmed) {
      if (active) window.setTimeout(() => inputRef.current?.focus(), 60);
      return;
    }
    const {
      parentSessionId: currParentId,
      binding: currBinding,
      parentIsRunning: currParentRunning,
      parentHasCompletedTurn: currHasCompleted,
      onSendPrompt: send,
    } = latestRef.current;
    if (!currParentId || (!currBinding && currParentRunning && !currHasCompleted)) {
      // Preserve the user's question in the input box scoped to currParentId if parent has no completed turn yet
      updateInputForParent(trimmed, currParentId);
      if (active) window.setTimeout(() => inputRef.current?.focus(), 60);
      return;
    }
    const reqDraftRev = draftRevisionByParentRef.current.get(currParentId) ?? 0;
    void send(trimmed).then((ok) => {
      if (ok) {
        if (latestRef.current.parentSessionId === currParentId) {
          pinnedRef.current = true;
        }
      } else if (
        (draftRevisionByParentRef.current.get(currParentId) ?? 0) === reqDraftRev &&
        !(draftByParentRef.current.get(currParentId) ?? '').trim()
      ) {
        updateInputForParent(trimmed, currParentId);
      }
    });
  }, [requestedPrompt, active]);

  const boundSideSession =
    binding && sideChatSession && sideChatSession.sessionId === binding.sideSessionId ? sideChatSession : null;

  const sideMessages = useMemo(() => {
    if (!boundSideSession || !binding) return [];
    return extractSideChatMessages(
      boundSideSession.messages,
      binding.forkBoundaryMessageId,
      binding.baseMessageCount,
      boundSideSession.totalMessages
    );
  }, [boundSideSession, binding]);

  // Keep scroll pinned at bottom when new side-chat deltas stream in
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [sideMessages, boundSideSession?.isRunning]);

  const sidePermissions = useMemo(
    () => (boundSideSession ? pendingPermissions.filter((p) => p.sessionId === boundSideSession.sessionId) : []),
    [pendingPermissions, boundSideSession]
  );
  const sideElicitations = useMemo(
    () => (boundSideSession ? pendingElicitations.filter((e) => e.sessionId === boundSideSession.sessionId) : []),
    [pendingElicitations, boundSideSession]
  );

  const isRunning = Boolean(boundSideSession?.isRunning);
  const blockedByParentRunning = Boolean(
    parentSessionId && !binding && parentIsRunning && !parentHasCompletedTurn
  );
  const willForkPreviousCompletedTurn = Boolean(
    parentSessionId && !binding && parentIsRunning && parentHasCompletedTurn
  );
  const sideIsPlanMode = Boolean(
    boundSideSession ? boundSideSession.modes?.currentModeId === 'plan' : parentHasPlanMode
  );
  const canSend = Boolean(parentSessionId && input.trim() && !sending && !loading && !blockedByParentRunning);

  const handleSubmit = async () => {
    if (!canSend || !parentSessionId) return;
    const submitParentId = parentSessionId;
    const submitDraftRev = draftRevisionByParentRef.current.get(submitParentId) ?? 0;
    const payload = input.trim();
    const ok = await onSendPrompt(payload);
    if (ok) {
      // Consume only the submitted draft version; preserve anything the user typed while waiting for confirmation
      if ((draftRevisionByParentRef.current.get(submitParentId) ?? 0) === submitDraftRev) {
        updateInputForParent('', submitParentId);
      }
      if (latestRef.current.parentSessionId === submitParentId) {
        pinnedRef.current = true;
      }
    }
  };

  if (!parentSessionId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-5 py-12 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-indigo-500/10 text-indigo-600 dark:bg-sky-500/15 dark:text-sky-300">
          <MessagesSquare className="h-5 w-5" />
        </div>
        <div className="text-xs font-medium text-slate-700 dark:text-slate-200">侧聊 (/btw)</div>
        <p className="max-w-xs text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">
          请先打开一个主会话，再在此针对当前上下文顺手追问，不会污染主会话记录。
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Side Chat Context & Action Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-3 py-1.5 text-[11px] dark:border-slate-800/80 dark:bg-slate-950/40">
        <div className="flex min-w-0 items-center gap-1.5 text-slate-500 dark:text-slate-400">
          <GitFork className="h-3 w-3 shrink-0 text-indigo-500 dark:text-sky-400" />
          <span className="truncate" title={parentSessionTitle || parentSessionId}>
            {binding
              ? `已继承截至第 ${binding.baseTurnCount} 轮上下文 · ${sideIsPlanMode ? '只读侧聊 (Plan)' : '共享工作目录'}`
              : `基于当前会话分叉 · ${sideIsPlanMode ? '默认只读 (Plan)' : '共享工作目录'}`}
          </span>
        </div>
        {binding && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={loading || sending}
              onClick={onPromoteToMain}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 transition hover:bg-indigo-500/20 disabled:opacity-50 dark:border-sky-400/30 dark:bg-sky-500/15 dark:text-sky-300"
              title="将当前侧聊切入主对话区继续深入"
            >
              <ArrowUpRight className="h-3 w-3" />
              <span>转为主会话</span>
            </button>
            <button
              type="button"
              disabled={loading || sending}
              onClick={onResetSideChat}
              className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-50 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              title="重置侧聊（解绑后下次基于最新主会话重新分叉，不删历史记录）"
              aria-label="重置侧聊"
            >
              <RotateCcw className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>

      {/* Messages Area (shows ONLY turns after the fork boundary) */}
      <div
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
        }}
        className="agy-code-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-3"
      >
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-600 dark:text-rose-300"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
            {binding && !boundSideSession && !loading && (
              <button
                type="button"
                onClick={() => void onEnsureLoaded()}
                className="shrink-0 rounded-md border border-rose-500/30 bg-white/80 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 transition hover:bg-rose-500/15 dark:bg-slate-900/80 dark:text-rose-300"
              >
                重试
              </button>
            )}
          </div>
        )}

        {loading && !boundSideSession ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
            <span>正在加载侧聊会话...</span>
          </div>
        ) : !binding || sideMessages.length === 0 ? (
          <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 text-xs dark:border-slate-800 dark:bg-slate-950/50">
            <div className="flex items-center gap-2 font-medium text-slate-800 dark:text-slate-100">
              <MessagesSquare className="h-4 w-4 text-indigo-500 dark:text-sky-400" />
              <span>顺手追问，不污染主会话</span>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
              在下方输入问题或使用主输入框{' '}
              <code className="rounded bg-slate-200/80 px-1 py-0.5 text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                /btw 问题
              </code>
              ，首次发送会基于当前主会话上下文分叉独立会话；仅展示分叉后的侧聊问答，有价值时可一键「转为主会话」。
            </p>
            <p className="text-[10px] leading-relaxed text-slate-400 dark:text-slate-500">
              说明：侧聊默认以只读 Plan 模式运行、不会污染主会话，也默认不占据左侧主会话列表；与主会话共享同一本地工作目录。
            </p>
            {willForkPreviousCompletedTurn && (
              <div className="rounded-lg border border-indigo-500/25 bg-indigo-500/8 px-2.5 py-1.5 text-[11px] text-indigo-700 dark:border-sky-400/25 dark:bg-sky-500/10 dark:text-sky-300">
                主会话运行中：现在发问将自动继承截至上一已完成回合的上下文，并发执行且互不干扰。
              </div>
            )}
            {blockedByParentRunning && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                主会话首轮回复尚未完成，待首轮完成后即可基于上下文发起侧聊。
              </div>
            )}
          </div>
        ) : (
          <>
            {sideMessages.map((msg) => (
              <SideChatMessageItem
                key={msg.id}
                message={msg}
                cwd={cwd}
                onOpenFile={onOpenFile}
                onPreviewImage={onPreviewImage}
              />
            ))}
            {isRunning && (
              <div className="flex items-center gap-1.5 px-1 text-[11px] text-indigo-600 dark:text-sky-400">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>侧聊思考与生成中...</span>
              </div>
            )}
          </>
        )}
      </div>

      {/* Inline approval/question bars for side chat session */}
      {boundSideSession && sidePermissions.length > 0 && (
        <PermissionBar
          currentSessionId={boundSideSession.sessionId}
          allPermissions={sidePermissions}
          onRespond={onRespondPermission}
          onJumpToSession={() => {}}
        />
      )}
      {boundSideSession && sideElicitations.length > 0 && (
        <ElicitationBar
          currentSessionId={boundSideSession.sessionId}
          allElicitations={sideElicitations}
          onRespond={onRespondElicitation}
          onJumpToSession={() => {}}
        />
      )}

      {/* Side Chat Composer */}
      <div className="shrink-0 border-t border-slate-200 bg-white/95 p-2.5 dark:border-slate-800 dark:bg-slate-900/95">
        <div className="flex items-end gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 focus-within:border-indigo-500/70 focus-within:bg-white dark:border-slate-700 dark:bg-slate-950/70 dark:focus-within:border-sky-400/70 dark:focus-within:bg-slate-950">
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            disabled={blockedByParentRunning || loading}
            onChange={(e) => updateInputForParent(e.target.value, parentSessionId)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              blockedByParentRunning
                ? '主会话首轮回复中，待完成后可发起侧聊...'
                : isRunning
                  ? '可插话追问，或点击右侧停止...'
                  : '顺手问一句（Enter 发送，Shift+Enter 换行）...'
            }
            aria-label="侧聊输入框"
            className="max-h-28 min-h-[24px] min-w-0 flex-1 resize-none bg-transparent py-0.5 text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none disabled:opacity-50 dark:text-slate-100 dark:placeholder:text-slate-500"
          />
          {isRunning && (
            <button
              type="button"
              onClick={onCancelTurn}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-rose-500/15 text-rose-600 transition hover:bg-rose-500/25 dark:text-rose-300"
              title="停止侧聊生成"
              aria-label="停止侧聊生成"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          )}
          <button
            type="button"
            disabled={!canSend}
            onClick={() => void handleSubmit()}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white transition hover:bg-indigo-500 disabled:opacity-40 dark:bg-indigo-500 dark:hover:bg-indigo-400"
            title="发送侧聊消息"
            aria-label="发送侧聊消息"
          >
            {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUp className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>
    </div>
  );
}
