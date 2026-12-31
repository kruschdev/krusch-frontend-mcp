/**
 * @module ingest-universal-a11y
 * Seeds the krusch-frontend-mcp RAG store with Universal accessibility (WCAG/ARIA) heuristics.
 * Run: node scripts/ingest-universal-a11y.js
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedRules } from './seed-utils.js';

export const RULES = [
    {
        content: 'Modals and dialogs must trap keyboard focus. When a modal is open, pressing Tab should cycle through focusable elements inside the modal, never escaping to the background.',
        metadata: { category: 'accessibility', paradigm: 'universal', priority: 'critical' }
    },
    {
        content: 'Custom comboboxes must use the correct ARIA structure: role="combobox" on the input, aria-controls pointing to a role="listbox", and aria-activedescendant managing the active option.',
        metadata: { category: 'accessibility', paradigm: 'universal', priority: 'critical' }
    },
    {
        content: 'Avoid using color combinations that are problematic for color blindness (Deuteranomaly/Protanomaly). Never rely purely on red and green to indicate status without supporting icons or text.',
        metadata: { category: 'accessibility', paradigm: 'universal', priority: 'high' }
    },
    {
        content: 'Interactive elements should target 44x44 CSS pixels per WCAG 2.1 SC 2.5.5 (Level AAA, with standard inline, essential, equivalent, and user-agent exceptions; WCAG 2.2 SC 2.5.8 Level AA minimum is 24x24 CSS pixels), and as a practical design recommendation include at least 8px of spacing between adjacent touch targets to prevent accidental taps.',
        metadata: { category: 'accessibility', paradigm: 'universal', priority: 'high' },
        replaces: [
            'Interactive elements must not only have a 44x44 CSS pixel touch target, but there must be adequate spacing (at least 8px) between adjacent touch targets to prevent accidental taps.'
        ]
    },
    {
        content: 'Use aria-live regions (polite or assertive) to announce dynamic content changes (like toast notifications or form validation errors) to screen readers without shifting focus.',
        metadata: { category: 'accessibility', paradigm: 'universal', priority: 'high' }
    },
    {
        content: 'Accordion components must have buttons that control the expand/collapse state with aria-expanded="true/false", and the button should aria-controls the content panel ID.',
        metadata: { category: 'accessibility', paradigm: 'universal', priority: 'critical' }
    }
];

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    seedRules(RULES, 'Universal Accessibility').catch(e => {
        console.error('Seed failed:', e);
        process.exit(1);
    });
}
