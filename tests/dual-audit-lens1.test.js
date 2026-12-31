import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { inspect, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

import {
    initDb,
    initDbAsync,
    getDb as getRawDb,
    resetDbForTest,
    run,
    query,
} from '../src/lib/db.js';
import {
    getDb,
    resetRagEngineForTest,
    canonicalJsonStringify,
    hasVecDimensionMismatch,
    addRagItem,
    upsertRagItem,
    searchRag,
    searchRagFts,
    getProvenance,
    traverseGraph,
} from '../src/rag-engine.js';
import { config } from '../src/config.js';
import { httpPost, HttpError } from '../src/lib/httpClient.js';
import { chat } from '../src/lib/llm.js';
import { getEmbedding } from '../src/tools/embed.js';
import {
    setSearchProvider,
    setDefaultSearchProvider,
    searchProvider,
} from '../src/domain/searchProvider.js';
import { searchDesignRules } from '../src/domain/designSearch.js';
import { queryDesignRules } from '../src/tools/design-rules.js';
import {
    dispatchFrontendTool,
    validateToolArguments,
    FRONTEND_TOOL_DEFINITIONS,
} from '../src/index.js';
import { runSwarmEvaluation, buildChildEnv } from '../scripts/evaluate-swarm.js';
import { seedRules } from '../scripts/seed-utils.js';
import { RULES as UNIVERSAL_A11Y_RULES } from '../scripts/ingest-universal-a11y.js';

const execFileAsync = promisify(execFile);

function makeUnitVector(dim, hotIndex = 0, value = 1.0) {
    const vec = Array(dim).fill(0.0);
    vec[hotIndex % dim] = value;
    return vec;
}

function withIsolatedMemoryDb(fn) {
    return async () => {
        const prevMemPath = config.memoryDbPath;
        config.memoryDbPath = ':memory:';
        resetRagEngineForTest();
        resetDbForTest();
        try {
            await fn();
        } finally {
            resetRagEngineForTest();
            resetDbForTest();
            config.memoryDbPath = prevMemPath;
        }
    };
}

// ── 1. src/lib/db.js ──────────────────────────────────────────────────────────

test('db.js: initDb throws on different canonical path while open, returns singleton on same path, and resets cleanly', async () => {
    resetDbForTest();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-mcp-db-'));
    const dbA = path.join(tmpDir, 'alpha.db');
    const dbB = path.join(tmpDir, 'beta.db');
    const dbAWithRedundantSlash = `${tmpDir}//alpha.db`;

    try {
        const handle1 = initDb(dbA);
        const handle2 = initDb(dbAWithRedundantSlash);
        assert.strictEqual(handle1, handle2, 'Same canonical path must return singleton handle');

        assert.throws(
            () => initDb(dbB),
            /Database already initialized at/
        );
        await assert.rejects(
            () => initDbAsync(':memory:'),
            /Database already initialized at/
        );

        resetDbForTest();
        const memHandle = initDb(':memory:');
        assert.strictEqual(memHandle.open, true);
        assert.throws(
            () => initDb(dbA),
            /Database already initialized at :memory:/
        );
    } finally {
        resetDbForTest();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

// ── 2. src/rag-engine.js: Handle binding, dimension mismatch, signal/timeout ──

test('rag-engine: re-initializes schema cleanly when raw DB handle is replaced after resetDbForTest', withIsolatedMemoryDb(async () => {
    await getDb();
    const firstId = await addRagItem('design_rule', 'First rule in DB 1', { category: 'layout', paradigm: 'universal' });
    assert.ok(firstId > 0);

    // Replace raw DB handle externally without calling resetRagEngineForTest()
    resetDbForTest();
    initDb(':memory:');

    // getDb() must detect handle mismatch and re-initialize RAG tables on the new handle
    await getDb();
    const rows = query('SELECT * FROM frontend_rag');
    assert.equal(rows.length, 0);

    const secondId = await addRagItem('design_rule', 'Fresh rule in DB 2', { category: 'spacing', paradigm: 'universal' });
    assert.ok(secondId > 0);
}));

test('rag-engine: detects vector table dimension mismatch, falls back to FTS5 in searchRag, and throws on mismatched write vectors', withIsolatedMemoryDb(async () => {
    const origError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));

    try {
        // Pre-create a DB with legacy float[4] vector table while config.embedding.dimension is 1024
        const raw = initDb(':memory:');
        const sqliteVec = await import('sqlite-vec');
        sqliteVec.load(raw);
        raw.exec(`
            CREATE TABLE frontend_rag (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT NOT NULL,
                parent_id INTEGER REFERENCES frontend_rag(id),
                version_id INTEGER DEFAULT 1,
                status TEXT DEFAULT 'active',
                action_trace TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE VIRTUAL TABLE frontend_rag_vec USING vec0(
                id INTEGER PRIMARY KEY,
                embedding float[4]
            );
            CREATE VIRTUAL TABLE frontend_rag_fts USING fts5(content, category, paradigm);
        `);

        await getDb();
        assert.ok(
            errors.some((m) => m.includes('Vector dimension mismatch')),
            `Expected dimension mismatch warning, got: ${JSON.stringify(errors)}`
        );

        // Null/zero vector insert still works and indexes in FTS5
        const id = await addRagItem(
            'design_rule',
            'Keyboard focus outlines must remain visible for accessibility',
            { category: 'accessibility', paradigm: 'universal' },
            null
        );
        assert.ok(id > 0);

        // Non-zero vector with mismatched length throws clearly in addRagItem and upsertRagItem
        const vec1024 = makeUnitVector(config.embedding.dimension, 0, 1.0);
        await assert.rejects(
            () => addRagItem('design_rule', 'Should reject', { name: 'bad-vec' }, vec1024),
            /dimension mismatch/i
        );
        await assert.rejects(
            () => upsertRagItem('design_rule', 'Should reject', { name: 'bad-vec' }, vec1024, 'name'),
            /dimension mismatch/i
        );

        // searchRag skips vector branch and falls back cleanly to FTS5 lexical search
        const found = await searchRag(vec1024, 5, 0.5, null, 'keyboard focus accessibility');
        assert.equal(found.length, 1);
        assert.equal(found[0].id, id);
    } finally {
        console.error = origError;
    }
}));

test('rag-engine: getDb respects pre-aborted and post-entry AbortSignal cleanly', withIsolatedMemoryDb(async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
        () => getDb({ signal: preAborted.signal }),
        /aborted via AbortSignal/i
    );

    const postAborted = new AbortController();
    const initPromise = getDb({ signal: postAborted.signal });
    postAborted.abort();
    await assert.rejects(
        () => initPromise,
        /aborted via AbortSignal/i
    );

    // Subsequent normal init succeeds cleanly (state was not poisoned)
    resetDbForTest();
    const ok = await getDb();
    assert.equal(ok, true);
}));

// ── 3. src/rag-engine.js: upsertRagItem, vector cleanup, COALESCE paradigm, itemType, minConfidence, malformed JSON, graph ──

test('rag-engine: upsertRagItem validates matchField, inserts/no-ops/versions atomically, and deletes old vec+fts rows', withIsolatedMemoryDb(async () => {
    await assert.rejects(
        () => upsertRagItem('figma_token', 'bad', { name: 'x' }, null, 'name; DROP TABLE frontend_rag;--'),
        /Invalid matchField/
    );

    const vec1 = makeUnitVector(config.embedding.dimension, 1, 1.0);
    const vec2 = makeUnitVector(config.embedding.dimension, 2, 1.0);

    const first = await upsertRagItem(
        'figma_token',
        'Design Token primary-color: #2563eb',
        { name: 'primary-color', value: '#2563eb', category: 'color' },
        vec1,
        'name'
    );
    assert.equal(first.action, 'inserted');
    assert.ok(first.id > 0);

    // Identical content + metadata returns unchanged with zero writes
    const unchanged = await upsertRagItem(
        'figma_token',
        'Design Token primary-color: #2563eb',
        { name: 'primary-color', value: '#2563eb', category: 'color' },
        vec1,
        'name'
    );
    assert.equal(unchanged.action, 'unchanged');
    assert.equal(unchanged.id, first.id);
    assert.equal(query('SELECT * FROM frontend_rag').length, 1);

    // Changed content/metadata deprecates old row, deletes old vec + fts, and inserts version 2
    const updated = await upsertRagItem(
        'figma_token',
        'Design Token primary-color: #1d4ed8',
        { name: 'primary-color', value: '#1d4ed8', category: 'color' },
        vec2,
        'name',
        { source: 'figma-sync' }
    );
    assert.equal(updated.action, 'updated');
    assert.notEqual(updated.id, first.id);

    const oldRow = query('SELECT status, version_id FROM frontend_rag WHERE id = ?', [first.id])[0];
    const newRow = query('SELECT status, version_id, parent_id FROM frontend_rag WHERE id = ?', [updated.id])[0];
    assert.equal(oldRow.status, 'deprecated');
    assert.equal(newRow.status, 'active');
    assert.equal(newRow.version_id, 2);
    assert.equal(newRow.parent_id, first.id);

    // Old vector and FTS5 rows must be purged
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(first.id)]).length, 0);
    assert.equal(query('SELECT rowid FROM frontend_rag_fts WHERE rowid = ?', [first.id]).length, 0);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(updated.id)]).length, 1);
    assert.equal(query('SELECT rowid FROM frontend_rag_fts WHERE rowid = ?', [updated.id]).length, 1);
}));

