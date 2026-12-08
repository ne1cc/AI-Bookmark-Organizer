import { getBookmarks, findOrCreateFolder, clearFolderCache, shouldCreateSubFolder, moveBookmark, removeBookmark, getBookmarkChildren, getOtherBookmarksRootId, flattenBookmarks } from './bookmarks';
import { generateSchema, generateInferredSchema, normalizeSchema, compileSchemaIndex, classificationModelFor, classifyBatch, classifyRehomeBatch, classifyDetailBatch, generateDetailSchemas, fallbackCategoryForSchema, normalizeClassificationForSchema, SCHEMA_SAMPLE_LIMIT, DETAIL_CLASSIFICATION_BATCH_SIZE, isNetworkError, isRateLimitError, retryCause } from './ai';
import { downloadBookmarks } from './bookmarks_export';
import { reconcileSubcategories, groupEligibleDetailCandidates, reconcileDetailCategories, canonicalKey, isExemptCategory } from './reconcile';
import { buildRows, applyOps, detailStats } from './resultEditor';
import { buildAuthoritativeSchema, buildFallbackSchema } from './defaultSchema';
import { shouldCreateDetailFolder } from './subcategoryIdentity';
import { isAlphaOrder, isAlphaDescOrder, sortFlat, sortWithinFolders } from './sorting';
export { getBookmarkDomain } from './sorting';

// Detail-classification chunks are small, uniform requests, so they run
// through a worker pool with bounded concurrency (2) to avoid exhausting
// free-tier rate limits (15 RPM) and triggering cascading 60s backoffs.
const DETAIL_CLASSIFICATION_CONCURRENCY = 2;

// Main classification pass: 4 concurrent requests for throughput.
const CLASSIFY_CONCURRENCY = 4;

const PARTIAL_CANCEL_MESSAGE = 'Cancelled — bookmarks partially reorganized. Run again to finish.';
const HALT_CANCEL_MESSAGE = 'Cancelled — halting operations.';

const PLAN_DECISIONS = new Set(['approve', 'regenerate', 'cancel']);
const RESULT_DECISIONS = new Set(['approve', 'cancel']);

// Replays applied result-review edits over category names: new name -> name before the review.
// A category merged into another disappears.
function aliasCategories(ops) {
    const aliases = new Map();
    for (const { op, path, to } of ops) {
        if (path.length !== 1 || (op !== 'rename' && op !== 'merge')) continue;
        const original = aliases.get(path[0]) ?? path[0];
        aliases.delete(path[0]);
        if (op === 'rename') aliases.set(to.trim(), original);
    }
    return aliases;
}

// Schema order first; a category renamed at the result review takes its original's place,
// and any other new name follows in first-seen order. Entries are ordered by rank because
// the browser reorders category folders by key order.
function rankCategories(categories, records, aliases) {
    const schemaRank = new Map(categories.map((category, index) => [category.name, index]));
    const rank = new Map(schemaRank);
    let next = schemaRank.size;
    for (const { category } of records) {
        const aliased = schemaRank.get(aliases.get(category));
        if (aliased !== undefined) rank.set(category, aliased);
        else if (!rank.has(category)) rank.set(category, next++);
    }
    return new Map([...rank].sort((a, b) => a[1] - b[1]));
}

const sliceBatches = (items, size) => {
    const batches = [];
    for (let i = 0; i < items.length; i += size) {
        batches.push({ index: batches.length, batchData: items.slice(i, i + size) });
    }
    return batches;
};

// Fast reachability probe for URLs using no-cors and an aggressive timeout.
// Resolves true for reachable or indeterminate hosts; returns false only on DNS/network failure or timeout.
export async function checkUrlReachable(url, timeoutMs = 2500) {
    if (!url || typeof url !== 'string' || !url.startsWith('http')) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("check timeout")), timeoutMs);
    try {
        await fetch(url, { method: 'HEAD', mode: 'no-cors', signal: controller.signal });
        return true;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

// Detail classification returns clones of the original bookmark records. Keep
// assignments tied to that record and its reconciled parent pair so duplicate
// URLs cannot overwrite one another. File records carry a run-scoped ordinal
// because they do not reliably have a browser bookmark id.
const isStableRecordId = (value) =>
    (typeof value === 'string' && value.trim().length > 0) || (typeof value === 'number' && Number.isFinite(value));

function detailAssignmentKey(item) {
    const category = typeof item?.category === 'string' ? item.category.trim().toLowerCase() : '';
    const subCategory = typeof item?.sub_category === 'string' ? item.sub_category.trim().toLowerCase() : '';
    const stableId = isStableRecordId(item?.id) ? item.id : isStableRecordId(item?.key) ? item.key : undefined;
    const ordinal = Number.isInteger(item?._detailRunOrdinal) ? item._detailRunOrdinal : null;
    const recordKey = stableId === undefined
        ? `ordinal:${ordinal ?? `url:${typeof item?.url === 'string' ? item.url : ''}`}`
        : `id:${String(stableId).trim()}`;
    return `${category}\u0000${subCategory}\u0000${recordKey}`;
}

function retainDetailRunOrdinals(classified, sourceRecords) {
    return classified.map((item, index) => {
        if (Number.isInteger(item?._detailRunOrdinal)) return item;
        const ordinal = sourceRecords[index]?._detailRunOrdinal;
        return Number.isInteger(ordinal) ? { ...item, _detailRunOrdinal: ordinal } : item;
    });
}

function canonicalDetailGroupKey(rawKey) {
    if (typeof rawKey !== 'string') return '';
    const [category, subCategory] = rawKey.split('\u0000', 2);
    if (subCategory === undefined) return '';
    return `${canonicalKey(category)}\u0000${canonicalKey(subCategory)}`;
}

// Concurrently probes bookmark URLs in parallel chunks so verification completes in seconds.
// Dead/unreachable links are segregated to Archive -> Broken Links to bypass AI classification.
export async function filterReachableBookmarks(bookmarks, onProgress, isCancelled) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { activeLinks: bookmarks, deadLinks: [] };
    }

    const activeLinks = [];
    const deadLinks = [];
    const total = bookmarks.length;
    let completed = 0;

    const concurrency = 15;
    let currentIndex = 0;

    const worker = async () => {
        while (currentIndex < total && !isCancelled()) {
            const idx = currentIndex++;
            const item = bookmarks[idx];
            const isReachable = await checkUrlReachable(item.url);
            if (isReachable) {
                activeLinks.push(item);
            } else {
                deadLinks.push({
                    ...item,
                    category: 'Archive',
                    sub_category: 'Broken Links'
                });
            }
            completed++;
            if (completed % 25 === 0 || completed === total) {
                onProgress({
                    status: 'info',
                    message: `Checking link reachability: ${completed}/${total}...`
                });
            }
        }
    };

    const workers = [];
    for (let i = 0; i < Math.min(concurrency, total); i++) {
        workers.push(worker());
    }
    await Promise.all(workers);

    return { activeLinks, deadLinks };
}

// Keep the oldest copy per exact URL (README promise); undated copies count as
// newest, ties go to the earliest input. Survivors keep input order for callers.
export function removeDuplicateUrls(bookmarks) {
    const keep = new Map(); // url -> { bookmark, age }
    for (const bookmark of bookmarks) {
        const age = getBookmarkTimestamp(bookmark) || Infinity;
        const current = keep.get(bookmark.url);
        if (!current || age < current.age) keep.set(bookmark.url, { bookmark, age });
    }
    const survivors = new Set();
    for (const entry of keep.values()) survivors.add(entry.bookmark);
    return bookmarks.filter((bookmark) => survivors.has(bookmark));
}

// Browser-mode provenance index (spec §7): exact-URL groups, oldest dateAdded wins,
// id breaks ties. Survivor = group head; everything else is a doomed duplicate.
// Firefox ids are non-numeric strings, so fall back to string order there.
function compareIds(a, b) {
    const na = Number(a);
    const nb = Number(b);
    if (a !== '' && b !== '' && Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a).localeCompare(String(b));
}

export function buildUrlIndex(links) {
    const index = new Map();
    for (const link of links) {
        if (!link.url) continue;
        if (!index.has(link.url)) index.set(link.url, []);
        const rawDate = Number(link.dateAdded);
        // Undated nodes count as newest (Infinity) so dated copies survive dedupe.
        const dateAdded = Number.isFinite(rawDate) && rawDate > 0 ? rawDate : Infinity;
        index.get(link.url).push({ id: link.id, dateAdded });
    }
    for (const group of index.values()) {
        if (group.length > 1) {
            group.sort((a, b) => (a.dateAdded === b.dateAdded ? 0 : a.dateAdded - b.dateAdded) || compareIds(a.id, b.id));
        }
    }
    return index;
}

