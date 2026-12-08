import { subfolderTier, naturalGroupCount, DETAIL_MIN_BOOKMARKS, DETAIL_MIN_FOLDER_SIZE } from './ai';
import { SINK_NAMES } from './subcategoryPredicates';
import { canonicalKey, shouldCreateDetailFolder } from './subcategoryIdentity';

export { canonicalKey, shouldCreateDetailFolder } from './subcategoryIdentity';

// Where a dissolved subcategory's bookmarks go. `shouldCreateSubFolder` treats
// this name as "no subfolder", so these land directly under their category in
// both write paths.
const SINK_SUBCATEGORY = 'General';

// The shared detail sink names also identify subcategories that are never
// merged, folded or capped — they are the destination, not a candidate.
// Categories whose contents are bookkeeping rather than topics. Folding a
// 2-item "Broken Links" folder into "General" would lose the distinction that
// makes it useful.
const EXEMPT_CATEGORIES = new Set(['archive']);

export function isExemptCategory(category) {
    return typeof category === 'string' && EXEMPT_CATEGORIES.has(category.trim().toLowerCase());
}

// Tokens too common to signal that two folder names are related.
const STOPWORDS = new Set(['and', 'the', 'of', 'for', 'in', 'on', 'to', 'a', 'an', '&']);

function isSink(name) {
    return typeof name !== 'string' || SINK_NAMES.has(name.trim().toLowerCase());
}

function detailGroupKey(category, subCategory) {
    return `${canonicalKey(category)}\u0000${canonicalKey(subCategory)}`;
}

function isEligibleDetailParent(category, subCategory) {
    if (typeof category !== 'string' || typeof subCategory !== 'string') return false;
    if (!shouldCreateDetailFolder(category, subCategory, '__detail_candidate__')) return false;
    if (SINK_NAMES.has(subCategory.trim().toLowerCase())) return false;
    return !/[\\/]/.test(subCategory);
}

/**
 * Group reconciled records that can support adaptive detail-folder inference.
 * Values are arrays of the original records, kept in their first-seen order.
 */
export function groupEligibleDetailCandidates(classified) {
    if (!Array.isArray(classified)) return new Map();

    const groups = new Map();
    for (const item of classified) {
        const category = item?.category;
        const subCategory = item?.sub_category;
        if (!isEligibleDetailParent(category, subCategory)) continue;

        const key = detailGroupKey(category, subCategory);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }

    for (const [key, records] of groups) {
        if (records.length < DETAIL_MIN_BOOKMARKS) groups.delete(key);
    }

    return groups;
}

function schemaEntries(detailSchemas) {
    if (detailSchemas instanceof Map) return [...detailSchemas.entries()];
    if (Array.isArray(detailSchemas)) {
        return detailSchemas.map(schema => [
            typeof schema?.category === 'string' && typeof schema?.sub_category === 'string'
                ? detailGroupKey(schema.category, schema.sub_category)
                : '',
            schema
        ]);
    }
    if (detailSchemas && typeof detailSchemas === 'object') {
        if (Array.isArray(detailSchemas.groups)) return schemaEntries(detailSchemas.groups);
        if (Array.isArray(detailSchemas.categories)) return schemaEntries(detailSchemas.categories);
        return Object.entries(detailSchemas);
    }
    return [];
}

function schemaDetailNames(schema) {
    if (Array.isArray(schema)) return schema;
    if (!schema || typeof schema !== 'object') return [];
    const names = schema.detail_categories || schema.detailCategories || schema.details || [];
    return Array.isArray(names) ? names : [];
}

function normalizeDetailSchemas(detailSchemas) {
    const normalized = new Map();

    for (const [rawKey, schema] of schemaEntries(detailSchemas)) {
        const key = typeof rawKey === 'string'
            ? rawKey.includes('\u0000')
                ? detailGroupKey(...rawKey.split('\u0000', 2))
                : canonicalKey(rawKey)
            : '';
        if (!key) continue;
        const approved = new Map();
        for (const rawName of schemaDetailNames(schema)) {
            if (typeof rawName !== 'string') continue;
            const name = rawName.trim().replace(/\s+/g, ' ');
            const identity = canonicalKey(name);
            if (!identity || !shouldCreateDetailFolder(
                schema?.category || key.split('\u0000')[0],
                schema?.sub_category || key.split('\u0000')[1] || '',
                name
            )) continue;
            if (!approved.has(identity)) approved.set(identity, name);
        }
        normalized.set(key, approved);
    }

    return normalized;
}

/**
 * Deterministically retain only detail folders with at least two bookmarks and
 * collapse any parent group that cannot keep at least two detail folders.
 * The input records are cloned before assignments are normalized.
 */