test('rag-engine: addRagItem deletes superseded parent vector and ignores non-finite vectors safely', withIsolatedMemoryDb(async () => {
    const vec1 = makeUnitVector(config.embedding.dimension, 3, 1.0);
    const vec2 = makeUnitVector(config.embedding.dimension, 4, 1.0);

    const parentId = await addRagItem('design_rule', 'Parent spacing rule', { category: 'spacing' }, vec1);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(parentId)]).length, 1);

    const childId = await addRagItem('design_rule', 'Child spacing rule v2', { category: 'spacing' }, vec2, parentId);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(parentId)]).length, 0);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(childId)]).length, 1);

    // Non-finite vector must not be written into frontend_rag_vec
    const nanVec = makeUnitVector(config.embedding.dimension, 5, 1.0);
    nanVec[0] = Number.NaN;
    const nanId = await addRagItem('design_rule', 'Rule with NaN vector', { category: 'color' }, nanVec);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(nanId)]).length, 0);

    // Non-finite query vector falls back safely to FTS5 without crashing
    const res = await searchRag(nanVec, 5, 0.5, null, 'Child spacing rule');
    assert.ok(res.some((r) => r.id === childId));
}));

test('rag-engine: COALESCE paradigm filter, itemType isolation, minConfidence enforcement, and malformed metadata guard', withIsolatedMemoryDb(async () => {
    await getDb();

    const vec = makeUnitVector(config.embedding.dimension, 7, 1.0);
    // Design rule WITHOUT paradigm key -> treated as universal via COALESCE
    const noParadigmId = await addRagItem(
        'design_rule',
        'Button padding should use a 4px spacing grid',
        { category: 'spacing' },
        vec
    );
    // Figma token matching same query text & vector -> must be filtered out when itemType='design_rule'
    const tokenId = await addRagItem(
        'figma_token',
        'Button padding token 4px spacing',
        { name: 'btn-padding', category: 'spacing' },
        vec
    );
    // Non-matching paradigm rule
    await addRagItem(
        'design_rule',
        'Button padding vercel specific rule',
        { category: 'spacing', paradigm: 'vercel' },
        vec
    );

    // Insert row with malformed JSON metadata and another with literal "null" metadata
    const badJson = run(
        `INSERT INTO frontend_rag (type, content, metadata, status) VALUES ('design_rule', 'Button padding malformed json metadata', '{broken', 'active')`
    ).lastInsertRowid;
    run(
        `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, 'Button padding malformed json metadata', 'spacing', 'universal')`,
        [badJson]
    );
    const nullJson = run(
        `INSERT INTO frontend_rag (type, content, metadata, status) VALUES ('design_rule', 'Button padding null json metadata', 'null', 'active')`
    ).lastInsertRowid;
    run(
        `INSERT INTO frontend_rag_fts (rowid, content, category, paradigm) VALUES (?, 'Button padding null json metadata', 'spacing', 'universal')`,
        [nullJson]
    );

    // Filter by paradigm='refactoring-ui' and itemType='design_rule'
    const ftsResults = await searchRagFts('button padding', 10, 'refactoring-ui', 'design_rule');
    const ftsIds = ftsResults.map((r) => r.id);
    assert.ok(ftsIds.includes(noParadigmId), 'Missing paradigm metadata must default to universal');
    assert.ok(ftsIds.includes(badJson), 'Malformed JSON metadata must not crash and defaults to universal');
    assert.ok(ftsIds.includes(nullJson), 'null JSON metadata must safely parse to {}');
    assert.ok(!ftsIds.includes(tokenId), 'figma_token must not leak when itemType="design_rule"');

    for (const r of ftsResults) {
        assert.equal(typeof r.metadata, 'object');
        assert.notEqual(r.metadata, null);
    }

    // Hybrid searchRag with itemType='design_rule' excludes figma_token and respects minConfidence
    const hybrid = await searchRag(vec, 10, 0.5, 'refactoring-ui', 'button padding', 'design_rule');
    assert.ok(hybrid.every((r) => r.type === 'design_rule'));
    assert.ok(hybrid.some((r) => r.id === noParadigmId));

    // Strict minConfidence=0.99 filters out FTS5-only results whose confidence < 0.99
    const strictFtsOnly = await searchRag(null, 10, 0.99, null, 'button padding', 'design_rule');
    assert.equal(strictFtsOnly.length, 0);
}));

test('rag-engine: traverseGraph validates direction & depth, handles depth=0, and guards cycles in graph & provenance', withIsolatedMemoryDb(async () => {
    const id1 = await addRagItem('design_rule', 'Version 1 rule', { category: 'layout' });
    const id2 = await addRagItem('design_rule', 'Version 2 rule', { category: 'layout' }, null, id1);
    const id3 = await addRagItem('design_rule', 'Version 3 rule', { category: 'layout' }, null, id2);

    const badDir = await traverseGraph(id2, 'sideways', 2);
    assert.match(badDir.error, /Invalid direction/);

    const negDepth = await traverseGraph(id2, 'all', -1);
    assert.match(negDepth.error, /Invalid depth/);

    const floatDepth = await traverseGraph(id2, 'all', 1.5);
    assert.match(floatDepth.error, /Invalid depth/);

    const zeroDepth = await traverseGraph(id2, 'all', 0);
    assert.ok(!zeroDepth.error);
    assert.match(zeroDepth.output, /No parents found\./);
    assert.match(zeroDepth.output, /No children found\./);

    // Inject a cycle (id1.parent_id = id3) and verify both traverseGraph and getProvenance terminate cleanly
    run('UPDATE frontend_rag SET parent_id = ? WHERE id = ?', [id3, id1]);

    const cycleTraverse = await traverseGraph(id2, 'all', 10);
    assert.ok(!cycleTraverse.error);
    assert.match(cycleTraverse.output, new RegExp(`ID: ${id1}`));
    assert.match(cycleTraverse.output, new RegExp(`ID: ${id3}`));

    const cycleProv = await getProvenance(id3);
    assert.ok(!cycleProv.error);
    assert.match(cycleProv.output, new RegExp(`ID: ${id3}`));
    assert.match(cycleProv.output, new RegExp(`ID: ${id2}`));
    assert.match(cycleProv.output, new RegExp(`ID: ${id1}`));
}));

// ── 4. Domain searchProvider, ragAdapter, designSearch, design-rules ──────────

test('searchProvider: setDefaultSearchProvider does not overwrite custom provider, and queryDesignRules passes itemType="design_rule"', async () => {
    let captured = null;
    const customProvider = async (vec, k, threshold, paradigm, queryText, itemType) => {
        captured = { vec, k, threshold, paradigm, queryText, itemType };
        return [{ content: 'Rule X', confidence: 0.91 }];
    };

    setSearchProvider(customProvider);
    try {
        // setDefaultSearchProvider must NOT overwrite an already-registered provider
        setDefaultSearchProvider(async () => {
            throw new Error('Default provider should not overwrite custom provider');
        });

        const direct = await searchDesignRules([0.5], 4, 0.6, 'vercel', 'edge streaming');
        assert.equal(direct.length, 1);
        assert.equal(captured.itemType, 'design_rule');
        assert.equal(captured.paradigm, 'vercel');
        assert.equal(captured.queryText, 'edge streaming');

        // Verify queryDesignRules passes itemType='design_rule' through to searchProvider
        const origFetch = globalThis.fetch;
        globalThis.fetch = async () => ({
            ok: true,
            status: 200,
            json: async () => ({ embedding: makeUnitVector(config.embedding.dimension, 0, 0.5) }),
        });
        try {
            const rules = await queryDesignRules('contrast ratio', 'universal');
            assert.equal(rules.length, 1);
            assert.equal(rules[0].rule, 'Rule X');
            assert.equal(captured.itemType, 'design_rule');
        } finally {
            globalThis.fetch = origFetch;
        }
    } finally {
        setSearchProvider(searchRag);
    }
});

// ── 5. config.js, embed.js, llm.js, httpClient.js ─────────────────────────────

