import crypto from 'crypto';
import path from 'path';
import type {
  EdgeType,
  GraphEdgeInput,
  GraphNodeInput,
  NodeType,
  SourceKind,
  TrustTier,
} from '../../types/rag-providers';
import { MAX_CHILD_WORDPIECES } from './rag-store';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const babelParser = require('@babel/parser') as {
  parse(
    input: string,
    options: {
      sourceType: 'module' | 'script' | 'unambiguous';
      plugins: string[];
      errorRecovery?: boolean;
    }
  ): {
    program: {
      body: BabelNode[];
    };
  };
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const traverse = (require('@babel/traverse') as { default: (ast: unknown, visitors: Record<string, (p: BabelPath) => void>) => void }).default;

interface BabelLoc {
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
}

interface BabelNode {
  readonly type: string;
  readonly loc?: BabelLoc | null;
  readonly start?: number | null;
  readonly end?: number | null;
  readonly id?: { readonly name?: string } | null;
  readonly key?: { readonly name?: string } | null;
  readonly source?: { readonly value?: string } | null;
  readonly declaration?: BabelNode | null;
  readonly declarations?: readonly BabelNode[];
  readonly init?: BabelNode | null;
  readonly callee?: BabelNode | null;
  readonly arguments?: readonly BabelNode[];
  readonly body?: { readonly body?: readonly BabelNode[] } | BabelNode | null;
  readonly value?: string;
  readonly name?: string;
}

interface BabelPath {
  readonly node: BabelNode;
}

export const MAX_PREFIX_WORDPIECES = 35;
export const MAX_PARENT_WORDPIECES = 1200;
export const CHILD_OVERLAP_LINES = 2;

export type TokenCounter = (text: string) => number;

export interface RawChildSlice {
  readonly chunkIndex: number;
  readonly metadataPrefix: string;
  readonly bodyText: string;
  readonly indexedText: string;
  readonly symbolTokens: string;
  readonly wordpieceCount: number;
}

export interface RawParentSection {
  readonly sectionKey: string;
  readonly headingPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly tokenCount: number;
  readonly content: string;
  readonly children: readonly RawChildSlice[];
}

export interface ChunkedDocument {
  readonly title: string;
  readonly contentHash: string;
  readonly parents: readonly RawParentSection[];
  readonly nodes: readonly GraphNodeInput[];
  readonly edges: readonly GraphEdgeInput[];
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizeContent(raw: string): string {
  const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return stripped.replace(/\r\n/g, '\n');
}

export function toPosixRelPath(relPath: string): string {
  return relPath.split(path.sep).join('/').replace(/^\.\//, '');
}

/**
 * Extracts and decomposes camelCase, PascalCase, snake_case, and kebab-case
 * identifiers so SQLite FTS5 unicode61 indexes every sub-token alongside the identifier.
 */
export function extractSymbolTokens(text: string): string {
  const out = new Set<string>();
  const matches = text.match(/[A-Za-z_][A-Za-z0-9_]{2,}|[a-z0-9]+(?:-[a-z0-9]+)+/g);
  if (!matches) return '';

  for (const raw of matches) {
    const lower = raw.toLowerCase();
    out.add(lower);
    const split = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    for (const part of split) {
      out.add(part);
    }
    if (out.size >= 160) break;
  }

  return Array.from(out).join(' ');
}

function shortenPathMiddle(relPath: string): string {
  const parts = relPath.split('/');
  if (parts.length <= 2) return relPath;
  return `${parts[0]}/.../${parts[parts.length - 1]}`;
}

/**
 * Builds a compact metadata header strictly capped at MAX_PREFIX_WORDPIECES (35).
 */
export function buildMetadataPrefix(
  meta: {
    readonly tier: TrustTier;
    readonly sourceKind: SourceKind;
    readonly version: string;
    readonly canonicalUri: string;
    readonly headingPath: string;
  },
  countTokens: TokenCounter
): string {
  const ver = meta.version.length > 10 ? meta.version.slice(0, 7) : meta.version;
  const tag = `[T${meta.tier}|${meta.sourceKind}|${ver}]`;

  let uri = meta.canonicalUri;
  let heading = meta.headingPath.replace(/\s+/g, ' ').trim();

  const format = (u: string, h: string): string => (h ? `${tag} ${u} > ${h}` : `${tag} ${u}`);

  let prefix = format(uri, heading);
  if (countTokens(prefix) <= MAX_PREFIX_WORDPIECES) {
    return prefix;
  }

  uri = shortenPathMiddle(uri);
  prefix = format(uri, heading);
  if (countTokens(prefix) <= MAX_PREFIX_WORDPIECES) {
    return prefix;
  }

  // Binary-trim heading from the front (preserving innermost symbol/subheading).
  const headingParts = heading.split(/\s*>\s*/);
  heading = headingParts[headingParts.length - 1] ?? '';
  prefix = format(uri, heading);
  while (heading.length > 0 && countTokens(prefix) > MAX_PREFIX_WORDPIECES) {
    heading = heading.slice(0, Math.max(0, Math.floor(heading.length * 0.75) - 1)).trim();
    prefix = format(uri, heading);
  }

  if (countTokens(prefix) > MAX_PREFIX_WORDPIECES) {
    prefix = `${tag} ${path.posix.basename(meta.canonicalUri)}`;
    while (prefix.length > tag.length + 4 && countTokens(prefix) > MAX_PREFIX_WORDPIECES) {
      prefix = prefix.slice(0, prefix.length - 4);
    }
  }

  return prefix;
}

function splitLongLine(line: string, budget: number, prefix: string, countTokens: TokenCounter): string[] {
  const slices: string[] = [];
  let cursor = 0;

  while (cursor < line.length) {
    let low = cursor + 1;
    let high = line.length;
    let best = cursor + 1;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = line.slice(cursor, mid);
      const total = countTokens(`${prefix}\n${candidate}`);
      if (total <= MAX_CHILD_WORDPIECES && total - countTokens(prefix) <= budget + 1) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    // Prefer snapping back to whitespace boundary if it keeps substantial progress.
    if (best < line.length) {
      const spaceIdx = line.lastIndexOf(' ', best);
      if (spaceIdx > cursor + Math.floor((best - cursor) * 0.5)) {
        best = spaceIdx + 1;
      }
    }

    const slice = line.slice(cursor, best).trimEnd();
    if (slice.length > 0) {
      slices.push(slice);
    }
    cursor = best;
    while (cursor < line.length && line[cursor] === ' ') cursor++;
  }

  return slices;
}

export function sliceParentToChildren(
  parentContent: string,
  meta: {
    readonly tier: TrustTier;
    readonly sourceKind: SourceKind;
    readonly version: string;
    readonly canonicalUri: string;
    readonly headingPath: string;
  },
  countTokens: TokenCounter
): RawChildSlice[] {
  const prefix = buildMetadataPrefix(meta, countTokens);
  const prefixTokens = countTokens(prefix);
  const bodyBudget = Math.max(32, MAX_CHILD_WORDPIECES - prefixTokens - 2);

  const rawLines = parentContent.split('\n');
  const normalizedLines: string[] = [];

  for (const line of rawLines) {
    if (line.trim().length === 0) {
      if (normalizedLines.length > 0 && normalizedLines[normalizedLines.length - 1] !== '') {
        normalizedLines.push('');
      }
      continue;
    }
    const lineTotal = countTokens(`${prefix}\n${line}`);
    if (lineTotal <= MAX_CHILD_WORDPIECES) {
      normalizedLines.push(line);
    } else {
      normalizedLines.push(...splitLongLine(line, bodyBudget, prefix, countTokens));
    }
  }

  while (normalizedLines.length > 0 && normalizedLines[normalizedLines.length - 1] === '') {
    normalizedLines.pop();
  }
  if (normalizedLines.length === 0) {
    const fallback = parentContent.trim() || meta.headingPath || meta.canonicalUri;
    const body = countTokens(`${prefix}\n${fallback}`) <= MAX_CHILD_WORDPIECES
      ? fallback
      : splitLongLine(fallback, bodyBudget, prefix, countTokens)[0];
    const indexed = `${prefix}\n${body}`;
    return [
      {
        chunkIndex: 0,
        metadataPrefix: prefix,
        bodyText: body,
        indexedText: indexed,
        symbolTokens: extractSymbolTokens(indexed),
        wordpieceCount: Math.min(MAX_CHILD_WORDPIECES, Math.max(1, countTokens(indexed))),
      },
    ];
  }

  const children: RawChildSlice[] = [];
  let startIdx = 0;

  while (startIdx < normalizedLines.length) {
    let endIdx = startIdx;
    let currentLines: string[] = [];

    while (endIdx < normalizedLines.length) {
      const candidateLines = [...currentLines, normalizedLines[endIdx]];
      const candidateBody = candidateLines.join('\n').trim();
      if (candidateBody.length > 0) {
        const totalTokens = countTokens(`${prefix}\n${candidateBody}`);
        if (totalTokens > MAX_CHILD_WORDPIECES && currentLines.length > 0) {
          break;
        }
      }
      currentLines = candidateLines;
      endIdx++;
    }

    const bodyText = currentLines.join('\n').trim();
    if (bodyText.length > 0) {
      const indexedText = `${prefix}\n${bodyText}`;
      const wordpieceCount = countTokens(indexedText);
      if (wordpieceCount > MAX_CHILD_WORDPIECES) {
        // Hard fail-safe: split defensively if joining pushed over boundary.
        for (const sub of splitLongLine(bodyText.replace(/\n+/g, ' '), bodyBudget, prefix, countTokens)) {
          const subIdx = `${prefix}\n${sub}`;
          children.push({
            chunkIndex: children.length,
            metadataPrefix: prefix,
            bodyText: sub,
            indexedText: subIdx,
            symbolTokens: extractSymbolTokens(subIdx),
            wordpieceCount: countTokens(subIdx),
          });
        }
      } else {
        children.push({
          chunkIndex: children.length,
          metadataPrefix: prefix,
          bodyText,
          indexedText,
          symbolTokens: extractSymbolTokens(indexedText),
          wordpieceCount: Math.max(1, wordpieceCount),
        });
      }
    }

    if (endIdx >= normalizedLines.length) break;
    const stepBack = Math.min(CHILD_OVERLAP_LINES, Math.max(0, endIdx - startIdx - 1));
    startIdx = Math.max(startIdx + 1, endIdx - stepBack);
  }

  return children;
}

interface RawSpan {
  readonly sectionKey: string;
  readonly headingPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

function finalizeParents(
  spans: readonly RawSpan[],
  meta: {
    readonly tier: TrustTier;
    readonly sourceKind: SourceKind;
    readonly version: string;
    readonly canonicalUri: string;
  },
  countTokens: TokenCounter
): RawParentSection[] {
  const parents: RawParentSection[] = [];
  const usedKeys = new Set<string>();

  for (const span of spans) {
    const trimmed = span.content.trim();
    if (!trimmed) continue;

    let key = span.sectionKey;
    let suffix = 2;
    while (usedKeys.has(key)) {
      key = `${span.sectionKey}#${suffix++}`;
    }
    usedKeys.add(key);

    const tokenCount = countTokens(trimmed);
    const children = sliceParentToChildren(
      trimmed,
      { ...meta, headingPath: span.headingPath },
      countTokens
    );

    parents.push({
      sectionKey: key,
      headingPath: span.headingPath,
      startLine: span.startLine,
      endLine: span.endLine,
      tokenCount,
      content: trimmed,
      children,
    });
  }

  return parents;
}

function splitLargeTextByLineBlocks(
  lines: readonly string[],
  startLineOffset: number,
  baseKey: string,
  baseHeading: string,
  countTokens: TokenCounter
): RawSpan[] {
  const spans: RawSpan[] = [];
  let chunkStart = 0;
  let part = 1;

  while (chunkStart < lines.length) {
    let chunkEnd = chunkStart;
    const acc: string[] = [];

    while (chunkEnd < lines.length) {
      acc.push(lines[chunkEnd]);
      const tok = countTokens(acc.join('\n'));
      if (tok > MAX_PARENT_WORDPIECES && acc.length > 1) {
        acc.pop();
        break;
      }
      chunkEnd++;
    }

    const content = acc.join('\n').trim();
    if (content) {
      spans.push({
        sectionKey: part === 1 && chunkEnd >= lines.length ? baseKey : `${baseKey}:p${part}`,
        headingPath: baseHeading,
        startLine: startLineOffset + chunkStart,
        endLine: startLineOffset + chunkEnd - 1,
        content,
      });
      part++;
    }
    chunkStart = Math.max(chunkStart + 1, chunkEnd);
  }

  return spans;
}

function resolveRepoImport(fromRelPath: string, specifier: string, knownRepoFiles: ReadonlySet<string>): string {
  if (!specifier.startsWith('.')) {
    return `pkg:${specifier}`;
  }
  const fromDir = path.posix.dirname(fromRelPath);
  const base = path.posix.normalize(path.posix.join(fromDir, specifier));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}/index.ts`,
    `${base}/index.js`,
  ];
  for (const cand of candidates) {
    if (knownRepoFiles.has(cand)) {
      return `file:${cand}`;
    }
  }
  return `file:${base}`;
}

function extractDeclName(node: BabelNode): string | null {
  if (node.id?.name) return node.id.name;
  if (node.type === 'ExportNamedDeclaration' && node.declaration) {
    return extractDeclName(node.declaration);
  }
  if (node.type === 'VariableDeclaration' && node.declarations && node.declarations.length > 0) {
    return node.declarations[0].id?.name ?? null;
  }
  return null;
}

export function chunkCodeFile(
  relPath: string,
  rawContent: string,
  options: {
    readonly tier: TrustTier;
    readonly version: string;
    readonly knownRepoFiles?: ReadonlySet<string>;
    readonly countTokens: TokenCounter;
  }
): ChunkedDocument {
  const posixPath = toPosixRelPath(relPath);
  const content = normalizeContent(rawContent);
  const contentHash = sha256Hex(content);
  const lines = content.split('\n');
  const fileNodeId = `file:${posixPath}`;

  const nodes: GraphNodeInput[] = [
    { nodeId: fileNodeId, nodeType: 'file', label: posixPath },
  ];
  const edges: GraphEdgeInput[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (sourceId: string, targetId: string, edgeType: EdgeType): void => {
    const k = `${sourceId}|${targetId}|${edgeType}`;
    if (!edgeKeys.has(k)) {
      edgeKeys.add(k);
      edges.push({ sourceId, targetId, edgeType });
    }
  };

  const ext = path.posix.extname(posixPath).toLowerCase();
  const isJsTs = ['.js', '.ts', '.mjs', '.cjs', '.jsx', '.tsx'].includes(ext);
  const spans: RawSpan[] = [];
  const knownFiles = options.knownRepoFiles ?? new Set<string>();

  if (isJsTs) {
    try {
      const ast = babelParser.parse(content, {
        sourceType: 'unambiguous',
        plugins: ['typescript', 'jsx'],
        errorRecovery: true,
      });

      traverse(ast, {
        ImportDeclaration(p) {
          const src = p.node.source?.value;
          if (src) {
            addEdge(fileNodeId, resolveRepoImport(posixPath, src, knownFiles), 'IMPORTS');
          }
        },
        CallExpression(p) {
          if (
            p.node.callee?.type === 'Identifier' &&
            p.node.callee.name === 'require' &&
            p.node.arguments &&
            p.node.arguments.length === 1 &&
            p.node.arguments[0].type === 'StringLiteral' &&
            typeof p.node.arguments[0].value === 'string'
          ) {
            addEdge(
              fileNodeId,
              resolveRepoImport(posixPath, p.node.arguments[0].value, knownFiles),
              'IMPORTS'
            );
          }
        },
      });

      const preambleLines: string[] = [];
      let preambleStart = 1;
      let preambleEnd = 0;

      for (const stmt of ast.program.body) {
        const loc = stmt.loc;
        if (!loc) continue;

        const targetNode =
          stmt.type === 'ExportNamedDeclaration' && stmt.declaration ? stmt.declaration : stmt;

        const isMajorDecl =
          targetNode.type === 'FunctionDeclaration' ||
          targetNode.type === 'ClassDeclaration' ||
          (targetNode.type === 'VariableDeclaration' &&
            targetNode.declarations?.some(
              (d) =>
                d.init?.type === 'ArrowFunctionExpression' ||
                d.init?.type === 'FunctionExpression' ||
                d.init?.type === 'ClassExpression'
            ));

        if (!isMajorDecl) {
          const slice = lines.slice(loc.start.line - 1, loc.end.line).join('\n');
          if (preambleEnd === 0) preambleStart = loc.start.line;
          preambleLines.push(slice);
          preambleEnd = loc.end.line;
          continue;
        }

        if (preambleLines.length > 0) {
          spans.push(
            ...splitLargeTextByLineBlocks(
              preambleLines.join('\n').split('\n'),
              preambleStart,
              'preamble',
              `${posixPath} > module`,
              options.countTokens
            )
          );
          preambleLines.length = 0;
          preambleEnd = 0;
        }

        const symName = extractDeclName(targetNode) ?? `block_${loc.start.line}`;
        const sectionKey = `sym:${symName}@L${loc.start.line}`;
        const headingPath = `${posixPath} > ${symName}`;
        const symNodeId = `sym:${posixPath}::${symName}`;

        nodes.push({
          nodeId: symNodeId,
          nodeType: 'symbol',
          label: symName,
          parentSectionKey: sectionKey,
        });
        addEdge(fileNodeId, symNodeId, 'DEFINES');

        const blockText = lines.slice(loc.start.line - 1, loc.end.line).join('\n');
        if (
          targetNode.type === 'ClassDeclaration' &&
          options.countTokens(blockText) > MAX_PARENT_WORDPIECES &&
          targetNode.body &&
          'body' in targetNode.body &&
          Array.isArray(targetNode.body.body)
        ) {
          let pendingFieldLines: string[] = [];
          let pendingFieldStart = 0;

          for (const member of targetNode.body.body) {
            if (!member.loc) continue;
            const mText = lines.slice(member.loc.start.line - 1, member.loc.end.line).join('\n');
            const isSmallProp =
              (member.type === 'ClassProperty' || member.type === 'PropertyDefinition') &&
              options.countTokens(mText) < 40;

            if (isSmallProp) {
              if (pendingFieldStart === 0) pendingFieldStart = member.loc.start.line;
              pendingFieldLines.push(mText);
              continue;
            }

            const combinedText =
              pendingFieldLines.length > 0
                ? `${pendingFieldLines.join('\n')}\n${mText}`
                : mText;
            const combinedStart =
              pendingFieldLines.length > 0 ? pendingFieldStart : member.loc.start.line;
            pendingFieldLines = [];
            pendingFieldStart = 0;

            const mName = member.key?.name ?? `member_${member.loc.start.line}`;
            const mKey = `sym:${symName}.${mName}@L${member.loc.start.line}`;
            const mNodeId = `sym:${posixPath}::${symName}.${mName}`;
            nodes.push({
              nodeId: mNodeId,
              nodeType: 'symbol',
              label: `${symName}.${mName}`,
              parentSectionKey: mKey,
            });
            addEdge(fileNodeId, mNodeId, 'DEFINES');
            spans.push(
              ...splitLargeTextByLineBlocks(
                combinedText.split('\n'),
                combinedStart,
                mKey,
                `${posixPath} > ${symName}.${mName}`,
                options.countTokens
              )
            );
          }

          if (pendingFieldLines.length > 0) {
            spans.push(
              ...splitLargeTextByLineBlocks(
                pendingFieldLines.join('\n').split('\n'),
                pendingFieldStart,
                `sym:${symName}.fields@L${pendingFieldStart}`,
                `${posixPath} > ${symName}`,
                options.countTokens
              )
            );
          }
        } else {
          spans.push(
            ...splitLargeTextByLineBlocks(
              blockText.split('\n'),
              loc.start.line,
              sectionKey,
              headingPath,
              options.countTokens
            )
          );
        }
      }

      if (preambleLines.length > 0) {
        spans.push(
          ...splitLargeTextByLineBlocks(
            preambleLines.join('\n').split('\n'),
            preambleStart,
            'preamble',
            `${posixPath} > module`,
            options.countTokens
          )
        );
      }
    } catch {
      spans.push(
        ...splitLargeTextByLineBlocks(lines, 1, 'module', posixPath, options.countTokens)
      );
    }
  } else {
    // Non-JS/TS (Python, Shell, SQL, etc.): split along top-level function/class headers.
    const boundaryRe = /^(?:def |async def |class |[A-Za-z_]\w*\s*\(\)\s*\{)/;
    let blockStart = 0;
    let blockName = 'module';

    for (let i = 0; i < lines.length; i++) {
      if (i > blockStart && boundaryRe.test(lines[i])) {
        const slice = lines.slice(blockStart, i);
        spans.push(
          ...splitLargeTextByLineBlocks(
            slice,
            blockStart + 1,
            `${blockName}@L${blockStart + 1}`,
            `${posixPath} > ${blockName}`,
            options.countTokens
          )
        );
        blockStart = i;
        blockName = lines[i].trim().split(/[\s(:{]/)[1] || lines[i].trim().split(/[\s(:{]/)[0] || `L${i + 1}`;
      }
    }
    const tail = lines.slice(blockStart);
    if (tail.length > 0) {
      spans.push(
        ...splitLargeTextByLineBlocks(
          tail,
          blockStart + 1,
          `${blockName}@L${blockStart + 1}`,
          `${posixPath} > ${blockName}`,
          options.countTokens
        )
      );
    }
  }

  if (spans.length === 0) {
    spans.push({
      sectionKey: 'module',
      headingPath: posixPath,
      startLine: 1,
      endLine: lines.length,
      content,
    });
  }

  const parents = finalizeParents(
    spans,
    {
      tier: options.tier,
      sourceKind: 'code',
      version: options.version,
      canonicalUri: posixPath,
    },
    options.countTokens
  );

  return {
    title: path.posix.basename(posixPath),
    contentHash,
    parents,
    nodes,
    edges,
  };
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section';
}

interface MarkdownBlock {
  readonly kind: 'paragraph' | 'fence' | 'table';
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

function splitMarkdownIntoAtomicBlocks(lines: readonly string[], startLineOffset: number): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    if (lines[i].trim() === '') {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = lines[i].match(/^(\s*)(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[2][0];
      const len = fenceMatch[2].length;
      const closeRe = new RegExp(`^\\s*${marker}{${len},}\\s*$`);
      const start = i;
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({
        kind: 'fence',
        startLine: startLineOffset + start,
        endLine: startLineOffset + i - 1,
        text: lines.slice(start, i).join('\n'),
      });
      continue;
    }

    // Markdown table block
    if (/^\s*\|.*\|/.test(lines[i])) {
      const start = i;
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        i++;
      }
      blocks.push({
        kind: 'table',
        startLine: startLineOffset + start,
        endLine: startLineOffset + i - 1,
        text: lines.slice(start, i).join('\n'),
      });
      continue;
    }

    // Paragraph / list block up to blank line, fence, or table
    const start = i;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(\s*)(`{3,}|~{3,})/.test(lines[i]) &&
      !/^\s*\|.*\|/.test(lines[i])
    ) {
      i++;
    }
    blocks.push({
      kind: 'paragraph',
      startLine: startLineOffset + start,
      endLine: startLineOffset + i - 1,
      text: lines.slice(start, i).join('\n'),
    });
  }

  return blocks;
}

