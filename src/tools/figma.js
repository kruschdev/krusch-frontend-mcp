import postcss from 'postcss';
import { upsertRagItem } from '../rag-engine.js';
import { getEmbedding, isZeroVector } from './embed.js';

export const _deps = { upsertRagItem, getEmbedding, isZeroVector };

const MAX_DEPTH = 64;
const MAX_TOKENS = 10_000;
const LEGACY_TOKEN_META_KEYS = new Set([
    'value',
    'type',
    'description',
    'extensions',
    'attributes',
    'deprecated',
]);
const ALIAS_TOKEN_RE = /\{([^{}\r\n;\0]+)\}/g;
const WHOLE_ALIAS_RE = /^\{([^{}\r\n;\0]+)\}$/;

const COLOR_FN_SPACES = new Set([
    'srgb',
    'srgb-linear',
    'display-p3',
    'a98-rgb',
    'prophoto-rgb',
    'rec2020',
    'xyz-d50',
    'xyz-d65',
]);
const DIRECT_COLOR_SPACES = new Set(['lab', 'lch', 'oklab', 'oklch', 'hsl', 'hwb']);

const DIMENSION_META_KEYS = new Set([
    'description',
    '$description',
    'extensions',
    '$extensions',
    'attributes',
    'type',
    '$type',
    'deprecated',
    '$deprecated',
]);

function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isDimensionObject(v) {
    if (!isPlainObject(v)) return false;
    if (!Object.hasOwn(v, 'value') || !Object.hasOwn(v, 'unit')) return false;
    if (typeof v.unit !== 'string') return false;
    if (typeof v.value !== 'number' && typeof v.value !== 'string') return false;
    if (typeof v.value === 'number' && !Number.isFinite(v.value)) return false;
    for (const key of Object.keys(v)) {
        if (key !== 'value' && key !== 'unit' && !DIMENSION_META_KEYS.has(key)) {
            return false;
        }
    }
    return true;
}

function isStructuredColorObject(v) {
    return isPlainObject(v) && typeof v.colorSpace === 'string' && Array.isArray(v.components);
}

function assertMaxValueDepth(val, baseDepth = 0, maxDepth = MAX_DEPTH) {
    if (baseDepth > maxDepth) {
        throw new Error(`Maximum token nesting depth (${maxDepth}) exceeded`);
    }
    if (val === null || typeof val !== 'object') {
        return;
    }
    const stack = [{ node: val, depth: baseDepth + 1 }];
    while (stack.length > 0) {
        const { node, depth } = stack.pop();
        if (depth > maxDepth) {
            throw new Error(`Maximum token nesting depth (${maxDepth}) exceeded`);
        }
        if (Array.isArray(node)) {
            for (let i = node.length - 1; i >= 0; i--) {
                const item = node[i];
                if (item !== null && typeof item === 'object') {
                    stack.push({ node: item, depth: depth + 1 });
                }
            }
        } else if (isPlainObject(node)) {
            const values = Object.values(node);
            for (let i = values.length - 1; i >= 0; i--) {
                const v = values[i];
                if (v !== null && typeof v === 'object') {
                    stack.push({ node: v, depth: depth + 1 });
                }
            }
        }
    }
}

