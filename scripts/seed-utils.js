/**
 * @module seed-utils
 * Shared seeding utility for RAG design rule ingestion scripts.
 * Centralizes pre-computation of embeddings and executes truncation + inserts
 * inside a single atomic SQLite transaction with idempotent deduplication.
 */
import { getDb } from '../src/rag-engine.js';
import { getEmbedding, isZeroVector } from '../src/tools/embed.js';
import { getDb as getRawDb, query, run } from '../src/lib/db.js';
import { config } from '../src/config.js';

function normalizeRuleContent(text) {
    return String(text ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * Seed an array of design rules into the RAG store atomically.
 * Precomputes all embeddings before touching SQLite, then runs optional truncation
 * and all inserts inside one SQLite transaction.
 *
 * @param {Array<{content: string, metadata?: object}>} rules - Rules to ingest.
 * @param {string} label - Human-readable label for progress logging.
 * @param {boolean} [truncateFirst=false] - If true, clear all existing design rules inside the atomic transaction.
 * @param {{ embedFn?: (text: string) => Promise<number[]> }} [options={}]
 * @returns {Promise<number>} Count of newly inserted rules.
 */
export async function seedRules(rules, label, truncateFirst = false, options = {}) {
    if (!Array.isArray(rules)) {
        throw new Error('Invalid rules input: expected an array');
    }

    const embedFn = typeof options?.embedFn === 'function' ? options.embedFn : getEmbedding;
    console.log(`Seeding ${rules.length} ${label} rules...`);

    // 1. Precompute all embeddings BEFORE touching the database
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
        prepared.push({
            content: rule.content,
            normalizedContent: normalizeRuleContent(rule.content),
            metadata: safeMeta,
            vec: hasNonZeroVector ? vec : null,
        });
    }

    // 2. Ensure schema is initialized, then run truncation + inserts atomically
    await getDb();

    const seedTx = getRawDb().transaction(() => {
        if (truncateFirst) {
            console.log('⚠ Clearing existing rules before re-seed...');
            run(`DELETE FROM frontend_rag WHERE type = 'design_rule'`);
            run(`DELETE FROM frontend_rag_vec WHERE id NOT IN (SELECT id FROM frontend_rag)`);
            run(`DELETE FROM frontend_rag_fts WHERE rowid NOT IN (SELECT id FROM frontend_rag)`);
        }

        const existingNormalized = new Set();
        if (!truncateFirst) {
            const existingRows = query(
                `SELECT content FROM frontend_rag WHERE type = 'design_rule' AND status = 'active'`
            );
            for (const row of existingRows) {
                existingNormalized.add(normalizeRuleContent(row.content));
            }
        }

        let count = 0;
        for (const item of prepared) {
            if (!truncateFirst && existingNormalized.has(item.normalizedContent)) {
                continue;
            }

            const { lastInsertRowid } = run(
                `INSERT INTO frontend_rag (type, content, metadata, parent_id, version_id, status, action_trace) VALUES ('design_rule', ?, ?, NULL, 1, 'active', NULL)`,
                [item.content, JSON.stringify(item.metadata)]
            );

            run(
                `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, ?, ?, ?)`,
                [lastInsertRowid, item.content, String(item.metadata.category || ''), String(item.metadata.paradigm || 'universal')]
            );

            if (item.vec) {
                const buf = Buffer.from(new Float32Array(item.vec).buffer);
                run(
                    `INSERT INTO frontend_rag_vec (id, embedding) VALUES (?, ?)`,
                    [BigInt(lastInsertRowid), buf]
                );
            }

            existingNormalized.add(item.normalizedContent);
            count++;
            process.stderr.write(`  [${count}/${rules.length}] ${item.metadata.category || 'general'}\r`);
        }

        return count;
    });

    const insertedCount = seedTx();
    console.log(`\n✓ Seeded ${insertedCount}/${rules.length} ${label} rules into RAG store.`);
    return insertedCount;
}
