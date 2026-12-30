import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import {
  MAX_PROMPT_SNIPPETS,
  MAX_PROMPT_SNIPPET_CONTENT_CHARS,
  MAX_PROMPT_SNIPPET_TITLE_CHARS,
  MAX_PROMPT_SNIPPETS_IMPORT_BYTES,
  MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES,
  type PromptSnippet,
  type PromptSnippetActionMode,
} from '@shared/protocol';
import { copyText } from '../lib/clipboard';
import {
  cloneDefaultPromptSnippets,
  createSnippetId,
  measureCanonicalSnippetsBytes,
  mergeImportedSnippets,
  parseSnippetsImportJson,
  serializeSnippetsExport,
  type SavePromptSnippetsOptions,
  type SavePromptSnippetsResult,
} from '../lib/promptSnippets';

interface PromptSnippetsModalProps {
  open: boolean;
  snippets: PromptSnippet[];
  synced: boolean;
  syncing?: boolean;
  syncError?: string | null;
  onSaveSnippets: (
    nextSnippets: PromptSnippet[],
    options?: SavePromptSnippetsOptions
  ) => Promise<SavePromptSnippetsResult>;
  onClose: () => void;
}

interface EditorState {
  editingId: string | null;
  title: string;
  content: string;
  mode: PromptSnippetActionMode;
}

