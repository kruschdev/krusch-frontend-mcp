import { initDb, query, run, getDb as getRawDb, exec } from './lib/db.js';
import * as sqliteVec from 'sqlite-vec';
import { config, MEMORY_DB_PATH } from './config.js';

let dbInitEntry = null;
let initializedRawDb = null;
let activeVecDimension = null;
let vecDimensionMismatch = false;

const MATCH_FIELD_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const VALID_TRAVERSAL_DIRECTIONS = new Set(['parents', 'children', 'all']);
const MAX_GRAPH_DEPTH = 100;
const MAX_PROVENANCE_ANCESTORS = 10_000;

function tryGetRawDb() {
    try {
        return getRawDb();
    } catch {
        return null;
    }
}

export function normalizeParadigm(rawParadigm) {
    const value = rawParadigm && typeof rawParadigm === 'object' ? rawParadigm.paradigm : rawParadigm;
    if (value === null || value === undefined) return 'universal';
    const trimmed = String(value).trim().toLowerCase();
    return trimmed.length > 0 ? trimmed : 'universal';
}

export function assertBoundHandleIntact(boundDb) {
    const currentRawDb = tryGetRawDb();
    if (!boundDb || !currentRawDb || currentRawDb !== boundDb || currentRawDb !== initializedRawDb || boundDb.open === false) {
        throw new Error('Database handle was replaced before operation completed');
    }
}

export async function acquireOperationDb() {
    const preAwaitRawDb = tryGetRawDb();
    let boundDb;
    try {
        boundDb = await getInitializedDb();
    } catch (err) {
        if (
            err instanceof Error &&
            (err.message === 'Database handle was replaced before initialization completed' ||
                err.message === 'Database handle changed during initialization' ||
                err.message === 'Database initialization superseded or cancelled')
        ) {
            throw new Error('Database handle was replaced before operation completed', { cause: err });
        }
        throw err;
    }
    if (preAwaitRawDb !== null && boundDb !== preAwaitRawDb) {
        throw new Error('Database handle was replaced before operation completed');
    }
    assertBoundHandleIntact(boundDb);
    return boundDb;
}

/**
 * Iteratively serialize a value to canonical JSON with plain-object keys sorted
 * lexicographically while preserving array element order, bounded by `maxDepth`.
 *
 * @param {unknown} value
 * @param {number} [maxDepth=64]
 * @returns {string|undefined}
 */
export function canonicalJsonStringify(value, maxDepth = 64) {
    const depthLimit = Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 64;

    const normalizeValue = (val) => {
        if (val !== null && typeof val === 'object') {
            if (typeof val.toJSON === 'function') {
                return val.toJSON();
            }
            if (val instanceof Number || val instanceof String || val instanceof Boolean) {
                return val.valueOf();
            }
        }
        return val;
    };

    const root = normalizeValue(value);
    if (root === undefined || typeof root === 'function' || typeof root === 'symbol') {
        return undefined;
    }
    if (root === null || typeof root !== 'object') {
        return JSON.stringify(root);
    }

    const ancestors = new Set([root]);
    const out = [Array.isArray(root) ? '[' : '{'];
    const stack = [{
        type: Array.isArray(root) ? 'array' : 'object',
        node: root,
        keys: Array.isArray(root) ? null : Object.keys(root).sort(),
        index: 0,
        depth: 0,
        emitted: 0,
    }];

    while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.type === 'array') {
            if (frame.index >= frame.node.length) {
                out.push(']');
                ancestors.delete(frame.node);
                stack.pop();
                continue;
            }
            const idx = frame.index++;
            if (idx > 0) out.push(',');
            const child = normalizeValue(frame.node[idx]);
            if (child === undefined || typeof child === 'function' || typeof child === 'symbol') {
                out.push('null');
            } else if (child === null || typeof child !== 'object') {
                out.push(JSON.stringify(child));
            } else {
                if (ancestors.has(child)) {
                    throw new TypeError('Converting circular structure to JSON');
                }
                const nextDepth = frame.depth + 1;
                if (nextDepth > depthLimit) {
                    throw new Error(`canonicalJsonStringify exceeded maximum depth of ${depthLimit}`);
                }
                ancestors.add(child);
                const isArr = Array.isArray(child);
                out.push(isArr ? '[' : '{');
                stack.push({
                    type: isArr ? 'array' : 'object',
                    node: child,
                    keys: isArr ? null : Object.keys(child).sort(),
                    index: 0,
                    depth: nextDepth,
                    emitted: 0,
                });
            }
        } else {
            if (frame.index >= frame.keys.length) {
                out.push('}');
                ancestors.delete(frame.node);
                stack.pop();
                continue;
            }
            const key = frame.keys[frame.index++];
            const child = normalizeValue(frame.node[key]);
            if (child === undefined || typeof child === 'function' || typeof child === 'symbol') {
                continue;
            }
            if (frame.emitted > 0) out.push(',');
            frame.emitted++;
            out.push(JSON.stringify(key), ':');
            if (child === null || typeof child !== 'object') {
                out.push(JSON.stringify(child));
            } else {
                if (ancestors.has(child)) {
                    throw new TypeError('Converting circular structure to JSON');
                }
                const nextDepth = frame.depth + 1;
                if (nextDepth > depthLimit) {
                    throw new Error(`canonicalJsonStringify exceeded maximum depth of ${depthLimit}`);
                }
                ancestors.add(child);
                const isArr = Array.isArray(child);
                out.push(isArr ? '[' : '{');
                stack.push({
                    type: isArr ? 'array' : 'object',
                    node: child,
                    keys: isArr ? null : Object.keys(child).sort(),
                    index: 0,
                    depth: nextDepth,
                    emitted: 0,
                });
            }
        }
    }

    return out.join('');
}

