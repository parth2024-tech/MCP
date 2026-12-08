"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FAIL_CLOSED_MODE = exports.MODE_ALIASES = exports.READ_ONLY_MODES = exports.GRAVITAS_MODES = void 0;
exports.normalizeMode = normalizeMode;
exports.GRAVITAS_MODES = [
    'answer',
    'research',
    'plan',
    'review',
    'security-review',
    'implement',
    'debug',
    'migration',
];
exports.READ_ONLY_MODES = new Set([
    'answer',
    'research',
    'plan',
    'review',
    'security-review',
]);
exports.MODE_ALIASES = {
    'plan-only': 'plan',
    'review-only': 'review',
};
exports.FAIL_CLOSED_MODE = 'answer';
function normalizeMode(mode) {
    if (typeof mode !== 'string') {
        return exports.FAIL_CLOSED_MODE;
    }
    const trimmed = mode.trim().toLowerCase();
    const aliased = exports.MODE_ALIASES[trimmed] ?? trimmed;
    return exports.GRAVITAS_MODES.includes(aliased)
        ? aliased
        : exports.FAIL_CLOSED_MODE;
}