export function reconcileDetailCategories(classified, detailSchemas) {
    const summary = { detailFoldersKept: 0, detailedSubcategories: 0, groupsKeptAtTwoLevels: 0 };
    const cloned = Array.isArray(classified)
        ? classified.map(item => item && typeof item === 'object' ? { ...item } : item)
        : [];
    const schemas = normalizeDetailSchemas(detailSchemas);
    if (schemas.size === 0) return { classified: cloned, summary };
    const groups = new Map();

    for (const item of cloned) {
        const category = item?.category;
        const subCategory = item?.sub_category;
        if (typeof category !== 'string' || typeof subCategory !== 'string') continue;
        const key = detailGroupKey(category, subCategory);
        if (!schemas.has(key)) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }

    for (const [key, items] of groups) {
        const approved = schemas.get(key);
        const counts = new Map();

        for (const item of items) {
            const detailName = item.detail_category;
            const identity = typeof detailName === 'string' ? canonicalKey(detailName.trim()) : '';
            const normalized = approved.get(identity);
            if (!normalized || !shouldCreateDetailFolder(item.category, item.sub_category, detailName)) {
                item.detail_category = null;
                continue;
            }
            item.detail_category = normalized;
            counts.set(normalized, (counts.get(normalized) || 0) + 1);
        }

        const surviving = new Set(
            [...counts.entries()]
                .filter(([, count]) => count >= DETAIL_MIN_FOLDER_SIZE)
                .map(([name]) => name)
        );

        if (surviving.size < 2) {
            for (const item of items) item.detail_category = null;
            summary.groupsKeptAtTwoLevels++;
            continue;
        }

        for (const item of items) {
            if (!surviving.has(item.detail_category)) item.detail_category = null;
        }
        summary.detailFoldersKept += surviving.size;
        summary.detailedSubcategories++;
    }

    return { classified: cloned, summary };
}

function tokenize(name) {
    return new Set(
        name
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(t => t && !STOPWORDS.has(t))
            .map(t => t.replace(/s$/, ''))
    );
}

// Shared-token count, used to pick where a dissolved folder's bookmarks go.
// Deliberately crude: it only has to beat "dump it in General".
function overlap(a, b) {
    let shared = 0;
    for (const token of a) if (b.has(token)) shared++;
    return shared;
}

const byCountDescThenName = (a, b) => b.count - a.count || a.name.localeCompare(b.name);
const tokensOf = (group) => (group.tokens ??= tokenize(group.name));

// The surviving group a dissolved folder's bookmarks belong closest to. With
// no shared token it falls back to the largest survivor (`kept` is sorted
// largest first), so a bookmark only lands in the sink when the category has no
// surviving folder at all.
function nearestSibling(group, kept) {
    if (kept.length === 0) return null;
    const groupTokens = tokensOf(group);
    let best = null;
    let bestScore = 0;
    for (const candidate of kept) {
        const score = overlap(groupTokens, tokensOf(candidate));
        if (score > bestScore) {
            bestScore = score;
            best = candidate;
        }
    }
    return best || kept[0];
}

/**
 * Normalize, merge and bound the subcategories produced by classification.
 *
 * Batches are classified concurrently and independently, so two of them can
 * invent "AI Tools" and "AI Tooling" for the same cluster, and a proposed
 * subcategory can end up holding a single bookmark. This pass is the only
 * point where the whole picture is visible, so it is where those are resolved.
 *
 * @param {Array} classified - bookmarks carrying `category` / `sub_category`.
 * @param {Object} schema - approved subcategory identities and preferred names.
 * @param {Object} options - `subfolderTarget` granularity setting.
 * @returns {{ classified: Array, summary: Object }}
 */
