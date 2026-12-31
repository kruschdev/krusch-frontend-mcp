/**
 * @module domain/searchProvider
 * Domain-level search provider contract (ARCH-01).
 */

let activeSearchProvider = null;

/**
 * Register a default search provider only if no custom provider is already registered.
 * @param {(vec: number[], k?: number, threshold?: number, paradigm?: string|null, queryText?: string, itemType?: string|null) => Promise<Array<{content: string, confidence: number}>>} fn
 */
export function setDefaultSearchProvider(fn) {
    if (activeSearchProvider === null) {
        activeSearchProvider = fn;
    }
}

/**
 * Register or override the active search provider implementation.
 * @param {(vec: number[], k?: number, threshold?: number, paradigm?: string|null, queryText?: string, itemType?: string|null) => Promise<Array<{content: string, confidence: number}>>} fn
 */
export function setSearchProvider(fn) {
    activeSearchProvider = fn;
}

/**
 * Execute semantic search via the configured provider.
 * @param {number[]} vec
 * @param {number} [k=5]
 * @param {number} [threshold=0.5]
 * @param {string|null} [paradigm=null]
 * @param {string|undefined} [queryText=undefined]
 * @param {string|null|undefined} [itemType=undefined]
 * @returns {Promise<Array<{content: string, confidence: number}>>}
 */
export async function searchProvider(vec, k = 5, threshold = 0.5, paradigm = null, queryText = undefined, itemType = undefined) {
    if (typeof activeSearchProvider !== 'function') {
        throw new Error('No searchProvider has been registered');
    }
    if (itemType !== undefined) {
        return activeSearchProvider(vec, k, threshold, paradigm, queryText, itemType);
    }
    if (queryText !== undefined) {
        return activeSearchProvider(vec, k, threshold, paradigm, queryText);
    }
    return activeSearchProvider(vec, k, threshold, paradigm);
}