export function dedupeFromIndex(links, urlIndex) {
    const survivorIds = new Set();
    for (const group of urlIndex.values()) {
        if (group.length > 0 && group[0].id !== undefined) survivorIds.add(String(group[0].id));
    }
    const survivors = [];
    const doomed = [];
    for (const link of links) {
        if (link.id === undefined) { survivors.push(link); continue; }
        if (survivorIds.has(String(link.id))) survivors.push(link);
        else doomed.push(link);
    }
    return { survivors, doomed, duplicatesRemoved: doomed.length };
}

// Standalone one-click duplicate removal for browser bookmarks.
// Scans full bookmark hierarchy, archives a pre-write backup to storage,
// and deletes duplicate nodes while preserving the oldest occurrence.
export async function removeBrowserDuplicates({ snapshot = true } = {}) {
    const tree = await getBookmarks();
    if (!tree || tree.length === 0) {
        return { totalScanned: 0, duplicatesRemoved: 0, failedCount: 0 };
    }

    const allLinks = flattenBookmarks(tree);
    if (!allLinks || allLinks.length === 0) {
        return { totalScanned: 0, duplicatesRemoved: 0, failedCount: 0 };
    }

    const urlIndex = buildUrlIndex(allLinks);
    const { survivors, doomed, duplicatesRemoved } = dedupeFromIndex(allLinks, urlIndex);

    if (duplicatesRemoved === 0 || !doomed || doomed.length === 0) {
        return { totalScanned: allLinks.length, duplicatesRemoved: 0, failedCount: 0 };
    }

    if (snapshot && typeof chrome !== 'undefined' && chrome?.storage?.local) {
        // Fail closed: deleting without a saved backup would be unrecoverable.
        try {
            const items = [...survivors, ...doomed].map((b) => ({
                title: b.title,
                url: b.url,
                add_date: b.add_date || (b.dateAdded ? String(Math.floor(b.dateAdded / 1000)) : undefined)
            }));
            await new Promise((resolve, reject) => {
                chrome.storage.local.set(
                    { preWriteBackup: { savedAt: Date.now(), count: items.length, items } },
                    () => {
                        if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message));
                        else resolve();
                    }
                );
            });
        } catch (err) {
            const error = new Error(`Backup failed — nothing was deleted. (${err?.message || err})`);
            error.backupFailed = true;
            throw error;
        }
    }

    let failedCount = 0;
    for (const node of doomed) {
        try {
            await removeBookmark(node.id);
        } catch {
            failedCount++;
        }
    }

    return {
        totalScanned: allLinks.length,
        duplicatesRemoved: doomed.length - failedCount,
        failedCount
    };
}

export {
    getBookmarkTimestamp,
    calculateDateSpan,
    getMonthYearBucket,
    sortMonthYearBuckets,
    getStandardizedOutputLabel
} from '../utils/dates';
import {
    getBookmarkTimestamp,
    calculateDateSpan,
    getMonthYearBucket,
    sortMonthYearBuckets,
    getStandardizedOutputLabel
} from '../utils/dates';


export class OrganizerService {
    constructor(apiKey, categories, onProgress, model = "google/gemini-3.5-flash-lite", subfolderTarget = "medium", sortAlphabetically = true, removeDuplicates = true, cleanTitles = false, flatDateSort = false, dateSortOrder = "desc", schemaSortOrder = undefined, inferCategoriesOrFileDownload = true) {
        this.apiKey = apiKey;
        this.categories = categories;
        const rawOnProgress = onProgress || (() => { });
        this.onProgress = (data) => {
            if (!data) return;
            const payload = { ...data };
            if (typeof payload.percent === 'number' && payload.status !== 'done') {
                payload.percent = Math.min(99, Math.max(0, Math.round(payload.percent)));
            }
            rawOnProgress(payload);
        };
        this.model = model;
        this.classificationModel = classificationModelFor(model);
        this.subfolderTarget = subfolderTarget;
        this.removeDuplicates = removeDuplicates;
        this.cleanTitles = cleanTitles;
        this.flatDateSort = flatDateSort;
        this.dateSortOrder = dateSortOrder; // 'desc' (newest first) or 'asc' (oldest first)
        // The panel supplies a deferred handler so a native Save As dialog
        // cannot delay the state transition that follows start(). Direct
        // service callers retain the historical immediate export behavior.
        this.fileDownload = typeof inferCategoriesOrFileDownload === 'function' ? inferCategoriesOrFileDownload : undefined;
        this.inferCategories = typeof inferCategoriesOrFileDownload === 'boolean'
            ? inferCategoriesOrFileDownload
            : true;

        // schemaSortOrder can be 'alpha', 'date-desc', 'date-asc', 'domain', or 'none'
        if (schemaSortOrder !== undefined) {
            this.schemaSortOrder = schemaSortOrder;
            this.sortAlphabetically = schemaSortOrder === 'alpha';
        } else {
            this.sortAlphabetically = sortAlphabetically;
            this.schemaSortOrder = sortAlphabetically ? 'alpha' : 'none';
        }

        this.batchSize = 50;
        this.isCancelled = false;
        this.stats = {
            total: 0,
            duplicatesRemoved: 0,
            deadLinksArchived: 0,
            categoriesCount: 0,
            categoryBreakdown: {},
            isFlat: flatDateSort,
            dateSortOrder,
            schemaSortOrder: this.schemaSortOrder,
            dateSpan: null,
            failedMoves: []
            ,detailFoldersCount: 0, detailedSubcategories: 0
        };
        this.failedMoves = [];
        this.snapshotProvider = null;
        // Optional pause between planning and applying: (schema, error | null) resolves
        // { decision: 'approve' | 'regenerate' | 'cancel', plan? } (plan: the edited plan).
        this.planReviewer = null;
        // Optional pause before sorting and writing: (rows, error | null) resolves
        // { decision: 'approve' | 'cancel', ops? } (ops: edits to apply to the folders).
        this.resultReviewer = null;
        // Category renames made at the result review: new name -> name in the schema.
        this.categoryAliases = new Map();
    }

    cancel() {
        this.isCancelled = true;
    }

    isInferenceMode() {
        return Boolean(this.inferCategories);
    }

    async moveItems(pairs, basePercent = 90, maxPercent = 97) {
        const WRITE_CHUNK_SIZE = 15;
        for (let i = 0; i < pairs.length; i += WRITE_CHUNK_SIZE) {
            if (this.isCancelled) break;
            const chunk = pairs.slice(i, i + WRITE_CHUNK_SIZE);
            await Promise.all(chunk.map(({ item, parentId }) => this.safeMove(item, parentId)));
            const moved = Math.min(pairs.length, i + chunk.length);
            if (pairs.length > 0) {
                const movePct = Math.min(maxPercent, Math.round(basePercent + (moved / pairs.length) * (maxPercent - basePercent)));
                this.onProgress({
                    status: 'processing',
                    message: `Moving bookmarks in browser (${moved}/${pairs.length})...`,
                    percent: movePct
                });
            }
        }
    }

    async safeMove(item, parentId) {
        if (this.isCancelled) return;
        if (item.id === undefined) {
            this.failedMoves.push({ title: item.title, reason: 'bookmark node id missing' });
            return;
        }
        if (item.parentId === parentId) return; // already home — keeps re-runs idempotent (G4)
        try {
            await moveBookmark(item.id, { parentId });
        } catch (err) {
            this.failedMoves.push({ title: item.title, reason: err?.message || String(err) });
        }
    }

    async removeDoomedDuplicates() {
        // Chunked like moveItems: parallel removes within a chunk, sequential
        // chunks, so hundreds of duplicates do not delete one round-trip at a
        // time.
        const WRITE_CHUNK_SIZE = 15;
        const doomed = this.doomedDuplicates || [];
        for (let i = 0; i < doomed.length; i += WRITE_CHUNK_SIZE) {
            if (this.isCancelled) break;
            const chunk = doomed.slice(i, i + WRITE_CHUNK_SIZE);
            await Promise.all(chunk.map(async (node) => {
                try {
                    await removeBookmark(String(node.id));
                } catch (err) {
                    this.failedMoves.push({ title: node.title, reason: `duplicate remove failed: ${err?.message || err}` });
                }
            }));
        }
    }

