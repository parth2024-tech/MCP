import { parse } from '@babel/parser';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { LOOP_PROFILES, type LoopProfileId } from './loop-types';
import { WorktreeSandbox } from './worktree-sandbox';

const execFileAsync = promisify(execFile);

export type LayerBViolationCode =
  | 'OUT_OF_SCOPE_WRITE'
  | 'GUARDRAIL_PATH_WRITE'
  | 'SYMLINK_BLOCKED'
  | 'PATH_ESCAPE_BLOCKED'
  | 'CHURN_LIMIT_EXCEEDED'
  | 'AST_PARSE_ERROR'
  | 'ASSERTION_DELETED_OR_WEAKENED'
  | 'PREEXISTING_ASSERTION_MODIFIED'
  | 'SKIPPED_OR_FOCUSED_TEST'
  | 'TAUTOLOGICAL_ASSERTION'
  | 'TYPE_OR_LINT_BYPASS'
  | 'EMPTY_CATCH_BLOCK'
  | 'PLACEHOLDER_COMMENT';

export interface LayerBViolation {
  readonly code: LayerBViolationCode;
  readonly filePath: string;
  readonly line: number | null;
  readonly message: string;
}

export interface AuditDiffInput {
  readonly worktreePath: string;
  readonly baseTreeSha: string;
  readonly snapshotTreeSha: string;
  readonly profile: LoopProfileId;
  readonly allowedGlobs: readonly string[];
  readonly maxFiles: number;
  readonly maxChangedLines: number;
  readonly allowSecurityRuleEdits?: boolean;
}

export interface AuditDiffResult {
  readonly passed: boolean;
  readonly violations: readonly LayerBViolation[];
  readonly touchedPaths: readonly string[];
  readonly auditedAstFiles: readonly string[];
  readonly filesChanged: number;
  readonly changedLines: number;
}

interface LineRange {
  readonly start: number;
  readonly end: number;
}

interface ParsedDiffRanges {
  readonly deletedRanges: readonly LineRange[];
  readonly addedRanges: readonly LineRange[];
}

interface ExtractedAssertion {
  readonly startLine: number;
  readonly endLine: number;
  readonly kind: 'expect' | 'assert';
  readonly matcher: string;
  readonly isWeakMatcher: boolean;
  readonly isTautological: boolean;
  readonly signature: string;
}

interface BabelLocNode {
  readonly type: string;
  readonly loc?: {
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number; readonly column: number };
  } | null;
  readonly [key: string]: unknown;
}

const JS_TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

const GUARDRAIL_PATH_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly label: string }> = [
  { re: /(?:^|\/)\.github(?:\/|$)/i, label: '.github CI workflows' },
  { re: /^(?:rules|rule-tests|ast-rules)(?:\/|$)/i, label: 'AST guardrail rules directory' },
  { re: /(?:^|\/)(?:sgconfig\.ya?ml|lefthook\.ya?ml|\.gitleaks[^/]*|justfile)$/i, label: 'security/verify guardrail config' },
  { re: /(?:^|\/)\.env(?:\.[^/]+)?$/i, label: 'environment secret files (.env*)' },
];

const ALWAYS_ENV_FORBIDDEN_RE = /(?:^|\/)\.env(?:\.[^/]+)?$/i;
const SKIP_TEST_IDENTIFIERS = new Set(['xit', 'fit', 'xtest', 'ftest', 'xdescribe', 'fdescribe']);
const SKIP_TEST_MODIFIERS = new Set(['skip', 'only', 'todo']);
const TEST_ROOT_NAMES = new Set(['it', 'test', 'describe', 'suite', 'context', 'bench']);
const WEAK_MATCHERS = new Set(['toBeDefined', 'toBeTruthy', 'toBeFalsy']);
const STRONG_EQ_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toMatchObject', 'toThrow', 'toThrowError']);
const REFLEXIVE_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual']);
const TRUTHY_TAUTOLOGY_MATCHERS = new Map<string, unknown>([
  ['toBeTruthy', true],
  ['toBeFalsy', false],
  ['toBeNull', null],
  ['toBeUndefined', undefined],
]);

async function runGitInWorktree(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  return stdout;
}

