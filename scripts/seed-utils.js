/**
 * @module seed-utils
 * Shared seeding utility for RAG design rule ingestion scripts.
 * Centralizes pre-computation of embeddings and executes truncation + inserts
 * inside a single atomic SQLite transaction with idempotent deduplication.
 */
import { getDb, canonicalJsonStringify, hasVecDimensionMismatch } from '../src/rag-engine.js';
import { getEmbedding, isZeroVector } from '../src/tools/embed.js';
import { getDb as getRawDb, query, run } from '../src/lib/db.js';
import { config } from '../src/config.js';

function normalizeRuleContent(text) {
    return String(text ?? '').trim().replace(/\s+/g, ' ');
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

function tryGetRawDb() {
    try {
        return getRawDb();
    } catch {
        return null;
    }
}

function normalizeParadigm(rawParadigm) {
    const value = rawParadigm && typeof rawParadigm === 'object' ? rawParadigm.paradigm : rawParadigm;
    const trimmed = String(value || 'universal').trim().toLowerCase();
    return trimmed.length > 0 ? trimmed : 'universal';
}

function makeRuleKey(normParadigm, normContent) {
    return JSON.stringify([normParadigm, normContent]);
}

/**
 * Seed an array of design rules into the RAG store atomically.
 * Precomputes all embeddings before touching SQLite, then runs optional truncation
 * and all inserts inside one SQLite transaction.
 *
 * @param {Array<{content: string, metadata?: object, replaces?: string[]}>} rules - Rules to ingest.
 * @param {string} label - Human-readable label for progress logging.
 * @param {boolean} [truncateFirst=false] - If true, clear all existing design rules inside the atomic transaction.
 * @param {{ embedFn?: (text: string) => Promise<number[]>, allowLexicalOnly?: boolean }} [options={}]
 * @returns {Promise<number>} Count of newly inserted rules.
 */
export async function seedRules(rules, label, truncateFirst = false, options = {}) {
    if (!Array.isArray(rules)) {
        throw new Error('Invalid rules input: expected an array');
    }

    const embedFn = typeof options?.embedFn === 'function' ? options.embedFn : getEmbedding;
    console.log(`Seeding ${rules.length} ${label} rules...`);

    // 1. Bind to the initialized database handle before async embedding preparation
    await getDb();
    const boundRawDb = getRawDb();

    if (truncateFirst && hasVecDimensionMismatch() && options?.allowLexicalOnly !== true) {
        throw new Error(
            'Aborting destructive reseed: existing vector table dimension does not match EMBED_DIMENSION; pass { allowLexicalOnly: true } to allow lexical-only replacement'
        );
    }

    // 2. Precompute all embeddings BEFORE opening any write transaction
    const prepared = [];
    for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        if (!rule || typeof rule.content !== 'string' || rule.content.trim().length === 0) {
            throw new Error(`Invalid rule at index ${i}: non-empty string content is required`);
        }
        const safeMeta = rule.metadata && typeof rule.metadata === 'object' && !Array.isArray(rule.metadata)
            ? rule.metadata
            : {};
        const vec = await embedFn(rule.content);
        const hasNonZeroVector =
            Array.isArray(vec) &&
            vec.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
            !isZeroVector(vec);
        if (hasNonZeroVector && vec.length !== config.embedding.dimension) {
            throw new Error(
                `Embedding dimension mismatch for rule at index ${i}: expected ${config.embedding.dimension}, got ${vec.length}`
            );
        }
        const normParadigm = normalizeParadigm(safeMeta.paradigm);
        const persistedMeta = { ...safeMeta, paradigm: normParadigm };
        const normContent = normalizeRuleContent(rule.content);
        const replaces = Array.isArray(rule.replaces)
            ? rule.replaces
                .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
                .map((entry) => normalizeRuleContent(entry))
            : [];
        prepared.push({
            content: rule.content,
            normalizedContent: normContent,
            normParadigm,
            ruleKey: makeRuleKey(normParadigm, normContent),
            metadata: persistedMeta,
            canonicalMetadata: canonicalJsonStringify(persistedMeta),
            replaces,
            vec: hasNonZeroVector ? vec : null,
        });
    }

    // Refuse destructive reseed if any embedding fell back to a zero/invalid vector
    // unless caller explicitly opts into lexical-only replacement.
    if (truncateFirst && options?.allowLexicalOnly !== true) {
        if (prepared.some((item) => item.vec === null)) {
            throw new Error(
                'Aborting destructive reseed: embedding service returned a zero vector; pass { allowLexicalOnly: true } to allow lexical-only replacement'
            );
        }
    }

    // 3. Re-verify the bound handle did not change during async embedding prep, then commit atomically
    if (tryGetRawDb() !== boundRawDb || boundRawDb.open === false) {
        throw new Error('Database handle was replaced during seed preparation');
    }

    if (truncateFirst && hasVecDimensionMismatch() && options?.allowLexicalOnly !== true) {
        throw new Error(
            'Aborting destructive reseed: existing vector table dimension does not match EMBED_DIMENSION; pass { allowLexicalOnly: true } to allow lexical-only replacement'
        );
    }

    const canWriteVec = !hasVecDimensionMismatch();

    const seedTx = boundRawDb.transaction(() => {
        if (truncateFirst) {
            console.log('⚠ Clearing existing rules before re-seed...');
            run(`DELETE FROM frontend_rag WHERE type = 'design_rule'`);
            run(`DELETE FROM frontend_rag_vec WHERE id NOT IN (SELECT id FROM frontend_rag)`);
            run(`DELETE FROM frontend_rag_fts WHERE rowid NOT IN (SELECT id FROM frontend_rag)`);
        }

        const existingByKey = new Map();
        if (!truncateFirst) {
            const existingRows = query(
                `SELECT id, content, metadata, version_id
                 FROM frontend_rag
                 WHERE type = 'design_rule' AND status = 'active'
                 ORDER BY id DESC`
            );
            for (const row of existingRows) {
                const meta = safeParseMetadata(row.metadata);
                const key = makeRuleKey(normalizeParadigm(meta), normalizeRuleContent(row.content));
                if (!existingByKey.has(key)) {
                    existingByKey.set(key, []);
                }
                existingByKey.get(key).push({ id: row.id, version_id: row.version_id || 1 });
            }
        }

        const deprecateRow = (rowId) => {
            run(`UPDATE frontend_rag SET status = 'deprecated' WHERE id = ?`, [rowId]);
            run(`DELETE FROM frontend_rag_fts WHERE rowid = ?`, [rowId]);
            run(`DELETE FROM frontend_rag_vec WHERE id = ?`, [BigInt(rowId)]);
        };

        let count = 0;
        for (const item of prepared) {
            if (!truncateFirst && existingByKey.has(item.ruleKey)) {
                // Deprecate any lingering legacy rows targeted by `replaces`
                for (const legacyNorm of item.replaces) {
                    const legacyKey = makeRuleKey(item.normParadigm, legacyNorm);
                    if (legacyKey === item.ruleKey) continue;
                    const legacyRows = existingByKey.get(legacyKey);
                    if (legacyRows && legacyRows.length > 0) {
                        for (const lr of legacyRows) {
                            deprecateRow(lr.id);
                        }
                        existingByKey.delete(legacyKey);
                    }
                }

                // Backfill missing vector on matching active row(s) without creating duplicates
                if (item.vec && canWriteVec) {
                    const activeRows = existingByKey.get(item.ruleKey);
                    const buf = Buffer.from(new Float32Array(item.vec).buffer);
                    for (const activeRow of activeRows) {
                        const existingVec = query(
                            `SELECT 1 FROM frontend_rag_vec WHERE id = ?`,
                            [BigInt(activeRow.id)]
                        );
                        if (existingVec.length === 0) {
                            run(
                                `INSERT INTO frontend_rag_vec (id, embedding) VALUES (?, ?)`,
                                [BigInt(activeRow.id), buf]
                            );
                        }
                    }
                }
                continue;
            }

            let parentId = null;
            let versionId = 1;
            if (!truncateFirst && item.replaces.length > 0) {
                const legacyMatches = [];
                for (const legacyNorm of item.replaces) {
                    const legacyKey = makeRuleKey(item.normParadigm, legacyNorm);
                    const rowsForLegacy = existingByKey.get(legacyKey);
                    if (rowsForLegacy && rowsForLegacy.length > 0) {
                        legacyMatches.push(...rowsForLegacy);
                        existingByKey.delete(legacyKey);
                    }
                }
                if (legacyMatches.length > 0) {
                    legacyMatches.sort((a, b) => b.id - a.id);
                    const newestLegacy = legacyMatches[0];
                    for (const lr of legacyMatches) {
                        deprecateRow(lr.id);
                    }
                    parentId = newestLegacy.id;
                    versionId = newestLegacy.version_id + 1;
                }
            }

            const { lastInsertRowid } = run(
                `INSERT INTO frontend_rag (type, content, metadata, parent_id, version_id, status, action_trace) VALUES ('design_rule', ?, ?, ?, ?, 'active', NULL)`,
                [item.content, item.canonicalMetadata, parentId, versionId]
            );

            run(
                `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, ?, ?, ?)`,
                [lastInsertRowid, item.content, String(item.metadata.category || ''), item.normParadigm]
            );

            if (item.vec && canWriteVec) {
                const buf = Buffer.from(new Float32Array(item.vec).buffer);
                run(
                    `INSERT INTO frontend_rag_vec (id, embedding) VALUES (?, ?)`,
                    [BigInt(lastInsertRowid), buf]
                );
            }

            if (!truncateFirst) {
                existingByKey.set(item.ruleKey, [{ id: lastInsertRowid, version_id: versionId }]);
            }
            count++;
            process.stderr.write(`  [${count}/${rules.length}] ${item.metadata.category || 'general'}\r`);
        }

        return count;
    });

    const insertedCount = seedTx();
    console.log(`\n✓ Seeded ${insertedCount}/${rules.length} ${label} rules into RAG store.`);
    return insertedCount;
}