test('config.js: trims OLLAMA_NODES and preserves https:// scheme in default fallback node', async () => {
    const configUrl = pathToFileURL(path.resolve('src/config.js')).href;
    const { stdout } = await execFileAsync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `const m = await import(${JSON.stringify(configUrl)}); console.log(JSON.stringify({ nodes: m.config.ollama.nodes, url: m.OLLAMA_URL }));`,
        ],
        {
            env: {
                ...process.env,
                OLLAMA_URL: 'https://ollama.example.test:11434///',
                OLLAMA_NODES: '  ',
            },
        }
    );
    const parsed = JSON.parse(stdout.trim());
    assert.deepEqual(parsed.nodes, ['https://ollama.example.test:11434']);

    const { stdout: multiOut } = await execFileAsync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `const m = await import(${JSON.stringify(configUrl)}); console.log(JSON.stringify(m.config.ollama.nodes));`,
        ],
        {
            env: {
                ...process.env,
                OLLAMA_NODES: ' https://node-a.example.test:11434/ , , http://node-b.example.test:11434 ',
            },
        }
    );
    assert.deepEqual(JSON.parse(multiOut.trim()), [
        'https://node-a.example.test:11434/',
        'http://node-b.example.test:11434',
    ]);
});

test('embed.js: normalizes URLs, isolates per-call round-robin, and fails over on invalid/zero/wrong-dimension vectors', async () => {
    const origNodes = config.ollama.nodes;
    const origFetch = globalThis.fetch;
    const validVec = makeUnitVector(config.embedding.dimension, 2, 0.75);

    try {
        config.ollama.nodes = [' https://bad-node.example.test:11434/// ', '  https://good-node.example.test:11434/  '];
        const calls = [];

        globalThis.fetch = async (url) => {
            calls.push(url);
            if (url.startsWith('https://bad-node.example.test:11434/')) {
                // Return invalid all-zero vector -> must fail over to good node
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ embedding: Array(config.embedding.dimension).fill(0) }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ embedding: validVec }),
            };
        };

        // Run two concurrent requests to verify neither skips the healthy node
        const [r1, r2] = await Promise.all([
            getEmbedding('concurrent query 1'),
            getEmbedding('concurrent query 2'),
        ]);
        assert.deepEqual(r1, validVec);
        assert.deepEqual(r2, validVec);
        assert.ok(
            calls.every((u) => !u.includes('///') && !u.includes('http://https://')),
            `Unexpected malformed URLs: ${JSON.stringify(calls)}`
        );

        // Wrong-dimension or non-finite payload also fails over
        globalThis.fetch = async (url) => {
            if (url.startsWith('https://bad-node.example.test:11434/')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ embedding: [1, 2, 3] }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ embedding: validVec }),
            };
        };
        const r3 = await getEmbedding('dimension failover check');
        assert.deepEqual(r3, validVec);
    } finally {
        config.ollama.nodes = origNodes;
        globalThis.fetch = origFetch;
    }
});

test('llm.js: strips trailing slashes from apiUrl before appending /v1/chat/completions', async () => {
    const origFetch = globalThis.fetch;
    let calledUrl = null;
    globalThis.fetch = async (url) => {
        calledUrl = url;
        return {
            ok: true,
            status: 200,
            json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
        };
    };

    try {
        const text = await chat('sys', 'user', {
            model: 'test-model',
            apiUrl: 'https://llm.example.test:11434///',
            timeout: 5000,
        });
        assert.equal(text, 'ok');
        assert.equal(calledUrl, 'https://llm.example.test:11434/v1/chat/completions');
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('httpClient.js: combines external AbortSignal with explicit timeoutMs using AbortSignal.any', async () => {
    const origFetch = globalThis.fetch;
    let capturedSignal = null;

    globalThis.fetch = async (_url, init) => {
        capturedSignal = init.signal;
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
                const err = new Error('The operation was aborted');
                err.name = 'AbortError';
                reject(err);
            }, { once: true });
        });
    };

    try {
        const externalController = new AbortController();
        await assert.rejects(
            () => httpPost('http://127.0.0.1:1/test', { a: 1 }, { signal: externalController.signal, timeoutMs: 30 }),
            (err) => err instanceof HttpError && err.name === 'AbortError'
        );
        assert.notStrictEqual(capturedSignal, externalController.signal);
        assert.equal(externalController.signal.aborted, false);
        assert.equal(capturedSignal.aborted, true);
    } finally {
        globalThis.fetch = origFetch;
    }
});

// ── 6. src/index.js: validateToolArguments, isError on result.error, depth=0 ──

test('index.js: validateToolArguments rejects non-object args, missing required args, wrong types, and invalid enums', async () => {
    const colorDef = FRONTEND_TOOL_DEFINITIONS.find((t) => t.name === 'generate_color_palette');
    assert.throws(() => validateToolArguments(colorDef, 'not-an-object'), /expected an object/);
    assert.throws(() => validateToolArguments(colorDef, ['array']), /expected an object/);
    assert.throws(() => validateToolArguments(colorDef, {}), /Missing required argument "baseHex"/);
    assert.throws(() => validateToolArguments(colorDef, { baseHex: 123 }), /expected string/);

    const bpDef = FRONTEND_TOOL_DEFINITIONS.find((t) => t.name === 'generate_responsive_breakpoints');
    assert.deepEqual(validateToolArguments(bpDef, undefined), {});
    assert.deepEqual(validateToolArguments(bpDef, null), {});
    assert.throws(
        () => validateToolArguments(bpDef, { customBreakpoints: { '3xl': 1920 } }),
        /expected string/
    );

    const badArgRes = await dispatchFrontendTool({
        params: { name: 'generate_color_palette', arguments: ['bad'] },
    });
    assert.equal(badArgRes.isError, true);

    const badEnumRes = await dispatchFrontendTool({
        params: { name: 'frontend_traverse_graph', arguments: { id: 1, direction: 'diagonal' } },
    });
    assert.equal(badEnumRes.isError, true);

    const badHtmlRes = await dispatchFrontendTool({
        params: { name: 'analyze_layout_structure', arguments: { htmlString: 42 } },
    });
    assert.equal(badHtmlRes.isError, true);
});

test('index.js: dispatchFrontendTool preserves depth=0 for frontend_traverse_graph and sets isError on tool error objects', withIsolatedMemoryDb(async () => {
    const id1 = await addRagItem('design_rule', 'Parent rule', { category: 'layout' });
    const id2 = await addRagItem('design_rule', 'Child rule', { category: 'layout' }, null, id1);

    const res = await dispatchFrontendTool({
        params: {
            name: 'frontend_traverse_graph',
            arguments: { id: id2, direction: 'all', depth: 0 },
        },
    });
    assert.notEqual(res.isError, true);
    assert.match(res.content[0].text, /Parents \(Depth 0\)/);
    assert.match(res.content[0].text, /No parents found\./);

    // Trigger invalid input error from analyze_layout_structure / generate_component_styles (whitespace string)
    const emptyLayout = await dispatchFrontendTool({
        params: { name: 'analyze_layout_structure', arguments: { htmlString: '   ' } },
    });
    if (emptyLayout.content?.[0]?.text) {
        try {
            const parsed = JSON.parse(emptyLayout.content[0].text);
            if (parsed?.error) {
                assert.equal(emptyLayout.isError, true);
            }
        } catch {
            assert.equal(emptyLayout.isError, true);
        }
    }
}));

// ── 7. scripts/evaluate-swarm.js & scripts/seed-utils.js & WCAG rules ─────────

test('evaluate-swarm.js: closes transport if client.connect fails, defaults rethrowOnError to true, formats newlines, and forwards env', async () => {
    const env = buildChildEnv({
        MEMORY_DB_PATH: '/tmp/test.db',
        OLLAMA_URL: 'http://127.0.0.1:11434',
        OLLAMA_NODES: 'http://127.0.0.1:11434',
        EMBED_MODEL: 'test-embed',
        EMBED_DIMENSION: '1024',
        LLM_MODEL: 'test-llm',
        LLM_TIMEOUT_MS: '5000',
        DEBUG: 'true',
    });
    assert.equal(env.MEMORY_DB_PATH, '/tmp/test.db');
    assert.equal(env.EMBED_MODEL, 'test-embed');
    assert.equal(env.LLM_TIMEOUT_MS, '5000');

    let closed = false;
    const mockTransport = {
        close: async () => { closed = true; },
    };
    const failingConnectClient = {
        connect: async () => { throw new Error('connect boom'); },
        callTool: async () => { throw new Error('should not be called'); },
    };

    const origError = console.error;
    console.error = () => {};
    try {
        await assert.rejects(
            () => runSwarmEvaluation({ client: failingConnectClient, transport: mockTransport }),
            /connect boom/
        );
        assert.equal(closed, true, 'transport.close() must run even when client.connect() throws');

        // Explicit rethrowOnError: false suppresses throw
        closed = false;
        await runSwarmEvaluation({
            client: failingConnectClient,
            transport: mockTransport,
            rethrowOnError: false,
        });
        assert.equal(closed, true);
    } finally {
        console.error = origError;
    }

    // Verify multiline layout & CSS logs use real newlines (no literal \n escapes)
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));
    try {
        const happyClient = {
            connect: async () => {},
            callTool: async ({ name }) => {
                if (name === 'query_design_rules') {
                    return { isError: false, content: [{ text: JSON.stringify([{ rule: 'R1', confidence: 0.9 }]) }] };
                }
                if (name === 'generate_color_palette') {
                    return {
                        isError: false,
                        content: [{ text: JSON.stringify({ analogous: ['#111111'], accessibility: { contrast_ratio: 5.1, wcag_level: 'AA' } }) }],
                    };
                }
                if (name === 'analyze_layout_structure') {
                    return { isError: false, content: [{ text: JSON.stringify({ suggestion: 'line1\nline2' }) }] };
                }
                return { isError: false, content: [{ text: JSON.stringify({ css: '.a {\n  display: grid;\n}' }) }] };
            },
        };
        await runSwarmEvaluation({ client: happyClient, transport: { close: async () => {} } });
        const joined = logged.join('\n');
        assert.ok(joined.includes('        line1\n        line2'), 'Layout suggestion should split on actual newline');
        assert.ok(joined.includes('        .a {\n          display: grid;\n        }'), 'CSS should split on actual newline');
    } finally {
        console.log = origLog;
    }
});

