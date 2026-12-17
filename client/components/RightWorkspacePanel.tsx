import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  FolderTree,
  GitBranch,
  ListTree,
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react';
import type { FilePreviewRequest, GitStatusSummary } from '@shared/protocol';
import { getActiveChatOverlayCount } from '../lib/theme';
import type { WorkspacePanelTab } from '../lib/workspacePanel';
import { GitDiffPane, type GitDrawerTargetFile } from './GitDrawer';
import type { ImagePreviewTarget } from './ImageLightbox';
import {
  SessionOutlinePane,
  type SessionNavigatorModeRequest,
} from './SessionOutlineDrawer';
import {
  WorkspaceFileTreePane,
  type WorkspaceFileQueryRequest,
} from './WorkspaceFileTreePane';

export interface RightWorkspacePanelProps {
  open: boolean;
  activeTab: WorkspacePanelTab;
  wide: boolean;
  isMobileOverlay?: boolean;
  hasTopOverlay?: boolean;
  cwd: string;
  workspaceName: string;
  sessionId: string | null;
  totalMessages: number;
  loadedMessageIds: ReadonlySet<string>;
  activeJumpMessageId?: string | null;
  jumpingMessageId?: string | null;
  jumpError?: string | null;
  outlineModeReq?: SessionNavigatorModeRequest | null;
  fileQueryReq?: WorkspaceFileQueryRequest | null;
  gitStatus: GitStatusSummary | null;
  gitTargetFile?: GitDrawerTargetFile | null;
  onSelectTab: (tab: WorkspacePanelTab) => void;
  onToggleWide: () => void;
  onJumpToMessage: (messageId: string) => void;
  onRefreshGitStatus: () => void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (target: ImagePreviewTarget) => void;
  onOpenGitDiff: (filePath?: string) => void;
  onClose: () => void;
}

