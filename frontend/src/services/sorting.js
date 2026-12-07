import { getBookmarkTimestamp } from '../utils/dates';
import { shouldCreateDetailFolder } from './subcategoryIdentity';
import { shouldCreateSubFolder } from './subcategoryPredicates';

// Cached collators avoid rebuilding ICU collation tables on every comparator call.
const FLAT_ALPHA_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const DEFAULT_COLLATOR = new Intl.Collator();

// Common 2-letter ccTLD second-level prefixes so hosts like api.v2.service.co.uk
// group under service.co.uk rather than co.uk.
const SECOND_LEVEL_PREFIXES = new Set([
    'ac', 'co', 'com', 'edu', 'go', 'gov', 'me', 'mil', 'ne', 'net', 'or', 'org', 'sch'
]);
const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;
const ALPHA_ORDERS = ['alpha-asc', 'alpha-desc', 'a-z', 'z-a', 'alpha'];

/**
 * Normalizes and extracts the hostname/domain from a bookmark URL.
 *
 * Contract:
 * - Returns lowercased hostname without leading "www.", or "" for missing/invalid URLs.
 */
export function getBookmarkDomain(bookmark) {
    if (!bookmark || !bookmark.url) return '';
    try {
        return new URL(bookmark.url).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
        return '';
    }
}

// Splits a normalized hostname into { base, sub } so subdomains (e.g. docs.github.com)
// sort beside their root site (github.com) instead of scattering alphabetically.
function splitDomainParts(domain) {
    if (!domain || domain.includes(':') || IPV4_RE.test(domain)) return { base: domain, sub: '' };
    const parts = domain.split('.');
    if (parts.length <= 2) return { base: domain, sub: '' };
    const tld = parts[parts.length - 1];
    const sld = parts[parts.length - 2];
    const baseCount = tld.length === 2 && SECOND_LEVEL_PREFIXES.has(sld) ? 3 : 2;
    if (parts.length <= baseCount) return { base: domain, sub: '' };
    return {
        base: parts.slice(-baseCount).join('.'),
        sub: parts.slice(0, -baseCount).join('.')
    };
}

export const isAlphaOrder = (order) => ALPHA_ORDERS.includes(order);
export const isAlphaDescOrder = (order) => order === 'alpha-desc' || order === 'z-a';

const byKey = (key) => (a, b) => (a[key] ?? 0) - (b[key] ?? 0);
const compareStr = (a, b) => (a === b ? 0 : DEFAULT_COLLATOR.compare(a, b));
const compareTitle = (a, b) => compareStr(a.title || '', b.title || '');
const flatAlphaKey = (bookmark) => (bookmark?.title || bookmark?.url || '').trim();