test('seed-utils.js: precomputes embeddings, commits atomically (rolling back on error), deduplicates when truncateFirst=false, and propagates errors', withIsolatedMemoryDb(async () => {
    const vec = makeUnitVector(config.embedding.dimension, 1, 0.5);
    const rules = [
        { content: 'Rule alpha spacing 8px', metadata: { category: 'spacing', paradigm: 'universal' } },
        { content: 'Rule beta contrast 4.5:1', metadata: { category: 'accessibility', paradigm: 'universal' } },
    ];

    // Initial seed
    const count1 = await seedRules(rules, 'test', false, { embedFn: async () => vec });
    assert.equal(count1, 2);
    assert.equal(query(`SELECT * FROM frontend_rag WHERE type = 'design_rule'`).length, 2);

    // Re-running with truncateFirst=false is idempotent (skips duplicates even with whitespace differences)
    const count2 = await seedRules(
        [
            { content: '  Rule alpha   spacing 8px  ', metadata: { category: 'spacing', paradigm: 'universal' } },
            { content: 'Rule gamma typography', metadata: { category: 'typography', paradigm: 'universal' } },
        ],
        'test',
        false,
        { embedFn: async () => vec }
    );
    assert.equal(count2, 1);
    assert.equal(query(`SELECT * FROM frontend_rag WHERE type = 'design_rule'`).length, 3);

    // Embedding failure during truncateFirst=true MUST NOT destroy existing rules (precomputation happens before DB touch)
    let callNum = 0;
    await assert.rejects(
        () => seedRules(rules, 'failing-embed', true, {
            embedFn: async () => {
                callNum++;
                if (callNum === 2) throw new Error('embed provider down');
                return vec;
            },
        }),
        /embed provider down/
    );
    assert.equal(query(`SELECT * FROM frontend_rag WHERE type = 'design_rule'`).length, 3);

    // Mid-transaction DB error during truncateFirst=true rolls back truncation atomically
    getRawDb().exec(`
        CREATE TRIGGER fail_second_design_rule
        BEFORE INSERT ON frontend_rag
        WHEN NEW.content = 'Rule beta contrast 4.5:1'
        BEGIN
            SELECT RAISE(ABORT, 'simulated mid-tx failure');
        END;
    `);
    try {
        await assert.rejects(
            () => seedRules(rules, 'failing-tx', true, { embedFn: async () => vec }),
            /simulated mid-tx failure/
        );
        // All 3 original rules must still be intact!
        assert.equal(query(`SELECT * FROM frontend_rag WHERE type = 'design_rule'`).length, 3);
    } finally {
        getRawDb().exec('DROP TRIGGER IF EXISTS fail_second_design_rule');
    }
}));