export function reconcileSubcategories(classified, schema, { subfolderTarget = 'medium' } = {}) {
    const summary = { proposedKept: 0, proposedFolded: 0, merged: 0, orphansFolded: 0, cappedFolded: 0 };

    if (!Array.isArray(classified) || classified.length === 0) {
        return { classified: Array.isArray(classified) ? classified : [], summary };
    }

    const tier = subfolderTier(subfolderTarget);
    const minCount = tier.minCount;
    // A reviewed plan is binding: its folders are never dissolved or capped.
    const binding = schema?.binding === true;

    const schemaSubs = new Map(
        (Array.isArray(schema?.categories) ? schema.categories : [])
            .filter(c => typeof c?.name === 'string')
            .map(c => [
                c.name.trim().toLowerCase(),
                new Map((Array.isArray(c.sub_categories) ? c.sub_categories : [])
                    .filter(s => typeof s === 'string')
                    .map(s => [canonicalKey(s), s]))
            ])
    );

    // category -> canonical key -> { spellings: Map<name, count>, items: [] }
    const byCategory = new Map();
    // Real per-category population, sink subcategories included: the dynamic
    // folder ceiling below is derived from it, not from a tier constant.
    const categoryTotals = new Map();

    for (const item of classified) {
        const category = typeof item?.category === 'string' ? item.category : '';
        if (!category || isExemptCategory(category)) continue;
        categoryTotals.set(category, (categoryTotals.get(category) || 0) + 1);
        if (isSink(item.sub_category)) continue;

        const key = canonicalKey(item.sub_category);
        if (!key) continue;

        if (!byCategory.has(category)) byCategory.set(category, new Map());
        const groups = byCategory.get(category);
        if (!groups.has(key)) groups.set(key, { spellings: new Map(), items: [] });

        const group = groups.get(key);
        const spelling = item.sub_category.trim().replace(/\s+/g, ' ');
        group.spellings.set(spelling, (group.spellings.get(spelling) || 0) + 1);
        group.items.push(item);
    }

    const assignSubCategory = (group, target) => {
        for (const item of group.items) item.sub_category = target;
    };

    for (const [category, groups] of byCategory) {
        const approved = schemaSubs.get(category.trim().toLowerCase()) || new Map();

        // The same damped natural-scale curve the schema ask used, now on real
        // counts: a category keeps at most twice its data-derived target, so
        // runaway batch proposals fold into kin while honest structure survives.
        const dynamicCap = Math.max(3, 2 * naturalGroupCount(categoryTotals.get(category) || 0, tier.weight));

        const resolved = [];
        for (const [key, group] of groups) {
            // Approved schema spelling wins, even if no batch used it. For new
            // proposals, use frequency then name to stay independent of batch order.
            const name = approved.get(key) || (
                group.spellings.size === 1
                    ? group.spellings.keys().next().value
                    : [...group.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]
            );

            if (group.spellings.size > 1) summary.merged += group.spellings.size - 1;

            resolved.push({
                key,
                name,
                count: group.items.length,
                items: group.items,
                tokens: null,
                isProposed: !approved.has(key),
                isBound: binding && approved.has(key)
            });
        }

        // A folder too small to be worth its own place in the sidebar is
        // dissolved. Survivors are chosen first so nothing folds into a folder
        // that is itself about to disappear.
        let survivors = [];
        let orphans = [];
        for (const g of resolved) (g.count >= minCount || g.isBound ? survivors : orphans).push(g);

        // A category must never lose all of its structure — that outcome is the
        // bug this module exists to prevent. When nothing clears the floor, keep
        // the largest groups holding at least two bookmarks rather than
        // dissolving the whole category into "General". A category whose every
        // subcategory holds a single bookmark genuinely has no structure, so it
        // still falls through.
        if (survivors.length === 0) {
            const rescued = resolved
                .filter(g => g.count >= 2)
                .sort(byCountDescThenName)
                .slice(0, dynamicCap);
            if (rescued.length > 0) {
                const rescuedSet = new Set(rescued);
                survivors = rescued;
                orphans = resolved.filter(g => !rescuedSet.has(g));
            }
        }

        // Rank survivors by size, then name, and enforce the data-derived
        // per-category ceiling. Bound folders always stay and use up part of
        // the ceiling; free survivors compete for the remaining slots.
        survivors.sort(byCountDescThenName);
        let kept;
        let capped;
        if (binding) {
            const bound = [];
            const free = [];
            for (const g of survivors) (g.isBound ? bound : free).push(g);
            const freeSlots = Math.max(0, dynamicCap - bound.length);
            kept = bound.length > 0
                ? [...bound, ...free.slice(0, freeSlots)].sort(byCountDescThenName)
                : free.slice(0, freeSlots);
            capped = free.slice(freeSlots);
        } else {
            kept = survivors.slice(0, dynamicCap);
            capped = survivors.slice(dynamicCap);
        }

        // Overflow past the ceiling is still well-classified content, so it goes
        // to its nearest surviving kin on the same terms as an orphan. Dumping
        // it in "General" put more than half of a healthy category there at the
        // Compact setting.
        for (const group of capped) {
            summary.cappedFolded++;
            if (group.isProposed) summary.proposedFolded++;
            const best = nearestSibling(group, kept);
            assignSubCategory(group, best ? best.name : SINK_SUBCATEGORY);
        }

        for (const group of orphans) {
            summary.orphansFolded++;
            if (group.isProposed) summary.proposedFolded++;
            const best = nearestSibling(group, kept);
            assignSubCategory(group, best ? best.name : SINK_SUBCATEGORY);
        }

        for (const group of kept) {
            if (group.isProposed) summary.proposedKept++;
            assignSubCategory(group, group.name);
        }
    }

    // `proposed` is an internal signal for this pass only; it must not reach
    // the folder-writing or export code.
    for (const item of classified) {
        if (item && 'proposed' in item) delete item.proposed;
    }

    return { classified, summary };
}
