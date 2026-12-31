import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
