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

const TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g;
const ATTR_RE = /\b(?:class|id|role|data-[a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const GRID_KEYWORD_RE = /\b(?:grid|dashboard|gallery|cards|columns|matrix|table)\b/i;

function hasGridStructuralSignals(htmlString) {
    const withoutComments = String(htmlString || '').replace(/<!--[\s\S]*?-->/g, '');
    TAG_RE.lastIndex = 0;
    let tagMatch;
    while ((tagMatch = TAG_RE.exec(withoutComments)) !== null) {
        const tagName = tagMatch[1].toLowerCase();
        if (tagName === 'table') {
            return true;
        }
        const attrs = tagMatch[2] || '';
        ATTR_RE.lastIndex = 0;
        let attrMatch;
        while ((attrMatch = ATTR_RE.exec(attrs)) !== null) {
            const rawVal = attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '';
            const normalizedTokens = rawVal
                .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
                .replace(/[_-]+/g, ' ');
            if (GRID_KEYWORD_RE.test(normalizedTokens)) {
                return true;
            }
        }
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