test('WCAG seed scripts use accurate large text (18pt/14pt bold) and touch target (2.5.5 AAA / 2.5.8 AA) wording', () => {
    const seedSrc = fs.readFileSync(path.resolve('scripts/seed-design-rules.js'), 'utf8');
    assert.match(seedSrc, /18pt \(~24px\) regular or 14pt \(~18\.7px\) bold/);
    assert.match(seedSrc, /WCAG 2\.1 SC 2\.5\.5 \(Level AAA/);
    assert.match(seedSrc, /WCAG 2\.2 SC 2\.5\.8 \(Level AA\)/);
    assert.match(seedSrc, /24x24 CSS pixels/);

    const a11ySrc = fs.readFileSync(path.resolve('scripts/ingest-universal-a11y.js'), 'utf8');
    assert.match(a11ySrc, /WCAG 2\.1 SC 2\.5\.5 \(Level AAA/);
    assert.match(a11ySrc, /WCAG 2\.2 SC 2\.5\.8 Level AA/);
    assert.match(a11ySrc, /design recommendation/);
});

// ── 8. R02 Lens 1 Regression Tests (Astra #1-#10) ────────────────────────────

test('R02 #1: rag-engine rejects pending async operations when raw DB handle is replaced mid-flight', withIsolatedMemoryDb(async () => {
    await getDb();
    const seedId = await addRagItem('design_rule', 'Initial rule on DB1', { category: 'layout', paradigm: 'universal' });

    // Start operations bound to DB1, then replace DB1 with DB2 before awaiting
    const pAdd = addRagItem('design_rule', 'Should not land on DB2', { category: 'layout' });
    const pUpsert = upsertRagItem('figma_token', 'Token on DB1', { name: 'tok-1', category: 'color' }, null, 'name');
    const pSearch = searchRag(null, 5, 0.5, null, 'Initial rule');
    const pFts = searchRagFts('Initial rule', 5);
    const pProv = getProvenance(seedId);
    const pGraph = traverseGraph(seedId, 'all', 2);

    // Replace raw handle while the promises are suspended at `await getDb()`
    resetDbForTest();
    initDb(':memory:');

    for (const p of [pAdd, pUpsert, pSearch, pFts, pProv, pGraph]) {
        await assert.rejects(
            () => p,
            /Database handle was replaced before operation completed/
        );
    }

    // DB2 should initialize cleanly with zero leaked writes from DB1
    await getDb();
    assert.equal(query('SELECT * FROM frontend_rag').length, 0);

    // Also verify handle replacement during getDb() initialization itself is rejected
    resetRagEngineForTest();
    resetDbForTest();
    const initPromise = getDb();
    resetDbForTest();
    initDb(':memory:');
    await assert.rejects(
        () => initPromise,
        /Database handle changed during initialization/
    );

    // Subsequent getDb() recovers cleanly on the replacement handle
    const ok = await getDb();
    assert.equal(ok, true);
}));

test('R02 #2: getDb enforces per-waiter deadline race and owner final deadline check', withIsolatedMemoryDb(async () => {
    const origDateNow = Date.now;
    const origError = console.error;
    console.error = () => {};
    try {
        // Part A: Owner final deadline check fires AFTER schema, migrations, and FTS5 backfill
        // right before publishing initializedRawDb / vecDimensionMismatch
        const raw = initDb(':memory:');
        const sqliteVec = await import('sqlite-vec');
        sqliteVec.load(raw);
        const mismatchedDim = config.embedding.dimension === 3 ? 4 : 3;
        raw.exec(`
            CREATE TABLE frontend_rag (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT NOT NULL,
                parent_id INTEGER REFERENCES frontend_rag(id),
                version_id INTEGER DEFAULT 1,
                status TEXT DEFAULT 'active',
                action_trace TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE VIRTUAL TABLE frontend_rag_vec USING vec0(
                id INTEGER PRIMARY KEY,
                embedding float[${mismatchedDim}]
            );
            INSERT INTO frontend_rag (type, content, metadata, status)
            VALUES ('design_rule', 'Backfill sentinel rule', '{"category":"layout","paradigm":"universal"}', 'active');
        `);

        let fakeNow = 10_000;
        let reachedFinalBoundary = false;
        Date.now = () => {
            if (!reachedFinalBoundary && raw.open) {
                try {
                    const row = raw.prepare('SELECT COUNT(*) AS c FROM frontend_rag_fts').get();
                    if (row && row.c === 1) {
                        reachedFinalBoundary = true;
                        fakeNow = 10_200;
                    }
                } catch {
                    // frontend_rag_fts not created yet
                }
            }
            return fakeNow;
        };

        await assert.rejects(
            () => getDb({ timeoutMs: 50 }),
            /Database initialization timed out after 50ms/
        );
        assert.equal(
            reachedFinalBoundary,
            true,
            'Timeout must fire at the final deadline check after FTS5 backfill completes'
        );
        assert.equal(
            hasVecDimensionMismatch(),
            false,
            'Timed-out initialization must not publish vecDimensionMismatch'
        );

        // Restore real clock and verify state was not poisoned (same handle recovers cleanly)
        Date.now = origDateNow;
        const recovered = await getDb();
        assert.equal(recovered, true);
        assert.equal(
            hasVecDimensionMismatch(),
            true,
            'Recovered initialization on mismatched vector table must set vecDimensionMismatch'
        );

        // Part B: Secondary waiter with tighter timeoutMs rejects independently without poisoning owner
        resetRagEngineForTest();
        resetDbForTest();
        let clock = 20_000;
        Date.now = () => clock;

        const ownerPromise = getDb({ timeoutMs: 5000 });
        const tightWaiterPromise = getDb({ timeoutMs: 5 });

        // Advance clock past tightWaiter's 5ms budget but well within owner's 5000ms budget
        clock = 20_025;

        await assert.rejects(
            () => tightWaiterPromise,
            /Database initialization timed out after 5ms/
        );
        const ownerResult = await ownerPromise;
        assert.equal(ownerResult, true);
    } finally {
        Date.now = origDateNow;
        console.error = origError;
    }
}));

test('R02 #3/#10: canonicalJsonStringify sorts keys iteratively, enforces depth/cycle guards, and stabilizes upsertRagItem equality', withIsolatedMemoryDb(async () => {
    const objA = {
        z: 1,
        nested: { b: [2, { d: 4, c: 3 }], a: true },
        ignored: undefined,
        arrWithUndef: [1, undefined, 2],
    };
    const objB = {
        arrWithUndef: [1, undefined, 2],
        nested: { a: true, b: [2, { c: 3, d: 4 }] },
        z: 1,
    };
    assert.equal(canonicalJsonStringify(objA), canonicalJsonStringify(objB));
    assert.equal(
        canonicalJsonStringify(objA),
        '{"arrWithUndef":[1,null,2],"nested":{"a":true,"b":[2,{"c":3,"d":4}]},"z":1}'
    );
    // Array order must be preserved
    assert.notEqual(canonicalJsonStringify([1, 2]), canonicalJsonStringify([2, 1]));

    // Shared non-circular DAG reference succeeds
    const shared = { b: 2, a: 1 };
    assert.equal(canonicalJsonStringify({ y: shared, x: shared }), '{"x":{"a":1,"b":2},"y":{"a":1,"b":2}}');

    // Circular structure throws TypeError
    const cyclic = { name: 'loop' };
    cyclic.self = cyclic;
    assert.throws(() => canonicalJsonStringify(cyclic), TypeError);

    // Depth bound throws cleanly
    assert.throws(() => canonicalJsonStringify({ a: { b: { c: 1 } } }, 1), /exceeded maximum depth/);

    // upsertRagItem treats reordered nested composite metadata keys as unchanged
    const vec = makeUnitVector(config.embedding.dimension, 1, 1.0);
    const first = await upsertRagItem(
        'figma_token',
        'Shadow token lg',
        { name: 'shadow-lg', category: 'elevation', composite: { spread: 0, blur: 16, offsets: [{ y: 4, x: 0 }] } },
        vec,
        'name'
    );
    assert.equal(first.action, 'inserted');

    const second = await upsertRagItem(
        'figma_token',
        'Shadow token lg',
        { composite: { offsets: [{ x: 0, y: 4 }], blur: 16, spread: 0 }, category: 'elevation', name: 'shadow-lg' },
        vec,
        'name'
    );
    assert.equal(second.action, 'unchanged');
    assert.equal(second.id, first.id);
    assert.equal(query(`SELECT * FROM frontend_rag WHERE type = 'figma_token'`).length, 1);
}));

test('R02 #4/#5: upsertRagItem reconciles legacy active duplicates and backfills missing vectors on retry', withIsolatedMemoryDb(async () => {
    await getDb();
    const vec1 = makeUnitVector(config.embedding.dimension, 2, 1.0);
    const vec2 = makeUnitVector(config.embedding.dimension, 3, 1.0);

    // Part A: Single token inserted without vector (e.g. embed outage) gets vector backfilled on retry
    const tokenRes = await upsertRagItem(
        'figma_token',
        'Token brand-accent: #0ea5e9',
        { name: 'brand-accent', value: '#0ea5e9', category: 'color' },
        null,
        'name'
    );
    assert.equal(tokenRes.action, 'inserted');
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(tokenRes.id)]).length, 0);

    const retryBackfill = await upsertRagItem(
        'figma_token',
        'Token brand-accent: #0ea5e9',
        { value: '#0ea5e9', name: 'brand-accent', category: 'color' },
        vec1,
        'name'
    );
    assert.equal(retryBackfill.action, 'unchanged');
    assert.equal(retryBackfill.vectorBackfilled, true);
    assert.equal(retryBackfill.id, tokenRes.id);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(tokenRes.id)]).length, 1);

    // Part B: Legacy active duplicates where newest matches incoming content/meta
    const dupOldId = await addRagItem(
        'figma_token',
        'Token surface-bg: #ffffff',
        { name: 'surface-bg', value: '#ffffff', category: 'color' },
        vec1
    );
    const dupNewId = await addRagItem(
        'figma_token',
        'Token surface-bg: #ffffff',
        { name: 'surface-bg', value: '#ffffff', category: 'color' },
        null
    );
    assert.equal(
        query(`SELECT id FROM frontend_rag WHERE type = 'figma_token' AND status = 'active' AND json_extract(metadata, '$.name') = 'surface-bg'`).length,
        2
    );

    const reconciled = await upsertRagItem(
        'figma_token',
        'Token surface-bg: #ffffff',
        { category: 'color', value: '#ffffff', name: 'surface-bg' },
        vec2,
        'name'
    );
    assert.equal(reconciled.action, 'updated');
    assert.equal(reconciled.id, dupNewId);
    assert.equal(reconciled.vectorBackfilled, true);

    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [dupOldId])[0].status, 'deprecated');
    assert.equal(query('SELECT rowid FROM frontend_rag_fts WHERE rowid = ?', [dupOldId]).length, 0);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(dupOldId)]).length, 0);
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [dupNewId])[0].status, 'active');
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(dupNewId)]).length, 1);

    // Part C: Legacy active duplicates where newest differs -> deprecates ALL matches and inserts v+1
    const diffDup1 = await addRagItem('figma_token', 'Token radius-md: 6px', { name: 'radius-md', value: '6px' }, vec1);
    const diffDup2 = await addRagItem('figma_token', 'Token radius-md: 8px', { name: 'radius-md', value: '8px' }, vec1);

    const updatedAll = await upsertRagItem(
        'figma_token',
        'Token radius-md: 12px',
        { name: 'radius-md', value: '12px' },
        vec2,
        'name'
    );
    assert.equal(updatedAll.action, 'updated');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [diffDup1])[0].status, 'deprecated');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [diffDup2])[0].status, 'deprecated');
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id IN (?, ?)', [BigInt(diffDup1), BigInt(diffDup2)]).length, 0);
    assert.equal(query('SELECT rowid FROM frontend_rag_fts WHERE rowid IN (?, ?)', [diffDup1, diffDup2]).length, 0);
    const activeRadius = query('SELECT parent_id, version_id, status FROM frontend_rag WHERE id = ?', [updatedAll.id])[0];
    assert.equal(activeRadius.status, 'active');
    assert.equal(activeRadius.parent_id, diffDup2);
    assert.equal(activeRadius.version_id, 2);
}));

test('R02 #8: traverseGraph child traversal guards 2-node cycle (1 -> 2 -> 1) without float affinity mismatch', withIsolatedMemoryDb(async () => {
    const id1 = await addRagItem('design_rule', 'Cycle node 1', { category: 'layout' });
    const id2 = await addRagItem('design_rule', 'Cycle node 2', { category: 'layout' }, null, id1);
    run('UPDATE frontend_rag SET parent_id = ? WHERE id = ?', [id2, id1]);

    const res = await traverseGraph(id1, 'children', 5);
    assert.ok(!res.error);
    const childrenSection = res.output.split('--- ⬇️ Children')[1] || '';
    assert.match(childrenSection, new RegExp(`ID: ${id2} \\(`));
    assert.doesNotMatch(
        childrenSection,
        new RegExp(`ID: ${id1} \\(`),
        `Root node ID ${id1} must not reappear as its own descendant in a 1 -> 2 -> 1 cycle`
    );
}));

