import { OrganizerService } from '../services/organizer';
import { downloadBookmarks } from '../services/bookmarks_export';
import { saveRun } from '../services/runHistory';
import { calculateDateSpan } from '../utils/dates';
import { createStorageSnapshotProvider } from './snapshotProvider';
import { detectProvider } from '../services/ai';

// Progress and log events fire many times per second while classification
// workers run. Persisting the whole job state (and broadcasting it to every
// connected port) on each event floods session storage and the message
// channel, so non-terminal updates coalesce into one flush per interval.
// Terminal states always flush immediately.
const STATE_FLUSH_DELAY_MS = 250;
const TERMINAL_STATUSES = new Set(['complete', 'error', 'idle']);

export class BackgroundJobRunner {
    constructor() {
        this.currentJob = {
            id: null,
            status: 'idle', // 'idle' | 'processing' | 'complete' | 'error'
            progress: 0,
            startedAt: null,
            pausedMs: 0,
            reviewStartedAt: null,
            logs: [],
            activeDateSpan: null,
            backgroundNotice: '',
            errorMsg: '',
            stats: null,
            count: null,
            completedAt: null,
            plan: null,
            result: null,
            generatedSchema: null
        };
        this.organizer = null;
        this.keepAliveTimer = null;
        this.subscribers = new Set();
        this.cachedResults = null;
        this.stateFlushTimer = null;
        this.pendingReview = null;
    }

    getState() {
        return {
            ...this.currentJob,
            logs: [...this.currentJob.logs]
        };
    }

    getResults() {
        return this.cachedResults;
    }

    subscribe(listener) {
        this.subscribers.add(listener);
        return () => this.subscribers.delete(listener);
    }

    notify(event, payload) {
        for (const listener of this.subscribers) {
            try {
                listener(event, payload);
            } catch (err) {
                console.warn('[JobRunner] Listener error:', err);
            }
        }
    }

    // Coalesce non-terminal state updates (progress ticks, log lines) into one
    // snapshot write + broadcast per flush interval. The in-memory state stays
    // synchronous; only persistence and port fan-out are throttled.
    emitState() {
        if (TERMINAL_STATUSES.has(this.currentJob.status)) {
            this.flushState();
            return;
        }
        if (this.stateFlushTimer) return;
        this.stateFlushTimer = setTimeout(() => {
            this.stateFlushTimer = null;
            this.persistSessionSnapshot();
            this.notify('status', this.getState());
        }, STATE_FLUSH_DELAY_MS);
    }

    // Immediate persist + broadcast, cancelling any pending coalesced flush so
    // a terminal state can never be followed by a stale duplicate.
    flushState() {
        if (this.stateFlushTimer) {
            clearTimeout(this.stateFlushTimer);
            this.stateFlushTimer = null;
        }
        this.persistSessionSnapshot();
        if (TERMINAL_STATUSES.has(this.currentJob.status)) {
            if (typeof chrome !== 'undefined' && chrome.storage?.session) {
                try {
                    chrome.storage.session.remove(['reviewDraft']);
                } catch {}
            }
        }
        this.notify('status', this.getState());
    }

    startKeepAlive() {
        this.stopKeepAlive();
        // Fallback liveness signal that survives the service worker being
        // killed: the 15 s interval below only runs while the worker lives,
        // but chrome.alarms wakes it and onAlarm can then detect an
        // interrupted run. The interval stays the primary keepalive.
        if (typeof chrome !== 'undefined' && chrome.alarms?.create) {
            try {
                chrome.alarms.create('organizer-keepalive', { periodInMinutes: 1 });
            } catch {
                // Ignore alarm creation failure
            }
        }
        if (typeof setInterval !== 'undefined') {
            this.keepAliveTimer = setInterval(() => {
                try {
                    if (typeof chrome !== 'undefined' && chrome.runtime?.getPlatformInfo) {
                        chrome.runtime.getPlatformInfo(() => {
                            // keep-alive ping
                        });
                    }
                } catch {
                    // Ignore keep-alive failure
                }
            }, 15000);
        }
    }