export function hasVecDimensionMismatch() {
    return vecDimensionMismatch;
}

function safeParseMetadata(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function checkInitBoundary(signal, deadline, timeoutMs) {
    if (signal?.aborted) {
        throw new Error('Database initialization aborted via AbortSignal');
    }
    if (Date.now() > deadline) {
        throw new Error(`Database initialization timed out after ${timeoutMs}ms`);
    }
}

function validateStorageVector(embeddingVector) {
    if (embeddingVector === null || embeddingVector === undefined || !Array.isArray(embeddingVector)) {
        return false;
    }
    if (!embeddingVector.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        return false;
    }
    if (!embeddingVector.some((v) => v !== 0)) {
        return false;
    }
    const targetDim = activeVecDimension ?? config.embedding.dimension;
    if (embeddingVector.length !== targetDim) {
        throw new Error(
            `Embedding vector dimension mismatch: expected ${targetDim}, got ${embeddingVector.length}`
        );
    }
    if (embeddingVector.length !== config.embedding.dimension) {
        throw new Error(
            `Embedding vector dimension mismatch: vector table uses ${targetDim}, config expects ${config.embedding.dimension}, got ${embeddingVector.length}`
        );
    }
    return true;
}

const DEFAULT_DB_INIT_TIMEOUT_MS = 10_000;
const MAX_FTS5_RAW_QUERY_CHARS = 2048;
const FTS5_TOKEN_PATTERN = /[\p{L}\p{N}_]+/gu;
const FTS5_STOP_WORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how',
    'in', 'is', 'it', 'of', 'on', 'or', 'should', 'that', 'the', 'to', 'use',
    'what', 'when', 'where', 'which', 'with'
]);

/**
 * Sanitize untrusted free-text user input into a deterministic SQLite FTS5 `MATCH` expression
 * that cannot throw `fts5: syntax error` on boolean keywords, colons, operators, or unclosed quotes.
 *
 * @param {string} [rawQuery=''] - Raw user search query
 * @param {'AND'|'OR'} [operator='OR'] - Boolean join operator
 * @returns {string} Escaped FTS5 query string, or `''` when no alphanumeric tokens exist
 */
export function escapeFts5Query(rawQuery = '', operator = 'OR') {
    const boundedInput = String(rawQuery ?? '').slice(0, MAX_FTS5_RAW_QUERY_CHARS);
    const matches = boundedInput.match(FTS5_TOKEN_PATTERN);
    if (!matches || matches.length === 0) {
        return '';
    }
    const filtered = matches
        .map((t) => t.toLowerCase())
        .filter((t) => t.length > 1 && !FTS5_STOP_WORDS.has(t));
    const tokens = (filtered.length > 0 ? filtered : matches).slice(0, 32);
    const uniqueTokens = [...new Set(tokens)];
    const quotedTokens = uniqueTokens.map((token) => `"${token.replace(/"/g, '""')}"*`);
    return quotedTokens.join(` ${operator === 'AND' ? 'AND' : 'OR'} `);
}

/**
 * Fuse multiple ranked retrieval lists (e.g., FTS5 BM25 + dense sqlite-vec cosine results)
 * using Reciprocal Rank Fusion: `sum_i weight_i / (k + rank_i)` (`1`-indexed `rank`).
 *
 * @param {Array<Array<object>>} rankedLists
 * @param {{ k?: number, limit?: number, weights?: number[] }} [options]
 * @returns {Array<object>}
 */
export function fuseRrfResults(rankedLists = [], { k = 60, limit = 5, weights = [1, 1] } = {}) {
    const fusedMap = new Map();

    for (let listIdx = 0; listIdx < rankedLists.length; listIdx++) {
        const list = rankedLists[listIdx];
        if (!Array.isArray(list)) continue;
        const weight = Number.isFinite(weights[listIdx]) && weights[listIdx] > 0 ? weights[listIdx] : 1;

        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (!item || item.id === undefined || item.id === null) continue;
            const rank = i + 1;
            const rrfIncrement = weight / (k + rank);
            const existing = fusedMap.get(item.id);
            if (!existing) {
                fusedMap.set(item.id, {
                    item: { ...item },
                    rrfScore: rrfIncrement,
                    maxConfidence: Number.isFinite(item.confidence) ? item.confidence : 0.65,
                });
            } else {
                existing.rrfScore += rrfIncrement;
                if (Number.isFinite(item.confidence) && item.confidence > existing.maxConfidence) {
                    existing.maxConfidence = item.confidence;
                    existing.item = { ...existing.item, ...item };
                }
            }
        }
    }

    return [...fusedMap.values()]
        .sort((a, b) => b.rrfScore - a.rrfScore || b.maxConfidence - a.maxConfidence || a.item.id - b.item.id)
        .slice(0, limit)
        .map(({ item, rrfScore, maxConfidence }) => ({
            ...item,
            confidence: parseFloat(Math.max(maxConfidence, Math.min(0.99, 0.5 + rrfScore * 15)).toFixed(2)),
        }));
}

