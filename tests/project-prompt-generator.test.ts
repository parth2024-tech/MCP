import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as os from 'os';
import {
  generateProjectPrompt,
  validateConfig,
  findProjectConfig,
  estimateTokens,
  LIMITS,
  SCHEMA,
} from '../src/services/project-prompt-generator';

describe('ProjectPromptGenerator v3', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ase-prompt-gen-test-'));
  });

  afterEach(async () => {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  describe('validateConfig', () => {
    it('validates a complete valid configuration', () => {
      const valid = {
        name: 'test-suite',
        version: '1.0.0',
        description: 'Test project description',
        tech_stack: ['TypeScript 5.5', 'Vitest'],
        conventions: ['Named exports only'],
        never_do: ['Never use any'],
      };
      const res = validateConfig(valid);
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
    });

    it('rejects missing required fields', () => {
      const invalid = {
        name: 'broken',
        // description missing
        tech_stack: ['TypeScript'],
        conventions: ['Conventions'],
        never_do: ['Never'],
      };
      const res = validateConfig(invalid);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e: string) => e.includes('description'))).toBe(true);
    });

    it('treats empty array on required fields as a warning rather than fatal error', () => {
      const config = {
        name: 'test-app',
        description: 'Testing empty arrays',
        tech_stack: ['Node.js'],
        conventions: ['Rule 1'],
        never_do: [], // empty array
      };
      const res = validateConfig(config);
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
      expect(res.warnings.some((w: string) => w.includes('never_do') && w.includes('empty array'))).toBe(true);
    });

    it('provides fuzzy matching typo suggestions for unknown fields', () => {
      const config = {
        name: 'typo-test',
        description: 'Testing typos',
        tech_stack: ['Go'],
        conventions: ['Strict'],
        never_do: ['No hacks'],
        sprint_goals: 'Finish milestone', // typo for sprint_focus
      };
      const res = validateConfig(config);
      expect(res.warnings.some((w: string) => w.includes('sprint_goals') && w.includes('sprint_focus'))).toBe(true);
    });

    it('enforces string length limits', () => {
      const config = {
        name: 'a'.repeat(105), // max 100
        description: 'Valid',
        tech_stack: ['Go'],
        conventions: ['Strict'],
        never_do: ['No hacks'],
      };
      const res = validateConfig(config);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e: string) => e.includes('name') && e.includes('max 100'))).toBe(true);
    });
  });

  describe('estimateTokens', () => {
    it('accurately estimates ASCII and unicode token counts', () => {
      const ascii = 'abcd'; // 4 chars -> 1 token
      expect(estimateTokens(ascii)).toBe(1);

      const unicode = '你好世界'; // 4 unicode chars -> 4 tokens
      expect(estimateTokens(unicode)).toBe(4);
    });
  });

  describe('generateProjectPrompt', () => {
    it('returns structured result for existing valid project', async () => {
      const config = {
        name: 'AlphaCore',
        version: '2.4.0',
        description: 'High throughput pipeline engine',
        tech_stack: ['Rust', 'Tokio'],
        conventions: ['Zero unwrap in prod'],
        never_do: ['Never block the reactor'],
        sprint_focus: 'Optimize ring buffer latency',
        sprint_skills: ['performance-optimization'],
      };
      await fs.writeFile(path.join(tmpDir, '.ase-project.json'), JSON.stringify(config), 'utf8');

      // Create dummy .git to stop upward walk cleanly
      await fs.mkdir(path.join(tmpDir, '.git'));

      const res = await generateProjectPrompt(tmpDir);
      expect(res.ok).toBe(true);
      expect(res.project_name).toBe('AlphaCore');
      expect(res.prompt).toContain('# Project: AlphaCore');
      expect(res.prompt).toContain('## Current Sprint Focus');
      expect(res.prompt).toContain('## Hard Constraints');
      expect(res.prompt).toContain('- Never block the reactor');
      expect(res.prompt).toContain('## Communication & Engineering Standard');
      expect(res.prompt_token_estimate).toBeGreaterThan(0);
    });

    it('strips hidden control chars and bidi overrides from rendered prompt', async () => {
      const config = {
        name: 'Injected\u202E\u0000Project',
        description: 'Zero\u200Bwidth test',
        tech_stack: ['C++20'],
        conventions: ['Rule \u0007 bell'],
        never_do: ['Never leak'],
      };
      await fs.writeFile(path.join(tmpDir, '.ase-project.json'), JSON.stringify(config), 'utf8');
      await fs.mkdir(path.join(tmpDir, '.git'));

      const res = await generateProjectPrompt(tmpDir);
      expect(res.ok).toBe(true);
      expect(res.prompt).not.toContain('\u202E');
      expect(res.prompt).not.toContain('\u200B');
      expect(res.prompt).not.toContain('\u0000');
      expect(res.prompt).not.toContain('\u0007');
    });

    it('returns structured failure when .ase-project.json is missing', async () => {
      await fs.mkdir(path.join(tmpDir, '.git'));
      const res = await generateProjectPrompt(tmpDir);
      expect(res.ok).toBe(false);
      expect(res.code).toBe('NOT_FOUND');
      expect(res.error).toContain('No .ase-project.json found');
      expect(res.template).toBeDefined();
    });

    it('rejects files exceeding size limit', async () => {
      const giantContent = ' '.repeat(LIMITS.maxFileBytes + 1024);
      await fs.writeFile(path.join(tmpDir, '.ase-project.json'), giantContent, 'utf8');
      await fs.mkdir(path.join(tmpDir, '.git'));

      const res = await generateProjectPrompt(tmpDir);
      expect(res.ok).toBe(false);
      expect(res.code).toBe('FILE_TOO_LARGE');
    });
  });
});
