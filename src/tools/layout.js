/**
 * @module layout
 * Ollama-powered HTML → CSS layout analysis.
 */
import { chat } from '../lib/llm.js';
import { config } from '../config.js';

export const _deps = { chat };

const LAYOUT_TIMEOUT_MS = config.llm?.timeoutMs || 30_000;

const ollamaConfig = {
    provider: 'ollama',
    model: config.llm?.model || 'qwen2.5-coder:7b',
    temperature: 0.3,
    maxTokens: 1500,
    timeout: LAYOUT_TIMEOUT_MS,
};

const SYSTEM_PROMPT = `You are an expert frontend developer. Analyze the provided HTML snippet and recommend the optimal CSS layout approach (Flexbox or Grid). Return the necessary CSS to make it responsive. Be concise.`;

const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);
const NON_VISUAL_TAGS = new Set(['script', 'style', 'title']);
const TARGET_ATTR_NAME_RE = /^(?:class|id|role|data-[a-z0-9_-]+)$/i;
const GRID_KEYWORD_RE = /\b(?:grid|dashboard|gallery|cards|columns|matrix|table)\b/i;

function normalizeAttrTokens(rawVal) {
    return String(rawVal)
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ');
}

function hasGridStructuralSignals(htmlString) {
    const html = String(htmlString || '');
    const len = html.length;
    let i = 0;

    while (i < len) {
        const lt = html.indexOf('<', i);
        if (lt === -1) break;

        // Skip HTML comments: <!-- ... -->
        if (html.startsWith('<!--', lt)) {
            const endComment = html.indexOf('-->', lt + 4);
            if (endComment === -1) break;
            i = endComment + 3;
            continue;
        }

        // Skip closing tags, declarations, processing instructions, or stray '<'
        const nextCh = html[lt + 1];
        if (!nextCh || !/[a-zA-Z]/.test(nextCh)) {
            i = lt + 1;
            continue;
        }

        // Read opening tag name
        let pos = lt + 1;
        while (pos < len && /[a-zA-Z0-9:-]/.test(html[pos])) {
            pos++;
        }
        const tagName = html.slice(lt + 1, pos).toLowerCase();

        // Tag name must terminate at whitespace, '/', or '>'
        if (pos < len && !/[\s/>]/.test(html[pos])) {
            i = pos;
            continue;
        }

        const inspectAttrs = !NON_VISUAL_TAGS.has(tagName);
        let foundTagEnd = false;
        let isSelfClosing = false;
        let hasSignal = tagName === 'table';

        // Quote-aware attribute scan until unquoted '>'
        while (pos < len) {
            while (pos < len && /\s/.test(html[pos])) pos++;
            if (pos >= len) break;

            if (html[pos] === '>') {
                foundTagEnd = true;
                pos++;
                break;
            }
            if (html[pos] === '/' && html[pos + 1] === '>') {
                foundTagEnd = true;
                isSelfClosing = true;
                pos += 2;
                break;
            }
            if (html[pos] === '/') {
                pos++;
                continue;
            }

            const nameStart = pos;
            while (pos < len && !/[\s=/>"']/.test(html[pos])) pos++;
            const attrName = html.slice(nameStart, pos);
            if (attrName.length === 0) {
                pos++;
                continue;
            }

            while (pos < len && /\s/.test(html[pos])) pos++;
            let attrVal = '';
            if (pos < len && html[pos] === '=') {
                pos++;
                while (pos < len && /\s/.test(html[pos])) pos++;
                if (pos < len && (html[pos] === '"' || html[pos] === "'")) {
                    const quote = html[pos++];
                    const valStart = pos;
                    while (pos < len && html[pos] !== quote) {
                        pos++;
                    }
                    attrVal = html.slice(valStart, pos);
                    if (pos < len && html[pos] === quote) pos++;
                } else {
                    const valStart = pos;
                    while (pos < len && !/[\s>]/.test(html[pos])) pos++;
                    attrVal = html.slice(valStart, pos);
                }
            }

            if (inspectAttrs && !hasSignal && TARGET_ATTR_NAME_RE.test(attrName)) {
                const normalizedTokens = normalizeAttrTokens(attrVal);
                if (GRID_KEYWORD_RE.test(normalizedTokens)) {
                    hasSignal = true;
                }
            }
        }

        if (!foundTagEnd) {
            break;
        }
        if (hasSignal) {
            return true;
        }

        // Skip raw-text element bodies (<script>, <style>, <textarea>, <title>)
        if (RAW_TEXT_TAGS.has(tagName) && !isSelfClosing) {
            const closeRe = new RegExp(`</${tagName}(?=[\\s/>])[^>]*>`, 'i');
            const closeMatch = closeRe.exec(html.slice(pos));
            if (!closeMatch) {
                break;
            }
            i = pos + closeMatch.index + closeMatch[0].length;
            continue;
        }

        i = pos;
    }

    return false;
}

/**
 * Deterministic AST/DOM heuristic layout analyzer for offline/serverless environments.
 * @param {string} htmlString
 * @returns {string}
 */
export function buildDeterministicLayoutAnalysis(htmlString) {
    const useGrid = hasGridStructuralSignals(htmlString);
    if (useGrid) {
        return `Recommended Approach: CSS Grid (2D responsive dashboard/card layout)

.layout-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
  gap: 1.25rem;
  align-items: stretch;
}`;
    }
    return `Recommended Approach: CSS Flexbox (1D alignment and stack flow)

.layout-flex {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}`;
}

/**
 * Analyze an HTML snippet and recommend optimal CSS layout.
 * @param {string} htmlString - Raw HTML to analyze.
 * @param {{ allowDeterministicFallback?: boolean }} [options]
 * @returns {Promise<{suggestion: string, fallback?: boolean} | {error: string}>}
 */
export async function analyzeLayoutStructure(htmlString, options = {}) {
    if (typeof htmlString !== 'string' || htmlString.trim().length === 0) {
        return { error: 'HTML input must be a non-empty string.' };
    }

    try {
        const response = await _deps.chat(
            SYSTEM_PROMPT,
            `HTML:\n${htmlString}\n\nCSS Strategy:`,
            ollamaConfig
        );
        if (typeof response !== 'string' || response.trim().length === 0) {
            throw new Error('Empty response from LLM');
        }
        return { suggestion: response };
    } catch (e) {
        if (options?.allowDeterministicFallback === true) {
            return {
                suggestion: buildDeterministicLayoutAnalysis(htmlString),
                fallback: true,
            };
        }
        const reason = e?.name === 'AbortError' ? 'timeout' : (e?.message || String(e));
        return { error: `Failed to analyze layout: ${reason}` };
    }
}