// Compares optional folder names so real subfolders sort alphabetically before
// direct/root items (''), matching Netscape HTML export folder-first layout.
const compareOptionalFolder = (a, b) => {
    if (a === b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    return DEFAULT_COLLATOR.compare(a, b);
};

// Sorts unique string keys once so hot-loop comparisons become integer subtractions.
function rankUnique(set, compare) {
    const sorted = [...set].sort(compare);
    return new Map(sorted.map((value, index) => [value, index]));
}

// Ranks unique domains once by { base, sub }, pushing empty domains ('') to the end.
function rankUniqueDomains(set) {
    const entries = [...set].map((domain) => ({ domain, ...splitDomainParts(domain) }));
    entries.sort((a, b) => {
        if (!a.domain && !b.domain) return 0;
        if (!a.domain) return 1;
        if (!b.domain) return -1;
        return compareStr(a.base, b.base) || compareStr(a.sub, b.sub);
    });
    return new Map(entries.map((entry, index) => [entry.domain, index]));
}

// Compares two items when at least one has a valid positive timestamp.
function compareDated(timeA, timeB, tieA, tieB, desc) {
    if (timeA > 0 && timeB > 0) {
        if (timeA !== timeB) return desc ? timeB - timeA : timeA - timeB;
        return desc ? tieB - tieA : tieA - tieB;
    }
    return timeA > 0 ? -1 : 1;
}

function applyDecoratedOrder(results, decorated) {
    for (let i = 0; i < decorated.length; i++) results[i] = decorated[i].item;
    return results;
}

/**
 * Comparator for flat alphabetical sorting.
 *
 * Contract:
 * - Falls back to url for untitled bookmarks, ignores case, orders digits
 *   numerically, and always ties by `_origIndex` ascending.
 */
export const compareFlatAlpha = (desc) => (a, b) => {
    const titleA = flatAlphaKey(a);
    const titleB = flatAlphaKey(b);
    const diff = titleA === titleB ? 0 : FLAT_ALPHA_COLLATOR.compare(titleA, titleB);
    if (diff !== 0) return desc ? -diff : diff;
    return byKey('_origIndex')(a, b);
};

/**
 * Comparator for chronological bookmark sorting.
 *
 * Contract:
 * - Dated bookmarks sort before undated ones; equal timestamps break ties by
 *   `tieKey` (reversed when `desc`); undated items fall back to `missingFallback`.
 */
export const compareDates = ({ desc, tieKey, missingFallback }) => (a, b) => {
    const timeA = getBookmarkTimestamp(a);
    const timeB = getBookmarkTimestamp(b);
    if (timeA <= 0 && timeB <= 0) return missingFallback(a, b);
    return compareDated(timeA, timeB, a[tieKey] ?? 0, b[tieKey] ?? 0, desc);
};

/**
 * Sorts a flat bookmark array in place according to `order`.
 *
 * Contract:
 * - Precomputes sort keys once per item in a flat decorated array and writes
 *   sorted items back into `results`, returning the same array reference.
 */
export function sortFlat(results, order) {
    if (results.length < 2) return results;

    if (isAlphaOrder(order)) {
        const desc = isAlphaDescOrder(order);
        const decorated = results.map((item) => ({ item, key: flatAlphaKey(item), tie: item?._origIndex ?? 0 }));
        decorated.sort((a, b) => {
            const diff = a.key === b.key ? 0 : FLAT_ALPHA_COLLATOR.compare(a.key, b.key);
            if (diff !== 0) return desc ? -diff : diff;
            return a.tie - b.tie;
        });
        return applyDecoratedOrder(results, decorated);
    }

    const desc = order !== 'asc'; // default 'desc' (newest first)
    const decorated = results.map((item) => ({ item, time: getBookmarkTimestamp(item), tie: item?._origIndex ?? 0 }));
    decorated.sort((a, b) => (
        a.time <= 0 && b.time <= 0
            ? a.tie - b.tie
            : compareDated(a.time, b.time, a.tie, b.tie, desc)
    ));
    return applyDecoratedOrder(results, decorated);
}

/**
 * Sorts organized bookmarks in place by category rank, subfolder, detail folder,
 * and configured intra-folder order.
 *
 * Contract:
 * - Normalizes non-folder sink names ("General", "None", etc.) via
 *   `shouldCreateSubFolder`/`shouldCreateDetailFolder` so all direct items in a
 *   folder sort together after subfolders; returns the same array reference.
 */
export function sortWithinFolders(results, { categoryRank, schemaSortOrder }) {
    if (results.length < 2) return results;

    const mode = schemaSortOrder && schemaSortOrder !== 'none' ? schemaSortOrder : 'none';
    const isDate = mode === 'date-desc' || mode === 'date-asc';
    const isDomain = mode === 'domain';
    const desc = mode === 'date-desc';
    const unknownRank = categoryRank.size;

    // 1. Extract normalized folder names (and domain keys) once in O(N).
    const n = results.length;
    const subs = new Array(n);
    const details = new Array(n);
    const doms = isDomain ? new Array(n) : null;
    const subSet = new Set();
    const detailSet = new Set();
    const domSet = isDomain ? new Set() : null;

    for (let i = 0; i < n; i++) {
        const item = results[i];
        const category = item?.category || '';
        const hasSub = shouldCreateSubFolder(category, item?.sub_category);
        const sub = hasSub ? item.sub_category.trim() : '';
        const hasDetail = hasSub && shouldCreateDetailFolder(category, item.sub_category, item?.detail_category);
        const detail = hasDetail ? item.detail_category.trim() : '';
        subs[i] = sub;
        details[i] = detail;
        subSet.add(sub);
        detailSet.add(detail);
        if (isDomain) {
            const dom = getBookmarkDomain(item);
            doms[i] = dom;
            domSet.add(dom);
        }
    }

    // 2. Rank unique folder and domain keys once so hot-loop comparisons are integer math.
    const subRank = rankUnique(subSet, compareOptionalFolder);
    const detailRank = rankUnique(detailSet, compareOptionalFolder);
    const domRank = isDomain ? rankUniqueDomains(domSet) : null;

    const decorated = new Array(n);
    for (let i = 0; i < n; i++) {
        const item = results[i];
        decorated[i] = {
            item,
            cat: categoryRank.get(item?.category) ?? unknownRank,
            sub: subRank.get(subs[i]),
            detail: detailRank.get(details[i]),
            k: isDate ? getBookmarkTimestamp(item) : isDomain ? domRank.get(doms[i]) : 0,
            tie: item?._detailRunOrdinal ?? 0
        };
    }

    // 3. Pick the intra-folder comparator once and sort the monomorphic records.
    const compareContent = mode === 'none'
        ? () => 0
        : isDate
            ? (a, b) => (a.k <= 0 && b.k <= 0 ? compareTitle(a.item, b.item) : compareDated(a.k, b.k, a.tie, b.tie, desc))
            : isDomain
                ? (a, b) => (a.k - b.k) || compareTitle(a.item, b.item) || compareStr(a.item.url || '', b.item.url || '')
                : (a, b) => compareTitle(a.item, b.item);

    decorated.sort((a, b) => (
        (a.cat - b.cat) || (a.sub - b.sub) || (a.detail - b.detail) || compareContent(a, b)
    ));

    return applyDecoratedOrder(results, decorated);
}
