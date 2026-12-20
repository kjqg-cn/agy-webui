import type { CompactionInfo, QuotaBucket, UsageSummary } from '@shared/protocol';

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    if (n % 1_048_576 === 0) return `${n / 1_048_576}M`;
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

export function formatRelativeTime(iso: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatFullLocalTime(iso: string | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatMessageTime(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date(nowMs);
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return hms;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
}

export function formatDuration(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return '<1s';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return `${totalMin}m ${pad2(sec)}s`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return `${hours}h ${pad2(min)}m ${pad2(sec)}s`;
}

export function formatLiveDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return '0s';
  return formatDuration(ms);
}

export function formatResetCountdown(resetIso: string | undefined, nowMs = Date.now()): string {
  if (!resetIso || resetIso.startsWith('1970-')) return '未消耗';
  const target = Date.parse(resetIso);
  if (!Number.isFinite(target)) return '';
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec === 0) return '即将刷新';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h 后刷新`;
  if (hours > 0) return `${hours}h ${mins}m 后刷新`;
  return `${Math.max(1, mins)}m 后刷新`;
}

export interface DisplayUsageState {
  usage: UsageSummary | null;
  /** True when at least one 5H/7D bucket crossed its resetTime and was locally restored to 100% for display. */
  hasLocalReset: boolean;
  /** Earliest future bucket reset timestamp in epoch ms (null if none), for zero-polling boundary updates. */
  nextResetAtMs: number | null;
}

const MAX_BROWSER_TIMEOUT_MS = 2_147_483_647;

/**
 * Computes the one-shot setTimeout delay (ms) to wake up right after an absolute `nextResetAtMs` timestamp.
 * Using an absolute deadline instead of a render-time relative delay guarantees delayed snapshots never
 * accumulate elapsed wait time onto the scheduled timer (R30-01).
 */
export function computeNextQuotaTimerDelayMs(
  nextResetAtMs: number | null,
  nowMs = Date.now(),
  bufferMs = 250
): number | null {
  if (nextResetAtMs === null || !Number.isFinite(nextResetAtMs)) return null;
  const remainingMs = nextResetAtMs - nowMs;
  if (remainingMs <= 0) return 0;
  return Math.min(remainingMs + bufferMs, MAX_BROWSER_TIMEOUT_MS);
}

function resolveQuotaBucketForDisplay(
  bucket: QuotaBucket | undefined,
  nowMs: number,
  tracker: { hasLocalReset: boolean; earliestResetAtMs: number | null }
): QuotaBucket | undefined {
  if (!bucket) return undefined;
  if (!bucket.resetTime || bucket.resetTime.startsWith('1970-')) return bucket;
  const resetMs = Date.parse(bucket.resetTime);
  if (!Number.isFinite(resetMs)) return bucket;
  if (nowMs >= resetMs) {
    tracker.hasLocalReset = true;
    return {
      ...bucket,
      remainingFraction: 1,
      remainingPercent: 100,
      resetTime: '',
    };
  }
  if (tracker.earliestResetAtMs === null || resetMs < tracker.earliestResetAtMs) {
    tracker.earliestResetAtMs = resetMs;
  }
  return bucket;
}

/**
 * Computes display-only quota state without mutating cached server UsageSummary.
 * When a 5H or 7D bucket's `resetTime` has already elapsed and no fresher cache has arrived,
 * restores that bucket's displayed remaining quota to 100% and clears its stale `resetTime`.
 */
export function resolveDisplayUsage(
  usage: UsageSummary | null,
  nowMs = Date.now()
): DisplayUsageState {
  if (!usage) {
    return { usage: null, hasLocalReset: false, nextResetAtMs: null };
  }
  const tracker: { hasLocalReset: boolean; earliestResetAtMs: number | null } = {
    hasLocalReset: false,
    earliestResetAtMs: null,
  };
  const groups = usage.groups.map((g) => ({
    ...g,
    buckets: g.buckets.map((b) => resolveQuotaBucketForDisplay(b, nowMs, tracker)!),
  }));
  const gemini5h = resolveQuotaBucketForDisplay(usage.gemini5h, nowMs, tracker);
  const geminiWeekly = resolveQuotaBucketForDisplay(usage.geminiWeekly, nowMs, tracker);
  const thirdParty5h = resolveQuotaBucketForDisplay(usage.thirdParty5h, nowMs, tracker);
  const thirdPartyWeekly = resolveQuotaBucketForDisplay(usage.thirdPartyWeekly, nowMs, tracker);

  if (!tracker.hasLocalReset) {
    return { usage, hasLocalReset: false, nextResetAtMs: tracker.earliestResetAtMs };
  }
  return {
    usage: {
      ...usage,
      groups,
      gemini5h,
      geminiWeekly,
      thirdParty5h,
      thirdPartyWeekly,
    },
    hasLocalReset: true,
    nextResetAtMs: tracker.earliestResetAtMs,
  };
}

export function quotaColorClass(remainingPercent: number): string {
  if (remainingPercent <= 15) return 'text-rose-400';
  if (remainingPercent <= 35) return 'text-amber-400';
  return 'text-emerald-400';
}

export function quotaBarClass(remainingPercent: number): string {
  if (remainingPercent <= 15) return 'bg-rose-500';
  if (remainingPercent <= 35) return 'bg-amber-500';
  return 'bg-emerald-500';
}

export function contextBarClass(usedPercent: number): string {
  if (usedPercent >= 85) return 'bg-rose-500';
  if (usedPercent >= 65) return 'bg-amber-500';
  return 'bg-sky-500';
}

export type NotificationVolume = 'mute' | 'low' | 'medium' | 'high';
export type NotificationChimeKind = 'permission' | 'done';

export const NOTIFICATION_VOLUME_STORAGE_KEY = 'agy_webui_sound_volume';
export const LEGACY_SOUND_STORAGE_KEY = 'agy_webui_sound';
export const DESKTOP_NOTIFICATION_STORAGE_KEY = 'agy_webui_desktop_notifications';
export const DEFAULT_NOTIFICATION_VOLUME: NotificationVolume = 'medium';

export function parseDesktopNotificationEnabled(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return true;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '0' || normalized === 'false' || normalized === 'off') return false;
  return true;
}

export function readStoredDesktopNotificationEnabled(
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return true;
    return parseDesktopNotificationEnabled(store.getItem(DESKTOP_NOTIFICATION_STORAGE_KEY));
  } catch {
    return true;
  }
}

export function writeStoredDesktopNotificationEnabled(
  enabled: boolean,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return;
    store.setItem(DESKTOP_NOTIFICATION_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore private-browsing / quota storage errors
  }
}

const NOTIFICATION_VOLUME_GAINS: Record<NotificationVolume, number> = {
  mute: 0,
  low: 0.16,
  medium: 0.36,
  high: 0.65,
};

export function notificationVolumeToGain(volume: NotificationVolume): number {
  return NOTIFICATION_VOLUME_GAINS[volume] ?? NOTIFICATION_VOLUME_GAINS[DEFAULT_NOTIFICATION_VOLUME];
}

export function parseNotificationVolume(
  raw: string | null | undefined,
  legacyRaw?: string | null
): NotificationVolume {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (normalized === 'mute' || normalized === 'low' || normalized === 'medium' || normalized === 'high') {
    return normalized;
  }
  if (legacyRaw === '0') return 'mute';
  if (legacyRaw === '1') return DEFAULT_NOTIFICATION_VOLUME;
  return DEFAULT_NOTIFICATION_VOLUME;
}

export function readStoredNotificationVolume(
  storage?: Pick<Storage, 'getItem'> | null
): NotificationVolume {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return DEFAULT_NOTIFICATION_VOLUME;
    return parseNotificationVolume(
      store.getItem(NOTIFICATION_VOLUME_STORAGE_KEY),
      store.getItem(LEGACY_SOUND_STORAGE_KEY)
    );
  } catch {
    return DEFAULT_NOTIFICATION_VOLUME;
  }
}

export function writeStoredNotificationVolume(
  volume: NotificationVolume,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return;
    store.setItem(NOTIFICATION_VOLUME_STORAGE_KEY, volume);
  } catch {
    // Ignore private-browsing / quota storage errors
  }
}

let sharedAudioCtx: AudioContext | null = null;
let sharedAudioOutput: AudioNode | null = null;
let lastChimePlayedAtMs = 0;

const AUDIO_COLD_START_IDLE_MS = 2_000;
const AUDIO_COLD_START_LEAD_IN_SEC = 0.26;
const AUDIO_WARM_LEAD_IN_SEC = 0.015;

function getAudioContextAndOutput(): { ctx: AudioContext; output: AudioNode; newlyCreated: boolean } | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  let newlyCreated = false;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx();
    sharedAudioOutput = null;
    newlyCreated = true;
  }
  if (!sharedAudioOutput) {
    if (typeof sharedAudioCtx.createDynamicsCompressor === 'function') {
      const compressor = sharedAudioCtx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-3, sharedAudioCtx.currentTime);
      compressor.knee.setValueAtTime(10, sharedAudioCtx.currentTime);
      compressor.ratio.setValueAtTime(6, sharedAudioCtx.currentTime);
      compressor.attack.setValueAtTime(0.003, sharedAudioCtx.currentTime);
      compressor.release.setValueAtTime(0.15, sharedAudioCtx.currentTime);
      compressor.connect(sharedAudioCtx.destination);
      sharedAudioOutput = compressor;
    } else {
      sharedAudioOutput = sharedAudioCtx.destination;
    }
  }
  return { ctx: sharedAudioCtx, output: sharedAudioOutput, newlyCreated };
}

interface ChimeNote {
  freq: number;
  offset: number;
  hold: number;
  duration: number;
}

const CHIME_PATTERNS: Record<NotificationChimeKind, readonly ChimeNote[]> = {
  done: [
    { freq: 523.25, offset: 0, hold: 0.055, duration: 0.22 },
    { freq: 783.99, offset: 0.16, hold: 0.07, duration: 0.32 },
  ],
  permission: [
    { freq: 587.33, offset: 0, hold: 0.045, duration: 0.17 },
    { freq: 880, offset: 0.14, hold: 0.045, duration: 0.17 },
    { freq: 1174.66, offset: 0.28, hold: 0.065, duration: 0.3 },
  ],
};

function warmUpAudioOutput(ctx: AudioContext, durationSec: number): void {
  if (typeof ctx.createBuffer !== 'function' || typeof ctx.createBufferSource !== 'function') return;
  try {
    const sampleCount = Math.max(1, Math.round(ctx.sampleRate * durationSec));
    const wakeBuffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    // Fill with an inaudible (~-68dBFS) 35Hz sine wave with smooth fade-in/out so Windows power-saving
    // sound cards, HDMI monitors, and Bluetooth codecs actually open their audio gate (all-zero buffers are ignored).
    if (typeof wakeBuffer.getChannelData === 'function') {
      const data = wakeBuffer.getChannelData(0);
      const fadeSamples = Math.min(Math.floor(sampleCount / 4), Math.round(ctx.sampleRate * 0.02));
      const amp = 0.0004;
      const twoPiFreq = 2 * Math.PI * 35;
      for (let i = 0; i < sampleCount; i++) {
        let env = 1;
        if (fadeSamples > 0) {
          if (i < fadeSamples) env = i / fadeSamples;
          else if (i > sampleCount - fadeSamples) env = (sampleCount - i) / fadeSamples;
        }
        data[i] = Math.sin((twoPiFreq * i) / ctx.sampleRate) * amp * env;
      }
    }
    const source = ctx.createBufferSource();
    source.buffer = wakeBuffer;
    source.connect(ctx.destination);
    source.onended = () => {
      source.disconnect();
    };
    source.start(ctx.currentTime);
  } catch {
    // Best-effort silent wake-up buffer
  }
}

function scheduleChimeNotes(
  ctx: AudioContext,
  output: AudioNode,
  kind: NotificationChimeKind,
  peakGain: number,
  coldStart: boolean
): void {
  const nowMs = Date.now();
  const isCold =
    coldStart || ctx.currentTime < 0.08 || nowMs - lastChimePlayedAtMs > AUDIO_COLD_START_IDLE_MS;
  const leadInSec = isCold ? AUDIO_COLD_START_LEAD_IN_SEC : AUDIO_WARM_LEAD_IN_SEC;
  if (isCold) {
    // Wake sleeping OS/Bluetooth audio hardware with an inaudible non-zero carrier so the first note is never clipped
    warmUpAudioOutput(ctx, leadInSec);
  }
  lastChimePlayedAtMs = nowMs;

  const baseTime = ctx.currentTime + leadInSec;
  const notes = CHIME_PATTERNS[kind];

  for (const note of notes) {
    const startAt = baseTime + note.offset;
    const attackAt = startAt + 0.01;
    const holdUntil = attackAt + note.hold;
    const endAt = startAt + note.duration;
    const stopAt = endAt + 0.025;

    // Layer a triangle fundamental with a subtle octave sine overtone for clear playback on phone speakers
    const mainOsc = ctx.createOscillator();
    const overtoneOsc = ctx.createOscillator();
    const mainGain = ctx.createGain();
    const overtoneGain = ctx.createGain();

    mainOsc.type = 'triangle';
    mainOsc.frequency.setValueAtTime(note.freq, startAt);

    overtoneOsc.type = 'sine';
    overtoneOsc.frequency.setValueAtTime(note.freq * 2, startAt);

    const mainPeak = Math.max(0.001, peakGain * 0.88);
    const overtonePeak = Math.max(0.001, peakGain * 0.24);

    // Attack -> Hold -> Exponential Release so the first note stays full and audible instead of decaying within ~20ms
    mainGain.gain.setValueAtTime(0.0001, startAt);
    mainGain.gain.linearRampToValueAtTime(mainPeak, attackAt);
    mainGain.gain.setValueAtTime(mainPeak, holdUntil);
    mainGain.gain.exponentialRampToValueAtTime(0.001, endAt);

    overtoneGain.gain.setValueAtTime(0.0001, startAt);
    overtoneGain.gain.linearRampToValueAtTime(overtonePeak, attackAt);
    overtoneGain.gain.setValueAtTime(overtonePeak, holdUntil);
    overtoneGain.gain.exponentialRampToValueAtTime(0.001, endAt);

    mainOsc.connect(mainGain);
    overtoneOsc.connect(overtoneGain);
    mainGain.connect(output);
    overtoneGain.connect(output);

    mainOsc.onended = () => {
      mainOsc.disconnect();
      mainGain.disconnect();
    };
    overtoneOsc.onended = () => {
      overtoneOsc.disconnect();
      overtoneGain.disconnect();
    };

    mainOsc.start(startAt);
    overtoneOsc.start(startAt);
    mainOsc.stop(stopAt);
    overtoneOsc.stop(stopAt);
  }
}

export function playNotificationChime(
  kind: NotificationChimeKind,
  volume: NotificationVolume = DEFAULT_NOTIFICATION_VOLUME
): void {
  const peakGain = notificationVolumeToGain(volume);
  if (peakGain <= 0) return;
  try {
    const audio = getAudioContextAndOutput();
    if (!audio) return;
    const { ctx, output, newlyCreated } = audio;
    if (ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          if (ctx.state === 'running') {
            scheduleChimeNotes(ctx, output, kind, peakGain, true);
          }
        })
        .catch(() => {});
      return;
    }
    if (ctx.state === 'running') {
      scheduleChimeNotes(ctx, output, kind, peakGain, newlyCreated);
    }
  } catch {
    // AudioContext may be blocked until first user gesture
  }
}

export function formatCompactionMetaParts(info: CompactionInfo, nowMs = Date.now()): string[] {
  const parts: string[] = [];
  if (typeof info.stepsSummarized === 'number' && info.stepsSummarized > 0) {
    parts.push(`已摘要 ${info.stepsSummarized} 步`);
  }
  const hasBefore = typeof info.beforeTokens === 'number' && info.beforeTokens > 0;
  const hasAfter = typeof info.afterTokens === 'number' && info.afterTokens > 0;
  const hasSummary = typeof info.summaryTokens === 'number' && info.summaryTokens > 0;
  if (hasBefore && hasAfter) {
    parts.push(
      `上下文 ${formatTokens(info.beforeTokens!)} → ${formatTokens(info.afterTokens!)}${
        hasSummary ? `（摘要 ${formatTokens(info.summaryTokens!)}）` : ''
      }`
    );
  } else if (hasBefore && hasSummary) {
    parts.push(`上下文 ${formatTokens(info.beforeTokens!)} → 摘要 ${formatTokens(info.summaryTokens!)}（下次发送后更新 CTX）`);
  } else if (hasBefore) {
    parts.push(`压缩前上下文 ${formatTokens(info.beforeTokens!)}（下次发送后更新 CTX）`);
  } else if (hasSummary) {
    parts.push(`摘要 ${formatTokens(info.summaryTokens!)}（下次发送后更新 CTX）`);
  }
  if (typeof info.durationMs === 'number' && Number.isFinite(info.durationMs) && info.durationMs >= 0) {
    parts.push(`耗时 ${formatDuration(info.durationMs)}`);
  }
  if (parts.length === 0) {
    const timeStr = formatMessageTime(info.timestamp, nowMs);
    if (timeStr) parts.push(timeStr);
  }
  return parts;
}

export function showBrowserNotification(title: string, body: string, onClick?: () => void): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const notification = new Notification(title, { body, icon: '/icon-192.png' });
    if (onClick) {
      notification.onclick = () => {
        try {
          window.focus();
        } catch {
          // ignore focus restrictions
        }
        notification.close();
        onClick();
      };
    }
  } catch {
    // Ignore on mobile browsers without SW notification support
  }
}
