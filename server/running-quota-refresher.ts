import type { UsageSummary } from '../shared/protocol.js';

export const DEFAULT_TURN_END_SETTLE_COOLDOWN_MS = 60_000;

export interface RunningQuotaRefresherDeps {
  /** Base periodic refresh interval in ms while tasks are running (typically `config.quotaCacheTtlMs`, default 5 min). */
  intervalMs: number;
  /** Shorter cooldown applied on `onTurnFinished` when the turn already had a mid-turn refresh (Option B, default 60s). */
  turnEndSettleCooldownMs?: number;
  /** Returns IDs of currently running trusted sessions. */
  getRunningSessionIds: () => string[];
  /** Returns true when at least one authorized WebSocket client is currently connected. */
  hasActiveClients: () => boolean;
  /** Returns true while CLI maintenance / update is active and CLI calls must be skipped. */
  isMaintenanceActive: () => boolean;
  /** Returns remaining ms until the next passive `/usage` refresh is eligible (0 if stale/eligible now). */
  getNextRefreshDelayMs: (opts?: { minCooldownMs?: number }) => number;
  /** Optional accessor for the latest cached usage so a manual refresh after turn end can satisfy a deferred settle. */
  getCachedUsage?: () => UsageSummary | null;
  /** Optional accessor returning the latest valid cached usage together with its fetch initiation timestamp (`startedAtMs`). */
  getCachedUsageSnapshot?: () => { usage: UsageSummary; startedAtMs: number } | null;
  /** Executes a passive `/usage` refresh (optionally with a shorter post-long-turn settle cooldown). */
  refreshUsage: (opts?: { minCooldownMs?: number }) => Promise<UsageSummary | null>;
  /** Broadcasts a valid updated UsageSummary to all authorized clients. */
  broadcastUsage: (usage: UsageSummary) => void;
}

/**
 * Periodically refreshes `/usage` while at least one session is actively running,
 * pausing CLI calls when idle or when no authorized client is watching, and coalescing
 * deferred post-long-turn final settles (Option B) via monotonic sequence tracking so
 * final consumption within the 60s cooldown or from a turn ending after an earlier settle
 * request started is never dropped.
 */
export class RunningQuotaRefresher {
  private readonly deps: RunningQuotaRefresherDeps;
  private readonly intervalMs: number;
  private readonly turnEndSettleCooldownMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private tickInFlight = false;
  private settleInFlight = false;
  private disposed = false;
  private skippedWhileNoClient = false;
  /** Monotonic sequence incremented on every long-turn completion needing a final settle. */
  private settleRequestedSeq = 0;
  /** Highest `settleRequestedSeq` already covered by a fetch started at/after that turn ended. */
  private settleCompletedSeq = 0;
  private pendingTurnEndAtMs = 0;
  /** Fallback watermark used only when `getCachedUsageSnapshot` (`startedAtMs`) is not provided. */
  private legacyPreFinishWatermarkMs = 0;
  private lastHandledUsageRef: UsageSummary | null = null;
  private readonly midTurnRefreshedSessions = new Set<string>();
  private readonly inFlightTickSessions = new Set<string>();

  constructor(deps: RunningQuotaRefresherDeps) {
    this.deps = deps;
    this.intervalMs = Math.max(10, deps.intervalMs);
    this.turnEndSettleCooldownMs = Math.max(
      10,
      deps.turnEndSettleCooldownMs ?? DEFAULT_TURN_END_SETTLE_COOLDOWN_MS
    );
  }

  private hasPendingSettle(): boolean {
    return this.settleCompletedSeq < this.settleRequestedSeq;
  }

  /**
   * Reconciles timer state whenever the set of running sessions changes (start, finish, cancel, disconnect).
   */
  syncRunningState(): void {
    if (this.disposed) return;
    const runningIds = this.deps.getRunningSessionIds();
    const runningSet = new Set(runningIds);
    for (const sid of Array.from(this.midTurnRefreshedSessions)) {
      if (!runningSet.has(sid)) {
        this.midTurnRefreshedSessions.delete(sid);
      }
    }
    for (const sid of Array.from(this.inFlightTickSessions)) {
      if (!runningSet.has(sid)) {
        this.inFlightTickSessions.delete(sid);
      }
    }
    if (runningIds.length === 0) {
      this.clearTimer();
      this.skippedWhileNoClient = false;
      return;
    }
    // Start periodic ticking with a full interval delay so short turns (< intervalMs)
    // never spawn a mid-turn `/usage` fetch before finishing.
    if (!this.timer && !this.tickInFlight) {
      this.scheduleNext(this.intervalMs);
    }
  }

