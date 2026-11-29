import type { TrustTier } from '../../types/rag-providers';
import { buildAbstentionResponse, type AbstentionResponse } from '../rag/answer-verifier';
import { ContextPacker, type PackedContextBundle } from '../rag/context-packer';
import type { HybridRetriever, HybridRetrieveResult } from '../rag/hybrid-retriever';
import type { RagStore } from '../rag/rag-store';
import { canonicalizeIdentifier, extractQueryIdentifiers } from '../rag/symbols';
import { normalizeErrorOutput } from './convergence';

export const HARD_MAX_REGROUND_ATTEMPTS = 3;

export interface GroundingBridgeOptions {
  readonly store: RagStore;
  readonly retriever: Pick<HybridRetriever, 'retrieve' | 'retrieveWithFallback'>;
  readonly packer?: ContextPacker;
  readonly defaultTopK?: number;
  readonly defaultMaxEvidenceTokens?: number;
  readonly maxReGroundAttempts?: number;
}

export interface GroundInitialInput {
  readonly query: string;
  readonly allowWebFallback?: boolean;
  readonly tiers?: readonly TrustTier[];
  readonly topK?: number;
  readonly maxEvidenceTokens?: number;
  readonly nowMs?: number;
  readonly signal?: AbortSignal;
}

export interface GroundingSessionState {
  readonly query: string;
  readonly bundle: PackedContextBundle;
  readonly knownCanonicalSymbols: ReadonlySet<string>;
  readonly reGroundAttemptsUsed: number;
  readonly maxReGroundAttempts: number;
}

export interface GroundInitialOutcome {
  readonly ok: boolean;
  readonly nextState: 'PLAN' | 'ABORT_ROLLBACK';
  readonly reasonCode: 'GROUNDED' | 'GROUNDING_ABSTAIN' | 'GROUNDING_EMPTY_NO_FALLBACK';
  readonly zeroMutationsEnforced: true;
  readonly fallbackTriggered: boolean;
  readonly bundle: PackedContextBundle;
  readonly abstention: AbstentionResponse | null;
  readonly session: GroundingSessionState;
}

export interface ReGroundInput {
  readonly session: GroundingSessionState;
  readonly failureOutput: string;
  readonly worktreePath?: string;
  readonly allowWebFallback?: boolean;
  readonly tiers?: readonly TrustTier[];
  readonly topK?: number;
  readonly maxEvidenceTokens?: number;
  readonly nowMs?: number;
  readonly signal?: AbortSignal;
}

export interface ReGroundOutcome {
  readonly reGrounded: boolean;
  readonly abortedOnAbstain: boolean;
  readonly reason:
    | 'NO_NEW_UNRESOLVED_SYMBOLS'
    | 'REGROUND_CAP_REACHED'
    | 'ABORTED_BY_SIGNAL'
    | 'REGROUNDED_OK'
    | 'REGROUNDED_ABSTAIN';
  readonly newUnresolvedSymbols: readonly string[];
  readonly bundle: PackedContextBundle;
  readonly abstention: AbstentionResponse | null;
  readonly session: GroundingSessionState;
}

const TS_OR_TEST_UNRESOLVED_RE =
  /(?:Cannot find (?:name|module)|has no exported member|Property|does not exist on type|is not defined|ReferenceError:\s*|TypeError:\s*Cannot read properties.*?reading)\s*['"`]([A-Za-z0-9_./@-]+)['"`]/gi;

const DIAGNOSTIC_CODE_RE = /^TS\d{3,5}$/;

function isGroundingCandidate(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 3) return false;
  if (DIAGNOSTIC_CODE_RE.test(trimmed)) return false;
  return true;
}

function collectCanonicalSymbols(text: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;

  const ids = extractQueryIdentifiers(text);
  for (const raw of [
    ...ids.filePaths,
    ...ids.envOrConstants,
    ...ids.codeSymbols,
    ...ids.kebabTokens,
    ...ids.properNouns,
  ]) {
    if (!isGroundingCandidate(raw)) continue;
    const canon = canonicalizeIdentifier(raw);
    if (canon.length >= 3) out.add(canon);
  }

  let match: RegExpExecArray | null;
  TS_OR_TEST_UNRESOLVED_RE.lastIndex = 0;
  while ((match = TS_OR_TEST_UNRESOLVED_RE.exec(text)) !== null) {
    const sym = match[1];
    if (sym && isGroundingCandidate(sym)) {
      const canon = canonicalizeIdentifier(sym);
      if (canon.length >= 3) out.add(canon);
    }
  }
  return out;
}