    // Phase B: after every node is home, restore the expected order within
    // each folder by moving ONLY the nodes that are misplaced (spec G4).
    async reorderFolder(parentId, expectedIds) {
        if (this.isCancelled || expectedIds.length === 0) return;
        let children;
        try {
            children = await getBookmarkChildren(parentId);
        } catch {
            return;
        }
        const order = children.map(c => String(c.id));
        const present = new Set(order);
        let targetIndex = 0;
        for (let i = 0; i < expectedIds.length; i++) {
            if (this.isCancelled) break;
            const want = String(expectedIds[i]);
            if (order[targetIndex] === want) {
                targetIndex++;
                continue;
            }
            if (!present.has(want)) continue;
            const pos = order.indexOf(want, targetIndex);
            if (pos === -1) continue;
            try {
                await moveBookmark(want, { parentId, index: targetIndex });
                order.splice(pos, 1);
                order.splice(targetIndex, 0, want);
            } catch (err) {
                this.failedMoves.push({ title: want, reason: `reorder failed: ${err?.message || err}` });
                continue;
            }
            targetIndex++;
        }
    }

    async prepareSnapshot(survivors, doomedDuplicates) {
        if (!this.snapshotProvider) {
            this.snapshotProvider = async (surv, doomed) => {
                // No filename: the exporter keeps its organized_bookmarks.html default (spec §8).
                // saveAs: false — a Save-As dialog on every organize run would be hostile.
                await downloadBookmarks([...surv, ...doomed], undefined, { saveAs: false });
            };
        }
        this.onProgress({ status: 'info', message: 'Saving a backup before touching your bookmarks (restores content and dates, not the previous folder layout)...' });
        try {
            await this.snapshotProvider(survivors, doomedDuplicates);
            return true;
        } catch (err) {
            this.onProgress({ status: 'error', message: `Backup failed — organize cancelled before touching your bookmarks. (${err?.message || err})` });
            return false;
        }
    }

    async classifyWithSubdivision(batchData, schema, label = '') {
        if (this.isCancelled) return [];

        try {
            return await classifyBatch(
                batchData,
                this.apiKey,
                schema,
                this.classificationModel,
                this.cleanTitles,
                () => this.isCancelled,
                ({ delayMs, isRateLimit, error }) => {
                    const sec = Math.ceil(delayMs / 1000);
                    this.onProgress({
                        status: 'warning',
                        message: isRateLimit
                            ? `Rate limit reached (429). Pausing for ${sec}s before retrying batch ${label}...`
                            : `${retryCause(error)} on batch ${label}. Retrying in ${sec}s...`
                    });
                }
            );
        } catch (err) {
            if (this.isCancelled || err?.isCancelled) {
                return [];
            }

            // Permanent errors (400-404), network dropouts/timeouts, rate limits (429),
            // and server gateway errors (500/502/503/504) cannot be resolved by splitting the batch.
            // Avoid pointless recursive subdivision that stalls organization with exponential retries.
            const isPermanentApiError = [400, 401, 403, 404].includes(err?.statusCode);
            const isNetwork = isNetworkError(err);
            const isRateLimit = isRateLimitError(err);
            const isServerUnavailable = [500, 502, 503, 504].includes(err?.statusCode);

            const canSubdivide = batchData.length > 5 &&
                                 !isPermanentApiError &&
                                 !isNetwork &&
                                 !isRateLimit &&
                                 !isServerUnavailable;

            if (canSubdivide) {
                const mid = Math.ceil(batchData.length / 2);
                this.onProgress({
                    status: 'info',
                    message: `Splitting batch ${label} (${batchData.length} items) into smaller chunks of ${mid} to ensure 100% classification...`
                });
                const left = await this.classifyWithSubdivision(batchData.slice(0, mid), schema, `${label}.1`);
                const right = await this.classifyWithSubdivision(batchData.slice(mid), schema, `${label}.2`);
                return [...left, ...right];
            }

            console.error(`Batch ${label} failed on second pass:`, err);
            const fallbackCategory = fallbackCategoryForSchema(schema);
            this.onProgress({
                status: 'warning',
                message: isNetwork
                    ? `Batch ${label} could not be classified due to network issues (${err.message}). Its ${batchData.length} bookmarks were filed under ${fallbackCategory} → General so none are lost.`
                    : `Batch ${label} could not be classified (${err.message}). Its ${batchData.length} bookmarks were filed under ${fallbackCategory} → General so none are lost.`
            });
            return batchData.map(b => ({
                ...b,
                category: fallbackCategory,
                sub_category: 'General'
            }));
        }
    }

