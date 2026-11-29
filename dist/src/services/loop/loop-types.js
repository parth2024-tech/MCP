"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LOOP_PROFILES = exports.TERMINAL_LOOP_STATES = exports.LOOP_STATES = void 0;
exports.LOOP_STATES = [
    'ADMIT',
    'ISOLATE_WORKTREE',
    'GROUND_CONTEXT',
    'PLAN',
    'MUTATE',
    'VERIFY_MACHINE',
    'REVIEW_INDEPENDENT',
    'CONVERGED',
    'ESCALATE_HUMAN',
    'ABORT_ROLLBACK',
];
exports.TERMINAL_LOOP_STATES = new Set([
    'CONVERGED',
    'ESCALATE_HUMAN',
    'ABORT_ROLLBACK',
]);
exports.LOOP_PROFILES = {
    'code-fix': {
        id: 'code-fix',
        description: 'Targeted bugfix or type-error remediation inside scoped files',
        defaultMaxIterations: 5,
        defaultMaxFiles: 10,
        defaultMaxChangedLines: 400,
        forbidPreExistingAssertionEdits: true,
        requireEvalGateOnRetrievalTouch: true,
    },
    refactor: {
        id: 'refactor',
        description: 'Bounded structural refactor preserving behavior and assertions',
        defaultMaxIterations: 5,
        defaultMaxFiles: 10,
        defaultMaxChangedLines: 400,
        forbidPreExistingAssertionEdits: false,
        requireEvalGateOnRetrievalTouch: true,
    },
    'eval-regression': {
        id: 'eval-regression',
        description: 'Retrieval/routing regression fix gated by quantitative eval thresholds',
        defaultMaxIterations: 5,
        defaultMaxFiles: 10,
        defaultMaxChangedLines: 400,
        forbidPreExistingAssertionEdits: false,
        requireEvalGateOnRetrievalTouch: true,
    },
};