export function PromptSnippetsModal({
  open,
  snippets,
  synced,
  syncing = false,
  syncError = null,
  onSaveSnippets,
  onClose,
}: PromptSnippetsModalProps) {
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importStrategy, setImportStrategy] = useState<'merge' | 'replace'>('merge');
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copiedExport, setCopiedExport] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'warning' | 'error'; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const busy = saving || syncing;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setEditor(null);
      setImportOpen(false);
      setImportText('');
      setResetConfirmOpen(false);
      setNotice(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  const persistNext = async (
    next: PromptSnippet[],
    successText: string,
    options?: SavePromptSnippetsOptions
  ): Promise<boolean> => {
    setSaving(true);
    setNotice(null);
    try {
      const res = await onSaveSnippets(next, options);
      if (!res.ok) {
        setNotice({ kind: 'error', text: res.error || '保存失败，请稍后重试' });
        return false;
      }
      if (res.conflict) {
        setNotice({
          kind: 'warning',
          text: `${successText}（已更新本地待同步列表，与服务端合并仍超出上限，尚未覆盖服务端）`,
        });
      } else if (res.localOnly) {
        setNotice({
          kind: 'warning',
          text: `${successText}（当前服务端未升级此接口，已暂存本地浏览器，重启服务端后可跨端同步）`,
        });
      } else if (res.mergedWithServer) {
        setNotice({ kind: 'success', text: `${successText}，已与服务端短语合并同步` });
      } else {
        setNotice({ kind: 'success', text: successText });
      }
      return true;
    } finally {
      setSaving(false);
    }
  };

  const openCreateEditor = () => {
    if (snippets.length >= MAX_PROMPT_SNIPPETS) {
      setNotice({ kind: 'error', text: `快捷短语最多保存 ${MAX_PROMPT_SNIPPETS} 条` });
      return;
    }
    setImportOpen(false);
    setResetConfirmOpen(false);
    setNotice(null);
    setEditor({ editingId: null, title: '', content: '', mode: 'insert' });
  };

  const openEditEditor = (item: PromptSnippet) => {
    setImportOpen(false);
    setResetConfirmOpen(false);
    setNotice(null);
    setEditor({
      editingId: item.id,
      title: item.title,
      content: item.content,
      mode: item.mode,
    });
  };

  const handleSubmitEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editor || busy) return;
    const title = editor.title.replace(/[\r\n\t]+/g, ' ').trim();
    const content = editor.content.replace(/\r\n/g, '\n');
    if (!title) {
      setNotice({ kind: 'error', text: '请填写短语标题' });
      return;
    }
    if (title.length > MAX_PROMPT_SNIPPET_TITLE_CHARS) {
      setNotice({ kind: 'error', text: `标题不能超过 ${MAX_PROMPT_SNIPPET_TITLE_CHARS} 字` });
      return;
    }
    if (!content.trim()) {
      setNotice({ kind: 'error', text: '请填写短语内容' });
      return;
    }
    if (content.length > MAX_PROMPT_SNIPPET_CONTENT_CHARS) {
      setNotice({ kind: 'error', text: `内容不能超过 ${MAX_PROMPT_SNIPPET_CONTENT_CHARS} 字` });
      return;
    }

    let next: PromptSnippet[];
    if (editor.editingId) {
      next = snippets.map((s) =>
        s.id === editor.editingId ? { ...s, title, content, mode: editor.mode } : s
      );
    } else {
      if (snippets.length >= MAX_PROMPT_SNIPPETS) {
        setNotice({ kind: 'error', text: `快捷短语最多保存 ${MAX_PROMPT_SNIPPETS} 条` });
        return;
      }
      const usedIds = new Set(snippets.map((s) => s.id));
      next = [
        ...snippets,
        {
          id: createSnippetId(usedIds),
          title,
          content,
          mode: editor.mode,
        },
      ];
    }

    const ok = await persistNext(next, editor.editingId ? '已更新快捷短语' : '已新增快捷短语');
    if (ok) {
      setEditor(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (busy) return;
    const next = snippets.filter((s) => s.id !== id);
    await persistNext(next, '已删除快捷短语');
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (busy) return;
    const target = index + delta;
    if (target < 0 || target >= snippets.length) return;
    const next = [...snippets];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    await persistNext(next, '已调整短语顺序');
  };

  const handleConfirmReset = async () => {
    if (busy) return;
    const ok = await persistNext(cloneDefaultPromptSnippets(), '已恢复内置默认短语', {
      overwriteServer: true,
    });
    if (ok) {
      setResetConfirmOpen(false);
    }
  };

  const handleCopyExport = () => {
    const json = serializeSnippetsExport(snippets);
    void copyText(json).then((ok) => {
      if (!ok) {
        setNotice({ kind: 'error', text: '复制失败，请尝试下载 JSON 文件' });
        return;
      }
      setCopiedExport(true);
      setNotice({ kind: 'success', text: `已复制 ${snippets.length} 条短语的 JSON 配置` });
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedExport(false), 1600);
    });
  };

  const handleDownloadExport = () => {
    const json = serializeSnippetsExport(snippets);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agy-webui-snippets-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setNotice({ kind: 'success', text: `已导出 ${snippets.length} 条短语 JSON 文件` });
  };

  const handleImportFile = async (file: File) => {
    if (file.size > MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES) {
      setNotice({
        kind: 'error',
        text: `文件超过 ${Math.round(MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES / 1024)} KB 解析上限`,
      });
      return;
    }
    try {
      const content = await file.text();
      setImportText(content);
      setNotice(null);
    } catch {
      setNotice({ kind: 'error', text: '读取 JSON 文件失败' });
    }
  };

  const handleConfirmImport = async () => {
    if (busy) return;
    const parsed = parseSnippetsImportJson(importText);
    if (!parsed.ok) {
      setNotice({ kind: 'error', text: parsed.error });
      return;
    }
    if (parsed.snippets.length === 0 && importStrategy === 'merge') {
      setNotice({
        kind: 'error',
        text: '导入文件为空列表；若需清空当前短语，请切换为「覆盖替换」模式',
      });
      return;
    }
    const merged = mergeImportedSnippets(snippets, parsed.snippets, importStrategy);
    if (measureCanonicalSnippetsBytes(merged.snippets) > MAX_PROMPT_SNIPPETS_IMPORT_BYTES) {
      setNotice({
        kind: 'error',
        text: `导入后总大小超过 ${Math.round(MAX_PROMPT_SNIPPETS_IMPORT_BYTES / 1024)} KB 限制，请减少条数或改用「覆盖替换」`,
      });
      return;
    }
    const notes: string[] = [];
    if (importStrategy === 'replace') {
      notes.push(
        merged.addedCount === 0
          ? '已导入空列表并清空当前短语'
          : `已覆盖导入 ${merged.addedCount} 条短语`
      );
    } else {
      notes.push(`已合并新增 ${merged.addedCount} 条短语`);
      if (merged.skippedDuplicates > 0) notes.push(`跳过 ${merged.skippedDuplicates} 条重复`);
    }
    if (parsed.skippedCount > 0) notes.push(`忽略 ${parsed.skippedCount} 条无效项`);
    const totalTruncated = parsed.truncatedCount + merged.truncatedCount;
    if (totalTruncated > 0) notes.push(`超出上限忽略 ${totalTruncated} 条`);

    const ok = await persistNext(merged.snippets, notes.join('，'), {
      overwriteServer: importStrategy === 'replace',
    });
    if (ok) {
      setImportOpen(false);
      setImportText('');
    }
  };

  return createPortal(
    <div
      className="agy-fade-in fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-3 backdrop-blur-xs sm:p-6"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="管理快捷短语"
        onClick={(e) => e.stopPropagation()}
        className="agy-modal-in flex max-h-[85dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Zap className="h-4 w-4 shrink-0 text-indigo-500" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              快捷 Prompt 短语管理
            </h2>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {snippets.length} / {MAX_PROMPT_SNIPPETS}
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                syncing
                  ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                  : syncError
                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : synced
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              }`}
            >
              {syncing && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
              <span>
                {syncing ? '正在同步...' : syncError ? '同步冲突' : synced ? '跨端同步' : '本地缓存'}
              </span>
            </span>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            aria-label="关闭弹窗"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Action Toolbar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 bg-slate-50/70 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-950/40">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy || snippets.length >= MAX_PROMPT_SNIPPETS}
              onClick={openCreateEditor}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增短语</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditor(null);
                setResetConfirmOpen(false);
                setNotice(null);
                setImportOpen((v) => !v);
              }}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                importOpen
                  ? 'border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <Upload className="h-3.5 w-3.5" />
              <span>导入</span>
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleCopyExport}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              title="复制 JSON 到剪贴板"
            >
              {copiedExport ? (
                <Check className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{copiedExport ? '已复制' : '复制 JSON'}</span>
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleDownloadExport}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              title="导出 JSON 文件"
            >
              <Download className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">导出文件</span>
            </button>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setEditor(null);
              setImportOpen(false);
              setNotice(null);
              setResetConfirmOpen((v) => !v);
            }}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>恢复默认</span>
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {syncError && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{syncError}</span>
            </div>
          )}

          {notice && (
            <div
              className={`flex items-start justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                notice.kind === 'error'
                  ? 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  : notice.kind === 'warning'
                    ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              }`}
            >
              <span className="flex items-start gap-1.5">
                {notice.kind === 'success' ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>{notice.text}</span>
              </span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
                aria-label="关闭提示"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {resetConfirmOpen && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              <span>确定将当前列表重置为内置 5 条默认短语吗？（将覆盖现有自定义短语）</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleConfirmReset()}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-amber-500 disabled:opacity-50"
                >
                  {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>确认重置</span>
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setResetConfirmOpen(false)}
                  className="rounded-lg border border-amber-500/30 px-2.5 py-1 text-xs font-medium hover:bg-amber-500/15"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {editor && (
            <form
              onSubmit={(e) => void handleSubmitEditor(e)}
              className="space-y-2.5 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.04] p-3.5 dark:bg-indigo-500/[0.08]"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  {editor.editingId ? '编辑快捷短语' : '新增快捷短语'}
                </span>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setEditor(null)}
                  className="rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  aria-label="关闭编辑表单"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <label htmlFor="snippet-title-input">标题</label>
                  <span className="font-mono">
                    {editor.title.trim().length}/{MAX_PROMPT_SNIPPET_TITLE_CHARS}
                  </span>
                </div>
                <input
                  id="snippet-title-input"
                  type="text"
                  maxLength={MAX_PROMPT_SNIPPET_TITLE_CHARS}
                  value={editor.title}
                  onChange={(e) => setEditor({ ...editor, title: e.target.value })}
                  placeholder="例如：先给方案不改代码"
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  autoFocus
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <label htmlFor="snippet-content-input">短语内容</label>
                  <span className="font-mono">
                    {editor.content.length}/{MAX_PROMPT_SNIPPET_CONTENT_CHARS}
                  </span>
                </div>
                <textarea
                  id="snippet-content-input"
                  rows={4}
                  maxLength={MAX_PROMPT_SNIPPET_CONTENT_CHARS}
                  value={editor.content}
                  onChange={(e) => setEditor({ ...editor, content: e.target.value })}
                  placeholder="输入要插入或发送的提示词内容..."
                  className="w-full resize-y rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs leading-relaxed text-slate-900 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setEditor({ ...editor, mode: 'insert' })}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      editor.mode === 'insert'
                        ? 'border-indigo-500 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    插入输入框
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditor({ ...editor, mode: 'send' })}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      editor.mode === 'send'
                        ? 'border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    空输入时直发
                  </button>
                  <span className="text-[11px] text-slate-400">
                    {editor.mode === 'send' ? '有草稿或附件时自动改为插入' : '点击后插入到当前光标处'}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setEditor(null)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
                  >
                    {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>{syncing && !saving ? '同步中...' : '保存'}</span>
                  </button>
                </div>
              </div>
            </form>
          )}

          {importOpen && (
            <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  导入短语 JSON（上限 {Math.round(MAX_PROMPT_SNIPPETS_IMPORT_BYTES / 1024)} KB）
                </span>
                <div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void handleImportFile(file);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Upload className="h-3 w-3" />
                    <span>选择 JSON 文件</span>
                  </button>
                </div>
              </div>

              <textarea
                rows={5}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={'粘贴导出的 JSON，或数组格式：[{"title":"...","content":"...","mode":"insert"}]'}
                className="w-full resize-y rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-slate-800 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setImportStrategy('merge')}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      importStrategy === 'merge'
                        ? 'border-indigo-500 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                        : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                    }`}
                  >
                    合并追加（跳过重复）
                  </button>
                  <button
                    type="button"
                    onClick={() => setImportStrategy('replace')}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      importStrategy === 'replace'
                        ? 'border-rose-500 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                    }`}
                  >
                    覆盖现有列表
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setImportOpen(false);
                      setImportText('');
                    }}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy || !importText.trim()}
                    onClick={() => void handleConfirmImport()}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-40"
                  >
                    {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>确认导入</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {snippets.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-8 text-center dark:border-slate-700 dark:bg-slate-950/40">
              <Zap className="mx-auto mb-2 h-6 w-6 text-slate-400" />
              <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
                当前没有快捷短语
              </div>
              <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                点击上方「新增短语」自定义常用提示词，或点「恢复默认」加载内置模板。
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {snippets.map((item, idx) => (
                <div
                  key={item.id}
                  className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-950/60"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {item.title}
                      </span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                          item.mode === 'send'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        {item.mode === 'send' ? '空输入直发' : '插入'}
                      </span>
                    </div>
                    <p className="line-clamp-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
                      {item.content}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      disabled={busy || idx === 0}
                      onClick={() => void handleMove(idx, -1)}
                      className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-200/80 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-30 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                      title="上移"
                      aria-label={`上移 ${item.title}`}
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busy || idx === snippets.length - 1}
                      onClick={() => void handleMove(idx, 1)}
                      className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-200/80 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-30 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                      title="下移"
                      aria-label={`下移 ${item.title}`}
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => openEditEditor(item)}
                      className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-200/80 hover:text-indigo-600 disabled:opacity-30 dark:hover:bg-slate-800 dark:hover:text-indigo-300"
                      title="编辑"
                      aria-label={`编辑 ${item.title}`}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDelete(item.id)}
                      className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-600 disabled:opacity-30 dark:hover:text-rose-400"
                      title="删除"
                      aria-label={`删除 ${item.title}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
