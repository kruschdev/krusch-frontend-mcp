/**
 * @module tailwind
 * CSS → Tailwind class mapping. Uses PostCSS for AST parsing
 * and a static dictionary (~230 entries) for class resolution.
 *
 * Shorthand properties (margin, padding, inset, overflow) are expanded into
 * directional/axis components via `expandShorthand` before dictionary lookup.
 */

const tailwindMap = {
    // ── Layout ───────────────────────────────────────────────────────────────
    'display: flex;': 'flex',
    'display: grid;': 'grid',
    'display: block;': 'block',
    'display: inline;': 'inline',
    'display: inline-block;': 'inline-block',
    'display: inline-flex;': 'inline-flex',
    'display: inline-grid;': 'inline-grid',
    'display: none;': 'hidden',
    'display: contents;': 'contents',

    // ── Flexbox ──────────────────────────────────────────────────────────────
    'flex-direction: column;': 'flex-col',
    'flex-direction: column-reverse;': 'flex-col-reverse',
    'flex-direction: row;': 'flex-row',
    'flex-direction: row-reverse;': 'flex-row-reverse',
    'flex-wrap: wrap;': 'flex-wrap',
    'flex-wrap: nowrap;': 'flex-nowrap',
    'flex-wrap: wrap-reverse;': 'flex-wrap-reverse',
    'flex: 1 1 0%;': 'flex-1',
    'flex: 1 1 auto;': 'flex-auto',
    'flex: 0 1 auto;': 'flex-initial',
    'flex: none;': 'flex-none',
    'flex-grow: 1;': 'grow',
    'flex-grow: 0;': 'grow-0',
    'flex-shrink: 1;': 'shrink',
    'flex-shrink: 0;': 'shrink-0',

    // ── Grid ─────────────────────────────────────────────────────────────────
    'grid-template-columns: repeat(1, minmax(0, 1fr));': 'grid-cols-1',
    'grid-template-columns: repeat(2, minmax(0, 1fr));': 'grid-cols-2',
    'grid-template-columns: repeat(3, minmax(0, 1fr));': 'grid-cols-3',
    'grid-template-columns: repeat(4, minmax(0, 1fr));': 'grid-cols-4',
    'grid-template-columns: repeat(6, minmax(0, 1fr));': 'grid-cols-6',
    'grid-template-columns: repeat(12, minmax(0, 1fr));': 'grid-cols-12',

    // ── Alignment ────────────────────────────────────────────────────────────
    'justify-content: center;': 'justify-center',
    'justify-content: flex-start;': 'justify-start',
    'justify-content: flex-end;': 'justify-end',
    'justify-content: space-between;': 'justify-between',
    'justify-content: space-around;': 'justify-around',
    'justify-content: space-evenly;': 'justify-evenly',
    'align-items: center;': 'items-center',
    'align-items: flex-start;': 'items-start',
    'align-items: flex-end;': 'items-end',
    'align-items: stretch;': 'items-stretch',
    'align-items: baseline;': 'items-baseline',
    'align-self: auto;': 'self-auto',
    'align-self: center;': 'self-center',
    'align-self: flex-start;': 'self-start',
    'align-self: flex-end;': 'self-end',
    'align-self: stretch;': 'self-stretch',
    'place-items: center;': 'place-items-center',
    'place-content: center;': 'place-content-center',

    // ── Spacing — Padding ────────────────────────────────────────────────────
    'padding: 0;': 'p-0',
    'padding: 0.25rem;': 'p-1',
    'padding: 0.5rem;': 'p-2',
    'padding: 0.75rem;': 'p-3',
    'padding: 1rem;': 'p-4',
    'padding: 1.25rem;': 'p-5',
    'padding: 1.5rem;': 'p-6',
    'padding: 2rem;': 'p-8',
    'padding: 2.5rem;': 'p-10',
    'padding: 3rem;': 'p-12',
    'padding: 4rem;': 'p-16',
    'padding-left: 0;': 'pl-0',
    'padding-left: 0.5rem;': 'pl-2',
    'padding-left: 1rem;': 'pl-4',
    'padding-left: 1.5rem;': 'pl-6',
    'padding-left: 2rem;': 'pl-8',
    'padding-right: 0;': 'pr-0',
    'padding-right: 0.5rem;': 'pr-2',
    'padding-right: 1rem;': 'pr-4',
    'padding-right: 1.5rem;': 'pr-6',
    'padding-right: 2rem;': 'pr-8',
    'padding-top: 0;': 'pt-0',
    'padding-top: 0.5rem;': 'pt-2',
    'padding-top: 1rem;': 'pt-4',
    'padding-top: 1.5rem;': 'pt-6',
    'padding-top: 2rem;': 'pt-8',
    'padding-bottom: 0;': 'pb-0',
    'padding-bottom: 0.5rem;': 'pb-2',
    'padding-bottom: 1rem;': 'pb-4',
    'padding-bottom: 1.5rem;': 'pb-6',
    'padding-bottom: 2rem;': 'pb-8',

    // ── Spacing — Margin ─────────────────────────────────────────────────────
    'margin: 0;': 'm-0',
    'margin: auto;': 'm-auto',
    'margin: 0.25rem;': 'm-1',
    'margin: 0.5rem;': 'm-2',
    'margin: 0.75rem;': 'm-3',
    'margin: 1rem;': 'm-4',
    'margin: 1.25rem;': 'm-5',
    'margin: 1.5rem;': 'm-6',
    'margin: 2rem;': 'm-8',
    'margin: 2.5rem;': 'm-10',
    'margin: 3rem;': 'm-12',
    'margin: 4rem;': 'm-16',
    'margin-left: auto;': 'ml-auto',
    'margin-left: 0;': 'ml-0',
    'margin-left: 0.5rem;': 'ml-2',
    'margin-left: 1rem;': 'ml-4',
    'margin-left: 1.5rem;': 'ml-6',
    'margin-left: 2rem;': 'ml-8',
    'margin-right: auto;': 'mr-auto',
    'margin-right: 0;': 'mr-0',
    'margin-right: 0.5rem;': 'mr-2',
    'margin-right: 1rem;': 'mr-4',
    'margin-right: 1.5rem;': 'mr-6',
    'margin-right: 2rem;': 'mr-8',
    'margin-top: 0;': 'mt-0',
    'margin-top: 0.5rem;': 'mt-2',
    'margin-top: 1rem;': 'mt-4',
    'margin-top: 1.5rem;': 'mt-6',
    'margin-top: 2rem;': 'mt-8',
    'margin-bottom: 0;': 'mb-0',
    'margin-bottom: 0.5rem;': 'mb-2',
    'margin-bottom: 1rem;': 'mb-4',
    'margin-bottom: 1.5rem;': 'mb-6',
    'margin-bottom: 2rem;': 'mb-8',

    // ── Gap ──────────────────────────────────────────────────────────────────
    'gap: 0;': 'gap-0',
    'gap: 0.25rem;': 'gap-1',
    'gap: 0.5rem;': 'gap-2',
    'gap: 0.75rem;': 'gap-3',
    'gap: 1rem;': 'gap-4',
    'gap: 1.5rem;': 'gap-6',
    'gap: 2rem;': 'gap-8',

    // ── Width ────────────────────────────────────────────────────────────────
    'width: 100%;': 'w-full',
    'width: auto;': 'w-auto',
    'width: 50%;': 'w-1/2',
    'width: 33.333333%;': 'w-1/3',
    'width: 25%;': 'w-1/4',
    'width: 100vw;': 'w-screen',
    'width: fit-content;': 'w-fit',
    'width: min-content;': 'w-min',
    'width: max-content;': 'w-max',
    'min-width: 100%;': 'min-w-full',
    'min-width: 0;': 'min-w-0',
    'max-width: 100%;': 'max-w-full',
    'max-width: none;': 'max-w-none',
    'max-width: 28rem;': 'max-w-md',
    'max-width: 32rem;': 'max-w-lg',
    'max-width: 36rem;': 'max-w-xl',
    'max-width: 42rem;': 'max-w-2xl',
    'max-width: 48rem;': 'max-w-3xl',
    'max-width: 56rem;': 'max-w-4xl',
    'max-width: 64rem;': 'max-w-5xl',
    'max-width: 72rem;': 'max-w-6xl',
    'max-width: 80rem;': 'max-w-7xl',

    // ── Height ───────────────────────────────────────────────────────────────
    'height: 100%;': 'h-full',
    'height: auto;': 'h-auto',
    'height: 100vh;': 'h-screen',
    'height: 100dvh;': 'h-dvh',
    'height: fit-content;': 'h-fit',
    'min-height: 100%;': 'min-h-full',
    'min-height: 100vh;': 'min-h-screen',

    // ── Typography ───────────────────────────────────────────────────────────
    'font-weight: 100;': 'font-thin',
    'font-weight: 200;': 'font-extralight',
    'font-weight: 300;': 'font-light',
    'font-weight: 400;': 'font-normal',
    'font-weight: 500;': 'font-medium',
    'font-weight: 600;': 'font-semibold',
    'font-weight: 700;': 'font-bold',
    'font-weight: bold;': 'font-bold',
    'font-weight: 800;': 'font-extrabold',
    'font-weight: 900;': 'font-black',
    'font-style: italic;': 'italic',
    'font-style: normal;': 'not-italic',
    'text-align: left;': 'text-left',
    'text-align: center;': 'text-center',
    'text-align: right;': 'text-right',
    'text-align: justify;': 'text-justify',
    'text-decoration-line: underline;': 'underline',
    'text-decoration-line: line-through;': 'line-through',
    'text-decoration-line: none;': 'no-underline',
    'text-transform: uppercase;': 'uppercase',
    'text-transform: lowercase;': 'lowercase',
    'text-transform: capitalize;': 'capitalize',
    'text-transform: none;': 'normal-case',
    'font-size: 0.75rem;': 'text-xs',
    'font-size: 0.875rem;': 'text-sm',
    'font-size: 1rem;': 'text-base',
    'font-size: 1.125rem;': 'text-lg',
    'font-size: 1.25rem;': 'text-xl',
    'font-size: 1.5rem;': 'text-2xl',
    'font-size: 1.875rem;': 'text-3xl',
    'font-size: 2.25rem;': 'text-4xl',
    'font-size: 3rem;': 'text-5xl',
    'line-height: 1;': 'leading-none',
    'line-height: 1.25;': 'leading-tight',
    'line-height: 1.5;': 'leading-normal',
    'line-height: 1.625;': 'leading-relaxed',
    'line-height: 2;': 'leading-loose',
    'letter-spacing: -0.05em;': 'tracking-tighter',
    'letter-spacing: -0.025em;': 'tracking-tight',
    'letter-spacing: 0;': 'tracking-normal',
    'letter-spacing: 0.025em;': 'tracking-wide',
    'letter-spacing: 0.05em;': 'tracking-wider',
    'letter-spacing: 0.1em;': 'tracking-widest',
    'white-space: nowrap;': 'whitespace-nowrap',
    'white-space: pre;': 'whitespace-pre',
    'white-space: normal;': 'whitespace-normal',
    'word-break: break-all;': 'break-all',
    'overflow-wrap: break-word;': 'break-words',

    // ── Borders ──────────────────────────────────────────────────────────────
    'border-radius: 0;': 'rounded-none',
    'border-radius: 0.125rem;': 'rounded-sm',
    'border-radius: 0.25rem;': 'rounded',
    'border-radius: 0.375rem;': 'rounded-md',
    'border-radius: 0.5rem;': 'rounded-lg',
    'border-radius: 0.75rem;': 'rounded-xl',
    'border-radius: 1rem;': 'rounded-2xl',
    'border-radius: 1.5rem;': 'rounded-3xl',
    'border-radius: 9999px;': 'rounded-full',
    'border-width: 0;': 'border-0',
    'border-width: 1px;': 'border',
    'border-width: 2px;': 'border-2',
    'border-width: 4px;': 'border-4',
    'border-width: 8px;': 'border-8',
    'border-style: solid;': 'border-solid',
    'border-style: dashed;': 'border-dashed',
    'border-style: dotted;': 'border-dotted',
    'border-style: none;': 'border-none',

    // ── Background & Effects ─────────────────────────────────────────────────
    'background-color: transparent;': 'bg-transparent',
    'background-color: currentColor;': 'bg-current',
    'opacity: 0;': 'opacity-0',
    'opacity: 0.25;': 'opacity-25',
    'opacity: 0.5;': 'opacity-50',
    'opacity: 0.75;': 'opacity-75',
    'opacity: 1;': 'opacity-100',

    // ── Positioning ──────────────────────────────────────────────────────────
    'position: static;': 'static',
    'position: relative;': 'relative',
    'position: absolute;': 'absolute',
    'position: fixed;': 'fixed',
    'position: sticky;': 'sticky',
    'top: 0;': 'top-0',
    'right: 0;': 'right-0',
    'bottom: 0;': 'bottom-0',
    'left: 0;': 'left-0',
    'inset: 0;': 'inset-0',
    'z-index: 0;': 'z-0',
    'z-index: 10;': 'z-10',
    'z-index: 20;': 'z-20',
    'z-index: 30;': 'z-30',
    'z-index: 40;': 'z-40',
    'z-index: 50;': 'z-50',
    'z-index: auto;': 'z-auto',

    // ── Overflow ──────────────────────────────────────────────────────────────
    'overflow: auto;': 'overflow-auto',
    'overflow: hidden;': 'overflow-hidden',
    'overflow: visible;': 'overflow-visible',
    'overflow: scroll;': 'overflow-scroll',
    'overflow-x: auto;': 'overflow-x-auto',
    'overflow-y: auto;': 'overflow-y-auto',
    'overflow-x: hidden;': 'overflow-x-hidden',
    'overflow-y: hidden;': 'overflow-y-hidden',

    // ── Cursor & Interaction ─────────────────────────────────────────────────
    'cursor: pointer;': 'cursor-pointer',
    'cursor: default;': 'cursor-default',
    'cursor: not-allowed;': 'cursor-not-allowed',
    'cursor: wait;': 'cursor-wait',
    'cursor: grab;': 'cursor-grab',
    'pointer-events: none;': 'pointer-events-none',
    'pointer-events: auto;': 'pointer-events-auto',
    'user-select: none;': 'select-none',
    'user-select: text;': 'select-text',
    'user-select: all;': 'select-all',

    // ── Box Model ────────────────────────────────────────────────────────────
    'box-sizing: border-box;': 'box-border',
    'box-sizing: content-box;': 'box-content',

    // ── Transitions ──────────────────────────────────────────────────────────
    'transition-property: all;': 'transition-all',
    'transition-property: none;': 'transition-none',
    'transition-duration: 150ms;': 'duration-150',
    'transition-duration: 200ms;': 'duration-200',
    'transition-duration: 300ms;': 'duration-300',
    'transition-duration: 500ms;': 'duration-500',
    'transition-timing-function: ease-in-out;': 'ease-in-out',
    'transition-timing-function: ease-in;': 'ease-in',
    'transition-timing-function: ease-out;': 'ease-out',
    'transition-timing-function: linear;': 'ease-linear',

    // ── Object Fit ───────────────────────────────────────────────────────────
    'object-fit: contain;': 'object-contain',
    'object-fit: cover;': 'object-cover',
    'object-fit: fill;': 'object-fill',
    'object-fit: none;': 'object-none',
    'object-fit: scale-down;': 'object-scale-down',

    // ── Aspect Ratio ─────────────────────────────────────────────────────────
    'aspect-ratio: auto;': 'aspect-auto',
    'aspect-ratio: 1 / 1;': 'aspect-square',
    'aspect-ratio: 16 / 9;': 'aspect-video',
};