test('R02 #9: getProvenance returns complete 102-version acyclic history without silent 100-node truncation', withIsolatedMemoryDb(async () => {
    await getDb();
    let prevId = null;
    const tx = getRawDb().transaction(() => {
        for (let v = 1; v <= 102; v++) {
            const { lastInsertRowid } = run(
                `INSERT INTO frontend_rag (type, content, metadata, parent_id, version_id, status) VALUES ('design_rule', ?, '{}', ?, ?, ?)`,
                [`Acyclic rule version ${v}`, prevId, v, v === 102 ? 'active' : 'deprecated']
            );
            prevId = lastInsertRowid;
        }
    });
    tx();

    const prov = await getProvenance(prevId);
    assert.ok(!prov.error);
    assert.match(prov.output, /\[Ver 102\]/);
    assert.match(prov.output, /\[Ver 2\]/);
    assert.match(prov.output, /\[Ver 1\]/);
    assert.doesNotMatch(prov.output, /Provenance trace truncated/);
}));

test('R02 #4/#5/#6/#7: seed-utils zero-vector reseed guard, rule vector backfill, paradigm-scoped dedupe, and universal a11y supersession', withIsolatedMemoryDb(async () => {
    const vecA = makeUnitVector(config.embedding.dimension, 1, 0.8);
    const vecB = makeUnitVector(config.embedding.dimension, 2, 0.8);
    const zeroVec = Array(config.embedding.dimension).fill(0);

    // 1. Zero-vector destructive reseed guard preserves existing rows and vectors
    const seededInitial = await seedRules(
        [
            { content: 'Keep strong focus rings', metadata: { category: 'accessibility', paradigm: 'universal' } },
            { content: 'Use consistent 8px grid', metadata: { category: 'spacing', paradigm: 'universal' } },
        ],
        'initial',
        false,
        { embedFn: async () => vecA }
    );
    assert.equal(seededInitial, 2);
    assert.equal(query('SELECT id FROM frontend_rag_vec').length, 2);

    await assert.rejects(
        () => seedRules(
            [{ content: 'Replacement lexical rule', metadata: { category: 'spacing', paradigm: 'universal' } }],
            'destructive-zero',
            true,
            { embedFn: async () => zeroVec }
        ),
        /Aborting destructive reseed: embedding service returned a zero vector/
    );
    // Existing rules and vectors must be completely preserved
    assert.equal(query(`SELECT * FROM frontend_rag WHERE type = 'design_rule' AND status = 'active'`).length, 2);
    assert.equal(query('SELECT id FROM frontend_rag_vec').length, 2);

    // Explicit allowLexicalOnly: true allows lexical-only replacement
    const lexicalReplaced = await seedRules(
        [{ content: 'Replacement lexical rule', metadata: { category: 'spacing', paradigm: 'universal' } }],
        'destructive-lexical-ok',
        true,
        { embedFn: async () => zeroVec, allowLexicalOnly: true }
    );
    assert.equal(lexicalReplaced, 1);
    assert.equal(query('SELECT id FROM frontend_rag_vec').length, 0);

    // 2. Retry vector backfill for an existing rule seeded without a vector
    const ruleRow = query(`SELECT id FROM frontend_rag WHERE content = 'Replacement lexical rule' AND status = 'active'`)[0];
    assert.ok(ruleRow);
    const backfillCount = await seedRules(
        [{ content: 'Replacement lexical rule', metadata: { category: 'spacing', paradigm: 'universal' } }],
        'backfill-rule',
        false,
        { embedFn: async () => vecB }
    );
    assert.equal(backfillCount, 0, 'Vector backfill must not insert a duplicate rule');
    assert.equal(query(`SELECT id FROM frontend_rag WHERE content = 'Replacement lexical rule' AND status = 'active'`).length, 1);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(ruleRow.id)]).length, 1);

    // 3. Paradigm-scoped supplemental dedupe keeps identical text separate across paradigms
    const sharedText = 'Prefer high contrast muted neutral borders over heavy shadows';
    const paradigmInserted = await seedRules(
        [
            { content: sharedText, metadata: { category: 'visual', paradigm: 'vercel' } },
            { content: sharedText, metadata: { category: 'visual', paradigm: 'refactoring-ui' } },
            { content: `  ${sharedText}  `, metadata: { category: 'visual', paradigm: 'VERCEL' } },
        ],
        'paradigm-dedupe',
        false,
        { embedFn: async () => vecA }
    );
    assert.equal(paradigmInserted, 2);
    const paradigmRows = query(`SELECT metadata FROM frontend_rag WHERE content = ? AND status = 'active'`, [sharedText]);
    assert.equal(paradigmRows.length, 2);
    const paradigms = paradigmRows.map((r) => JSON.parse(r.metadata).paradigm).sort();
    assert.deepEqual(paradigms, ['refactoring-ui', 'vercel']);

    // 4. Legacy universal a11y touch-target wording is superseded cleanly by ingest-universal-a11y.js RULES
    const legacyWording = 'Interactive elements must not only have a 44x44 CSS pixel touch target, but there must be adequate spacing (at least 8px) between adjacent touch targets to prevent accidental taps.';
    const legacyId = await addRagItem(
        'design_rule',
        legacyWording,
        { category: 'accessibility', paradigm: 'universal', priority: 'high' },
        vecA
    );
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(legacyId)]).length, 1);

    const a11yInserted = await seedRules(
        UNIVERSAL_A11Y_RULES,
        'Universal Accessibility',
        false,
        { embedFn: async () => vecB }
    );
    assert.equal(a11yInserted, UNIVERSAL_A11Y_RULES.length);

    const legacyAfter = query('SELECT status FROM frontend_rag WHERE id = ?', [legacyId])[0];
    assert.equal(legacyAfter.status, 'deprecated');
    assert.equal(query('SELECT rowid FROM frontend_rag_fts WHERE rowid = ?', [legacyId]).length, 0);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(legacyId)]).length, 0);

    const activeTouchRule = query(
        `SELECT id, parent_id, version_id, status FROM frontend_rag WHERE type = 'design_rule' AND status = 'active' AND content LIKE '%WCAG 2.1 SC 2.5.5%'`
    )[0];
    assert.ok(activeTouchRule, 'Corrected touch-target rule must be active');
    assert.equal(activeTouchRule.parent_id, legacyId);
    assert.equal(activeTouchRule.version_id, 2);
    assert.equal(query('SELECT id FROM frontend_rag_vec WHERE id = ?', [BigInt(activeTouchRule.id)]).length, 1);
}));

// ── 9. R03 Lens 1 Regression Tests (Astra #1-#8) ─────────────────────────────

test('R03 #1: cold-start operations reject cleanly when DB1 is replaced by DB2 mid-await without touching DB2', withIsolatedMemoryDb(async () => {
    // Cold start: no raw DB open yet (preAwaitRawDb === null)
    const pAdd = addRagItem('design_rule', 'Cold-start write intended for DB1', { category: 'layout' });
    const pUpsert = upsertRagItem('figma_token', 'Cold-start token for DB1', { name: 'cold-tok', category: 'color' }, null, 'name');
    const pSearch = searchRag(null, 5, 0.5, null, 'Cold-start');
    const pFts = searchRagFts('Cold-start', 5);

    // Replace DB1 with DB2 synchronously while cold-start operations are awaiting init
    resetDbForTest();
    initDb(':memory:');

    // Concurrently initialize DB2 so DB2 is live and active while DB1 callers unwind
    const db2Ready = await getDb();
    assert.equal(db2Ready, true);

    for (const p of [pAdd, pUpsert, pSearch, pFts]) {
        await assert.rejects(
            () => p,
            /Database handle was replaced before operation completed/
        );
    }

    // DB2 must remain completely untouched
    assert.equal(query('SELECT * FROM frontend_rag').length, 0);
}));

test('R03 #7: shared getDb() rejects cleanly across DB handle replacement both in-flight and post-init', withIsolatedMemoryDb(async () => {
    // Part A: In-flight shared getDb() callers both reject when DB1 is replaced before init completes
    const pInFlight1 = getDb();
    const pInFlight2 = getDb();

    resetDbForTest();
    initDb(':memory:');

    // A fresh caller arriving after DB2 is opened gets a fresh entry for DB2 and succeeds
    const pDb2 = getDb();

    await assert.rejects(() => pInFlight1, /Database handle changed during initialization/);
    await assert.rejects(() => pInFlight2, /Database handle changed during initialization/);
    assert.equal(await pDb2, true);

    // Part B: Already-initialized getDb() waiter rejects if DB2 is replaced by DB3 before await resumes
    const pShared = getDb();
    resetDbForTest();
    initDb(':memory:');

    await assert.rejects(
        () => pShared,
        /Database handle was replaced before initialization completed/
    );

    // DB3 initializes cleanly afterwards
    assert.equal(await getDb(), true);
}));

