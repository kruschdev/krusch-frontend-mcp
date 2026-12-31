import { upsertRagItem } from '../rag-engine.js';
import { getEmbedding, isZeroVector } from './embed.js';

export const _deps = { upsertRagItem, getEmbedding, isZeroVector };

const MAX_DEPTH = 64;
const MAX_TOKENS = 10_000;
const LEGACY_TOKEN_META_KEYS = new Set(['value', 'type', 'description', 'extensions']);
const ALIAS_TOKEN_RE = /\{([A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*)\}/g;
const WHOLE_ALIAS_RE = /^\{([A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*)\}$/;

function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parseTokensRoot(tokensJsonStr) {
    if (typeof tokensJsonStr !== 'string') {
        throw new Error('Invalid JSON tokens');
    }
    let tokens;
    try {
        tokens = JSON.parse(tokensJsonStr);
    } catch {
        throw new Error('Invalid JSON tokens');
    }
    if (!isPlainObject(tokens)) {
        throw new Error('Invalid JSON tokens');
    }
    return tokens;
}

/**
 * Normalize a single token key segment into a valid kebab-case CSS identifier fragment.
 * @param {string} seg
 * @returns {string}
 */
export function normalizeCssSegment(seg) {
    const normalized = String(seg)
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');

    if (!normalized) {
        throw new Error(`Invalid CSS token identifier segment: '${String(seg)}' normalizes to an empty identifier`);
    }
    return normalized;
}

function isDtcgLeaf(node) {
    return isPlainObject(node) && Object.hasOwn(node, '$value') && node.$value !== undefined;
}

function isLegacyLeaf(node) {
    if (!isPlainObject(node) || !Object.hasOwn(node, 'value') || node.value === undefined) {
        return false;
    }

    const keys = Object.keys(node);
    for (const key of keys) {
        if (!LEGACY_TOKEN_META_KEYS.has(key) && !key.startsWith('$')) {
            return false;
        }
    }

    if (isPlainObject(node.value)) {
        if (Object.hasOwn(node.value, '$value') || Object.hasOwn(node.value, 'value')) {
            return false;
        }
        for (const subVal of Object.values(node.value)) {
            if (isPlainObject(subVal) && (Object.hasOwn(subVal, '$value') || Object.hasOwn(subVal, 'value'))) {
                return false;
            }
        }
    }

    for (const key of keys) {
        if (key !== 'value' && key !== 'extensions' && !key.startsWith('$') && isPlainObject(node[key])) {
            if (Object.hasOwn(node[key], '$value') || Object.hasOwn(node[key], 'value')) {
                return false;
            }
        }
    }

    return true;
}

/**
 * Iteratively flatten Figma/DTCG token trees with depth, token-count, and collision checks.
 * @param {Record<string, any>} rootObj
 * @returns {Array<{ name: string, rawPath: string, normalizedPath: string, segments: string[], normalizedSegments: string[], value: any, type: string }>}
 */
function flattenTokensIterative(rootObj) {
    const flatTokens = [];
    const seenVarNames = new Map();

    // Stack frame: { node, rawSegments, normalizedSegments, inheritedType, depth }
    const stack = [];
    const rootType = typeof rootObj.$type === 'string' ? rootObj.$type : null;
    const rootEntries = Object.entries(rootObj);
    for (let i = rootEntries.length - 1; i >= 0; i--) {
        const [key, val] = rootEntries[i];
        if (key.startsWith('$')) continue;
        if (!isPlainObject(val)) continue;
        stack.push({
            key,
            node: val,
            rawSegments: [key],
            normalizedSegments: [normalizeCssSegment(key)],
            inheritedType: rootType,
            depth: 1,
        });
    }

    while (stack.length > 0) {
        const frame = stack.pop();
        const { node, rawSegments, normalizedSegments, inheritedType, depth } = frame;

        if (depth > MAX_DEPTH) {
            throw new Error(`Token nesting depth exceeds maximum of ${MAX_DEPTH} at '${rawSegments.join('.')}'`);
        }

        if (!isPlainObject(node)) {
            continue;
        }

        const dtcgLeaf = isDtcgLeaf(node);
        const legacyLeaf = !dtcgLeaf && isLegacyLeaf(node);

        if (dtcgLeaf || legacyLeaf) {
            if (flatTokens.length >= MAX_TOKENS) {
                throw new Error(`Token count exceeds maximum of ${MAX_TOKENS}`);
            }
            const tokenValue = dtcgLeaf ? node.$value : node.value;
            const rawType = dtcgLeaf
                ? (typeof node.$type === 'string' ? node.$type : inheritedType)
                : (typeof node.type === 'string' ? node.type : (typeof node.$type === 'string' ? node.$type : inheritedType));
            const tokenType = rawType || 'unknown';
            const varName = normalizedSegments.join('-');
            const rawPath = rawSegments.join('.');

            if (seenVarNames.has(varName)) {
                throw new Error(
                    `Normalized CSS variable collision for '--${varName}': '${seenVarNames.get(varName)}' conflicts with '${rawPath}'`
                );
            }
            seenVarNames.set(varName, rawPath);

            flatTokens.push({
                name: varName,
                rawPath,
                normalizedPath: normalizedSegments.join('.'),
                segments: rawSegments,
                normalizedSegments,
                value: tokenValue,
                type: tokenType,
            });
            continue;
        }

        const nextType = typeof node.$type === 'string' ? node.$type : inheritedType;
        const entries = Object.entries(node);
        for (let i = entries.length - 1; i >= 0; i--) {
            const [childKey, childVal] = entries[i];
            if (childKey.startsWith('$')) continue;
            if (!isPlainObject(childVal)) continue;

            const nextDepth = depth + 1;
            if (nextDepth > MAX_DEPTH) {
                throw new Error(
                    `Token nesting depth exceeds maximum of ${MAX_DEPTH} at '${[...rawSegments, childKey].join('.')}'`
                );
            }

            stack.push({
                key: childKey,
                node: childVal,
                rawSegments: [...rawSegments, childKey],
                normalizedSegments: [...normalizedSegments, normalizeCssSegment(childKey)],
                inheritedType: nextType,
                depth: nextDepth,
            });
        }
    }

    return flatTokens;
}

function serializeCssString(raw) {
    const escaped = String(raw)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r\n|\r|\n/g, '\\A ')
        .replace(/\f/g, '\\C ')
        .replace(/\0/g, '\\0 ');
    return `"${escaped}"`;
}

function hasUnbalancedQuotes(val) {
    let quote = null;
    for (let i = 0; i < val.length; i++) {
        const ch = val[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (quote) {
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        }
    }
    return quote !== null;
}

function assertSafeCssValue(val, varName) {
    if (/[;{}\r\n\0]/.test(val) || val.includes('/*') || val.includes('*/') || hasUnbalancedQuotes(val)) {
        throw new Error(`Unsafe CSS value for token '--${varName}': disallowed rule-breakout or control characters`);
    }
}

function formatDimensionValue(val) {
    if (isPlainObject(val) && val.value !== undefined && typeof val.unit === 'string') {
        return `${val.value}${val.unit}`;
    }
    if (typeof val === 'number') {
        return val === 0 ? '0' : `${val}px`;
    }
    return String(val).trim();
}

function serializeSingleShadow(shadowObj) {
    if (!isPlainObject(shadowObj)) {
        throw new Error('Invalid boxShadow token entry: expected an object');
    }
    const isInset =
        shadowObj.inset === true ||
        String(shadowObj.type || '').toLowerCase() === 'innershadow' ||
        String(shadowObj.type || '').toLowerCase() === 'inset';

    const x = shadowObj.offsetX ?? shadowObj.x ?? '0';
    const y = shadowObj.offsetY ?? shadowObj.y ?? '0';
    const blur = shadowObj.blur;
    const spread = shadowObj.spread;
    const color = shadowObj.color;

    const parts = [];
    if (isInset) parts.push('inset');
    parts.push(formatDimensionValue(x));
    parts.push(formatDimensionValue(y));

    if (blur !== undefined && blur !== null && String(blur).trim() !== '') {
        parts.push(formatDimensionValue(blur));
        if (spread !== undefined && spread !== null && String(spread).trim() !== '') {
            parts.push(formatDimensionValue(spread));
        }
    } else if (spread !== undefined && spread !== null && String(spread).trim() !== '') {
        parts.push('0');
        parts.push(formatDimensionValue(spread));
    }

    if (color !== undefined && color !== null && String(color).trim() !== '') {
        parts.push(String(color).trim());
    }
    return parts.join(' ');
}

function serializeBorder(borderObj) {
    if (!isPlainObject(borderObj)) {
        throw new Error('Invalid border token value: expected an object');
    }
    const parts = [];
    if (borderObj.width !== undefined && borderObj.width !== null && String(borderObj.width).trim() !== '') {
        parts.push(formatDimensionValue(borderObj.width));
    }
    if (borderObj.style !== undefined && borderObj.style !== null && String(borderObj.style).trim() !== '') {
        parts.push(String(borderObj.style).trim());
    }
    if (borderObj.color !== undefined && borderObj.color !== null && String(borderObj.color).trim() !== '') {
        parts.push(String(borderObj.color).trim());
    }
    if (parts.length === 0) {
        throw new Error('Invalid border token value: missing width, style, and color');
    }
    return parts.join(' ');
}

function isShadowType(type) {
    const t = String(type || '').toLowerCase();
    return t === 'boxshadow' || t === 'shadow';
}

function isStringType(type) {
    const t = String(type || '').toLowerCase();
    return t === 'string' || t === 'content';
}

function expandTokenToCssEntries(token) {
    const lowerType = String(token.type || '').toLowerCase();
    const val = token.value;

    // Box shadow (object or array of objects)
    if (isShadowType(lowerType) && (isPlainObject(val) || Array.isArray(val))) {
        const rawCss = Array.isArray(val)
            ? val.map(serializeSingleShadow).join(', ')
            : serializeSingleShadow(val);
        return [{
            varName: token.name,
            rawPath: token.rawPath,
            normalizedPath: token.normalizedPath,
            rawValue: rawCss,
            type: token.type,
        }];
    }

    // Border composite
    if (lowerType === 'border' && isPlainObject(val)) {
        return [{
            varName: token.name,
            rawPath: token.rawPath,
            normalizedPath: token.normalizedPath,
            rawValue: serializeBorder(val),
            type: token.type,
        }];
    }

    // W3C DTCG dimension object { value: number, unit: string }
    if (lowerType === 'dimension' && isPlainObject(val) && val.value !== undefined && typeof val.unit === 'string') {
        return [{
            varName: token.name,
            rawPath: token.rawPath,
            normalizedPath: token.normalizedPath,
            rawValue: `${val.value}${val.unit}`,
            type: token.type,
        }];
    }

    // Cubic bezier array
    if (lowerType === 'cubicbezier' && Array.isArray(val) && val.length === 4) {
        return [{
            varName: token.name,
            rawPath: token.rawPath,
            normalizedPath: token.normalizedPath,
            rawValue: `cubic-bezier(${val.join(', ')})`,
            type: token.type,
        }];
    }

    // Typography or generic plain-object composite: iteratively expand sub-properties into kebab-case CSS variables
    if (isPlainObject(val)) {
        const entries = [];
        const stack = [];
        const subEntries = Object.entries(val);
        for (let i = subEntries.length - 1; i >= 0; i--) {
            const [subKey, subVal] = subEntries[i];
            if (subKey.startsWith('$')) continue;
            stack.push({
                rawSegments: [...token.segments, subKey],
                normalizedSegments: [...token.normalizedSegments, normalizeCssSegment(subKey)],
                val: subVal,
                depth: token.segments.length + 1,
            });
        }

        while (stack.length > 0) {
            const item = stack.pop();
            if (item.depth > MAX_DEPTH) {
                throw new Error(
                    `Token nesting depth exceeds maximum of ${MAX_DEPTH} at '${item.rawSegments.join('.')}'`
                );
            }
            if (isPlainObject(item.val)) {
                if (item.val.value !== undefined && typeof item.val.unit === 'string' && Object.keys(item.val).length === 2) {
                    entries.push({
                        varName: item.normalizedSegments.join('-'),
                        rawPath: item.rawSegments.join('.'),
                        normalizedPath: item.normalizedSegments.join('.'),
                        rawValue: `${item.val.value}${item.val.unit}`,
                        type: 'dimension',
                    });
                    continue;
                }
                const nested = Object.entries(item.val);
                for (let i = nested.length - 1; i >= 0; i--) {
                    const [k, v] = nested[i];
                    if (k.startsWith('$')) continue;
                    stack.push({
                        rawSegments: [...item.rawSegments, k],
                        normalizedSegments: [...item.normalizedSegments, normalizeCssSegment(k)],
                        val: v,
                        depth: item.depth + 1,
                    });
                }
            } else {
                const rawStr = Array.isArray(item.val) ? item.val.map(String).join(', ') : String(item.val);
                entries.push({
                    varName: item.normalizedSegments.join('-'),
                    rawPath: item.rawSegments.join('.'),
                    normalizedPath: item.normalizedSegments.join('.'),
                    rawValue: rawStr,
                    type: 'unknown',
                });
            }
        }
        return entries;
    }

    // Array of non-shadow primitives
    if (Array.isArray(val)) {
        return [{
            varName: token.name,
            rawPath: token.rawPath,
            normalizedPath: token.normalizedPath,
            rawValue: val.map((item) => (isPlainObject(item) ? serializeSingleShadow(item) : String(item))).join(', '),
            type: token.type,
        }];
    }

    return [{
        varName: token.name,
        rawPath: token.rawPath,
        normalizedPath: token.normalizedPath,
        rawValue: String(val),
        type: token.type,
    }];
}

function extractAliasRefs(rawValue, type) {
    if (isStringType(type)) {
        const m = WHOLE_ALIAS_RE.exec(rawValue.trim());
        return m ? [m[1]] : [];
    }
    const refs = [];
    ALIAS_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = ALIAS_TOKEN_RE.exec(rawValue)) !== null) {
        refs.push(m[1]);
    }
    return refs;
}

