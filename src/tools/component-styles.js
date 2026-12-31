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
const CLAUSE_SPLIT_RE =
    /[,.;!?]+|\b(?:but|however|with|featuring|including|plus)\b|\band\s+(?=(?:(?:please|also)\s+)*(?:enable|enabling|add|adding|include|including|keep|keeping|allow|allowing|with|use|using|apply|applying|feature|featuring|want|wanting|have|having|show|showing|turn\s+on|preserve|preserving|retain|retaining)\b)/i;
const GLASS_TERM_RE = /\b(?:glass|glassmorphism|blur|frosted|translucent|backdrop)\b/;
const HOVER_TERM_RE = /\b(?:hover|lift|interactive)\b/;
const SASS_ONLY_AT_RULES = new Set([
    'mixin',
    'include',
    'extend',
    'use',
    'forward',
    'at-root',
    'content',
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
    /^(?:here|here's|below|above|sure|certainly|note|example|following|this|these|those|that|the|an|is|are|was|were|be|been|your|my|our|their|with|without|for|from|into|using|uses|create|creates|provide|provides|implement|implements|styles|styling|css|snippet|component|explanation|updated|generated|please|you|can|will|should|would|just|also|simply|try|hello|world)$/i;
const HTML_ELEMENT_NAMES = new Set([
    'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo',
    'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup',
    'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed',
    'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label',
    'legend', 'li', 'link', 'main', 'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noscript',
    'object', 'ol', 'optgroup', 'option', 'output', 'p', 'param', 'picture', 'pre', 'progress',
    'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'slot', 'small',
    'source', 'span', 'strong', 'style', 'sub', 'summary', 'sup', 'table', 'tbody', 'td',
    'template', 'textarea', 'tfoot', 'th', 'thead', 'time', 'title', 'tr', 'track', 'u', 'ul',
    'var', 'video', 'wbr', 'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline',
    'polygon', 'text', 'tspan', 'defs', 'symbol', 'use', 'clippath', 'mask', 'pattern',
    'lineargradient', 'radialgradient', 'stop', 'filter', 'foreignobject', 'image',
    'marker', 'desc', 'view', 'metadata', 'switch', 'animate', 'animatemotion',
    'animatetransform', 'set', 'mpath',
]);

function hasLaterCloseFenceBeforeOpen(rawResponse, commentCloseIdx, fenceLen) {
    const commentLineNl = rawResponse.indexOf('\n', commentCloseIdx);
    if (commentLineNl === -1) return false;

    let pos = commentLineNl + 1;
    const totalLen = rawResponse.length;
    while (pos <= totalLen) {
        const nlIdx = rawResponse.indexOf('\n', pos);
        const rawEnd = nlIdx === -1 ? totalLen : nlIdx;
        const end = rawEnd > pos && rawResponse[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
        const scanLine = rawResponse.slice(pos, end);

        const closeMatch = CLOSE_FENCE_RE.exec(scanLine);
        if (closeMatch && closeMatch[1].length >= fenceLen) {
            return true;
        }
        const openMatch = OPEN_FENCE_RE.exec(scanLine);
        if (openMatch && openMatch[2].trim().length > 0 && !openMatch[2].includes('`')) {
            return false;
        }

        if (nlIdx === -1) break;
        pos = nlIdx + 1;
    }
    return false;
}

function parseFencedBlocks(rawResponse) {
    const blocks = [];
    let inFence = false;
    let fenceLen = 0;
    let fenceLang = '';
    let currentLines = [];
    let inBlockComment = false;
    let multilineQuote = null;
    let fenceInBlockComment = false;
    let fenceMultilineQuote = null;

    let lineStart = 0;
    const totalLen = rawResponse.length;

    while (lineStart <= totalLen) {
        const nlIdx = rawResponse.indexOf('\n', lineStart);
        const rawLineEnd = nlIdx === -1 ? totalLen : nlIdx;
        const lineEnd =
            rawLineEnd > lineStart && rawResponse[rawLineEnd - 1] === '\r'
                ? rawLineEnd - 1
                : rawLineEnd;
        const line = rawResponse.slice(lineStart, lineEnd);

        if (!inFence) {
            if (!inBlockComment && !multilineQuote) {
                const openMatch = OPEN_FENCE_RE.exec(line);
                if (openMatch && !openMatch[2].includes('`')) {
                    inFence = true;
                    fenceLen = openMatch[1].length;
                    const info = openMatch[2].trim();
                    fenceLang = info ? info.split(/\s+/)[0].toLowerCase() : '';
                    currentLines = [];
                    fenceInBlockComment = false;
                    fenceMultilineQuote = null;
                    if (nlIdx === -1) break;
                    lineStart = nlIdx + 1;
                    continue;
                }
            }

            let quote = multilineQuote;
            let staysOpen = false;
            let lastCommentEnd = 0;
            for (let i = 0; i < line.length; i++) {
                const ch = line[i];
                if (inBlockComment) {
                    if (ch === '*' && line[i + 1] === '/') {
                        inBlockComment = false;
                        lastCommentEnd = i + 2;
                        i++;
                    }
                    continue;
                }
                if (quote) {
                    if (ch === '\\') {
                        if (i + 1 === line.length) {
                            staysOpen = true;
                            break;
                        }
                        i++;
                        continue;
                    }
                    if (ch === quote) {
                        quote = null;
                    }
                    continue;
                }
                if (ch === '\\') {
                    i++;
                    continue;
                }
                if (ch === '`') {
                    let runLen = 1;
                    while (i + runLen < line.length && line[i + runLen] === '`') {
                        runLen++;
                    }
                    let searchPos = i + runLen;
                    let closedAt = -1;
                    while (searchPos < line.length) {
                        const nextTick = line.indexOf('`', searchPos);
                        if (nextTick === -1) break;
                        let closeLen = 1;
                        while (nextTick + closeLen < line.length && line[nextTick + closeLen] === '`') {
                            closeLen++;
                        }
                        if (closeLen === runLen) {
                            closedAt = nextTick + closeLen - 1;
                            break;
                        }
                        searchPos = nextTick + closeLen;
                    }
                    i = closedAt !== -1 ? closedAt : i + runLen - 1;
                    continue;
                }
                if (ch === '/' && line[i + 1] === '*') {
                    let tokStart = i;
                    while (tokStart > lastCommentEnd && !/[\s{};,()>+~'"`]/.test(line[tokStart - 1])) {
                        tokStart--;
                    }
                    const prefix = line.slice(tokStart, i);
                    const nextAfterStar = i + 2 < line.length ? line[i + 2] : '';
                    const isExplicitPathPrefix =
                        prefix.length > 0 &&
                        /^(?:https?:\/\/|\.{0,2}\/|~\/|[A-Za-z_][A-Za-z0-9_.-]*\/)/.test(prefix);
                    const isBareProsePath =
                        prefix.length > 0 &&
                        /^[A-Za-z_][A-Za-z0-9_-]*$/.test(prefix) &&
                        (/^[:,.)?!]$/.test(nextAfterStar) ||
                            (tokStart > lastCommentEnd &&
                                /\s/.test(line[tokStart - 1]) &&
                                (() => {
                                    const gIdx = lineStart + i;
                                    const cIdx = rawResponse.indexOf('*/', gIdx + 2);
                                    if (cIdx === -1) return false;
                                    const seg = rawResponse.slice(gIdx + 2, cIdx);
                                    let sawOpen = false;
                                    for (const sLine of seg.split(/\r?\n/)) {
                                        if (!sawOpen) {
                                            const om = OPEN_FENCE_RE.exec(sLine);
                                            if (om && !om[2].includes('`')) sawOpen = true;
                                        } else if (sLine.includes('/*')) {
                                            return true;
                                        }
                                    }
                                    return false;
                                })()));
                    const isPathWildcard = isExplicitPathPrefix || isBareProsePath;
                    if (!isPathWildcard) {
                        const globalIdx = lineStart + i;
                        if (rawResponse.indexOf('*/', globalIdx + 2) !== -1) {
                            inBlockComment = true;
                            i++;
                        }
                    }
                    continue;
                }
                if (ch === '"') {
                    quote = '"';
                    continue;
                }
                if (ch === "'") {
                    const prev = i > 0 ? line[i - 1] : '';
                    const next = i + 1 < line.length ? line[i + 1] : '';
                    const isContraction = /[A-Za-z0-9]/.test(prev) && /[A-Za-z]/.test(next);
                    if (!isContraction) {
                        quote = "'";
                    }
                }
            }
            multilineQuote = quote && staysOpen ? quote : null;

            if (nlIdx === -1) break;
            lineStart = nlIdx + 1;
            continue;
        }

        const isCssFence = fenceLang === 'css' || fenceLang === '';
        const closeMatch = CLOSE_FENCE_RE.exec(line);
        let shouldCloseFence = Boolean(closeMatch && closeMatch[1].length >= fenceLen);

        if (shouldCloseFence && isCssFence && fenceInBlockComment) {
            const commentCloseIdx = rawResponse.indexOf('*/', lineStart);
            if (nlIdx !== -1 && commentCloseIdx >= nlIdx + 1) {
                const between = rawResponse.slice(nlIdx + 1, commentCloseIdx);
                let hasOpenFenceBetween = false;
                for (const betweenLine of between.split(/\r?\n/)) {
                    const openMatch = OPEN_FENCE_RE.exec(betweenLine);
                    if (openMatch && !openMatch[2].includes('`')) {
                        hasOpenFenceBetween = true;
                        break;
                    }
                }
                if (
                    !hasOpenFenceBetween &&
                    hasLaterCloseFenceBeforeOpen(rawResponse, commentCloseIdx, fenceLen)
                ) {
                    shouldCloseFence = false;
                }
            }
        }

        if (shouldCloseFence) {
            blocks.push({
                lang: fenceLang,
                content: currentLines.join('\n').trim(),
            });
            inFence = false;
            fenceLen = 0;
            fenceLang = '';
            currentLines = [];
            fenceInBlockComment = false;
            fenceMultilineQuote = null;
        } else {
            currentLines.push(line);
            if (isCssFence) {
                let quote = fenceMultilineQuote;
                let staysOpen = false;
                for (let i = 0; i < line.length; i++) {
                    const ch = line[i];
                    if (fenceInBlockComment) {
                        if (ch === '*' && line[i + 1] === '/') {
                            fenceInBlockComment = false;
                            i++;
                        }
                        continue;
                    }
                    if (quote) {
                        if (ch === '\\') {
                            if (i + 1 === line.length) {
                                staysOpen = true;
                                break;
                            }
                            i++;
                            continue;
                        }
                        if (ch === quote) {
                            quote = null;
                        }
                        continue;
                    }
                    if (ch === '\\') {
                        i++;
                        continue;
                    }
                    if (ch === '/' && line[i + 1] === '*') {
                        fenceInBlockComment = true;
                        i++;
                        continue;
                    }
                    if (ch === '"' || ch === "'") {
                        quote = ch;
                    }
                }
                fenceMultilineQuote = quote && staysOpen ? quote : null;
            }
        }

        if (nlIdx === -1) break;
        lineStart = nlIdx + 1;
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
        if (ch === '\\') {
            i++;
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
        if (ch === '\\') {
            i++;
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
        if (ch === '\\') {
            i++;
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

function hasInvalidSelectorParens(line) {
    let quote = null;
    let bracketDepth = 0;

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
        if (ch === '\\') {
            i++;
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
        if (bracketDepth === 0 && ch === '(') {
            let j = i - 1;
            while (j >= 0 && /[A-Za-z0-9_-]/.test(line[j])) {
                j--;
            }
            const identLen = i - 1 - j;
            if (identLen === 0 || j < 0 || line[j] !== ':') {
                return true;
            }
        }
    }
    return false;
}

function hasUnquotedApostrophe(line, initialParenDepth = 0) {
    let quote = null;
    let bracketDepth = 0;
    let parenDepth = initialParenDepth;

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
        if (ch === '\\') {
            i++;
            continue;
        }
        if (ch === '"') {
            quote = '"';
            continue;
        }
        if (ch === "'" || ch === '\u2019') {
            if (bracketDepth === 0 && parenDepth === 0) {
                if (ch === '\u2019') {
                    let tokStart = i;
                    while (tokStart > 0 && !/[\s,>+~()[\].#:]/.test(line[tokStart - 1])) {
                        tokStart--;
                    }
                    if (tokStart > 0) {
                        const lead = line[tokStart - 1];
                        if (lead === '.' || lead === '#' || lead === ':') {
                            continue;
                        }
                    }
                }
                return true;
            }
            if (ch === "'") {
                quote = "'";
            }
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
        if (ch === '(') {
            parenDepth++;
            continue;
        }
        if (ch === ')') {
            if (parenDepth > 0) parenDepth--;
            continue;
        }
    }
    return false;
}

function splitTopLevelCommas(line) {
    const parts = [];
    let current = '';
    let quote = null;
    let bracketDepth = 0;
    let parenDepth = 0;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            current += ch;
            if (ch === '\\' && i + 1 < line.length) {
                current += line[++i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '\\') {
            current += ch;
            if (i + 1 < line.length) {
                current += line[++i];
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === '[') {
            bracketDepth++;
            current += ch;
            continue;
        }
        if (ch === ']') {
            if (bracketDepth > 0) bracketDepth--;
            current += ch;
            continue;
        }
        if (ch === '(') {
            parenDepth++;
            current += ch;
            continue;
        }
        if (ch === ')') {
            if (parenDepth > 0) parenDepth--;
            current += ch;
            continue;
        }
        if (bracketDepth === 0 && parenDepth === 0 && ch === ',') {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    parts.push(current);
    return parts;
}

function stripAttrAndPseudoContent(seg) {
    let out = '';
    let quote = null;

    for (let i = 0; i < seg.length; i++) {
        const ch = seg[i];
        if (quote) {
            out += ch;
            if (ch === '\\' && i + 1 < seg.length) {
                out += seg[++i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '\\') {
            out += ch;
            if (i + 1 < seg.length) {
                out += seg[++i];
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === '[') {
            let depth = 1;
            let q = null;
            let j = i + 1;
            for (; j < seg.length && depth > 0; j++) {
                const c = seg[j];
                if (q) {
                    if (c === '\\') {
                        j++;
                    } else if (c === q) {
                        q = null;
                    }
                } else if (c === '\\') {
                    j++;
                } else if (c === '"' || c === "'") {
                    q = c;
                } else if (c === '[') {
                    depth++;
                } else if (c === ']') {
                    depth--;
                }
            }
            if (depth === 0) {
                i = j - 1;
                continue;
            }
            out += ch;
            continue;
        }
        if (ch === '(') {
            let k = i - 1;
            while (k >= 0 && /[A-Za-z0-9_-]/.test(seg[k])) {
                k--;
            }
            const isFunctionalPseudo = i - 1 - k > 0 && k >= 0 && seg[k] === ':';
            if (isFunctionalPseudo) {
                let depth = 1;
                let q = null;
                let j = i + 1;
                for (; j < seg.length && depth > 0; j++) {
                    const c = seg[j];
                    if (q) {
                        if (c === '\\') {
                            j++;
                        } else if (c === q) {
                            q = null;
                        }
                    } else if (c === '\\') {
                        j++;
                    } else if (c === '"' || c === "'") {
                        q = c;
                    } else if (c === '(') {
                        depth++;
                    } else if (c === ')') {
                        depth--;
                    }
                }
                if (depth === 0) {
                    i = j - 1;
                    continue;
                }
            }
        }
        out += ch;
    }

    return out;
}

function isProseLikeSelectorLine(line, { inParen = false, inSelectorList = false } = {}) {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/(?:^|[^\\])(?:\\\\)*[.!?;]$/.test(trimmed)) return true;
    if (hasInvalidSelectorParens(trimmed) || hasUnquotedApostrophe(trimmed, inParen ? 1 : 0)) {
        return true;
    }

    const segments = splitTopLevelCommas(trimmed);
    for (const rawSeg of segments) {
        const seg = rawSeg.trim();
        if (!seg) continue;
        const stripped = stripAttrAndPseudoContent(seg).trim();
        if (!stripped) continue;
        const tokens = stripped.split(/\s+/).filter(Boolean);
        const plainAlphaWords = tokens.filter((t) => /^[A-Za-z]+$/.test(t));
        if (
            tokens.length >= 2 &&
            plainAlphaWords.some(
                (w) =>
                    PROSE_LINE_WORD_RE.test(w) ||
                    (/^[A-Z][a-z]+$/.test(w) && !HTML_ELEMENT_NAMES.has(w.toLowerCase()))
            )
        ) {
            return true;
        }
        if (
            !inParen &&
            !inSelectorList &&
            !/[.#[\]:()*&>+~]/.test(seg) &&
            tokens.length >= 3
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
        if (ch === '\\') {
            i++;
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
        if (ruleName === 'function') {
            const cleanParams = String(atRule.params || '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
            if (!/^--[^\s(]+\s*\(/.test(cleanParams)) {
                throw new Error(`Unsupported Sass/SCSS at-rule: '@${atRule.name}'`);
            }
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
        if (hasInvalidSelectorParens(withoutComments) || hasUnquotedApostrophe(withoutComments)) {
            throw new Error(`Invalid prose or unexpected syntax in CSS selector: '${rule.selector.trim()}'`);
        }

        const lines = withoutComments
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);

        if (lines.length > 1) {
            let parenDepth = 0;
            let prevEndedWithComma = false;
            for (let i = 0; i < lines.length; i++) {
                const curr = lines[i];
                const nextStartsWithComma = i < lines.length - 1 && lines[i + 1].startsWith(',');
                if (
                    isProseLikeSelectorLine(curr, {
                        inParen: parenDepth > 0,
                        inSelectorList:
                            curr.endsWith(',') ||
                            curr.startsWith(',') ||
                            prevEndedWithComma ||
                            nextStartsWithComma,
                    })
                ) {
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
                prevEndedWithComma = curr.endsWith(',');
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
        if (nonEmpty.length > 1) {
            for (const blockCss of nonEmpty) {
                postcss.parse(blockCss);
            }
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