  /**
   * Handles normal turn completion:
   * - If this turn had a completed or in-flight mid-turn refresh, advances `settleRequestedSeq`
   *   and queues a single coalesced Option B final settle (60s cooldown) that runs immediately
   *   if eligible, or waits for remaining cooldown / in-flight fetch to finish.
   * - Otherwise (short turn < intervalMs), preserves the existing single passive TTL refresh.
   */
  onTurnFinished(sessionId: string): void {
    if (this.disposed) return;
    const hadMidTurnRefresh =
      this.midTurnRefreshedSessions.delete(sessionId) ||
      this.inFlightTickSessions.delete(sessionId);
    this.syncRunningState();

    if (hadMidTurnRefresh) {
      this.settleRequestedSeq += 1;
      this.pendingTurnEndAtMs = Math.max(this.pendingTurnEndAtMs, Date.now());
      void this.tryRunOrSchedulePendingSettle();
      return;
    }

    if (this.deps.isMaintenanceActive()) return;
    const targetSeqAtStart = this.settleRequestedSeq;
    const fetchStartedAtMs = Date.now();
    void this.deps
      .refreshUsage()
      .then((usage) => {
        if (!this.disposed && usage && !usage.error) {
          this.lastHandledUsageRef = usage;
          if (targetSeqAtStart > this.settleCompletedSeq && fetchStartedAtMs >= this.pendingTurnEndAtMs) {
            this.markSettleCompletedThrough(targetSeqAtStart);
          } else if (this.hasPendingSettle()) {
            this.advanceWatermarkPastPreFinishUsage(usage);
          }
          this.deps.broadcastUsage(usage);
        }
      })
      .catch(() => {});
  }

