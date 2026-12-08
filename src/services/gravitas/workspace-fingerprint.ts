import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { canonicalizePath, computeFileSha256, sha256Hex } from './gravitas-policy';

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.cache', 'coverage', '.worktrees']);

function collectFilesRecursive(dir: string, root: string, out: Array<{ rel: string; sha256: string | null }>): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, root, out);
    } else if (entry.isFile()) {
      const rel = path.relative(root, full).replace(/\\/g, '/');
      out.push({ rel, sha256: computeFileSha256(full) });
    }
  }
}

function collectNonGitScopeSnapshot(repoRoot: string, scopes: readonly string[]): Array<{ rel: string; sha256: string | null }> {
  const rootCanonical = canonicalizePath('.', repoRoot);
  const files: Array<{ rel: string; sha256: string | null }> = [];
  const targets = scopes.length > 0 ? scopes : ['.'];

  for (const rawScope of targets) {
    const cleaned = rawScope.replace(/[/\\]\*\*?$/, '');
    const target = canonicalizePath(cleaned === '**' || cleaned === '*' ? '.' : cleaned, rootCanonical);
    try {
      const stat = fs.statSync(target);
      if (stat.isFile()) {
        files.push({
          rel: path.relative(rootCanonical, target).replace(/\\/g, '/'),
          sha256: computeFileSha256(target),
        });
      } else if (stat.isDirectory()) {
        collectFilesRecursive(target, rootCanonical, files);
      }
    } catch {
      // Target does not exist yet
    }
  }

  const deduped = new Map<string, string | null>();
  for (const f of files) {
    deduped.set(f.rel, f.sha256);
  }
  return Array.from(deduped.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([rel, sha256]) => ({ rel, sha256 }));
}

function isGitRepo(repoRoot: string): boolean {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Deterministic workspace fingerprint over tracked git diff + untracked files,
 * falling back to hashing scoped files directly when outside a git repo.
 */
export function computeWorkspaceFingerprint(
  repoRoot: string,
  allowedWriteScope: readonly string[] = [],
): string {
  if (!fs.existsSync(repoRoot)) {
    return sha256Hex({ missing_root: repoRoot });
  }

  if (isGitRepo(repoRoot)) {
    try {
      const status = execFileSync('git', ['status', '--porcelain', '-uall'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const diff = execFileSync('git', ['diff', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      });
      // Hash untracked files reported in porcelain status
      const untrackedHashes: Array<{ path: string; sha256: string | null }> = [];
      for (const line of status.split('\n')) {
        if (line.startsWith('?? ')) {
          const relPath = line.slice(3).trim();
          const full = path.join(repoRoot, relPath);
          untrackedHashes.push({ path: relPath, sha256: computeFileSha256(full) });
        }
      }
      const head = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }).trim();
      return sha256Hex({
        mode: 'git',
        head,
        status,
        diff,
        untracked: untrackedHashes,
      });
    } catch {
      // Fall back to snapshot if git HEAD does not exist (unborn branch) or fails
    }
  }

  return sha256Hex({
    mode: 'fs',
    files: collectNonGitScopeSnapshot(repoRoot, allowedWriteScope),
  });
}
