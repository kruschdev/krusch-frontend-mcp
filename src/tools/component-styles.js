/**
 * @module component-styles
 * LLM-assisted component style generator.
 * Takes a component description and returns CSS variables + properties.
 */
import postcss from 'postcss';
import { chat } from '../lib/llm.js';
import { config } from '../config.js';
import { queryDesignRules } from './design-rules.js';

export const _deps = { chat, queryDesignRules };

const COMPONENT_TIMEOUT_MS = config.llm?.timeoutMs || 30_000;

const ollamaConfig = {
    provider: 'ollama',
    model: config.llm?.model || 'qwen2.5-coder:7b',
    temperature: 0.4,
    maxTokens: 2000,
    timeout: COMPONENT_TIMEOUT_MS,
};

const SYSTEM_PROMPT = `You are an expert CSS engineer. Given a component description, generate:
1. CSS custom properties (variables) with the --component- prefix
2. A CSS class with all necessary properties to achieve the described aesthetic
3. Any pseudo-element or state styles needed (hover, focus, active)

Use modern CSS. Be specific with values (not generic). Output only valid CSS code blocks.`;

const OPEN_FENCE_RE = /^[ \t]{0,3}(`{3,})([^\r\n]*)$/;
const CLOSE_FENCE_RE = /^[ \t]{0,3}(`{3,})[ \t]*$/;
const NEGATION_CLAUSE_RE =
    /\b(?:no|without|avoid|disable|omit|exclude|remove)\s+(?:(?:any|a|an|the)\s+)?([^,.;!?]+)/g;
const CLAUSE_SPLIT_RE = /[,.;!?]+|\b(?:but|however|with|featuring|including|plus)\b/i;
const GLASS_TERM_RE = /\b(?:glass|glassmorphism|blur|frosted|translucent|backdrop)\b/;
const HOVER_TERM_RE = /\b(?:hover|lift|interactive)\b/;
const SASS_ONLY_AT_RULES = new Set([
    'mixin',
    'include',
    'extend',
    'use',
    'forward',
    'function',
    'return',
    'each',
    'for',
    'while',
    'if',
    'else',
    'debug',
    'warn',
    'error',
]);
const PROSE_LINE_WORD_RE =
    /^(?:here|here's|below|above|sure|certainly|note|example|following|this|these|those|that|the|a|an|is|are|was|were|be|been|your|my|our|their|with|without|for|from|into|using|uses|use|create|creates|provide|provides|implement|implements|styles|styling|css|snippet|component|explanation|updated|generated|please|you|can|will|should|would|just|also|simply|try|hello|world)$/i;

function parseFencedBlocks(rawResponse) {
    const lines = rawResponse.split(/\r?\n/);
    const blocks = [];
    let inFence = false;
    let fenceLen = 0;
    let fenceLang = '';
    let currentLines = [];

    for (const line of lines) {
        if (!inFence) {
            const openMatch = OPEN_FENCE_RE.exec(line);
            if (openMatch && !openMatch[2].includes('`')) {
                inFence = true;
                fenceLen = openMatch[1].length;
                const info = openMatch[2].trim();
                fenceLang = info ? info.split(/\s+/)[0].toLowerCase() : '';
                currentLines = [];
            }
            continue;
        }

        const closeMatch = CLOSE_FENCE_RE.exec(line);
        if (closeMatch && closeMatch[1].length >= fenceLen) {
            blocks.push({
                lang: fenceLang,
                content: currentLines.join('\n').trim(),
            });
            inFence = false;
            fenceLen = 0;
            fenceLang = '';
            currentLines = [];
            continue;
        }

        currentLines.push(line);
    }

    if (inFence) {
        throw new Error('Unterminated markdown code fence');
    }

    return blocks;
}

function hasUnquotedScssVariable(text) {
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            if (end === -1) break;
            i = end + 1;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '$' && i + 1 < text.length && /[A-Za-z_-]/.test(text[i + 1])) {
            return true;
        }
    }
    return false;
}

function hasProseColonInSelector(selector) {
    let quote = null;
    let bracketDepth = 0;

    for (let i = 0; i < selector.length; i++) {
        const ch = selector[i];
        if (quote) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '[') {
            bracketDepth++;
            continue;
        }
        if (ch === ']') {
            if (bracketDepth > 0) bracketDepth--;
            continue;
        }
        if (bracketDepth === 0 && ch === ':') {
            const next = selector[i + 1];
            if (next === undefined || /\s/.test(next)) {
                return true;
            }
        }
    }
    return false;
}

