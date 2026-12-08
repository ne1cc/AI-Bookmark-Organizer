import { describe, it, expect } from 'vitest';
import {
    createEtaTracker,
    getActiveElapsedMs,
    advanceEtaTracker,
    estimateRemainingMs,
    formatTimeRemaining
} from './progressEta';

describe('progressEta', () => {
    describe('getActiveElapsedMs', () => {
        it('returns 0 when startedAt is missing or non-finite', () => {
            expect(getActiveElapsedMs(null, 5000)).toBe(0);
            expect(getActiveElapsedMs({ startedAt: null }, 5000)).toBe(0);
            expect(getActiveElapsedMs({ startedAt: Number.NaN }, 5000)).toBe(0);
        });

        it('subtracts completed and active review pauses from elapsed time', () => {
            const elapsed = getActiveElapsedMs(
                { startedAt: 1000, pausedMs: 4000, reviewStartedAt: 12000 },
                15000
            );
            // Total 14000ms - 4000ms completed pause - 3000ms active pause = 7000ms
            expect(elapsed).toBe(7000);
        });
    });

    describe('advanceEtaTracker & estimateRemainingMs', () => {
        it('returns null before 10% progress or 1.5s active elapsed', () => {
            const tracker = advanceEtaTracker(createEtaTracker(), 5, 10000);
            expect(estimateRemainingMs({ progress: 5, activeElapsedMs: 10000, tracker })).toBeNull();
            expect(estimateRemainingMs({ progress: 14, activeElapsedMs: 1000, tracker })).toBeNull();
        });

        it('ignores initial 5%->14% milestone jump for EMA rate so schema retries do not skew batch ETA', () => {
            let tracker = createEtaTracker();
            tracker = advanceEtaTracker(tracker, 5, 0);
            tracker = advanceEtaTracker(tracker, 14, 10000);
            expect(tracker.emaRatePerMs).toBeNull();

            // Overall rate at 14% after 10s => 86 * 10000 / 14 ≈ 61429ms
            const firstEstimate = estimateRemainingMs({ progress: 14, activeElapsedMs: 10000, tracker });
            expect(firstEstimate).toBe(61429);

            // Next batch advances 14% -> 24% in 2s (faster batch speed)
            tracker = advanceEtaTracker(tracker, 24, 12000);
            expect(tracker.emaRatePerMs).toBeCloseTo(10 / 2000, 6);
        });

        it('ticks down between progress updates without dropping below the half-anchor floor on stalls', () => {
            let tracker = createEtaTracker();
            tracker = advanceEtaTracker(tracker, 50, 20000);
            const atAnchor = estimateRemainingMs({ progress: 50, activeElapsedMs: 20000, tracker });
            expect(atAnchor).toBe(20000);

            const after3s = estimateRemainingMs({ progress: 50, activeElapsedMs: 23000, tracker });
            expect(after3s).toBe(17000);

            // Long stall: should not drop below half of the 20s anchor estimate (10s)
            const afterStall = estimateRemainingMs({ progress: 50, activeElapsedMs: 50000, tracker });
            expect(afterStall).toBe(10000);
        });
    });

    describe('formatTimeRemaining', () => {
        it('formats paused, estimating, sub-5s, seconds, minutes, and hours cleanly', () => {
            expect(formatTimeRemaining(30000, { waitingForReview: true })).toBe('Paused');
            expect(formatTimeRemaining(null)).toBe('Estimating…');
            expect(formatTimeRemaining(2400)).toBe('< 5s left');
            expect(formatTimeRemaining(42000)).toBe('~42s left');
            expect(formatTimeRemaining(75000)).toBe('~1m 15s left');
            expect(formatTimeRemaining(120000)).toBe('~2m left');
            expect(formatTimeRemaining(14 * 60 * 1000 + 25000)).toBe('~14m left');
            expect(formatTimeRemaining(3600000)).toBe('~1h left');
            expect(formatTimeRemaining(72 * 60 * 1000)).toBe('~1h 12m left');
        });
    });
});
