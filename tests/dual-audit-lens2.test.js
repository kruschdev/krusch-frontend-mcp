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