function collectRawCandidateSymbols(text: string): string[] {
  const seenCanon = new Set<string>();
  const rawList: string[] = [];

  const add = (candidate: string): void => {
    const trimmed = candidate.trim();
    if (!isGroundingCandidate(trimmed)) return;
    const canon = canonicalizeIdentifier(trimmed);
    if (canon.length < 3 || seenCanon.has(canon)) return;
    seenCanon.add(canon);
    rawList.push(trimmed);
  };

  let match: RegExpExecArray | null;
  TS_OR_TEST_UNRESOLVED_RE.lastIndex = 0;
  while ((match = TS_OR_TEST_UNRESOLVED_RE.exec(text)) !== null) {
    if (match[1]) add(match[1]);
  }

  const ids = extractQueryIdentifiers(text);
  for (const sym of [...ids.filePaths, ...ids.envOrConstants, ...ids.codeSymbols, ...ids.properNouns]) {
    add(sym);
  }

  return rawList;
}

function seedGroundedSymbols(query: string, bundle: PackedContextBundle): Set<string> {
  const known = collectCanonicalSymbols(query);
  for (const item of bundle.evidence) {
    for (const s of collectCanonicalSymbols(`${item.canonicalUri} ${item.headingPath} ${item.rawContent}`)) {
      known.add(s);
    }
  }
  return known;
}

/**
 * Deterministic Hybrid RAG Grounding Bridge for `GROUND_CONTEXT` and bounded failure re-grounding:
 *  - Wires `HybridRetriever` + `ContextPacker` (`packFromStore`)
 *  - Fails closed immediately on `ABSTAIN` with 0 mutations (`nextState = 'ABORT_ROLLBACK'`)
 *  - Only permits bounded re-grounding when newly introduced unresolved symbols appear in failure output
 */
export class LoopGroundingBridge {
  private readonly store: RagStore;
  private readonly retriever: Pick<HybridRetriever, 'retrieve' | 'retrieveWithFallback'>;
  private readonly packer: ContextPacker;
  private readonly defaultTopK: number;
  private readonly defaultMaxEvidenceTokens: number;
  private readonly maxReGroundAttempts: number;

  constructor(options: GroundingBridgeOptions) {
    this.store = options.store;
    this.retriever = options.retriever;
    this.packer = options.packer ?? new ContextPacker();
    this.defaultTopK = Math.max(1, options.defaultTopK ?? 8);
    this.defaultMaxEvidenceTokens = Math.max(200, options.defaultMaxEvidenceTokens ?? 1400);
    this.maxReGroundAttempts = Math.min(
      HARD_MAX_REGROUND_ATTEMPTS,
      Math.max(0, options.maxReGroundAttempts ?? 2)
    );
  }

  private async runRetrieval(
    query: string,
    opts: {
      readonly allowWebFallback: boolean;
      readonly tiers?: readonly TrustTier[];
      readonly topK: number;
      readonly nowMs?: number;
      readonly signal?: AbortSignal;
    }
  ): Promise<HybridRetrieveResult & { readonly fallbackTriggered: boolean }> {
    if (opts.allowWebFallback) {
      return this.retriever.retrieveWithFallback(query, {
        tiers: opts.tiers,
        topK: opts.topK,
        nowMs: opts.nowMs,
        signal: opts.signal,
      });
    }
    const localRes = await this.retriever.retrieve(query, {
      tiers: opts.tiers,
      topK: opts.topK,
      nowMs: opts.nowMs,
    });
    return { ...localRes, fallbackTriggered: false };
  }

  async groundInitial(input: GroundInitialInput): Promise<GroundInitialOutcome> {
    if (input.signal?.aborted) {
      throw new Error('Grounding aborted by caller AbortSignal');
    }

    const topK = input.topK ?? this.defaultTopK;
    const maxEvidenceTokens = input.maxEvidenceTokens ?? this.defaultMaxEvidenceTokens;
    const allowWebFallback = input.allowWebFallback ?? false;

    const retrieval = await this.runRetrieval(input.query, {
      allowWebFallback,
      tiers: input.tiers,
      topK,
      nowMs: input.nowMs,
      signal: input.signal,
    });

    const bundle = this.packer.packFromStore(
      this.store,
      input.query,
      retrieval.gate,
      retrieval.results,
      { maxTotalTokens: maxEvidenceTokens, nowMs: input.nowMs }
    );

    const knownCanonicalSymbols = seedGroundedSymbols(input.query, bundle);
    const session: GroundingSessionState = {
      query: input.query,
      bundle,
      knownCanonicalSymbols,
      reGroundAttemptsUsed: 0,
      maxReGroundAttempts: this.maxReGroundAttempts,
    };

    if (bundle.gate.decision === 'ABSTAIN') {
      return {
        ok: false,
        nextState: 'ABORT_ROLLBACK',
        reasonCode: 'GROUNDING_ABSTAIN',
        zeroMutationsEnforced: true,
        fallbackTriggered: retrieval.fallbackTriggered,
        bundle,
        abstention: buildAbstentionResponse(bundle.gate),
        session,
      };
    }

    if (bundle.gate.decision === 'FALLBACK_REQUIRED' && bundle.evidence.length === 0) {
      const abstentionGate = {
        ...bundle.gate,
        decision: 'ABSTAIN' as const,
        reason: 'NO_EVIDENCE' as const,
      };
      return {
        ok: false,
        nextState: 'ABORT_ROLLBACK',
        reasonCode: 'GROUNDING_EMPTY_NO_FALLBACK',
        zeroMutationsEnforced: true,
        fallbackTriggered: retrieval.fallbackTriggered,
        bundle,
        abstention: buildAbstentionResponse(abstentionGate),
        session,
      };
    }

    return {
      ok: true,
      nextState: 'PLAN',
      reasonCode: 'GROUNDED',
      zeroMutationsEnforced: true,
      fallbackTriggered: retrieval.fallbackTriggered,
      bundle,
      abstention: null,
      session,
    };
  }

