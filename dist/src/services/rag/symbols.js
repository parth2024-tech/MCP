"use strict";
/**
 * Shared identifier extraction & decomposition used identically at index time
 * (rag_chunks.symbol_tokens) and query time (FTS5 sanitizer + ConfidenceGate).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.canonicalizeIdentifier = canonicalizeIdentifier;
exports.extractSymbolTokens = extractSymbolTokens;
exports.extractQueryIdentifiers = extractQueryIdentifiers;
exports.tokenizeProseForFts = tokenizeProseForFts;
function canonicalizeIdentifier(identifier) {
    return identifier.toLowerCase().replace(/[_-]+/g, '');
}
const QUESTION_STOPWORDS = new Set([
    'what', 'which', 'where', 'when', 'who', 'why', 'how',
    'does', 'do', 'did', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'the', 'a', 'an', 'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from',
    'this', 'that', 'these', 'those', 'and', 'or', 'not', 'as', 'it', 'its',
    'have', 'has', 'had', 'can', 'could', 'would', 'should', 'will', 'may', 'might',
    'into', 'onto', 'upon', 'about', 'using', 'use', 'used',
]);
const RUNTIME_DOT_NAMES = new Set([
    'node.js', 'next.js', 'react.js', 'vue.js', 'nuxt.js', 'three.js', 'express.js', 'nest.js',
]);
const SENTENCE_PROPER_IGNORE = new Set([
    'What', 'Which', 'Where', 'When', 'Who', 'Why', 'How',
    'Does', 'Do', 'Did', 'Is', 'Are', 'Was', 'Were', 'Can', 'Could', 'Would', 'Should',
    'The', 'This', 'That', 'These', 'Those', 'See', 'For', 'In', 'On', 'At', 'By',
    'Fix', 'Refactor', 'Update', 'Debug', 'Resolve', 'Verify', 'Check', 'Ensure', 'Implement', 'Patch', 'Add', 'Remove',
    'Error', 'Cannot', 'Property', 'Type', 'Module', 'Found', 'Process', 'Failed', 'Expected', 'Received',
    'Node', 'Linux', 'Arch', 'Streamable', 'Model', 'Context', 'Protocol', 'Browser',
    'Actions', 'GitHub', 'Request', 'Response', 'Phase', 'Tier', 'Server', 'Client',
]);
const PROSE_HYPHEN_MODIFIERS = new Set([
    'two', 'three', 'one', 'first', 'second', 'multi', 'single', 'full', 'high', 'low',
    'non', 'pre', 'post', 'sub', 'per', 'self', 'end', 'real', 'long', 'short',
    'in', 'on', 'by', 'to', 'then', 'and', 'or', 'only', 'based', 'level', 'hop',
    'driven', 'side', 'pass', 'safe', 'ready', 'grade', 'time', 'built',
]);
/**
 * Extracts and decomposes camelCase, PascalCase, snake_case, and kebab-case
 * identifiers so SQLite FTS5 unicode61 indexes/matches every sub-token alongside the identifier.
 */
function extractSymbolTokens(text) {
    const out = new Set();
    const matches = text.match(/[A-Za-z_][A-Za-z0-9_]{2,}|[a-z0-9]+(?:-[a-z0-9]+)+/g);
    if (!matches)
        return '';
    for (const raw of matches) {
        const lower = raw.toLowerCase();
        if (!QUESTION_STOPWORDS.has(lower)) {
            out.add(lower);
        }
        const split = raw
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .replace(/[_-]+/g, ' ')
            .toLowerCase()
            .split(/\s+/)
            .filter((t) => t.length >= 2 && !QUESTION_STOPWORDS.has(t));
        for (const part of split) {
            out.add(part);
        }
        if (out.size >= 160)
            break;
    }
    return Array.from(out).join(' ');
}
/**
 * Extracts high-signal technical identifiers (paths, SCREAMING_SNAKE constants,
 * CamelCase/camelCase symbols, kebab-case names, proper technology nouns) from a query.
 */