function coalesceMarkdownBlocks(
  lines: readonly string[],
  startLineOffset: number,
  sectionKey: string,
  headingPath: string,
  countTokens: TokenCounter
): RawSpan[] {
  const blocks = splitMarkdownIntoAtomicBlocks(lines, startLineOffset);
  if (blocks.length === 0) return [];

  const spans: RawSpan[] = [];
  let acc: MarkdownBlock[] = [];
  let part = 1;

  for (const blk of blocks) {
    const candidate = [...acc, blk].map((b) => b.text).join('\n\n');
    if (countTokens(candidate) > MAX_PARENT_WORDPIECES && acc.length > 0) {
      spans.push({
        sectionKey: part === 1 ? sectionKey : `${sectionKey}:p${part}`,
        headingPath,
        startLine: acc[0].startLine,
        endLine: acc[acc.length - 1].endLine,
        content: acc.map((b) => b.text).join('\n\n'),
      });
      part++;
      acc = [blk];
    } else {
      acc.push(blk);
    }
  }

  if (acc.length > 0) {
    spans.push({
      sectionKey: part === 1 ? sectionKey : `${sectionKey}:p${part}`,
      headingPath,
      startLine: acc[0].startLine,
      endLine: acc[acc.length - 1].endLine,
      content: acc.map((b) => b.text).join('\n\n'),
    });
  }

  return spans;
}

