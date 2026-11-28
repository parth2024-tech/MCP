import type { ConfidenceGateReason, ConfidenceGateResult } from '../../types/rag-providers';
import type { AuthorityConflict, PackedContextBundle, PackedEvidenceItem } from './context-packer';
import { canonicalizeIdentifier, extractQueryIdentifiers, tokenizeProseForFts } from './symbols';

export interface AbstentionResponse {
  readonly abstained: true;
  readonly decision: 'ABSTAIN';
  readonly reason: ConfidenceGateReason;
  readonly missingEntities: readonly string[];
  readonly message: string;
}

export interface GroundedAnswerInput {
  readonly bundle: PackedContextBundle;
  readonly draftAnswer: string;
  readonly minClaimCoverage?: number;
}

export interface UnsupportedCitationIssue {
  readonly citationId: string;
  readonly sentence: string;
  readonly ungroundedTerms: readonly string[];
}

export interface AnswerVerificationReport {
  readonly ok: boolean;
  readonly abstained: boolean;
  readonly abstentionCompliant: boolean;
  readonly claimCount: number;
  readonly citedClaimCount: number;
  readonly claimCoverageRate: number;
  readonly fabricatedCitations: readonly string[];
  readonly fabricatedPaths: readonly string[];
  readonly fabricatedUrls: readonly string[];
  readonly uncitedClaims: readonly string[];
  readonly unsupportedCitations: readonly UnsupportedCitationIssue[];
  readonly conflictViolations: readonly string[];
  readonly violations: readonly string[];
}

const CITATION_RE = /\[E\d+\]/g;
const PATH_WITH_DIR_RE =
  /\b(?:src|docs|skills|evals|scripts|config|tests)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}\b/g;
const STANDALONE_FILE_RE =
  /(?<![/\w.-])[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|md|mdx|json|yml|yaml|sql|py|sh)\b/g;
const URL_RE = /https?:\/\/[^\s)\]>,"'`]+/gi;
const ABSTAIN_DECLARATION_RE =
  /\b(?:ABSTAIN|cannot verify|insufficient (?:local )?evidence|no verified evidence|not found in indexed|abstain(?:ing)? from answering)\b/i;

export function buildAbstentionResponse(
  gate: ConfidenceGateResult,
  extraMissing: readonly string[] = []
): AbstentionResponse {
  const missingEntities = Array.from(
    new Set([...gate.missingInternalEntities, ...extraMissing])
  );
  const entityClause =
    missingEntities.length > 0 ? ` Unverified entities: ${missingEntities.join(', ')}.` : '';
  const message =
    gate.reason === 'INTERNAL_ENTITY_MISSING'
      ? `ABSTAIN (${gate.reason}): Required repository entities are not grounded in indexed evidence.${entityClause}`
      : `ABSTAIN (${gate.reason}): Insufficient verified evidence to produce a grounded answer.${entityClause}`;

  return {
    abstained: true,
    decision: 'ABSTAIN',
    reason: gate.reason,
    missingEntities,
    message,
  };
}

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '\n');
}