function hasUnquotedBacktick(text) {
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            if (end === -1) break;
            i = end + 1;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '`') {
            return true;
        }
    }
    return false;
}

function isProseLikeSelectorLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/[.!?;]$/.test(trimmed)) return true;

    const segments = trimmed.split(',');
    for (const rawSeg of segments) {
        const seg = rawSeg.trim();
        if (!seg) continue;
        if (/[.#[\]:()*&>+~]/.test(seg)) continue;
        const words = seg.split(/\s+/);
        if (words.length >= 3) return true;
        if (
            words.length === 2 &&
            words.some((w) => /'/.test(w) || PROSE_LINE_WORD_RE.test(w) || /^[A-Z][a-z]/.test(w))
        ) {
            return true;
        }
    }
    return false;
}

function updateSelectorParenDepth(line, initialDepth) {
    let depth = initialDepth;
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')' && depth > 0) depth--;
    }
    return depth;
}

function validateParsedStylesheet(root) {
    let declCount = 0;

    root.walkDecls((decl) => {
        declCount++;
        const prop = String(decl.prop || '').trim();
        if (prop.startsWith('$')) {
            throw new Error(`Unsupported SCSS variable declaration: '${prop}'`);
        }
        if (hasUnquotedScssVariable(String(decl.value || ''))) {
            throw new Error(`Unsupported SCSS variable reference in declaration '${prop}'`);
        }
    });

    root.walkAtRules((atRule) => {
        const ruleName = String(atRule.name || '').trim().toLowerCase();
        if (SASS_ONLY_AT_RULES.has(ruleName)) {
            throw new Error(`Unsupported Sass/SCSS at-rule: '@${atRule.name}'`);
        }
        if (hasUnquotedScssVariable(String(atRule.params || ''))) {
            throw new Error(`Unsupported SCSS variable reference in at-rule '@${atRule.name}'`);
        }
    });

    root.walkRules((rule) => {
        const withoutComments = String(rule.selector || '').replace(/\/\*[\s\S]*?\*\//g, '');
        if (hasProseColonInSelector(withoutComments)) {
            throw new Error(`Invalid prose label in CSS selector: '${rule.selector.trim()}'`);
        }

        const lines = withoutComments
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);

        if (lines.length > 1) {
            let parenDepth = 0;
            for (let i = 0; i < lines.length; i++) {
                const curr = lines[i];
                if (isProseLikeSelectorLine(curr)) {
                    throw new Error(`Invalid multiline selector or prose preamble: '${curr}'`);
                }
                const depthAfterCurr = updateSelectorParenDepth(curr, parenDepth);
                if (i < lines.length - 1) {
                    const next = lines[i + 1];
                    const validContinuation =
                        depthAfterCurr > 0 ||
                        /[,>+~(]$/.test(curr) ||
                        /^[,.)>+~.#[:*&]/.test(next);
                    if (!validContinuation) {
                        throw new Error(`Invalid multiline selector or prose preamble: '${curr}'`);
                    }
                }
                parenDepth = depthAfterCurr;
            }
        }
    });

    if (declCount === 0) {
        throw new Error('Empty CSS stylesheet: no rules or declarations found');
    }
}

function extractAndValidateCss(rawResponse) {
    if (typeof rawResponse !== 'string' || rawResponse.trim().length === 0) {
        throw new Error('Empty response from LLM');
    }

    const blocks = parseFencedBlocks(rawResponse);
    let cleanedCss;

    if (blocks.length > 0) {
        const cssBlocks = blocks.filter((b) => b.lang === 'css' || b.lang === '');
        if (cssBlocks.length === 0) {
            throw new Error('No CSS code blocks found in LLM response');
        }
        const nonEmpty = cssBlocks.map((b) => b.content).filter((c) => c.length > 0);
        if (nonEmpty.length === 0) {
            throw new Error('Empty CSS block from LLM');
        }
        cleanedCss = nonEmpty.join('\n\n');
    } else {
        cleanedCss = rawResponse.trim();
    }

    if (cleanedCss.length === 0) {
        throw new Error('Empty CSS block from LLM');
    }

    if (hasUnquotedBacktick(cleanedCss)) {
        throw new Error('Unexpected unquoted backtick or markdown fence in CSS output');
    }

    // Validate syntax via PostCSS; throws CssSyntaxError on malformed CSS
    const root = postcss.parse(cleanedCss);
    validateParsedStylesheet(root);

    return cleanedCss;
}

/**
 * Deterministic zero-network CSS fallback generator for offline/serverless environments.
 * @param {string} description
 * @returns {string}
 */
export function buildDeterministicComponentCss(description) {
    const lower = String(description || '').toLowerCase();
    let noGlass = /\bopaque\b/.test(lower);
    let noHover = /\b(?:non-interactive|static)\b/.test(lower);

    const clauses = lower.split(CLAUSE_SPLIT_RE);
    for (const rawClause of clauses) {
        NEGATION_CLAUSE_RE.lastIndex = 0;
        let negMatch;
        while ((negMatch = NEGATION_CLAUSE_RE.exec(rawClause)) !== null) {
            const negated = negMatch[1];
            if (GLASS_TERM_RE.test(negated)) {
                noGlass = true;
            }
            if (HOVER_TERM_RE.test(negated)) {
                noHover = true;
            }
        }
    }

    const isGlass = !noGlass && /glass|blur|frosted|translucent/.test(lower);
    const isButton = /\bbutton\b|\bcta\b|\bpill\b/.test(lower);
    const hasHover = !noHover && (/hover|lift|interactive/.test(lower) || isButton);

    const bg = isGlass ? 'rgba(15, 23, 42, 0.65)' : '#111827';
    const border = isGlass ? 'rgba(55, 225, 255, 0.24)' : 'rgba(255, 255, 255, 0.12)';
    const padding = isButton ? '0.625rem 1.25rem' : '1.25rem 1.5rem';
    const radius = isButton ? '0.5rem' : '0.875rem';

    let css = `:root {
  --component-bg: ${bg};
  --component-border: ${border};
  --component-text: #f8fafc;
  --component-accent: #37e1ff;
  --component-radius: ${radius};
  --component-padding: ${padding};
  --component-shadow: 0 10px 30px -10px rgba(0, 0, 0, 0.5);
}

.component-surface {
  background: var(--component-bg);
  color: var(--component-text);
  border: 1px solid var(--component-border);
  border-radius: var(--component-radius);
  padding: var(--component-padding);
  box-shadow: var(--component-shadow);${isGlass ? '\n  backdrop-filter: blur(14px);\n  -webkit-backdrop-filter: blur(14px);' : ''}
  transition: transform 200ms cubic-bezier(0.4, 0, 0.2, 1), border-color 200ms ease, box-shadow 200ms ease;
}`;

    if (hasHover) {
        css += `

.component-surface:hover {
  transform: translateY(-2px);
  border-color: var(--component-accent);
  box-shadow: 0 14px 34px -8px rgba(55, 225, 255, 0.22);
}`;
    }

    css += `

.component-surface:focus-visible {
  outline: 2px solid var(--component-accent);
  outline-offset: 2px;
}`;

    return css;
}

/**
 * Generate CSS styles for a described component aesthetic.
 * Optionally enriches the prompt with RAG-retrieved design rules.
 * @param {string} description - Component description (e.g. "glassmorphism card with hover lift")
 * @param {string|null} paradigm - Optional design paradigm filter for RAG retrieval.
 * @param {{ allowDeterministicFallback?: boolean }} [options]
 * @returns {Promise<{css: string, design_context: Array, fallback?: boolean} | {error: string}>}
 */
export async function generateComponentStyles(description, paradigm = null, options = {}) {
    if (typeof description !== 'string' || description.trim().length === 0) {
        return { error: 'Component description must be a non-empty string.' };
    }

    let designContext = [];
    try {
        designContext = await _deps.queryDesignRules(description, paradigm);
    } catch {
        // RAG unavailable — proceed without context
    }

    try {
        const ragContext = designContext.length > 0
            ? `\n\nRelevant design rules to follow:\n${designContext.map(r => `- ${r.rule}`).join('\n')}`
            : '';

        const response = await _deps.chat(
            SYSTEM_PROMPT,
            `Component: ${description}${ragContext}\n\nGenerate the CSS:`,
            ollamaConfig
        );

        const cleanedCss = extractAndValidateCss(response);

        return {
            css: cleanedCss,
            design_context: designContext,
        };
    } catch (e) {
        if (options?.allowDeterministicFallback === true) {
            return {
                css: buildDeterministicComponentCss(description),
                design_context: designContext,
                fallback: true,
            };
        }
        const reason = e?.name === 'AbortError' ? 'timeout' : (e?.message || String(e));
        return { error: `Failed to generate component styles: ${reason}` };
    }
}
