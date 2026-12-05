#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const distCli = path.join(repoRoot, 'dist', 'src', 'cli', 'gravitas-cli.js');
const tsCli = path.join(repoRoot, 'src', 'cli', 'gravitas-cli.ts');

const useDist = fs.existsSync(distCli);
const res = spawnSync(
  useDist ? process.execPath : 'npx',
  useDist ? [distCli, 'stop-gate', ...process.argv.slice(2)] : ['tsx', tsCli, 'stop-gate', ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
process.exit(res.status ?? 2);