function resolveAliasTarget(ref, rawPathToVar, normPathToVar) {
    if (rawPathToVar.has(ref)) {
        return rawPathToVar.get(ref);
    }
    const normalizedRef = ref
        .split('.')
        .map((seg) => normalizeCssSegment(seg))
        .join('.');
    if (normPathToVar.has(normalizedRef)) {
        return normPathToVar.get(normalizedRef);
    }
    throw new Error(`Unresolved token alias reference: '{${ref}}'`);
}

function validateAliasGraph(entries, rawPathToVar, normPathToVar) {
    const depsByVar = new Map();
    for (const entry of entries) {
        const refs = extractAliasRefs(entry.rawValue, entry.type);
        const targets = refs.map((ref) => resolveAliasTarget(ref, rawPathToVar, normPathToVar));
        depsByVar.set(entry.varName, targets);
    }

    // Iterative 3-color DFS (0=unvisited, 1=visiting, 2=visited)
    const state = new Map();
    for (const varName of depsByVar.keys()) {
        if (state.get(varName) === 2) continue;

        const stack = [{ node: varName, idx: 0 }];
        state.set(varName, 1);

        while (stack.length > 0) {
            const top = stack[stack.length - 1];
            const neighbors = depsByVar.get(top.node) || [];
            if (top.idx >= neighbors.length) {
                state.set(top.node, 2);
                stack.pop();
                continue;
            }
            const next = neighbors[top.idx++];
            const nextState = state.get(next) || 0;
            if (nextState === 1) {
                throw new Error(`Circular token alias reference detected involving '--${next}'`);
            }
            if (nextState === 0) {
                state.set(next, 1);
                stack.push({ node: next, idx: 0 });
            }
        }
    }
}