export function chunkMarkdownFile(
  relPath: string,
  rawContent: string,
  options: {
    readonly tier: TrustTier;
    readonly sourceKind: SourceKind;
    readonly version: string;
    readonly knownRepoFiles?: ReadonlySet<string>;
    readonly countTokens: TokenCounter;
  }
): ChunkedDocument {
  const posixPath = toPosixRelPath(relPath);
  const content = normalizeContent(rawContent);
  const contentHash = sha256Hex(content);
  const lines = content.split('\n');
  const fileNodeId = `file:${posixPath}`;

  const primaryNodeType: NodeType =
    options.sourceKind === 'skill'
      ? 'skill'
      : options.sourceKind === 'adr'
        ? 'adr'
        : 'file';

  const nodes: GraphNodeInput[] = [
    { nodeId: fileNodeId, nodeType: primaryNodeType, label: posixPath },
  ];
  const edges: GraphEdgeInput[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (sourceId: string, targetId: string, edgeType: EdgeType): void => {
    if (sourceId === targetId) return;
    const k = `${sourceId}|${targetId}|${edgeType}`;
    if (!edgeKeys.has(k)) {
      edgeKeys.add(k);
      edges.push({ sourceId, targetId, edgeType });
    }
  };

  const spans: RawSpan[] = [];
  let lineIdx = 0;
  let title = path.posix.basename(posixPath, '.md');

  // Parse YAML frontmatter if present.
  if (lines[0]?.trim() === '---') {
    let endFm = -1;
    for (let j = 1; j < lines.length; j++) {
      if (lines[j].trim() === '---') {
        endFm = j;
        break;
      }
    }
    if (endFm > 0) {
      const fmLines = lines.slice(1, endFm);
      const fmText = fmLines.join('\n').trim();
      const nameMatch = fmText.match(/^name:\s*["']?(.+?)["']?\s*$/m);
      if (nameMatch) title = nameMatch[1].trim();
      if (fmText.length > 0) {
        spans.push({
          sectionKey: 'frontmatter',
          headingPath: `${title} > frontmatter`,
          startLine: 1,
          endLine: endFm + 1,
          content: fmText,
        });
      }
      lineIdx = endFm + 1;
    }
  }

  // Heading-tree traversal respecting fenced code blocks.
  // Parent sections split at H1/H2 boundaries; H3/H4 subsections stay nested inside their H2 parent
  // (up to MAX_PARENT_WORDPIECES) to preserve surrounding context and prevent tiny stub duplication.
  const headingStack: { level: number; text: string }[] = [];
  let sectionStart = lineIdx;
  let currentKey = 'intro';
  let currentHeadingPath = title;
  let inFence = false;
  let fenceMarker = '';
  const pendingSectionNodes: { key: string; label: string }[] = [];

  const hasSubstantiveBody = (secLines: readonly string[]): boolean =>
    secLines.some((l) => {
      const t = l.trim();
      return t.length > 0 && !/^#{1,6}\s+/.test(t) && !/^-{3,}$/.test(t);
    });

  const flushSection = (endExclusive: number): boolean => {
    if (endExclusive <= sectionStart) return false;
    const secLines = lines.slice(sectionStart, endExclusive);
    if (!hasSubstantiveBody(secLines)) {
      return false;
    }

    const produced = coalesceMarkdownBlocks(
      secLines,
      sectionStart + 1,
      currentKey,
      currentHeadingPath,
      options.countTokens
    );
    spans.push(...produced);

    if (produced.length > 0 && currentKey !== 'intro') {
      const secNodeId = `sec:${posixPath}#${currentKey}`;
      nodes.push({
        nodeId: secNodeId,
        nodeType: 'section',
        label: currentHeadingPath,
        parentSectionKey: produced[0].sectionKey,
      });
      addEdge(fileNodeId, secNodeId, 'CONTAINS');
    }

    if (produced.length > 0) {
      for (const sub of pendingSectionNodes) {
        const subNodeId = `sec:${posixPath}#${sub.key}`;
        nodes.push({
          nodeId: subNodeId,
          nodeType: 'section',
          label: sub.label,
          parentSectionKey: produced[0].sectionKey,
        });
        addEdge(fileNodeId, subNodeId, 'CONTAINS');
      }
      pendingSectionNodes.length = 0;
    }
    return true;
  };

  for (let i = lineIdx; i < lines.length; i++) {
    const line = lines[i];
    const fenceStart = line.match(/^(\s*)(`{3,}|~{3,})/);
    if (!inFence && fenceStart) {
      inFence = true;
      fenceMarker = fenceStart[2][0].repeat(fenceStart[2].length);
      continue;
    }
    if (inFence) {
      const closeRe = new RegExp(`^\\s*${fenceMarker[0]}{${fenceMarker.length},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceMarker = '';
      }
      continue;
    }

    const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].replace(/\s+#+$/, '').trim();
      if (level === 1 && title === path.posix.basename(posixPath, '.md')) {
        title = text;
      }

      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });

      const nextHeadingPath = `${posixPath} > ${headingStack.map((h) => h.text).join(' > ')}`;
      const nextKey = `h${level}:${slugifyHeading(text)}@L${i + 1}`;

      if (level <= 2) {
        const flushed = flushSection(i);
        // If previous section was heading-only (e.g. `# Title` right before `## Section`), keep it attached!
        if (flushed) {
          sectionStart = i;
        }
        currentHeadingPath = nextHeadingPath;
        currentKey = nextKey;
      } else {
        pendingSectionNodes.push({ key: nextKey, label: nextHeadingPath });
      }
    }
  }

  flushSection(lines.length);

  // Extract structural REFERENCES / SUPERSEDES / REQUIRES_SKILL edges using unified file:<relpath> IDs.
  const knownFiles = options.knownRepoFiles ?? new Set<string>();
  const linkRe = /\[[^\]]+\]\(([^)#?\s]+)(?:#[^)]*)?\)/g;
  const fromDir = path.posix.dirname(posixPath);
  let match: RegExpExecArray | null;

  while ((match = linkRe.exec(content)) !== null) {
    const rawTarget = match[1];
    if (/^(https?:|mailto:|data:)/i.test(rawTarget)) continue;
    const normalizedTarget = path.posix.normalize(
      rawTarget.startsWith('/') ? rawTarget.slice(1) : path.posix.join(fromDir, rawTarget)
    );
    addEdge(fileNodeId, `file:${normalizedTarget}`, 'REFERENCES');
  }

  const repoPathRe = /`((?:src|docs|skills|evals|scripts|config)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)`/g;
  while ((match = repoPathRe.exec(content)) !== null) {
    addEdge(fileNodeId, `file:${match[1]}`, 'REFERENCES');
  }

  const skillRefRe = /skills\/([a-z0-9-]+)(?:\/SKILL\.md)?/g;
  while ((match = skillRefRe.exec(content)) !== null) {
    const candidate = `skills/${match[1]}/SKILL.md`;
    const targetId = knownFiles.size === 0 || knownFiles.has(candidate)
      ? `file:${candidate}`
      : `skill:${match[1]}`;
    addEdge(fileNodeId, targetId, 'REQUIRES_SKILL');
  }

  if (options.sourceKind === 'adr') {
    const supersedesRe = /Supersedes\s+(?:\[[^\]]*\]\(([^)]+)\)|`?(\d{4}[^`\s)]*\.md)`?)/gi;
    while ((match = supersedesRe.exec(content)) !== null) {
      const target = match[1] || match[2];
      if (target) {
        const resolved = target.includes('/')
          ? path.posix.normalize(path.posix.join(fromDir, target))
          : `docs/adr/${target}`;
        addEdge(fileNodeId, `file:${resolved}`, 'SUPERSEDES');
      }
    }
  }

  const parents = finalizeParents(
    spans,
    {
      tier: options.tier,
      sourceKind: options.sourceKind,
      version: options.version,
      canonicalUri: posixPath,
    },
    options.countTokens
  );

  return {
    title,
    contentHash,
    parents,
    nodes,
    edges,
  };
}
