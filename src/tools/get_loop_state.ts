import { z } from 'zod';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { LoopStore, type BetterSqliteDb } from '../services/loop/loop-store';

const GetLoopStateSchema = z.object({
  run_id: z.string().trim().min(1).optional().describe('Canonical FSM loop run ID'),
  task_id: z.string().trim().min(1).optional().describe('Legacy task_id lookup (SQLite-only)'),
  session_id: z.string().trim().min(1).optional().describe('Optional code_loops write session ID'),
  include_checkpoints: z.boolean().optional().default(true),
  limit: z.number().int().min(1).max(200).optional().default(20),
});

type GetLoopStateArgs = z.infer<typeof GetLoopStateSchema>;

function safeParseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export default class GetLoopStateTool extends BaseTool<GetLoopStateArgs> {
  name = 'get_loop_state';
  description =
    'Read canonical loop_runs, loop_checkpoints, loop_failure_ledger, and linked DLQ hand-off state directly from SQLite ($ASE_HOME/orchestration.db) with zero Redis dependency.';
  schema = GetLoopStateSchema;

  private resolveLoopStore(context: ToolContext): { store: LoopStore; db: BetterSqliteDb } {
    const orchDb = context.container.resolve<{ getDB: () => BetterSqliteDb }>('OrchestrationDB');
    const db = orchDb.getDB();
    if (context.container.has('LoopStore')) {
      return { store: context.container.resolve<LoopStore>('LoopStore'), db };
    }
    const store = new LoopStore(db);
    context.container.register('LoopStore', store);
    return { store, db };
  }

  private lookupDlqHandoff(context: ToolContext, dlqId: number | null): Record<string, unknown> | null {
    if (dlqId === null || !context.container.has('DeadLetterQueue')) {
      return null;
    }
    try {
      const dlq = context.container.resolve<{
        getLoopHandoff?: (id: number) => {
          id: number;
          errorCode: string;
          errorMessage: string;
          createdAt: string;
          handoff: Record<string, unknown> | null;
        } | null;
      }>('DeadLetterQueue');
      const rec = dlq.getLoopHandoff?.(dlqId);
      if (rec) {
        return {
          id: rec.id,
          error_code: rec.errorCode,
          error_message: rec.errorMessage,
          created_at: rec.createdAt,
          handoff: rec.handoff,
        };
      }
    } catch {
      // Non-fatal if DLQ lookup fails
    }
    return null;
  }

  protected async execute(args: GetLoopStateArgs, context: ToolContext): Promise<Record<string, unknown>> {
    const { store, db } = this.resolveLoopStore(context);

    // 1. Canonical FSM run lookup by run_id
    if (args.run_id) {
      const run = store.getRun(args.run_id);
      if (!run) {
        return {
          found: false,
          run_id: args.run_id,
          run: null,
          checkpoints: [],
          failure_ledger: [],
          dlq_id: null,
          dlq_handoff: null,
        };
      }

      const checkpoints = args.include_checkpoints
        ? store.getCheckpoints(args.run_id).map((cp) => ({
            iteration: cp.iteration,
            seq: cp.seq,
            from_state: cp.fromState,
            to_state: cp.toState,
            tree_sha: cp.treeSha,
            progress_vector: safeParseJson(cp.progressVectorJson),
            error_fingerprint: cp.errorFingerprint,
            tokens_delta: cp.tokensDelta,
            created_at: cp.createdAt,
          }))
        : [];

      const failureLedger = store.getFailureLedger(args.run_id).map((f) => ({
        iteration: f.iteration,
        hypothesis: f.hypothesis,
        error_signature: f.errorSignature,
        ruled_out_reason: f.ruledOutReason,
        tree_sha: f.treeSha,
        reverted: f.reverted,
        created_at: f.createdAt,
      }));

      const dlqHandoff = this.lookupDlqHandoff(context, run.dlqId);

      return {
        found: true,
        run_id: run.runId,
        run: {
          run_id: run.runId,
          profile: run.profile,
          goal: run.goal,
          state: run.state,
          status: run.status,
          worktree_path: run.worktreePath,
          branch_name: run.branchName,
          base_sha: run.baseSha,
          best_tree_sha: run.bestTreeSha,
          current_tree_sha: run.currentTreeSha,
          iteration: run.iteration,
          max_iterations: run.maxIterations,
          deadline_at: run.deadlineAt,
          token_budget: run.tokenBudget,
          tokens_used: run.tokensUsed,
          web_calls_cap: run.webCallsCap,
          web_calls_used: run.webCallsUsed,
          termination_reason: run.terminationReason,
          dlq_id: run.dlqId,
          created_at: run.createdAt,
          updated_at: run.updatedAt,
        },
        checkpoints,
        failure_ledger: failureLedger,
        dlq_id: run.dlqId,
        dlq_handoff: dlqHandoff,
      };
    }

    // 2. Legacy task_id SQLite lookup (zero Redis dependency)
    if (args.task_id) {
      const taskLoops = db
        .prepare<[string], Record<string, unknown>>(
          'SELECT * FROM task_loops WHERE task_id = ? ORDER BY loop_number ASC'
        )
        .all(args.task_id);

      const codeLoops = args.session_id
        ? db
            .prepare<[string, string], Record<string, unknown>>(
              'SELECT * FROM code_loops WHERE task_id = ? AND session_id = ? ORDER BY loop_number ASC'
            )
            .all(args.task_id, args.session_id)
        : db
            .prepare<[string], Record<string, unknown>>(
              'SELECT * FROM code_loops WHERE task_id = ? ORDER BY loop_number ASC'
            )
            .all(args.task_id);

      const taskComplete =
        taskLoops.length === 5 &&
        (taskLoops[4] as { completed_at?: unknown }).completed_at != null;

      return {
        task_id: args.task_id,
        task_loops_completed: taskLoops.length,
        task_loops_remaining: Math.max(0, 5 - taskLoops.length),
        all_task_loops_done: taskComplete,
        task_loops: taskLoops,
        code_loops: codeLoops,
      };
    }

    // 3. Summary list of recent canonical loop_runs
    const runs = store.listRuns(args.limit).map((r) => ({
      run_id: r.runId,
      profile: r.profile,
      goal: r.goal,
      state: r.state,
      status: r.status,
      iteration: r.iteration,
      max_iterations: r.maxIterations,
      branch_name: r.branchName,
      best_tree_sha: r.bestTreeSha,
      termination_reason: r.terminationReason,
      dlq_id: r.dlqId,
      updated_at: r.updatedAt,
    }));

    return {
      count: runs.length,
      runs,
    };
  }
}