/**
 * Parse and ingest Figma design tokens into the RAG vector store.
 * Flattens nested token JSON, embeds each token via Ollama, and upserts
 * into the frontend_rag + frontend_rag_vec tables.
 * @param {string} tokensJsonStr - Stringified Figma JSON token export.
 * @returns {Promise<{ status: string, ingested: number, unchanged: number, updated: number }>}
 */
export async function ingestFigmaTokens(tokensJsonStr) {
    const tokens = parseTokensRoot(tokensJsonStr);
    const flatTokens = flattenTokensIterative(tokens);

    let inserted = 0;
    let updated = 0;
    let unchanged = 0;

    for (const token of flatTokens) {
        const displayValue =
            typeof token.value === 'object' && token.value !== null
                ? JSON.stringify(token.value)
                : String(token.value);
        const content = `Design Token: ${token.name}. Type: ${token.type}. Value: ${displayValue}`;
        const tokenMeta = {
            name: token.name,
            value: token.value,
            type: token.type,
            path: token.rawPath,
        };
        const vec = await _deps.getEmbedding(content);
        const result = await _deps.upsertRagItem(
            'figma_token',
            content,
            tokenMeta,
            _deps.isZeroVector(vec) ? null : vec,
            'name'
        );
        if (result?.action === 'updated') {
            updated++;
        } else if (result?.action === 'unchanged') {
            unchanged++;
        } else {
            inserted++;
        }
    }

    return {
        status: 'success',
        ingested: inserted + updated,
        unchanged,
        updated,
    };
}

