const Database = require('better-sqlite3');
import path from 'path';
import fs from 'fs';
import { ASEError } from '../utils/errors';
const { logger } = require('../utils/logger');
const { getAseLogsDir } = require('../utils/ase-home');

const DB_DIR = getAseLogsDir();
const DB_PATH = path.join(DB_DIR, 'dead_letters.db');

export interface DeadLetterEntry {
  id?: number;
  reqId: string;
  toolName: string;
  args: string; // JSON string
  errorCode: string;
  errorMessage: string;
  fingerprint: string;
  retryable: number; // 0 or 1
  createdAt: string;
  replayCount: number;
}

export class DeadLetterQueue {
  private db: any;

  constructor(dbPathOverride?: string) {
    const targetPath = dbPathOverride && dbPathOverride.trim() ? dbPathOverride.trim() : DB_PATH;
    if (targetPath !== ':memory:') {
      const targetDir = path.dirname(targetPath);
      try {
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
      } catch (err: any) {
        process.stderr.write(`DeadLetterQueue: Failed to create DB directory: ${err.message}\n`);
      }
    }

    this.db = new Database(targetPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this._initDb();
  }

  private _initDb() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dead_letters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        req_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args TEXT,
        error_code TEXT NOT NULL,
        error_message TEXT,
        fingerprint TEXT,
        retryable INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        replay_count INTEGER NOT NULL DEFAULT 0,
        handoff_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_dlq_fingerprint ON dead_letters(fingerprint);
      CREATE INDEX IF NOT EXISTS idx_dlq_created_at ON dead_letters(created_at);
    `);

    try {
      this.db.exec(`ALTER TABLE dead_letters ADD COLUMN handoff_json TEXT;`);
    } catch {
      // Ignore when column already exists
    }
  }

  /**
   * Persist structured loop hand-off diagnostics and return inserted DLQ row ID.
   */
  enqueueLoopHandoff(params: {
    runId: string;
    reasonCode: string;
    message: string;
    fingerprint: string;
    handoff: Record<string, unknown>;
  }): number | null {
    try {
      const info = this.db.prepare(`
        INSERT INTO dead_letters (req_id, tool_name, args, error_code, error_message, fingerprint, retryable, created_at, replay_count, handoff_json)
        VALUES (?, 'run_goal_loop', ?, ?, ?, ?, 0, ?, 0, ?)
      `).run(
        params.runId,
        JSON.stringify({ run_id: params.runId }),
        params.reasonCode,
        params.message,
        params.fingerprint,
        new Date().toISOString(),
        JSON.stringify(params.handoff)
      );
      return Number(info.lastInsertRowid);
    } catch (err: any) {
      logger.error('DLQ', `Failed to enqueue loop hand-off: ${err.message}`, {
        run_id: params.runId,
      });
      return null;
    }
  }

  getLoopHandoff(id: number): {
    readonly id: number;
    readonly errorCode: string;
    readonly errorMessage: string;
    readonly createdAt: string;
    readonly handoff: Record<string, unknown> | null;
  } | null {
    try {
      const row = this.db
        .prepare(
          'SELECT id, error_code, error_message, handoff_json, created_at FROM dead_letters WHERE id = ?'
        )
        .get(id) as
        | {
            id: number;
            error_code: string;
            error_message: string;
            handoff_json: string | null;
            created_at: string;
          }
        | undefined;
      if (!row) return null;
      let handoff: Record<string, unknown> | null = null;
      if (row.handoff_json) {
        try {
          handoff = JSON.parse(row.handoff_json) as Record<string, unknown>;
        } catch {
          handoff = null;
        }
      }
      return {
        id: row.id,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        createdAt: row.created_at,
        handoff,
      };
    } catch {
      return null;
    }
  }

  /**
   * Enqueue a failed tool call.
   */
  async enqueue(failed: {
    reqId: string;
    toolName: string;
    args: any;
    error: ASEError;
  }): Promise<void> {
    try {
      const argsStr = JSON.stringify(failed.args || {});
      const insert = this.db.prepare(`
        INSERT INTO dead_letters (req_id, tool_name, args, error_code, error_message, fingerprint, retryable, created_at, replay_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
      `);

      insert.run(
        failed.reqId,
        failed.toolName,
        argsStr,
        failed.error.code,
        failed.error.message,
        failed.error.fingerprint,
        failed.error.retryable ? 1 : 0,
        new Date().toISOString()
      );

      logger.info('DLQ', `Enqueued failed call to '${failed.toolName}' [${failed.error.code}]`, {
        req_id: failed.reqId,
        fingerprint: failed.error.fingerprint,
      });
    } catch (err: any) {
      logger.error('DLQ', `Failed to enqueue dead letter: ${err.message}`, {
        tool: failed.toolName,
        req_id: failed.reqId,
      });
    }
  }

  /**
   * Retrieve a list of dead letters.
   */
  list(limit = 100, offset = 0): DeadLetterEntry[] {
    try {
      const rows = this.db
        .prepare(`
          SELECT id, req_id as reqId, tool_name as toolName, args, error_code as errorCode,
                 error_message as errorMessage, fingerprint, retryable, created_at as createdAt,
                 replay_count as replayCount
          FROM dead_letters
          ORDER BY id DESC
          LIMIT ? OFFSET ?
        `)
        .all(limit, offset) as DeadLetterEntry[];
      return rows;
    } catch (err: any) {
      logger.error('DLQ', `Failed to list dead letters: ${err.message}`);
      return [];
    }
  }

  /**
   * Delete a dead letter by id.
   */
  delete(id: number): boolean {
    try {
      const result = this.db.prepare('DELETE FROM dead_letters WHERE id = ?').run(id);
      return result.changes > 0;
    } catch (err: any) {
      logger.error('DLQ', `Failed to delete dead letter ${id}: ${err.message}`);
      return false;
    }
  }

  /**
   * Increment replay count.
   */
  incrementReplay(id: number): void {
    try {
      this.db.prepare('UPDATE dead_letters SET replay_count = replay_count + 1 WHERE id = ?').run(id);
    } catch (err: any) {
      logger.error('DLQ', `Failed to increment replay count for ${id}: ${err.message}`);
    }
  }

  /**
   * Purge old entries older than 7 days.
   */
  purge(days = 7): number {
    try {
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const result = this.db.prepare('DELETE FROM dead_letters WHERE created_at < ?').run(cutoff);
      if (result.changes > 0) {
        logger.info('DLQ', `Purged ${result.changes} old dead letter entries older than ${days} days`);
      }
      return result.changes;
    } catch (err: any) {
      logger.error('DLQ', `Failed to purge old dead letters: ${err.message}`);
      return 0;
    }
  }

  /**
   * Close SQLite DB.
   */
  close() {
    try {
      this.db.close();
      logger.info('DLQ', 'Dead Letter Queue SQLite database closed gracefully');
    } catch (err: any) {
      logger.error('DLQ', `Failed to close database: ${err.message}`);
    }
  }
}