import postcss from 'postcss';

/**
 * Split a CSS value list by top-level whitespace while respecting parentheses and quotes.
 * Prevents calc(), min(), max(), clamp(), var(..., fallback), and quoted strings from fracturing.
 * @param {string} value
 * @returns {string[]}
 */
export function splitTopLevelCssValues(value) {
    const parts = [];
    let current = '';
    let parenDepth = 0;
    let quote = null;

    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (quote) {
            current += ch;
            if (ch === '\\' && i + 1 < value.length) {
                current += value[++i];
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
        if (parenDepth === 0 && /\s/.test(ch)) {
            if (current.length > 0) {
                parts.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }
    if (current.length > 0) {
        parts.push(current);
    }
    return parts;
}

const BOX_SIDES = ['top', 'right', 'bottom', 'left'];
const SHORTHAND_LONGHAND_MAP = {
    padding: BOX_SIDES.map((s) => `padding-${s}`),
    margin: BOX_SIDES.map((s) => `margin-${s}`),
    inset: BOX_SIDES,
    overflow: ['overflow-x', 'overflow-y'],
    flex: ['flex-grow', 'flex-shrink', 'flex-basis'],
};
const LONGHAND_TO_SHORTHAND = {};
for (const [shorthand, longhands] of Object.entries(SHORTHAND_LONGHAND_MAP)) {
    for (const lh of longhands) {
        LONGHAND_TO_SHORTHAND[lh] = shorthand;
    }
}

const PROGRESSIVE_CSS_RE =
    /(?:^|[^a-zA-Z0-9_-])(?:(?:color|oklch|oklab|lab|lch|color-mix|light-dark|anchor|env)\s*\(|[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:dvh|svh|lvh|dvw|svw|lvw|dvmin|dvmax|svmin|svmax|lvmin|lvmax|cqi|cqb|cqw|cqh|cqmin|cqmax|vi|vb|dvi|dvb|svi|svb|lvi|lvb)\b)/i;

function stripQuotedAndCustomPropTokens(rawValue) {
    let out = '';
    let quote = null;
    const len = rawValue.length;

    for (let i = 0; i < len; i++) {
        const ch = rawValue[i];
        if (quote) {
            if (ch === '\\' && i + 1 < len) {
                i++;
                continue;
            }
            if (ch === quote) {
                quote = null;
                out += ' ';
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            out += ' ';
            continue;
        }
        if (ch === '\\') {
            if (i + 1 < len) {
                const next = rawValue[i + 1];
                if (next === '\n' || next === '\r' || next === '\f') {
                    out += '_';
                    continue;
                }
                let decoded = '';
                if (/[0-9a-fA-F]/.test(next)) {
                    let hexEnd = i + 2;
                    while (hexEnd < len && hexEnd - (i + 1) < 6 && /[0-9a-fA-F]/.test(rawValue[hexEnd])) {
                        hexEnd++;
                    }
                    const cp = parseInt(rawValue.slice(i + 1, hexEnd), 16);
                    if (cp > 0 && cp <= 0x10ffff) {
                        decoded = String.fromCodePoint(cp);
                    }
                    if (hexEnd < len && rawValue[hexEnd] === '\r' && rawValue[hexEnd + 1] === '\n') {
                        hexEnd += 2;
                    } else if (hexEnd < len && /[ \t\n\r\f]/.test(rawValue[hexEnd])) {
                        hexEnd++;
                    }
                    i = hexEnd - 1;
                } else {
                    decoded = next;
                    i++;
                }
                out += /^[A-Za-z]$/.test(decoded) ? decoded : '_';
            } else {
                out += '_';
            }
            continue;
        }
        if (
            ch === '-' &&
            i + 1 < len &&
            rawValue[i + 1] === '-' &&
            (i === 0 || /[^A-Za-z0-9_-]/.test(rawValue[i - 1]))
        ) {
            let j = i + 2;
            while (j < len) {
                const c = rawValue[j];
                if (c === '\\' && j + 1 < len) {
                    const next = rawValue[j + 1];
                    if (/[0-9a-fA-F]/.test(next)) {
                        let hexEnd = j + 2;
                        while (hexEnd < len && hexEnd - (j + 1) < 6 && /[0-9a-fA-F]/.test(rawValue[hexEnd])) {
                            hexEnd++;
                        }
                        if (hexEnd < len && rawValue[hexEnd] === '\r' && rawValue[hexEnd + 1] === '\n') {
                            hexEnd += 2;
                        } else if (hexEnd < len && /[ \t\n\r\f]/.test(rawValue[hexEnd])) {
                            hexEnd++;
                        }
                        j = hexEnd;
                        continue;
                    }
                    j += 2;
                    continue;
                }
                if (/[A-Za-z0-9_-]/.test(c) || c.charCodeAt(0) >= 0x80) {
                    j++;
                    continue;
                }
                break;
            }
            out += ' ';
            i = j - 1;
            continue;
        }
        out += ch;
    }

    return out;
}

function isProgressiveCssValue(rawValue) {
    return PROGRESSIVE_CSS_RE.test(stripQuotedAndCustomPropTokens(String(rawValue || '')));
}

function hasTopLevelVar(parts) {
    return parts.some((part) => /(?:^|[^a-zA-Z0-9_-])var\s*\(/i.test(part));
}

/**
 * Expands CSS shorthand properties (margin, padding, inset, overflow) into their directional/axis components.
 * Shorthands containing `var(...)`, progressive values, and `flex` shorthands are kept unexpanded to preserve runtime semantics.
 * @param {string} property
 * @param {string} rawValue
 * @returns {{ expanded: Array<{property: string, rawValue: string, lookupValue: string}>, fromShorthand: string | null, unexpandedShorthand: boolean }}
 */
function expandShorthand(property, rawValue) {
    const normalizedLookup = rawValue.trim().replace(/\s+/g, ' ');

    if (property === 'flex') {
        return {
            expanded: [{ property, rawValue, lookupValue: normalizedLookup }],
            fromShorthand: null,
            unexpandedShorthand: true,
        };
    }

    if (property === 'margin' || property === 'padding' || property === 'inset') {
        const parts = splitTopLevelCssValues(rawValue.trim());
        if (hasTopLevelVar(parts) || isProgressiveCssValue(rawValue)) {
            return {
                expanded: [{ property, rawValue, lookupValue: normalizedLookup }],
                fromShorthand: null,
                unexpandedShorthand: true,
            };
        }
        if (parts.length < 1 || parts.length > 4) {
            return {
                expanded: [{ property, rawValue, lookupValue: normalizedLookup }],
                fromShorthand: null,
                unexpandedShorthand: false,
            };
        }
        let t, r, b, l;
        if (parts.length === 1) {
            t = r = b = l = parts[0];
        } else if (parts.length === 2) {
            t = b = parts[0];
            r = l = parts[1];
        } else if (parts.length === 3) {
            t = parts[0];
            r = l = parts[1];
            b = parts[2];
        } else {
            t = parts[0];
            r = parts[1];
            b = parts[2];
            l = parts[3];
        }
        const prefix = property === 'inset' ? '' : `${property}-`;
        const values = [t, r, b, l];
        return {
            expanded: BOX_SIDES.map((side, idx) => ({
                property: `${prefix}${side}`,
                rawValue: values[idx],
                lookupValue: values[idx].trim().replace(/\s+/g, ' '),
            })),
            fromShorthand: property,
            unexpandedShorthand: false,
        };
    }

    if (property === 'overflow') {
        const parts = splitTopLevelCssValues(rawValue.trim());
        if (hasTopLevelVar(parts) || isProgressiveCssValue(rawValue)) {
            return {
                expanded: [{ property, rawValue, lookupValue: normalizedLookup }],
                fromShorthand: null,
                unexpandedShorthand: true,
            };
        }
        if (parts.length === 1 || parts.length === 2) {
            const x = parts[0];
            const y = parts.length === 2 ? parts[1] : parts[0];
            return {
                expanded: [
                    { property: 'overflow-x', rawValue: x, lookupValue: x.trim().replace(/\s+/g, ' ') },
                    { property: 'overflow-y', rawValue: y, lookupValue: y.trim().replace(/\s+/g, ' ') },
                ],
                fromShorthand: 'overflow',
                unexpandedShorthand: false,
            };
        }
        return {
            expanded: [{ property, rawValue, lookupValue: normalizedLookup }],
            fromShorthand: null,
            unexpandedShorthand: false,
        };
    }

    return {
        expanded: [{ property, rawValue, lookupValue: normalizedLookup }],
        fromShorthand: null,
        unexpandedShorthand: false,
    };
}

const MAX_CSS_INPUT_CHARS = 100_000;
const tailwindLowerMap = Object.fromEntries(
    Object.entries(tailwindMap).map(([k, v]) => [k.toLowerCase(), v])
);

function lookupTailwindClass(property, lookupValue) {
    if (property.startsWith('--')) return undefined;
    const decString = `${property}: ${lookupValue};`;
    if (Object.hasOwn(tailwindMap, decString)) {
        return tailwindMap[decString];
    }
    const lowerDecString = decString.toLowerCase();
    if (Object.hasOwn(tailwindLowerMap, lowerDecString)) {
        return tailwindLowerMap[lowerDecString];
    }
    return undefined;
}

function formatUnmappedDecl(property, rawValue, important) {
    if (property.startsWith('--') && rawValue.trim().length === 0) {
        const suffix = important ? (rawValue.endsWith(' ') ? '!important' : ' !important') : '';
        return `${property}:${rawValue}${suffix};`;
    }
    const suffix = important ? ' !important' : '';
    return `${property}: ${rawValue}${suffix};`;
}

/**
 * Translate CSS declarations to Tailwind utility classes.
 * @param {string} cssString - Raw CSS declarations (e.g. 'display: flex; padding: 1rem;')
 * @returns {{ tailwind_classes: string, unmapped_css: string[] }}
 */
export function cssToTailwind(cssString) {
    if (typeof cssString !== 'string' || cssString.trim().length === 0) {
        return { tailwind_classes: '', unmapped_css: [] };
    }

    if (cssString.length > MAX_CSS_INPUT_CHARS) {
        throw new Error(`CSS input exceeds maximum allowed length of ${MAX_CSS_INPUT_CHARS} characters`);
    }

    const declarations = [];
    const preservedNodes = [];
    let sourceOrder = 0;

    try {
        const root = postcss.parse(`* { ${cssString} }`);
        if (root.nodes.length !== 1 || root.first.type !== 'rule') {
            return { tailwind_classes: '', unmapped_css: [cssString.trim()] };
        }

        const children = root.first.nodes || [];

        const collectDecl = (decl) => {
            const rawProp = String(decl.prop || '').trim();
            if (!rawProp) return;
            const isCustomProp = rawProp.startsWith('--');
            const prop = isCustomProp ? rawProp : rawProp.toLowerCase();
            const rawVal = typeof decl.value === 'string' ? decl.value : '';
            const important = Boolean(decl.important);
            if (!isCustomProp && rawVal.trim().length === 0) return;
            declarations.push({ property: prop, rawValue: rawVal, important, sourceOrder: sourceOrder++ });
        };

        for (const node of children) {
            if (node.type === 'decl') {
                collectDecl(node);
            } else if (node.type === 'rule') {
                preservedNodes.push({
                    css: node.toString().trim(),
                    lastOrder: sourceOrder++,
                    subOrder: 0,
                });
            } else if (node.type === 'atrule') {
                let text = node.toString().trim();
                if (!node.nodes && !text.endsWith(';')) {
                    text += ';';
                }
                preservedNodes.push({
                    css: text,
                    lastOrder: sourceOrder++,
                    subOrder: 0,
                });
            }
        }
    } catch {
        return { tailwind_classes: '', unmapped_css: [cssString] };
    }

    // Resolve CSS cascade precedence per atomic property (including shorthand <-> longhand, !important, and progressive fallbacks).
    const winning = new Map();
    const familyDecls = new Map();
    const progressiveFamilies = new Set();

    const getFamilyList = (family) => {
        let list = familyDecls.get(family);
        if (!list) {
            list = [];
            familyDecls.set(family, list);
        }
        return list;
    };

    const isBlockedByImportantFamily = (family, decImportant) => {
        if (decImportant) return false;
        const existingShorthand = winning.get(family);
        if (existingShorthand && existingShorthand.important && !isProgressiveCssValue(existingShorthand.rawValue)) {
            return true;
        }
        const longhands = SHORTHAND_LONGHAND_MAP[family] || [];
        return longhands.length > 0 && longhands.every((lh) => {
            const entry = winning.get(lh);
            return Boolean(entry && entry.important && !isProgressiveCssValue(entry.rawValue));
        });
    };

    const clearFamilyFromWinning = (family) => {
        winning.delete(family);
        for (const lh of SHORTHAND_LONGHAND_MAP[family] || []) {
            winning.delete(lh);
        }
    };

    const upsertWinning = (item, decImportant, declOrder, subOrder, fromShorthand, unexpandedShorthand) => {
        const existing = winning.get(item.property);
        const itemIsProgressive = isProgressiveCssValue(item.rawValue);

        if (existing && existing.important && !decImportant) {
            // Preserve a non-important declaration after a progressive !important declaration
            // so browsers rejecting the progressive value still fall back cleanly.
            if (isProgressiveCssValue(existing.rawValue)) {
                existing.fallbacks = [
                    ...(existing.fallbacks || []),
                    {
                        property: item.property,
                        rawValue: item.rawValue,
                        important: decImportant,
                        lastOrder: declOrder,
                        subOrder,
                    },
                ];
            }
            return;
        }

        let fallbacks = [];
        if (existing && itemIsProgressive) {
            fallbacks = [
                ...(existing.fallbacks || []),
                {
                    property: existing.property,
                    rawValue: existing.rawValue,
                    important: existing.important,
                    lastOrder: existing.lastOrder,
                    subOrder: existing.subOrder,
                },
            ];
        }

        winning.set(item.property, {
            property: item.property,
            rawValue: item.rawValue,
            lookupValue: item.lookupValue,
            important: decImportant,
            order: existing ? existing.order : declOrder,
            lastOrder: declOrder,
            subOrder,
            fromShorthand,
            unexpandedShorthand,
            fallbacks,
        });
    };

    for (const dec of declarations) {
        const declOrder = dec.sourceOrder;
        const decIsProgressive = isProgressiveCssValue(dec.rawValue);
        const isShorthandProp = Object.hasOwn(SHORTHAND_LONGHAND_MAP, dec.property);
        const family = isShorthandProp ? dec.property : (LONGHAND_TO_SHORTHAND[dec.property] || null);

        if (family && progressiveFamilies.has(family)) {
            const list = getFamilyList(family);
            if (isShorthandProp && !decIsProgressive) {
                const hasBlockingImportant = !dec.important && list.some((entry) => entry.important);
                if (!hasBlockingImportant) {
                    progressiveFamilies.delete(family);
                    familyDecls.set(family, []);
                    clearFamilyFromWinning(family);
                    // Fall through to process this overriding non-progressive shorthand normally.
                } else {
                    list.push(dec);
                    continue;
                }
            } else {
                list.push(dec);
                continue;
            }
        }

        if (isShorthandProp && decIsProgressive) {
            if (isBlockedByImportantFamily(dec.property, dec.important)) {
                continue;
            }
            progressiveFamilies.add(dec.property);
            const list = getFamilyList(dec.property);
            list.push(dec);
            clearFamilyFromWinning(dec.property);
            continue;
        }

        const { expanded, fromShorthand, unexpandedShorthand } = expandShorthand(dec.property, dec.rawValue);

        if (unexpandedShorthand) {
            const existingShorthand = winning.get(dec.property);
            if (existingShorthand && existingShorthand.important && !dec.important) {
                continue;
            }
            const familyLonghands = SHORTHAND_LONGHAND_MAP[dec.property] || [];
            for (const lh of familyLonghands) {
                const existingLh = winning.get(lh);
                if (existingLh && (!existingLh.important || dec.important)) {
                    winning.delete(lh);
                }
            }
            upsertWinning(expanded[0], dec.important, declOrder, 0, null, true);
            if (family) {
                const kept = getFamilyList(family).filter((entry) => entry.important && !dec.important);
                kept.push(dec);
                familyDecls.set(family, kept);
            }
            continue;
        }

        if (fromShorthand && winning.has(fromShorthand)) {
            const existingShorthand = winning.get(fromShorthand);
            if (existingShorthand.important && !dec.important) {
                continue;
            }
            winning.delete(fromShorthand);
        }

        const parentShorthand = !fromShorthand ? LONGHAND_TO_SHORTHAND[dec.property] : null;
        if (parentShorthand && winning.has(parentShorthand)) {
            const existingShorthand = winning.get(parentShorthand);
            if (existingShorthand.important && !dec.important) {
                continue;
            }
        }

        const existingLonghand = !fromShorthand ? winning.get(dec.property) : null;
        const wasBlockedLonghand = Boolean(
            existingLonghand &&
            existingLonghand.important &&
            !dec.important &&
            !isProgressiveCssValue(existingLonghand.rawValue)
        );

        for (let idx = 0; idx < expanded.length; idx++) {
            upsertWinning(expanded[idx], dec.important, declOrder, idx, fromShorthand, false);
        }

        if (family) {
            if (fromShorthand) {
                const kept = getFamilyList(family).filter((entry) => entry.important && !dec.important);
                if (!isBlockedByImportantFamily(family, dec.important) || dec.important) {
                    kept.push(dec);
                }
                familyDecls.set(family, kept);
            } else if (!wasBlockedLonghand) {
                const currentList = getFamilyList(family);
                const nextList = decIsProgressive
                    ? [...currentList, dec]
                    : [
                        ...currentList.filter(
                            (entry) => entry.property !== dec.property || (entry.important && !dec.important)
                        ),
                        dec,
                    ];
                familyDecls.set(family, nextList);
            }
        }
    }

    // Detect active unexpanded shorthand <-> longhand conflicts and force both into ordered unmapped_css.
    const forceUnmappedProps = new Set();
    for (const [shorthand, longhands] of Object.entries(SHORTHAND_LONGHAND_MAP)) {
        if (!winning.has(shorthand)) continue;
        const survivingLonghands = longhands.filter((lh) => winning.has(lh));
        if (survivingLonghands.length > 0) {
            forceUnmappedProps.add(shorthand);
            for (const lh of survivingLonghands) {
                forceUnmappedProps.add(lh);
            }
        }
    }

    // Reconstruct emitted items in deterministic order, collapsing equal shorthand families when clean.
    const emitted = [];
    const consumedProps = new Set();

    const tryCollapseFamily = (family, sideProps) => {
        if (winning.has(family)) return null;
        if (!sideProps.every((p) => winning.has(p) && !consumedProps.has(p) && !forceUnmappedProps.has(p))) {
            return null;
        }
        const entries = sideProps.map((p) => winning.get(p));
        if (entries.some((e) => e.fallbacks && e.fallbacks.length > 0)) {
            return null;
        }
        const first = entries[0];
        const allEqual = entries.every(
            (e) =>
                e.lookupValue.toLowerCase() === first.lookupValue.toLowerCase() &&
                e.rawValue === first.rawValue &&
                e.important === first.important
        );
        if (!allEqual) return null;

        // Collapse to shorthand if the shorthand maps in Tailwind OR all sides originated from that shorthand
        const shorthandClass = lookupTailwindClass(family, first.lookupValue);
        const allFromFamily = entries.every((e) => e.fromShorthand === family);
        if (!shorthandClass && !allFromFamily) return null;

        for (const p of sideProps) consumedProps.add(p);
        const minOrder = Math.min(...entries.map((e) => e.order));
        const maxLastOrder = Math.max(...entries.map((e) => e.lastOrder));
        return {
            property: family,
            rawValue: first.rawValue,
            lookupValue: first.lookupValue,
            important: first.important,
            order: minOrder,
            lastOrder: maxLastOrder,
            subOrder: 0,
            fallbacks: [],
        };
    };

    const shorthandFamilies = [
        { family: 'padding', sides: SHORTHAND_LONGHAND_MAP.padding },
        { family: 'margin', sides: SHORTHAND_LONGHAND_MAP.margin },
        { family: 'inset', sides: SHORTHAND_LONGHAND_MAP.inset },
        { family: 'overflow', sides: SHORTHAND_LONGHAND_MAP.overflow },
    ];

    for (const { family, sides } of shorthandFamilies) {
        const collapsed = tryCollapseFamily(family, sides);
        if (collapsed) {
            emitted.push(collapsed);
        }
    }

    for (const [prop, entry] of winning.entries()) {
        if (consumedProps.has(prop)) continue;
        emitted.push(entry);
    }

    emitted.sort((a, b) => (a.order - b.order) || (a.subOrder - b.subOrder));

    const classes = [];
    const unmappedDecls = [];
    const uniqueClasses = new Set();

    for (const item of emitted) {
        const hasFallbackChain = Boolean(item.fallbacks && item.fallbacks.length > 0);
        const forcedUnmapped = forceUnmappedProps.has(item.property) || hasFallbackChain;
        const matchedClass = forcedUnmapped ? undefined : lookupTailwindClass(item.property, item.lookupValue);
        if (matchedClass) {
            if (!uniqueClasses.has(matchedClass)) {
                classes.push(matchedClass);
                uniqueClasses.add(matchedClass);
            }
        } else {
            for (const fb of item.fallbacks || []) {
                unmappedDecls.push({
                    css: formatUnmappedDecl(fb.property, fb.rawValue, fb.important),
                    lastOrder: fb.lastOrder,
                    subOrder: fb.subOrder,
                });
            }
            unmappedDecls.push({
                css: formatUnmappedDecl(item.property, item.rawValue, item.important),
                lastOrder: item.lastOrder,
                subOrder: item.subOrder,
            });
        }
    }

    for (const family of progressiveFamilies) {
        for (const dec of familyDecls.get(family) || []) {
            unmappedDecls.push({
                css: formatUnmappedDecl(dec.property, dec.rawValue, dec.important),
                lastOrder: dec.sourceOrder,
                subOrder: 0,
            });
        }
    }

    const combinedUnmapped = [...unmappedDecls, ...preservedNodes];
    combinedUnmapped.sort((a, b) => (a.lastOrder - b.lastOrder) || (a.subOrder - b.subOrder));

    return {
        tailwind_classes: classes.join(' '),
        unmapped_css: combinedUnmapped.map((d) => d.css),
    };
}