/**
 * Parses a Figma tokens JSON string and generates a CSS :root block
 * with CSS custom properties (variables) for each token.
 * @param {string} tokensJsonStr
 * @returns {string} CSS variables block
 */
export function generateCssVariables(tokensJsonStr) {
    const tokens = parseTokensRoot(tokensJsonStr);
    const flatTokens = flattenTokensIterative(tokens);

    const expandedEntries = [];
    const seenEmittedVars = new Map();
    const rawPathToVar = new Map();
    const normPathToVar = new Map();

    for (const token of flatTokens) {
        const entries = expandTokenToCssEntries(token);
        for (const entry of entries) {
            if (expandedEntries.length >= MAX_TOKENS) {
                throw new Error(`Expanded CSS variable count exceeds maximum of ${MAX_TOKENS}`);
            }
            if (seenEmittedVars.has(entry.varName)) {
                throw new Error(
                    `Normalized CSS variable collision for '--${entry.varName}': '${seenEmittedVars.get(entry.varName)}' conflicts with '${entry.rawPath}'`
                );
            }
            seenEmittedVars.set(entry.varName, entry.rawPath);
            rawPathToVar.set(entry.rawPath, entry.varName);
            normPathToVar.set(entry.normalizedPath, entry.varName);
            expandedEntries.push(entry);
        }
    }

    validateAliasGraph(expandedEntries, rawPathToVar, normPathToVar);

    const cssVars = [];
    for (const entry of expandedEntries) {
        let finalValue;
        if (isStringType(entry.type)) {
            const wholeAlias = WHOLE_ALIAS_RE.exec(entry.rawValue.trim());
            if (wholeAlias) {
                const targetVar = resolveAliasTarget(wholeAlias[1], rawPathToVar, normPathToVar);
                finalValue = `var(--${targetVar})`;
            } else {
                finalValue = serializeCssString(entry.rawValue);
            }
        } else {
            finalValue = entry.rawValue.replace(ALIAS_TOKEN_RE, (_match, ref) => {
                const targetVar = resolveAliasTarget(ref, rawPathToVar, normPathToVar);
                return `var(--${targetVar})`;
            });
            assertSafeCssValue(finalValue, entry.varName);
        }
        cssVars.push(`  --${entry.varName}: ${finalValue};`);
    }

    return `:root {\n${cssVars.join('\n')}\n}`;
}