  async reGroundOnFailure(input: ReGroundInput): Promise<ReGroundOutcome> {
    const { session } = input;
    const normalizedErr = normalizeErrorOutput(input.failureOutput, input.worktreePath);
    const rawCandidates = collectRawCandidateSymbols(normalizedErr);

    const newUnresolvedSymbols: string[] = [];
    for (const rawSym of rawCandidates) {
      const canon = canonicalizeIdentifier(rawSym);
      if (!session.knownCanonicalSymbols.has(canon)) {
        newUnresolvedSymbols.push(rawSym);
      }
    }

    if (newUnresolvedSymbols.length === 0) {
      return {
        reGrounded: false,
        abortedOnAbstain: false,
        reason: 'NO_NEW_UNRESOLVED_SYMBOLS',
        newUnresolvedSymbols: [],
        bundle: session.bundle,
        abstention: null,
        session,
      };
    }

    if (session.reGroundAttemptsUsed >= session.maxReGroundAttempts) {
      return {
        reGrounded: false,
        abortedOnAbstain: false,
        reason: 'REGROUND_CAP_REACHED',
        newUnresolvedSymbols,
        bundle: session.bundle,
        abstention: null,
        session,
      };
    }

    if (input.signal?.aborted) {
      return {
        reGrounded: false,
        abortedOnAbstain: false,
        reason: 'ABORTED_BY_SIGNAL',
        newUnresolvedSymbols,
        bundle: session.bundle,
        abstention: null,
        session,
      };
    }

    const targetedSymbols = newUnresolvedSymbols.slice(0, 6);
    const reQuery = `${session.query} ${targetedSymbols.join(' ')}`.trim();

    const retrieval = await this.runRetrieval(reQuery, {
      allowWebFallback: input.allowWebFallback ?? false,
      tiers: input.tiers,
      topK: input.topK ?? this.defaultTopK,
      nowMs: input.nowMs,
      signal: input.signal,
    });

    const nextBundle = this.packer.packFromStore(
      this.store,
      reQuery,
      retrieval.gate,
      retrieval.results,
      {
        maxTotalTokens: input.maxEvidenceTokens ?? session.bundle.maxTotalTokens,
        nowMs: input.nowMs,
      }
    );

    const nextKnown = new Set(session.knownCanonicalSymbols);
    for (const sym of newUnresolvedSymbols) {
      nextKnown.add(canonicalizeIdentifier(sym));
    }
    for (const extra of seedGroundedSymbols(reQuery, nextBundle)) {
      nextKnown.add(extra);
    }

    const nextSession: GroundingSessionState = {
      query: session.query,
      bundle: nextBundle,
      knownCanonicalSymbols: nextKnown,
      reGroundAttemptsUsed: session.reGroundAttemptsUsed + 1,
      maxReGroundAttempts: session.maxReGroundAttempts,
    };

    if (nextBundle.gate.decision === 'ABSTAIN') {
      return {
        reGrounded: true,
        abortedOnAbstain: true,
        reason: 'REGROUNDED_ABSTAIN',
        newUnresolvedSymbols,
        bundle: nextBundle,
        abstention: buildAbstentionResponse(nextBundle.gate),
        session: nextSession,
      };
    }

    return {
      reGrounded: true,
      abortedOnAbstain: false,
      reason: 'REGROUNDED_OK',
      newUnresolvedSymbols,
      bundle: nextBundle,
      abstention: null,
      session: nextSession,
    };
  }
}