function extractQueryIdentifiers(query) {
    const filePaths = new Set();
    const envOrConstants = new Set();
    const codeSymbols = new Set();
    const kebabTokens = new Set();
    const properNouns = new Set();
    const pathRe = /(?:^|[\s(`'"])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+(?:\.[A-Za-z0-9]+)?|\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|md|mdx|py|sh|json|sql|yml|yaml|toml|proto|db)\b)/g;
    let m;
    while ((m = pathRe.exec(query)) !== null) {
        const cleaned = m[1].replace(/[`'"),.;:?!]+$/, '').replace(/^\.\//, '');
        if (cleaned.length >= 3 &&
            !/^v?\d+\.\d+/i.test(cleaned) &&
            !RUNTIME_DOT_NAMES.has(cleaned.toLowerCase()) &&
            !cleaned.includes('@') // external package/GitHub Action refs like actions/checkout@v4 or @babel/traverse
        ) {
            filePaths.add(cleaned);
        }
    }
    const constRe = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
    while ((m = constRe.exec(query)) !== null) {
        envOrConstants.add(m[0]);
    }
    // Multi-word PascalCase or camelCase identifiers (e.g. AuthMiddleware, generateProjectPrompt, QdrantHybridIndex)
    const symRe = /\b(?:[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z0-9]+[A-Za-z0-9]*)\b/g;
    while ((m = symRe.exec(query)) !== null) {
        codeSymbols.add(m[0]);
    }
    const kebabRe = /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g;
    while ((m = kebabRe.exec(query)) !== null) {
        const tok = m[0];
        if (QUESTION_STOPWORDS.has(tok))
            continue;
        const parts = tok.split('-');
        // Skip English prose compound modifiers ("two-pass", "skeleton-then-refine", "per-1m-token")
        if (parts.some((p) => PROSE_HYPHEN_MODIFIERS.has(p)))
            continue;
        kebabTokens.add(tok);
    }
    // Single-word Capitalized product/technology nouns plus short alphanumeric runtime acronyms (e.g. S3, V8)
    const properRe = /\b([A-Z][a-zA-Z0-9]{2,}|[A-Z][0-9]+[A-Z0-9]*)\b/g;
    while ((m = properRe.exec(query)) !== null) {
        const tok = m[1];
        if (SENTENCE_PROPER_IGNORE.has(tok))
            continue;
        if (codeSymbols.has(tok) || envOrConstants.has(tok))
            continue;
        properNouns.add(tok);
    }
    const all = Array.from(new Set([...filePaths, ...envOrConstants, ...codeSymbols, ...kebabTokens]));
    return {
        filePaths: Array.from(filePaths),
        envOrConstants: Array.from(envOrConstants),
        codeSymbols: Array.from(codeSymbols),
        kebabTokens: Array.from(kebabTokens),
        properNouns: Array.from(properNouns),
        all,
    };
}
function tokenizeProseForFts(rawQuery) {
    const tokens = [];
    const seen = new Set();
    const symExpanded = extractSymbolTokens(rawQuery);
    for (const tok of symExpanded.split(/\s+/)) {
        if (tok.length >= 2 && !seen.has(tok) && !QUESTION_STOPWORDS.has(tok)) {
            seen.add(tok);
            tokens.push(tok);
        }
    }
    const rawWords = rawQuery
        .toLowerCase()
        .split(/[^a-z0-9_]+/i)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !QUESTION_STOPWORDS.has(t));
    for (const w of rawWords) {
        if (!seen.has(w)) {
            seen.add(w);
            tokens.push(w);
        }
        if (w.includes('_')) {
            for (const sub of w.split('_')) {
                if (sub.length >= 2 && !seen.has(sub) && !QUESTION_STOPWORDS.has(sub)) {
                    seen.add(sub);
                    tokens.push(sub);
                }
            }
        }
    }
    if (tokens.length === 0) {
        for (const w of rawQuery.toLowerCase().split(/[^a-z0-9_]+/i)) {
            if (w.length >= 2 && !seen.has(w)) {
                seen.add(w);
                tokens.push(w);
            }
        }
    }
    return tokens.slice(0, 32);
}