    stopKeepAlive() {
        if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = null;
        }
        if (typeof chrome !== 'undefined' && chrome.alarms?.clear) {
            try {
                chrome.alarms.clear('organizer-keepalive');
            } catch {
                // Ignore alarm clear failure
            }
        }
    }

    persistSessionSnapshot() {
        if (typeof chrome !== 'undefined' && chrome.storage?.session) {
            try {
                chrome.storage.session.set({
                    activeJobState: {
                        id: this.currentJob.id,
                        status: this.currentJob.status,
                        progress: this.currentJob.progress,
                        startedAt: this.currentJob.startedAt,
                        pausedMs: this.currentJob.pausedMs,
                        reviewStartedAt: this.currentJob.reviewStartedAt,
                        logs: this.currentJob.logs.slice(-60),
                        activeDateSpan: this.currentJob.activeDateSpan,
                        backgroundNotice: this.currentJob.backgroundNotice,
                        errorMsg: this.currentJob.errorMsg,
                        stats: this.currentJob.stats,
                        count: this.currentJob.count,
                        completedAt: this.currentJob.completedAt,
                        plan: this.currentJob.plan,
                        result: this.currentJob.result,
                        generatedSchema: this.currentJob.generatedSchema
                    }
                });
            } catch {
                // Ignore storage session errors
            }
        }
    }

    addLog(message) {
        const entry = { message, timestamp: Date.now() };
        this.currentJob.logs.push(entry);
        if (this.currentJob.logs.length > 150) {
            this.currentJob.logs = this.currentJob.logs.slice(-100);
        }
        this.emitState();
    }

    async startJob(config, parsedBookmarks = null) {
        const {
            apiKey,
            categories,
            selectedModel,
            subfolderTarget,
            sortAlphabetically,
            removeDuplicates,
            cleanTitles,
            flatDateSort,
            dateSortOrder,
            schemaSortOrder,
            inferCategories = true,
            reviewFolders = false
        } = config;

        // A review still waiting for the previous job would hold its organizer forever.
        if (this.pendingReview) this.resolveReview(this.pendingReview.kind, 'cancel');

        const startedAt = Date.now();
        const jobId = `job_${startedAt}`;
        this.cachedResults = null;
        if (typeof chrome !== 'undefined' && chrome.storage?.session) {
            try {
                chrome.storage.session.remove(['organizedData']);
            } catch {}
        }
        // Edits saved for an earlier run's review must not leak into this one.
        if (typeof chrome !== 'undefined' && chrome.storage?.session) {
            try {
                chrome.storage.session.remove(['reviewDraft']);
            } catch {}
        }
        this.currentJob = {
            id: jobId,
            status: 'processing',
            progress: 0,
            startedAt,
            pausedMs: 0,
            reviewStartedAt: null,
            logs: [],
            activeDateSpan: null,
            backgroundNotice: '',
            errorMsg: '',
            stats: null,
            count: null,
            completedAt: null,
            plan: null,
            result: null,
            generatedSchema: null
        };

        this.startKeepAlive();
        this.flushState();

        const effectiveCleanTitles = !flatDateSort && cleanTitles;

        if (flatDateSort) {
            const isAlpha = dateSortOrder === 'alpha-asc' || dateSortOrder === 'alpha-desc' || dateSortOrder === 'a-z' || dateSortOrder === 'z-a' || dateSortOrder === 'alpha';
            const isAlphaDesc = dateSortOrder === 'alpha-desc' || dateSortOrder === 'z-a';
            const orderLabel = isAlpha
                ? (isAlphaDesc ? 'Alphabetical (Z–A)' : 'Alphabetical (A–Z)')
                : (dateSortOrder === 'asc' ? 'Oldest First' : 'Newest First');
            this.addLog(isAlpha ? 'Starting Alphabetical Sort...' : 'Starting Chronological Date Sort...');
            this.addLog('Mode: Flat List (No Folders / Schema-free)');
            this.addLog(`Sort Direction: ${orderLabel}`);
            this.addLog(`Remove Duplicate URLs: ${removeDuplicates ? 'On' : 'Off'}`);
        } else {
            this.addLog('Starting AI Organization in Background...');
            const modelSummary = selectedModel === 'google/gemini-4-hydrogen'
                ? `${selectedModel} (taxonomy) + 3.5 Flash Lite (classification)`
                : (selectedModel || 'Default');
            this.addLog(`Using Model: ${detectProvider(apiKey) === 'gemini' ? 'Google Gemini' : 'OpenRouter'} ${modelSummary}`);
            this.addLog(`Subfolder Organization: ${subfolderTarget || 'medium'}`);
            this.addLog(`Folder Content Sorting: ${schemaSortOrder || 'Alphabetical (A–Z)'}`);
            this.addLog(`Remove Duplicate URLs: ${removeDuplicates ? 'On' : 'Off'}`);
            this.addLog(`Clean Bookmark Titles: ${effectiveCleanTitles ? 'On' : 'Off'}`);
            this.addLog(`Category Source: ${inferCategories ? 'AI inferred from bookmarks' : `${categories.length} manual categories`}`);
        }

        this.organizer = new OrganizerService(
            apiKey,
            categories,
            (data) => {
                if (this.currentJob.id !== jobId) return;

                if (data.dateSpan) {
                    this.currentJob.activeDateSpan = data.dateSpan;
                }
                // Only publish the live schema card on non-review AI runs;
                // review mode already surfaces the proposed plan in ReviewPanel.
                if (data.schema && !reviewFolders && !flatDateSort) {
                    this.currentJob.generatedSchema = data.schema;
                }
                if (data.status === 'info') {
                    this.addLog(data.message);
                } else if (data.status === 'processing') {
                    if (data.message) this.addLog(data.message);
                    if (typeof data.percent === 'number') this.currentJob.progress = Math.min(99, Math.max(0, Math.round(data.percent)));
                } else if (data.status === 'progress') {
                    if (data.message) this.addLog(data.message);
                    this.currentJob.progress = Math.min(99, Math.max(0, Math.round(data.percent)));
                    if (data.clearNotice) {
                        this.currentJob.backgroundNotice = '';
                    }
                } else if (data.status === 'retry') {
                    this.addLog(data.message);
                    this.currentJob.backgroundNotice = data.message;
                } else if (data.status === 'warning') {
                    this.addLog(data.message);
                    if (data.message?.includes('Pausing') || data.message?.includes('Retrying') || data.message?.includes('background')) {
                        this.currentJob.backgroundNotice = data.message;
                    }
                    if (data.message?.includes('cancelled') || data.message?.includes('Cancelled')) {
                        this.currentJob.status = 'idle';
                        this.currentJob.progress = 0;
                        this.currentJob.backgroundNotice = '';
                        this.currentJob.generatedSchema = null;
                    }
                } else if (data.status === 'error') {
                    this.currentJob.errorMsg = data.message;
                    this.currentJob.backgroundNotice = '';
                    this.currentJob.status = 'error';
                    this.currentJob.generatedSchema = null;
                } else if (data.status === 'success') {
                    this.addLog(data.message);
                    this.currentJob.backgroundNotice = '';
                } else if (data.status === 'done') {
                    this.addLog(data.message);
                    this.currentJob.backgroundNotice = '';
                    this.currentJob.status = 'complete';
                    this.currentJob.progress = 100;
                    this.currentJob.generatedSchema = null;
                }

                this.emitState();
            },
            selectedModel,
            subfolderTarget,
            sortAlphabetically,
            removeDuplicates,
            effectiveCleanTitles,
            flatDateSort,
            dateSortOrder,
            schemaSortOrder,
            // Do not open a native Save As dialog inline with start(). Let
            // start() resolve and notify the panel that the job is complete
            // first, then launch the dialog on the next task.
            parsedBookmarks ? () => {} : inferCategories
        );
        this.organizer.snapshotProvider = createStorageSnapshotProvider((msg) => this.addLog(msg));
        if (reviewFolders && !flatDateSort) {
            this.organizer.planReviewer = (schema, error) => this.awaitReview('plan', jobId, {
                categories: (schema.categories || []).map(c => ({ name: c.name, sub_categories: [...(c.sub_categories || [])] })),
                ...(error ? { error } : {})
            });
            this.organizer.resultReviewer = (rows, error) => this.awaitReview('result', jobId, {
                rows,
                ...(error ? { error } : {})
            });
        }

        const organizer = this.organizer;
        try {
            const results = await organizer.start(parsedBookmarks);

            // A newer job replaced this one while it waited (its review was released): leave the new job alone.
            if (this.organizer !== organizer) return null;

            if (organizer.isCancelled || !results) {
                this.currentJob.status = 'idle';
                this.currentJob.progress = 0;
                this.currentJob.backgroundNotice = '';
                this.currentJob.generatedSchema = null;
                this.stopKeepAlive();
                this.flushState();
                this.notify('cancelled', {});
                return null;
            }

            if (results && results.length > 0) {
                this.cachedResults = results;
                const completedAt = Date.now();
                const stats = this.organizer?.stats || results.stats || null;
                const finalSpan = stats?.dateSpan || this.currentJob.activeDateSpan || calculateDateSpan(results);
                const enrichedStats = {
                    ...(stats || {}),
                    ...(finalSpan ? { dateSpan: finalSpan } : {})
                };
                // results.filename is an array property, which does not survive
                // the port or chrome.storage — carry it in meta instead.
                const meta = {
                    count: results.length,
                    savedAt: completedAt,
                    mode: parsedBookmarks ? 'file' : 'browser',
                    stats: enrichedStats,
                    ...(finalSpan ? { dateSpan: finalSpan } : {}),
                    ...(results.filename ? { filename: results.filename } : {})
                };

                this.currentJob.status = 'complete';
                this.currentJob.progress = 100;
                this.currentJob.stats = enrichedStats;
                this.currentJob.count = results.length;
                this.currentJob.completedAt = completedAt;
                this.currentJob.generatedSchema = null;
                if (finalSpan) {
                    this.currentJob.activeDateSpan = finalSpan;
                }

                // Every completed run is kept so it can be downloaded after the panel
                // closes or the browser restarts.
                if (typeof chrome !== 'undefined' && chrome.storage?.local) {
                    try {
                        await saveRun(results, meta);
                    } catch (saveError) {
                        this.addLog(`Could not save this run for later download: ${saveError.message}`);
                    }
                }

                if (!parsedBookmarks) this.stopKeepAlive();
                this.flushState();
                this.notify('complete', { results, meta, stats: enrichedStats });
                if (parsedBookmarks) {
                    setTimeout(() => {
                        try {
                            downloadBookmarks(results);
                        } catch (downloadError) {
                            console.warn('[Background] Deferred file download failed:', downloadError);
                        } finally {
                            this.stopKeepAlive();
                        }
                    }, 0);
                }
                return results;
            }

            // An empty result set still ends the run: stop the keepalive alarm
            // and flush a terminal snapshot so the interrupted-run alarm cannot
            // keep waking the worker for a run that already finished.
            this.currentJob.status = 'complete';
            this.currentJob.progress = 100;
            this.currentJob.count = 0;
            this.currentJob.completedAt = Date.now();
            this.currentJob.generatedSchema = null;
            this.stopKeepAlive();
            this.flushState();
            return results;
        } catch (err) {
            if (this.organizer !== organizer) return null;
            if (organizer.isCancelled || err?.isCancelled || err?.name === 'AbortError') {
                this.currentJob.status = 'idle';
                this.currentJob.progress = 0;
                this.currentJob.backgroundNotice = '';
                this.currentJob.generatedSchema = null;
                this.stopKeepAlive();
                this.flushState();
                this.notify('cancelled', {});
                return null;
            }
            console.error('[JobRunner] Execution error:', err);
            this.currentJob.status = 'error';
            this.currentJob.errorMsg = err?.message || 'Failed to complete organization.';
            this.currentJob.generatedSchema = null;
            this.stopKeepAlive();
            this.flushState();
            this.notify('error', { message: this.currentJob.errorMsg });
            throw err;
        }
    }

    // Review gates (plan, result): publish what to review on `currentJob[kind]` and wait for the
    // panel's decision. The job stays 'processing' while waiting, so every existing panel path
    // (restore, cancel, handshake) keeps working; a non-null `plan` / `result` marks the wait.
    awaitReview(kind, jobId, payload) {
        return new Promise((resolve) => {
            this.pendingReview = { kind, jobId, resolve };
            this.currentJob[kind] = payload;
            this.currentJob.reviewStartedAt = Date.now();
            this.currentJob.backgroundNotice = '';
            this.addLog(kind === 'plan'
                ? 'Folder plan ready — review it, then approve to start organizing.'
                : 'Organized folders ready — review them, then save the results.');
            this.flushState();
            this.notify('review', { kind });
        });
    }

    resolveReview(kind, decision, data = {}) {
        const pending = this.pendingReview;
        if (!['approve', 'regenerate', 'cancel'].includes(decision)) return;
        if (!pending || pending.kind !== kind || pending.jobId !== this.currentJob.id) return;
        if (kind === 'result' && decision === 'regenerate') return;
        this.pendingReview = null;
        this.currentJob[kind] = null;
        if (Number.isFinite(this.currentJob.reviewStartedAt)) {
            this.currentJob.pausedMs += Math.max(0, Date.now() - this.currentJob.reviewStartedAt);
            this.currentJob.reviewStartedAt = null;
        }
        const label = kind === 'plan' ? 'Plan' : 'Result review';
        this.addLog(decision === 'regenerate'
            ? 'Plan rejected — generating a new one.'
            : decision === 'approve' ? `${label} approved.` : `${label} cancelled.`);
        this.flushState();
        pending.resolve({ decision, ...data });
    }

    resolvePlan(decision, plan) {
        this.resolveReview('plan', decision, plan ? { plan } : {});
    }

    resolveResult(decision, ops) {
        this.resolveReview('result', decision, Array.isArray(ops) ? { ops } : {});
    }

    cancelJob() {
        if (this.pendingReview) this.resolveReview(this.pendingReview.kind, 'cancel');
        if (this.organizer) {
            this.organizer.cancel();
        }
        this.currentJob.status = 'idle';
        this.currentJob.progress = 0;
        this.currentJob.startedAt = null;
        this.currentJob.pausedMs = 0;
        this.currentJob.reviewStartedAt = null;
        this.currentJob.backgroundNotice = '';
        this.currentJob.generatedSchema = null;
        this.addLog('Cancellation requested — process cancelled.');
        this.stopKeepAlive();
        this.flushState();
        this.notify('cancelled', {});
    }

    resetJob() {
        this.cancelJob();
        this.cachedResults = null;
        this.currentJob = {
            id: null,
            status: 'idle',
            progress: 0,
            startedAt: null,
            pausedMs: 0,
            reviewStartedAt: null,
            logs: [],
            activeDateSpan: null,
            backgroundNotice: '',
            errorMsg: '',
            stats: null,
            count: null,
            completedAt: null,
            plan: null,
            result: null,
            generatedSchema: null
        };
        // The idle snapshot flushState() writes below replaces activeJobState,
        // so only the cached results need an explicit removal here.
        if (typeof chrome !== 'undefined' && chrome.storage?.session) {
            try {
                chrome.storage.session.remove(['organizedData']);
            } catch {
                // Ignore removal error
            }
        }
        this.flushState();
    }
}

export const jobRunner = new BackgroundJobRunner();