function canonicalizeValue(root, maxDepth = MAX_DEPTH) {
    if (root === null || typeof root !== 'object') {
        return root;
    }
    const rootClone = Array.isArray(root) ? new Array(root.length) : Object.create(null);
    const stack = [{ src: root, dst: rootClone, depth: 1 }];
    while (stack.length > 0) {
        const { src, dst, depth } = stack.pop();
        if (depth > maxDepth) {
            throw new Error(`Maximum token nesting depth (${maxDepth}) exceeded`);
        }
        if (Array.isArray(src)) {
            for (let i = src.length - 1; i >= 0; i--) {
                const item = src[i];
                if (item !== null && typeof item === 'object') {
                    const child = Array.isArray(item) ? new Array(item.length) : Object.create(null);
                    dst[i] = child;
                    stack.push({ src: item, dst: child, depth: depth + 1 });
                } else {
                    dst[i] = item;
                }
            }
        } else {
            const sortedKeys = Object.keys(src).sort();
            for (const key of sortedKeys) {
                const val = src[key];
                if (val === undefined) continue;
                if (val !== null && typeof val === 'object') {
                    const child = Array.isArray(val) ? new Array(val.length) : Object.create(null);
                    Object.defineProperty(dst, key, {
                        value: child,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                    stack.push({ src: val, dst: child, depth: depth + 1 });
                } else {
                    Object.defineProperty(dst, key, {
                        value: val,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                }
            }
        }
    }
    return rootClone;
}

function canonicalJsonStringify(val, maxDepth = MAX_DEPTH) {
    return JSON.stringify(canonicalizeValue(val, maxDepth));
}

function parseTokensRoot(tokensJsonStr) {
    if (typeof tokensJsonStr !== 'string') {
        throw new Error('Invalid JSON tokens');
    }
    let tokens;
    try {
        tokens = JSON.parse(tokensJsonStr);
    } catch (err) {
        if (err instanceof RangeError) {
            throw new Error(`Maximum token nesting depth (${MAX_DEPTH}) exceeded`);
        }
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

function looksLikeLegacyLeafShape(obj) {
    if (!isPlainObject(obj) || !Object.hasOwn(obj, 'value') || obj.value === undefined) {
        return false;
    }
    if (isDimensionObject(obj) || isStructuredColorObject(obj)) {
        return false;
    }
    for (const key of Object.keys(obj)) {
        if (key === '$root') return false;
        if (!LEGACY_TOKEN_META_KEYS.has(key) && !key.startsWith('$')) {
            return false;
        }
    }
    return true;
}

function hasNestedTokenDescendant(rootVal, maxSteps) {
    if (!isPlainObject(rootVal)) return false;
    const stack = [{ node: rootVal, steps: 0 }];
    while (stack.length > 0) {
        const { node, steps } = stack.pop();
        if (isDimensionObject(node) || isStructuredColorObject(node)) {
            continue;
        }
        if (isDtcgLeaf(node) || looksLikeLegacyLeafShape(node)) {
            return true;
        }
        if (steps >= maxSteps) {
            continue;
        }
        for (const [k, v] of Object.entries(node)) {
            if (k.startsWith('$') && k !== '$root') continue;
            if (isPlainObject(v)) {
                stack.push({ node: v, steps: steps + 1 });
            }
        }
    }
    return false;
}

function isLegacyLeaf(node, currentDepth = 0) {
    if (!isPlainObject(node) || !Object.hasOwn(node, 'value') || node.value === undefined) {
        return false;
    }

    const keys = Object.keys(node);
    for (const key of keys) {
        if (key === '$root') {
            return false;
        }
        if (!LEGACY_TOKEN_META_KEYS.has(key) && !key.startsWith('$')) {
            return false;
        }
    }

    const remainingDepth = Math.max(0, MAX_DEPTH - currentDepth);

    for (const key of keys) {
        if (
            key !== 'value' &&
            key !== 'extensions' &&
            key !== 'attributes' &&
            !key.startsWith('$') &&
            isPlainObject(node[key])
        ) {
            if (hasNestedTokenDescendant(node[key], remainingDepth)) {
                return false;
            }
        }
    }

    if (!isPlainObject(node.value)) {
        return true;
    }
    if (isDimensionObject(node.value) || isStructuredColorObject(node.value)) {
        return true;
    }

    if (hasNestedTokenDescendant(node.value, remainingDepth)) {
        return false;
    }

    return true;
}

/**
 * Iteratively flatten Figma/DTCG token trees with depth, token-count, and collision checks.
 * @param {Record<string, any>} rootObj
 * @returns {Array<{ name: string, rawPath: string, normalizedPath: string, extraRawPaths: string[], extraNormPaths: string[], segments: string[], normalizedSegments: string[], value: any, type: string, depth: number }>}
 */
function flattenTokensIterative(rootObj) {
    const flatTokens = [];
    const seenVarNames = new Map();

    // Stack frame: { node, rawSegments, normalizedSegments, extraRawPaths, extraNormPaths, inheritedType, depth, isRootToken }
    const stack = [];
    const rootType = typeof rootObj.$type === 'string' ? rootObj.$type : null;
    const rootEntries = Object.entries(rootObj);
    for (let i = rootEntries.length - 1; i >= 0; i--) {
        const [key, val] = rootEntries[i];
        if (key === '$root') {
            if (!isPlainObject(val)) continue;
            stack.push({
                key: '$root',
                node: val,
                rawSegments: ['$root'],
                normalizedSegments: ['root'],
                extraRawPaths: ['root'],
                extraNormPaths: ['$root'],
                inheritedType: rootType,
                depth: 1,
                isRootToken: true,
            });
            continue;
        }
        if (key.startsWith('$')) continue;
        if (!isPlainObject(val)) continue;
        stack.push({
            key,
            node: val,
            rawSegments: [key],
            normalizedSegments: [normalizeCssSegment(key)],
            extraRawPaths: [],
            extraNormPaths: [],
            inheritedType: rootType,
            depth: 1,
            isRootToken: false,
        });
    }

    while (stack.length > 0) {
        const frame = stack.pop();
        const {
            node,
            rawSegments,
            normalizedSegments,
            extraRawPaths,
            extraNormPaths,
            inheritedType,
            depth,
            isRootToken,
        } = frame;

        if (depth > MAX_DEPTH) {
            throw new Error(`Token nesting depth exceeds maximum of ${MAX_DEPTH} at '${rawSegments.join('.')}'`);
        }

        if (!isPlainObject(node)) {
            continue;
        }

        const dtcgLeaf = isDtcgLeaf(node);
        const legacyLeaf = !dtcgLeaf && isLegacyLeaf(node, depth);

        if (dtcgLeaf || legacyLeaf) {
            if (flatTokens.length >= MAX_TOKENS) {
                throw new Error(`Token count exceeds maximum of ${MAX_TOKENS}`);
            }
            const tokenValue = dtcgLeaf ? node.$value : node.value;
            assertMaxValueDepth(tokenValue, depth, MAX_DEPTH);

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
                extraRawPaths,
                extraNormPaths,
                segments: rawSegments,
                normalizedSegments,
                value: tokenValue,
                type: tokenType,
                depth,
            });
            continue;
        }

        if (isRootToken) {
            continue;
        }

        const nextType = typeof node.$type === 'string' ? node.$type : inheritedType;
        const entries = Object.entries(node);
        for (let i = entries.length - 1; i >= 0; i--) {
            const [childKey, childVal] = entries[i];
            if (childKey === '$root') {
                if (!isPlainObject(childVal)) continue;
                stack.push({
                    key: '$root',
                    node: childVal,
                    rawSegments,
                    normalizedSegments,
                    extraRawPaths: [[...rawSegments, '$root'].join('.')],
                    extraNormPaths: [[...normalizedSegments, '$root'].join('.')],
                    inheritedType: nextType,
                    depth,
                    isRootToken: true,
                });
                continue;
            }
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
                extraRawPaths: [],
                extraNormPaths: [],
                inheritedType: nextType,
                depth: nextDepth,
                isRootToken: false,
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

function hasUnsafeCssSyntax(val) {
    let quote = null;
    const stack = [];

    for (let i = 0; i < val.length; i++) {
        const ch = val[i];
        if (ch === '\\') {
            if (i + 1 >= val.length) {
                return true;
            }
            i++;
            continue;
        }
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '(' || ch === '[') {
            stack.push(ch);
        } else if (ch === ')') {
            if (stack.length === 0 || stack.pop() !== '(') return true;
        } else if (ch === ']') {
            if (stack.length === 0 || stack.pop() !== '[') return true;
        }
    }

    return quote !== null || stack.length !== 0;
}

function assertSafeCssValue(val, varName) {
    if (/[;{}\r\n\0]/.test(val) || val.includes('/*') || val.includes('*/') || hasUnsafeCssSyntax(val)) {
        throw new Error(`Unsafe CSS value for token '--${varName}': disallowed rule-breakout or control characters`);
    }
}

function serializeStructuredColor(obj) {
    if (!isStructuredColorObject(obj)) {
        throw new Error('Invalid structured color token: expected colorSpace and components');
    }
    const rawSpace = obj.colorSpace.trim().toLowerCase();
    const space = rawSpace === 'xyz' ? 'xyz-d65' : rawSpace;

    if (!COLOR_FN_SPACES.has(space) && !DIRECT_COLOR_SPACES.has(space)) {
        throw new Error(`Unsupported structured color space: '${obj.colorSpace}'`);
    }
    if (obj.components.length !== 3) {
        throw new Error(`Invalid structured color components for '${space}': expected 3 channels`);
    }

    const formattedComponents = obj.components.map((comp) => {
        if (comp === 'none') return 'none';
        if (typeof comp === 'number' && Number.isFinite(comp)) return String(comp);
        throw new Error(`Invalid structured color component value: ${String(comp)}`);
    });

    let alphaSuffix = '';
    if (obj.alpha !== undefined && obj.alpha !== null && obj.alpha !== 1) {
        if (obj.alpha === 'none') {
            alphaSuffix = ' / none';
        } else if (typeof obj.alpha === 'number' && Number.isFinite(obj.alpha)) {
            alphaSuffix = ` / ${obj.alpha}`;
        } else {
            throw new Error(`Invalid structured color alpha value: ${String(obj.alpha)}`);
        }
    }

    const channels = formattedComponents.join(' ');
    if (COLOR_FN_SPACES.has(space)) {
        return `color(${space} ${channels}${alphaSuffix})`;
    }
    return `${space}(${channels}${alphaSuffix})`;
}

function formatColorValue(color) {
    if (isStructuredColorObject(color)) {
        return serializeStructuredColor(color);
    }
    if (typeof color === 'string') {
        return color.trim();
    }
    throw new Error('Invalid color token value: expected a CSS color string or structured color object');
}

function formatDimensionValue(val) {
    if (isDimensionObject(val)) {
        return `${val.value}${val.unit}`;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
        return val === 0 ? '0' : `${val}px`;
    }
    if (typeof val === 'string') {
        return val.trim();
    }
    throw new Error('Invalid dimension token value: expected a number, string, or { value, unit } object');
}

function isPresentValue(val) {
    return val !== undefined && val !== null && !(typeof val === 'string' && val.trim() === '');
}

function serializeSingleShadow(shadowEntry) {
    if (typeof shadowEntry === 'string' && WHOLE_ALIAS_RE.test(shadowEntry.trim())) {
        return shadowEntry.trim();
    }
    if (!isPlainObject(shadowEntry)) {
        throw new Error('Invalid boxShadow token entry: expected an object or token alias');
    }
    if (shadowEntry.type !== undefined && shadowEntry.type !== null && typeof shadowEntry.type !== 'string') {
        throw new Error('Invalid boxShadow type value: expected a string');
    }
    const shadowType = typeof shadowEntry.type === 'string' ? shadowEntry.type.toLowerCase() : '';
    const isInset =
        shadowEntry.inset === true ||
        shadowType === 'innershadow' ||
        shadowType === 'inset';

    const x = shadowEntry.offsetX ?? shadowEntry.x ?? '0';
    const y = shadowEntry.offsetY ?? shadowEntry.y ?? '0';
    const blur = shadowEntry.blur;
    const spread = shadowEntry.spread;
    const color = shadowEntry.color;

    const parts = [];
    if (isInset) parts.push('inset');
    parts.push(formatDimensionValue(x));
    parts.push(formatDimensionValue(y));

    if (isPresentValue(blur)) {
        parts.push(formatDimensionValue(blur));
        if (isPresentValue(spread)) {
            parts.push(formatDimensionValue(spread));
        }
    } else if (isPresentValue(spread)) {
        parts.push('0');
        parts.push(formatDimensionValue(spread));
    }

    if (color !== undefined && color !== null) {
        const formattedColor = formatColorValue(color);
        if (formattedColor !== '') {
            parts.push(formattedColor);
        }
    }
    return parts.join(' ');
}

function serializeBorder(borderObj) {
    if (!isPlainObject(borderObj)) {
        throw new Error('Invalid border token value: expected an object');
    }
    const parts = [];
    if (isPresentValue(borderObj.width)) {
        parts.push(formatDimensionValue(borderObj.width));
    }
    if (borderObj.style !== undefined && borderObj.style !== null) {
        if (typeof borderObj.style !== 'string') {
            throw new Error('Invalid border style value: expected a string');
        }
        const trimmedStyle = borderObj.style.trim();
        if (trimmedStyle !== '') {
            parts.push(trimmedStyle);
        }
    }
    if (borderObj.color !== undefined && borderObj.color !== null) {
        const formattedColor = formatColorValue(borderObj.color);
        if (formattedColor !== '') {
            parts.push(formattedColor);
        }
    }
    if (parts.length === 0) {
        throw new Error('Invalid border token value: missing width, style, and color');
    }
    return parts.join(' ');
}

function formatGradientPosition(pos) {
    if (pos === undefined || pos === null) return '';
    if (typeof pos === 'number' && Number.isFinite(pos)) {
        const pct = pos >= 0 && pos <= 1 ? Number((pos * 100).toFixed(4)) : pos;
        return `${pct}%`;
    }
    if (isDimensionObject(pos)) {
        return `${pos.value}${pos.unit}`;
    }
    if (typeof pos === 'string') {
        return pos.trim();
    }
    throw new Error('Invalid gradient stop position: expected a number, string, or { value, unit } object');
}

function splitTopLevelStopTokens(stopStr) {
    const tokens = [];
    let current = '';
    let parenDepth = 0;
    let braceDepth = 0;
    let quote = null;

    for (let i = 0; i < stopStr.length; i++) {
        const ch = stopStr[i];
        if (quote) {
            current += ch;
            if (ch === '\\' && i + 1 < stopStr.length) {
                current += stopStr[++i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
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
        if (ch === '{') {
            braceDepth++;
            current += ch;
            continue;
        }
        if (ch === '}') {
            if (braceDepth > 0) braceDepth--;
            current += ch;
            continue;
        }
        if (parenDepth === 0 && braceDepth === 0 && /\s/.test(ch)) {
            if (current.length > 0) {
                tokens.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }
    if (current.length > 0) {
        tokens.push(current);
    }
    return tokens;
}

function serializeGradient(stops) {
    return stops
        .map((stop) => {
            if (typeof stop === 'string') {
                return stop.trim();
            }
            if (!isPlainObject(stop) || stop.color === undefined || stop.color === null) {
                throw new Error('Invalid gradient stop entry: expected { color, position? }');
            }
            const colorStr = formatColorValue(stop.color);
            const posStr = formatGradientPosition(stop.position);
            return posStr ? `${colorStr} ${posStr}` : colorStr;
        })
        .join(', ');
}

function isShadowType(type) {
    const t = String(type || '').toLowerCase();
    return t === 'boxshadow' || t === 'shadow';
}

function isStringType(type) {
    const t = String(type || '').toLowerCase();
    return t === 'string' || t === 'content';
}

function hasObjectOrArrayItem(arr) {
    return arr.some((item) => item !== null && typeof item === 'object');
}

function expandTokenToCssEntries(token, remainingBudget = MAX_TOKENS) {
    const lowerType = String(token.type || '').toLowerCase();
    const val = token.value;

    const singleEntry = (rawValue, type = token.type) => ({
        entries: [{
            varName: token.name,
            rawPath: token.rawPath,
            normalizedPath: token.normalizedPath,
            extraRawPaths: token.extraRawPaths || [],
            extraNormPaths: token.extraNormPaths || [],
            subRawSegments: [],
            subNormSegments: [],
            rawValue,
            type,
        }],
        isCompositeExpanded: false,
    });

    // Structured DTCG color object
    if (isStructuredColorObject(val)) {
        return singleEntry(serializeStructuredColor(val), token.type === 'unknown' ? 'color' : token.type);
    }

    // Box shadow (object or array of objects/aliases)
    if (isShadowType(lowerType) && (isPlainObject(val) || Array.isArray(val))) {
        const rawCss = Array.isArray(val)
            ? val.map(serializeSingleShadow).join(', ')
            : serializeSingleShadow(val);
        return singleEntry(rawCss);
    }

    // Border composite
    if (lowerType === 'border' && isPlainObject(val)) {
        return singleEntry(serializeBorder(val));
    }

    // Gradient stop array
    if (lowerType === 'gradient' && Array.isArray(val)) {
        const result = singleEntry(serializeGradient(val));
        result.entries[0].gradientStops = val;
        return result;
    }

    // W3C DTCG dimension object { value: number|string, unit: string }
    if (isDimensionObject(val)) {
        return singleEntry(`${val.value}${val.unit}`, token.type === 'unknown' ? 'dimension' : token.type);
    }

    // Cubic bezier array
    if (lowerType === 'cubicbezier' && Array.isArray(val) && val.length === 4) {
        const formatted = val.map((item) => {
            if (typeof item === 'number' && Number.isFinite(item)) return String(item);
            if (typeof item === 'string') return item.trim();
            throw new Error('Invalid cubicBezier control point: expected a finite number or alias string');
        });
        return singleEntry(`cubic-bezier(${formatted.join(', ')})`);
    }

    // Plain-object composite or array containing objects/nested arrays: iteratively expand sub-properties
    if (isPlainObject(val) || (Array.isArray(val) && hasObjectOrArrayItem(val))) {
        const entries = [];
        const stack = [];

        if (Array.isArray(val)) {
            for (let i = val.length - 1; i >= 0; i--) {
                const idxSeg = String(i);
                stack.push({
                    subRawSegments: [idxSeg],
                    subNormSegments: [idxSeg],
                    val: val[i],
                    depth: token.depth + 1,
                });
            }
        } else {
            const subEntries = Object.entries(val);
            for (let i = subEntries.length - 1; i >= 0; i--) {
                const [subKey, subVal] = subEntries[i];
                if (subKey.startsWith('$')) continue;
                stack.push({
                    subRawSegments: [subKey],
                    subNormSegments: [normalizeCssSegment(subKey)],
                    val: subVal,
                    depth: token.depth + 1,
                });
            }
        }

        while (stack.length > 0) {
            const item = stack.pop();
            if (item.depth > MAX_DEPTH) {
                throw new Error(`Maximum token nesting depth (${MAX_DEPTH}) exceeded`);
            }
            if (entries.length >= remainingBudget) {
                throw new Error(`Expanded CSS variable count exceeds maximum of ${MAX_TOKENS}`);
            }

            const rawSegments = [...token.segments, ...item.subRawSegments];
            const normalizedSegments = [...token.normalizedSegments, ...item.subNormSegments];
            const subRawSuffix = item.subRawSegments.join('.');
            const subNormSuffix = item.subNormSegments.join('.');
            const entryExtraRawPaths = (token.extraRawPaths || []).map((p) => `${p}.${subRawSuffix}`);
            const entryExtraNormPaths = (token.extraNormPaths || []).map((p) => `${p}.${subNormSuffix}`);

            if (isDimensionObject(item.val)) {
                entries.push({
                    varName: normalizedSegments.join('-'),
                    rawPath: rawSegments.join('.'),
                    normalizedPath: normalizedSegments.join('.'),
                    extraRawPaths: entryExtraRawPaths,
                    extraNormPaths: entryExtraNormPaths,
                    subRawSegments: item.subRawSegments,
                    subNormSegments: item.subNormSegments,
                    rawValue: `${item.val.value}${item.val.unit}`,
                    type: 'dimension',
                });
                continue;
            }

            if (isStructuredColorObject(item.val)) {
                entries.push({
                    varName: normalizedSegments.join('-'),
                    rawPath: rawSegments.join('.'),
                    normalizedPath: normalizedSegments.join('.'),
                    extraRawPaths: entryExtraRawPaths,
                    extraNormPaths: entryExtraNormPaths,
                    subRawSegments: item.subRawSegments,
                    subNormSegments: item.subNormSegments,
                    rawValue: serializeStructuredColor(item.val),
                    type: 'color',
                });
                continue;
            }

            if (isPlainObject(item.val)) {
                const nested = Object.entries(item.val);
                for (let i = nested.length - 1; i >= 0; i--) {
                    const [k, v] = nested[i];
                    if (k.startsWith('$')) continue;
                    stack.push({
                        subRawSegments: [...item.subRawSegments, k],
                        subNormSegments: [...item.subNormSegments, normalizeCssSegment(k)],
                        val: v,
                        depth: item.depth + 1,
                    });
                }
                continue;
            }

            if (Array.isArray(item.val)) {
                if (item.val.length === 0) continue;
                if (hasObjectOrArrayItem(item.val)) {
                    for (let i = item.val.length - 1; i >= 0; i--) {
                        const idxSeg = String(i);
                        stack.push({
                            subRawSegments: [...item.subRawSegments, idxSeg],
                            subNormSegments: [...item.subNormSegments, idxSeg],
                            val: item.val[i],
                            depth: item.depth + 1,
                        });
                    }
                    continue;
                }
                entries.push({
                    varName: normalizedSegments.join('-'),
                    rawPath: rawSegments.join('.'),
                    normalizedPath: normalizedSegments.join('.'),
                    extraRawPaths: entryExtraRawPaths,
                    extraNormPaths: entryExtraNormPaths,
                    subRawSegments: item.subRawSegments,
                    subNormSegments: item.subNormSegments,
                    rawValue: item.val.map(String).join(', '),
                    type: 'unknown',
                });
                continue;
            }

            entries.push({
                varName: normalizedSegments.join('-'),
                rawPath: rawSegments.join('.'),
                normalizedPath: normalizedSegments.join('.'),
                extraRawPaths: entryExtraRawPaths,
                extraNormPaths: entryExtraNormPaths,
                subRawSegments: item.subRawSegments,
                subNormSegments: item.subNormSegments,
                rawValue: String(item.val),
                type: 'unknown',
            });
        }
        return { entries, isCompositeExpanded: true };
    }

    // Array of primitives (e.g. fontFamily stack)
    if (Array.isArray(val)) {
        return singleEntry(val.map(String).join(', '));
    }

    return singleEntry(String(val));
}

function normalizeAliasPath(ref) {
    return ref
        .split('.')
        .map((seg) => (seg === '$root' ? '$root' : normalizeCssSegment(seg)))
        .join('.');
}

function lookupPathMap(ref, rawMap, normMap) {
    if (rawMap.has(ref)) {
        return rawMap.get(ref);
    }
    let normalizedRef;
    try {
        normalizedRef = normalizeAliasPath(ref);
    } catch {
        return undefined;
    }
    if (normMap.has(normalizedRef)) {
        return normMap.get(normalizedRef);
    }
    return undefined;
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
    const resolved = lookupPathMap(ref, rawPathToVar, normPathToVar);
    if (resolved !== undefined) {
        return resolved;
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
        const isObjectVal = typeof token.value === 'object' && token.value !== null;
        const canonicalValue = isObjectVal ? canonicalizeValue(token.value, MAX_DEPTH) : token.value;
        const displayValue = isObjectVal
            ? canonicalJsonStringify(canonicalValue, MAX_DEPTH)
            : String(canonicalValue);
        const content = `Design Token: ${token.name}. Type: ${token.type}. Value: ${displayValue}`;
        const tokenMeta = {
            name: token.name,
            value: canonicalValue,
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

    // Index flat tokens for whole-composite alias resolution
    const tokenByRawPath = new Map();
    const tokenByNormPath = new Map();
    for (const token of flatTokens) {
        tokenByRawPath.set(token.rawPath, token);
        tokenByNormPath.set(token.normalizedPath, token);
        for (const p of token.extraRawPaths || []) {
            tokenByRawPath.set(p, token);
        }
        for (const p of token.extraNormPaths || []) {
            tokenByNormPath.set(p, token);
        }
    }

    // Pre-expand non-whole-alias tokens so composite targets are known
    const expandedByToken = new Map();
    for (const token of flatTokens) {
        const wholeMatch =
            typeof token.value === 'string' ? WHOLE_ALIAS_RE.exec(token.value.trim()) : null;
        if (!wholeMatch) {
            expandedByToken.set(token, expandTokenToCssEntries(token, MAX_TOKENS));
        }
    }

    // Resolve whole-token aliases to either composite forwarding entries or normal scalar entries
    const expandedEntries = [];
    const seenEmittedVars = new Map();
    const rawPathToVar = new Map();
    const normPathToVar = new Map();

    const registerEntry = (entry) => {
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
        for (const p of entry.extraRawPaths || []) {
            rawPathToVar.set(p, entry.varName);
        }
        for (const p of entry.extraNormPaths || []) {
            normPathToVar.set(p, entry.varName);
        }
        expandedEntries.push(entry);
    };

    const aliasTargetMemo = new Map();

    for (const token of flatTokens) {
        if (expandedByToken.has(token)) {
            const { entries } = expandedByToken.get(token);
            for (const entry of entries) {
                registerEntry(entry);
            }
            continue;
        }

        // Token value is a whole-alias string `{ref}`: follow chain iteratively to detect cycles or composite targets
        const initialRef = WHOLE_ALIAS_RE.exec(token.value.trim())[1];
        const immediateTarget = lookupPathMap(initialRef, tokenByRawPath, tokenByNormPath);
        let cursor = immediateTarget;
        const visited = new Set([token.name]);
        const chain = [token];

        while (cursor && !expandedByToken.has(cursor)) {
            if (visited.has(cursor.name)) {
                throw new Error(`Circular token alias reference detected involving '--${cursor.name}'`);
            }
            if (aliasTargetMemo.has(cursor)) {
                cursor = aliasTargetMemo.get(cursor);
                break;
            }
            visited.add(cursor.name);
            chain.push(cursor);
            const nextMatch =
                typeof cursor.value === 'string' ? WHOLE_ALIAS_RE.exec(cursor.value.trim()) : null;
            if (!nextMatch) break;
            cursor = lookupPathMap(nextMatch[1], tokenByRawPath, tokenByNormPath);
        }

        if (cursor && visited.has(cursor.name)) {
            throw new Error(`Circular token alias reference detected involving '--${cursor.name}'`);
        }

        for (const node of chain) {
            aliasTargetMemo.set(node, cursor);
        }

        const resolvedExpansion = cursor ? expandedByToken.get(cursor) : null;
        if (resolvedExpansion && resolvedExpansion.isCompositeExpanded && immediateTarget) {
            for (const subEntry of resolvedExpansion.entries) {
                const rawSegments = [...token.segments, ...subEntry.subRawSegments];
                const normalizedSegments = [...token.normalizedSegments, ...subEntry.subNormSegments];
                const subRawSuffix = subEntry.subRawSegments.join('.');
                const subNormSuffix = subEntry.subNormSegments.join('.');
                const targetSubPath = [...immediateTarget.segments, ...subEntry.subRawSegments].join('.');
                registerEntry({
                    varName: normalizedSegments.join('-'),
                    rawPath: rawSegments.join('.'),
                    normalizedPath: normalizedSegments.join('.'),
                    extraRawPaths: (token.extraRawPaths || []).map((p) => `${p}.${subRawSuffix}`),
                    extraNormPaths: (token.extraNormPaths || []).map((p) => `${p}.${subNormSuffix}`),
                    subRawSegments: subEntry.subRawSegments,
                    subNormSegments: subEntry.subNormSegments,
                    rawValue: `{${targetSubPath}}`,
                    type: subEntry.type,
                });
            }
            continue;
        }

        const { entries } = expandTokenToCssEntries(token, MAX_TOKENS - expandedEntries.length);
        for (const entry of entries) {
            registerEntry(entry);
        }
    }

    validateAliasGraph(expandedEntries, rawPathToVar, normPathToVar);

    const entryByVarName = new Map();
    for (const entry of expandedEntries) {
        entryByVarName.set(entry.varName, entry);
    }

    const UNITLESS_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
    const ANGLE_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:deg|rad|grad|turn)$/i;
    const DIM_LITERAL_RE =
        /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:%|px|rem|em|ex|ch|cap|ic|lh|rlh|vw|vh|vi|vb|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|svi|svb|lvi|lvb|dvi|dvb|svmin|svmax|lvmin|lvmax|dvmin|dvmax|cqw|cqh|cqi|cqb|cqmin|cqmax|cm|mm|q|in|pc|pt)$/i;
    const CSS_MATH_OUTER_RE =
        /^(?:calc|min|max|clamp|round|mod|rem|abs|sign|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp)\s*\([\s\S]*\)$/i;
    const ANGLE_UNIT_NAME_RE = /^(?:deg|rad|grad|turn)$/i;
    const DIM_UNIT_NAME_RE =
        /^(?:px|rem|em|ex|ch|cap|ic|lh|rlh|vw|vh|vi|vb|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|svi|svb|lvi|lvb|dvi|dvb|svmin|svmax|lvmin|lvmax|dvmin|dvmax|cqw|cqh|cqi|cqb|cqmin|cqmax|cm|mm|q|in|pc|pt)$/i;
    const NUMBER_CONSTANTS = new Set(['pi', 'e', 'infinity']);
    const ROUNDING_STRATEGIES = new Set(['nearest', 'up', 'down', 'to-zero']);
    const SAME_KIND_MATH_FNS = new Set(['min', 'max', 'clamp', 'mod', 'rem', 'abs', 'hypot']);
    const TRIG_FNS = new Set(['sin', 'cos', 'tan']);
    const INV_TRIG_FNS = new Set(['asin', 'acos', 'atan']);
    const NUMBER_ONLY_MATH_FNS = new Set(['pow', 'sqrt', 'log', 'exp']);

    const applyMulDiv = (lhs, op, rhs) => {
        if (lhs === 'other' || rhs === 'other') return 'other';
        if (op === '*') {
            if (lhs === 'number' && rhs === 'number') return 'number';
            if ((lhs === 'angle' && rhs === 'number') || (lhs === 'number' && rhs === 'angle')) {
                return 'angle';
            }
            if ((lhs === 'dimension' && rhs === 'number') || (lhs === 'number' && rhs === 'dimension')) {
                return 'dimension';
            }
            return 'other';
        }
        // op === '/'
        if (lhs === 'number' && rhs === 'number') return 'number';
        if (lhs === 'angle' && rhs === 'number') return 'angle';
        if (lhs === 'angle' && rhs === 'angle') return 'number';
        if (lhs === 'dimension' && rhs === 'number') return 'dimension';
        if (lhs === 'dimension' && rhs === 'dimension') return 'number';
        return 'other';
    };

    const evalFlatArith = (tokens) => {
        if (!tokens || tokens.length === 0) return 'other';
        const operands = [];
        const ops = [];
        let idx = 0;

        while (idx < tokens.length) {
            while (
                idx < tokens.length &&
                tokens[idx].type === 'op' &&
                (tokens[idx].value === '+' || tokens[idx].value === '-')
            ) {
                idx++;
            }
            if (idx >= tokens.length || tokens[idx].type !== 'val') {
                return 'other';
            }
            operands.push(tokens[idx].kind);
            idx++;
            if (idx < tokens.length) {
                if (tokens[idx].type !== 'op') {
                    return 'other';
                }
                ops.push(tokens[idx].value);
                idx++;
                if (idx >= tokens.length) {
                    return 'other';
                }
            }
        }

        if (operands.length === 0) return 'other';

        const terms = [operands[0]];
        for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            const rhs = operands[i + 1];
            if (op === '*' || op === '/') {
                terms[terms.length - 1] = applyMulDiv(terms[terms.length - 1], op, rhs);
            } else {
                terms.push(rhs);
            }
        }

        const first = terms[0];
        if (first === 'other') return 'other';
        for (let i = 1; i < terms.length; i++) {
            if (terms[i] !== first) return 'other';
        }
        return first;
    };

    const evalMathFn = (fn, rawArgs) => {
        if (fn === '' || fn === 'calc') {
            return rawArgs.length === 1 ? evalFlatArith(rawArgs[0]) : 'other';
        }
        if (fn === 'round') {
            let valueArgs = rawArgs;
            if (
                rawArgs.length >= 2 &&
                rawArgs[0].length === 1 &&
                rawArgs[0][0].type === 'strategy'
            ) {
                valueArgs = rawArgs.slice(1);
            }
            if (valueArgs.length < 1 || valueArgs.length > 2) return 'other';
            const firstKind = evalFlatArith(valueArgs[0]);
            if (firstKind === 'other') return 'other';
            for (let i = 1; i < valueArgs.length; i++) {
                if (evalFlatArith(valueArgs[i]) !== firstKind) return 'other';
            }
            return firstKind;
        }
        if (SAME_KIND_MATH_FNS.has(fn)) {
            if (rawArgs.length < 1) return 'other';
            const firstKind = evalFlatArith(rawArgs[0]);
            if (firstKind === 'other') return 'other';
            for (let i = 1; i < rawArgs.length; i++) {
                if (evalFlatArith(rawArgs[i]) !== firstKind) return 'other';
            }
            return firstKind;
        }
        if (fn === 'sign') {
            if (rawArgs.length !== 1) return 'other';
            const k = evalFlatArith(rawArgs[0]);
            return k === 'number' || k === 'angle' || k === 'dimension' ? 'number' : 'other';
        }
        if (TRIG_FNS.has(fn)) {
            if (rawArgs.length !== 1) return 'other';
            const k = evalFlatArith(rawArgs[0]);
            return k === 'number' || k === 'angle' ? 'number' : 'other';
        }
        if (INV_TRIG_FNS.has(fn)) {
            if (rawArgs.length !== 1) return 'other';
            return evalFlatArith(rawArgs[0]) === 'number' ? 'angle' : 'other';
        }
        if (fn === 'atan2') {
            if (rawArgs.length !== 2) return 'other';
            const k0 = evalFlatArith(rawArgs[0]);
            const k1 = evalFlatArith(rawArgs[1]);
            return k0 !== 'other' && k0 === k1 ? 'angle' : 'other';
        }
        if (NUMBER_ONLY_MATH_FNS.has(fn)) {
            if (rawArgs.length < 1) return 'other';
            for (let i = 0; i < rawArgs.length; i++) {
                if (evalFlatArith(rawArgs[i]) !== 'number') return 'other';
            }
            return 'number';
        }
        return 'other';
    };

    const inferCssMathDimKind = (expr) => {
        const numRe = /(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/iy;
        const identRe = /[A-Za-z_][A-Za-z0-9_-]*/y;
        const frames = [{ fn: '', args: [[]] }];
        const len = expr.length;
        let pos = 0;

        while (pos < len) {
            const ch = expr[pos];
            if (/\s/.test(ch)) {
                pos++;
                continue;
            }
            if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
                const curArgs = frames[frames.length - 1].args;
                curArgs[curArgs.length - 1].push({ type: 'op', value: ch });
                pos++;
                continue;
            }
            if (ch === ',') {
                if (frames.length <= 1) return 'other';
                frames[frames.length - 1].args.push([]);
                pos++;
                continue;
            }
            if (ch === '(') {
                frames.push({ fn: '', args: [[]] });
                pos++;
                continue;
            }
            if (ch === ')') {
                if (frames.length <= 1) return 'other';
                const completed = frames.pop();
                const kind = evalMathFn(completed.fn, completed.args);
                const parentArgs = frames[frames.length - 1].args;
                parentArgs[parentArgs.length - 1].push({ type: 'val', kind });
                pos++;
                continue;
            }
            if ((ch >= '0' && ch <= '9') || ch === '.') {
                numRe.lastIndex = pos;
                const nm = numRe.exec(expr);
                if (!nm) return 'other';
                pos = numRe.lastIndex;
                let kind = 'number';
                if (pos < len && expr[pos] === '%') {
                    kind = 'dimension';
                    pos++;
                } else if (pos < len && /[A-Za-z_]/.test(expr[pos])) {
                    identRe.lastIndex = pos;
                    const um = identRe.exec(expr);
                    if (!um) return 'other';
                    pos = identRe.lastIndex;
                    if (ANGLE_UNIT_NAME_RE.test(um[0])) {
                        kind = 'angle';
                    } else if (DIM_UNIT_NAME_RE.test(um[0])) {
                        kind = 'dimension';
                    } else {
                        kind = 'other';
                    }
                }
                const curArgs = frames[frames.length - 1].args;
                curArgs[curArgs.length - 1].push({ type: 'val', kind });
                continue;
            }
            if (/[A-Za-z_]/.test(ch)) {
                identRe.lastIndex = pos;
                const im = identRe.exec(expr);
                if (!im) return 'other';
                pos = identRe.lastIndex;
                const lower = im[0].toLowerCase();
                let lookPos = pos;
                while (lookPos < len && /\s/.test(expr[lookPos])) {
                    lookPos++;
                }
                if (lookPos < len && expr[lookPos] === '(') {
                    frames.push({ fn: lower, args: [[]] });
                    pos = lookPos + 1;
                    continue;
                }
                const curArgs = frames[frames.length - 1].args;
                if (NUMBER_CONSTANTS.has(lower)) {
                    curArgs[curArgs.length - 1].push({ type: 'val', kind: 'number' });
                } else if (ROUNDING_STRATEGIES.has(lower)) {
                    curArgs[curArgs.length - 1].push({ type: 'strategy' });
                } else {
                    curArgs[curArgs.length - 1].push({ type: 'val', kind: 'other' });
                }
                continue;
            }
            return 'other';
        }

        if (frames.length !== 1 || frames[0].args.length !== 1) return 'other';
        const topTokens = frames[0].args[0];
        if (topTokens.length !== 1 || topTokens[0].type !== 'val') return 'other';
        return topTokens[0].kind;
    };

    const terminalMemo = new Map();
    const dimKindMemo = new Map();

    const resolveTerminalEntry = (startVarName) => {
        if (terminalMemo.has(startVarName)) {
            return terminalMemo.get(startVarName);
        }
        let current = entryByVarName.get(startVarName) || null;
        const seen = new Set();
        const chain = [];
        while (current && !seen.has(current.varName)) {
            if (terminalMemo.has(current.varName)) {
                current = terminalMemo.get(current.varName);
                break;
            }
            seen.add(current.varName);
            chain.push(current.varName);
            const whole = WHOLE_ALIAS_RE.exec(current.rawValue.trim());
            if (!whole) break;
            const nextVar = lookupPathMap(whole[1], rawPathToVar, normPathToVar);
            if (!nextVar) break;
            const nextEntry = entryByVarName.get(nextVar);
            if (!nextEntry) {
                current = null;
                break;
            }
            current = nextEntry;
        }
        const resolved = current || null;
        for (const name of chain) {
            terminalMemo.set(name, resolved);
        }
        if (chain.length === 0) {
            terminalMemo.set(startVarName, resolved);
        }
        return resolved;
    };

    const collectDirectRefTerminals = (raw) => {
        const refs = [];
        const aliasRe = new RegExp(ALIAS_TOKEN_RE.source, 'g');
        let match;
        while ((match = aliasRe.exec(raw)) !== null) {
            const refVar = lookupPathMap(match[1], rawPathToVar, normPathToVar);
            const refTerminal = refVar ? resolveTerminalEntry(refVar) : null;
            refs.push(refTerminal);
        }
        return refs;
    };

    const resolveDimKind = (startTerminal) => {
        if (!startTerminal) return 'other';
        if (dimKindMemo.has(startTerminal.varName)) {
            return dimKindMemo.get(startTerminal.varName);
        }

        const stack = [{ node: startTerminal, expanded: false }];
        const inProgress = new Set();

        while (stack.length > 0) {
            const frame = stack[stack.length - 1];
            const { node } = frame;
            const varName = node.varName;

            if (!frame.expanded) {
                if (dimKindMemo.has(varName)) {
                    stack.pop();
                    continue;
                }
                if (isStringType(node.type)) {
                    dimKindMemo.set(varName, 'other');
                    stack.pop();
                    continue;
                }
                const raw = node.rawValue.trim();
                const normType = String(node.type || '').trim().toLowerCase();
                if (UNITLESS_NUMBER_RE.test(raw)) {
                    dimKindMemo.set(varName, 'number');
                    stack.pop();
                    continue;
                }
                if (ANGLE_LITERAL_RE.test(raw)) {
                    dimKindMemo.set(varName, 'angle');
                    stack.pop();
                    continue;
                }
                if (DIM_LITERAL_RE.test(raw)) {
                    dimKindMemo.set(varName, 'dimension');
                    stack.pop();
                    continue;
                }
                if (
                    !(
                        (normType === 'number' || !normType || normType === 'unknown') &&
                        CSS_MATH_OUTER_RE.test(raw)
                    )
                ) {
                    dimKindMemo.set(varName, normType === 'dimension' ? 'dimension' : 'other');
                    stack.pop();
                    continue;
                }

                frame.expanded = true;
                inProgress.add(varName);
                const refTerminals = collectDirectRefTerminals(raw);
                const pushedForNode = new Set();
                for (let i = refTerminals.length - 1; i >= 0; i--) {
                    const refTerminal = refTerminals[i];
                    if (
                        refTerminal &&
                        !dimKindMemo.has(refTerminal.varName) &&
                        !inProgress.has(refTerminal.varName) &&
                        !pushedForNode.has(refTerminal.varName)
                    ) {
                        pushedForNode.add(refTerminal.varName);
                        stack.push({ node: refTerminal, expanded: false });
                    }
                }
                continue;
            }

            stack.pop();
            inProgress.delete(varName);
            if (dimKindMemo.has(varName)) {
                continue;
            }

            const raw = node.rawValue.trim();
            const aliasRe = new RegExp(ALIAS_TOKEN_RE.source, 'g');
            const substituted = raw.replace(aliasRe, (_match, ref) => {
                const refVar = lookupPathMap(ref, rawPathToVar, normPathToVar);
                const refTerminal = refVar ? resolveTerminalEntry(refVar) : null;
                const refKind = refTerminal ? dimKindMemo.get(refTerminal.varName) : 'other';
                if (refKind === 'number') return '1';
                if (refKind === 'angle') return '1deg';
                if (refKind === 'dimension') return '1px';
                return '__other__';
            });

            dimKindMemo.set(varName, inferCssMathDimKind(substituted));
        }

        return dimKindMemo.get(startTerminal.varName) || 'other';
    };

    const isUnitlessNumericTerminal = (terminal) => resolveDimKind(terminal) === 'number';

    const formatGradientPositionAlias = (posRef) => {
        const targetVar = resolveAliasTarget(posRef, rawPathToVar, normPathToVar);
        const terminal = resolveTerminalEntry(targetVar);
        return isUnitlessNumericTerminal(terminal)
            ? `calc(var(--${targetVar}) * 100%)`
            : `var(--${targetVar})`;
    };

    const resolveInlineAliases = (str) =>
        str.replace(ALIAS_TOKEN_RE, (_match, ref) => {
            const targetVar = resolveAliasTarget(ref, rawPathToVar, normPathToVar);
            return `var(--${targetVar})`;
        });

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
        } else if (Array.isArray(entry.gradientStops)) {
            finalValue = entry.gradientStops
                .map((stop) => {
                    if (typeof stop === 'string') {
                        const tokens = splitTopLevelStopTokens(stop.trim());
                        if (tokens.length === 0) return '';
                        if (tokens.length === 1) {
                            const m = WHOLE_ALIAS_RE.exec(tokens[0]);
                            return m ? formatGradientPositionAlias(m[1]) : resolveInlineAliases(tokens[0]);
                        }
                        const formatted = [resolveInlineAliases(tokens[0])];
                        for (let i = 1; i < tokens.length; i++) {
                            const m = WHOLE_ALIAS_RE.exec(tokens[i]);
                            formatted.push(
                                m ? formatGradientPositionAlias(m[1]) : resolveInlineAliases(tokens[i])
                            );
                        }
                        return formatted.join(' ');
                    }
                    const colorStr = resolveInlineAliases(formatColorValue(stop.color));
                    let posStr = '';
                    if (typeof stop.position === 'string') {
                        const posTokens = splitTopLevelStopTokens(stop.position.trim());
                        posStr = posTokens
                            .map((tok) => {
                                const m = WHOLE_ALIAS_RE.exec(tok);
                                return m ? formatGradientPositionAlias(m[1]) : resolveInlineAliases(tok);
                            })
                            .join(' ');
                    } else {
                        posStr = resolveInlineAliases(formatGradientPosition(stop.position));
                    }
                    return posStr ? `${colorStr} ${posStr}` : colorStr;
                })
                .join(', ');
            assertSafeCssValue(finalValue, entry.varName);
        } else {
            finalValue = resolveInlineAliases(entry.rawValue);
            assertSafeCssValue(finalValue, entry.varName);
        }
        cssVars.push(`  --${entry.varName}: ${finalValue};`);
    }

    const cssOutput = `:root {\n${cssVars.join('\n')}\n}`;

    let parsed;
    try {
        parsed = postcss.parse(cssOutput);
    } catch (err) {
        throw new Error(`Generated CSS failed PostCSS validation: ${err?.message || String(err)}`);
    }
    const nonCommentNodes = parsed.nodes.filter((n) => n.type !== 'comment');
    const rules = nonCommentNodes.filter((n) => n.type === 'rule');
    if (nonCommentNodes.length !== 1 || rules.length !== 1 || rules[0].selector !== ':root') {
        throw new Error('Generated CSS failed PostCSS validation: expected exactly one :root rule');
    }
    const declCount = (rules[0].nodes || []).filter((n) => n.type === 'decl').length;
    if (declCount !== cssVars.length) {
        throw new Error(
            `Generated CSS failed PostCSS validation: expected ${cssVars.length} declarations, got ${declCount}`
        );
    }

    return cssOutput;
}
