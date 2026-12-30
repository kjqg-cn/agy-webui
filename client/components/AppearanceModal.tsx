import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Download,
  FileJson,
  Loader2,
  Monitor,
  Moon,
  Palette,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  cloneAppearanceConfig,
  DEFAULT_APPEARANCE_CONFIG,
  MAX_APPEARANCE_IMPORT_RAW_BYTES,
  MAX_CUSTOM_CSS_BYTES,
  validateCustomCssSecurity,
  type AppearanceChatLayout,
  type AppearanceConfig,
  type AppearanceContentWidth,
  type AppearanceFontSize,
  type ColorModePreference,
  type ThemeAccentId,
  type ThemePresetId,
} from '@shared/protocol';
import { copyText } from '../lib/clipboard';
import {
  APPEARANCE_CSS_HOOKS_REFERENCE,
  applyWorkspaceAccentBinding,
  buildRemoveWorkspaceAccentUpdater,
  clampWorkspaceTransitionDurationMs,
  formatWorkspaceAccentDisplay,
  MAX_WORKSPACE_TRANSITION_MS,
  MIN_WORKSPACE_TRANSITION_MS,
  parseAppearanceThemePack,
  resolveWorkspaceAccentBindingKey,
  serializeAppearanceThemePack,
  THEME_ACCENTS,
  THEME_PRESETS,
  WORKSPACE_TRANSITION_DURATION_PRESETS,
  WORKSPACE_TRANSITION_PRESETS,
  WORKSPACE_TRANSITION_STEP_MS,
  type AppearanceSaveInput,
  type LocalAppearancePrefs,
  type WorkspaceAccentTarget,
  type WorkspaceTransitionStyle,
} from '../lib/theme';

type AppearanceModalTab = 'presets' | 'pack' | 'css';

const SAMPLE_THEME_PACK_JSON = JSON.stringify(
  {
    schemaVersion: 1,
    name: 'Gruvbox 暖暗示例',
    config: {
      preset: 'paper',
      accent: 'amber',
      chatLayout: 'stream',
      ambientGlow: true,
      viewTransition: true,
      workspaceAccents: {},
      customTokens: {
        dark: {
          bg: '#1d2021',
          surface: '#282828',
          surfaceAlt: '#3c3836',
          border: '#504945',
          text: '#ebdbb2',
          textMuted: '#a89984',
          accent: '#d79921',
          userBubbleBg: '#32302f',
          userBubbleBorder: '#504945',
        },
        light: {
          bg: '#fbf1c7',
          surface: '#f2e5bc',
          surfaceAlt: '#ebdbb2',
          border: '#d5c4a1',
          text: '#3c3836',
          textMuted: '#665c54',
          accent: '#b57614',
          userBubbleBg: '#ebdbb2',
          userBubbleBorder: '#d5c4a1',
        },
        radius: '10px',
      },
      customCss: '',
      customCssEnabled: false,
    },
  },
  null,
  2
);

interface AppearanceModalProps {
  open: boolean;
  config: AppearanceConfig;
  localPrefs: LocalAppearancePrefs;
  effectiveDark: boolean;
  synced: boolean;
  safeMode: boolean;
  cssConfirming?: boolean;
  activeWorkspace?: WorkspaceAccentTarget | null;
  workspaces?: readonly WorkspaceAccentTarget[];
  onUpdateLocalPrefs: (
    patch: Partial<LocalAppearancePrefs>,
    origin?: { x: number; y: number }
  ) => void;
  onSaveConfig: (
    nextConfig: AppearanceSaveInput,
    origin?: { x: number; y: number },
    options?: { endCssPreview?: boolean }
  ) => Promise<{ ok: boolean; localOnly?: boolean; error?: string }>;
  onStartCustomCssPreview: (
    nextConfig: AppearanceConfig,
    successLabel: string,
    options?: { replaceAll?: boolean }
  ) => boolean;
  onClose: () => void;
}