  /**
   * Called when an authorized client connects or returns to foreground (`sync_quota`).
   * Catches up either a skipped mid-turn tick (while still running) or a deferred
   * post-long-turn settle that was waiting for an active watcher.
   */
  onClientActive(): void {
    if (this.disposed || this.deps.isMaintenanceActive()) return;
    if (!this.deps.hasActiveClients()) return;

    const runningIds = this.deps.getRunningSessionIds();
    if (this.skippedWhileNoClient) {
      if (runningIds.length === 0) {
        this.skippedWhileNoClient = false;
      } else if (!this.tickInFlight) {
        this.skippedWhileNoClient = false;
        this.clearTimer();
        void this.runMidTurnRefresh();
        return;
      }
    }

    if (this.hasPendingSettle()) {
      void this.tryRunOrSchedulePendingSettle();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.clearSettleTimer();
    this.skippedWhileNoClient = false;
    this.settleCompletedSeq = this.settleRequestedSeq;
    this.pendingTurnEndAtMs = 0;
    this.legacyPreFinishWatermarkMs = 0;
    this.lastHandledUsageRef = null;
    this.midTurnRefreshedSessions.clear();
    this.inFlightTickSessions.clear();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private clearSettleTimer(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.disposed) return;
    this.clearTimer();
    const clampedDelay = Math.max(10, Math.ceil(delayMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.onTick();
    }, clampedDelay);
    this.timer.unref?.();
  }

  private scheduleSettle(delayMs: number): void {
    if (this.disposed || !this.hasPendingSettle()) return;
    this.clearSettleTimer();
    const clampedDelay = Math.max(10, Math.ceil(delayMs));
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      void this.tryRunOrSchedulePendingSettle();
    }, clampedDelay);
    this.settleTimer.unref?.();
  }

  private markSettleCompletedThrough(seq: number): void {
    if (seq > this.settleCompletedSeq) {
      this.settleCompletedSeq = seq;
    }
    if (!this.hasPendingSettle()) {
      this.pendingTurnEndAtMs = 0;
      this.legacyPreFinishWatermarkMs = 0;
      this.clearSettleTimer();
    }
  }

  private advanceWatermarkPastPreFinishUsage(usage: UsageSummary): void {
    const fetchedAtMs = Date.parse(usage.fetchedAt || '');
    const preFinishWatermark = Number.isFinite(fetchedAtMs) ? fetchedAtMs + 1 : Date.now() + 1;
    this.legacyPreFinishWatermarkMs = Math.max(this.legacyPreFinishWatermarkMs, preFinishWatermark);
  }

  /**
   * Returns true only when an EXTERNAL/manual refresh (distinct from any pre-finish fetch
   * handled by this refresher) was initiated strictly after the latest pending turn ended.
   * Using `startedAtMs` prevents a manual refresh whose `/usage` ran before turn end (while
   * `/credits` returned after turn end, stamping a later `fetchedAt`) from falsely covering the turn.
   */
  private isPendingSettleAlreadyCovered(): boolean {
    if (!this.hasPendingSettle()) return false;
    if (this.deps.getCachedUsageSnapshot) {
      const snap = this.deps.getCachedUsageSnapshot();
      if (!snap || !snap.usage || snap.usage.error) return false;
      if (this.lastHandledUsageRef && snap.usage === this.lastHandledUsageRef) return false;
      return Number.isFinite(snap.startedAtMs) && snap.startedAtMs > this.pendingTurnEndAtMs;
    }
    const usage = this.deps.getCachedUsage?.();
    if (!usage || usage.error) return false;
    if (this.lastHandledUsageRef && usage === this.lastHandledUsageRef) return false;
    const fetchedAtMs = Date.parse(usage.fetchedAt || '');
    const threshold = Math.max(this.pendingTurnEndAtMs, this.legacyPreFinishWatermarkMs);
    return Number.isFinite(fetchedAtMs) && fetchedAtMs > threshold;
  }

  private async tryRunOrSchedulePendingSettle(): Promise<void> {
    if (this.disposed || !this.hasPendingSettle()) return;
    // If a manual or other external refresh already started AFTER the latest turn ended, settle is satisfied.
    if (this.isPendingSettleAlreadyCovered()) {
      this.markSettleCompletedThrough(this.settleRequestedSeq);
      return;
    }

    // Single-flight concurrency control: wait for any in-flight periodic or settle fetch to finish first.
    if (this.tickInFlight || this.settleInFlight) {
      return;
    }

    if (this.deps.isMaintenanceActive()) {
      this.scheduleSettle(this.turnEndSettleCooldownMs);
      return;
    }

    if (!this.deps.hasActiveClients()) {
      // Do not spawn CLI processes or keep idle timers running while no authorized client is connected;
      // `onClientActive()` will resume the pending settle once a client reconnects.
      this.clearSettleTimer();
      return;
    }

    const settleOpts = { minCooldownMs: this.turnEndSettleCooldownMs };
    const delayMs = this.deps.getNextRefreshDelayMs(settleOpts);
    if (delayMs > 0) {
      this.scheduleSettle(delayMs);
      return;
    }

    this.clearSettleTimer();
    this.settleInFlight = true;
    const targetSeq = this.settleRequestedSeq;
    try {
      const usage = await this.deps.refreshUsage(settleOpts);
      if (this.disposed) return;
      if (usage && !usage.error) {
        this.lastHandledUsageRef = usage;
        // Mark ONLY up to `targetSeq` as covered; if another turn finished AFTER this request
        // started (`settleRequestedSeq > targetSeq`), keep it pending and push the watermark past
        // this response so `finally` schedules the follow-up settle once cooldown elapses.
        this.markSettleCompletedThrough(targetSeq);
        if (this.hasPendingSettle()) {
          this.advanceWatermarkPastPreFinishUsage(usage);
        }
        this.deps.broadcastUsage(usage);
      } else if (usage && usage.error) {
        // An attempted final settle hit an upstream error: stop retrying `targetSeq` while idle so
        // outages never create permanent background polling (CliBridge retains full TTL error backoff).
        this.markSettleCompletedThrough(targetSeq);
      } else {
        // `null` means a concurrent fetch (e.g. HTTP `/api/usage`) is in flight or just completed
        // within cooldown. Re-check cache freshness and defer if still needed.
        if (this.isPendingSettleAlreadyCovered()) {
          this.markSettleCompletedThrough(this.settleRequestedSeq);
        } else {
          const retryDelay = this.deps.getNextRefreshDelayMs(settleOpts);
          this.scheduleSettle(retryDelay > 0 ? retryDelay : this.turnEndSettleCooldownMs);
        }
      }
    } catch {
      this.markSettleCompletedThrough(targetSeq);
    } finally {
      this.settleInFlight = false;
      if (!this.disposed && this.hasPendingSettle() && !this.settleTimer && !this.tickInFlight) {
        if (this.isPendingSettleAlreadyCovered()) {
          this.markSettleCompletedThrough(this.settleRequestedSeq);
        } else if (this.deps.hasActiveClients() && !this.deps.isMaintenanceActive()) {
          const retryDelay = this.deps.getNextRefreshDelayMs(settleOpts);
          this.scheduleSettle(retryDelay > 0 ? retryDelay : this.turnEndSettleCooldownMs);
        } else if (this.deps.isMaintenanceActive()) {
          this.scheduleSettle(this.turnEndSettleCooldownMs);
        }
      }
    }
  }

  private async onTick(): Promise<void> {
    if (this.disposed || this.tickInFlight) return;
    const runningIds = this.deps.getRunningSessionIds();
    if (runningIds.length === 0) {
      this.skippedWhileNoClient = false;
      return;
    }
    if (this.deps.isMaintenanceActive()) {
      this.scheduleNext(this.intervalMs);
      return;
    }
    if (!this.deps.hasActiveClients()) {
      // Avoid spawning CLI processes while unattended; catch up immediately when a client reconnects.
      this.skippedWhileNoClient = true;
      this.scheduleNext(this.intervalMs);
      return;
    }

    const remainingCooldown = this.deps.getNextRefreshDelayMs();
    if (remainingCooldown > 0) {
      // E.g. user manually clicked Refresh mid-turn: defer cleanly to cache expiry instead of drifting a full interval.
      this.scheduleNext(remainingCooldown);
      return;
    }

    await this.runMidTurnRefresh();
  }

  private async runMidTurnRefresh(): Promise<void> {
    if (this.disposed || this.tickInFlight) return;
    this.tickInFlight = true;
    const fetchStartedAtMs = Date.now();
    const targetSeqAtStart = this.settleRequestedSeq;
    this.inFlightTickSessions.clear();
    for (const sid of this.deps.getRunningSessionIds()) {
      this.inFlightTickSessions.add(sid);
    }
    try {
      const usage = await this.deps.refreshUsage();
      if (!this.disposed && usage && !usage.error) {
        this.lastHandledUsageRef = usage;
        const currentRunning = new Set(this.deps.getRunningSessionIds());
        for (const sid of this.inFlightTickSessions) {
          if (currentRunning.has(sid)) {
            this.midTurnRefreshedSessions.add(sid);
          }
        }
        for (const sid of currentRunning) {
          this.midTurnRefreshedSessions.add(sid);
        }
        if (targetSeqAtStart > this.settleCompletedSeq && fetchStartedAtMs >= this.pendingTurnEndAtMs) {
          this.markSettleCompletedThrough(targetSeqAtStart);
        }
        if (this.hasPendingSettle()) {
          // A turn ended after this periodic fetch started; push watermark past its response timestamp
          // so the deferred final settle still runs after cooldown.
          this.advanceWatermarkPastPreFinishUsage(usage);
        }
        this.deps.broadcastUsage(usage);
      }
    } catch {
      // Keep last known valid usage on transient CLI/network failures
    } finally {
      this.inFlightTickSessions.clear();
      this.tickInFlight = false;
      if (!this.disposed) {
        const stillRunning = this.deps.getRunningSessionIds();
        if (stillRunning.length > 0) {
          const nextDelay = this.deps.getNextRefreshDelayMs();
          this.scheduleNext(nextDelay > 0 ? nextDelay : this.intervalMs);
        } else {
          this.skippedWhileNoClient = false;
          this.midTurnRefreshedSessions.clear();
        }
        // If any long turn ended before or while this periodic fetch was in flight, schedule/run its final settle now.
        if (this.hasPendingSettle()) {
          void this.tryRunOrSchedulePendingSettle();
        }
      }
    }
  }
}