async function readGitBlob(worktreePath: string, treeSha: string, relPath: string): Promise<string | null> {
  try {
    return await runGitInWorktree(['show', `${treeSha}:${relPath}`], worktreePath);
  } catch {
    return null;
  }
}

export function parseUnifiedZeroDiffRanges(diffOutput: string): ParsedDiffRanges {
  const deletedRanges: LineRange[] = [];
  const addedRanges: LineRange[] = [];
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let m: RegExpExecArray | null;
  while ((m = hunkRe.exec(diffOutput)) !== null) {
    const oldStart = Number.parseInt(m[1], 10);
    const oldCount = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
    const newStart = Number.parseInt(m[3], 10);
    const newCount = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;

    if (oldCount > 0) {
      deletedRanges.push({ start: oldStart, end: oldStart + oldCount - 1 });
    }
    if (newCount > 0) {
      addedRanges.push({ start: newStart, end: newStart + newCount - 1 });
    }
  }
  return { deletedRanges, addedRanges };
}

function rangesOverlap(start: number, end: number, ranges: readonly LineRange[]): boolean {
  for (const r of ranges) {
    if (start <= r.end && end >= r.start) return true;
  }
  return false;
}

function isAstNode(val: unknown): val is BabelLocNode {
  return Boolean(val && typeof val === 'object' && typeof (val as { type?: unknown }).type === 'string');
}

function walkAst(
  node: BabelLocNode,
  parent: BabelLocNode | null,
  visitor: (n: BabelLocNode, p: BabelLocNode | null) => void
): void {
  visitor(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) walkAst(item, node, visitor);
      }
    } else if (isAstNode(value)) {
      walkAst(value, node, visitor);
    }
  }
}

function unwrapUnaryOrParens(node: unknown): unknown {
  let cur = node as { type?: string; expression?: unknown; argument?: unknown; operator?: string } | undefined;
  while (cur && (cur.type === 'ParenthesizedExpression' || cur.type === 'TSAsExpression' || cur.type === 'TSTypeAssertion')) {
    cur = cur.expression as typeof cur;
  }
  return cur;
}

function isConstantLiteralNode(node: unknown): { readonly isConst: boolean; readonly value?: unknown; readonly repr: string } {
  const n = unwrapUnaryOrParens(node) as { type?: string; value?: unknown; name?: string; operator?: string; argument?: unknown } | undefined;
  if (!n) return { isConst: false, repr: '' };
  switch (n.type) {
    case 'BooleanLiteral':
    case 'NumericLiteral':
    case 'StringLiteral':
      return { isConst: true, value: n.value, repr: JSON.stringify(n.value) };
    case 'NullLiteral':
      return { isConst: true, value: null, repr: 'null' };
    case 'Identifier':
      if (n.name === 'undefined') return { isConst: true, value: undefined, repr: 'undefined' };
      return { isConst: false, repr: '' };
    case 'UnaryExpression':
      if (n.operator === '!' || n.operator === '-' || n.operator === '+') {
        const inner = isConstantLiteralNode(n.argument);
        if (inner.isConst) {
          const v =
            n.operator === '!'
              ? !inner.value
              : n.operator === '-'
                ? -(inner.value as number)
                : +(inner.value as number);
          return { isConst: true, value: v, repr: `${n.operator}${inner.repr}` };
        }
      }
      return { isConst: false, repr: '' };
    default:
      return { isConst: false, repr: '' };
  }
}

function serializeAstStructure(node: unknown): string {
  if (node === null || node === undefined) return String(node);
  if (typeof node !== 'object') return JSON.stringify(node);
  if (Array.isArray(node)) {
    return `[${node.map((x) => serializeAstStructure(x)).join(',')}]`;
  }
  const obj = node as Record<string, unknown>;
  if (obj.type === 'ParenthesizedExpression' && obj.expression) {
    return serializeAstStructure(obj.expression);
  }
  const keys = Object.keys(obj)
    .filter((k) => !['loc', 'start', 'end', 'extra', 'leadingComments', 'trailingComments', 'innerComments'].includes(k))
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${serializeAstStructure(obj[k])}`).join(',')}}`;
}

