/**
 * Estimates and formats remaining time for an active organization run.
 *
 * Contract:
 * - Pure functions only; no timers or browser APIs.
 * - All durations are in milliseconds and progress values are 0–100 percentages.
 *
 * Limits: Assumes roughly monotonic progress across a run; jumps before 10%
 * (such as the initial 5% schema-design marker) are excluded from throughput
 * estimation so early retries do not produce inflated ETAs.
 */

const MIN_PROGRESS_FOR_ETA = 10;
const MIN_ELAPSED_MS_FOR_ETA = 1500;
const MIN_SAMPLE_DT_MS = 250;
const EMA_ALPHA = 0.35;
const EMA_BLEND_WEIGHT = 0.65;

/**
 * Creates a fresh ETA tracker snapshot for a run.
 *
 * Contract:
 * - Returns `{ lastProgress: null, lastActiveMs: null, emaRatePerMs: null }`.
 *
 * Limits: None.
 */
export function createEtaTracker() {
    return { lastProgress: null, lastActiveMs: null, emaRatePerMs: null };
}

/**
 * Computes active work milliseconds elapsed, excluding review-gate pauses.
 *
 * Contract:
 * - Returns non-negative elapsed active milliseconds.
 * - Returns 0 when `startedAt` is missing or non-finite.
 *
 * Limits: Assumes `pausedMs` reflects completed review pauses and `reviewStartedAt`
 * reflects an ongoing review pause, both using the same clock as `now`.
 */
export function getActiveElapsedMs(timing, now = Date.now()) {
    if (!timing || !Number.isFinite(timing.startedAt)) return 0;
    const completedPausedMs = Number.isFinite(timing.pausedMs) ? Math.max(0, timing.pausedMs) : 0;
    const activePauseMs = Number.isFinite(timing.reviewStartedAt)
        ? Math.max(0, now - timing.reviewStartedAt)
        : 0;
    return Math.max(0, now - timing.startedAt - completedPausedMs - activePauseMs);
}

/**
 * Advances the smoothed throughput tracker when progress increases.
 *
 * Contract:
 * - Returns a new tracker object when progress advances or resets; returns the
 *   existing tracker unchanged when progress is unchanged.
 * - Clamps progress into [0, 99] since 100% completes the run.
 *
 * Limits: Ignores rate samples shorter than 250 ms or originating below 10%
 * so initial schema-start milestones do not skew the exponential moving average.
 */
export function advanceEtaTracker(tracker, rawProgress, activeElapsedMs) {
    if (!Number.isFinite(rawProgress) || !Number.isFinite(activeElapsedMs)) return tracker;
    const progress = Math.min(99, Math.max(0, Math.round(rawProgress)));
    const elapsed = Math.max(0, activeElapsedMs);

    // 1. Reset state when progress returns to 0 (new or restarted run)
    if (progress <= 0) {
        return tracker.lastProgress === null ? tracker : createEtaTracker();
    }

    // 2. Anchor first observation or re-anchor after a backward reset
    if (tracker.lastProgress === null || progress < tracker.lastProgress) {
        return { lastProgress: progress, lastActiveMs: elapsed, emaRatePerMs: null };
    }

    if (progress === tracker.lastProgress) {
        return tracker;
    }

    // 3. Update EMA throughput only after passing the initial <10% milestone
    const dt = elapsed - tracker.lastActiveMs;
    const dp = progress - tracker.lastProgress;
    let emaRatePerMs = tracker.emaRatePerMs;
    if (tracker.lastProgress >= MIN_PROGRESS_FOR_ETA && dt >= MIN_SAMPLE_DT_MS && dp > 0) {
        const instantRate = dp / dt;
        emaRatePerMs = emaRatePerMs === null
            ? instantRate
            : EMA_ALPHA * instantRate + (1 - EMA_ALPHA) * emaRatePerMs;
    }

    return { lastProgress: progress, lastActiveMs: elapsed, emaRatePerMs };
}

/**
 * Estimates remaining milliseconds from blended recent and overall progress rates.
 *
 * Contract:
 * - Returns remaining ms (>= 1000) when enough active work has completed to estimate.
 * - Returns null before 10% progress, before 1.5 s active elapsed, or at >= 100%.
 *
 * Limits: Caps inter-tick countdown decay at half the anchor estimate (min 2 s floor)
 * so stalled batches or retries do not count down to near-zero while work remains.
 */
export function estimateRemainingMs({ progress, activeElapsedMs, tracker }) {
    if (!Number.isFinite(progress) || !Number.isFinite(activeElapsedMs)) return null;
    if (progress < MIN_PROGRESS_FOR_ETA || progress >= 100) return null;
    if (activeElapsedMs < MIN_ELAPSED_MS_FOR_ETA) return null;

    // 1. Anchor rate calculation at the last progress update so inter-tick
    //    countdowns do not artificially depress overallRate between updates.
    const anchorElapsedMs = Number.isFinite(tracker?.lastActiveMs) && tracker.lastActiveMs > 0
        ? tracker.lastActiveMs
        : activeElapsedMs;
    if (anchorElapsedMs < MIN_ELAPSED_MS_FOR_ETA) return null;

    const overallRate = progress / anchorElapsedMs;
    const effectiveRate = tracker?.emaRatePerMs > 0
        ? EMA_BLEND_WEIGHT * tracker.emaRatePerMs + (1 - EMA_BLEND_WEIGHT) * overallRate
        : overallRate;

    if (!Number.isFinite(effectiveRate) || effectiveRate <= 0) return null;

    // 2. Project remaining work from the anchor, then apply bounded 1s tick decay
    const anchorRemainingMs = Math.max(0, 100 - progress) / effectiveRate;
    const sinceProgressMs = Math.max(0, activeElapsedMs - anchorElapsedMs);
    const floorMs = Math.min(anchorRemainingMs, Math.max(2000, anchorRemainingMs * 0.5));
    const maxDecayMs = Math.max(0, anchorRemainingMs - floorMs);
    const liveRemainingMs = anchorRemainingMs - Math.min(sinceProgressMs, maxDecayMs);

    return Math.max(1000, Math.round(liveRemainingMs));
}

/**
 * Formats estimated remaining milliseconds into a compact status label.
 *
 * Contract:
 * - Returns 'Paused' when `waitingForReview` is true.
 * - Returns 'Estimating…' when `remainingMs` is null or non-finite.
 * - Returns compact human-readable duration strings ('< 5s left', '~42s left',
 *   '~2m 15s left', '~14m left', '~1h 12m left') otherwise.
 *
 * Limits: Drops seconds once remaining time reaches 10 minutes to avoid false precision.
 */
export function formatTimeRemaining(remainingMs, { waitingForReview = false } = {}) {
    if (waitingForReview) return 'Paused';
    if (!Number.isFinite(remainingMs) || remainingMs < 0) return 'Estimating…';

    const seconds = Math.max(1, Math.round(remainingMs / 1000));
    if (seconds < 5) return '< 5s left';
    if (seconds < 60) return `~${seconds}s left`;

    if (seconds < 600) {
        const mins = Math.floor(seconds / 60);
        const secs = seconds % 60;
        return secs > 0 ? `~${mins}m ${secs}s left` : `~${mins}m left`;
    }

    if (seconds < 3600) {
        const mins = Math.round(seconds / 60);
        return mins >= 60 ? '~1h left' : `~${mins}m left`;
    }

    const totalMins = Math.round(seconds / 60);
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return mins > 0 ? `~${hrs}h ${mins}m left` : `~${hrs}h left`;
}