export function RightWorkspacePanel({
  open,
  activeTab,
  wide,
  isMobileOverlay = false,
  hasTopOverlay = false,
  cwd,
  workspaceName,
  sessionId,
  totalMessages,
  loadedMessageIds,
  activeJumpMessageId = null,
  jumpingMessageId = null,
  jumpError = null,
  outlineModeReq = null,
  fileQueryReq = null,
  gitStatus,
  gitTargetFile = null,
  onSelectTab,
  onToggleWide,
  onJumpToMessage,
  onRefreshGitStatus,
  onOpenFile,
  onPreviewImage,
  onOpenGitDiff,
  onClose,
}: RightWorkspacePanelProps) {
  const [entered, setEntered] = useState(false);

  useEffect(() => {
    if (!open) {
      setEntered(false);
      return;
    }
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [open]);

  const hasTopOverlayRef = useRef(hasTopOverlay);
  const ownLockCountRef = useRef(isMobileOverlay ? 1 : 0);
  const onCloseRef = useRef(onClose);

  useLayoutEffect(() => {
    hasTopOverlayRef.current = hasTopOverlay;
    ownLockCountRef.current = isMobileOverlay ? 1 : 0;
    onCloseRef.current = onClose;
  }, [hasTopOverlay, isMobileOverlay, onClose]);

  // Close panel on Escape ONLY when no higher overlay/popover/menu is open.
  // Keep listeners mounted across the entire `open` lifetime (do NOT re-register on `hasTopOverlay`
  // changes): when a higher overlay like FileViewerDrawer closes on `document` keydown, React 19
  // can flush `hasTopOverlay: true -> false` before the same Escape event bubbles to `window`.
  // Snapshotting both `hasTopOverlayRef` and `getActiveChatOverlayCount()` in the window CAPTURE
  // phase (before any #root/document listener runs) guarantees a single Escape never cascades.
  useEffect(() => {
    if (!open) return;
    const escapeBlockedByEvent = new WeakMap<KeyboardEvent, boolean>();
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const blocked =
        hasTopOverlayRef.current || getActiveChatOverlayCount() > ownLockCountRef.current;
      escapeBlockedByEvent.set(e, blocked);
    };
    const onKeyDownBubble = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Ignore events whose capture phase we did not observe (e.g. panel opened mid-event)
      if (!escapeBlockedByEvent.has(e)) return;
      if (escapeBlockedByEvent.get(e)) return;
      if (hasTopOverlayRef.current || getActiveChatOverlayCount() > ownLockCountRef.current) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDownCapture, true);
    window.addEventListener('keydown', onKeyDownBubble, false);
    return () => {
      window.removeEventListener('keydown', onKeyDownCapture, true);
      window.removeEventListener('keydown', onKeyDownBubble, false);
    };
  }, [open]);

  const visible = open && entered;
  const gitChangedCount = gitStatus?.isRepo ? gitStatus.changedCount : 0;

  return (
    <div
      className={
        open
          ? `fixed inset-0 z-50 flex justify-end lg:pointer-events-auto lg:static lg:inset-auto lg:z-auto lg:h-full lg:shrink-0 ${
              visible ? 'pointer-events-auto' : 'pointer-events-none'
            }`
          : 'hidden'
      }
      aria-hidden={!open}
    >
      {/* Dimmed backdrop on mobile/tablet (< lg); hidden on desktop where panel docks beside chat */}
      <div
        onClick={onClose}
        className={`fixed inset-0 bg-slate-950/45 backdrop-blur-[1px] transition-opacity duration-200 lg:hidden ${
          visible ? 'opacity-100' : 'opacity-0'
        }`}
      />

      <aside
        role="complementary"
        aria-label="工作区面板"
        data-workspace-panel-tab={activeTab}
        className={`agy-workspace-panel pointer-events-auto relative z-10 flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-2xl transition-[transform,width] duration-200 ease-out dark:border-slate-800 dark:bg-slate-900 sm:w-96 lg:max-w-none lg:translate-x-0 lg:shadow-none ${
          wide ? 'lg:w-[460px] xl:w-[540px]' : 'lg:w-80 xl:w-96'
        } ${visible ? 'translate-x-0' : 'translate-x-full'}`}
      >
        {/* Unified Panel Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <div
            role="tablist"
            aria-label="工作区面板页签"
            className="flex min-w-0 items-center gap-0.5 rounded-xl bg-slate-100 p-1 dark:bg-slate-950/90"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'files'}
              onClick={() => onSelectTab('files')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                activeTab === 'files'
                  ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <FolderTree className="h-3.5 w-3.5 shrink-0" />
              <span>文件</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'outline'}
              onClick={() => onSelectTab('outline')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                activeTab === 'outline'
                  ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <ListTree className="h-3.5 w-3.5 shrink-0" />
              <span>目录</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'git'}
              onClick={() => onSelectTab('git')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                activeTab === 'git'
                  ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <GitBranch className="h-3.5 w-3.5 shrink-0" />
              <span>Git</span>
              {gitChangedCount > 0 && (
                <span className="rounded bg-amber-500/20 px-1 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                  {gitChangedCount}
                </span>
              )}
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onToggleWide}
              className="hidden h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 lg:flex"
              title={wide ? '恢复标准宽度' : '加宽面板（适合查看 Git Diff）'}
              aria-label={wide ? '恢复工作区面板标准宽度' : '加宽工作区面板'}
            >
              {wide ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              title="关闭工作区面板 (Esc)"
              aria-label="关闭工作区面板"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Keep panes mounted so switching tabs or opening FileViewerDrawer preserves expanded tree / Git state */}
        <div className={activeTab === 'files' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <WorkspaceFileTreePane
            active={open && activeTab === 'files'}
            cwd={cwd}
            workspaceName={workspaceName}
            gitStatus={gitStatus}
            requestedQuery={fileQueryReq}
            onOpenFile={onOpenFile}
            onPreviewImage={onPreviewImage}
            onOpenGitDiff={(filePath) => onOpenGitDiff(filePath)}
          />
        </div>

        <div className={activeTab === 'outline' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <SessionOutlinePane
            active={open && activeTab === 'outline'}
            sessionId={sessionId}
            cwd={cwd}
            totalMessages={totalMessages}
            loadedMessageIds={loadedMessageIds}
            activeJumpMessageId={activeJumpMessageId}
            jumpingMessageId={jumpingMessageId}
            jumpError={jumpError}
            requestedMode={outlineModeReq}
            onJumpToMessage={onJumpToMessage}
          />
        </div>

        <div className={activeTab === 'git' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <GitDiffPane
            active={open && activeTab === 'git'}
            cwd={cwd}
            gitStatus={gitStatus}
            targetFile={gitTargetFile}
            onRefreshStatus={onRefreshGitStatus}
            onOpenFile={onOpenFile}
          />
        </div>
      </aside>
    </div>
  );
}