export function AppearanceModal({
  open,
  config,
  localPrefs,
  effectiveDark,
  synced,
  safeMode,
  cssConfirming = false,
  activeWorkspace = null,
  workspaces = [],
  onUpdateLocalPrefs,
  onSaveConfig,
  onStartCustomCssPreview,
  onClose,
}: AppearanceModalProps) {
  const [tab, setTab] = useState<AppearanceModalTab>('presets');
  const [saving, setSaving] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [headerStatus, setHeaderStatus] = useState<string | null>(null);
  const [alertNotice, setAlertNotice] = useState<{ kind: 'warning' | 'error'; text: string } | null>(null);
  const statusTimerRef = useRef<number | null>(null);

  // Layer 2: JSON Theme Pack state
  const [packText, setPackText] = useState('');
  const [copiedPack, setCopiedPack] = useState(false);
  const packFileInputRef = useRef<HTMLInputElement | null>(null);

  // Layer 3: Custom CSS editor state
  const [cssDraft, setCssDraft] = useState(config.customCss);
  const [hooksRefOpen, setHooksRefOpen] = useState(false);
  const [copiedHooks, setCopiedHooks] = useState(false);
  const cssFileInputRef = useRef<HTMLInputElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);

  // Live preview state for workspace switch motion presets
  const [wsPreview, setWsPreview] = useState<{
    step: 0 | 1;
    seq: number;
    playing: boolean;
    style: WorkspaceTransitionStyle;
    durationMs: number;
  }>({
    step: 0,
    seq: 0,
    playing: false,
    style: localPrefs.workspaceTransitionStyle,
    durationMs: localPrefs.workspaceTransitionDurationMs,
  });
  const wsPreviewTimerRef = useRef<number | null>(null);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncReduced = (matches: boolean) => {
      setPrefersReducedMotion(matches);
      if (matches) {
        if (wsPreviewTimerRef.current !== null) {
          window.clearTimeout(wsPreviewTimerRef.current);
          wsPreviewTimerRef.current = null;
        }
        setWsPreview((curr) => (curr.playing ? { ...curr, playing: false } : curr));
      }
    };
    syncReduced(mq.matches);
    const onChange = (e: MediaQueryListEvent) => syncReduced(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const triggerWsTransitionPreview = (
    nextStyle = localPrefs.workspaceTransitionStyle,
    nextDurationMs = localPrefs.workspaceTransitionDurationMs
  ) => {
    const safeDur = clampWorkspaceTransitionDurationMs(nextDurationMs);
    const reduced =
      prefersReducedMotion ||
      Boolean(
        typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches
      );
    const shouldPlay = nextStyle !== 'none' && !reduced;
    if (wsPreviewTimerRef.current !== null) {
      window.clearTimeout(wsPreviewTimerRef.current);
      wsPreviewTimerRef.current = null;
    }
    setWsPreview((curr) => ({
      step: curr.step === 0 ? 1 : 0,
      seq: curr.seq + 1,
      playing: shouldPlay,
      style: nextStyle,
      durationMs: safeDur,
    }));
    if (shouldPlay) {
      wsPreviewTimerRef.current = window.setTimeout(() => {
        wsPreviewTimerRef.current = null;
        setWsPreview((curr) => ({ ...curr, playing: false }));
      }, safeDur + 120);
    }
  };

  const flashHeaderStatus = (text: string) => {
    setHeaderStatus(text);
    if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => {
      statusTimerRef.current = null;
      setHeaderStatus(null);
    }, 1800);
  };

  useEffect(() => {
    return () => {
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
      }
      if (wsPreviewTimerRef.current !== null) {
        window.clearTimeout(wsPreviewTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      setCssDraft(config.customCss);
      setAlertNotice(null);
      setHeaderStatus(null);
      setResetConfirmOpen(false);
      if (bodyScrollRef.current) bodyScrollRef.current.scrollTop = 0;
    }
  }, [open, config.customCss]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, saving, onClose]);

  const cssDraftBytes = useMemo(() => new TextEncoder().encode(cssDraft).length, [cssDraft]);
  const cssDraftCheck = useMemo(() => validateCustomCssSecurity(cssDraft), [cssDraft]);

  if (!open) return null;

  const commitQuickConfig = (
    next: AppearanceSaveInput,
    origin?: { x: number; y: number },
    options?: { endCssPreview?: boolean }
  ) => {
    setAlertNotice(null);
    void onSaveConfig(next, origin, options).then((res) => {
      if (!res.ok) {
        setAlertNotice({ kind: 'error', text: res.error || '保存外观配置失败，请重试' });
      } else if (res.localOnly) {
        flashHeaderStatus('已暂存本机');
      } else {
        flashHeaderStatus('已同步');
      }
    });
  };

  const commitConfig = async (
    next: AppearanceSaveInput,
    successText: string,
    origin?: { x: number; y: number },
    options?: { endCssPreview?: boolean }
  ): Promise<boolean> => {
    setSaving(true);
    setAlertNotice(null);
    try {
      const res = await onSaveConfig(next, origin, options);
      if (!res.ok) {
        setAlertNotice({ kind: 'error', text: res.error || '保存外观配置失败，请重试' });
        return false;
      }
      if (res.localOnly) {
        setAlertNotice({
          kind: 'warning',
          text: `${successText}（当前服务端未升级外观接口，已暂存本机，重启服务端后自动同步）`,
        });
      } else {
        flashHeaderStatus(successText);
      }
      return true;
    } finally {
      setSaving(false);
    }
  };

  const handleSelectPreset = (preset: ThemePresetId, e: React.MouseEvent<HTMLButtonElement>) => {
    if (config.preset === preset) return;
    commitQuickConfig((base) => ({ ...base, preset }), { x: e.clientX, y: e.clientY });
  };

  const handleSelectAccent = (accent: ThemeAccentId, e: React.MouseEvent<HTMLButtonElement>) => {
    if (config.accent === accent) return;
    commitQuickConfig((base) => ({ ...base, accent }), { x: e.clientX, y: e.clientY });
  };

  const handleSelectChatLayout = (chatLayout: AppearanceChatLayout) => {
    if (config.chatLayout === chatLayout) return;
    commitQuickConfig((base) => ({ ...base, chatLayout }));
  };

  const handleToggleFlag = (key: 'ambientGlow' | 'viewTransition') => {
    const nextValue = !config[key];
    commitQuickConfig((base) => ({ ...base, [key]: nextValue }));
  };

  const handleBindWorkspaceAccent = (accent: ThemeAccentId | 'default') => {
    if (!activeWorkspace) return;
    commitQuickConfig((base) => ({
      ...base,
      workspaceAccents: applyWorkspaceAccentBinding(
        base.workspaceAccents,
        activeWorkspace,
        accent,
        workspaces
      ),
    }));
  };

  const handleRemoveWorkspaceAccent = (wsKey: string) => {
    const removeFromAccents = buildRemoveWorkspaceAccentUpdater(
      wsKey,
      config.workspaceAccents,
      workspaces
    );
    commitQuickConfig((base) => ({
      ...base,
      workspaceAccents: removeFromAccents(base.workspaceAccents),
    }));
  };

  const handleResetDefaults = async () => {
    if (saving || cssConfirming) return;
    const ok = await commitConfig(cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), '已恢复默认外观');
    if (ok) {
      setCssDraft('');
      setResetConfirmOpen(false);
    }
  };

  // --- Layer 2 handlers ---
  const handleCopyPack = () => {
    const json = serializeAppearanceThemePack(config);
    void copyText(json).then((ok) => {
      if (!ok) {
        setAlertNotice({ kind: 'error', text: '复制失败，请尝试下载 JSON 文件' });
        return;
      }
      setCopiedPack(true);
      flashHeaderStatus('已复制主题包');
      window.setTimeout(() => setCopiedPack(false), 1600);
    });
  };

  const handleDownloadPack = () => {
    const json = serializeAppearanceThemePack(config);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agy-webui-theme-${config.preset}-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    flashHeaderStatus('已导出 JSON');
  };

  const handleUploadPackFile = async (file: File) => {
    if (file.size > MAX_APPEARANCE_IMPORT_RAW_BYTES) {
      setAlertNotice({
        kind: 'error',
        text: `文件超过 ${Math.round(MAX_APPEARANCE_IMPORT_RAW_BYTES / 1024)} KB 上限`,
      });
      return;
    }
    try {
      setPackText(await file.text());
      setAlertNotice(null);
    } catch {
      setAlertNotice({ kind: 'error', text: '读取 JSON 文件失败' });
    }
  };

  const handleApplyThemePack = async () => {
    if (saving || cssConfirming) return;
    const parsed = parseAppearanceThemePack(packText);
    if (!parsed.ok) {
      setAlertNotice({ kind: 'error', text: parsed.error });
      return;
    }
    // If imported theme pack enables non-empty custom CSS, run it through the 10s safe rollback preview!
    if (parsed.config.customCssEnabled && parsed.config.customCss.trim()) {
      const started = onStartCustomCssPreview(
        parsed.config,
        parsed.name ? `已导入并应用主题包「${parsed.name}」` : '已导入并应用主题包',
        { replaceAll: true }
      );
      if (started) onClose();
      return;
    }
    const ok = await commitConfig(
      parsed.config,
      parsed.name ? `已应用「${parsed.name}」` : '已应用主题包'
    );
    if (ok) {
      setPackText('');
    }
  };

  const handleClearCustomTokens = () => {
    commitQuickConfig((base) => ({ ...base, customTokens: {} }));
  };

  // --- Layer 3 Custom CSS handlers ---
  const handleUploadCssFile = async (file: File) => {
    if (file.size > MAX_CUSTOM_CSS_BYTES) {
      setAlertNotice({
        kind: 'error',
        text: `CSS 文件超过 ${Math.round(MAX_CUSTOM_CSS_BYTES / 1024)} KB 限制`,
      });
      return;
    }
    try {
      setCssDraft(await file.text());
      setAlertNotice(null);
    } catch {
      setAlertNotice({ kind: 'error', text: '读取 CSS 文件失败' });
    }
  };

  const handlePreviewAndApplyCss = () => {
    if (saving || cssConfirming) return;
    const check = validateCustomCssSecurity(cssDraft);
    if (!check.ok) {
      setAlertNotice({ kind: 'error', text: check.error });
      return;
    }
    if (!check.normalizedCss.trim()) {
      void commitConfig(
        (base) => ({ ...base, customCss: '', customCssEnabled: false }),
        '已清空自定义 CSS',
        undefined,
        { endCssPreview: true }
      );
      return;
    }
    const next = cloneAppearanceConfig(config);
    next.customCss = check.normalizedCss;
    next.customCssEnabled = true;
    const started = onStartCustomCssPreview(next, '已保存并启用自定义 CSS', { replaceAll: false });
    if (started) onClose();
  };

  const handleDisableCustomCss = () => {
    if (saving || cssConfirming) return;
    commitQuickConfig((base) => ({ ...base, customCssEnabled: false }), undefined, { endCssPreview: true });
  };

  const hasCustomTokens =
    Boolean(config.customTokens.radius || config.customTokens.fontSans || config.customTokens.fontMono) ||
    Boolean(config.customTokens.light && Object.keys(config.customTokens.light).length > 0) ||
    Boolean(config.customTokens.dark && Object.keys(config.customTokens.dark).length > 0);
  const currentWsBindingKey = activeWorkspace
    ? resolveWorkspaceAccentBindingKey(config.workspaceAccents, activeWorkspace, workspaces)
    : null;
  const currentWsAccent = currentWsBindingKey ? config.workspaceAccents[currentWsBindingKey] : undefined;
  const activeWsDisplay = activeWorkspace
    ? formatWorkspaceAccentDisplay(activeWorkspace, workspaces)
    : null;
  const workspaceAccentEntries = Object.entries(config.workspaceAccents);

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
        aria-label="外观与主题工作台"
        onClick={(e) => e.stopPropagation()}
        className="agy-modal-in flex h-[min(760px,85dvh)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex min-w-0 flex-nowrap items-center gap-2">
            <Palette className="h-4 w-4 shrink-0 text-indigo-500" />
            <h2 className="shrink-0 whitespace-nowrap text-sm font-semibold text-slate-900 dark:text-slate-100">
              外观与主题工作台
            </h2>
            <span
              className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium ${
                safeMode
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : synced
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {safeMode ? '安全模式' : synced ? '跨端同步' : '本地缓存'}
            </span>
            {headerStatus && (
              <span className="inline-flex min-w-0 items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-3 w-3 shrink-0" />
                <span className="truncate">{headerStatus}</span>
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            aria-label="关闭外观弹窗"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-200 bg-slate-50/70 px-4 py-2 dark:border-slate-800 dark:bg-slate-950/40">
          {[
            { id: 'presets' as const, label: '预设与排版', icon: Sparkles },
            { id: 'pack' as const, label: '主题包 JSON', icon: FileJson },
            { id: 'css' as const, label: '自定义 CSS', icon: Code2 },
          ].map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setTab(id);
                setAlertNotice(null);
                if (bodyScrollRef.current) bodyScrollRef.current.scrollTop = 0;
              }}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                tab === id
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
              {id === 'css' && config.customCssEnabled && (
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              )}
            </button>
          ))}
        </div>

        {/* Body */}
        <div
          ref={bodyScrollRef}
          style={{ scrollbarGutter: 'stable' }}
          className="min-h-0 flex-1 overflow-y-auto p-4"
        >
          <div className={`flex min-h-full flex-col ${tab === 'presets' ? 'gap-4' : 'gap-3'}`}>
          {safeMode && (
            <div className="flex shrink-0 items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                当前 URL 启用了外观安全模式（<code>?safe-theme=1</code>），已暂时跳过自定义 Token 与 CSS。你可以先停用或清空异常 CSS 后再移除 URL 参数。
              </span>
            </div>
          )}

          {tab === 'presets' && (
            <div className="space-y-4">
              {/* Color Mode (device-local) */}
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-100">明暗模式</h3>
                  <span className="text-[11px] text-slate-400">仅本机生效</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-slate-100 p-1 dark:bg-slate-950/70">
                  {[
                    { value: 'system' as ColorModePreference, label: '跟随系统', icon: Monitor },
                    { value: 'light' as ColorModePreference, label: '浅色', icon: Sun },
                    { value: 'dark' as ColorModePreference, label: '深色', icon: Moon },
                  ].map(({ value, label, icon: Icon }) => {
                    const active = localPrefs.colorMode === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        onClick={(e) =>
                          onUpdateLocalPrefs({ colorMode: value }, { x: e.clientX, y: e.clientY })
                        }
                        className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition ${
                          active
                            ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-indigo-300'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* 5 Visual Personas */}
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-100">视觉风格</h3>
                  <span className="text-[11px] text-slate-400">跨端同步</span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {THEME_PRESETS.map((preset) => {
                    const active = config.preset === preset.id;
                    const swatch = effectiveDark ? preset.darkSwatch : preset.lightSwatch;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={(e) => handleSelectPreset(preset.id, e)}
                        className={`flex flex-col items-start gap-1.5 rounded-xl border p-2.5 text-left transition ${
                          active
                            ? 'border-indigo-500 bg-indigo-500/10 ring-1 ring-indigo-500/30'
                            : 'border-slate-200 bg-slate-50/70 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/50 dark:hover:border-slate-700'
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <div className="flex items-center gap-1">
                            {swatch.map((hex, i) => (
                              <span
                                key={i}
                                style={{ backgroundColor: hex }}
                                className="h-3.5 w-3.5 rounded-full border border-slate-400/40"
                              />
                            ))}
                          </div>
                          {active && <Check className="h-3.5 w-3.5 text-indigo-500" />}
                        </div>
                        <div>
                          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {preset.label}
                          </div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">
                            {preset.tagline}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* 6 Accent Colors */}
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-100">全局强调色</h3>
                  <span className="text-[11px] text-slate-400">跨端同步</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {THEME_ACCENTS.map((item) => {
                    const active = config.accent === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={(e) => handleSelectAccent(item.id, e)}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                          active
                            ? 'border-indigo-500 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-950/60 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <span
                          style={{ backgroundColor: item.swatch }}
                          className="h-3 w-3 rounded-full ring-1 ring-black/15 dark:ring-white/25"
                        />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Typography, Width & Chat Layout */}
              <section className="grid gap-3 rounded-xl border border-slate-200/90 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/40 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    字号（本机）
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    {[
                      { v: 'compact' as AppearanceFontSize, l: '紧凑' },
                      { v: 'normal' as AppearanceFontSize, l: '标准' },
                      { v: 'large' as AppearanceFontSize, l: '大字' },
                    ].map(({ v, l }) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => onUpdateLocalPrefs({ fontSize: v })}
                        className={`rounded-lg py-1 text-[11px] font-medium transition ${
                          localPrefs.fontSize === v
                            ? 'bg-indigo-600 text-white'
                            : 'bg-white text-slate-600 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        {l}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    阅读宽度（本机）
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {[
                      { v: 'standard' as AppearanceContentWidth, l: '标准' },
                      { v: 'wide' as AppearanceContentWidth, l: '宽屏' },
                    ].map(({ v, l }) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => onUpdateLocalPrefs({ contentWidth: v })}
                        className={`rounded-lg py-1 text-[11px] font-medium transition ${
                          localPrefs.contentWidth === v
                            ? 'bg-indigo-600 text-white'
                            : 'bg-white text-slate-600 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        {l}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    对话样式（同步）
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {[
                      { v: 'bubble' as AppearanceChatLayout, l: '气泡' },
                      { v: 'stream' as AppearanceChatLayout, l: '文档流' },
                    ].map(({ v, l }) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => handleSelectChatLayout(v)}
                        className={`rounded-lg py-1 text-[11px] font-medium transition ${
                          config.chatLayout === v
                            ? 'bg-indigo-600 text-white'
                            : 'bg-white text-slate-600 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        {l}
                      </button>
                    ))}
                  </div>
                </div>
              </section>

              {/* Micro-interaction toggles */}
              <section className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => handleToggleFlag('ambientGlow')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-left transition hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/50"
                >
                  <div>
                    <div className="text-xs font-medium text-slate-800 dark:text-slate-100">
                      运行态微光氛围
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      执行中/待审批时输入框呼吸微光
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      config.ambientGlow
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                    }`}
                  >
                    {config.ambientGlow ? '开启' : '关闭'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => handleToggleFlag('viewTransition')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-left transition hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/50"
                >
                  <div>
                    <div className="text-xs font-medium text-slate-800 dark:text-slate-100">
                      水波纹切肤转场
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      切换明暗或配色时圆形扩散动画
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      config.viewTransition
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                    }`}
                  >
                    {config.viewTransition ? '开启' : '关闭'}
                  </span>
                </button>
              </section>

              {/* Workspace Switch Motion Presets & Custom Duration (Device-local) */}
              <section className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-950/40">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                      切换动效
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      切换工作空间、历史会话与新建会话时的画布过渡样式
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-slate-400">仅本机生效</span>
                    <button
                      type="button"
                      onClick={() => triggerWsTransitionPreview()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 transition hover:border-indigo-400/60 hover:text-indigo-600 active:scale-[0.98] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:text-indigo-300"
                    >
                      <Play className="h-3 w-3" />
                      试播
                    </button>
                  </div>
                </div>

                {/* 6 preset cards */}
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {WORKSPACE_TRANSITION_PRESETS.map((preset) => {
                    const active = localPrefs.workspaceTransitionStyle === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          onUpdateLocalPrefs({ workspaceTransitionStyle: preset.id });
                          triggerWsTransitionPreview(preset.id, localPrefs.workspaceTransitionDurationMs);
                        }}
                        className={`rounded-lg border px-2.5 py-2 text-left transition ${
                          active
                            ? 'border-indigo-500 bg-indigo-500/10 ring-1 ring-indigo-500/25 dark:border-indigo-400 dark:bg-indigo-500/15'
                            : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900/80 dark:hover:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[11px] font-semibold text-slate-800 dark:text-slate-100">
                            {preset.label}
                          </span>
                          {active && <Check className="h-3 w-3 shrink-0 text-indigo-600 dark:text-indigo-400" />}
                        </div>
                        <div className="mt-0.5 line-clamp-1 text-[10px] text-slate-500 dark:text-slate-400">
                          {preset.description}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Duration slider + quick speed chips */}
                <div className="space-y-1.5 rounded-lg border border-slate-200/80 bg-white/80 px-2.5 py-2 dark:border-slate-800/80 dark:bg-slate-900/60">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                      <span className="font-medium">动效时长</span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-indigo-600 dark:bg-slate-800 dark:text-indigo-300">
                        {localPrefs.workspaceTransitionStyle === 'none'
                          ? '已关闭'
                          : `${localPrefs.workspaceTransitionDurationMs}ms`}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      {WORKSPACE_TRANSITION_DURATION_PRESETS.map((chip) => {
                        const active =
                          localPrefs.workspaceTransitionStyle !== 'none' &&
                          localPrefs.workspaceTransitionDurationMs === chip.ms;
                        return (
                          <button
                            key={chip.ms}
                            type="button"
                            disabled={localPrefs.workspaceTransitionStyle === 'none'}
                            onClick={() => {
                              onUpdateLocalPrefs({ workspaceTransitionDurationMs: chip.ms });
                              triggerWsTransitionPreview(localPrefs.workspaceTransitionStyle, chip.ms);
                            }}
                            className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                              active
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-100 text-slate-600 hover:bg-slate-200/80 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                            }`}
                          >
                            {chip.label} {chip.ms}ms
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[10px] text-slate-400">{MIN_WORKSPACE_TRANSITION_MS}ms</span>
                    <input
                      type="range"
                      min={MIN_WORKSPACE_TRANSITION_MS}
                      max={MAX_WORKSPACE_TRANSITION_MS}
                      step={WORKSPACE_TRANSITION_STEP_MS}
                      disabled={localPrefs.workspaceTransitionStyle === 'none'}
                      value={localPrefs.workspaceTransitionDurationMs}
                      onChange={(e) => {
                        const nextMs = clampWorkspaceTransitionDurationMs(Number(e.target.value));
                        onUpdateLocalPrefs({ workspaceTransitionDurationMs: nextMs });
                      }}
                      onPointerUp={() => triggerWsTransitionPreview()}
                      onKeyUp={() => triggerWsTransitionPreview()}
                      aria-label="切换动效时长（毫秒）"
                      className="h-1.5 flex-1 cursor-pointer accent-indigo-600 disabled:cursor-not-allowed disabled:opacity-40"
                    />
                    <span className="font-mono text-[10px] text-slate-400">{MAX_WORKSPACE_TRANSITION_MS}ms</span>
                  </div>
                </div>

                {/* Live Mini Preview Stage */}
                {(() => {
                  const samples = [
                    { name: 'agy-webui', swatch: '#4f46e5', subtitle: '最近会话 · 4 条' },
                    { name: 'ai-test', swatch: '#d97706', subtitle: '最近会话 · 2 条' },
                  ] as const;
                  const currSample = samples[wsPreview.step];
                  const prevSample = samples[wsPreview.step === 0 ? 1 : 0];
                  const pStyle = wsPreview.style;
                  const pDur = wsPreview.durationMs;
                  const animatePreview = wsPreview.playing && !prefersReducedMotion && pStyle !== 'none';
                  const enterAnim =
                    !animatePreview
                      ? undefined
                      : pStyle === 'zoom'
                        ? `agy-stage-in ${pDur}ms cubic-bezier(0.16, 1, 0.3, 1) ${Math.round(pDur * 0.1)}ms both`
                        : pStyle === 'slide'
                          ? `${wsPreview.step === 1 ? 'agy-slide-in-right' : 'agy-slide-in-left'} ${pDur}ms cubic-bezier(0.16, 1, 0.3, 1) both`
                          : pStyle === 'curtain'
                            ? `agy-curtain-in ${pDur}ms cubic-bezier(0.16, 1, 0.3, 1) ${Math.round(pDur * 0.14)}ms both`
                            : pStyle === 'fade'
                              ? `agy-fade-in ${pDur}ms ease-out both`
                              : `agy-fade-in ${Math.round(pDur * 0.85)}ms ease-out both`;
                  const exitAnim =
                    !animatePreview
                      ? undefined
                      : pStyle === 'zoom'
                        ? `agy-stage-out ${Math.round(pDur * 0.72)}ms cubic-bezier(0.4, 0, 1, 1) both`
                        : pStyle === 'slide'
                          ? `${wsPreview.step === 1 ? 'agy-slide-out-left' : 'agy-slide-out-right'} ${Math.round(pDur * 0.78)}ms cubic-bezier(0.4, 0, 1, 1) both`
                          : pStyle === 'curtain'
                            ? `agy-curtain-out ${Math.round(pDur * 0.7)}ms cubic-bezier(0.4, 0, 1, 1) both`
                            : `agy-fade-out ${Math.round(pDur * 0.78)}ms ease-out both`;

                  return (
                    <div
                      className="agy-ws-preview-stage relative h-[68px] overflow-hidden rounded-lg border border-slate-200/90 bg-white dark:border-slate-800 dark:bg-slate-950/90"
                      aria-label="切换动效实时预览区"
                    >
                      {animatePreview && (
                        <div
                          key={`exit-${wsPreview.seq}`}
                          style={{ animation: exitAnim }}
                          className="pointer-events-none absolute inset-0 flex items-center justify-between px-3"
                        >
                          <div className="flex items-center gap-2.5">
                            <span
                              className="flex h-7 w-7 items-center justify-center rounded-lg text-[11px] font-bold"
                              style={{
                                color: prevSample.swatch,
                                backgroundColor: `${prevSample.swatch}1f`,
                              }}
                            >
                              W
                            </span>
                            <div>
                              <div className="font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                                工作空间：{prevSample.name}
                              </div>
                              <div className="text-[10px] text-slate-400">{prevSample.subtitle}</div>
                            </div>
                          </div>
                          <span
                            className="rounded-md px-2 py-1 text-[10px] font-medium text-white"
                            style={{ backgroundColor: prevSample.swatch }}
                          >
                            开始对话
                          </span>
                        </div>
                      )}

                      <div
                        key={`enter-${wsPreview.seq}`}
                        style={{ animation: enterAnim }}
                        className="absolute inset-0 flex items-center justify-between px-3"
                      >
                        <div className="flex items-center gap-2.5">
                          <span
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-[11px] font-bold"
                            style={{
                              color: currSample.swatch,
                              backgroundColor: `${currSample.swatch}1f`,
                            }}
                          >
                            W
                          </span>
                          <div>
                            <div className="font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                              工作空间：{currSample.name}
                            </div>
                            <div className="text-[10px] text-slate-400">{currSample.subtitle}</div>
                          </div>
                        </div>
                        <span
                          className="rounded-md px-2 py-1 text-[10px] font-medium text-white"
                          style={{ backgroundColor: currSample.swatch }}
                        >
                          开始对话
                        </span>
                      </div>

                      {animatePreview && pStyle === 'curtain' && (
                        <div
                          key={`sweep-${wsPreview.seq}`}
                          aria-hidden="true"
                          data-vt-captured="false"
                          className="agy-ws-curtain-sweep"
                          style={
                            {
                              '--agy-ws-sweep-color': currSample.swatch,
                              '--agy-ws-duration': `${pDur}ms`,
                            } as React.CSSProperties
                          }
                        />
                      )}

                      {animatePreview && pStyle === 'ripple' && (
                        <div
                          key={`ripple-${wsPreview.seq}`}
                          aria-hidden="true"
                          style={
                            {
                              position: 'absolute',
                              left: '26px',
                              top: '50%',
                              width: '540px',
                              height: '540px',
                              borderRadius: '9999px',
                              pointerEvents: 'none',
                              background: `radial-gradient(circle, transparent 56%, ${currSample.swatch}3d 84%, ${currSample.swatch}7a 96%, transparent 100%)`,
                              animation: `agy-ripple-ring ${pDur}ms cubic-bezier(0.22, 1, 0.36, 1) both`,
                            } as React.CSSProperties
                          }
                        />
                      )}
                    </div>
                  );
                })()}
              </section>

              {/* Workspace-specific accent bindings */}
              {activeWsDisplay && (
                <section className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-950/40">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                      工作区专属色标 ·{' '}
                      <span
                        title={activeWsDisplay.title}
                        className="font-mono text-indigo-600 dark:text-indigo-400"
                      >
                        {activeWsDisplay.label}
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-400">切到该仓库时自动切换强调色</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleBindWorkspaceAccent('default')}
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                        !currentWsAccent
                          ? 'border-indigo-500 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                      }`}
                    >
                      跟随全局
                    </button>
                    {THEME_ACCENTS.map((item) => {
                      const active = currentWsAccent === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => handleBindWorkspaceAccent(item.id)}
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                            active
                              ? 'border-indigo-500 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          <span
                            style={{ backgroundColor: item.swatch }}
                            className="h-2.5 w-2.5 rounded-full"
                          />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                  {workspaceAccentEntries.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {workspaceAccentEntries.map(([wsKey, acc]) => {
                        const meta = THEME_ACCENTS.find((a) => a.id === acc);
                        const display = formatWorkspaceAccentDisplay(wsKey, workspaces);
                        return (
                          <span
                            key={wsKey}
                            title={display.title}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[10px] text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                          >
                            <span
                              style={{ backgroundColor: meta?.swatch || '#4f46e5' }}
                              className="h-2 w-2 rounded-full"
                            />
                            <span className="max-w-36 truncate font-mono">{display.label}</span>
                            <button
                              type="button"
                              onClick={() => handleRemoveWorkspaceAccent(wsKey)}
                              className="ml-0.5 text-slate-400 hover:text-rose-500"
                              aria-label={`移除 ${display.label} 专属色标`}
                            >
                              <X className="h-2.5 w-2.5" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* Reset row */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
                <div className="text-[11px] text-slate-400">
                  {hasCustomTokens ? '当前已应用主题包 Token 覆盖' : '重置将恢复默认视觉与自定义样式'}
                </div>
                {resetConfirmOpen ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={saving || cssConfirming}
                      onClick={() => void handleResetDefaults()}
                      className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                    >
                      {saving && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>确认重置</span>
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => setResetConfirmOpen(false)}
                      className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-600 dark:border-slate-700 dark:text-slate-300"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={saving || cssConfirming}
                    onClick={() => setResetConfirmOpen(true)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>恢复默认外观</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {tab === 'pack' && (
            <>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-slate-600 dark:text-slate-300">
                  可导出当前外观配置，或粘贴/上传标准 JSON 主题包（可直接让 AI 按示例格式生成配色）。
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleCopyPack}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    {copiedPack ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedPack ? '已复制' : '复制当前 JSON'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadPack}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>下载 JSON</span>
                  </button>
                  <input
                    ref={packFileInputRef}
                    type="file"
                    accept=".json,application/json"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUploadPackFile(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => packFileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>上传 JSON</span>
                  </button>
                </div>
              </div>

              <textarea
                key="pack-editor"
                spellCheck={false}
                value={packText}
                onChange={(e) => setPackText(e.target.value)}
                placeholder="在此粘贴主题包 JSON，或点击下方「填入示例模板」查看结构..."
                className="agy-code-scroll min-h-[240px] w-full flex-1 resize-none rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-800 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              />

              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setPackText(SAMPLE_THEME_PACK_JSON);
                      setAlertNotice(null);
                    }}
                    className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                  >
                    填入示例模板（Gruvbox）
                  </button>
                  {hasCustomTokens && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleClearCustomTokens}
                      className="text-xs text-rose-600 hover:underline dark:text-rose-400"
                    >
                      清除当前 Token 覆盖
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  disabled={saving || cssConfirming || !packText.trim()}
                  onClick={() => void handleApplyThemePack()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-40"
                >
                  {(saving || cssConfirming) && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{cssConfirming ? '等待样式确认完成...' : '校验并应用主题包'}</span>
                </button>
              </div>
            </>
          )}

          {tab === 'css' && (
            <>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-950/40">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-500" />
                  <span className="text-slate-700 dark:text-slate-200">
                    仅允许纯 CSS（禁止 <code>@import</code> 与外链 <code>url()</code>）；应用后享 <strong>10 秒自动回滚保护</strong>，随时可用 <code>?safe-theme=1</code> 恢复。
                  </span>
                </div>
                {config.customCssEnabled && (
                  <button
                    type="button"
                    disabled={saving || cssConfirming}
                    onClick={handleDisableCustomCss}
                    className="shrink-0 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
                  >
                    暂停自定义 CSS
                  </button>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  大小：{(cssDraftBytes / 1024).toFixed(1)} / {Math.round(MAX_CUSTOM_CSS_BYTES / 1024)} KB
                  {!cssDraftCheck.ok && (
                    <span className="ml-2 text-rose-600 dark:text-rose-400">· {cssDraftCheck.error}</span>
                  )}
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    ref={cssFileInputRef}
                    type="file"
                    accept=".css,text/css,text/plain"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUploadCssFile(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => cssFileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Upload className="h-3 w-3" />
                    <span>上传 .css 文件</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving || !cssDraft}
                    onClick={() => setCssDraft('')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-rose-600 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>清空</span>
                  </button>
                </div>
              </div>

              <textarea
                key="css-editor"
                spellCheck={false}
                value={cssDraft}
                onChange={(e) => setCssDraft(e.target.value)}
                placeholder={'/* 示例：仅在 Agent 运行时改变顶栏底边颜色 */\nhtml[data-agent-running="true"] .agy-topbar {\n  border-bottom-color: var(--agy-accent);\n}'}
                className="agy-code-scroll min-h-[180px] w-full flex-1 resize-none rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-800 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              />

              {/* Collapsible CSS Hooks Reference */}
              <div className="shrink-0 rounded-xl border border-slate-200 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-950/40">
                <div className="flex items-center justify-between px-3 py-2">
                  <button
                    type="button"
                    onClick={() => setHooksRefOpen((v) => !v)}
                    className="flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-indigo-600 dark:text-slate-200 dark:hover:text-indigo-300"
                  >
                    {hooksRefOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    <span>可用 CSS 变量、状态属性与类名速查</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void copyText(APPEARANCE_CSS_HOOKS_REFERENCE).then((ok) => {
                        if (ok) {
                          setCopiedHooks(true);
                          window.setTimeout(() => setCopiedHooks(false), 1500);
                        }
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                  >
                    {copiedHooks ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedHooks ? '已复制' : '复制速查'}</span>
                  </button>
                </div>
                {hooksRefOpen && (
                  <pre className="agy-code-scroll max-h-44 overflow-auto border-t border-slate-200 px-3 py-2 font-mono text-[10.5px] leading-relaxed text-slate-600 dark:border-slate-800 dark:text-slate-300">
                    {APPEARANCE_CSS_HOOKS_REFERENCE}
                  </pre>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={saving || cssConfirming || !cssDraftCheck.ok}
                  onClick={handlePreviewAndApplyCss}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-40"
                >
                  {(saving || cssConfirming) && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {cssConfirming
                      ? '等待样式确认完成...'
                      : cssDraft.trim()
                        ? '预览并应用（10 秒安全确认）'
                        : '保存清空'}
                  </span>
                </button>
              </div>
            </>
          )}
          </div>
        </div>

        {/* Non-jumping footer error/warning bar (only shown on actual errors/warnings, never pushes cards above) */}
        {alertNotice && (
          <div
            className={`flex shrink-0 items-start justify-between gap-2 border-t px-4 py-2 text-xs ${
              alertNotice.kind === 'error'
                ? 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
            }`}
          >
            <span className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{alertNotice.text}</span>
            </span>
            <button
              type="button"
              onClick={() => setAlertNotice(null)}
              className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
              aria-label="关闭提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