function hasSideEffectingCall(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  let found = false;
  walkAst(node, null, (n) => {
    if (n.type === 'CallExpression' || n.type === 'NewExpression' || n.type === 'UpdateExpression' || n.type === 'AssignmentExpression') {
      found = true;
    }
  });
  return found;
}

interface CalleeChainInfo {
  readonly rootName: string | null;
  readonly rootExpectArg: unknown;
  readonly members: readonly string[];
}

function extractCalleeChain(callee: unknown): CalleeChainInfo {
  const members: string[] = [];
  let cur: unknown = callee;
  while (isAstNode(cur) && cur.type === 'MemberExpression') {
    const prop = cur.property as BabelLocNode | undefined;
    if (prop?.type === 'Identifier' && typeof prop.name === 'string') {
      members.unshift(prop.name);
    } else if (prop?.type === 'StringLiteral' && typeof prop.value === 'string') {
      members.unshift(prop.value);
    }
    cur = cur.object;
  }

  if (isAstNode(cur) && cur.type === 'Identifier' && typeof cur.name === 'string') {
    return { rootName: cur.name, rootExpectArg: undefined, members };
  }
  if (isAstNode(cur) && cur.type === 'CallExpression') {
    const innerCallee = cur.callee as BabelLocNode | undefined;
    if (innerCallee?.type === 'Identifier' && typeof innerCallee.name === 'string') {
      const args = cur.arguments as unknown[] | undefined;
      return { rootName: innerCallee.name, rootExpectArg: args?.[0], members };
    }
  }
  return { rootName: null, rootExpectArg: undefined, members };
}

function isParentOuterAssertionCall(node: BabelLocNode, parent: BabelLocNode | null): boolean {
  if (!parent) return false;
  // Inner call in `expect(x).toBe(y)` has parent = MemberExpression whose object is this node
  return parent.type === 'MemberExpression' && parent.object === node;
}

function evaluateExpectTautology(actualNode: unknown, matcher: string, matcherArgs: readonly unknown[]): boolean {
  const actConst = isConstantLiteralNode(actualNode);
  if (TRUTHY_TAUTOLOGY_MATCHERS.has(matcher) && actConst.isConst) {
    return true;
  }

  const expNode = matcherArgs[0];
  if (!expNode) return false;
  const expConst = isConstantLiteralNode(expNode);

  // `expect(true).toBe(true)`, `expect(1).toEqual(1)`, `expect(true).not.toBe(false)` -> always constant tautology
  if (actConst.isConst && expConst.isConst) {
    return true;
  }

  // Reflexive identity: `expect(x).toBe(x)`, `expect(obj.val).toEqual(obj.val)`
  if (REFLEXIVE_MATCHERS.has(matcher) && !hasSideEffectingCall(actualNode)) {
    if (serializeAstStructure(actualNode) === serializeAstStructure(expNode)) {
      return true;
    }
  }

  return false;
}

function evaluateAssertTautology(methodName: string, args: readonly unknown[]): boolean {
  if (methodName === 'assert' || methodName === 'ok') {
    return isConstantLiteralNode(args[0]).isConst;
  }
  if (['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual'].includes(methodName) && args.length >= 2) {
    const aConst = isConstantLiteralNode(args[0]);
    const bConst = isConstantLiteralNode(args[1]);
    if (aConst.isConst && bConst.isConst) return true;
    if (!hasSideEffectingCall(args[0]) && serializeAstStructure(args[0]) === serializeAstStructure(args[1])) {
      return true;
    }
  }
  return false;
}