    async runPool(count, limit, worker) {
        let next = 0;
        const lane = async () => {
            while (next < count && !this.isCancelled) {
                await worker(next++);
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, count) }, lane));
    }

    // One-line shape of the structure the run will actually use, so a thin
    // schema is visible in the log before thousands of bookmarks are filed
    // against it.
    describeSchema(schema) {
        const categories = Array.isArray(schema?.categories) ? schema.categories : [];
        const subTotal = categories.reduce((sum, c) => sum + (c.sub_categories?.length || 0), 0);
        const avg = categories.length > 0 ? (subTotal / categories.length).toFixed(1) : '0';
        return `Schema: ${categories.length} categories, ${subTotal} subcategories (avg ${avg} per category).`;
    }

    // Second chance at a usable schema before giving up and using built-in
    // defaults (or failing in inference mode). Halving the sample relieves the
    // token/timeout pressure that breaks large collections, and the balanced
    // tier asks for less than Detailed.
    async retrySchemaOnSmallerSample(activeLinks, inferenceMode = false) {
        if (this.isCancelled) return null;
        // Halve the sample limit rather than slicing the head off the list:
        // exports are grouped by folder, so the first N bookmarks are one
        // corner of the collection. generateSchema spaces the sample itself.
        const reducedLimit = Math.max(1, Math.floor(SCHEMA_SAMPLE_LIMIT / 2));
        const sampleSize = Math.min(reducedLimit, activeLinks.length);

        this.onProgress({
            status: 'info',
            message: `Retrying schema generation on a smaller sample of ${sampleSize.toLocaleString()} bookmarks...`
        });

        try {
            const onSchemaRetry = ({ delayMs, isRateLimit, isSchemaCorrection, error }) => {
                if (isSchemaCorrection) {
                    this.onProgress({
                        status: 'warning',
                        message: `The first folder structure was too flat (${error.message}) — asking the AI to try again with specifics.`
                    });
                    return;
                }
                const sec = Math.ceil(delayMs / 1000);
                this.onProgress({
                    status: 'warning',
                    message: isRateLimit
                        ? `Rate limit reached (429). Pausing for ${sec}s before retrying schema generation...`
                        : `${retryCause(error)} during schema generation. Retrying in ${sec}s...`
                });
            };
            const schema = inferenceMode
                ? await generateInferredSchema(
                    activeLinks,
                    this.apiKey,
                    this.model,
                    'medium',
                    () => this.isCancelled,
                    onSchemaRetry,
                    reducedLimit
                )
                : await generateSchema(
                    activeLinks,
                    this.apiKey,
                    this.categories,
                    this.model,
                    'medium',
                    () => this.isCancelled,
                    onSchemaRetry,
                    reducedLimit
                );

            this.onProgress({ status: 'success', message: 'Schema generation succeeded on the smaller sample.' });
            return schema;
        } catch (retryErr) {
            if (this.isCancelled || retryErr?.isCancelled) return null;
            console.error('Reduced-sample schema generation also failed:', retryErr);
            this.onProgress({ status: 'warning', message: `Reduced-sample retry also failed: ${retryErr.message}` });
            return null;
        }
    }

    calculateAdaptiveBatchSize(totalBookmarks) {
        // Heavy models (pro tier) get smaller batches; routed Hydrogen runs bulk classification on Flash Lite.
        const isProModel = /pro|hydrogen/i.test(this.classificationModel || this.model);

        if (totalBookmarks < 50) {
            return isProModel ? 20 : 30;
        } else if (totalBookmarks < 200) {
            return isProModel ? 30 : 45;
        } else {
            return isProModel ? 40 : 50;
        }
    }

    async readInput(fileBookmarks) {
        let allLinks = [];

        if (fileBookmarks) {
            this.onProgress({ status: 'info', message: 'Processing uploaded file...' });
            allLinks = fileBookmarks;
        } else {
            this.onProgress({ status: 'info', message: 'Reading bookmarks (Browser)...' });
            const tree = await getBookmarks();

            const traverse = (nodes) => {
                for (const node of nodes) {
                    if (node.url) {
                        if (node.url.startsWith('http')) {
                            allLinks.push({
                                title: node.title,
                                url: node.url,
                                id: node.id,
                                parentId: node.parentId,
                                dateAdded: node.dateAdded,
                                add_date: node.dateAdded ? String(Math.floor(node.dateAdded / 1000)) : undefined
                            });
                        }
                    }
                    if (node.children) {
                        traverse(node.children);
                    }
                }
            };
            traverse(tree);
        }

        // File exports have no Chrome node id. Preserve their input position
        // across classification/reconciliation so duplicate URLs remain
        // distinguishable during this run. Browser records retain the same
        // ordinal defensively but still prefer their native id above.
        if (!this.flatDateSort) {
            allLinks = allLinks.map((bookmark, ordinal) => ({ ...bookmark, _detailRunOrdinal: ordinal }));
        }
        return allLinks;
    }

    announceInput(links) {
        const initialDateSpan = calculateDateSpan(links);
        this.dateSpan = initialDateSpan;
        this.stats.dateSpan = initialDateSpan;

        this.onProgress({
            status: 'info',
            message: initialDateSpan
                ? `Found ${links.length.toLocaleString()} bookmarks (Date range: ${initialDateSpan}).`
                : `Found ${links.length.toLocaleString()} bookmarks.`,
            dateSpan: initialDateSpan,
            totalBookmarks: links.length
        });
        if (initialDateSpan) {
            this.onProgress({ status: 'info', message: `Total date range: ${initialDateSpan}`, dateSpan: initialDateSpan });
        }
    }

    dedupe(allLinks, isBrowserMode) {
        let links = allLinks;
        let duplicatesRemoved = 0;
        this.doomedDuplicates = [];
        if (this.removeDuplicates) {
            if (isBrowserMode) {
                const dedup = dedupeFromIndex(links, buildUrlIndex(links));
                links = dedup.survivors;
                this.doomedDuplicates = dedup.doomed;
                duplicatesRemoved = dedup.duplicatesRemoved;
            } else {
                links = removeDuplicateUrls(links);
                duplicatesRemoved = allLinks.length - links.length;
            }
            this.onProgress({
                status: 'info',
                message: duplicatesRemoved > 0
                    ? `Removed ${duplicatesRemoved} duplicate URL${duplicatesRemoved === 1 ? '' : 's'} from the organized result.`
                    : 'No duplicate URLs found.'
            });
        }
        if (duplicatesRemoved > 0) {
            const postDupeSpan = calculateDateSpan(links);
            if (postDupeSpan && postDupeSpan !== this.dateSpan) {
                this.dateSpan = postDupeSpan;
                this.stats.dateSpan = postDupeSpan;
                this.onProgress({
                    status: 'info',
                    message: `Date range after deduplication: ${postDupeSpan}`,
                    dateSpan: postDupeSpan
                });
            }
        }
        return { links, duplicatesRemoved };
    }

    async start(fileBookmarks = null) {
        this.stats.detailFoldersCount = 0;
        this.stats.detailedSubcategories = 0;

        const isBrowserMode = !fileBookmarks;
        const input = await this.readInput(fileBookmarks);
        this.announceInput(input);
        const { links, duplicatesRemoved } = this.dedupe(input, isBrowserMode);

        if (links.length === 0) {
            this.onProgress({ status: 'done', message: 'No bookmarks to organize.' });
            return null;
        }

        if ((!this.flatDateSort || this.cleanTitles) && typeof navigator !== 'undefined' && navigator.onLine === false) {
            this.onProgress({
                status: 'error',
                message: 'No internet connection detected. Please check your network and try again.'
            });
            return null;
        }

        const run = { links, duplicatesRemoved, isBrowserMode };
        return this.flatDateSort ? this.runFlat(run) : this.runAI(run);
    }

    cancelled(message = 'Process cancelled.') {
        this.onProgress({ status: 'warning', message });
        return null;
    }

    reportFailedMoves() {
        const n = this.failedMoves.length;
        if (n === 0) return;
        this.onProgress({ status: 'warning', message: `${n} move${n === 1 ? '' : 's'} failed and need${n === 1 ? 's' : ''} another run: ${this.failedMoves.map(f => f.title).slice(0, 5).join(', ')}${n > 5 ? '…' : ''}` });
    }

    async resolveRootFolder(labels) {
        const rootId = await getOtherBookmarksRootId(); // 'Other Bookmarks' (Chrome: '2', Firefox: 'unfiled_____')
        let rootFolder = await findOrCreateFolder(rootId, labels.rootFolderTitle);
        if (!rootFolder && labels.legacyFolderTitle) {
            rootFolder = await findOrCreateFolder(rootId, labels.legacyFolderTitle);
        }
        clearFolderCache();
        return rootFolder;
    }

    // Group by parent so each folder is reordered once (idempotent).
    // Child folders (if provided) always precede direct bookmarks inside a parent.
    async reorderByParent(movePlan, childFoldersByParent = new Map()) {
        const byFolder = new Map();
        for (const { item, parentId } of movePlan) {
            if (!byFolder.has(parentId)) byFolder.set(parentId, []);
            byFolder.get(parentId).push(item.id);
        }
        const parentIds = new Set([...childFoldersByParent.keys(), ...byFolder.keys()]);
        for (const parentId of parentIds) {
            if (this.isCancelled) break;
            const leading = childFoldersByParent.get(parentId) || [];
            const items = byFolder.get(parentId) || [];
            await this.reorderFolder(parentId, [...leading, ...items]);
        }
    }

    attachFlatStats(finalResults, { duplicatesRemoved, dateSpan, labels, categoryBreakdown = {} }) {
        this.stats = {
            total: finalResults.length,
            duplicatesRemoved,
            deadLinksArchived: 0,
            categoriesCount: Object.keys(categoryBreakdown).length,
            categoryBreakdown,
            isFlat: true,
            dateSortOrder: this.dateSortOrder,
            dateSpan,
            failedMoves: this.failedMoves,
            folderTitle: labels.rootFolderTitle,
            tierLabel: labels.tierLabel,
            detailFoldersCount: 0,
            detailedSubcategories: 0
        };
        finalResults.stats = this.stats;
        finalResults.filename = labels.downloadFilename;
    }

    async cleanFlatTitles(links) {
        if (!(this.cleanTitles && this.apiKey)) return links;

        this.onProgress({ status: 'info', message: 'Cleaning bookmark titles with AI...' });
        const dummySchema = { categories: [{ name: 'Bookmarks', sub_categories: [] }] };
        const batches = sliceBatches(links, this.calculateAdaptiveBatchSize(links.length));

        const cleanedBatches = new Array(batches.length);
        for (let i = 0; i < batches.length; i++) {
            if (this.isCancelled) break;
            this.onProgress({
                status: 'processing',
                message: `Cleaning titles (batch ${i + 1}/${batches.length})...`,
                percent: Math.round(5 + (i / batches.length) * 20)
            });
            cleanedBatches[i] = await this.classifyWithSubdivision(batches[i].batchData, dummySchema, `${i + 1}`);
        }
        if (this.isCancelled) return this.cancelled();
        return cleanedBatches.flat().filter(Boolean);
    }

    writeFlatFile(finalResults, { duplicatesRemoved, dateSpan, labels, isAlpha }) {
        this.attachFlatStats(finalResults, { duplicatesRemoved, dateSpan, labels });
        const fileMsg = isAlpha
            ? `Generating alphabetical file (${labels.badge})...`
            : `Generating chronological file${dateSpan ? ` (${dateSpan})` : ''}...`;
        this.onProgress({ status: 'processing', message: fileMsg, percent: 95, dateSpan });
        (this.fileDownload || downloadBookmarks)(finalResults);
    }

    // Shared tail of both browser flat writes: move, drop duplicates, reorder.
    async writeFlatPlan(movePlan, finalizingMessage) {
        if (!this.isCancelled) {
            await this.moveItems(movePlan, 35, 95);
        }
        if (!this.isCancelled) {
            this.onProgress({ status: 'processing', message: finalizingMessage, percent: 96 });
            await this.removeDoomedDuplicates();
        }
        await this.reorderByParent(movePlan);
    }

    // Returns true when written, null when the run was stopped.
    async placeFlatAlpha(finalResults, { duplicatesRemoved, dateSpan, labels }) {
        // Browser mode (no file uploaded): flat alphabetical order directly into root folder
        this.attachFlatStats(finalResults, { duplicatesRemoved, dateSpan, labels });
        this.onProgress({
            status: 'processing',
            message: `Saving ${finalResults.length.toLocaleString()} alphabetical bookmarks (${labels.badge}) to browser...`,
            percent: 35,
            dateSpan
        });
        if (!await this.prepareSnapshot(finalResults, this.doomedDuplicates || [])) return null;
        const rootFolder = await this.resolveRootFolder(labels);

        const movePlan = finalResults.map(item => ({ item, parentId: rootFolder.id }));
        await this.writeFlatPlan(movePlan, 'Finalizing alphabetical order...');
        return true;
    }

    // Returns true when written, null when the run was stopped.
    async placeFlatByMonth(finalResults, { duplicatesRemoved, dateSpan, labels }) {
        // Browser mode (no file uploaded): bucket into MECE Month & Year tiers
        const isDesc = this.dateSortOrder !== 'asc';
        const bucketMap = new Map();
        for (const item of finalResults) {
            const bucket = getMonthYearBucket(item);
            item.category = bucket;
            if (!bucketMap.has(bucket)) bucketMap.set(bucket, []);
            bucketMap.get(bucket).push(item);
        }

        const categoryBreakdown = {};
        bucketMap.forEach((items, bucket) => {
            categoryBreakdown[bucket] = items.length;
        });
        this.attachFlatStats(finalResults, { duplicatesRemoved, dateSpan, labels, categoryBreakdown });

        this.onProgress({ status: 'processing', message: `Saving ${finalResults.length.toLocaleString()} chronological bookmarks${dateSpan ? ` (${dateSpan})` : ''} to browser...`, percent: 35, dateSpan });
        if (!await this.prepareSnapshot(finalResults, this.doomedDuplicates || [])) return null;
        const rootFolder = await this.resolveRootFolder(labels);

        // Sort month-year buckets chronologically
        const movePlan = [];
        const bucketFolderIds = [];
        for (const bucketName of sortMonthYearBuckets(Array.from(bucketMap.keys()), isDesc)) {
            if (this.isCancelled) break;
            const bucketFolder = await findOrCreateFolder(rootFolder.id, bucketName);
            if (bucketFolder?.id != null) bucketFolderIds.push(bucketFolder.id);
            for (const item of bucketMap.get(bucketName) || []) {
                movePlan.push({ item, parentId: bucketFolder.id });
            }
        }

        await this.writeFlatPlan(movePlan, 'Finalizing chronological order...');
        if (!this.isCancelled && rootFolder?.id && bucketFolderIds.length > 0) {
            await this.reorderFolder(rootFolder.id, bucketFolderIds);
        }
        return true;
    }

    async runFlat({ links, duplicatesRemoved, isBrowserMode }) {
        const processedLinks = await this.cleanFlatTitles(links);
        if (!processedLinks) return null;

        // Ensure no categories/folders are attached by default
        const finalResults = processedLinks.map((b, idx) => ({
            ...b,
            _origIndex: idx,
            category: null,
            sub_category: null
        }));

        // Alphabetical vs Chronological sort
        const isAlpha = isAlphaOrder(this.dateSortOrder);
        const isAlphaDesc = isAlphaDescOrder(this.dateSortOrder);

        if (isAlpha) {
            this.onProgress({
                status: 'processing',
                message: `Sorting ${finalResults.length} bookmarks alphabetically (${isAlphaDesc ? 'Z–A' : 'A–Z'})...`,
                percent: 30
            });
        } else {
            const isDesc = this.dateSortOrder !== 'asc'; // default 'desc' (newest first)
            this.onProgress({
                status: 'processing',
                message: `Sorting ${finalResults.length} bookmarks chronologically (${isDesc ? 'Newest First' : 'Oldest First'})...`,
                percent: 30
            });
        }
        sortFlat(finalResults, this.dateSortOrder);

        finalResults.isFlat = true;

        const dateSpan = calculateDateSpan(finalResults) || this.dateSpan;
        this.dateSpan = dateSpan;
        if (dateSpan) {
            this.onProgress({ status: 'info', message: `Date range: ${dateSpan}`, dateSpan });
        }

        const labels = getStandardizedOutputLabel({
            flatDateSort: true,
            dateSortOrder: this.dateSortOrder,
            date: new Date()
        });

        const output = { duplicatesRemoved, dateSpan, labels };
        if (!isBrowserMode) {
            this.writeFlatFile(finalResults, { ...output, isAlpha });
        } else {
            const placed = isAlpha
                ? await this.placeFlatAlpha(finalResults, output)
                : await this.placeFlatByMonth(finalResults, output);
            if (!placed) return null;
        }

        if (this.isCancelled) return this.cancelled(PARTIAL_CANCEL_MESSAGE);

        this.reportFailedMoves();
        this.onProgress({ status: 'done', message: 'Organization complete!' });
        return finalResults;
    }

    async designSchema(links) {
        const inferenceMode = this.isInferenceMode();
        if (!inferenceMode && this.categories && this.categories.length > 0) {
            this.onProgress({ status: 'processing', message: `Using ${this.categories.length} hard-coded categories — designing subfolder structure...`, percent: 5 });
        } else {
            this.onProgress({ status: 'processing', message: 'Analyzing bookmarks to generate categories automatically...', percent: 5 });
        }
        if (links.length > SCHEMA_SAMPLE_LIMIT) {
            this.onProgress({
                status: 'info',
                message: `Large collection: designing the folder structure from a sample of ${SCHEMA_SAMPLE_LIMIT.toLocaleString()} of ${links.length.toLocaleString()} bookmarks. All bookmarks will still be classified.`
            });
        }

        let schema;
        let usedFallback = false;
        try {
            const schemaRetryReporter = ({ delayMs, isRateLimit, isSchemaCorrection, error }) => {
                // The corrective round-trip is not a transport failure:
                // reporting it as one hides the only signal that says
                // why the structure came back flat.
                if (isSchemaCorrection) {
                    this.onProgress({
                        status: 'warning',
                        message: `The first folder structure was too flat (${error.message}) — asking the AI to try again with specifics.`
                    });
                    return;
                }
                const sec = Math.ceil(delayMs / 1000);
                this.onProgress({
                    status: 'warning',
                    message: isRateLimit
                        ? `Rate limit reached (429). Pausing for ${sec}s before retrying schema generation...`
                        : `${retryCause(error)} during schema generation. Retrying in ${sec}s...`
                });
            };
            schema = inferenceMode
                ? await generateInferredSchema(
                    links, this.apiKey, this.model, this.subfolderTarget,
                    () => this.isCancelled, schemaRetryReporter
                )
                : await generateSchema(
                    links, this.apiKey, this.categories, this.model, this.subfolderTarget,
                    () => this.isCancelled, schemaRetryReporter
                );
        } catch (err) {
            if (this.isCancelled || err?.isCancelled) {
                return this.cancelled();
            }

            if (inferenceMode) {
                // Only retry on a smaller sample when the first attempt actually exceeded it.
                const reducedLimit = Math.max(1, Math.floor(SCHEMA_SAMPLE_LIMIT / 2));
                if (links.length > reducedLimit) {
                    console.error('Inferred schema generation failed, retrying on smaller sample:', err);
                    this.onProgress({ status: 'warning', message: `Schema generation failed: ${err.message}` });
                    schema = await this.retrySchemaOnSmallerSample(links, true);
                }
                if (!schema) {
                    if (this.isCancelled) return this.cancelled();
                    this.onProgress({
                        status: 'error',
                        message: `Could not infer categories from your bookmarks: ${err.message}`
                    });
                    throw err;
                }
            } else {
                console.error('Schema generation failed, falling back to curated default folders:', err);
                this.onProgress({ status: 'warning', message: `Schema generation failed: ${err.message}` });

                // A schema-less run is what filed every bookmark under "General".
                // Retry once on a smaller sample and the default granularity —
                // a token ceiling or an over-ambitious structure is the common
                // cause, and both ease off with less input.
                schema = await this.retrySchemaOnSmallerSample(links);

                if (!schema) {
                    const { schema: fallback, curatedCount, carriedCount } = buildFallbackSchema(this.categories, err?.partialSchema);
                    schema = fallback;
                    usedFallback = true;

                    // `status` is a lifecycle signal in both consumers, not a
                    // log severity: 'error' would flip the panel to a terminal
                    // failure screen for the rest of a run that is still going,
                    // and jobRunner does not log it at all.
                    this.onProgress({
                        status: 'warning',
                        message: 'AI schema generation failed — used built-in default folders. Re-run for a structure tailored to your bookmarks.'
                    });
                    this.onProgress({
                        status: 'warning',
                        message: `Fallback structure: ${curatedCount} categor${curatedCount === 1 ? 'y' : 'ies'} from built-in defaults, ${carriedCount} salvaged from the AI response.`
                    });

                    const structureless = schema.categories.filter(c => c.sub_categories.length === 0).length;
                    if (structureless > 0) {
                        this.onProgress({
                            status: 'warning',
                            message: `${structureless} custom categor${structureless === 1 ? 'y has' : 'ies have'} no built-in subfolders — those bookmarks will sit directly in the category folder.`
                        });
                    }
                }
            }
        }

        if (this.isCancelled) {
            return this.cancelled();
        }

        // The selected categories are authoritative even when an adapter or
        // a recovery path supplies the schema. Classifiers and placement
        // below therefore share the same two-level source of truth.
        if (!inferenceMode) {
            schema = buildAuthoritativeSchema(this.categories, schema);
        }

        // Emit the one-line summary once after any fallback or authoritative
        // normalization, carrying the structured schema for the live UI card.
        const schemaPayload = Array.isArray(schema?.categories) && schema.categories.length > 0
            ? {
                inferred: inferenceMode,
                fallback: usedFallback,
                categories: schema.categories.map(cat => ({
                    name: cat.name,
                    sub_categories: Array.isArray(cat.sub_categories) ? [...cat.sub_categories] : []
                }))
            }
            : null;
        this.onProgress({
            status: 'info',
            message: this.describeSchema(schema),
            percent: 14,
            ...(schemaPayload ? { schema: schemaPayload } : {})
        });
        return schema;
    }

    async classifyAll(links, schema) {
        const total = links.length;
        let processed = 0;
        const percentDone = () => Math.min(70, Math.round(15 + (processed / total) * 55));

        const batchSize = this.calculateAdaptiveBatchSize(total);
        this.onProgress({ status: 'info', message: `Processing with adaptive batch size: ${batchSize} items/batch` });

        const batches = sliceBatches(links, batchSize);
        const results = new Array(batches.length);
        const failedBatches = [];

        await this.runPool(batches.length, CLASSIFY_CONCURRENCY, async (currentIdx) => {
            const { index, batchData } = batches[currentIdx];

            this.onProgress({
                status: 'processing',
                message: `Classifying batch ${currentIdx + 1}/${batches.length}...`,
                percent: percentDone()
            });

            try {
                const classified = await classifyBatch(
                    batchData,
                    this.apiKey,
                    schema,
                    this.classificationModel,
                    this.cleanTitles,
                    () => this.isCancelled,
                    ({ delayMs, isRateLimit, error }) => {
                        const sec = Math.ceil(delayMs / 1000);
                        this.onProgress({
                            status: 'warning',
                            message: isRateLimit
                                ? `Rate limit reached (429). Pausing for ${sec}s before retrying batch ${currentIdx + 1}...`
                                : `${retryCause(error)} on batch ${currentIdx + 1}. Retrying in ${sec}s...`
                        });
                    }
                );
                if (this.isCancelled) return;

                // Accumulate results
                results[index] = retainDetailRunOrdinals(classified, batchData);
                processed += batchData.length;
                this.onProgress({ status: 'progress', percent: percentDone(), clearNotice: true });
            } catch (err) {
                if (this.isCancelled || err?.isCancelled) return;
                console.error(`Batch ${currentIdx + 1} failed:`, err);
                failedBatches.push({ index, batchData, label: currentIdx + 1 });
                this.onProgress({ status: 'warning', message: `Batch ${currentIdx + 1} failed (${err.message}) — will retry after the main pass. Continuing remaining batches in background...` });
            }
        });

        if (this.isCancelled) return this.cancelled();

        // Second pass: retry failed batches one at a time, with no concurrent
        // traffic competing — transient network drops usually clear by now.
        for (const { index, batchData, label } of failedBatches) {
            if (this.isCancelled) break;

            this.onProgress({ status: 'processing', message: `Retrying batch ${label}/${batches.length}...`, percent: percentDone() });
            results[index] = retainDetailRunOrdinals(
                await this.classifyWithSubdivision(batchData, schema, label),
                batchData
            );
            if (this.isCancelled) break;
            processed += batchData.length;
            this.onProgress({ status: 'progress', percent: percentDone(), clearNotice: true });
        }

        if (this.isCancelled) return this.cancelled();

        const compiledSchema = compileSchemaIndex(schema);
        return results.flat().filter(Boolean).map(item => {
            const { category, sub_category, proposed } = normalizeClassificationForSchema(item, schema, compiledSchema);
            return { ...item, category, sub_category, ...(proposed ? { proposed: true } : {}) };
        });
    }

    reconcileClassified(classified, schema) {
        // Batches run concurrently and cannot see each other, so this is the
        // first point where the whole set of subcategories is visible —
        // and the only place spelling variants and one-bookmark folders can
        // be resolved.
        const { classified: reconciled, summary } = reconcileSubcategories(
            classified,
            schema,
            { subfolderTarget: this.subfolderTarget }
        );

        const foldedTotal = summary.orphansFolded + summary.cappedFolded;
        if (summary.proposedKept > 0 || summary.merged > 0 || foldedTotal > 0) {
            this.onProgress({
                status: 'info',
                message: `Subcategories: +${summary.proposedKept} AI-created, ~${summary.merged} merged, ${foldedTotal} folded into General.`
            });
        }
        return reconciled;
    }

    // Bookmarks that would be written directly into their category folder
    // (General or any other sink) get one more look, now that the folders that
    // survived reconciliation are known. Best-effort: on failure they stay put.
    async rehomeLoose(classified) {
        const folders = new Map();
        for (const item of classified) {
            if (!shouldCreateSubFolder(item.category, item.sub_category)) continue;
            if (!folders.has(item.category)) folders.set(item.category, new Map());
            folders.get(item.category).set(canonicalKey(item.sub_category), item.sub_category);
        }

        const loose = [];
        classified.forEach((item, index) => {
            if (shouldCreateSubFolder(item.category, item.sub_category) || isExemptCategory(item.category)) return;
            if (folders.has(item.category)) loose.push(index);
        });
        if (loose.length === 0) return classified;

        const foldersByCategory = Object.fromEntries(
            [...folders].map(([category, names]) => [category, [...names.values()]])
        );
        this.onProgress({
            status: 'processing',
            message: `Re-filing ${loose.length.toLocaleString()} bookmark${loose.length === 1 ? '' : 's'} that fit no subfolder on the first pass...`,
            percent: 70
        });

        const chunks = sliceBatches(loose, DETAIL_CLASSIFICATION_BATCH_SIZE);
        const rehomed = classified.slice();
        let failure = null;
        try {
            await this.runPool(chunks.length, DETAIL_CLASSIFICATION_CONCURRENCY, async (chunkIdx) => {
                const indexes = chunks[chunkIdx].batchData;
                try {
                    const result = await classifyRehomeBatch(
                        indexes.map(index => classified[index]),
                        this.apiKey,
                        foldersByCategory,
                        this.classificationModel,
                        () => this.isCancelled,
                        ({ delayMs, isRateLimit, error }) => this.onProgress({
                            status: 'warning',
                            message: isRateLimit
                                ? `Rate limit reached (429). Pausing for ${Math.ceil(delayMs / 1000)}s before retrying the re-file pass...`
                                : `${retryCause(error)} during the re-file pass. Retrying in ${Math.ceil(delayMs / 1000)}s...`
                        })
                    );
                    result.forEach((item, i) => { rehomed[indexes[i]] = item; });
                } catch (err) {
                    if (this.isCancelled || err?.isCancelled) throw err;
                    failure = failure || err;
                }
            });
        } catch (err) {
            if (this.isCancelled || err?.isCancelled) return this.cancelled();
            throw err;
        }
        if (this.isCancelled) return this.cancelled();

        const moved = loose.filter(index => rehomed[index].sub_category !== classified[index].sub_category).length;
        if (failure) {
            this.onProgress({ status: 'warning', message: `Re-file pass skipped some bookmarks: ${failure.message}` });
        }
        this.onProgress({ status: 'info', message: `Re-filed ${moved.toLocaleString()} of ${loose.length.toLocaleString()} loose bookmarks into existing subfolders.` });
        return rehomed;
    }

    async enrichDetails(classifiedInput) {
        let classifiedActive = classifiedInput;
        const eligibleGroups = groupEligibleDetailCandidates(classifiedActive);
        const eligibleGroupCount = eligibleGroups.size;
        this.onProgress({
            status: 'processing',
            message: `Finding useful third-level groups for ${eligibleGroupCount} eligible parent group${eligibleGroupCount === 1 ? '' : 's'}...`,
            percent: 71
        });
        let detailSchemaFailures = 0;
        let detailClassificationFailures = 0;
        if (eligibleGroupCount > 0) {
            try {
                const detailSchemas = await generateDetailSchemas(eligibleGroups, this.apiKey, this.model,
                    () => this.isCancelled, ({ delayMs, isRateLimit, error }) => this.onProgress({ status: 'warning', message: isRateLimit
                        ? `Rate limit reached while finding third-level folders; retrying in ${Math.ceil(delayMs / 1000)}s...`
                        : `${retryCause(error)} while finding third-level folders; retrying in ${Math.ceil(delayMs / 1000)}s...` }));
                if (detailSchemas.size === 0) {
                    this.onProgress({ status: 'warning', message: 'Third-level enrichment returned no usable folder schemas; keeping the two-level result.' });
                }
                const canonicalDetailSchemas = new Map(
                    [...detailSchemas.entries()]
                        .map(([key, names]) => [canonicalDetailGroupKey(key), names])
                        .filter(([key]) => key)
                );
                detailSchemaFailures = [...eligibleGroups.keys()].filter(key => !canonicalDetailSchemas.has(key)).length;
                if (detailSchemaFailures > 0 && canonicalDetailSchemas.size > 0) {
                    this.onProgress({
                        status: 'warning',
                        message: `Third-level schema generation skipped ${detailSchemaFailures} eligible group${detailSchemaFailures === 1 ? '' : 's'}; valid sibling groups will still be enriched.`
                    });
                }
                this.onProgress({
                    status: 'processing',
                    message: `Enriching subfolders across ${canonicalDetailSchemas.size} group${canonicalDetailSchemas.size === 1 ? '' : 's'}...`,
                    percent: 74
                });
                // Flat task list of (group, chunk) pairs so a worker pool
                // can overlap them: group order and within-group chunk
                // order are preserved by task index, but groups no longer
                // wait for each other's round-trips.
                const detailTasks = [];
                for (const [key, names] of canonicalDetailSchemas) {
                    const records = eligibleGroups.get(key) || [];
                    for (let start = 0; start < records.length; start += DETAIL_CLASSIFICATION_BATCH_SIZE) {
                        detailTasks.push({
                            key,
                            names,
                            chunk: records.slice(start, start + DETAIL_CLASSIFICATION_BATCH_SIZE),
                            label: `${key.replace('\u0000', '/')} #${Math.floor(start / DETAIL_CLASSIFICATION_BATCH_SIZE) + 1}`
                        });
                    }
                }

                const detailed = new Array(detailTasks.length);
                let completedDetailTasks = 0;
                await this.runPool(detailTasks.length, DETAIL_CLASSIFICATION_CONCURRENCY, async (taskIdx) => {
                    const { key, names, chunk, label } = detailTasks[taskIdx];
                    try {
                        detailed[taskIdx] = retainDetailRunOrdinals(
                            await classifyDetailBatch(chunk, this.apiKey, names, this.classificationModel,
                                () => this.isCancelled,
                                ({ delayMs, isRateLimit, error }) => this.onProgress({
                                    status: 'warning',
                                    message: isRateLimit
                                        ? `Rate limit reached (429). Pausing for ${Math.ceil(delayMs / 1000)}s before retrying detail chunk ${label}...`
                                        : `${retryCause(error)} on detail chunk ${label}. Retrying in ${Math.ceil(delayMs / 1000)}s...`
                                })
                            ),
                            chunk
                        );
                    } catch (err) {
                        if (this.isCancelled || err?.isCancelled) throw err;
                        detailClassificationFailures++;
                        this.onProgress({ status: 'warning', message: `Third-level group ${key.replace('\u0000', '/')} skipped: ${err.message}` });
                    } finally {
                        completedDetailTasks++;
                        const detailPercent = Math.min(88, Math.round(74 + (completedDetailTasks / Math.max(1, detailTasks.length)) * 14));
                        this.onProgress({
                            status: 'progress',
                            percent: detailPercent,
                            clearNotice: true
                        });
                    }
                });
                if (this.isCancelled) {
                    return this.cancelled();
                }
                // Each task wrote an array; flatten (holes from failed
                // tasks drop out) back into the assignment map the way the
                // previous per-group push(...items) spread did.
                const detailAssignments = new Map(detailed.flat().filter(Boolean).map(item => [detailAssignmentKey(item), item.detail_category]));
                classifiedActive = classifiedActive.map(item => ({
                    ...item,
                    detail_category: detailAssignments.get(detailAssignmentKey(item)) ?? null
                }));
                const detailResult = reconcileDetailCategories(classifiedActive, canonicalDetailSchemas);
                classifiedActive = detailResult.classified;
                this.stats.detailFoldersCount = detailResult.summary.detailFoldersKept;
                this.stats.detailedSubcategories = detailResult.summary.detailedSubcategories;
            } catch (err) {
                if (this.isCancelled || err?.isCancelled) return this.cancelled();
                detailSchemaFailures = eligibleGroupCount;
                this.onProgress({ status: 'warning', message: `Third-level enrichment skipped: ${err.message}` });
            }
        } else {
            this.onProgress({ status: 'progress', percent: 88, clearNotice: true });
        }

        const detailGroupsKeptAtTwoLevels = eligibleGroupCount - (this.stats.detailedSubcategories || 0);
        this.onProgress({
            status: 'info',
            message: `Third-level enrichment summary: ${eligibleGroupCount} eligible group${eligibleGroupCount === 1 ? '' : 's'}, ${this.stats.detailFoldersCount || 0} detail folder${this.stats.detailFoldersCount === 1 ? '' : 's'} created, ${this.stats.detailedSubcategories || 0} detailed subcategor${this.stats.detailedSubcategories === 1 ? 'y' : 'ies'}, ${detailGroupsKeptAtTwoLevels} group${detailGroupsKeptAtTwoLevels === 1 ? '' : 's'} kept at two levels.`
        });
        if (detailSchemaFailures > 0 || detailClassificationFailures > 0) {
            this.onProgress({
                status: 'warning',
                message: `Third-level enrichment had partial failures (${detailSchemaFailures} schema, ${detailClassificationFailures} classification); valid sibling groups were retained and failed groups stayed at two levels.`
            });
        }
        return classifiedActive;
    }

    sortAndStrip(classified, categoryRank) {
        // Items still carry _detailRunOrdinal here — it's used as a same-timestamp
        // tie-break and stripped afterward, since it's run-local
        // reconciliation metadata, never part of the bookmark result or downloaded file.
        const sortContents = this.schemaSortOrder && this.schemaSortOrder !== 'none';
        if (sortContents) {
            const sortLabels = {
                'alpha': 'Alphabetical (A–Z)',
                'date-desc': 'Date Added (Newest First)',
                'date-asc': 'Date Added (Oldest First)',
                'domain': 'Website / Domain (A–Z)'
            };
            const sortLabel = sortLabels[this.schemaSortOrder] || this.schemaSortOrder;
            this.onProgress({
                status: 'processing',
                message: `Sorting folder contents (${sortLabel})...`,
                percent: 89
            });
        }

        const sorted = [...classified];
        sortWithinFolders(sorted, { categoryRank, schemaSortOrder: this.schemaSortOrder });
        return sorted.map(({ _detailRunOrdinal, ...item }) => item);
    }

    writeFile(finalResults, dateSpan) {
        this.onProgress({ status: 'processing', message: `Generating organized file${dateSpan ? ` (${dateSpan})` : ''}...`, percent: 95, dateSpan });
        try {
            (this.fileDownload || downloadBookmarks)(finalResults);
        } catch (dlErr) {
            console.warn('[Organizer] Download invocation deferred:', dlErr);
        }
    }

    // Returns true when written, null when the run was stopped.
    async placeInBrowser(finalResults, categoryRank, { dateSpan, labels }) {
        if (this.isCancelled) {
            return this.cancelled(HALT_CANCEL_MESSAGE);
        }
        // Browser mode: relocate existing bookmarks (spec §6)
        this.onProgress({ status: 'processing', message: `Reorganizing ${finalResults.length.toLocaleString()} bookmarks${dateSpan ? ` (${dateSpan})` : ''} in the browser...`, percent: 90, dateSpan });
        if (!await this.prepareSnapshot(finalResults, this.doomedDuplicates || [])) return null;
        if (this.isCancelled) {
            return this.cancelled(HALT_CANCEL_MESSAGE);
        }
        const rootFolder = await this.resolveRootFolder(labels);

        const createdFolders = new Map(); // path key -> folder Object (prototype-safe)
        const folderAt = async (path, parentId, title) => {
            if (!createdFolders.has(path)) {
                createdFolders.set(path, await findOrCreateFolder(parentId, title));
            }
            return createdFolders.get(path);
        };
        const childFoldersByParent = new Map();
        const recordChildFolder = (parentId, childId) => {
            if (parentId == null || childId == null) return;
            if (!childFoldersByParent.has(parentId)) childFoldersByParent.set(parentId, new Set());
            childFoldersByParent.get(parentId).add(childId);
        };
        const itemsWithParents = [];

        for (const item of finalResults) {
            if (this.isCancelled) break;

            const category = item.category || "Uncategorized";
            let targetParentId;
            try {
                const catFolder = await folderAt(category, rootFolder.id, category);
                targetParentId = catFolder.id;

                const subCategory = item.sub_category;
                if (shouldCreateSubFolder(category, subCategory)) {
                    const subFolder = await folderAt(`${catFolder.id}\u0000${subCategory}`, catFolder.id, subCategory);
                    recordChildFolder(catFolder.id, subFolder.id);
                    targetParentId = subFolder.id;

                    const detailCategory = item.detail_category;
                    if (shouldCreateDetailFolder(category, subCategory, detailCategory)) {
                        const detailFolder = await folderAt(`${subFolder.id}\u0000${detailCategory}`, subFolder.id, detailCategory);
                        recordChildFolder(subFolder.id, detailFolder.id);
                        targetParentId = detailFolder.id;
                    }
                }
            } catch (err) {
                this.failedMoves.push({ title: item.title, reason: err?.message || String(err) });
                continue;
            }

            itemsWithParents.push({ item, parentId: targetParentId });
        }

        if (this.isCancelled) {
            return this.cancelled(PARTIAL_CANCEL_MESSAGE);
        }

        await this.moveItems(itemsWithParents, 90, 97);
        if (this.isCancelled) {
            return this.cancelled(PARTIAL_CANCEL_MESSAGE);
        }

        this.onProgress({ status: 'processing', message: 'Finalizing folder structure...', percent: 98 });
        await this.removeDoomedDuplicates();
        if (this.isCancelled) {
            return this.cancelled(PARTIAL_CANCEL_MESSAGE);
        }

        const leadingByParent = new Map([...childFoldersByParent].map(([pid, ids]) => [pid, [...ids]]));
        await this.reorderByParent(itemsWithParents, leadingByParent);
        // Reused folders retain their old positions until explicitly moved.
        const categoryIds = [...categoryRank.keys()]
            .map(category => createdFolders.get(category)?.id)
            .filter(id => id != null);
        if (rootFolder?.id && categoryIds.length > 0) {
            await this.reorderFolder(rootFolder.id, categoryIds);
        }
        return true;
    }

    finishAI(finalResults, { duplicatesRemoved, labels, dateSpan: sortedDateSpan }) {
        // Compute summary statistics and flat category breakdown
        const categoryBreakdown = {};
        for (const item of finalResults) {
            const cat = item.category || 'Other';
            categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + 1;
        }

        const dateSpan = calculateDateSpan(finalResults) || sortedDateSpan || this.dateSpan;
        this.dateSpan = dateSpan;
        if (dateSpan) {
            this.onProgress({ status: 'info', message: `Total date range: ${dateSpan}`, dateSpan });
        }

        this.stats = {
            total: finalResults.length,
            duplicatesRemoved,
            deadLinksArchived: 0,
            categoriesCount: Object.keys(categoryBreakdown).length,
            categoryBreakdown,
            isFlat: false,
            schemaSortOrder: this.schemaSortOrder,
            dateSpan,
            failedMoves: this.failedMoves,
            folderTitle: labels.rootFolderTitle,
            detailFoldersCount: this.stats.detailFoldersCount || 0,
            detailedSubcategories: this.stats.detailedSubcategories || 0
        };
        finalResults.stats = this.stats;
        finalResults.filename = labels.downloadFilename;

        // Log flat category breakdown to terminal
        this.onProgress({ status: 'info', message: 'Category breakdown:' });
        Object.entries(categoryBreakdown)
            .sort(([a], [b]) => a.localeCompare(b))
            .forEach(([category, count]) => {
                this.onProgress({ status: 'info', message: `  • ${category}: ${count}` });
            });

        // The bug this run guards against is bookmarks silently collecting in
        // "General", so make that share impossible to miss.
        const generalCount = finalResults.filter(b => (b.sub_category || '').trim().toLowerCase() === 'general').length;
        const generalShare = finalResults.length > 0 ? Math.round((generalCount / finalResults.length) * 100) : 0;
        this.onProgress({
            status: generalShare > 20 ? 'warning' : 'info',
            message: generalShare > 20
                ? `${generalShare}% of bookmarks (${generalCount.toLocaleString()}) landed in General — the AI struggled to find distinct subfolders. Try a different model or re-run.`
                : `Filed directly under their category (General): ${generalCount.toLocaleString()} (${generalShare}%).`
        });

        this.reportFailedMoves();
        this.onProgress({ status: 'done', message: 'Organization complete!' });
        return finalResults;
    }

    // Phase 1 ends here: the user can approve the proposed folders (optionally edited),
    // ask for a new plan, or cancel before any bookmark is classified. An approved plan
    // is binding: reconcile keeps every folder in it.
    async reviewPlan(links, schema) {
        if (!this.planReviewer || !schema) return schema;
        let current = schema;
        let error = null;
        for (;;) {
            const answer = await this.planReviewer(current, error);
            error = null;
            // Fail closed: anything but a known decision stops the run.
            if (this.isCancelled || !PLAN_DECISIONS.has(answer?.decision) || answer.decision === 'cancel') return this.cancelled();
            if (answer?.decision === 'regenerate') {
                this.onProgress({ status: 'processing', message: 'Regenerating the folder plan...', percent: 5 });
                current = await this.designSchema(links);
                if (!current) return current;
                continue;
            }
            let approved = current;
            if (answer?.plan) {
                approved = normalizeSchema(answer.plan);
                if (approved.categories.length === 0) {
                    error = 'The plan needs at least one category.';
                    continue;
                }
            }
            return { ...approved, binding: true };
        }
    }

    // Phase 2 ends here: every folder (all three levels) now exists, and the user can edit them,
    // with their bookmarks, before anything is sorted and written.
    async reviewResult(classified) {
        if (!this.resultReviewer) return classified;
        let error = null;
        for (;;) {
            const answer = await this.resultReviewer(buildRows(classified), error);
            error = null;
            // Fail closed: anything but a known decision stops the run.
            if (this.isCancelled || !RESULT_DECISIONS.has(answer?.decision) || answer.decision === 'cancel') return this.cancelled();
            const ops = Array.isArray(answer.ops) ? answer.ops : [];
            if (ops.length === 0) return classified;
            let applied;
            try {
                applied = applyOps(classified, ops);
            } catch {
                applied = { error: 'Those edits could not be applied.' };
            }
            if (applied.error) {
                error = applied.error;
                continue;
            }
            const { detailFolders, detailedSubcategories } = detailStats(applied.records);
            this.stats.detailFoldersCount = detailFolders;
            this.stats.detailedSubcategories = detailedSubcategories;
            this.categoryAliases = aliasCategories(ops);
            this.onProgress({ status: 'info', message: `Applied ${ops.length} edit${ops.length === 1 ? '' : 's'} to the folder structure.` });
            return applied.records;
        }
    }

    async runAI({ links, duplicatesRemoved, isBrowserMode }) {
        let schema = await this.designSchema(links);
        // null means cancelled; an undefined schema from a mocked generator must flow through.
        if (schema === null) return null;
        schema = await this.reviewPlan(links, schema);
        if (schema === null) return null;

        // All bookmarks are classified directly, without probing URL reachability: external
        // sites returning HTTP 'Link: ... rel="modulepreload"' or 'rel="preload"' headers make the
        // browser preload scripts into the extension's index.html context, violating the
        // Manifest V3 Content Security Policy (script-src 'self').
        let classified = await this.classifyAll(links, schema);
        if (!classified) return null;
        classified = this.reconcileClassified(classified, schema);
        classified = await this.rehomeLoose(classified);
        if (!classified) return null;
        classified = await this.enrichDetails(classified);
        if (!classified) return null;
        classified = await this.reviewResult(classified);
        if (!classified) return null;

        // Creation order determines display order in Chrome, so sorting the
        // results here controls the order of folders and bookmarks within them.
        const categoryRank = rankCategories((schema || buildAuthoritativeSchema(this.categories)).categories,
            classified, this.categoryAliases);
        const finalResults = this.sortAndStrip(classified, categoryRank);

        if (this.isCancelled) return this.cancelled();

        const dateSpan = calculateDateSpan(finalResults) || this.dateSpan;
        this.dateSpan = dateSpan;

        const labels = getStandardizedOutputLabel({
            flatDateSort: false,
            schemaSortOrder: this.schemaSortOrder,
            date: new Date()
        });

        if (!isBrowserMode) {
            this.writeFile(finalResults, dateSpan);
        } else if (!await this.placeInBrowser(finalResults, categoryRank, { dateSpan, labels })) {
            return null;
        }

        if (this.isCancelled) return this.cancelled(PARTIAL_CANCEL_MESSAGE);

        return this.finishAI(finalResults, { duplicatesRemoved, labels, dateSpan });
    }
}