function resolveInitTimeoutMs(options) {
    return Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_DB_INIT_TIMEOUT_MS;
}

function raceWithCallerGuards(promise, timeoutMs, signal) {
    if (signal?.aborted) {
        return Promise.reject(new Error('Database initialization aborted via AbortSignal'));
    }

    const callerDeadline = Date.now() + timeoutMs;
    let timer = null;
    let onAbort = null;
    const participants = [promise];

    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`Database initialization timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
    });
    participants.push(timeoutPromise);

    if (signal && typeof signal.addEventListener === 'function') {
        const abortPromise = new Promise((_, reject) => {
            if (signal.aborted) {
                reject(new Error('Database initialization aborted via AbortSignal'));
                return;
            }
            onAbort = () => {
                reject(new Error('Database initialization aborted via AbortSignal'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
        });
        participants.push(abortPromise);
    }

    return Promise.race(participants)
        .then((res) => {
            if (signal?.aborted) {
                throw new Error('Database initialization aborted via AbortSignal');
            }
            if (Date.now() > callerDeadline) {
                throw new Error(`Database initialization timed out after ${timeoutMs}ms`);
            }
            return res;
        })
        .finally(() => {
            if (timer) clearTimeout(timer);
            if (signal && onAbort && typeof signal.removeEventListener === 'function') {
                signal.removeEventListener('abort', onAbort);
            }
        });
}

/**
 * Reset the cached rag-engine initialization promise for isolated unit tests.
 */
export function resetRagEngineForTest() {
    dbInitEntry = null;
    initializedRawDb = null;
    activeVecDimension = null;
    vecDimensionMismatch = false;
}

/**
 * Internal handle-bound database initializer returning the exact initialized raw SQLite handle.
 * Guarantees concurrent callers only share an entry bound to the same raw handle and always
 * re-verify handle identity after awaiting.
 *
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<object>}
 */
async function getInitializedDb(options = {}) {
    const signal = options?.signal;
    const callerTimeoutMs = resolveInitTimeoutMs(options);
    if (signal?.aborted) {
        throw new Error('Database initialization aborted via AbortSignal');
    }

    const entryRawDb = tryGetRawDb();
    if (dbInitEntry) {
        const canReuseActive =
            !dbInitEntry.settled &&
            (dbInitEntry.targetRawDb === null ||
                (entryRawDb !== null && dbInitEntry.targetRawDb === entryRawDb));
        const canReuseResolved =
            dbInitEntry.settled &&
            entryRawDb !== null &&
            entryRawDb.open !== false &&
            initializedRawDb === entryRawDb &&
            dbInitEntry.targetRawDb === entryRawDb;
        if (!canReuseActive && !canReuseResolved) {
            dbInitEntry = null;
            initializedRawDb = null;
            activeVecDimension = null;
            vecDimensionMismatch = false;
        }
    }

    let entry = dbInitEntry;
    let isOwner = false;

    if (!entry) {
        isOwner = true;
        const timeoutMs = callerTimeoutMs;
        const deadline = Date.now() + timeoutMs;
        entry = { promise: null, targetRawDb: entryRawDb, settled: false };
        dbInitEntry = entry;

        const resetOwnedInitState = () => {
            if (dbInitEntry === entry) {
                dbInitEntry = null;
                initializedRawDb = null;
                activeVecDimension = null;
                vecDimensionMismatch = false;
            }
        };

        const checkOwnedBoundary = () => {
            if (dbInitEntry !== entry) {
                throw new Error('Database initialization superseded or cancelled');
            }
            try {
                checkInitBoundary(signal, deadline, timeoutMs);
            } catch (err) {
                resetOwnedInitState();
                throw err;
            }
        };

        const assertInitHandleIntact = (targetRawDb) => {
            if (!targetRawDb || targetRawDb.open === false || tryGetRawDb() !== targetRawDb) {
                resetOwnedInitState();
                throw new Error('Database handle changed during initialization');
            }
        };

        const initTask = (async () => {
            checkOwnedBoundary();
            // Allow config override for test isolation
            const dbPath = config.memoryDbPath || MEMORY_DB_PATH;
            const openedOrPromise = initDb(dbPath);
            if (openedOrPromise && typeof openedOrPromise.then !== 'function') {
                entry.targetRawDb = openedOrPromise;
            }
            const openedRawDb = await openedOrPromise;
            const targetRawDb = openedRawDb || tryGetRawDb();
            if (entry.targetRawDb === null && targetRawDb) {
                entry.targetRawDb = targetRawDb;
            }
            assertInitHandleIntact(targetRawDb);
            checkOwnedBoundary();

            // Load sqlite-vec extension
            sqliteVec.load(targetRawDb);
            targetRawDb.function('norm_paradigm', { deterministic: true }, (raw) => normalizeParadigm(raw));
            checkOwnedBoundary();
            assertInitHandleIntact(targetRawDb);

            // Create base table for design rules and tokens
            exec(`
                CREATE TABLE IF NOT EXISTS frontend_rag (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    type TEXT NOT NULL,          -- 'design_rule' or 'figma_token'
                    content TEXT NOT NULL,       -- Semantic content
                    metadata TEXT NOT NULL,      -- JSON string of extra data
                    parent_id INTEGER REFERENCES frontend_rag(id),
                    version_id INTEGER DEFAULT 1,
                    status TEXT DEFAULT 'active',
                    action_trace TEXT,           -- JSON string of actions that created this state
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                
                -- Virtual table for high-performance vector search
                CREATE VIRTUAL TABLE IF NOT EXISTS frontend_rag_vec USING vec0(
                    id INTEGER PRIMARY KEY,
                    embedding float[${config.embedding.dimension}]
                );

                -- Virtual table for zero-network lexical BM25 search & Hybrid RRF
                CREATE VIRTUAL TABLE IF NOT EXISTS frontend_rag_fts USING fts5(
                    content,
                    category,
                    paradigm
                );
            `);
            checkOwnedBoundary();
            assertInitHandleIntact(targetRawDb);

            const vecSchemaRow = query(
                `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'frontend_rag_vec'`
            )[0];
            const dimMatch = typeof vecSchemaRow?.sql === 'string'
                ? vecSchemaRow.sql.match(/float\[(\d+)\]/i)
                : null;
            const detectedVecDimension = dimMatch ? parseInt(dimMatch[1], 10) : null;
            const detectedVecMismatch = detectedVecDimension !== null && detectedVecDimension !== config.embedding.dimension;

            // Apply migrations for existing databases (only ignore duplicate column errors)
            const alterStatements = [
                'ALTER TABLE frontend_rag ADD COLUMN parent_id INTEGER REFERENCES frontend_rag(id)',
                'ALTER TABLE frontend_rag ADD COLUMN version_id INTEGER DEFAULT 1',
                'ALTER TABLE frontend_rag ADD COLUMN status TEXT DEFAULT "active"',
                'ALTER TABLE frontend_rag ADD COLUMN action_trace TEXT'
            ];
            for (const stmt of alterStatements) {
                checkOwnedBoundary();
                assertInitHandleIntact(targetRawDb);
                try {
                    run(stmt);
                } catch (e) {
                    if (!/duplicate column name/i.test(String(e?.message || e))) {
                        console.error('[rag-engine] Schema migration error:', e);
                        throw e;
                    }
                }
            }

            // Backfill FTS5 index for any existing rows in frontend_rag not yet indexed
            const missingFts = query(`
                SELECT r.id, r.content, r.metadata
                FROM frontend_rag r
                WHERE r.status = 'active'
                  AND r.id NOT IN (SELECT rowid FROM frontend_rag_fts)
            `);
            for (const row of missingFts) {
                checkOwnedBoundary();
                assertInitHandleIntact(targetRawDb);
                const meta = safeParseMetadata(row.metadata);
                run(
                    `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, ?, ?, ?)`,
                    [row.id, row.content, String(meta.category || ''), normalizeParadigm(meta.paradigm)]
                );
            }

            // Final deadline and handle checks immediately before publishing initialized state
            checkOwnedBoundary();
            assertInitHandleIntact(targetRawDb);

            activeVecDimension = detectedVecDimension;
            vecDimensionMismatch = detectedVecMismatch;
            if (vecDimensionMismatch) {
                console.error(
                    `[rag-engine] Vector dimension mismatch: frontend_rag_vec has float[${activeVecDimension}] but config.embedding.dimension is ${config.embedding.dimension}. Skipping vector search and falling back to FTS5.`
                );
            }

            initializedRawDb = targetRawDb;
            return targetRawDb;
        })();

        // Avoid unhandled rejection if initTask fails after timeout/abort wins the race
        initTask.catch(() => {});

        const managedPromise = raceWithCallerGuards(initTask, timeoutMs, signal).then(
            (targetRawDb) => {
                if (dbInitEntry === entry) {
                    entry.settled = true;
                }
                return targetRawDb;
            },
            (err) => {
                resetOwnedInitState();
                throw err;
            }
        );

        // Avoid unhandled rejection if a superseded owner promise settles without direct waiters
        managedPromise.catch(() => {});

        entry.promise = managedPromise;
    }

    const acquiredDb = isOwner
        ? await entry.promise
        : await raceWithCallerGuards(entry.promise, callerTimeoutMs, signal);

    const currentRawDb = tryGetRawDb();
    if (
        !currentRawDb ||
        currentRawDb !== acquiredDb ||
        currentRawDb !== initializedRawDb ||
        currentRawDb.open === false
    ) {
        throw new Error('Database handle was replaced before initialization completed');
    }

    return acquiredDb;
}

/**
 * Initialize the SQLite database with sqlite-vec extension and FTS5 lexical index.
 * Uses a handle-bound cached entry to guarantee exactly one initialization per handle
 * even under concurrent calls, with timeout and AbortSignal support (ARCH-01).
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<true>}
 */
export async function getDb(options = {}) {
    const boundDb = await getInitializedDb(options);
    const currentRawDb = tryGetRawDb();
    if (
        !currentRawDb ||
        currentRawDb !== boundDb ||
        currentRawDb !== initializedRawDb ||
        currentRawDb.open === false
    ) {
        throw new Error('Database handle was replaced before initialization completed');
    }
    return true;
}

export async function addRagItem(type, content, metadata, embeddingVector = null, parentId = null, actionTrace = null) {
    const boundDb = await acquireOperationDb();

    const safeMeta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    const canonicalMetaStr = canonicalJsonStringify(safeMeta);
    const hasNonZeroVector = validateStorageVector(embeddingVector);

    assertBoundHandleIntact(boundDb);
    const writeTx = boundDb.transaction(() => {
        let versionId = 1;
        if (parentId) {
            const parent = query('SELECT version_id, status FROM frontend_rag WHERE id = ?', [parentId])[0];
            if (!parent) throw new Error(`Parent ID ${parentId} not found`);
            if (parent.status !== 'active') throw new Error(`Parent ID ${parentId} is no longer active`);
            versionId = parent.version_id + 1;
            run(`UPDATE frontend_rag SET status = 'deprecated' WHERE id = ?`, [parentId]);
            run(`DELETE FROM frontend_rag_fts WHERE rowid = ?`, [parentId]);
            run(`DELETE FROM frontend_rag_vec WHERE id = ?`, [BigInt(parentId)]);
        }

        // Insert into base table
        const { lastInsertRowid } = run(
            `INSERT INTO frontend_rag (type, content, metadata, parent_id, version_id, status, action_trace) VALUES (?, ?, ?, ?, ?, 'active', ?)`,
            [type, content, canonicalMetaStr, parentId, versionId, actionTrace ? JSON.stringify(actionTrace) : null]
        );

        // Index in FTS5 for zero-network BM25 & Hybrid RRF
        run(
            `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, ?, ?, ?)`,
            [lastInsertRowid, content, String(safeMeta.category || ''), normalizeParadigm(safeMeta.paradigm)]
        );

        if (hasNonZeroVector && !vecDimensionMismatch) {
            // Insert into vector table using Float32Array buffer for sqlite-vec
            const buf = Buffer.from(new Float32Array(embeddingVector).buffer);
            run(
                `INSERT INTO frontend_rag_vec (id, embedding) VALUES (?, ?)`,
                [BigInt(lastInsertRowid), buf]
            );
        }

        return lastInsertRowid;
    });

    return writeTx();
}

/**
 * Atomically insert, update (versioned), or no-op an active RAG item matched by a JSON metadata field.
 *
 * @param {string} type
 * @param {string} content
 * @param {object} metadata
 * @param {number[]|null} [embeddingVector=null]
 * @param {string} [matchField='name']
 * @param {object|null} [actionTrace=null]
 * @returns {Promise<{ id: number, action: 'inserted'|'updated'|'unchanged', vectorBackfilled?: boolean }>}
 */
export async function upsertRagItem(type, content, metadata, embeddingVector = null, matchField = 'name', actionTrace = null) {
    if (typeof matchField !== 'string' || !MATCH_FIELD_PATTERN.test(matchField)) {
        throw new Error(`Invalid matchField: ${String(matchField)}`);
    }

    const boundDb = await acquireOperationDb();

    const safeMeta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    const canonicalMetaStr = canonicalJsonStringify(safeMeta);
    const hasNonZeroVector = validateStorageVector(embeddingVector);
    const matchValue = safeMeta[matchField];
    const jsonPath = '$.' + matchField;

    assertBoundHandleIntact(boundDb);
    const upsertTx = boundDb.transaction(() => {
        let matches = [];
        if (typeof matchValue === 'string') {
            matches = query(
                `SELECT id, content, metadata, version_id
                 FROM frontend_rag
                 WHERE type = ?
                   AND status = 'active'
                   AND json_valid(metadata)
                   AND json_type(metadata, ?) = 'text'
                   AND json_extract(metadata, ?) = ?
                 ORDER BY id DESC`,
                [type, jsonPath, jsonPath, matchValue]
            );
        } else if (typeof matchValue === 'number') {
            if (Number.isFinite(matchValue)) {
                matches = query(
                    `SELECT id, content, metadata, version_id
                     FROM frontend_rag
                     WHERE type = ?
                       AND status = 'active'
                       AND json_valid(metadata)
                       AND json_type(metadata, ?) IN ('integer', 'real')
                       AND json_extract(metadata, ?) = ?
                     ORDER BY id DESC`,
                    [type, jsonPath, jsonPath, matchValue]
                );
            }
        } else if (typeof matchValue === 'boolean') {
            matches = query(
                `SELECT id, content, metadata, version_id
                 FROM frontend_rag
                 WHERE type = ?
                   AND status = 'active'
                   AND json_valid(metadata)
                   AND json_type(metadata, ?) = ?
                 ORDER BY id DESC`,
                [type, jsonPath, matchValue ? 'true' : 'false']
            );
        } else if (typeof matchValue === 'bigint') {
            matches = query(
                `SELECT id, content, metadata, version_id
                 FROM frontend_rag
                 WHERE type = ?
                   AND status = 'active'
                   AND json_valid(metadata)
                   AND json_type(metadata, ?) IN ('integer', 'real')
                   AND json_extract(metadata, ?) = ?
                 ORDER BY id DESC`,
                [type, jsonPath, jsonPath, matchValue]
            );
        }

        if (matches.length > 0) {
            const newest = matches[0];
            const olderDuplicates = matches.slice(1);
            const newestMatches =
                newest.content === content &&
                canonicalJsonStringify(safeParseMetadata(newest.metadata)) === canonicalMetaStr;

            if (newestMatches) {
                if (olderDuplicates.length > 0) {
                    for (const dup of olderDuplicates) {
                        run(`UPDATE frontend_rag SET status = 'deprecated' WHERE id = ?`, [dup.id]);
                        run(`DELETE FROM frontend_rag_fts WHERE rowid = ?`, [dup.id]);
                        run(`DELETE FROM frontend_rag_vec WHERE id = ?`, [BigInt(dup.id)]);
                    }
                }

                let vectorBackfilled = false;
                if (hasNonZeroVector && !vecDimensionMismatch) {
                    const existingVec = query(
                        `SELECT 1 FROM frontend_rag_vec WHERE id = ?`,
                        [BigInt(newest.id)]
                    );
                    if (existingVec.length === 0) {
                        const buf = Buffer.from(new Float32Array(embeddingVector).buffer);
                        run(
                            `INSERT INTO frontend_rag_vec (id, embedding) VALUES (?, ?)`,
                            [BigInt(newest.id), buf]
                        );
                        vectorBackfilled = true;
                    }
                }

                if (olderDuplicates.length > 0) {
                    return vectorBackfilled
                        ? { id: newest.id, action: 'updated', vectorBackfilled: true }
                        : { id: newest.id, action: 'updated' };
                }
                return vectorBackfilled
                    ? { id: newest.id, action: 'unchanged', vectorBackfilled: true }
                    : { id: newest.id, action: 'unchanged' };
            }

            for (const match of matches) {
                run(`UPDATE frontend_rag SET status = 'deprecated' WHERE id = ?`, [match.id]);
                run(`DELETE FROM frontend_rag_fts WHERE rowid = ?`, [match.id]);
                run(`DELETE FROM frontend_rag_vec WHERE id = ?`, [BigInt(match.id)]);
            }

            const { lastInsertRowid } = run(
                `INSERT INTO frontend_rag (type, content, metadata, parent_id, version_id, status, action_trace) VALUES (?, ?, ?, ?, ?, 'active', ?)`,
                [type, content, canonicalMetaStr, newest.id, newest.version_id + 1, actionTrace ? JSON.stringify(actionTrace) : null]
            );

            run(
                `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, ?, ?, ?)`,
                [lastInsertRowid, content, String(safeMeta.category || ''), normalizeParadigm(safeMeta.paradigm)]
            );

            if (hasNonZeroVector && !vecDimensionMismatch) {
                const buf = Buffer.from(new Float32Array(embeddingVector).buffer);
                run(
                    `INSERT INTO frontend_rag_vec (id, embedding) VALUES (?, ?)`,
                    [BigInt(lastInsertRowid), buf]
                );
            }

            return { id: lastInsertRowid, action: 'updated' };
        }

        const { lastInsertRowid } = run(
            `INSERT INTO frontend_rag (type, content, metadata, parent_id, version_id, status, action_trace) VALUES (?, ?, ?, NULL, 1, 'active', ?)`,
            [type, content, canonicalMetaStr, actionTrace ? JSON.stringify(actionTrace) : null]
        );

        run(
            `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, ?, ?, ?)`,
            [lastInsertRowid, content, String(safeMeta.category || ''), normalizeParadigm(safeMeta.paradigm)]
        );

        if (hasNonZeroVector && !vecDimensionMismatch) {
            const buf = Buffer.from(new Float32Array(embeddingVector).buffer);
            run(
                `INSERT INTO frontend_rag_vec (id, embedding) VALUES (?, ?)`,
                [BigInt(lastInsertRowid), buf]
            );
        }

        return { id: lastInsertRowid, action: 'inserted' };
    });

    return upsertTx();
}

function searchRagFtsSync(queryText, limit = 5, paradigm = null, itemType = null) {
    const ftsQuery = escapeFts5Query(queryText, 'OR');
    if (!ftsQuery) return [];

    let sql = `
        SELECT
            r.id,
            r.type,
            r.content,
            r.metadata,
            r.version_id,
            r.status,
            bm25(frontend_rag_fts, 10.0, 3.0, 1.0) as bm25_rank
        FROM frontend_rag_fts
        JOIN frontend_rag r ON r.id = frontend_rag_fts.rowid
        WHERE frontend_rag_fts MATCH ? AND r.status = 'active'
    `;
    const params = [ftsQuery];

    if (itemType) {
        sql += ` AND r.type = ?`;
        params.push(itemType);
    }

    const trimmedParadigm = typeof paradigm === 'string' ? paradigm.trim() : '';
    if (trimmedParadigm.length > 0) {
        const normQueryParadigm = normalizeParadigm(trimmedParadigm);
        sql += ` AND (norm_paradigm(CASE WHEN json_valid(r.metadata) THEN json_extract(r.metadata, '$.paradigm') ELSE NULL END) IN (?, 'universal'))`;
        params.push(normQueryParadigm);
    }

    sql += ` ORDER BY bm25_rank ASC LIMIT ?`;
    params.push(limit);

    try {
        const rows = query(sql, params);
        return rows.map((r, idx) => {
            const rawRank = Math.abs(Number(r.bm25_rank) || 0);
            const normalizedScore = Math.min(0.95, Math.max(0.55, 0.88 - idx * 0.05 + Math.min(0.07, rawRank * 0.005)));
            return {
                id: r.id,
                type: r.type,
                content: r.content,
                metadata: safeParseMetadata(r.metadata),
                version_id: r.version_id,
                status: r.status,
                confidence: parseFloat(normalizedScore.toFixed(2)),
            };
        });
    } catch (e) {
        console.error('[rag-engine] FTS5 search fallback error:', e?.message || e);
        return [];
    }
}

/**
 * Search design rules using FTS5 BM25 lexical matching.
 * Works 100% offline with zero external embedding/LLM dependencies.
 *
 * @param {string} queryText
 * @param {number} [limit=5]
 * @param {string|null} [paradigm=null]
 * @param {string|null} [itemType=null]
 * @returns {Promise<Array<object>>}
 */
export async function searchRagFts(queryText, limit = 5, paradigm = null, itemType = null) {
    const boundDb = await acquireOperationDb();
    assertBoundHandleIntact(boundDb);
    return searchRagFtsSync(queryText, limit, paradigm, itemType);
}

export async function searchRag(queryVector, limit = 5, minConfidence = 0.7, paradigm = null, queryText = null, itemType = null) {
    const boundDb = await acquireOperationDb();

    const hasValidVector =
        !vecDimensionMismatch &&
        Array.isArray(queryVector) &&
        queryVector.length === config.embedding.dimension &&
        (activeVecDimension === null || queryVector.length === activeVecDimension) &&
        queryVector.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
        queryVector.some((v) => v !== 0);

    const effectiveMinConfidence = Number.isFinite(minConfidence) ? minConfidence : 0;

    assertBoundHandleIntact(boundDb);
    const readSnapshotTx = boundDb.transaction(() => {
        let vectorResults = [];
        if (hasValidVector) {
            try {
                const queryBuffer = Buffer.from(new Float32Array(queryVector).buffer);

                let querySql = `
                    SELECT
                        r.id,
                        r.type,
                        r.content,
                        r.metadata,
                        r.version_id,
                        r.status,
                        (1.0 - vec_distance_cosine(v.embedding, ?)) as score
                    FROM frontend_rag_vec v
                    JOIN frontend_rag r ON r.id = v.id
                    WHERE score >= ? AND r.status = 'active'
                `;

                const queryParams = [queryBuffer, effectiveMinConfidence];

                if (itemType) {
                    querySql += ` AND r.type = ?`;
                    queryParams.push(itemType);
                }

                const trimmedParadigm = typeof paradigm === 'string' ? paradigm.trim() : '';
                if (trimmedParadigm.length > 0) {
                    const normQueryParadigm = normalizeParadigm(trimmedParadigm);
                    querySql += ` AND (norm_paradigm(CASE WHEN json_valid(r.metadata) THEN json_extract(r.metadata, '$.paradigm') ELSE NULL END) IN (?, 'universal'))`;
                    queryParams.push(normQueryParadigm);
                }

                querySql += ` ORDER BY score DESC LIMIT ?`;
                queryParams.push(limit * 2);

                const rows = query(querySql, queryParams);

                vectorResults = rows.map(r => ({
                    id: r.id,
                    type: r.type,
                    content: r.content,
                    metadata: safeParseMetadata(r.metadata),
                    version_id: r.version_id,
                    status: r.status,
                    confidence: parseFloat(r.score.toFixed(2))
                }));
            } catch (e) {
                console.error('[rag-engine] Vector search error, falling back to FTS5:', e?.message || e);
                vectorResults = [];
            }
        }

        const ftsResults = (typeof queryText === 'string' && queryText.trim().length > 0)
            ? searchRagFtsSync(queryText, limit * 2, paradigm, itemType)
            : [];

        return { vectorResults, ftsResults };
    });

    const { vectorResults, ftsResults } = readSnapshotTx();

    if (vectorResults.length > 0 && ftsResults.length > 0) {
        const fused = fuseRrfResults([vectorResults, ftsResults], {
            k: 60,
            limit: vectorResults.length + ftsResults.length,
            weights: [1.2, 1.0],
        });
        return fused.filter((r) => r.confidence >= effectiveMinConfidence).slice(0, limit);
    }
    if (vectorResults.length > 0) {
        return vectorResults.filter((r) => r.confidence >= effectiveMinConfidence).slice(0, limit);
    }
    return ftsResults.filter((r) => r.confidence >= effectiveMinConfidence).slice(0, limit);
}

export async function getProvenance(id) {
    const boundDb = await acquireOperationDb();
    assertBoundHandleIntact(boundDb);

    const rows = query(`
        WITH RECURSIVE lineage AS (
            SELECT id, type, content, parent_id, version_id, status, action_trace, created_at,
                   0 as distance,
                   ',' || CAST(id AS INTEGER) || ',' as path
            FROM frontend_rag
            WHERE id = ?
            
            UNION ALL
            
            SELECT p.id, p.type, p.content, p.parent_id, p.version_id, p.status, p.action_trace, p.created_at,
                   l.distance + 1,
                   l.path || CAST(p.id AS INTEGER) || ','
            FROM frontend_rag p
            INNER JOIN lineage l ON l.parent_id = p.id
            WHERE l.distance < ${MAX_PROVENANCE_ANCESTORS + 1}
              AND instr(l.path, ',' || CAST(p.id AS INTEGER) || ',') = 0
        )
        SELECT id, type, content, parent_id, version_id, status, action_trace, created_at, distance
        FROM lineage
        ORDER BY distance ASC;
    `, [id]);

    if (rows.length === 0) return { error: `ID ${id} not found.` };

    const truncated = rows.length > MAX_PROVENANCE_ANCESTORS + 1;
    const visibleRows = truncated ? rows.slice(0, MAX_PROVENANCE_ANCESTORS + 1) : rows;

    let output = `=== 📜 Provenance Trace for ID: ${id} ===\n\n`;
    for (const r of visibleRows) {
        output += `[Ver ${r.version_id}] ID: ${r.id} | Status: ${r.status} | Created: ${r.created_at}\n`;
        if (r.action_trace) {
            output += `Action Trace: ${r.action_trace}\n`;
        }
        output += `Content snippet: ${r.content.substring(0, 100)}...\n\n`;
        if (r.parent_id) {
            output += `  ↑ Derived from parent ID: ${r.parent_id}\n\n`;
        }
    }
    if (truncated) {
        output += `[Note: Provenance trace truncated at ${MAX_PROVENANCE_ANCESTORS} ancestors]\n`;
    }
    return { output: output.trim() };
}

export async function traverseGraph(id, direction = 'all', depth = 3) {
    if (!VALID_TRAVERSAL_DIRECTIONS.has(direction)) {
        return { error: `Invalid direction "${direction}". Expected one of: parents, children, all.` };
    }
    if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 0 || depth > MAX_GRAPH_DEPTH) {
        return { error: `Invalid depth "${depth}". Expected an integer between 0 and ${MAX_GRAPH_DEPTH}.` };
    }

    const boundDb = await acquireOperationDb();
    assertBoundHandleIntact(boundDb);

    const graphTx = boundDb.transaction(() => {
        const baseRows = query(`SELECT id, type, version_id, status FROM frontend_rag WHERE id = ?`, [id]);
        if (baseRows.length === 0) return { error: `ID ${id} not found.` };
        const base = baseRows[0];

        let output = `=== 🕸️ Graph Traversal for ID: ${id} (Direction: ${direction}) ===\n\n`;
        output += `[Base Node] ID: ${base.id} (Ver ${base.version_id}) | Type: ${base.type} | Status: ${base.status}\n\n`;

        if (direction === 'parents' || direction === 'all') {
            const parents = depth === 0
                ? []
                : query(`
                    WITH RECURSIVE parents AS (
                        SELECT id, parent_id, version_id, status, type, 1 as level,
                               ',' || CAST(id AS INTEGER) || ',' as path
                        FROM frontend_rag
                        WHERE id = ?

                        UNION ALL

                        SELECT p.id, p.parent_id, p.version_id, p.status, p.type, l.level + 1,
                               l.path || CAST(p.id AS INTEGER) || ','
                        FROM frontend_rag p
                        INNER JOIN parents l ON l.parent_id = p.id
                        WHERE l.level < ?
                          AND instr(l.path, ',' || CAST(p.id AS INTEGER) || ',') = 0
                    )
                    SELECT id, parent_id, version_id, status, type, level
                    FROM parents
                    WHERE level > 1
                    ORDER BY level ASC;
                `, [base.id, depth + 1]);

            output += `--- ⬆️ Parents (Depth ${depth}) ---\n`;
            if (parents.length === 0) output += `No parents found.\n`;
            for (const p of parents) {
                const indent = '  '.repeat(p.level - 1);
                output += `${indent}└─> ID: ${p.id} (Ver ${p.version_id}) | Type: ${p.type} | Status: ${p.status}\n`;
            }
            output += `\n`;
        }

        if (direction === 'children' || direction === 'all') {
            const children = depth === 0
                ? []
                : query(`
                    WITH RECURSIVE children AS (
                        SELECT id, parent_id, version_id, status, type, 1 as level,
                               ',' || CAST(? AS INTEGER) || ',' || CAST(id AS INTEGER) || ',' as path
                        FROM frontend_rag
                        WHERE parent_id = ?
                          AND id != ?

                        UNION ALL

                        SELECT c.id, c.parent_id, c.version_id, c.status, c.type, l.level + 1,
                               l.path || CAST(c.id AS INTEGER) || ','
                        FROM frontend_rag c
                        INNER JOIN children l ON c.parent_id = l.id
                        WHERE l.level < ?
                          AND instr(l.path, ',' || CAST(c.id AS INTEGER) || ',') = 0
                    )
                    SELECT id, parent_id, version_id, status, type, level
                    FROM children
                    ORDER BY level ASC;
                `, [base.id, base.id, base.id, depth]);

            output += `--- ⬇️ Children (Depth ${depth}) ---\n`;
            if (children.length === 0) output += `No children found.\n`;
            for (const c of children) {
                const indent = '  '.repeat(c.level);
                output += `${indent}└─> ID: ${c.id} (Ver ${c.version_id}) | Type: ${c.type} | Status: ${c.status}\n`;
            }
            output += `\n`;
        }

        return { output: output.trim() };
    });

    return graphTx();
}