test('R03 #2: seedRules rejects when the bound raw DB handle is replaced during async embedding preparation', withIsolatedMemoryDb(async () => {
    await getDb();
    const vec = makeUnitVector(config.embedding.dimension, 1, 0.8);

    await assert.rejects(
        () => seedRules(
            [{ content: 'Rule prepared against DB1', metadata: { category: 'layout', paradigm: 'universal' } }],
            'displaced-handle',
            false,
            {
                embedFn: async () => {
                    // Displace DB1 with DB2 during async embedding preparation
                    resetDbForTest();
                    initDb(':memory:');
                    await getDb();
                    return vec;
                },
            }
        ),
        /Database handle was replaced during seed preparation/
    );

    // DB2 must remain untouched with zero leaked rules
    assert.equal(query(`SELECT * FROM frontend_rag WHERE type = 'design_rule'`).length, 0);
}));

test('R03 #3: seedRules aborts destructive reseed on existing vector dimension mismatch unless allowLexicalOnly is true', withIsolatedMemoryDb(async () => {
    const origError = console.error;
    console.error = () => {};
    try {
        // Pre-create DB with legacy float[4] vector table while config.embedding.dimension is 1024
        const raw = initDb(':memory:');
        const sqliteVec = await import('sqlite-vec');
        sqliteVec.load(raw);
        raw.exec(`
            CREATE TABLE frontend_rag (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT NOT NULL,
                parent_id INTEGER REFERENCES frontend_rag(id),
                version_id INTEGER DEFAULT 1,
                status TEXT DEFAULT 'active',
                action_trace TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE VIRTUAL TABLE frontend_rag_vec USING vec0(
                id INTEGER PRIMARY KEY,
                embedding float[4]
            );
            CREATE VIRTUAL TABLE frontend_rag_fts USING fts5(content, category, paradigm);
        `);

        await getDb();
        const existingId = await addRagItem(
            'design_rule',
            'Existing rule on legacy float4 DB',
            { category: 'spacing', paradigm: 'universal' },
            null
        );
        assert.ok(existingId > 0);

        const vec1024 = makeUnitVector(config.embedding.dimension, 1, 0.9);
        await assert.rejects(
            () => seedRules(
                [{ content: 'Replacement rule blocked by mismatch', metadata: { category: 'spacing', paradigm: 'universal' } }],
                'dim-mismatch-guard',
                true,
                { embedFn: async () => vec1024 }
            ),
            /Aborting destructive reseed: existing vector table dimension does not match EMBED_DIMENSION/
        );

        // Existing rule must remain intact
        const remaining = query(`SELECT id, content FROM frontend_rag WHERE type = 'design_rule' AND status = 'active'`);
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0].id, existingId);

        // Explicit allowLexicalOnly: true permits lexical-only replacement
        const replaced = await seedRules(
            [{ content: 'Allowed lexical replacement rule', metadata: { category: 'spacing', paradigm: 'universal' } }],
            'dim-mismatch-lexical-ok',
            true,
            { embedFn: async () => vec1024, allowLexicalOnly: true }
        );
        assert.equal(replaced, 1);
        const afterRows = query(`SELECT content FROM frontend_rag WHERE type = 'design_rule' AND status = 'active'`);
        assert.equal(afterRows.length, 1);
        assert.equal(afterRows[0].content, 'Allowed lexical replacement rule');
        assert.equal(query('SELECT id FROM frontend_rag_vec').length, 0);
    } finally {
        console.error = origError;
    }
}));

test('R03 #4: seedRules uses unambiguous JSON-tuple compound dedupe key isolating delimiter collisions', withIsolatedMemoryDb(async () => {
    const vec = makeUnitVector(config.embedding.dimension, 2, 0.7);
    const rules = [
        { content: 'dark::Focus', metadata: { category: 'color', paradigm: 'brand' } },
        { content: 'Focus', metadata: { category: 'color', paradigm: 'brand::dark' } },
    ];

    const inserted = await seedRules(rules, 'delimiter-isolation', false, { embedFn: async () => vec });
    assert.equal(inserted, 2);

    const rows = query(
        `SELECT content, metadata FROM frontend_rag WHERE type = 'design_rule' AND status = 'active' ORDER BY id ASC`
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(
        rows.map((r) => [JSON.parse(r.metadata).paradigm, r.content]),
        [
            ['brand', 'dark::Focus'],
            ['brand::dark', 'Focus'],
        ]
    );

    // Re-seeding both must be idempotent
    const reseeded = await seedRules(rules, 'delimiter-isolation-retry', false, { embedFn: async () => vec });
    assert.equal(reseeded, 0);
}));

test('R03 #5: upsertRagItem enforces typed JSON matching so booleans, numbers, and strings never collide', withIsolatedMemoryDb(async () => {
    const vec = makeUnitVector(config.embedding.dimension, 3, 0.8);

    const rBoolTrue = await upsertRagItem('figma_token', 'Bool true token', { value: true, category: 'flag' }, vec, 'value');
    const rNumOne = await upsertRagItem('figma_token', 'Numeric 1 token', { value: 1, category: 'scale' }, vec, 'value');
    const rStrOne = await upsertRagItem('figma_token', 'String "1" token', { value: '1', category: 'label' }, vec, 'value');
    const rBoolFalse = await upsertRagItem('figma_token', 'Bool false token', { value: false, category: 'flag' }, vec, 'value');
    const rNumZero = await upsertRagItem('figma_token', 'Numeric 0 token', { value: 0, category: 'scale' }, vec, 'value');

    assert.equal(rBoolTrue.action, 'inserted');
    assert.equal(rNumOne.action, 'inserted');
    assert.equal(rStrOne.action, 'inserted');
    assert.equal(rBoolFalse.action, 'inserted');
    assert.equal(rNumZero.action, 'inserted');
    assert.equal(query(`SELECT id FROM frontend_rag WHERE type = 'figma_token' AND status = 'active'`).length, 5);

    // Updating boolean true must only deprecate the boolean true row, leaving numeric 1 and string "1" active
    const updatedTrue = await upsertRagItem('figma_token', 'Bool true token v2', { value: true, category: 'flag' }, vec, 'value');
    assert.equal(updatedTrue.action, 'updated');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [rBoolTrue.id])[0].status, 'deprecated');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [rNumOne.id])[0].status, 'active');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [rStrOne.id])[0].status, 'active');

    // Re-upserting numeric 1 unchanged must hit numeric 1 without touching boolean or string rows
    const unchangedNumOne = await upsertRagItem('figma_token', 'Numeric 1 token', { value: 1, category: 'scale' }, vec, 'value');
    assert.equal(unchangedNumOne.action, 'unchanged');
    assert.equal(unchangedNumOne.id, rNumOne.id);

    // Updating string "1" must only deprecate the string "1" row
    const updatedStrOne = await upsertRagItem('figma_token', 'String "1" token v2', { value: '1', category: 'label' }, vec, 'value');
    assert.equal(updatedStrOne.action, 'updated');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [rStrOne.id])[0].status, 'deprecated');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [rNumOne.id])[0].status, 'active');
    assert.equal(query('SELECT status FROM frontend_rag WHERE id = ?', [updatedTrue.id])[0].status, 'active');
}));

test('R03 #6: seedRules persists canonical lowercase paradigm and SQL search matches legacy uppercase paradigms case-insensitively', withIsolatedMemoryDb(async () => {
    const vec = makeUnitVector(config.embedding.dimension, 4, 0.9);
    const ruleText = 'Stream server-rendered edge layouts with crisp 1px borders';

    const inserted = await seedRules(
        [{ content: ruleText, metadata: { category: 'layout', paradigm: 'VERCEL' } }],
        'uppercase-paradigm',
        false,
        { embedFn: async () => vec }
    );
    assert.equal(inserted, 1);

    // Persisted metadata and FTS5 column must be canonical lowercase 'vercel'
    const stored = query(`SELECT id, metadata FROM frontend_rag WHERE content = ? AND status = 'active'`, [ruleText])[0];
    assert.equal(JSON.parse(stored.metadata).paradigm, 'vercel');
    const ftsRow = query(`SELECT paradigm FROM frontend_rag_fts WHERE rowid = ?`, [stored.id])[0];
    assert.equal(ftsRow.paradigm, 'vercel');

    // Re-seeding with lowercase 'vercel' deduplicates cleanly
    const deduped = await seedRules(
        [{ content: ruleText, metadata: { category: 'layout', paradigm: 'vercel' } }],
        'lowercase-dedupe',
        false,
        { embedFn: async () => vec }
    );
    assert.equal(deduped, 0);

    // Pre-existing legacy row with uppercase 'VERCEL' in metadata must still match lowercase 'vercel' queries
    const legacyText = 'Legacy uppercase vercel edge caching guideline';
    const legacyId = await addRagItem(
        'design_rule',
        legacyText,
        { category: 'performance', paradigm: 'VERCEL' },
        vec
    );
    assert.ok(legacyId > 0);

    const ftsHits = await searchRagFts('edge', 10, 'vercel', 'design_rule');
    const ftsHitIds = ftsHits.map((r) => r.id);
    assert.ok(ftsHitIds.includes(stored.id), 'FTS search must find canonicalized seeded rule');
    assert.ok(ftsHitIds.includes(legacyId), 'FTS search must match legacy uppercase VERCEL row for lowercase vercel query');

    const hybridHits = await searchRag(vec, 10, 0.5, 'vercel', 'edge', 'design_rule');
    const hybridHitIds = hybridHits.map((r) => r.id);
    assert.ok(hybridHitIds.includes(stored.id), 'Hybrid vector+FTS search must find canonicalized seeded rule');
    assert.ok(hybridHitIds.includes(legacyId), 'Hybrid vector+FTS search must match legacy uppercase VERCEL row for lowercase vercel query');

    const vecOnlyHits = await searchRag(vec, 10, 0.5, 'vercel', null, 'design_rule');
    const vecOnlyHitIds = vecOnlyHits.map((r) => r.id);
    assert.ok(vecOnlyHitIds.includes(stored.id), 'Vector-only search must find canonicalized seeded rule');
    assert.ok(vecOnlyHitIds.includes(legacyId), 'Vector-only search must match legacy uppercase VERCEL row for lowercase vercel query');
}));

