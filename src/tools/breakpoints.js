/**
 * @module breakpoints
 * Deterministic generation of responsive media queries.
 */

const DEFAULT_BREAKPOINTS = {
    sm: '640px',
    md: '768px',
    lg: '1024px',
    xl: '1280px',
    '2xl': '1536px'
};

const VALID_LENGTH_RE = /^(?:0|(\d+(?:\.\d+)?)(px|rem|em|cm|mm|in|pt|pc))$/i;
const CONTROL_CHAR_RE = /[\r\n\0\x00-\x1f\x7f]/;

const UNIT_TO_PX = {
    px: 1,
    rem: 16,
    em: 16,
    in: 96,
    cm: 96 / 2.54,
    mm: 96 / 25.4,
    pt: 96 / 72,
    pc: 16,
};

function parseLengthToPx(width, name) {
    if (typeof width !== 'string') {
        throw new Error(`Invalid width for breakpoint '${name}': expected a CSS length string.`);
    }
    const match = VALID_LENGTH_RE.exec(width);
    if (!match) {
        throw new Error(
            `Invalid width '${width}' for breakpoint '${name}': must be 0 or a non-negative CSS length (px, rem, em, cm, mm, in, pt, pc).`
        );
    }
    if (width === '0') {
        return 0;
    }
    const num = parseFloat(match[1]);
    const unit = match[2].toLowerCase();
    return num * UNIT_TO_PX[unit];
}

function validateBreakpointName(name) {
    if (typeof name !== 'string' || name.trim().length === 0) {
        throw new Error('Invalid breakpoint name: must be a non-empty string.');
    }
    if (CONTROL_CHAR_RE.test(name) || name.includes('*/')) {
        throw new Error(`Invalid breakpoint name '${name}': contains disallowed control characters or comment terminator.`);
    }
}

function escapeCssSingleQuotedString(str) {
    return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function sanitizeCssComment(str) {
    return str.replace(/\/\*/g, '/ *').replace(/\*\//g, '* /');
}

/**
 * Generate CSS media queries for responsive breakpoints.
 * Merges custom breakpoint widths with the default set (sm–2xl), validates names
 * and CSS lengths, and emits media queries sorted ascending by pixel width.
 * @param {Record<string, string>} [customBreakpoints] - Optional width overrides keyed by breakpoint name.
 * @returns {{ css: string, breakpoints: Record<string, string> }}
 */
export function generateResponsiveBreakpoints(customBreakpoints = {}) {
    if (
        customBreakpoints !== undefined &&
        (customBreakpoints === null ||
            typeof customBreakpoints !== 'object' ||
            Array.isArray(customBreakpoints))
    ) {
        throw new Error('Invalid customBreakpoints: expected a plain object mapping breakpoint names to CSS lengths.');
    }

    const merged = { ...DEFAULT_BREAKPOINTS, ...customBreakpoints };
    const validatedEntries = Object.entries(merged).map(([name, width]) => {
        validateBreakpointName(name);
        const px = parseLengthToPx(width, name);
        return { name, width, px };
    });

    validatedEntries.sort((a, b) => a.px - b.px);

    const breakpoints = {};
    let css = `/* Responsive Breakpoints */\n`;
    for (const { name, width } of validatedEntries) {
        breakpoints[name] = width;
        const safeCommentName = sanitizeCssComment(name);
        const escapedStringName = escapeCssSingleQuotedString(name);
        css += `\n/* ${safeCommentName}: ${width} */\n@media (min-width: ${width}) {\n  :root {\n    --current-breakpoint: '${escapedStringName}';\n  }\n}\n`;
    }

    return {
        css,
        breakpoints,
    };
}
