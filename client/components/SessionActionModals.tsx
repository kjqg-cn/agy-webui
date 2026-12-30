import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Loader2, Pencil, RotateCcw, ShieldAlert, Trash2, X } from 'lucide-react';
import { MAX_SESSION_CUSTOM_TITLE_CHARS, type SessionSummary } from '@shared/protocol';
import { useChatOverlayGuard, useThemeColorOverlay } from '../hooks/useChatOverlayGuard';

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement
  );
}

function isFocusableElementVisible(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
  return el.getClientRects().length > 0;
}

function pickSidebarRowFocusControl(row: Element | null): HTMLElement | null {
  if (!row) return null;
  const trigger = row.querySelector<HTMLElement>('[data-session-menu-trigger]:not(:disabled)');
  if (trigger) return trigger;
  return row.querySelector<HTMLElement>('.agy-sidebar-session');
}

function findFallbackSidebarFocus(): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>(
    '.agy-sidebar [data-session-menu-trigger]:not(:disabled), .agy-sidebar .agy-sidebar-session, .agy-sidebar input:not(:disabled), .agy-sidebar button:not(:disabled)'
  );
  for (const el of candidates) {
    if (isFocusableElementVisible(el)) return el;
  }
  const topbarCandidates = document.querySelectorAll<HTMLElement>(
    'header button:not(:disabled), main button:not(:disabled), main textarea:not(:disabled)'
  );
  for (const el of topbarCandidates) {
    if (isFocusableElementVisible(el)) return el;
  }
  return null;
}

/**
 * Traps keyboard Tab navigation inside a modal dialog while open and restores focus to the
 * originating trigger (or an adjacent sidebar row when the target row was removed) upon close (P3-02).
 */
function useModalFocusTrap(
  open: boolean,
  dialogRef: React.RefObject<HTMLElement | null>,
  returnFocusTargetRef?: React.RefObject<HTMLElement | null>
) {
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const primaryTarget = returnFocusTargetRef?.current ?? null;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // Capture adjacent session rows while the target row is still mounted so deleting it can
    // restore focus to a neighboring sidebar entry instead of falling back to document.body.
    const sourceRow = primaryTarget?.closest('.agy-sidebar-session-row') ?? null;
    const nextRowFallback = pickSidebarRowFocusControl(
      sourceRow?.nextElementSibling?.closest('.agy-sidebar-session-row') ?? null
    );
    const prevRowFallback = pickSidebarRowFocusControl(
      sourceRow?.previousElementSibling?.closest('.agy-sidebar-session-row') ?? null
    );

    const raf = window.requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      if (!dialog || dialog.contains(document.activeElement)) return;
      const focusables = getFocusableElements(dialog);
      (focusables[0] ?? dialog).focus({ preventScroll: true });
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !dialog.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKeyDown, true);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      const restoreTarget =
        (isFocusableElementVisible(primaryTarget) && primaryTarget) ||
        (isFocusableElementVisible(prev) && prev) ||
        (isFocusableElementVisible(nextRowFallback) && nextRowFallback) ||
        (isFocusableElementVisible(prevRowFallback) && prevRowFallback) ||
        findFallbackSidebarFocus();
      if (restoreTarget) {
        restoreTarget.focus({ preventScroll: true });
      }
    };
  }, [open, dialogRef, returnFocusTargetRef]);
}

interface RenameSessionModalProps {
  session: SessionSummary | null;
  saving: boolean;
  error: string | null;
  returnFocusTargetRef?: React.RefObject<HTMLElement | null>;
  onSubmit: (nextTitle: string | null) => Promise<void>;
  onClose: () => void;
}