// ── 10. R04 Lens 1 Regression Tests ──────────────────────────────────────────

test('R04 #1: seedRules rejects handle replacement across late acquisition microtasks (6 and 7) without harming DB2', withIsolatedMemoryDb(async () => {
    const vec = makeUnitVector(config.embedding.dimension, 1, 0.85);

    for (const yieldTicks of [6, 7]) {
        resetRagEngineForTest();
        resetDbForTest();
        await getDb();

        let releaseEmbed;
        const embedGate = new Promise((resolve) => {
            releaseEmbed = resolve;
        });

        const pendingSeed = seedRules(
            [{ content: 'DB1 replacement', metadata: { category: 'layout', paradigm: 'universal' } }],
            'db1-swap',
            true,
            {
                embedFn: async () => {
                    await embedGate;
                    return vec;
                },
            }
        );

        for (let i = 0; i < yieldTicks; i++) {
            await Promise.resolve();
        }

        // Displace DB1 with initialized DB2 containing a sentinel rule
        resetDbForTest();
        initDb(':memory:');
        await getDb();
        const sentinelId = await addRagItem(
            'design_rule',
            `DB2 sentinel rule (ticks=${yieldTicks})`,
            { category: 'layout', paradigm: 'universal' },
            vec
        );

        releaseEmbed();

        await assert.rejects(
            () => pendingSeed,
            /Database handle was replaced/,
            `seedRules displaced at ${yieldTicks} microtasks must reject`
        );

        const db2Rows = query(`SELECT id, content FROM frontend_rag WHERE type = 'design_rule' AND status = 'active'`);
        assert.equal(db2Rows.length, 1, `DB2 must retain exactly its sentinel rule (ticks=${yieldTicks})`);
        assert.equal(db2Rows[0].id, sentinelId);
        assert.equal(db2Rows[0].content, `DB2 sentinel rule (ticks=${yieldTicks})`);
    }
}));

test('R04 #2: getDb() rejects late post-await handle displacement (microtasks 1..8, including 6) and leaves DB2 uninitialized', withIsolatedMemoryDb(async () => {
    let displacedAtSix = false;

    for (let yieldTicks = 1; yieldTicks <= 8; yieldTicks++) {
        resetRagEngineForTest();
        resetDbForTest();
        await getDb();

        const pending = getDb();
        for (let i = 0; i < yieldTicks; i++) {
            await Promise.resolve();
        }

        const stillPendingBeforeSwap = inspect(pending).includes('<pending>');

        // Close DB1 and open uninitialized DB2
        resetDbForTest();
        const db2 = initDb(':memory:');

        if (stillPendingBeforeSwap) {
            await assert.rejects(
                () => pending,
                /Database handle was replaced before initialization completed/,
                `Displaced getDb() at ${yieldTicks} microtasks must reject`
            );
            if (yieldTicks === 6) {
                displacedAtSix = true;
            }
        } else {
            assert.equal(await pending, true);
        }

        const db2Tables = db2
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'frontend_rag'`)
            .all();
        assert.equal(
            db2Tables.length,
            0,
            `Uninitialized DB2 must remain uninitialized after getDb() displacement at ${yieldTicks} microtasks`
        );
    }

    assert.equal(displacedAtSix, true, '6-microtask late displacement must be caught and rejected by getDb()');
}));

test('R04 #3: unified normalizeParadigm and SQLite norm_paradigm match non-ASCII, padded, and empty paradigms bidirectionally in FTS and vector-only search', withIsolatedMemoryDb(async () => {
    const vec = makeUnitVector(config.embedding.dimension, 5, 0.9);

    const seededCount = await seedRules(
        [{ content: 'Aurora seeded munich spacing guideline', metadata: { category: 'spacing', paradigm: 'MÜNCHEN' } }],
        'non-ascii-paradigm',
        false,
        { embedFn: async () => vec }
    );
    assert.equal(seededCount, 1);

    const seededMunich = query(
        `SELECT id, metadata FROM frontend_rag WHERE content = 'Aurora seeded munich spacing guideline' AND status = 'active'`
    )[0];
    assert.equal(JSON.parse(seededMunich.metadata).paradigm, 'münchen');

    const rawMunichId = await addRagItem(
        'design_rule',
        'Aurora raw munich typography guideline',
        { category: 'typography', paradigm: 'MÜNCHEN' },
        vec
    );
    const paddedVercelId = await addRagItem(
        'design_rule',
        'Aurora padded vercel border guideline',
        { category: 'layout', paradigm: ' VERCEL ' },
        vec
    );
    const emptyParadigmId = await addRagItem(
        'design_rule',
        'Aurora empty paradigm universal guideline',
        { category: 'layout', paradigm: '' },
        vec
    );
    const linearId = await addRagItem(
        'design_rule',
        'Aurora linear exclusive guideline',
        { category: 'layout', paradigm: 'linear' },
        vec
    );

    // Verify FTS5 paradigm column was normalized on insert
    assert.equal(query(`SELECT paradigm FROM frontend_rag_fts WHERE rowid = ?`, [rawMunichId])[0].paradigm, 'münchen');
    assert.equal(query(`SELECT paradigm FROM frontend_rag_fts WHERE rowid = ?`, [paddedVercelId])[0].paradigm, 'vercel');
    assert.equal(query(`SELECT paradigm FROM frontend_rag_fts WHERE rowid = ?`, [emptyParadigmId])[0].paradigm, 'universal');

    for (const munichQuery of ['MÜNCHEN', 'münchen']) {
        const ftsIds = (await searchRagFts('aurora', 10, munichQuery, 'design_rule')).map((r) => r.id);
        const vecIds = (await searchRag(vec, 10, 0.5, munichQuery, null, 'design_rule')).map((r) => r.id);

        for (const [label, ids] of [['FTS', ftsIds], ['vector-only', vecIds]]) {
            assert.ok(ids.includes(seededMunich.id), `${label} query "${munichQuery}" must match seeded MÜNCHEN rule`);
            assert.ok(ids.includes(rawMunichId), `${label} query "${munichQuery}" must match raw MÜNCHEN rule`);
            assert.ok(ids.includes(emptyParadigmId), `${label} query "${munichQuery}" must match empty-paradigm universal rule`);
            assert.ok(!ids.includes(paddedVercelId), `${label} query "${munichQuery}" must exclude padded VERCEL rule`);
            assert.ok(!ids.includes(linearId), `${label} query "${munichQuery}" must exclude linear rule`);
        }
    }

    for (const vercelQuery of ['vercel', ' VERCEL ']) {
        const ftsIds = (await searchRagFts('aurora', 10, vercelQuery, 'design_rule')).map((r) => r.id);
        const vecIds = (await searchRag(vec, 10, 0.5, vercelQuery, null, 'design_rule')).map((r) => r.id);

        for (const [label, ids] of [['FTS', ftsIds], ['vector-only', vecIds]]) {
            assert.ok(ids.includes(paddedVercelId), `${label} query "${vercelQuery}" must match padded VERCEL rule`);
            assert.ok(ids.includes(emptyParadigmId), `${label} query "${vercelQuery}" must match empty-paradigm universal rule`);
            assert.ok(!ids.includes(seededMunich.id), `${label} query "${vercelQuery}" must exclude seeded MÜNCHEN rule`);
            assert.ok(!ids.includes(rawMunichId), `${label} query "${vercelQuery}" must exclude raw MÜNCHEN rule`);
            assert.ok(!ids.includes(linearId), `${label} query "${vercelQuery}" must exclude linear rule`);
        }
    }
}));
