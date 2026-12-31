import test from 'node:test';
import assert from 'node:assert';
import postcss from 'postcss';

import {
    generateCssVariables,
    ingestFigmaTokens,
    normalizeCssSegment,
    _deps as figmaDeps,
} from '../src/tools/figma.js';
import { cssToTailwind, splitTopLevelCssValues } from '../src/tools/tailwind.js';
import { generateResponsiveBreakpoints } from '../src/tools/breakpoints.js';
import { generateColorPalette } from '../src/tools/color.js';
import {
    generateComponentStyles,
    buildDeterministicComponentCss,
    _deps as componentDeps,
} from '../src/tools/component-styles.js';
import {
    analyzeLayoutStructure,
    buildDeterministicLayoutAnalysis,
    _deps as layoutDeps,
} from '../src/tools/layout.js';
import { getCanonicalTemplate } from '../src/tools/canonical-templates.js';

// ─────────────────────────────────────────────────────────────────────────────
// 1. Figma Token Compiler & Ingestion (src/tools/figma.js)
// ─────────────────────────────────────────────────────────────────────────────

test('figma: rejects non-plain-object JSON roots in generateCssVariables and ingestFigmaTokens', async () => {
    for (const bad of ['null', '[]', '123', '"hello"', 'true', 'not-json']) {
        assert.throws(() => generateCssVariables(bad), /Invalid JSON tokens/);
        await assert.rejects(() => ingestFigmaTokens(bad), /Invalid JSON tokens/);
    }
    assert.throws(() => generateCssVariables(null), /Invalid JSON tokens/);
    await assert.rejects(() => ingestFigmaTokens(undefined), /Invalid JSON tokens/);
});

test('figma: iterative traversal enforces MAX_DEPTH (64) and MAX_TOKENS (10000) without stack overflow', () => {
    // Build depth 65 nested object iteratively
    let deep = { value: '#fff', type: 'color' };
    for (let i = 65; i >= 1; i--) {
        deep = { [`lvl${i}`]: deep };
    }
    assert.throws(() => generateCssVariables(JSON.stringify(deep)), /depth exceeds maximum/i);

    // Build 10,001 flat tokens
    const tooMany = {};
    for (let i = 0; i <= 10_000; i++) {
        tooMany[`t${i}`] = { value: `${i}px`, type: 'spacing' };
    }
    assert.throws(() => generateCssVariables(JSON.stringify(tooMany)), /exceeds maximum/i);
});