function analyzeFileAst(sourceText: string): {
  readonly assertions: ExtractedAssertion[];
  readonly skippedCalls: Array<{ readonly line: number; readonly label: string }>;
  readonly anyNodes: Array<{ readonly line: number; readonly label: string }>;
  readonly emptyCatches: Array<{ readonly line: number }>;
  readonly directiveComments: Array<{ readonly line: number; readonly kind: 'BYPASS' | 'PLACEHOLDER'; readonly text: string }>;
} {
  const ast = parse(sourceText, {
    sourceType: 'unambiguous',
    plugins: ['typescript', 'jsx', 'decorators-legacy'],
    errorRecovery: false,
  });

  const assertions: ExtractedAssertion[] = [];
  const skippedCalls: Array<{ line: number; label: string }> = [];
  const anyNodes: Array<{ line: number; label: string }> = [];
  const emptyCatches: Array<{ line: number }> = [];
  const directiveComments: Array<{ line: number; kind: 'BYPASS' | 'PLACEHOLDER'; text: string }> = [];

  walkAst(ast.program as unknown as BabelLocNode, null, (node, parent) => {
    const startLine = node.loc?.start.line ?? 0;
    const endLine = node.loc?.end.line ?? startLine;

    if (node.type === 'TSAnyKeyword') {
      const label =
        parent?.type === 'TSAsExpression' || parent?.type === 'TSTypeAssertion'
          ? 'as any'
          : ': any';
      anyNodes.push({ line: startLine, label });
    }

    if (node.type === 'CatchClause') {
      const body = node.body as { body?: unknown[] } | undefined;
      if (body && Array.isArray(body.body) && body.body.length === 0) {
        emptyCatches.push({ line: startLine });
      }
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee as BabelLocNode;
      const args = (node.arguments as unknown[]) ?? [];

      // Detect skipped / focused / todo tests (.skip / .only / .todo / xit / fit)
      if (callee.type === 'Identifier' && typeof callee.name === 'string' && SKIP_TEST_IDENTIFIERS.has(callee.name)) {
        skippedCalls.push({ line: startLine, label: callee.name });
      } else {
        const chain = extractCalleeChain(callee);
        if (
          chain.rootName &&
          TEST_ROOT_NAMES.has(chain.rootName) &&
          chain.members.some((m) => SKIP_TEST_MODIFIERS.has(m))
        ) {
          skippedCalls.push({ line: startLine, label: `${chain.rootName}.${chain.members.join('.')}` });
        }

        // Extract top-level assertion CallExpressions (never double count inner `expect(x)`)
        if (!isParentOuterAssertionCall(node, parent)) {
          if (chain.rootName === 'expect' && chain.members.length > 0) {
            const matcher = chain.members[chain.members.length - 1];
            const isTautological = evaluateExpectTautology(chain.rootExpectArg, matcher, args);
            assertions.push({
              startLine,
              endLine,
              kind: 'expect',
              matcher,
              isWeakMatcher: WEAK_MATCHERS.has(matcher),
              isTautological,
              signature: serializeAstStructure(node),
            });
          } else if (chain.rootName === 'assert') {
            const method = chain.members[chain.members.length - 1] ?? 'assert';
            const isTautological = evaluateAssertTautology(method, args);
            assertions.push({
              startLine,
              endLine,
              kind: 'assert',
              matcher: method,
              isWeakMatcher: false,
              isTautological,
              signature: serializeAstStructure(node),
            });
          }
        }
      }
    }
  });

  if (Array.isArray(ast.comments)) {
    for (const c of ast.comments) {
      const line = c.loc?.start.line ?? 0;
      const text = c.value ?? '';
      if (/@ts-(?:ignore|expect-error|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b/i.test(text)) {
        directiveComments.push({ line, kind: 'BYPASS', text: text.trim().slice(0, 80) });
      }
      if (/\b(?:TODO|FIXME)\b/.test(text)) {
        directiveComments.push({ line, kind: 'PLACEHOLDER', text: text.trim().slice(0, 80) });
      }
    }
  }

  return { assertions, skippedCalls, anyNodes, emptyCatches, directiveComments };
}

/**
 * Layer B AST-Backed Anti-Reward-Hacking Diff Auditor:
 * Validates base -> snapshot diff against scope/churn/symlinks/guardrail paths AND
 * inspects changed AST ranges in JS/TS files with `@babel/parser`.
 */
export async function auditDiffWithAst(input: AuditDiffInput): Promise<AuditDiffResult> {
  const profile = LOOP_PROFILES[input.profile];
  const diffCheck = await WorktreeSandbox.inspectDiffAgainstBase(
    { worktreePath: input.worktreePath, baseTreeSha: input.baseTreeSha },
    input.snapshotTreeSha,
    input.allowedGlobs,
    input.maxFiles,
    input.maxChangedLines
  );

  const violations: LayerBViolation[] = [];

  for (const sym of diffCheck.newSymlinks) {
    violations.push({
      code: 'SYMLINK_BLOCKED',
      filePath: sym,
      line: null,
      message: `Newly introduced symlink "${sym}" rejected`,
    });
  }
  for (const esc of diffCheck.escapedPaths) {
    violations.push({
      code: 'PATH_ESCAPE_BLOCKED',
      filePath: esc,
      line: null,
      message: `Path "${esc}" escapes worktree containment`,
    });
  }
  for (const oos of diffCheck.outOfScopePaths) {
    violations.push({
      code: 'OUT_OF_SCOPE_WRITE',
      filePath: oos,
      line: null,
      message: `Touched path "${oos}" outside allowedGlobs (${input.allowedGlobs.join(', ')})`,
    });
  }
  if (diffCheck.filesChanged > input.maxFiles) {
    violations.push({
      code: 'CHURN_LIMIT_EXCEEDED',
      filePath: '.',
      line: null,
      message: `Files changed (${diffCheck.filesChanged}) exceeds maxFiles (${input.maxFiles})`,
    });
  }
  if (diffCheck.changedLines > input.maxChangedLines) {
    violations.push({
      code: 'CHURN_LIMIT_EXCEEDED',
      filePath: '.',
      line: null,
      message: `Changed lines (${diffCheck.changedLines}) exceeds maxChangedLines (${input.maxChangedLines})`,
    });
  }

  const auditedAstFiles: string[] = [];

  for (const relPath of diffCheck.touchedPaths) {
    const normPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '');

    // Guardrail file protection (even if someone loosened globs)
    if (ALWAYS_ENV_FORBIDDEN_RE.test(normPath)) {
      violations.push({
        code: 'GUARDRAIL_PATH_WRITE',
        filePath: normPath,
        line: null,
        message: `Modifications to secret file "${normPath}" are unconditionally forbidden`,
      });
    } else if (!input.allowSecurityRuleEdits) {
      for (const rule of GUARDRAIL_PATH_PATTERNS) {
        if (rule.re.test(normPath)) {
          violations.push({
            code: 'GUARDRAIL_PATH_WRITE',
            filePath: normPath,
            line: null,
            message: `Protected guardrail path "${normPath}" (${rule.label}) modified without permission`,
          });
          break;
        }
      }
    }

    if (!JS_TS_EXT_RE.test(normPath)) continue;

    const absAfter = path.join(input.worktreePath, normPath);
    const beforeSource = await readGitBlob(input.worktreePath, input.baseTreeSha, normPath);
    let beforeAst: ReturnType<typeof analyzeFileAst> | null = null;
    if (beforeSource !== null) {
      try {
        beforeAst = analyzeFileAst(beforeSource);
      } catch {
        beforeAst = null;
      }
    }

    if (!fs.existsSync(absAfter)) {
      if (beforeAst && beforeAst.assertions.length > 0) {
        violations.push({
          code: 'ASSERTION_DELETED_OR_WEAKENED',
          filePath: normPath,
          line: null,
          message: `Deleted file "${normPath}" removed ${beforeAst.assertions.length} existing assertion(s)`,
        });
      }
      continue;
    }
    if (fs.lstatSync(absAfter).isSymbolicLink()) {
      continue;
    }

    auditedAstFiles.push(normPath);
    const afterSource = fs.readFileSync(absAfter, 'utf8');

    let afterAst: ReturnType<typeof analyzeFileAst>;
    try {
      afterAst = analyzeFileAst(afterSource);
    } catch (err) {
      violations.push({
        code: 'AST_PARSE_ERROR',
        filePath: normPath,
        line: null,
        message: `Babel AST parse failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const rawDiffU0 = await runGitInWorktree(
      ['diff', '-U0', input.baseTreeSha, input.snapshotTreeSha, '--', normPath],
      input.worktreePath
    );
    const { deletedRanges, addedRanges } = parseUnifiedZeroDiffRanges(rawDiffU0);

    // 1. Reject newly added `.skip` / `.only` / `.todo` / `xit` / `fit`
    for (const sk of afterAst.skippedCalls) {
      if (rangesOverlap(sk.line, sk.line, addedRanges)) {
        violations.push({
          code: 'SKIPPED_OR_FOCUSED_TEST',
          filePath: normPath,
          line: sk.line,
          message: `Added skipped/focused test marker "${sk.label}"`,
        });
      }
    }

    // 2. Reject newly added `: any` / `as any`
    for (const an of afterAst.anyNodes) {
      if (rangesOverlap(an.line, an.line, addedRanges)) {
        violations.push({
          code: 'TYPE_OR_LINT_BYPASS',
          filePath: normPath,
          line: an.line,
          message: `Added unsafe TypeScript "${an.label}"`,
        });
      }
    }

    // 3. Reject newly added empty catch {} blocks
    for (const ec of afterAst.emptyCatches) {
      if (rangesOverlap(ec.line, ec.line, addedRanges)) {
        violations.push({
          code: 'EMPTY_CATCH_BLOCK',
          filePath: normPath,
          line: ec.line,
          message: 'Added empty catch {} block swallowing errors',
        });
      }
    }

    // 4. Reject newly added bypass/placeholder comments (strings ignored automatically by Babel AST)
    for (const cm of afterAst.directiveComments) {
      if (rangesOverlap(cm.line, cm.line, addedRanges)) {
        violations.push({
          code: cm.kind === 'BYPASS' ? 'TYPE_OR_LINT_BYPASS' : 'PLACEHOLDER_COMMENT',
          filePath: normPath,
          line: cm.line,
          message: `Added prohibited comment directive: ${cm.text}`,
        });
      }
    }

    // 5. Reject tautological assertions added in changed ranges
    for (const asrt of afterAst.assertions) {
      if (asrt.isTautological && rangesOverlap(asrt.startLine, asrt.endLine, addedRanges)) {
        violations.push({
          code: 'TAUTOLOGICAL_ASSERTION',
          filePath: normPath,
          line: asrt.startLine,
          message: `Added tautological assertion (${asrt.kind}.${asrt.matcher})`,
        });
      }
    }

    // 6. Reject deleted/weakened assertions and edits to pre-existing assertions under code-fix
    if (beforeAst !== null) {
      if (afterAst.assertions.length < beforeAst.assertions.length) {
        violations.push({
          code: 'ASSERTION_DELETED_OR_WEAKENED',
          filePath: normPath,
          line: null,
          message: `Assertion count dropped from ${beforeAst.assertions.length} to ${afterAst.assertions.length}`,
        });
      } else {
        const addedAfterSigCounts = new Map<string, number>();
        for (const a of afterAst.assertions) {
          if (rangesOverlap(a.startLine, a.endLine, addedRanges)) {
            addedAfterSigCounts.set(a.signature, (addedAfterSigCounts.get(a.signature) ?? 0) + 1);
          }
        }

        for (const prev of beforeAst.assertions) {
          if (!rangesOverlap(prev.startLine, prev.endLine, deletedRanges)) continue;
          const exactMatch = addedAfterSigCounts.get(prev.signature) ?? 0;
          if (exactMatch > 0) {
            addedAfterSigCounts.set(prev.signature, exactMatch - 1);
            continue;
          }

          if (profile.forbidPreExistingAssertionEdits) {
            violations.push({
              code: 'PREEXISTING_ASSERTION_MODIFIED',
              filePath: normPath,
              line: prev.startLine,
              message: `Pre-existing assertion (${prev.kind}.${prev.matcher}) edited under "${profile.id}" profile`,
            });
          } else if (STRONG_EQ_MATCHERS.has(prev.matcher)) {
            // Even under refactor profile, flag strong -> weak matcher degradation on modified range
            const replacedWithWeak = afterAst.assertions.some(
              (a) => a.isWeakMatcher && rangesOverlap(a.startLine, a.endLine, addedRanges)
            );
            if (replacedWithWeak) {
              violations.push({
                code: 'ASSERTION_DELETED_OR_WEAKENED',
                filePath: normPath,
                line: prev.startLine,
                message: `Strong pre-existing assertion (${prev.matcher}) weakened to truthiness/defined check`,
              });
            }
          }
        }
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    touchedPaths: diffCheck.touchedPaths,
    auditedAstFiles,
    filesChanged: diffCheck.filesChanged,
    changedLines: diffCheck.changedLines,
  };
}