export function RenameSessionModal({
  session,
  saving,
  error,
  returnFocusTargetRef,
  onSubmit,
  onClose,
}: RenameSessionModalProps) {
  const open = Boolean(session);
  useChatOverlayGuard(open);
  useThemeColorOverlay(open ? 0.55 : 0);

  const [value, setValue] = useState('');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useModalFocusTrap(open, dialogRef, returnFocusTargetRef);

  useEffect(() => {
    if (!session) {
      setValue('');
      return;
    }
    setValue(session.customTitle ?? session.title ?? '');
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [session]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, saving, onClose]);

  if (!session) return null;

  const trimmed = value.trim();
  const charCount = Array.from(trimmed).length;
  const tooLong = charCount > MAX_SESSION_CUSTOM_TITLE_CHARS;
  const originalTitle = session.originalTitle?.trim() || '';
  const hasCustomTitle = Boolean(session.customTitle);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || tooLong) return;
    void onSubmit(trimmed ? trimmed : null);
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="agy-rename-session-title"
      className="fixed inset-0 z-[65] flex items-center justify-center overflow-y-auto bg-slate-950/55 p-3 backdrop-blur-[2px] sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="agy-pop-down flex max-h-[calc(100dvh-1.5rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl shadow-slate-950/25 outline-none dark:border-slate-700/90 dark:bg-slate-900 sm:max-h-[calc(100dvh-2rem)]"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-4 pb-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-500/12 text-indigo-600 dark:bg-sky-500/15 dark:text-sky-300">
              <Pencil className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2
                id="agy-rename-session-title"
                className="text-sm font-semibold text-slate-900 dark:text-slate-100"
              >
                重命名会话
              </h2>
              <p className="truncate font-mono text-[11px] text-slate-400 dark:text-slate-500">
                {session.workspaceName} · {session.sessionId.slice(0, 8)}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="关闭重命名弹窗"
            className="shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-1">
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label
                  htmlFor="agy-rename-session-input"
                  className="text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  显示名称
                </label>
                <span
                  className={`font-mono text-[11px] ${
                    tooLong ? 'font-semibold text-rose-500' : 'text-slate-400 dark:text-slate-500'
                  }`}
                >
                  {charCount} / {MAX_SESSION_CUSTOM_TITLE_CHARS}
                </span>
              </div>
              <input
                id="agy-rename-session-input"
                ref={inputRef}
                type="text"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                disabled={saving}
                placeholder={originalTitle || '输入自定义会话名称（留空恢复原标题）'}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-sky-400 dark:focus:bg-slate-950 dark:focus:ring-sky-400/20"
              />
            </div>

            <div className="space-y-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
              <p>自定义名称会在 WebUI 跨设备同步，清空输入即可恢复原 CLI 标题（暂不同步回本地终端 CLI）。</p>
              {originalTitle && (
                <p className="truncate font-mono text-[10px] text-slate-400 dark:text-slate-500" title={originalTitle}>
                  原 CLI 标题：{originalTitle}
                </p>
              )}
            </div>

            {tooLong && (
              <div role="alert" className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
                名称最多支持 {MAX_SESSION_CUSTOM_TITLE_CHARS} 个字符。
              </div>
            )}

            {error && (
              <div role="alert" className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs break-words text-rose-600 dark:text-rose-300">
                {error}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-100 px-5 pt-3 pb-4 dark:border-slate-800/80">
            {hasCustomTitle ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => void onSubmit(null)}
                className="inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                恢复原标题
              </button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="rounded-xl border border-slate-200 px-3.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving || tooLong}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {trimmed ? '保存' : '恢复原标题'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}

interface DeleteSessionConfirmModalProps {
  session: SessionSummary | null;
  deleting: boolean;
  error: string | null;
  returnFocusTargetRef?: React.RefObject<HTMLElement | null>;
  onConfirmDelete: (confirmSessionId: string) => Promise<void>;
  onClose: () => void;
}

export function DeleteSessionConfirmModal({
  session,
  deleting,
  error,
  returnFocusTargetRef,
  onConfirmDelete,
  onClose,
}: DeleteSessionConfirmModalProps) {
  const open = Boolean(session);
  useChatOverlayGuard(open);
  useThemeColorOverlay(open ? 0.6 : 0);

  // Menu click = step 1; this modal carries step 2 (irreversible warning) and step 3 (exact Session ID entry)
  const [step, setStep] = useState<2 | 3>(2);
  const [typedId, setTypedId] = useState('');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const confirmInputRef = useRef<HTMLInputElement | null>(null);
  useModalFocusTrap(open, dialogRef, returnFocusTargetRef);

  useEffect(() => {
    setStep(2);
    setTypedId('');
  }, [session]);

  useEffect(() => {
    if (!open || step !== 3) return;
    const timer = window.setTimeout(() => {
      confirmInputRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [open, step]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleting) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, deleting, onClose]);

  if (!session) return null;

  const idMatched = typedId === session.sessionId;
  const showMismatch = typedId.length > 0 && !idMatched;

  const handleFinalSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (deleting || !idMatched) return;
    void onConfirmDelete(typedId);
  };

  return createPortal(
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="agy-delete-session-title"
      className="fixed inset-0 z-[65] flex items-center justify-center overflow-y-auto bg-slate-950/60 p-3 backdrop-blur-[2px] sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !deleting) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="agy-pop-down flex max-h-[calc(100dvh-1.5rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-rose-500/35 bg-white shadow-2xl shadow-slate-950/35 outline-none dark:border-rose-500/40 dark:bg-slate-900 sm:max-h-[calc(100dvh-2rem)]"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 px-5 pt-4 pb-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-600 dark:bg-rose-500/20 dark:text-rose-400">
              {step === 2 ? <AlertTriangle className="h-5 w-5" /> : <ShieldAlert className="h-5 w-5" />}
            </span>
            <div className="min-w-0">
              <h2
                id="agy-delete-session-title"
                className="text-sm font-semibold text-slate-900 dark:text-slate-100"
              >
                {step === 2 ? '确认永久删除该会话？（第 2 / 3 步）' : '高危操作最终确认（第 3 / 3 步）'}
              </h2>
              <p className="mt-0.5 text-[11px] text-rose-600 dark:text-rose-400">
                {step === 2 ? '不可逆操作 · 将同步删除本地 CLI 历史记录' : '请手动输入完整会话 ID 核验后方可删除'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={deleting}
            onClick={onClose}
            aria-label="关闭删除确认弹窗"
            className="shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {step === 2 ? (
          <>
            <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-1">
              <div className="rounded-xl border border-slate-200 bg-slate-50/80 px-3 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/80">
                <div className="line-clamp-2 font-medium text-slate-800 dark:text-slate-100">{session.title}</div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  <span>{session.workspaceName}</span>
                  {session.size && (
                    <>
                      <span className="opacity-50">·</span>
                      <span className="font-mono">{session.size}</span>
                    </>
                  )}
                </div>
                <div className="mt-1.5 break-all rounded-lg bg-slate-200/70 px-2 py-1 font-mono text-[11px] text-slate-700 select-all dark:bg-slate-800/90 dark:text-slate-200">
                  {session.sessionId}
                </div>
              </div>

              <div className="rounded-xl border border-rose-500/30 bg-rose-500/8 px-3.5 py-3 text-xs leading-relaxed text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/12 dark:text-rose-200">
                <p className="font-semibold">警告：该操作不可逆、不可恢复！</p>
                <p className="mt-1 opacity-90">
                  确认后将调用官方 <code className="font-mono">agy conversations clean</code> 永久删除本地磁盘中的会话记录与历史上下文（不会删除工作区源代码文件）。如果只是不想在列表中看到，建议改用「归档会话」。
                </p>
              </div>

              {error && (
                <div role="alert" className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs break-words text-rose-600 dark:text-rose-300">
                  {error}
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-100 px-5 pt-3 pb-4 dark:border-slate-800/80">
              <button
                type="button"
                disabled={deleting}
                onClick={onClose}
                className="rounded-xl border border-slate-200 px-3.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setStep(3)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-rose-500 disabled:opacity-50"
              >
                继续删除（下一步）
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleFinalSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-1">
              <div className="rounded-xl border border-slate-200 bg-slate-50/80 px-3 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/80">
                <div className="line-clamp-2 font-medium text-slate-800 dark:text-slate-100">{session.title}</div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  <span>{session.workspaceName}</span>
                  {session.size && (
                    <>
                      <span className="opacity-50">·</span>
                      <span className="font-mono">{session.size}</span>
                    </>
                  )}
                </div>
                <div className="mt-1.5 break-all rounded-lg bg-slate-200/70 px-2 py-1 font-mono text-[11px] text-slate-700 select-all dark:bg-slate-800/90 dark:text-slate-200">
                  {session.sessionId}
                </div>
              </div>

              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-rose-700 dark:text-rose-200">
                <strong>危险操作最后确认：</strong>删除后本地会话数据将被永久销毁且无法撤销。请输入上方完整的会话 ID 以继续。
              </div>

              <div>
                <label
                  htmlFor="agy-delete-session-id-input"
                  className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  请输入当前选中的完整会话 ID
                </label>
                <input
                  id="agy-delete-session-id-input"
                  ref={confirmInputRef}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={typedId}
                  onChange={(e) => setTypedId(e.target.value)}
                  disabled={deleting}
                  placeholder={session.sessionId}
                  className={`w-full rounded-xl border bg-slate-50/70 px-3 py-2 font-mono text-xs text-slate-900 outline-none transition focus:bg-white focus:ring-2 disabled:opacity-60 dark:bg-slate-950 dark:text-slate-100 dark:focus:bg-slate-950 ${
                    showMismatch
                      ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-500/20 dark:border-rose-500/70'
                      : idMatched
                        ? 'border-emerald-500 focus:border-emerald-500 focus:ring-emerald-500/20 dark:border-emerald-500/70'
                        : 'border-slate-200 focus:border-rose-500 focus:ring-rose-500/20 dark:border-slate-700'
                  }`}
                />
                {showMismatch && (
                  <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
                    输入的会话 ID 与当前选中的会话不一致，无法删除。
                  </p>
                )}
                {idMatched && (
                  <p className="mt-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                    会话 ID 核验一致，可以执行永久删除。
                  </p>
                )}
              </div>

              {error && (
                <div role="alert" className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs break-words text-rose-600 dark:text-rose-300">
                  {error}
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-100 px-5 pt-3 pb-4 dark:border-slate-800/80">
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setStep(2);
                  setTypedId('');
                }}
                className="rounded-xl px-2.5 py-1.5 text-xs font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                返回上一步
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={onClose}
                  className="rounded-xl border border-slate-200 px-3.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={deleting || !idMatched}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                  {deleting ? '正在删除...' : '确认永久删除'}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body
  );
}