test('figma: supports W3C DTCG $value/$type, inherits group $type, ignores $-metadata, and distinguishes group child named value', () => {
    const tokens = {
        $description: 'Root design system',
        color: {
            $type: 'color',
            $description: 'Brand colors',
            $extensions: { studio: { mode: 'dark' } },
            primary: { $value: '#00F5D4' },
            accent: { $value: '#37E1FF', $type: 'color' },
        },
        status: {
            value: { value: 'blue', type: 'color' },
            label: { value: 'white', type: 'color' },
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);
    assert.strictEqual(root.first.selector, ':root');

    assert.ok(css.includes('--color-primary: #00F5D4;'));
    assert.ok(css.includes('--color-accent: #37E1FF;'));
    assert.ok(css.includes('--status-value: blue;'));
    assert.ok(css.includes('--status-label: white;'));
    assert.strictEqual(css.includes('[object Object]'), false);
    assert.strictEqual(css.includes('$description'), false);
    assert.strictEqual(css.includes('$extensions'), false);
});

test('figma: serializes composite boxShadow (single & array), border, typography, and generic composites cleanly', () => {
    const tokens = {
        colors: {
            borderBase: { value: '#3B82F6', type: 'color' },
            shadowTint: { value: 'rgba(0, 0, 0, 0.25)', type: 'color' },
        },
        elevation: {
            card: {
                type: 'boxShadow',
                value: { x: '0px', y: '4px', blur: '12px', spread: '-2px', color: '{colors.shadowTint}' },
            },
            layered: {
                $type: 'shadow',
                $value: [
                    { offsetX: 0, offsetY: 2, blur: 4, spread: 0, color: 'rgba(0,0,0,0.1)' },
                    { offsetX: 0, offsetY: 1, blur: 2, color: '#000', inset: true },
                ],
            },
        },
        borders: {
            focus: {
                type: 'border',
                value: { width: '2px', style: 'solid', color: '{colors.borderBase}' },
            },
        },
        typography: {
            heading: {
                type: 'typography',
                value: { fontFamily: 'Inter', fontSize: '24px', lineHeight: '1.25' },
            },
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);

    assert.ok(css.includes('--elevation-card: 0px 4px 12px -2px var(--colors-shadow-tint);'));
    assert.ok(css.includes('--elevation-layered: 0 2px 4px 0 rgba(0,0,0,0.1), inset 0 1px 2px #000;'));
    assert.ok(css.includes('--borders-focus: 2px solid var(--colors-border-base);'));
    assert.ok(css.includes('--typography-heading-font-family: Inter;'));
    assert.ok(css.includes('--typography-heading-font-size: 24px;'));
    assert.ok(css.includes('--typography-heading-line-height: 1.25;'));
    assert.strictEqual(css.includes('[object Object]'), false);
});

test('figma: normalizeCssSegment rejects empty identifiers and detects collisions in generateCssVariables and ingestFigmaTokens', async () => {
    assert.strictEqual(normalizeCssSegment('bodyLarge'), 'body-large');
    assert.strictEqual(normalizeCssSegment('HTMLParser'), 'html-parser');
    assert.strictEqual(normalizeCssSegment('a.b'), 'a-b');
    assert.throws(() => normalizeCssSegment('!!!'), /empty identifier/i);

    const camelCollision = JSON.stringify({
        fontSize: {
            bodyLarge: { value: '18px', type: 'fontSizes' },
            'body-large': { value: '20px', type: 'fontSizes' },
        },
    });
    assert.throws(() => generateCssVariables(camelCollision), /collision/i);
    await assert.rejects(() => ingestFigmaTokens(camelCollision), /collision/i);

    const dotCollision = JSON.stringify({
        'a.b': { value: '1px' },
        'a-b': { value: '2px' },
    });
    assert.throws(() => generateCssVariables(dotCollision), /collision/i);
    await assert.rejects(() => ingestFigmaTokens(dotCollision), /collision/i);
});

test('figma: resolves alias chains and throws on unresolved or circular aliases', () => {
    const validAliases = JSON.stringify({
        palette: { blue500: { value: '#3B82F6', type: 'color' } },
        semantic: {
            primary: { value: '{palette.blue500}', type: 'color' },
            ctaBg: { value: '{semantic.primary}', type: 'color' },
        },
    });
    const css = generateCssVariables(validAliases);
    postcss.parse(css);
    assert.ok(css.includes('--semantic-primary: var(--palette-blue500);'));
    assert.ok(css.includes('--semantic-cta-bg: var(--semantic-primary);'));

    const unresolved = JSON.stringify({
        semantic: { primary: { value: '{palette.missing}', type: 'color' } },
    });
    assert.throws(() => generateCssVariables(unresolved), /Unresolved token alias/i);

    const circular = JSON.stringify({
        a: { value: '{b}', type: 'color' },
        b: { value: '{a}', type: 'color' },
    });
    assert.throws(() => generateCssVariables(circular), /Circular token alias/i);
});

test('figma: escapes string/content tokens and blocks CSS rule-breakout injection on non-string values', () => {
    const stringTokens = JSON.stringify({
        copy: {
            label: { value: 'Hello; world "quoted"\nline2', type: 'string' },
            badge: { $value: 'Done; } body { display: none;', $type: 'content' },
        },
    });
    const css = generateCssVariables(stringTokens);
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);
    assert.strictEqual(root.first.selector, ':root');
    assert.ok(css.includes('--copy-label: "Hello; world \\"quoted\\"\\A line2";'));
    assert.ok(css.includes('--copy-badge: "Done; } body { display: none;";'));

    for (const payload of [
        'red; } body { display: none;',
        'red\ncolor: blue',
        'red /* comment */',
        'red }',
    ]) {
        assert.throws(
            () => generateCssVariables(JSON.stringify({ evil: { value: payload, type: 'color' } })),
            /Unsafe CSS value/i
        );
    }
});

test('figma: ingestFigmaTokens uses upsertRagItem idempotently and serializes composites with JSON.stringify', async (t) => {
    const store = new Map();
    const calls = [];

    t.mock.method(figmaDeps, 'getEmbedding', async () => new Float32Array([0.5, 0.5]));
    t.mock.method(figmaDeps, 'isZeroVector', () => false);
    t.mock.method(figmaDeps, 'upsertRagItem', async (type, content, metadata, vec, matchField) => {
        calls.push({ type, content, metadata, vec, matchField });
        const key = metadata[matchField];
        const prev = store.get(key);
        if (!prev) {
            store.set(key, content);
            return { id: store.size, action: 'inserted' };
        }
        if (prev === content) {
            return { id: 1, action: 'unchanged' };
        }
        store.set(key, content);
        return { id: 1, action: 'updated' };
    });

    const tokens = {
        typography: {
            heading: {
                value: { fontFamily: 'Inter', fontSize: '24px' },
                type: 'typography',
            },
        },
        color: {
            $type: 'color',
            primary: { $value: '#00F5D4' },
        },
    };

    const first = await ingestFigmaTokens(JSON.stringify(tokens));
    assert.deepStrictEqual(first, { status: 'success', ingested: 2, unchanged: 0, updated: 0 });
    assert.ok(calls[0].content.includes('{"fontFamily":"Inter","fontSize":"24px"}'));
    assert.strictEqual(calls[0].content.includes('[object Object]'), false);
    assert.strictEqual(calls[0].matchField, 'name');
    assert.strictEqual(calls[1].metadata.type, 'color');

    // Retry identical -> unchanged
    const second = await ingestFigmaTokens(JSON.stringify(tokens));
    assert.deepStrictEqual(second, { status: 'success', ingested: 0, unchanged: 2, updated: 0 });

    // Update one token -> 1 updated, 1 unchanged
    tokens.color.primary.$value = '#37E1FF';
    const third = await ingestFigmaTokens(JSON.stringify(tokens));
    assert.deepStrictEqual(third, { status: 'success', ingested: 1, unchanged: 1, updated: 1 });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. CSS-to-Tailwind Compiler (src/tools/tailwind.js)
// ─────────────────────────────────────────────────────────────────────────────

test('tailwind: throws on inputs exceeding MAX_CSS_INPUT_CHARS instead of silently truncating', () => {
    const huge = 'display: flex; '.repeat(10_000); // > 100_000 chars
    assert.throws(() => cssToTailwind(huge), /exceeds maximum allowed length/i);
});

test('tailwind: splitTopLevelCssValues preserves calc/min/max/clamp/var shorthands without fracturing', () => {
    assert.deepStrictEqual(
        splitTopLevelCssValues('calc(1rem + 2px) var(--gap, 2rem)'),
        ['calc(1rem + 2px)', 'var(--gap, 2rem)']
    );

    const calcPad = cssToTailwind('padding: calc(1rem + 2px) 2rem;');
    assert.strictEqual(calcPad.tailwind_classes, 'pr-8 pl-8');
    assert.deepStrictEqual(calcPad.unmapped_css, [
        'padding-top: calc(1rem + 2px);',
        'padding-bottom: calc(1rem + 2px);',
    ]);

    const clampMargin = cssToTailwind('margin: clamp(0.5rem, 2vw, 1.5rem);');
    assert.strictEqual(clampMargin.tailwind_classes, '');
    assert.deepStrictEqual(clampMargin.unmapped_css, ['margin: clamp(0.5rem, 2vw, 1.5rem);']);
});

test('tailwind: preserves custom property case, empty custom properties, raw string whitespace, and unmapped !important (CB-07)', () => {
    const res = cssToTailwind(
        '--Brand: #37E1FF; --space: ; content: "a   b"; color: red !important; display: flex !important;'
    );
    assert.strictEqual(res.tailwind_classes, 'flex');
    assert.ok(res.unmapped_css.includes('--Brand: #37E1FF;'));
    assert.ok(res.unmapped_css.includes('--space: ;'));
    assert.ok(res.unmapped_css.includes('content: "a   b";'));
    assert.ok(res.unmapped_css.includes('color: red !important;'));
});

test('tailwind: maps line-height 1.625 to leading-relaxed (not 1.75) and preserves CB-08 easing', () => {
    assert.strictEqual(cssToTailwind('line-height: 1.625;').tailwind_classes, 'leading-relaxed');
    const lh175 = cssToTailwind('line-height: 1.75;');
    assert.strictEqual(lh175.tailwind_classes, '');
    assert.deepStrictEqual(lh175.unmapped_css, ['line-height: 1.75;']);

    assert.strictEqual(
        cssToTailwind('transition-timing-function: ease-in;').tailwind_classes,
        'ease-in'
    );
    assert.strictEqual(
        cssToTailwind('transition-timing-function: ease-out;').tailwind_classes,
        'ease-out'
    );
    assert.strictEqual(
        cssToTailwind('transition-timing-function: ease-in-out;').tailwind_classes,
        'ease-in-out'
    );
});

test('tailwind: does not flatten @media, @keyframes, @supports, pseudo rules, or multi-selector rules', () => {
    const withMediaAndPseudo = cssToTailwind(
        'display: flex; &:hover { opacity: 0.5; } @media (min-width: 768px) { display: grid; } @supports (display: grid) { gap: 1rem; } @keyframes fade { from { opacity: 0; } to { opacity: 1; } }'
    );
    assert.strictEqual(withMediaAndPseudo.tailwind_classes, 'flex');
    assert.strictEqual(withMediaAndPseudo.unmapped_css.length, 4);
    assert.ok(withMediaAndPseudo.unmapped_css.some((u) => u.includes('&:hover')));
    assert.ok(withMediaAndPseudo.unmapped_css.some((u) => u.startsWith('@media')));
    assert.ok(withMediaAndPseudo.unmapped_css.some((u) => u.startsWith('@supports')));
    assert.ok(withMediaAndPseudo.unmapped_css.some((u) => u.startsWith('@keyframes')));

    const multiRule = cssToTailwind('.a { display: flex; } .b { display: grid; }');
    assert.strictEqual(multiRule.tailwind_classes, '');
    assert.strictEqual(multiRule.unmapped_css.length, 2);
});

test('tailwind: resolves CSS cascade precedence for overwrites, shorthand/longhand, and !important', () => {
    assert.strictEqual(cssToTailwind('display: grid; display: flex;').tailwind_classes, 'flex');
    assert.strictEqual(cssToTailwind('display: grid !important; display: flex;').tailwind_classes, 'grid');
    assert.strictEqual(
        cssToTailwind('padding: 1rem; padding-top: 2rem;').tailwind_classes,
        'pt-8 pr-4 pb-4 pl-4'
    );
    assert.strictEqual(cssToTailwind('padding-top: 2rem; padding: 1rem;').tailwind_classes, 'p-4');
    assert.strictEqual(
        cssToTailwind('padding-top: 2rem !important; padding: 1rem;').tailwind_classes,
        'pt-8 pr-4 pb-4 pl-4'
    );
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Responsive Breakpoints (src/tools/breakpoints.js)
// ─────────────────────────────────────────────────────────────────────────────

test('breakpoints: validates customBreakpoints shape, names, and lengths; escapes quotes; sorts ascending by px', () => {
    for (const bad of [null, '640px', ['640px'], 42, true]) {
        assert.throws(() => generateResponsiveBreakpoints(bad), /Invalid customBreakpoints/i);
    }

    assert.throws(() => generateResponsiveBreakpoints({ '': '500px' }), /Invalid breakpoint name/i);
    assert.throws(() => generateResponsiveBreakpoints({ 'bad\nname': '500px' }), /Invalid breakpoint name/i);
    assert.throws(() => generateResponsiveBreakpoints({ 'bad*/name': '500px' }), /Invalid breakpoint name/i);
    assert.throws(() => generateResponsiveBreakpoints({ xs: '600' }), /Invalid width/i);
    assert.throws(() => generateResponsiveBreakpoints({ xs: '' }), /Invalid width/i);
    assert.throws(() => generateResponsiveBreakpoints({ xs: '600px) {} body { color: red' }), /Invalid width/i);

    const result = generateResponsiveBreakpoints({
        "kid's": '45rem', // 720px (between sm=640px and md=768px)
        xs: '320px',
        zero: '0',
    });

    // Emitted CSS must parse cleanly in PostCSS
    const root = postcss.parse(result.css);
    const mediaParams = [];
    root.walkAtRules('media', (rule) => mediaParams.push(rule.params));

    const keys = Object.keys(result.breakpoints);
    assert.deepStrictEqual(keys, ['zero', 'xs', 'sm', "kid's", 'md', 'lg', 'xl', '2xl']);
    assert.deepStrictEqual(mediaParams, [
        '(min-width: 0)',
        '(min-width: 320px)',
        '(min-width: 640px)',
        '(min-width: 45rem)',
        '(min-width: 768px)',
        '(min-width: 1024px)',
        '(min-width: 1280px)',
        '(min-width: 1536px)',
    ]);
    assert.ok(result.css.includes("--current-breakpoint: 'kid\\'s';"));
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Color Palette & WCAG Threshold (src/tools/color.js)
// ─────────────────────────────────────────────────────────────────────────────

test('color: rejects non-string baseHex and applies exact WCAG AAA >= 7.0 threshold', () => {
    assert.throws(
        () => generateColorPalette({ toString: () => '#FF0000' }),
        /Invalid hex code/
    );
    assert.throws(() => generateColorPalette(null), /Invalid hex code/);

    // #595959 against #FFFFFF has contrast ratio ~7.00 (between 7.0 and 7.1)
    const borderAaa = generateColorPalette('#595959');
    assert.ok(borderAaa.accessibility.contrast_ratio >= 7 && borderAaa.accessibility.contrast_ratio < 7.1);
    assert.strictEqual(borderAaa.accessibility.wcag_level, 'AAA');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Component Styles & Layout Analysis (src/tools/component-styles.js & layout.js)
// ─────────────────────────────────────────────────────────────────────────────

test('component-styles: validates input, unwraps markdown fences, validates PostCSS syntax, handles empty/non-Error failures, and honors negative exclusions', async (t) => {
    assert.ok((await generateComponentStyles('')).error);
    assert.ok((await generateComponentStyles('   ')).error);
    assert.ok((await generateComponentStyles(null)).error);

    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    // Unwraps markdown fence & validates via PostCSS
    t.mock.method(componentDeps, 'chat', async () => 'Here you go:\n```css\n.card { padding: 1rem; }\n```');
    const fenced = await generateComponentStyles('clean card');
    assert.strictEqual(fenced.css, '.card { padding: 1rem; }');
    postcss.parse(fenced.css);

    // Malformed CSS routes through fallback or error
    t.mock.method(componentDeps, 'chat', async () => '.broken { color: red;');
    const invalidErr = await generateComponentStyles('clean card');
    assert.ok(invalidErr.error);
    const invalidFallback = await generateComponentStyles('clean card', null, { allowDeterministicFallback: true });
    assert.strictEqual(invalidFallback.fallback, true);
    postcss.parse(invalidFallback.css);

    // Empty/whitespace LLM response treated as failure
    t.mock.method(componentDeps, 'chat', async () => '   \n  ');
    const emptyErr = await generateComponentStyles('clean card');
    assert.ok(emptyErr.error);

    // Non-Error rejection guarded cleanly
    t.mock.method(componentDeps, 'chat', async () => { throw 'raw-string-error'; });
    const rawErr = await generateComponentStyles('clean card');
    assert.ok(rawErr.error.includes('raw-string-error'));

    // Deterministic negative exclusions
    const opaqueCss = buildDeterministicComponentCss('opaque card without blur');
    postcss.parse(opaqueCss);
    assert.strictEqual(opaqueCss.includes('backdrop-filter'), false);

    const staticBtnCss = buildDeterministicComponentCss('non-interactive static button with no hover');
    postcss.parse(staticBtnCss);
    assert.strictEqual(staticBtnCss.includes(':hover'), false);
});

test('layout: validates input, inspects tags/attributes not text, uses overflow-safe minmax, and handles empty/non-Error failures', async (t) => {
    assert.ok((await analyzeLayoutStructure('')).error);
    assert.ok((await analyzeLayoutStructure(123)).error);

    // Plain text "Stable" must NOT trigger Grid ("table" substring in text)
    const navFlex = buildDeterministicLayoutAnalysis('<nav><a>Stable</a><a>Home</a></nav>');
    assert.ok(navFlex.includes('CSS Flexbox'));
    assert.strictEqual(navFlex.includes('CSS Grid'), false);

    // Structural attributes & table tag trigger Grid with overflow-safe minmax
    const dashGrid = buildDeterministicLayoutAnalysis('<section class="dashboard-cards"><div>1</div></section>');
    assert.ok(dashGrid.includes('CSS Grid'));
    assert.ok(dashGrid.includes('minmax(min(100%, 260px), 1fr)'));

    const tableGrid = buildDeterministicLayoutAnalysis('<table><tr><td>Cell</td></tr></table>');
    assert.ok(tableGrid.includes('CSS Grid'));

    // Empty LLM response routes to error / fallback
    t.mock.method(layoutDeps, 'chat', async () => '   ');
    const emptyErr = await analyzeLayoutStructure('<nav><a>Home</a></nav>');
    assert.ok(emptyErr.error);
    const emptyFallback = await analyzeLayoutStructure('<nav><a>Home</a></nav>', { allowDeterministicFallback: true });
    assert.strictEqual(emptyFallback.fallback, true);
    assert.ok(emptyFallback.suggestion.includes('CSS Flexbox'));

    // Non-Error rejection guarded cleanly
    t.mock.method(layoutDeps, 'chat', async () => { throw { code: 503 }; });
    const objErr = await analyzeLayoutStructure('<nav><a>Home</a></nav>');
    assert.ok(objErr.error.includes('Failed to analyze layout:'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Canonical Templates (src/tools/canonical-templates.js)
// ─────────────────────────────────────────────────────────────────────────────

test('canonical-templates: deadbolt-svg includes xmlns and lego-vercel-nextjs-shell derives honest error/loading/idle statuses', () => {
    const bolt = getCanonicalTemplate('deadbolt-svg');
    assert.ok(bolt.html.includes('xmlns="http://www.w3.org/2000/svg"'));

    const shell = getCanonicalTemplate('lego-vercel-nextjs-shell');
    assert.ok(shell.html.includes('{ data, loading, error, reload } = useApiQuery(\'/api/status\')'));
    assert.ok(shell.html.includes("'unknown'"));
    assert.ok(shell.html.includes("'n/a'"));
    assert.ok(shell.html.includes("'error'"));
    assert.ok(shell.html.includes("'idle'"));
    assert.strictEqual(shell.html.includes("|| 'online'"), false);
    assert.strictEqual(shell.html.includes("|| '<1ms'"), false);
    assert.strictEqual(shell.html.includes('status="healthy"'), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. R02 Lens 2 Regression Tests
// ─────────────────────────────────────────────────────────────────────────────

test('R02 figma: iterative composite depth guard rejects deeply nested arrays/objects without RangeError', async () => {
    const deepArrayJson = `{"a":{"$value":${'['.repeat(12_000)}${']'.repeat(12_000)}}}`;
    assert.throws(
        () => generateCssVariables(deepArrayJson),
        (err) => err instanceof Error && !(err instanceof RangeError) && /Maximum token nesting depth \(64\) exceeded/.test(err.message)
    );
    await assert.rejects(
        () => ingestFigmaTokens(deepArrayJson),
        (err) => err instanceof Error && !(err instanceof RangeError) && /Maximum token nesting depth \(64\) exceeded/.test(err.message)
    );

    // Depth-70 array inside $value (parses cleanly in JSON.parse, caught by assertMaxValueDepth)
    const nested70ArrJson = `{"a":{"$value":${'['.repeat(70)}1${']'.repeat(70)}}}`;
    assert.throws(
        () => generateCssVariables(nested70ArrJson),
        (err) => err instanceof Error && !(err instanceof RangeError) && /Maximum token nesting depth \(64\) exceeded/.test(err.message)
    );
    await assert.rejects(
        () => ingestFigmaTokens(nested70ArrJson),
        (err) => err instanceof Error && !(err instanceof RangeError) && /Maximum token nesting depth \(64\) exceeded/.test(err.message)
    );

    // Depth-70 nested plain object inside $value
    let deepObj = { leaf: 1 };
    for (let i = 0; i < 70; i++) {
        deepObj = { sub: deepObj };
    }
    const deepObjJson = JSON.stringify({ a: { $value: deepObj } });
    assert.throws(
        () => generateCssVariables(deepObjJson),
        (err) => err instanceof Error && !(err instanceof RangeError) && /Maximum token nesting depth \(64\) exceeded/.test(err.message)
    );
});

test('R02 figma: legacy leaf metadata exemption vs deep value group disambiguation', () => {
    const tokens = {
        gap: {
            value: '1rem',
            type: 'spacing',
            attributes: { category: 'size' },
            deprecated: false,
        },
        space: {
            value: { value: 8, unit: 'px' },
            type: 'dimension',
        },
        ink: {
            value: { colorSpace: 'srgb', components: [0.1, 0.2, 0.3] },
            type: 'color',
        },
        type: {
            body: {
                value: {
                    fontFamily: 'Inter',
                    fontSize: { value: 16, unit: 'px' },
                },
                type: 'typography',
            },
        },
        deepGroup: {
            value: {
                nested: {
                    leaf: { value: 'blue', type: 'color' },
                },
            },
        },
        dtcgGroup: {
            value: {
                sub: {
                    leaf: { $value: '#fff', $type: 'color' },
                },
            },
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);
    assert.ok(css.includes('--gap: 1rem;'));
    assert.ok(css.includes('--space: 8px;'));
    assert.ok(css.includes('--ink: color(srgb 0.1 0.2 0.3);'));
    assert.ok(css.includes('--type-body-font-family: Inter;'));
    assert.ok(css.includes('--type-body-font-size: 16px;'));
    assert.ok(css.includes('--deep-group-value-nested-leaf: blue;'));
    assert.ok(css.includes('--dtcg-group-value-sub-leaf: #fff;'));
    assert.strictEqual(css.includes('[object Object]'), false);
});

test('R02 figma: W3C DTCG $root tokens emit group var and register both group and group.$root aliases', () => {
    const tokens = {
        brand: {
            $type: 'color',
            $root: { $value: '#123456' },
            dark: { $value: '#0a1b2c' },
        },
        aliasDirect: { $type: 'color', $value: '{brand}' },
        aliasRoot: { $type: 'color', $value: '{brand.$root}' },
        aliasDark: { $type: 'color', $value: '{brand.dark}' },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);
    assert.ok(css.includes('--brand: #123456;'));
    assert.ok(css.includes('--brand-dark: #0a1b2c;'));
    assert.ok(css.includes('--alias-direct: var(--brand);'));
    assert.ok(css.includes('--alias-root: var(--brand);'));
    assert.ok(css.includes('--alias-dark: var(--brand-dark);'));
});

test('R02 figma: structured DTCG colors serialize to valid CSS Color 4 across standalone, border, shadow, and gradient', () => {
    const tokens = {
        c: {
            $type: 'color',
            srgb: { $value: { colorSpace: 'srgb', components: [0.2, 0.4, 0.8] } },
            p3Alpha: { $value: { colorSpace: 'display-p3', components: [1, 0.5, 0], alpha: 0.75 } },
            oklch: { $value: { colorSpace: 'oklch', components: [0.7, 0.15, 240], alpha: 1 } },
            oklabAlpha: { $value: { colorSpace: 'oklab', components: [0.6, 0.1, -0.1], alpha: 0.5 } },
            lab: { $value: { colorSpace: 'lab', components: [50, 40, 30] } },
            lch: { $value: { colorSpace: 'lch', components: [50, 40, 120] } },
            hsl: { $value: { colorSpace: 'hsl', components: [210, 80, 50] } },
            hwb: { $value: { colorSpace: 'hwb', components: [120, 10, 20] } },
            xyz: { $value: { colorSpace: 'xyz-d65', components: [0.2, 0.3, 0.4] } },
        },
        border: {
            card: {
                $type: 'border',
                $value: {
                    width: { value: 2, unit: 'px' },
                    style: 'solid',
                    color: { colorSpace: 'display-p3', components: [0, 0.8, 0.6], alpha: 0.9 },
                },
            },
        },
        shadow: {
            glow: {
                $type: 'shadow',
                $value: {
                    offsetX: { value: 0, unit: 'px' },
                    offsetY: { value: 4, unit: 'px' },
                    blur: { value: 12, unit: 'px' },
                    color: { colorSpace: 'oklch', components: [0.65, 0.2, 260], alpha: 0.4 },
                },
            },
        },
        grad: {
            hero: {
                $type: 'gradient',
                $value: [
                    { color: { colorSpace: 'srgb', components: [0, 0, 1] }, position: 0 },
                    { color: { colorSpace: 'oklch', components: [0.7, 0.18, 180], alpha: 0.8 }, position: 0.5 },
                    { color: '#ffffff', position: 1 },
                ],
            },
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);
    assert.ok(css.includes('--c-srgb: color(srgb 0.2 0.4 0.8);'));
    assert.ok(css.includes('--c-p3-alpha: color(display-p3 1 0.5 0 / 0.75);'));
    assert.ok(css.includes('--c-oklch: oklch(0.7 0.15 240);'));
    assert.ok(css.includes('--c-oklab-alpha: oklab(0.6 0.1 -0.1 / 0.5);'));
    assert.ok(css.includes('--c-lab: lab(50 40 30);'));
    assert.ok(css.includes('--c-lch: lch(50 40 120);'));
    assert.ok(css.includes('--c-hsl: hsl(210 80 50);'));
    assert.ok(css.includes('--c-hwb: hwb(120 10 20);'));
    assert.ok(css.includes('--c-xyz: color(xyz-d65 0.2 0.3 0.4);'));
    assert.ok(css.includes('--border-card: 2px solid color(display-p3 0 0.8 0.6 / 0.9);'));
    assert.ok(css.includes('--shadow-glow: 0px 4px 12px oklch(0.65 0.2 260 / 0.4);'));
    assert.ok(css.includes('--grad-hero: color(srgb 0 0 1) 0%, oklch(0.7 0.18 180 / 0.8) 50%, #ffffff 100%;'));
});

test('R02 figma: generic composite arrays expand indexed sub-properties without [object Object] or shadow misdispatch', () => {
    const tokens = {
        card: {
            $value: {
                items: [{ i: 1 }, { i: 2 }],
            },
        },
        rows: {
            $value: [{ label: 'alpha' }, { label: 'beta' }],
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);
    assert.ok(css.includes('--card-items-0-i: 1;'));
    assert.ok(css.includes('--card-items-1-i: 2;'));
    assert.ok(css.includes('--rows-0-label: alpha;'));
    assert.ok(css.includes('--rows-1-label: beta;'));
    assert.strictEqual(css.includes('[object Object]'), false);
});

test('R02 figma: wider alias grammar (spaces, slashes), whole-composite aliases, and shadow-array aliases with cycle detection', () => {
    const tokens = {
        'Brand Copy': {
            'Hero Title': { $type: 'string', $value: 'Welcome Home' },
        },
        Marketing: {
            Headline: { $type: 'string', $value: '{Brand Copy.Hero Title}' },
        },
        'Color/Primary': {
            500: { $type: 'color', $value: '#00F5D4' },
        },
        Accent: {
            Main: { $type: 'color', $value: '{Color/Primary.500}' },
        },
        body: {
            $type: 'typography',
            $value: {
                fontFamily: 'Inter',
                fontSize: { value: 16, unit: 'px' },
            },
        },
        copy: {
            $type: 'typography',
            $value: '{body}',
        },
        lead: {
            $type: 'typography',
            $value: '{copy}',
        },
        shadow: {
            small: {
                $type: 'shadow',
                $value: { offsetX: '0px', offsetY: '1px', blur: '2px', color: 'rgba(0,0,0,0.1)' },
            },
            layered: {
                $type: 'shadow',
                $value: [
                    '{shadow.small}',
                    { offsetX: '0px', offsetY: '4px', blur: '8px', color: 'rgba(0,0,0,0.2)' },
                ],
            },
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const root = postcss.parse(css);
    assert.strictEqual(root.nodes.length, 1);
    assert.ok(css.includes('--brand-copy-hero-title: "Welcome Home";'));
    assert.ok(css.includes('--marketing-headline: var(--brand-copy-hero-title);'));
    assert.ok(css.includes('--accent-main: var(--color-primary-500);'));
    assert.ok(css.includes('--copy-font-family: var(--body-font-family);'));
    assert.ok(css.includes('--copy-font-size: var(--body-font-size);'));
    assert.ok(css.includes('--lead-font-size: var(--copy-font-size);'));
    assert.ok(css.includes('--shadow-layered: var(--shadow-small), 0px 4px 8px rgba(0,0,0,0.2);'));

    // Cycle detection for composite aliases and shadow-array aliases
    assert.throws(
        () => generateCssVariables(JSON.stringify({
            a: { $type: 'typography', $value: '{b}' },
            b: { $type: 'typography', $value: '{a}' },
        })),
        /Circular token alias/i
    );
    assert.throws(
        () => generateCssVariables(JSON.stringify({
            s1: { $type: 'shadow', $value: ['{s2}'] },
            s2: { $type: 'shadow', $value: ['{s1}'] },
        })),
        /Circular token alias/i
    );
});

test('R02 figma: rejects odd trailing backslashes and unbalanced parens/brackets', () => {
    for (const bad of ['blue\\', 'blue\\\\\\', 'rgb(1, 2, 3', 'rgb(1, 2, 3))', 'foo[bar', 'foo]bar']) {
        assert.throws(
            () => generateCssVariables(JSON.stringify({ bad: { $value: bad, $type: 'color' } })),
            /Unsafe CSS value/i
        );
    }
});

test('R02 figma: ingestFigmaTokens canonicalizes composite key order for identical content and metadata', async (t) => {
    const store = new Map();
    const calls = [];

    t.mock.method(figmaDeps, 'getEmbedding', async () => new Float32Array([0.5, 0.5]));
    t.mock.method(figmaDeps, 'isZeroVector', () => false);
    t.mock.method(figmaDeps, 'upsertRagItem', async (type, content, metadata, vec, matchField) => {
        calls.push({ type, content, metadata, vec, matchField });
        const key = metadata[matchField];
        const prev = store.get(key);
        if (!prev) {
            store.set(key, { content, metaJson: JSON.stringify(metadata) });
            return { id: store.size, action: 'inserted' };
        }
        if (prev.content === content && prev.metaJson === JSON.stringify(metadata)) {
            return { id: 1, action: 'unchanged' };
        }
        store.set(key, { content, metaJson: JSON.stringify(metadata) });
        return { id: 1, action: 'updated' };
    });

    const first = await ingestFigmaTokens(JSON.stringify({
        gap: { $value: { value: 8, unit: 'px' }, $type: 'dimension' },
    }));
    const second = await ingestFigmaTokens(JSON.stringify({
        gap: { $value: { unit: 'px', value: 8 }, $type: 'dimension' },
    }));

    assert.deepStrictEqual(first, { status: 'success', ingested: 1, unchanged: 0, updated: 0 });
    assert.deepStrictEqual(second, { status: 'success', ingested: 0, unchanged: 1, updated: 0 });
    assert.strictEqual(calls[0].content, calls[1].content);
    assert.strictEqual(JSON.stringify(calls[0].metadata), JSON.stringify(calls[1].metadata));
    assert.deepStrictEqual(Object.keys(calls[0].metadata.value), ['unit', 'value']);
});

test('R02 tailwind: dynamic var() shorthands are never expanded and preserve order with interacting longhands', () => {
    const solo = cssToTailwind('padding: var(--pad, 1rem 2rem);');
    assert.strictEqual(solo.tailwind_classes, '');
    assert.deepStrictEqual(solo.unmapped_css, ['padding: var(--pad, 1rem 2rem);']);

    const interacting = cssToTailwind('display: flex; padding: var(--pad, 1rem 2rem); padding-left: 0;');
    assert.strictEqual(interacting.tailwind_classes, 'flex');
    assert.deepStrictEqual(interacting.unmapped_css, [
        'padding: var(--pad, 1rem 2rem);',
        'padding-left: 0;',
    ]);

    const overflowVar = cssToTailwind('overflow: var(--ov); overflow-x: hidden;');
    assert.strictEqual(overflowVar.tailwind_classes, '');
    assert.deepStrictEqual(overflowVar.unmapped_css, ['overflow: var(--ov);', 'overflow-x: hidden;']);

    const overridden = cssToTailwind('padding: var(--pad, 1rem 2rem); padding: 1rem;');
    assert.strictEqual(overridden.tailwind_classes, 'p-4');
    assert.deepStrictEqual(overridden.unmapped_css, []);
});

test('R02 tailwind: statement at-rules terminate with semicolons and preserve unified source order with rules', () => {
    const res = cssToTailwind(
        '@layer a, b; &:hover { color: red; } @import url("base.css"); @media (min-width: 768px) { display: grid; }'
    );
    assert.strictEqual(res.tailwind_classes, '');
    assert.strictEqual(res.unmapped_css.length, 4);
    assert.strictEqual(res.unmapped_css[0], '@layer a, b;');
    assert.ok(res.unmapped_css[1].startsWith('&:hover'));
    assert.strictEqual(res.unmapped_css[2], '@import url("base.css");');
    assert.ok(res.unmapped_css[3].startsWith('@media'));
    postcss.parse(res.unmapped_css.join('\n'));
});

test('R02 tailwind: sorts surviving unmapped declarations by lastOrder to preserve CSS cascade', () => {
    const res = cssToTailwind('background: red; background-color: blue; background: green;');
    assert.strictEqual(res.tailwind_classes, '');
    assert.deepStrictEqual(res.unmapped_css, ['background-color: blue;', 'background: green;']);
});

test('R02 tailwind: handles overflow and flex shorthand/longhand overlaps cleanly', () => {
    assert.strictEqual(
        cssToTailwind('overflow: hidden; overflow-x: auto;').tailwind_classes,
        'overflow-x-auto overflow-y-hidden'
    );
    assert.strictEqual(
        cssToTailwind('overflow: hidden auto;').tailwind_classes,
        'overflow-x-hidden overflow-y-auto'
    );
    assert.strictEqual(
        cssToTailwind('overflow-x: auto; overflow: hidden;').tailwind_classes,
        'overflow-hidden'
    );

    const flexCleared = cssToTailwind('flex-grow: 0; flex: 1 1 auto;');
    assert.strictEqual(flexCleared.tailwind_classes, 'flex-auto');
    assert.deepStrictEqual(flexCleared.unmapped_css, []);

    const flexConflict = cssToTailwind('flex: 1 1 auto; flex-grow: 0;');
    assert.strictEqual(flexConflict.tailwind_classes, '');
    assert.deepStrictEqual(flexConflict.unmapped_css, ['flex: 1 1 auto;', 'flex-grow: 0;']);

    const flexImportantBlocked = cssToTailwind('flex: 1 1 auto !important; flex-grow: 0;');
    assert.strictEqual(flexImportantBlocked.tailwind_classes, 'flex-auto');
    assert.deepStrictEqual(flexImportantBlocked.unmapped_css, []);

    const flexImportantLonghand = cssToTailwind('flex-grow: 0 !important; flex: 1 1 auto;');
    assert.strictEqual(flexImportantLonghand.tailwind_classes, '');
    assert.deepStrictEqual(flexImportantLonghand.unmapped_css, [
        'flex-grow: 0 !important;',
        'flex: 1 1 auto;',
    ]);
});

test('R02 tailwind: trusts PostCSS decl.important on escaped custom properties and preserves progressive fallback chains', () => {
    const escaped = cssToTailwind('--a: foo\\!important; --a: bar;');
    assert.strictEqual(escaped.tailwind_classes, '');
    assert.deepStrictEqual(escaped.unmapped_css, ['--a: bar;']);

    const progressiveColor = cssToTailwind('color: #3b82f6; color: oklch(62% 0.21 259);');
    assert.strictEqual(progressiveColor.tailwind_classes, '');
    assert.deepStrictEqual(progressiveColor.unmapped_css, [
        'color: #3b82f6;',
        'color: oklch(62% 0.21 259);',
    ]);

    const progressiveViewport = cssToTailwind('min-height: 100vh; min-height: 100dvh;');
    assert.strictEqual(progressiveViewport.tailwind_classes, '');
    assert.deepStrictEqual(progressiveViewport.unmapped_css, [
        'min-height: 100vh;',
        'min-height: 100dvh;',
    ]);

    const plainOverwrite = cssToTailwind('color: red; color: blue;');
    assert.deepStrictEqual(plainOverwrite.unmapped_css, ['color: blue;']);
});

test('R02 component-styles: strict fenced-block parser, SCSS/empty/prose rejection, and upgraded negation detection', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    // Unclosed fence rejected
    t.mock.method(componentDeps, 'chat', async () => '```css\n.card { color: red; }');
    const unclosed = await generateComponentStyles('card');
    assert.ok(unclosed.error && /Unterminated markdown code fence/i.test(unclosed.error));

    // HTML fence followed by CSS fence extracts only CSS fence
    t.mock.method(componentDeps, 'chat', async () => '```html\n<div class="card"></div>\n```\n\n```css\n.card { padding: 1rem; }\n```');
    const multiFence = await generateComponentStyles('card');
    assert.strictEqual(multiFence.css, '.card { padding: 1rem; }');
    postcss.parse(multiFence.css);

    // Non-CSS-only fence rejected
    t.mock.method(componentDeps, 'chat', async () => '```scss\n$bg: #000;\n.card { background: $bg; }\n```');
    const scssOnly = await generateComponentStyles('card');
    assert.ok(scssOnly.error);

    // Unfenced SCSS variable rejected
    t.mock.method(componentDeps, 'chat', async () => '$primary: #37e1ff;\n.card { color: $primary; }');
    const rawScss = await generateComponentStyles('card');
    assert.ok(rawScss.error);

    // Quoted $ in CSS string value is allowed
    t.mock.method(componentDeps, 'chat', async () => '.price::before { content: "$price"; }');
    const quotedDollar = await generateComponentStyles('price tag');
    assert.strictEqual(quotedDollar.css, '.price::before { content: "$price"; }');

    // Empty stylesheet rejected
    t.mock.method(componentDeps, 'chat', async () => '/* no rules here */');
    const emptyStyle = await generateComponentStyles('card');
    assert.ok(emptyStyle.error);

    // Prose preamble rejected; valid multiline comma selector accepted
    t.mock.method(componentDeps, 'chat', async () => 'Here is your CSS:\n.card { color: red; }');
    const proseLabel = await generateComponentStyles('card');
    assert.ok(proseLabel.error);

    t.mock.method(componentDeps, 'chat', async () => '.card,\n.card-alt { color: red; }');
    const validMultiSel = await generateComponentStyles('card');
    assert.strictEqual(validMultiSel.css, '.card,\n.card-alt { color: red; }');

    // Upgraded negation clauses
    const btnNoGlass = buildDeterministicComponentCss('button without glass');
    postcss.parse(btnNoGlass);
    assert.strictEqual(btnNoGlass.includes('backdrop-filter'), false);
    assert.ok(btnNoGlass.includes(':hover'));

    const cardNoHover = buildDeterministicComponentCss('card without a hover effect');
    postcss.parse(cardNoHover);
    assert.strictEqual(cardNoHover.includes(':hover'), false);

    const glassBtnNoBoth = buildDeterministicComponentCss('glass button without blur or hover');
    postcss.parse(glassBtnNoBoth);
    assert.strictEqual(glassBtnNoBoth.includes('backdrop-filter'), false);
    assert.strictEqual(glassBtnNoBoth.includes(':hover'), false);

    const cardNoGlassmorphism = buildDeterministicComponentCss('card with no glassmorphism');
    postcss.parse(cardNoGlassmorphism);
    assert.strictEqual(cardNoGlassmorphism.includes('backdrop-filter'), false);
});

test('R02 layout: quote-aware HTML scanner handles > in attrs, skips raw-text bodies/comments, and splits acronym camelCase', () => {
    const quotedGt = buildDeterministicLayoutAnalysis('<div title="2 > 1" class="grid"></div>');
    assert.ok(quotedGt.includes('CSS Grid'));

    const inScript = buildDeterministicLayoutAnalysis('<script>const s = "<table class=\\"grid\\"></table>";</script><nav><a>Home</a></nav>');
    assert.ok(inScript.includes('CSS Flexbox'));

    const inStyle = buildDeterministicLayoutAnalysis('<style>.x::after { content: "<div class=\\"grid\\">"; }</style><nav><a>Home</a></nav>');
    assert.ok(inStyle.includes('CSS Flexbox'));

    const inTextarea = buildDeterministicLayoutAnalysis('<textarea><table class="dashboard"></table></textarea><nav><a>Home</a></nav>');
    assert.ok(inTextarea.includes('CSS Flexbox'));

    const inTitle = buildDeterministicLayoutAnalysis('<title>Pricing <table> Grid</title><nav><a>Home</a></nav>');
    assert.ok(inTitle.includes('CSS Flexbox'));

    const inComment = buildDeterministicLayoutAnalysis('<!-- <table class="grid"></table> --><nav><a>Home</a></nav>');
    assert.ok(inComment.includes('CSS Flexbox'));

    const acronymCamel = buildDeterministicLayoutAnalysis('<div class="HTMLTable"></div>');
    assert.ok(acronymCamel.includes('CSS Grid'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. R03 Lens 2 Regression Tests
// ─────────────────────────────────────────────────────────────────────────────

test('R03 figma #1: document-level $root emits --root, registers $root/root aliases, detects sibling root collision, and ingests cleanly', async (t) => {
    const tokens = {
        $type: 'color',
        $root: { $value: '#112233' },
        aliasDollar: { $value: '{$root}' },
        aliasPlain: { $value: '{root}' },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    const parsed = postcss.parse(css);
    assert.strictEqual(parsed.nodes.length, 1);
    assert.ok(css.includes('--root: #112233;'));
    assert.ok(css.includes('--alias-dollar: var(--root);'));
    assert.ok(css.includes('--alias-plain: var(--root);'));

    const colliding = JSON.stringify({
        $root: { $value: '#111111', $type: 'color' },
        root: { $value: '#222222', $type: 'color' },
    });
    assert.throws(() => generateCssVariables(colliding), /collision/i);
    await assert.rejects(() => ingestFigmaTokens(colliding), /collision/i);

    const calls = [];
    t.mock.method(figmaDeps, 'getEmbedding', async () => new Float32Array([0.2, 0.8]));
    t.mock.method(figmaDeps, 'isZeroVector', () => false);
    t.mock.method(figmaDeps, 'upsertRagItem', async (_type, content, metadata, _vec, matchField) => {
        calls.push({ content, metadata, matchField });
        return { id: calls.length, action: 'inserted' };
    });

    const ingested = await ingestFigmaTokens(JSON.stringify({ $root: { $value: '#112233', $type: 'color' } }));
    assert.deepStrictEqual(ingested, { status: 'success', ingested: 1, unchanged: 0, updated: 0 });
    assert.strictEqual(calls[0].metadata.name, 'root');
    assert.strictEqual(calls[0].metadata.path, '$root');
    assert.ok(calls[0].content.includes('Design Token: root.'));
});

test('R03 figma #2: canonicalizeValue preserves own __proto__ properties safely in content and metadata', async (t) => {
    const store = new Map();
    const calls = [];

    t.mock.method(figmaDeps, 'getEmbedding', async () => new Float32Array([0.5, 0.5]));
    t.mock.method(figmaDeps, 'isZeroVector', () => false);
    t.mock.method(figmaDeps, 'upsertRagItem', async (_type, content, metadata, _vec, matchField) => {
        calls.push({ content, metadata });
        const key = metadata[matchField];
        const serialized = JSON.stringify({ content, metadata });
        if (store.get(key) === serialized) {
            return { id: 1, action: 'unchanged' };
        }
        store.set(key, serialized);
        return { id: 1, action: 'inserted' };
    });

    const rawJsonA = '{"obj":{"$type":"custom","$value":{"b":1,"__proto__":{"polluted":true},"a":2}}}';
    const rawJsonB = '{"obj":{"$type":"custom","$value":{"a":2,"b":1,"__proto__":{"polluted":true}}}}';

    const first = await ingestFigmaTokens(rawJsonA);
    const second = await ingestFigmaTokens(rawJsonB);

    assert.deepStrictEqual(first, { status: 'success', ingested: 1, unchanged: 0, updated: 0 });
    assert.deepStrictEqual(second, { status: 'success', ingested: 0, unchanged: 1, updated: 0 });
    assert.strictEqual(Object.prototype.polluted, undefined);
    assert.strictEqual(Object.getPrototypeOf(calls[0].metadata.value), null);
    assert.strictEqual(Object.hasOwn(calls[0].metadata.value, '__proto__'), true);
    assert.strictEqual(calls[0].metadata.value['__proto__'].polluted, true);
    assert.ok(calls[0].content.includes('"__proto__":{"polluted":true}'));
    assert.strictEqual(calls[0].content, calls[1].content);
    assert.strictEqual(JSON.stringify(calls[0].metadata), JSON.stringify(calls[1].metadata));
});

test('R03 figma #3: isDimensionObject accepts metadata keys and formatters reject unformatted objects (never [object Object])', () => {
    const valid = {
        space: {
            base: {
                $type: 'dimension',
                $value: {
                    value: 16,
                    unit: 'px',
                    description: 'Base spacing',
                    $extensions: { studio: { scale: 1 } },
                    deprecated: false,
                },
            },
        },
        shadow: {
            card: {
                $type: 'shadow',
                $value: {
                    offsetX: { value: 0, unit: 'px', $description: 'x' },
                    offsetY: { value: 4, unit: 'px', attributes: { axis: 'y' } },
                    blur: { value: 12, unit: 'px', type: 'dimension' },
                    color: '#000',
                },
            },
        },
        border: {
            thin: {
                $type: 'border',
                $value: {
                    width: { value: 1, unit: 'px', $type: 'dimension' },
                    style: 'solid',
                    color: '#333',
                },
            },
        },
    };

    const css = generateCssVariables(JSON.stringify(valid));
    postcss.parse(css);
    assert.ok(css.includes('--space-base: 16px;'));
    assert.ok(css.includes('--shadow-card: 0px 4px 12px #000;'));
    assert.ok(css.includes('--border-thin: 1px solid #333;'));
    assert.strictEqual(css.includes('[object Object]'), false);

    // Reject unformatted objects across dimension, border, shadow, gradient, and cubicBezier
    const badPayloads = [
        { s: { $type: 'shadow', $value: { offsetX: { nope: 1 }, offsetY: '2px', color: '#000' } } },
        { s: { $type: 'shadow', $value: { offsetX: '0px', offsetY: '2px', blur: { nope: 1 }, color: '#000' } } },
        { s: { $type: 'shadow', $value: { offsetX: '0px', offsetY: '2px', color: { nope: 1 } } } },
        { b: { $type: 'border', $value: { width: { nope: 1 }, style: 'solid', color: '#000' } } },
        { b: { $type: 'border', $value: { width: '1px', style: { dashArray: [2, 2] }, color: '#000' } } },
        { b: { $type: 'border', $value: { width: '1px', style: 'solid', color: { nope: 1 } } } },
        { g: { $type: 'gradient', $value: [{ color: '#000', position: { nope: 1 } }] } },
        { g: { $type: 'gradient', $value: [{ color: { nope: 1 }, position: 0 }] } },
        { e: { $type: 'cubicBezier', $value: [0.1, { nope: 1 }, 0.2, 1] } },
    ];
    for (const payload of badPayloads) {
        assert.throws(() => generateCssVariables(JSON.stringify(payload)), /Invalid/i);
    }
});

test('R03 figma #4: gradient stop position aliases emit calc(var(...) * 100%) for numeric/unitless targets and var(...) for % targets', () => {
    const tokens = {
        stops: {
            start: { $type: 'number', $value: 0 },
            quarter: { $type: 'number', $value: '0.25' },
            mid: { $type: 'number', $value: 0.5 },
            midAlias: { $type: 'number', $value: '{stops.mid}' },
            threeQuarter: { $type: 'dimension', $value: { value: 75, unit: '%' } },
            end: { $type: 'dimension', $value: '100%' },
        },
        grad: {
            hero: {
                $type: 'gradient',
                $value: [
                    { color: '#000', position: '{stops.start}' },
                    { color: '#111', position: '{stops.quarter}' },
                    { color: '#555', position: '{stops.midAlias}' },
                    { color: '#aaa', position: '{stops.threeQuarter}' },
                    { color: '#fff', position: '{stops.end}' },
                ],
            },
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    postcss.parse(css);
    assert.ok(
        css.includes(
            '--grad-hero: #000 calc(var(--stops-start) * 100%), #111 calc(var(--stops-quarter) * 100%), #555 calc(var(--stops-mid-alias) * 100%), #aaa var(--stops-three-quarter), #fff var(--stops-end);'
        )
    );
});

test('R03 figma #5: quote-aware delimiter stack rejects crossed delimiters like ([)] while allowing quoted delimiters', () => {
    for (const bad of ['([)]', '[(])', 'calc([1px)]', 'foo(bar[baz)]']) {
        assert.throws(
            () => generateCssVariables(JSON.stringify({ x: { $value: bad, $type: 'other' } })),
            /Unsafe CSS value/i
        );
    }

    const okCss = generateCssVariables(
        JSON.stringify({
            safeQuoted: { $value: 'attr(data-x "[)")', $type: 'other' },
            safeNested: { $value: 'calc((1rem + 2px))', $type: 'dimension' },
        })
    );
    postcss.parse(okCss);
    assert.ok(okCss.includes('--safe-quoted: attr(data-x "[)");'));
    assert.ok(okCss.includes('--safe-nested: calc((1rem + 2px));'));
});

test('R03 figma #8: expanded $root composite subproperty aliases work directly and through whole-composite alias forwarding', () => {
    const tokens = {
        $root: {
            $type: 'typography',
            $value: {
                fontSize: { value: 14, unit: 'px' },
            },
        },
        type: {
            $root: {
                $type: 'typography',
                $value: {
                    fontFamily: 'Inter',
                    fontSize: { value: 16, unit: 'px' },
                },
            },
        },
        forwarded: {
            $root: {
                $type: 'typography',
                $value: '{type.$root}',
            },
        },
        directSub: { $type: 'dimension', $value: '{type.$root.fontSize}' },
        forwardedSub: { $type: 'dimension', $value: '{forwarded.$root.fontSize}' },
        docRootDollarSub: { $type: 'dimension', $value: '{$root.fontSize}' },
        docRootPlainSub: { $type: 'dimension', $value: '{root.fontSize}' },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    postcss.parse(css);
    assert.ok(css.includes('--root-font-size: 14px;'));
    assert.ok(css.includes('--type-font-size: 16px;'));
    assert.ok(css.includes('--forwarded-font-size: var(--type-font-size);'));
    assert.ok(css.includes('--direct-sub: var(--type-font-size);'));
    assert.ok(css.includes('--forwarded-sub: var(--forwarded-font-size);'));
    assert.ok(css.includes('--doc-root-dollar-sub: var(--root-font-size);'));
    assert.ok(css.includes('--doc-root-plain-sub: var(--root-font-size);'));
});

test('R03 tailwind #9: any top-level var() inside a shorthand keeps shorthand unexpanded and preserves interacting longhands', () => {
    const padVar = cssToTailwind('padding: var(--y) 1rem; padding-left: 0;');
    assert.strictEqual(padVar.tailwind_classes, '');
    assert.deepStrictEqual(padVar.unmapped_css, ['padding: var(--y) 1rem;', 'padding-left: 0;']);

    const marginVar = cssToTailwind('margin: 0 var(--x, 1rem 2rem); margin-top: 1rem;');
    assert.strictEqual(marginVar.tailwind_classes, '');
    assert.deepStrictEqual(marginVar.unmapped_css, [
        'margin: 0 var(--x, 1rem 2rem);',
        'margin-top: 1rem;',
    ]);

    const insetVar = cssToTailwind('inset: 0 var(--inset-x); left: 0;');
    assert.strictEqual(insetVar.tailwind_classes, '');
    assert.deepStrictEqual(insetVar.unmapped_css, ['inset: 0 var(--inset-x);', 'left: 0;']);

    const overflowVar = cssToTailwind('overflow: hidden var(--ov-y); overflow-x: auto;');
    assert.strictEqual(overflowVar.tailwind_classes, '');
    assert.deepStrictEqual(overflowVar.unmapped_css, [
        'overflow: hidden var(--ov-y);',
        'overflow-x: auto;',
    ]);
});

test('R03 tailwind #10: unified source order across preserved rules, at-rules, and surviving unmapped declarations', () => {
    const interleaved = cssToTailwind(
        '@layer base; color: red; &:hover { color: blue; } background: black; @media (min-width: 768px) { color: green; }'
    );
    assert.strictEqual(interleaved.tailwind_classes, '');
    assert.deepStrictEqual(interleaved.unmapped_css, [
        '@layer base;',
        'color: red;',
        '&:hover { color: blue; }',
        'background: black;',
        '@media (min-width: 768px) { color: green; }',
    ]);
    postcss.parse(interleaved.unmapped_css.join('\n'));

    const overwrittenAfterMedia = cssToTailwind(
        'color: red; @media (min-width: 768px) { color: blue; } color: green;'
    );
    assert.deepStrictEqual(overwrittenAfterMedia.unmapped_css, [
        '@media (min-width: 768px) { color: blue; }',
        'color: green;',
    ]);
});

test('R03 tailwind #11 & #12: progressive fallbacks across mapped winners, !important escalations, and shorthand families', () => {
    // Mapped progressive winner must still retain fallback chain (not drop 100vh for h-dvh)
    const mappedProgressive = cssToTailwind('height: 100vh; height: 100dvh;');
    assert.strictEqual(mappedProgressive.tailwind_classes, '');
    assert.deepStrictEqual(mappedProgressive.unmapped_css, ['height: 100vh;', 'height: 100dvh;']);

    // Standalone progressive value without fallback still maps normally
    const soloProgressive = cssToTailwind('height: 100dvh;');
    assert.strictEqual(soloProgressive.tailwind_classes, 'h-dvh');
    assert.deepStrictEqual(soloProgressive.unmapped_css, []);

    // !important escalation on progressive value keeps non-important fallback
    const importantEscalation = cssToTailwind('height: 100vh; height: 100dvh !important;');
    assert.strictEqual(importantEscalation.tailwind_classes, '');
    assert.deepStrictEqual(importantEscalation.unmapped_css, [
        'height: 100vh;',
        'height: 100dvh !important;',
    ]);

    // Earlier !important blocks non-important progressive declaration
    const blockedProgressive = cssToTailwind('height: 100vh !important; height: 100dvh;');
    assert.strictEqual(blockedProgressive.tailwind_classes, 'h-screen');
    assert.deepStrictEqual(blockedProgressive.unmapped_css, []);

    // Shorthand families: flex longhand + progressive flex shorthand
    const flexProgressive = cssToTailwind('flex-grow: 0; flex: 1 1 10cqw;');
    assert.strictEqual(flexProgressive.tailwind_classes, '');
    assert.deepStrictEqual(flexProgressive.unmapped_css, ['flex-grow: 0;', 'flex: 1 1 10cqw;']);

    // Shorthand families: padding shorthand + progressive padding shorthand
    const paddingProgressive = cssToTailwind('padding: 1rem; padding: 2cqi 2rem;');
    assert.strictEqual(paddingProgressive.tailwind_classes, '');
    assert.deepStrictEqual(paddingProgressive.unmapped_css, ['padding: 1rem;', 'padding: 2cqi 2rem;']);

    // Shorthand families: progressive shorthand followed by longhand keeps whole family atomic
    const marginChain = cssToTailwind('margin-top: 1rem; margin: 2cqb 1rem; margin-bottom: 0;');
    assert.strictEqual(marginChain.tailwind_classes, '');
    assert.deepStrictEqual(marginChain.unmapped_css, [
        'margin-top: 1rem;',
        'margin: 2cqb 1rem;',
        'margin-bottom: 0;',
    ]);

    // Non-progressive shorthand later overrides progressive family cleanly
    const resetFamily = cssToTailwind('padding: 1rem; padding: 2cqi 2rem; padding: 2rem;');
    assert.strictEqual(resetFamily.tailwind_classes, 'p-8');
    assert.deepStrictEqual(resetFamily.unmapped_css, []);
});

test('R03 component-styles #6, #7, #13, #14: Sass at-rule rejection, quote-aware backticks, multiline selectors vs prose, and clause-first negation', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    // #6: Reject all Sass-only at-rules
    const sassSnippets = [
        '@mixin btn { color: red; } .a { color: blue; }',
        '.a { @include btn; color: red; }',
        '.a { @extend .base; color: red; }',
        '@use "sass:math"; .a { color: red; }',
        '@forward "tokens"; .a { color: red; }',
        '@function double($n) { @return $n; } .a { color: red; }',
        '@each $k in a, b { .a { color: red; } }',
        '@for $i from 1 through 2 { .a { color: red; } }',
        '@while true { .a { color: red; } }',
        '@if true { .a { color: red; } } @else { .b { color: blue; } }',
        '@debug "hi"; .a { color: red; }',
        '@warn "hi"; .a { color: red; }',
        '@error "hi"; .a { color: red; }',
    ];
    for (const snippet of sassSnippets) {
        t.mock.method(componentDeps, 'chat', async () => snippet);
        const res = await generateComponentStyles('card');
        assert.ok(res.error, `Expected Sass at-rule rejection for: ${snippet}`);
    }

    // #7: Unquoted backtick rejected, quoted/commented backticks allowed
    t.mock.method(componentDeps, 'chat', async () => '`.card` { color: red; }');
    assert.ok((await generateComponentStyles('card')).error);

    t.mock.method(componentDeps, 'chat', async () => '.code::before { content: "```"; }');
    const quotedTicks = await generateComponentStyles('code block');
    assert.strictEqual(quotedTicks.css, '.code::before { content: "```"; }');
    postcss.parse(quotedTicks.css);

    t.mock.method(componentDeps, 'chat', async () => '/* ``` */ .card { color: red; }');
    const commentedTicks = await generateComponentStyles('card');
    assert.strictEqual(commentedTicks.css, '/* ``` */ .card { color: red; }');
    postcss.parse(commentedTicks.css);

    // #13: Valid multiline selectors accepted
    const validSelectors = [
        ':is(\n  .a,\n  .b\n) { color: red; }',
        '.card >\n.title { color: red; }',
        '.card\n> .title { color: red; }',
        '.card\n+ .card { margin-top: 1rem; }',
        '.card\n~ .card { opacity: 0.9; }',
        '.card\n.title { color: red; }',
        'h1, h2, h3,\n.title { color: red; }',
    ];
    for (const selCss of validSelectors) {
        t.mock.method(componentDeps, 'chat', async () => selCss);
        const res = await generateComponentStyles('card');
        assert.strictEqual(res.css, selCss, `Expected valid multiline selector to pass: ${selCss}`);
        postcss.parse(res.css);
    }

    // #13: Prose preambles rejected
    const prosePreambles = [
        'Here is your CSS:\n.card { color: red; }',
        'Here is your CSS\n.card { color: red; }',
        'Sure, here is the card style\n.card { color: red; }',
        'This component uses modern CSS.\n.card { color: red; }',
        'Card styles\n.card { color: red; }',
    ];
    for (const bad of prosePreambles) {
        t.mock.method(componentDeps, 'chat', async () => bad);
        const res = await generateComponentStyles('card');
        assert.ok(res.error, `Expected prose preamble rejection for: ${bad}`);
    }

    // #14 & Carbon P2 #1: Clause-first negation suppresses both effects across chained conjunctions
    for (const desc of [
        'button without hover with no glass',
        'button without glass but no hover',
        'glass card with no blur with no hover',
    ]) {
        const css = buildDeterministicComponentCss(desc);
        postcss.parse(css);
        assert.strictEqual(css.includes('backdrop-filter'), false, `Unexpected blur for: ${desc}`);
        assert.strictEqual(css.includes(':hover'), false, `Unexpected hover for: ${desc}`);
    }

    const contrastKeepHover = buildDeterministicComponentCss('glass card without blur but interactive');
    postcss.parse(contrastKeepHover);
    assert.strictEqual(contrastKeepHover.includes('backdrop-filter'), false);
    assert.ok(contrastKeepHover.includes(':hover'));

    const contrastKeepGlass = buildDeterministicComponentCss('card without hover featuring glass');
    postcss.parse(contrastKeepGlass);
    assert.strictEqual(contrastKeepGlass.includes(':hover'), false);
    assert.ok(contrastKeepGlass.includes('backdrop-filter'));
});

test('R03 layout #15 & #16: custom elements with _ or . and ASCII-only raw-text closing-tag boundaries', () => {
    // #15: custom elements with underscore and dot
    const customGrid = buildDeterministicLayoutAnalysis('<acme_data-table class="grid"></acme_data-table>');
    assert.ok(customGrid.includes('CSS Grid'));

    const customQuotedTable = buildDeterministicLayoutAnalysis('<my.app-view title="<table>"></my.app-view>');
    assert.ok(customQuotedTable.includes('CSS Flexbox'));
    assert.strictEqual(customQuotedTable.includes('CSS Grid'), false);

    // #16: NBSP (\u00a0) must NOT prematurely close raw-text tags
    const nbspScript = buildDeterministicLayoutAnalysis(
        '<script>const x = "</script\u00a0><table class=\'grid\'></table>";</script><nav><a>Home</a></nav>'
    );
    assert.ok(nbspScript.includes('CSS Flexbox'));
    assert.strictEqual(nbspScript.includes('CSS Grid'), false);

    const nbspStyle = buildDeterministicLayoutAnalysis(
        '<style>.a::after { content: "</style\u00a0><div class=\'grid\'></div>"; }</style><nav><a>Home</a></nav>'
    );
    assert.ok(nbspStyle.includes('CSS Flexbox'));
    assert.strictEqual(nbspStyle.includes('CSS Grid'), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. R04 Lens 2 Regression Tests
// ─────────────────────────────────────────────────────────────────────────────

test('R04 component-styles #1: comment/string-aware parseFencedBlocks ignores fences inside CSS comments and multiline strings while extracting real fences after contractions', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    // Fenced snippet inside /* ... */ block comment must not shadow live CSS
    const commentedFence = '/*\n```css\n.old { color: red; }\n```\n*/\n.new { color: green; }';
    t.mock.method(componentDeps, 'chat', async () => commentedFence);
    const resComment = await generateComponentStyles('card');
    assert.strictEqual(resComment.css, commentedFence);
    assert.ok(resComment.css.includes('.new { color: green; }'));
    postcss.parse(resComment.css);

    // Fenced snippet inside a multiline backslash-continued CSS string must not shadow live CSS
    const multilineStringFence =
        '.code::before { content: "example \\\n```css \\\n.old { color: red; } \\\n``` \\\n"; }\n.new { color: green; }';
    t.mock.method(componentDeps, 'chat', async () => multilineStringFence);
    const resMultilineStr = await generateComponentStyles('code block');
    assert.strictEqual(resMultilineStr.css, multilineStringFence);
    assert.ok(resMultilineStr.css.includes('.new { color: green; }'));
    postcss.parse(resMultilineStr.css);

    // Contraction in prose preamble before a real markdown fence must still extract the fence
    t.mock.method(componentDeps, 'chat', async () => "Here's the CSS:\n```css\n.card { color: red; }\n```");
    const resContraction = await generateComponentStyles('card');
    assert.strictEqual(resContraction.css, '.card { color: red; }');
    postcss.parse(resContraction.css);
});

test('R04 component-styles #2 & #9 & Carbon P1 #1: rejects parenthesized/mixed/contraction prose while accepting valid multiline HTML/SVG element selector lists and attribute strings', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    const invalidProse = [
        'Here is the CSS (updated)\n.card { color: red; }',
        'Here is the .card CSS\n.card { color: red; }',
        'Updated (v2)\n.card { color: red; }',
        'Card styles (dark)\n.card { color: red; }',
        "Here's the CSS\n.card { color: red; }",
        'primary card layout\n.card { color: red; }',
        'here is your css\n.card { color: red; }',
    ];
    for (const bad of invalidProse) {
        t.mock.method(componentDeps, 'chat', async () => bad);
        const res = await generateComponentStyles('card');
        assert.ok(res.error, `Expected prose preamble rejection for: ${bad}`);
    }

    const validMultiline = [
        'nav a,\nfooter a { color: blue; }',
        ':is(\n  header a,\n  footer a\n) { color: blue; }',
        'ul li a,\nol li a { text-decoration: none; }',
        'table thead th,\ntable tbody td { padding: 0.5rem; }',
        'svg use,\nsvg path { fill: currentColor; }',
        'form label input,\nform label select { display: block; }',
        ':is(\n  ul li a,\n  ol li a\n) { color: green; }',
        ".card[title='Here is the CSS (updated)'],\n.panel { color: red; }",
    ];
    for (const good of validMultiline) {
        t.mock.method(componentDeps, 'chat', async () => good);
        const res = await generateComponentStyles('card');
        assert.strictEqual(res.css, good, `Expected valid multiline selector to pass: ${good}`);
        postcss.parse(res.css);
    }
});

test('R04 component-styles #7 & #8 & Carbon P2 #3: rejects @at-root/@content/Sass @function while accepting native CSS @function --name()', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    const rejectedSass = [
        '@at-root { .card { color: red; } }',
        '.card { @content; color: red; }',
        '@function double($x) { @return $x * 2; } .card { color: red; }',
        '@function double(x) { result: 1px; } .card { color: red; }',
    ];
    for (const snippet of rejectedSass) {
        t.mock.method(componentDeps, 'chat', async () => snippet);
        const res = await generateComponentStyles('card');
        assert.ok(res.error, `Expected Sass at-rule rejection for: ${snippet}`);
    }

    const nativeCssFn = '@function --double(--x) { result: calc(var(--x) * 2); }\n.card { padding: --double(8px); }';
    t.mock.method(componentDeps, 'chat', async () => nativeCssFn);
    const okFn = await generateComponentStyles('card');
    assert.strictEqual(okFn.css, nativeCssFn);
    postcss.parse(okFn.css);
});

test('R04 component-styles #10: splits affirmative "and <verb>" conjunctions while preserving coordinated exclusions', () => {
    const noGlassEnableHover = buildDeterministicComponentCss('button without glass and enable hover');
    postcss.parse(noGlassEnableHover);
    assert.strictEqual(noGlassEnableHover.includes('backdrop-filter'), false);
    assert.ok(noGlassEnableHover.includes(':hover'));

    const noHoverAddGlass = buildDeterministicComponentCss('button without hover and add glass');
    postcss.parse(noHoverAddGlass);
    assert.ok(noHoverAddGlass.includes('backdrop-filter'));
    assert.strictEqual(noHoverAddGlass.includes(':hover'), false);

    for (const bothNegated of [
        'button without blur or hover',
        'button without glass and hover',
        'button without glass and avoid hover',
    ]) {
        const css = buildDeterministicComponentCss(bothNegated);
        postcss.parse(css);
        assert.strictEqual(css.includes('backdrop-filter'), false, `Unexpected blur for: ${bothNegated}`);
        assert.strictEqual(css.includes(':hover'), false, `Unexpected hover for: ${bothNegated}`);
    }
});

test('R04 figma #3 & #6: string-form gradient numeric/calc aliases, double-position stops, no double-wrap, and dimension $deprecated metadata', () => {
    const tokens = {
        base: {
            $type: 'dimension',
            $value: { value: 16, unit: 'px', $deprecated: true },
        },
        pos: { $type: 'number', $value: 0.5 },
        start: { $type: 'number', $value: 0.2 },
        calcPos: { $type: 'number', $value: 'calc(1 / 2)' },
        pctPos: { $type: 'dimension', $value: '75%' },
        gradSimple: {
            $type: 'gradient',
            $value: ['red {pos}', 'blue 100%'],
        },
        gradCalcNumber: {
            $type: 'gradient',
            $value: ['rgb(255, 0, 0) {calcPos}', 'blue {pctPos}'],
        },
        gradDoubleStop: {
            $type: 'gradient',
            $value: ['red {start} {pos}', 'blue 100%'],
        },
        gradPreWrapped: {
            $type: 'gradient',
            $value: ['red calc({pos} * 100%)', 'blue 100%'],
        },
        gradObjectCalcNumber: {
            $type: 'gradient',
            $value: [
                { color: '#000', position: '{calcPos}' },
                { color: '#fff', position: '{pctPos}' },
            ],
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    postcss.parse(css);

    assert.ok(css.includes('--base: 16px;'));
    assert.ok(css.includes('--grad-simple: red calc(var(--pos) * 100%), blue 100%;'));
    assert.ok(css.includes('--grad-calc-number: rgb(255, 0, 0) calc(var(--calc-pos) * 100%), blue var(--pct-pos);'));
    assert.ok(
        css.includes('--grad-double-stop: red calc(var(--start) * 100%) calc(var(--pos) * 100%), blue 100%;')
    );
    assert.ok(css.includes('--grad-pre-wrapped: red calc(var(--pos) * 100%), blue 100%;'));
    assert.ok(
        css.includes('--grad-object-calc-number: #000 calc(var(--calc-pos) * 100%), #fff var(--pct-pos);')
    );
});

test('R04 tailwind #4, #5 & Carbon P1 #2: progressive min/max viewport/container units and progressive !important family fallbacks', () => {
    // #4: dvmin, dvmax, svmin, svmax, lvmin, lvmax, cqmin, cqmax recognized as progressive
    for (const unit of ['dvmin', 'dvmax', 'svmin', 'svmax', 'lvmin', 'lvmax', 'cqmin', 'cqmax']) {
        const res = cssToTailwind(`width: 100%; width: 50${unit};`);
        assert.strictEqual(res.tailwind_classes, '', `Expected fallback chain for ${unit}`);
        assert.deepStrictEqual(res.unmapped_css, ['width: 100%;', `width: 50${unit};`]);
    }

    // #5: progressive !important longhand + non-important fallback + progressive shorthand
    const padChain = cssToTailwind('padding-top: 10cqw !important; padding-top: 1rem; padding: 2cqi;');
    assert.strictEqual(padChain.tailwind_classes, '');
    assert.deepStrictEqual(padChain.unmapped_css, [
        'padding-top: 10cqw !important;',
        'padding-top: 1rem;',
        'padding: 2cqi;',
    ]);

    const flexChain = cssToTailwind('flex-basis: 10cqw !important; flex-basis: 20px; flex: 1 1 20cqi;');
    assert.strictEqual(flexChain.tailwind_classes, '');
    assert.deepStrictEqual(flexChain.unmapped_css, [
        'flex-basis: 10cqw !important;',
        'flex-basis: 20px;',
        'flex: 1 1 20cqi;',
    ]);

    // Carbon P1 #2 (Input B): 4 progressive !important longhands + non-important shorthand fallback + progressive !important shorthand
    const carbonInputB = cssToTailwind(
        'padding-top: 2cqi !important; padding-right: 2cqi !important; padding-bottom: 2cqi !important; padding-left: 2cqi !important; padding: 1rem; padding: 3cqi !important;'
    );
    assert.strictEqual(carbonInputB.tailwind_classes, '');
    assert.deepStrictEqual(carbonInputB.unmapped_css, [
        'padding-top: 2cqi !important;',
        'padding-right: 2cqi !important;',
        'padding-bottom: 2cqi !important;',
        'padding-left: 2cqi !important;',
        'padding: 1rem;',
        'padding: 3cqi !important;',
    ]);

    // Non-progressive !important still blocks non-important overrides cleanly
    const nonProgImportantAll = cssToTailwind(
        'padding-top: 2rem !important; padding-right: 2rem !important; padding-bottom: 2rem !important; padding-left: 2rem !important; padding: 1rem; padding: 2cqi;'
    );
    assert.strictEqual(nonProgImportantAll.tailwind_classes, 'p-8');
    assert.deepStrictEqual(nonProgImportantAll.unmapped_css, []);

    const nonProgImportantSingle = cssToTailwind(
        'padding-top: 2rem !important; padding-top: 1rem; padding: 2cqi;'
    );
    assert.strictEqual(nonProgImportantSingle.tailwind_classes, '');
    assert.deepStrictEqual(nonProgImportantSingle.unmapped_css, [
        'padding-top: 2rem !important;',
        'padding: 2cqi;',
    ]);
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. R05 Lens 2 Regression Tests
// ─────────────────────────────────────────────────────────────────────────────

test('R05 component-styles (Carbon P1 #1, Astra P2 #4, #5): inline code spans, prose path wildcards, and commented closing fences inside CSS blocks', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    // Carbon P1 #1: Inline code `/*` before fenced CSS containing /* ... */
    const inlineCodeBeforeFence =
        'Use `/*` for comments in CSS:\n```css\n/* card */\n.card { color: red; }\n```';
    t.mock.method(componentDeps, 'chat', async () => inlineCodeBeforeFence);
    const resInline = await generateComponentStyles('card');
    assert.strictEqual(resInline.css, '/* card */\n.card { color: red; }');
    postcss.parse(resInline.css);

    // Multi-backtick inline code span `` `/*` `` before fenced CSS
    const multiTickInline =
        'Mention `` `/*` `` in prose:\n```css\n/* ok */\n.card { color: blue; }\n```';
    t.mock.method(componentDeps, 'chat', async () => multiTickInline);
    const resMultiTick = await generateComponentStyles('card');
    assert.strictEqual(resMultiTick.css, '/* ok */\n.card { color: blue; }');
    postcss.parse(resMultiTick.css);

    // Astra P2 #4: Prose path wildcard /docs/*: before fenced CSS containing /* ... */
    const wildcardBeforeFence =
        'Applies to /docs/*:\n```css\n/* docs card */\n.card { padding: 1rem; }\n```';
    t.mock.method(componentDeps, 'chat', async () => wildcardBeforeFence);
    const resWildcard = await generateComponentStyles('card');
    assert.strictEqual(resWildcard.css, '/* docs card */\n.card { padding: 1rem; }');
    postcss.parse(resWildcard.css);

    // Astra P2 #5: Closing fence inside /* ... */ inside an outer fenced CSS block
    const commentedCloseFence =
        '```css\n/*\n```\n*/\n.card { color: green; }\n```';
    t.mock.method(componentDeps, 'chat', async () => commentedCloseFence);
    const resCommentedClose = await generateComponentStyles('card');
    assert.strictEqual(resCommentedClose.css, '/*\n```\n*/\n.card { color: green; }');
    postcss.parse(resCommentedClose.css);

    // Unclosed CSS comment inside fence must still be rejected
    const unclosedCommentInFence = '```css\n/* unclosed comment\n.card { color: red; }\n```';
    t.mock.method(componentDeps, 'chat', async () => unclosedCommentInFence);
    const resUnclosedComment = await generateComponentStyles('card');
    assert.ok(resUnclosedComment.error, 'Expected unclosed CSS comment inside fence to fail');
});

test('R05 component-styles (Carbon P1 #2, #3; Astra P1 #1; Astra P2 #6, #7, #8): escaped selectors, multiline :lang(), leading-comma lists, capitalized HTML tags, and single/multiline prose rejection', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    // Valid selectors that must pass
    const validSelectors = [
        ":lang(\n  'en',\n  'fr'\n) { color: red; }",
        '.bg-\\(--brand\\),\n.panel { color: red; }',
        ".it\\'s-ok,\n.panel { color: red; }",
        '.hover\\:bg-red,\n.panel { color: red; }',
        'ul li a\n, ol li a { color: red; }',
        '.card,\nMain .title { color: red; }',
    ];
    for (const good of validSelectors) {
        t.mock.method(componentDeps, 'chat', async () => good);
        const res = await generateComponentStyles('card');
        assert.strictEqual(res.css, good, `Expected valid selector to pass: ${good}`);
        postcss.parse(res.css);
    }

    // Invalid single-line and multiline prose that must be rejected
    const invalidSelectors = [
        'Here is the CSS (updated) .card { color: red; }',
        "Here's the user's .card { color: red; }",
        'Here\u2019s how\n.card {color:red}',
        'Here\u2019s the CSS .card {color:red}',
        'Card styles\n.card { color: red; }',
    ];
    for (const bad of invalidSelectors) {
        t.mock.method(componentDeps, 'chat', async () => bad);
        const res = await generateComponentStyles('card');
        assert.ok(res.error, `Expected prose selector rejection for: ${bad}`);
    }
});

test('R05 component-styles (Astra P2 #9): politeness modifier affirmative conjunctions enable affirmative effects while plain coordinated exclusions remain suppressed', () => {
    const politeEnable = buildDeterministicComponentCss('button without glass and please enable hover');
    postcss.parse(politeEnable);
    assert.strictEqual(politeEnable.includes('backdrop-filter'), false);
    assert.ok(politeEnable.includes(':hover'));

    const alsoAdd = buildDeterministicComponentCss('button without hover and also add glass');
    postcss.parse(alsoAdd);
    assert.ok(alsoAdd.includes('backdrop-filter'));
    assert.strictEqual(alsoAdd.includes(':hover'), false);

    const bothSuppressed = buildDeterministicComponentCss('button without glass and hover');
    postcss.parse(bothSuppressed);
    assert.strictEqual(bothSuppressed.includes('backdrop-filter'), false);
    assert.strictEqual(bothSuppressed.includes(':hover'), false);
});

test('R05 figma (Astra P1 #2 & #3): untyped unitless math expressions and object-form multi-token gradient stop positions', () => {
    const tokens = {
        a: { $value: 1 },
        px: { $value: '10px' },
        half: { $value: 'calc(1/2)' },
        chainedUnitless: { $value: 'calc({a} / 2)' },
        chainedDim: { $value: 'calc({px} / 2)' },
        mixedDim: { $value: 'calc(50% - 10px)' },
        p: { $value: 0.25 },
        gradMath: {
            $type: 'gradient',
            $value: [
                { color: 'red', position: '{half}' },
                { color: 'orange', position: '{chainedUnitless}' },
                { color: 'green', position: '{chainedDim}' },
                { color: 'blue', position: '{mixedDim}' },
            ],
        },
        gradObjDoublePos: {
            $type: 'gradient',
            $value: [
                { color: 'red', position: '{p} 80%' },
                { color: 'blue', position: '100%' },
            ],
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    postcss.parse(css);

    assert.ok(
        css.includes(
            '--grad-math: red calc(var(--half) * 100%), orange calc(var(--chained-unitless) * 100%), green var(--chained-dim), blue var(--mixed-dim);'
        )
    );
    assert.ok(
        css.includes('--grad-obj-double-pos: red calc(var(--p) * 100%) 80%, blue 100%;')
    );
});

test('R05 tailwind (Astra P2 #10): custom property names and quoted strings do not trigger false progressive fallbacks, while real progressive fallbacks and leading-dot units stay progressive', () => {
    const customPropNotProgressive = cssToTailwind('width: 100%; width: var(--space-1dvmin);');
    assert.strictEqual(customPropNotProgressive.tailwind_classes, '');
    assert.deepStrictEqual(customPropNotProgressive.unmapped_css, ['width: var(--space-1dvmin);']);

    const quotedNotProgressive = cssToTailwind('content: "hello"; content: "2cqmin";');
    assert.strictEqual(quotedNotProgressive.tailwind_classes, '');
    assert.deepStrictEqual(quotedNotProgressive.unmapped_css, ['content: "2cqmin";']);

    const varFallbackProgressive = cssToTailwind('width: 100%; width: var(--space-1dvmin, 10cqi);');
    assert.strictEqual(varFallbackProgressive.tailwind_classes, '');
    assert.deepStrictEqual(varFallbackProgressive.unmapped_css, [
        'width: 100%;',
        'width: var(--space-1dvmin, 10cqi);',
    ]);

    const leadingDotProgressive = cssToTailwind('width: 100%; width: .5cqi;');
    assert.strictEqual(leadingDotProgressive.tailwind_classes, '');
    assert.deepStrictEqual(leadingDotProgressive.unmapped_css, ['width: 100%;', 'width: .5cqi;']);
});

// ─────────────────────────────────────────────────────────────────────────────
// 11. R06 Lens 2 Regression Tests
// ─────────────────────────────────────────────────────────────────────────────

test('R06 component-styles (Carbon P1 #1, Astra P1 #2): multi-block unclosed CSS comments followed by css/text/untagged fences are rejected while single-block commented closing fence still passes', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    const multiBlockCases = [
        // Followed by tagged ```css block containing /* ... */
        '```css\n/* unclosed\n.a { color: red; }\n```\n\n```css\n/* next */\n.b { color: blue; }\n```',
        // Followed by tagged ```text block containing */
        '```css\n/* unclosed\n.a { color: red; }\n```\n\n```text\nnote */\n```',
        // Followed by untagged ``` block containing */ and a live rule
        '```css\n/* unclosed\n.a { color: red; }\n```\n\n```\nnote */\n.b { color: blue; }\n```',
    ];
    for (const bad of multiBlockCases) {
        t.mock.method(componentDeps, 'chat', async () => bad);
        const res = await generateComponentStyles('card');
        assert.ok(res.error, `Expected multi-block unclosed CSS comment rejection for: ${bad}`);
    }

    // Single-block commented closing fence must still pass
    const singleBlockCommentedClose = '```css\n/*\n```\n*/\n.card { color: green; }\n```';
    t.mock.method(componentDeps, 'chat', async () => singleBlockCommentedClose);
    const resOk = await generateComponentStyles('card');
    assert.strictEqual(resOk.css, '/*\n```\n*/\n.card { color: green; }');
    postcss.parse(resOk.css);
});

test('R06 component-styles (Astra P1 #1, Carbon P2 #5, Astra P2 #6): selector-adjacent raw CSS comments preserve live CSS while local path wildcards still extract fences', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    const adjacentInline = '.card/*\n```css\n.old{color:red}\n```\n*/{color:green}';
    t.mock.method(componentDeps, 'chat', async () => adjacentInline);
    const resInline = await generateComponentStyles('card');
    assert.strictEqual(resInline.css, adjacentInline);
    postcss.parse(resInline.css);

    const adjacentMultiline = '.card/*\n```\n*/\n{ color: red; }';
    t.mock.method(componentDeps, 'chat', async () => adjacentMultiline);
    const resMultiline = await generateComponentStyles('card');
    assert.strictEqual(resMultiline.css, adjacentMultiline);
    postcss.parse(resMultiline.css);

    const pathWildcardWithSemicolon =
        'Applies to /docs/*: use this;\n```css\n/* docs */\n.card { color: teal; }\n```';
    t.mock.method(componentDeps, 'chat', async () => pathWildcardWithSemicolon);
    const resWildcard = await generateComponentStyles('card');
    assert.strictEqual(resWildcard.css, '/* docs */\n.card { color: teal; }');
    postcss.parse(resWildcard.css);
});

test('R06 component-styles (Carbon P1 #3, Astra P2 #8, #9, #10, #12): outside-quote backslash escapes, escaped terminal punctuation, Unicode U+2019 identifiers, SVG tags, and consecutive politeness modifiers', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    const validCases = [
        ".it\\'s-ok { content: 'a\\`b'; }",
        '.code-\\`block\\` { color: red; }',
        ".card { font-family: It\\'s, '$not-scss'; }",
        '.card,\n.font-bold\\! { color: red; }',
        '.foo\\!\n, .bar { color: red; }',
        '.l\u2019été { color: red; }',
        '.card,\nMarker .icon { fill: currentColor; }',
    ];
    for (const good of validCases) {
        t.mock.method(componentDeps, 'chat', async () => good);
        const res = await generateComponentStyles('card');
        assert.strictEqual(res.css, good, `Expected valid CSS to pass: ${good}`);
        postcss.parse(res.css);
    }

    const bypassCases = [
        ".it\\'s-ok { color: red; }\n.x { content: `oops`; }",
        ".card { font-family: It\\'s, $primary-font; }",
        'Here\u2019s how\n.card { color: red; }',
        'Here\u2019s the CSS .card { color: red; }',
    ];
    for (const bad of bypassCases) {
        t.mock.method(componentDeps, 'chat', async () => bad);
        const res = await generateComponentStyles('card');
        assert.ok(res.error, `Expected bypass/prose rejection for: ${bad}`);
    }

    // Consecutive politeness modifiers
    const politeBoth = buildDeterministicComponentCss(
        'button without glass and please also enable hover'
    );
    postcss.parse(politeBoth);
    assert.strictEqual(politeBoth.includes('backdrop-filter'), false);
    assert.ok(politeBoth.includes(':hover'));
});

test('R06 figma (Carbon P1 #2, Astra P1 #3): 25-deep diamond DAG completes in <100ms and 3000-token linear calc() chain avoids RangeError', () => {
    // 25-deep diamond DAG
    const diamondTokens = {
        d0: { $value: 0.5 },
    };
    for (let i = 1; i <= 25; i++) {
        diamondTokens[`d${i}`] = { $value: `calc({d${i - 1}} + {d${i - 1}})` };
    }
    diamondTokens.grad = {
        $type: 'gradient',
        $value: [{ color: 'red', position: '{d25}' }, { color: 'blue', position: '100%' }],
    };

    const t0 = performance.now();
    const diamondCss = generateCssVariables(JSON.stringify(diamondTokens));
    const elapsedMs = performance.now() - t0;
    postcss.parse(diamondCss);
    assert.ok(
        elapsedMs < 100,
        `Expected 25-deep diamond DAG to complete in <100ms, took ${elapsedMs.toFixed(2)}ms`
    );
    assert.ok(diamondCss.includes('--grad: red calc(var(--d25) * 100%), blue 100%;'));

    // 3,000-token linear calc() chain
    const chainTokens = {
        t0: { $value: 0.25 },
    };
    for (let i = 1; i < 3000; i++) {
        chainTokens[`t${i}`] = { $value: `calc({t${i - 1}} + 0)` };
    }
    chainTokens.grad = {
        $type: 'gradient',
        $value: [{ color: 'red', position: '{t2999}' }, { color: 'blue', position: '100%' }],
    };

    const chainCss = generateCssVariables(JSON.stringify(chainTokens));
    postcss.parse(chainCss);
    assert.ok(chainCss.includes('--grad: red calc(var(--t2999) * 100%), blue 100%;'));
});

test('R06 figma (Astra P1 #4, Astra P2 #13 & #14): inverse trig stays var(--p), sin(30deg)/calc(sin(30deg)/2)/calc(5e-1)/unit-named alias refs convert to calc(var(--p) * 100%)', () => {
    const tokens = {
        invUntyped: { $value: 'asin(0.5)' },
        invNumber: { $type: 'number', $value: 'asin(0.5)' },
        sinDirect: { $value: 'sin(30deg)' },
        sinCalc: { $value: 'calc(sin(30deg) / 2)' },
        sciCalc: { $value: 'calc(5e-1)' },
        step2px: { $value: 1 },
        aliasUnitName: { $value: 'calc({step2px}/2)' },
        gradInvUntyped: {
            $type: 'gradient',
            $value: [{ color: 'red', position: '{invUntyped}' }, { color: 'blue', position: '100%' }],
        },
        gradInvNumber: {
            $type: 'gradient',
            $value: [{ color: 'red', position: '{invNumber}' }, { color: 'blue', position: '100%' }],
        },
        gradSinDirect: {
            $type: 'gradient',
            $value: [{ color: 'red', position: '{sinDirect}' }, { color: 'blue', position: '100%' }],
        },
        gradSinCalc: {
            $type: 'gradient',
            $value: [{ color: 'red', position: '{sinCalc}' }, { color: 'blue', position: '100%' }],
        },
        gradSciCalc: {
            $type: 'gradient',
            $value: [{ color: 'red', position: '{sciCalc}' }, { color: 'blue', position: '100%' }],
        },
        gradAliasUnitName: {
            $type: 'gradient',
            $value: [{ color: 'red', position: '{aliasUnitName}' }, { color: 'blue', position: '100%' }],
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    postcss.parse(css);

    assert.ok(css.includes('--grad-inv-untyped: red var(--inv-untyped), blue 100%;'));
    assert.ok(css.includes('--grad-inv-number: red var(--inv-number), blue 100%;'));
    assert.ok(css.includes('--grad-sin-direct: red calc(var(--sin-direct) * 100%), blue 100%;'));
    assert.ok(css.includes('--grad-sin-calc: red calc(var(--sin-calc) * 100%), blue 100%;'));
    assert.ok(css.includes('--grad-sci-calc: red calc(var(--sci-calc) * 100%), blue 100%;'));
    assert.ok(css.includes('--grad-alias-unit-name: red calc(var(--alias-unit-name) * 100%), blue 100%;'));
});

test('R06 tailwind (Astra P1 #5, Carbon P2 #4, Astra P2 #15): scientific notation progressive units, escaped/non-ASCII custom props, and outside-quote escapes', () => {
    // Scientific notation progressive unit preserves fallback
    const sciProgressive = cssToTailwind('width: 100%; width: 1e2cqi;');
    assert.strictEqual(sciProgressive.tailwind_classes, '');
    assert.deepStrictEqual(sciProgressive.unmapped_css, ['width: 100%;', 'width: 1e2cqi;']);

    // Escaped & non-ASCII custom property names must NOT trigger false progressive fallbacks
    for (const decl of [
        'width: 100%; width: var(--foo\\.5cqi);',
        'width: 100%; width: var(--a\\:10dvh);',
        'width: 100%; width: var(--café-10dvh);',
    ]) {
        const res = cssToTailwind(decl);
        assert.strictEqual(res.tailwind_classes, '', `Unexpected classes for: ${decl}`);
        assert.strictEqual(res.unmapped_css.length, 1, `False progressive fallback for: ${decl}`);
    }

    // Outside-quote escape before quoted string must NOT toggle quote mode
    const outsideEscapeQuoted = cssToTailwind("content: 'a'; content: attr(data-x\\'y) '2cqmin';");
    assert.strictEqual(outsideEscapeQuoted.tailwind_classes, '');
    assert.deepStrictEqual(outsideEscapeQuoted.unmapped_css, ["content: attr(data-x\\'y) '2cqmin';"]);

    // Escaped apostrophe inside custom prop name with real progressive fallback DOES preserve both
    const escapedCustomPropFallback = cssToTailwind("width: 100%; width: var(--it\\'s, 10cqi);");
    assert.strictEqual(escapedCustomPropFallback.tailwind_classes, '');
    assert.deepStrictEqual(escapedCustomPropFallback.unmapped_css, [
        'width: 100%;',
        "width: var(--it\\'s, 10cqi);",
    ]);
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. R08 Lens 2 Regression Tests
// ─────────────────────────────────────────────────────────────────────────────

test('R08 component-styles (Astra P1 #1, P1 #2, P2 #6, P2 #7; Carbon P2 #1): bounded path-wildcard detection, outside-quote escapes, and single-block commented fence with /docs/*', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    // Comment after earlier /*header*/ on same line must NOT be misclassified as a path wildcard
    const afterHeaderComment = '/*header*/.live{color:green}/*\n```css\n.old{color:red}\n```\n*/';
    t.mock.method(componentDeps, 'chat', async () => afterHeaderComment);
    const resAfterHeader = await generateComponentStyles('card');
    assert.strictEqual(resAfterHeader.css, afterHeaderComment);
    assert.ok(resAfterHeader.css.includes('.live{color:green}'));
    postcss.parse(resAfterHeader.css);

    // Outside-quote escaped apostrophe before /* must NOT toggle quote mode
    const escapedSelector1 = ".foo\\'bar/*\n```css\n.old{color:red}\n```\n*/{color:green}";
    t.mock.method(componentDeps, 'chat', async () => escapedSelector1);
    const resEsc1 = await generateComponentStyles('card');
    assert.strictEqual(resEsc1.css, escapedSelector1);
    assert.ok(resEsc1.css.includes('{color:green}'));
    postcss.parse(resEsc1.css);

    const escapedSelector2 = ".it\\'s /*\n```css\n.old{color:red}\n```\n*/ { color: green; }";
    t.mock.method(componentDeps, 'chat', async () => escapedSelector2);
    const resEsc2 = await generateComponentStyles('card');
    assert.strictEqual(resEsc2.css, escapedSelector2);
    assert.ok(resEsc2.css.includes('{ color: green; }'));
    postcss.parse(resEsc2.css);

    // Bare relative prose path wildcards extract fenced CSS cleanly
    const barePathWithColon = 'Applies to docs/*:\n```css\n/* docs */\n.card{color:green}\n```';
    t.mock.method(componentDeps, 'chat', async () => barePathWithColon);
    const resBareColon = await generateComponentStyles('card');
    assert.strictEqual(resBareColon.css, '/* docs */\n.card{color:green}');
    postcss.parse(resBareColon.css);

    const barePathNoColon = 'Applies to docs/*\n```css\n/* docs */\n.card{color:green}\n```';
    t.mock.method(componentDeps, 'chat', async () => barePathNoColon);
    const resBareNoColon = await generateComponentStyles('card');
    assert.strictEqual(resBareNoColon.css, '/* docs */\n.card{color:green}');
    postcss.parse(resBareNoColon.css);

    // Single-block commented fence containing /docs/* passes (fenced and unfenced)
    const fencedCommentedDocs = '```css\n/*\n```\nSee /docs/* for details\n*/\n.card{color:green}\n```';
    t.mock.method(componentDeps, 'chat', async () => fencedCommentedDocs);
    const resFencedDocs = await generateComponentStyles('card');
    assert.strictEqual(resFencedDocs.css, '/*\n```\nSee /docs/* for details\n*/\n.card{color:green}');
    postcss.parse(resFencedDocs.css);

    const rawCommentedDocs = '/*\n```\nSee /docs/* for details\n*/\n.card{color:green}';
    t.mock.method(componentDeps, 'chat', async () => rawCommentedDocs);
    const resRawDocs = await generateComponentStyles('card');
    assert.strictEqual(resRawDocs.css, rawCommentedDocs);
    postcss.parse(resRawDocs.css);
});

test('R08 component-styles (Carbon P2 #2, Astra P2 #8): compound Unicode U+2019 selectors pass while prose apostrophe rejects', async (t) => {
    t.mock.method(componentDeps, 'queryDesignRules', async () => []);

    const validCompound = [
        'div.l\u2019été { color: red; }',
        'button.l\u2019été { color: blue; }',
        'a#l\u2019été { color: green; }',
    ];
    for (const good of validCompound) {
        t.mock.method(componentDeps, 'chat', async () => good);
        const res = await generateComponentStyles('card');
        assert.strictEqual(res.css, good, `Expected compound Unicode selector to pass: ${good}`);
        postcss.parse(res.css);
    }

    t.mock.method(componentDeps, 'chat', async () => 'Here\u2019s.card { color: red; }');
    const rejected = await generateComponentStyles('card');
    assert.ok(rejected.error, 'Expected Here\u2019s.card prose selector to be rejected');
});

test('R08 figma (Astra P1 #3, P1 #4, P2 #9; Carbon P2 #3): unified bottom-up CSS Values 4 math dimension inference and O(N) whole-alias memoization', () => {
    const tokens = {
        step2px: { $value: '10px' },
        sinAsin: { $value: 'sin(asin(.5))' },
        sinCalcDeg: { $value: 'sin(calc(30deg))' },
        sinCalcSumDeg: { $value: 'sin(calc(30deg + 15deg))' },
        sinPi: { $value: 'sin(pi)' },
        signPx: { $value: 'sign(1px)' },
        numDimRef: { $type: 'number', $value: 'calc({step2px}/2)' },
        numCalcAsin: { $type: 'number', $value: 'calc(asin(0.5))' },
        numCalcAsinDiv: { $type: 'number', $value: 'calc(asin(0.5)/2)' },
        gradUnitless: {
            $type: 'gradient',
            $value: [
                { color: '#111', position: '{sinAsin}' },
                { color: '#222', position: '{sinCalcDeg}' },
                { color: '#333', position: '{sinCalcSumDeg}' },
                { color: '#444', position: '{sinPi}' },
                { color: '#555', position: '{signPx}' },
            ],
        },
        gradNonUnitless: {
            $type: 'gradient',
            $value: [
                { color: '#111', position: '{numDimRef}' },
                { color: '#222', position: '{numCalcAsin}' },
                { color: '#333', position: '{numCalcAsinDiv}' },
            ],
        },
    };

    const css = generateCssVariables(JSON.stringify(tokens));
    postcss.parse(css);

    assert.ok(
        css.includes(
            '--grad-unitless: #111 calc(var(--sin-asin) * 100%), #222 calc(var(--sin-calc-deg) * 100%), #333 calc(var(--sin-calc-sum-deg) * 100%), #444 calc(var(--sin-pi) * 100%), #555 calc(var(--sign-px) * 100%);'
        )
    );
    assert.ok(
        css.includes(
            '--grad-non-unitless: #111 var(--num-dim-ref), #222 var(--num-calc-asin), #333 var(--num-calc-asin-div);'
        )
    );

    // 3,000-edge whole-alias chain in reverse order (worst case without memoization)
    const wholeAliasChain = {};
    for (let i = 3000; i >= 1; i--) {
        wholeAliasChain[`a${i}`] = { $value: `{a${i - 1}}` };
    }
    wholeAliasChain.a0 = { $value: '0.5' };
    wholeAliasChain.grad = {
        $type: 'gradient',
        $value: [{ color: 'red', position: '{a3000}' }, { color: 'blue', position: '100%' }],
    };

    const t0 = performance.now();
    const chainCss = generateCssVariables(JSON.stringify(wholeAliasChain));
    const elapsedMs = performance.now() - t0;
    postcss.parse(chainCss);
    assert.ok(
        elapsedMs < 150,
        `Expected 3,000-edge whole-alias chain to complete in <150ms, took ${elapsedMs.toFixed(2)}ms`
    );
    assert.ok(chainCss.includes('--grad: red calc(var(--a3000) * 100%), blue 100%;'));
});

test('R08 tailwind (Astra P1 #5, Astra P2 #10): CSS escape decoding for progressive units/functions without fake numeric boundaries', () => {
    const escapedUnitIdent = cssToTailwind('width: 100%; width: 1e2c\\qi;');
    assert.strictEqual(escapedUnitIdent.tailwind_classes, '');
    assert.deepStrictEqual(escapedUnitIdent.unmapped_css, ['width: 100%;', 'width: 1e2c\\qi;']);

    const escapedUnitHex = cssToTailwind('width: 100%; width: 1e2c\\71 i;');
    assert.strictEqual(escapedUnitHex.tailwind_classes, '');
    assert.deepStrictEqual(escapedUnitHex.unmapped_css, ['width: 100%;', 'width: 1e2c\\71 i;']);

    const escapedFnHex = cssToTailwind('color: #3b82f6; color: \\63 olor-mix(in srgb, red, blue);');
    assert.strictEqual(escapedFnHex.tailwind_classes, '');
    assert.deepStrictEqual(escapedFnHex.unmapped_css, [
        'color: #3b82f6;',
        'color: \\63 olor-mix(in srgb, red, blue);',
    ]);

    const escapedNonLetterAttr = cssToTailwind('content: "a"; content: attr(data-x\\\'10dvh);');
    assert.strictEqual(escapedNonLetterAttr.tailwind_classes, '');
    assert.deepStrictEqual(escapedNonLetterAttr.unmapped_css, ['content: attr(data-x\\\'10dvh);']);
});
