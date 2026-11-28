import crypto from 'crypto';

const HIDDEN_UNICODE_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const FNV_OFFSET_64 = 14695981039346656037n;
const FNV_PRIME_64 = 1099511628211n;
const MASK_64 = 0xffffffffffffffffn;

function fnv1a64(input: string): bigint {
  let hash = FNV_OFFSET_64;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  return hash;
}

/**
 * Computes a deterministic 64-bit SimHash (16-char lowercase hex) over normalized
 * word unigrams and 3-word overlapping shingles for near-duplicate Tier 3 detection.
 */
export function computeSimHash64(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  if (words.length === 0) {
    return '0000000000000000';
  }

  const acc = new Int32Array(64);
  const addFeature = (feat: string, weight: number): void => {
    const h = fnv1a64(feat);
    for (let bit = 0; bit < 64; bit++) {
      if (((h >> BigInt(bit)) & 1n) === 1n) {
        acc[bit] += weight;
      } else {
        acc[bit] -= weight;
      }
    }
  };

  for (let i = 0; i < words.length; i++) {
    addFeature(words[i], 1);
    if (i + 2 < words.length) {
      addFeature(`${words[i]} ${words[i + 1]} ${words[i + 2]}`, 2);
    }
  }

  let out = 0n;
  for (let bit = 0; bit < 64; bit++) {
    if (acc[bit] > 0) {
      out |= 1n << BigInt(bit);
    }
  }
  return out.toString(16).padStart(16, '0');
}

export function hammingDistanceHex64(hexA: string, hexB: string): number {
  if (!/^[0-9a-f]{16}$/i.test(hexA) || !/^[0-9a-f]{16}$/i.test(hexB)) {
    return 64;
  }
  let x = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
  let dist = 0;
  while (x > 0n) {
    x &= x - 1n;
    dist++;
  }
  return dist;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code < 0x110000
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code < 0x110000
        ? String.fromCodePoint(code)
        : '';
    });
}

function convertHtmlTableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rMatch: RegExpExecArray | null;
  while ((rMatch = rowRe.exec(tableHtml)) !== null) {
    const cells: string[] = [];
    const cellRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
    let cMatch: RegExpExecArray | null;
    while ((cMatch = cellRe.exec(rMatch[1])) !== null) {
      const text = decodeHtmlEntities(cMatch[1].replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .replace(/\|/g, '\\|')
        .trim();
      cells.push(text);
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return '';

  const colCount = Math.max(...rows.map((r) => r.length));
  const normalizeRow = (r: string[]): string =>
    `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? '').join(' | ')} |`;

  const lines = [
    normalizeRow(rows[0]),
    `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`,
    ...rows.slice(1).map(normalizeRow),
  ];
  return `\n\n${lines.join('\n')}\n\n`;
}

export interface SanitizedTextResult {
  readonly title: string;
  readonly markdown: string;
  readonly contentHash: string;
  readonly simhash64: string;
}

/**
 * Deterministic, tool-less sanitizer that strips scripts, comments, boilerplate tags,
 * and hidden Unicode controls while preserving headings, fenced code blocks, and tables.
 */
export function sanitizeToCleanMarkdown(
  rawBody: string,
  contentType: string,
  fallbackTitle: string
): SanitizedTextResult {
  const cleanRaw = rawBody
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(HIDDEN_UNICODE_RE, '');

  const isHtml = /html|xml/i.test(contentType) && !/markdown/i.test(contentType);
  let title = fallbackTitle;
  let md: string;

  if (!isHtml) {
    // Scrub any embedded HTML comments even inside Markdown/plain text
    md = cleanRaw.replace(/<!--[\s\S]*?-->/g, '');
    const h1 = md.match(/^#\s+(.+?)\s*$/m);
    if (h1) title = h1[1].trim();
  } else {
    const titleMatch = cleanRaw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      const parsedTitle = decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ')).trim();
      if (parsedTitle.length > 0) title = parsedTitle;
    }

    // 1. Extract code fences & tables first into placeholders so tag stripping doesn't mangle them
    const preserved: string[] = [];
    const stash = (block: string): string => {
      const idx = preserved.length;
      preserved.push(block);
      return `\n\n@@ASE_PRESERVE_${idx}@@\n\n`;
    };

    let work = cleanRaw
      // Strip HTML comments and invisible/executable/boilerplate containers
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|noscript|svg|iframe|object|embed|template|nav|footer|header|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

    work = work.replace(
      /<pre\b[^>]*>(?:\s*<code\b([^>]*)>)?([\s\S]*?)(?:<\/code>\s*)?<\/pre>/gi,
      (_m, attrs: string = '', codeInner: string) => {
        const langMatch = attrs.match(/class\s*=\s*["'][^"']*language-([a-z0-9_+-]+)/i);
        const lang = langMatch ? langMatch[1] : '';
        const code = decodeHtmlEntities(codeInner.replace(/<[^>]+>/g, '')).trimEnd();
        return stash(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`);
      }
    );

    work = work.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (tbl) => {
      const mdTbl = convertHtmlTableToMarkdown(tbl);
      return mdTbl ? stash(mdTbl) : '';
    });

    work = work
      .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
        const hashes = '#'.repeat(Math.min(4, Number.parseInt(lvl, 10)));
        const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        return text ? `\n\n${hashes} ${text}\n\n` : '';
      })
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
        const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
        return text ? `\`${text.replace(/`/g, '')}\`` : '';
      })
      .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
        const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        return text ? `\n- ${text}` : '';
      })
      .replace(/<(?:p|div|section|article|blockquote|br|hr)\b[^>]*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');

    work = decodeHtmlEntities(work);
    work = work.replace(/@@ASE_PRESERVE_(\d+)@@/g, (_m, idxStr: string) => preserved[Number(idxStr)] ?? '');
    md = work;
  }

  // Final pass: strip any residual hidden Unicode and normalize spacing cleanly without touching fences
  md = md
    .replace(HIDDEN_UNICODE_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const contentHash = crypto.createHash('sha256').update(md, 'utf8').digest('hex');
  const simhash64 = computeSimHash64(md);

  return {
    title: title.replace(HIDDEN_UNICODE_RE, '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'untitled',
    markdown: md,
    contentHash,
    simhash64,
  };
}