function extractDeclarativeSentences(text: string): string[] {
  const withoutFences = stripFencedCodeBlocks(text);
  const lines = withoutFences
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  const joined = lines.join(' ');
  return joined
    .split(/(?<=[.!?])\s+(?=[A-Z0-9`[(])/)
    .map((s) => s.replace(/^[-*]\s+/, '').trim())
    .filter((s) => s.length >= 12);
}

function normalizeUrlToken(raw: string): string {
  return raw.replace(/[.,;:!?]+$/, '');
}

function isKnownUriPath(candidate: string, allowedUris: readonly string[]): boolean {
  const normalized = candidate.replace(/^\.\//, '');
  if (allowedUris.includes(normalized)) return true;
  for (const uri of allowedUris) {
    if (uri === normalized || uri.endsWith(`/${normalized}`)) {
      return true;
    }
  }
  return false;
}

function evidenceSupportsTerm(item: PackedEvidenceItem, term: string): boolean {
  const haystack = `${item.canonicalUri}\n${item.headingPath}\n${item.rawContent}`;
  const lowHaystack = haystack.toLowerCase();
  if (lowHaystack.includes(term.toLowerCase())) return true;
  const canonTerm = canonicalizeIdentifier(term);
  if (canonTerm.length >= 3 && canonicalizeIdentifier(haystack).includes(canonTerm)) {
    return true;
  }
  return false;
}

export function verifyGroundedAnswer(input: GroundedAnswerInput): AnswerVerificationReport {
  const { bundle, draftAnswer } = input;
  const minClaimCoverage = input.minClaimCoverage ?? 1.0;
  const trimmed = draftAnswer.trim();
  const violations: string[] = [];

  const mustAbstain =
    bundle.gate.decision === 'ABSTAIN' ||
    bundle.gate.decision === 'FALLBACK_REQUIRED' ||
    bundle.evidence.length === 0;

  const extractedCitations = Array.from(new Set(trimmed.match(CITATION_RE) ?? []));
  const extractedDirPaths = Array.from(new Set(trimmed.match(PATH_WITH_DIR_RE) ?? []));
  const extractedStandaloneFiles = Array.from(new Set(trimmed.match(STANDALONE_FILE_RE) ?? [])).filter(
    (f) => !extractedDirPaths.some((p) => p.endsWith(`/${f}`) || p === f)
  );
  const extractedPaths = [...extractedDirPaths, ...extractedStandaloneFiles];
  const extractedUrls = Array.from(
    new Set((trimmed.match(URL_RE) ?? []).map(normalizeUrlToken))
  );

  const evidenceById = new Map<string, PackedEvidenceItem>(
    bundle.evidence.map((e) => [e.citationId, e])
  );
  const allowedUris = bundle.evidence.map((e) => e.canonicalUri);

  const fabricatedCitations = extractedCitations.filter((c) => !evidenceById.has(c));
  const fabricatedPaths = extractedPaths.filter((p) => !isKnownUriPath(p, allowedUris));
  const fabricatedUrls = extractedUrls.filter((u) => !allowedUris.includes(u));

  if (mustAbstain) {
    const abstentionDeclared = ABSTAIN_DECLARATION_RE.test(trimmed);
    // Allow naming missing entities listed verbatim in gate.missingInternalEntities,
    // reject invented paths/citations/URLs or ungrounded factual claims.
    const allowedMissingSet = new Set(bundle.gate.missingInternalEntities);
    const unexpectedFabricatedPaths = fabricatedPaths.filter((p) => !allowedMissingSet.has(p));

    if (!abstentionDeclared) {
      violations.push('ABSTENTION_REQUIRED: gate requires fail-closed abstention response');
    }
    if (fabricatedCitations.length > 0 || extractedCitations.length > 0) {
      violations.push('ABSTENTION_MUST_NOT_CITE_EVIDENCE');
    }
    if (unexpectedFabricatedPaths.length > 0 || fabricatedUrls.length > 0) {
      violations.push('ABSTENTION_CONTAINS_UNGROUNDED_PATHS_OR_URLS');
    }

    const sentences = extractDeclarativeSentences(trimmed).filter(
      (s) => !ABSTAIN_DECLARATION_RE.test(s) && !s.startsWith('Unverified entities:') && !s.startsWith('Missing entities:')
    );
    if (sentences.length > 0) {
      violations.push('ABSTENTION_CONTAINS_FACTUAL_CLAIMS');
    }

    return {
      ok: violations.length === 0,
      abstained: abstentionDeclared,
      abstentionCompliant: violations.length === 0,
      claimCount: 0,
      citedClaimCount: 0,
      claimCoverageRate: violations.length === 0 ? 1 : 0,
      fabricatedCitations,
      fabricatedPaths: unexpectedFabricatedPaths,
      fabricatedUrls,
      uncitedClaims: sentences,
      unsupportedCitations: [],
      conflictViolations: [],
      violations,
    };
  }

  if (fabricatedCitations.length > 0) {
    violations.push(`FABRICATED_CITATIONS: ${fabricatedCitations.join(', ')}`);
  }
  if (fabricatedPaths.length > 0) {
    violations.push(`FABRICATED_PATHS: ${fabricatedPaths.join(', ')}`);
  }
  if (fabricatedUrls.length > 0) {
    violations.push(`FABRICATED_URLS: ${fabricatedUrls.join(', ')}`);
  }

  const conflictByChallengerCit = new Map<string, AuthorityConflict>();
  for (const conflict of bundle.conflicts) {
    if (conflict.challenger.citationId.startsWith('[E')) {
      conflictByChallengerCit.set(conflict.challenger.citationId, conflict);
    }
  }

  const sentences = extractDeclarativeSentences(trimmed);
  const uncitedClaims: string[] = [];
  const unsupportedCitations: UnsupportedCitationIssue[] = [];
  const conflictViolations: string[] = [];
  let citedClaimCount = 0;

  for (const sent of sentences) {
    const sentCits = Array.from(new Set(sent.match(CITATION_RE) ?? []));
    const validSentItems = sentCits
      .map((id) => evidenceById.get(id))
      .filter((x): x is PackedEvidenceItem => x !== undefined);

    if (sentCits.length === 0 || validSentItems.length === 0) {
      uncitedClaims.push(sent);
      continue;
    }

    citedClaimCount++;

    // Enforce conflict precedence: cannot cite overridden challenger without winner
    for (const citId of sentCits) {
      const conflict = conflictByChallengerCit.get(citId);
      if (conflict && !sentCits.includes(conflict.winner.citationId)) {
        const msg = `Cited overridden source ${citId} (${conflict.challenger.canonicalUri}) on "${conflict.topicOrSymbol}" without authoritative winner ${conflict.winner.citationId}`;
        conflictViolations.push(msg);
      }
    }

    // Verify specific identifiers/symbols/versions mentioned in the sentence are supported by cited items
    const ids = extractQueryIdentifiers(sent);
    const verTokens = sent.match(/\bv?\d+\.\d+(?:\.\d+)?\b/gi) ?? [];
    const proseTerms = tokenizeProseForFts(sent).filter((t) => t.length >= 5);

    const specificTerms = Array.from(
      new Set([
        ...ids.filePaths,
        ...ids.envOrConstants,
        ...ids.codeSymbols,
        ...ids.kebabTokens,
        ...verTokens,
      ])
    );

    const termsToCheck = specificTerms.length > 0 ? specificTerms : proseTerms.slice(0, 3);
    const ungrounded = termsToCheck.filter(
      (term) => !validSentItems.some((item) => evidenceSupportsTerm(item, term))
    );

    if (ungrounded.length > 0) {
      unsupportedCitations.push({
        citationId: sentCits.join(', '),
        sentence: sent,
        ungroundedTerms: ungrounded,
      });
    }
  }

  const claimCount = sentences.length;
  const claimCoverageRate = claimCount === 0 ? 0 : Number((citedClaimCount / claimCount).toFixed(4));

  if (claimCount === 0) {
    violations.push('EMPTY_ANSWER_NO_GROUNDED_CLAIMS');
  }
  if (uncitedClaims.length > 0 && claimCoverageRate < minClaimCoverage) {
    violations.push(`UNCITED_CLAIMS: ${uncitedClaims.length} sentence(s) missing valid [En] citation`);
  }
  if (unsupportedCitations.length > 0) {
    violations.push(`UNSUPPORTED_CITATIONS: ${unsupportedCitations.length} claim(s) ungrounded in cited chunks`);
  }
  if (conflictViolations.length > 0) {
    violations.push(`AUTHORITY_CONFLICT_VIOLATION: ${conflictViolations.length} overridden claim(s) cited without winner`);
  }

  return {
    ok: violations.length === 0,
    abstained: false,
    abstentionCompliant: true,
    claimCount,
    citedClaimCount,
    claimCoverageRate,
    fabricatedCitations,
    fabricatedPaths,
    fabricatedUrls,
    uncitedClaims,
    unsupportedCitations,
    conflictViolations,
    violations,
  };
}
