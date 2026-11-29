/**
 * API Execution Service
 * Handles Format-3 flow execution with run tracking, typed artifacts,
 * Release-profile AOT compilation, TTL expiration, and cancellation.
 */

import { eq, and, lt, inArray, desc } from 'drizzle-orm';
import {
  db,
  runs,
  runArtifacts,
  type NewRun,
  type NewRunArtifact,
  type RunRecord,
} from '../db/index.js';
import type { FlowData, FlowLike, SchematicExportFormat } from '@flow/core';
import type {
  Run,
  RunStatus,
  RunError,
  RunArtifact,
  RunExecutionStats,
  NodeRunResult,
  RunLog,
  ExecuteOptions,
} from 'shared';
import { mimeForFormat, parseServerFlow } from './flowExecutor.js';
import {
  runInExecutionWorker,
  ExecutionCancelledError,
  EXECUTION_WORKER_GRACE_MS,
  type FlowWorkerResult,
} from './workerExecutor.js';

export type ExecuteFlowServiceOptions = ExecuteOptions & {
  runId?: string;
  apiKeyId?: string;
  clientIp?: string;
  userAgent?: string;
  flowApiId?: string;
  /** Skip SQLite persistence (for stateless ad-hoc runs). */
  ephemeral?: boolean;
};

const SCHEMATIC_FORMATS = new Set<string>(['schem', 'litematic', 'mcstructure', 'snapshot']);

function normalizeSchematicFormat(fmt?: string): SchematicExportFormat | undefined {
  return fmt && SCHEMATIC_FORMATS.has(fmt) ? (fmt as SchematicExportFormat) : undefined;
}

/**
 * Service for executing flows and managing runs
 */
export class ExecutionService {
  private static instance: ExecutionService;
  private cleanupInterval: ReturnType<typeof setInterval> | null = null;
  /** Kill switches for in-flight runs (terminates the execution worker). */
  private activeKills = new Map<string, () => void>();
  /** Ephemeral per-run stats cache (not stored as separate DB column to keep schema backward-compatible). */
  private runStats = new Map<string, RunExecutionStats>();

  private constructor() {}

  static getInstance(): ExecutionService {
    if (!ExecutionService.instance) {
      ExecutionService.instance = new ExecutionService();
    }
    return ExecutionService.instance;
  }

  /** Start the cleanup scheduler for expired runs */
  startCleanupScheduler(intervalMs: number = 60000) {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }

    this.cleanupInterval = setInterval(() => {
      this.cleanupExpiredRuns().catch(console.error);
    }, intervalMs);
    (this.cleanupInterval as { unref?: () => void }).unref?.();

    this.cleanupExpiredRuns().catch(console.error);
  }

  /** Stop the cleanup scheduler */
  stopCleanupScheduler() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  /** Clean up expired runs and their artifacts */
  async cleanupExpiredRuns(): Promise<number> {
    const now = new Date();
    const expiredRuns = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          lt(runs.expiresAt, now),
          inArray(runs.status, ['completed', 'failed', 'cancelled', 'timeout']),
        ),
      );

    if (expiredRuns.length === 0) return 0;

    const expiredIds = expiredRuns.map((r) => r.id);
    for (const id of expiredIds) this.runStats.delete(id);

    await db.delete(runArtifacts).where(inArray(runArtifacts.runId, expiredIds));

    await db
      .update(runs)
      .set({
        status: 'expired',
        outputs: null,
        nodeResults: null,
        logs: null,
      })
      .where(inArray(runs.id, expiredIds));

    console.log(`[Cleanup] Expired ${expiredRuns.length} runs`);
    return expiredRuns.length;
  }

  /** Create a new run record */
  async createRun(
    flowId: string,
    inputs: Record<string, unknown>,
    options: {
      flowApiId?: string;
      apiKeyId?: string;
      clientIp?: string;
      userAgent?: string;
      ttl?: number;
    } = {},
  ): Promise<string> {
    const runId = crypto.randomUUID();
    const now = new Date();
    const ttl = options.ttl || 3600;
    const expiresAt = new Date(now.getTime() + ttl * 1000);

    // Strip large binary Uint8Array payloads when storing inputs metadata in SQLite
    const storableInputs = JSON.stringify(inputs, (_k, v) =>
      v instanceof Uint8Array ? { kind: 'bytes', byteLength: v.byteLength } : v,
    );

    const newRun: NewRun = {
      id: runId,
      flowId,
      flowApiId: options.flowApiId,
      apiKeyId: options.apiKeyId,
      clientIp: options.clientIp,
      userAgent: options.userAgent,
      status: 'pending',
      createdAt: now,
      ttl,
      expiresAt,
      inputs: storableInputs,
    };

    await db.insert(runs).values(newRun);
    return runId;
  }

  /** Update run status */
  async updateRunStatus(
    runId: string,
    status: RunStatus,
    updates: {
      progress?: number;
      currentNode?: string;
      outputs?: Record<string, unknown>;
      error?: RunError;
      nodeResults?: Record<string, NodeRunResult>;
      logs?: RunLog[];
      executionTimeMs?: number;
    } = {},
  ): Promise<void> {
    const updateData: Partial<RunRecord> = { status };

    if (status === 'running' && !updates.progress) {
      updateData.startedAt = new Date();
    }

    if (['completed', 'failed', 'cancelled', 'timeout'].includes(status)) {
      updateData.completedAt = new Date();
    }

    if (updates.progress !== undefined) updateData.progress = updates.progress;
    if (updates.currentNode !== undefined) updateData.currentNode = updates.currentNode;
    if (updates.outputs !== undefined) updateData.outputs = JSON.stringify(updates.outputs);
    if (updates.error !== undefined) updateData.error = JSON.stringify(updates.error);
    if (updates.nodeResults !== undefined) updateData.nodeResults = JSON.stringify(updates.nodeResults);
    if (updates.logs !== undefined) updateData.logs = JSON.stringify(updates.logs);
    if (updates.executionTimeMs !== undefined) updateData.executionTimeMs = updates.executionTimeMs;

    await db.update(runs).set(updateData).where(eq(runs.id, runId));
  }

  /** Add artifacts to a run */
  async addArtifacts(runId: string, artifacts: Omit<RunArtifact, 'id'>[]): Promise<RunArtifact[]> {
    const now = new Date();
    const created: RunArtifact[] = artifacts.map((a) => ({
      ...a,
      id: crypto.randomUUID(),
    }));

    const rows: NewRunArtifact[] = created.map((a) => ({
      id: a.id,
      runId,
      name: a.name,
      type: a.type,
      format: a.format,
      size: a.size,
      data: a.data,
      createdAt: now,
    }));

    if (rows.length > 0) {
      await db.insert(runArtifacts).values(rows);
    }
    return created;
  }

  /** Get a run by ID */
  async getRun(runId: string): Promise<Run | null> {
    const record = await db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!record) return null;

    const artifacts = await db.select().from(runArtifacts).where(eq(runArtifacts.runId, runId));
    return this.recordToRun(record, artifacts);
  }

  /** List runs with pagination (newest first) */
  async listRuns(
    options: {
      flowId?: string;
      flowApiId?: string;
      status?: RunStatus[];
      page?: number;
      pageSize?: number;
    } = {},
  ): Promise<{ runs: Run[]; total: number }> {
    const page = Math.max(1, options.page || 1);
    const pageSize = Math.min(100, Math.max(1, options.pageSize || 20));
    const offset = (page - 1) * pageSize;

    const conditions = [];
    if (options.flowId) conditions.push(eq(runs.flowId, options.flowId));
    if (options.flowApiId) conditions.push(eq(runs.flowApiId, options.flowApiId));
    if (options.status && options.status.length > 0) {
      conditions.push(inArray(runs.status, options.status));
    }

    const base = db.select().from(runs);
    const filtered = conditions.length > 0 ? base.where(and(...conditions)) : base;
    const allResults = await filtered.orderBy(desc(runs.createdAt));
    const total = allResults.length;
    const results = allResults.slice(offset, offset + pageSize);

    return {
      runs: results.map((r) => this.recordToRun(r, [])),
      total,
    };
  }

  /**
   * Execute a Format-3 flow (or `.flow` ZIP bundle) synchronously inside the
   * killable worker pool using the unified Psychoscript + Release AOT pipeline.
   */
  async executeFlowSync(
    flowSource: FlowData | FlowLike | string | Uint8Array,
    inputs: Record<string, unknown>,
    options: ExecuteFlowServiceOptions = {},
  ): Promise<Run> {
    const createdAt = Date.now();
    const persist = !options.ephemeral;

    // Parse & validate Format-3 early so invalid flows fail fast without
    // spawning a worker or leaving broken DB rows.
    const parsedFlow =
      flowSource instanceof Uint8Array || typeof flowSource === 'string'
        ? parseServerFlow(flowSource)
        : parseServerFlow(flowSource);

    const runId = persist
      ? options.runId ||
        (await this.createRun(parsedFlow.id, inputs, {
          flowApiId: options.flowApiId,
          apiKeyId: options.apiKeyId,
          clientIp: options.clientIp,
          userAgent: options.userAgent,
          ttl: options.ttl,
        }))
      : options.runId || crypto.randomUUID();

    const streamedLogs: RunLog[] = [];
    const timeout = options.timeout || 60_000;
    const startedAt = Date.now();

    try {
      if (persist) {
        await this.updateRunStatus(runId, 'running');
      }

      let workerResult: FlowWorkerResult;
      try {
        workerResult = await runInExecutionWorker<FlowWorkerResult>(
          {
            kind: 'flow',
            flow: flowSource instanceof Uint8Array ? flowSource : parsedFlow,
            inputs,
            timeout,
            strictInputs: options.strictInputs ?? true,
            trace: Boolean(options.trace),
            profile: options.profile,
            outputFormat: normalizeSchematicFormat(options.format),
          },
          {
            timeoutMs: timeout + EXECUTION_WORKER_GRACE_MS,
            registerKill: (kill) => this.activeKills.set(runId, kill),
            onEvent: (event) => {
              const payload = event.payload as Record<string, unknown>;
              if (event.event === 'log') {
                streamedLogs.push({
                  timestamp: (payload.timestamp as number) || Date.now(),
                  level: (payload.level as RunLog['level']) || 'info',
                  message: String(payload.message ?? ''),
                });
              } else if (event.event === 'progress' && persist) {
                const pct =
                  typeof payload.percent === 'number'
                    ? payload.percent
                    : typeof payload.fraction === 'number'
                      ? Math.round(payload.fraction * 100)
                      : undefined;
                if (pct !== undefined) {
                  this.updateRunStatus(runId, 'running', { progress: pct }).catch(() => {});
                }
              }
            },
          },
        );
      } finally {
        this.activeKills.delete(runId);
      }

      const executionTimeMs = Math.max(0, workerResult.endTime - workerResult.startTime);
      const finalLogs: RunLog[] =
        workerResult.logs.length > 0 ? workerResult.logs : streamedLogs;

      const nodeResults: Record<string, NodeRunResult> | undefined = workerResult.nodeResults
        ? Object.fromEntries(
            Object.entries(workerResult.nodeResults).map(([nodeId, nr]) => [
              nodeId,
              {
                nodeId: nr.nodeId,
                status: nr.status,
                executionTimeMs: nr.executionTimeMs,
                output: nr.output,
                error: nr.error,
              },
            ]),
          )
        : undefined;

      if (workerResult.stats) {
        this.runStats.set(runId, workerResult.stats);
        if (this.runStats.size > 500) {
          const oldest = this.runStats.keys().next().value;
          if (oldest !== undefined) this.runStats.delete(oldest);
        }
      }

      const artifactsToSave: Omit<RunArtifact, 'id'>[] = workerResult.artifacts.map((a) => ({
        name: a.name,
        type: a.type,
        format: a.format,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        data: a.base64,
      }));

      if (!persist) {
        const ephemeralArtifacts: RunArtifact[] = artifactsToSave.map((a) => ({
          ...a,
          id: crypto.randomUUID(),
        }));
        return {
          id: runId,
          flowId: parsedFlow.id || '',
          status: workerResult.status,
          progress: workerResult.status === 'completed' ? 100 : undefined,
          createdAt,
          startedAt,
          completedAt: Date.now(),
          ttl: options.ttl || 3600,
          inputs,
          outputs: workerResult.outputs,
          artifacts: ephemeralArtifacts,
          logs: finalLogs,
          nodeResults,
          stats: workerResult.stats,
          executionTimeMs,
          error: workerResult.error,
        };
      }

      if (artifactsToSave.length > 0) {
        await this.addArtifacts(runId, artifactsToSave);
      }

      if (workerResult.status === 'completed') {
        await this.updateRunStatus(runId, 'completed', {
          progress: 100,
          outputs: workerResult.outputs,
          nodeResults,
          logs: finalLogs,
          executionTimeMs,
        });
      } else if (workerResult.status === 'timeout') {
        await this.updateRunStatus(runId, 'timeout', {
          error: workerResult.error ?? {
            code: 'EXECUTION_TIMEOUT',
            message: 'Flow execution timed out.',
          },
          nodeResults,
          logs: finalLogs,
          executionTimeMs,
        });
      } else if (workerResult.status === 'cancelled') {
        await this.updateRunStatus(runId, 'cancelled', {
          nodeResults,
          logs: finalLogs,
          executionTimeMs,
        });
      } else {
        await this.updateRunStatus(runId, 'failed', {
          error: workerResult.error ?? {
            code: 'EXECUTION_FAILED',
            message: 'Flow execution failed.',
          },
          nodeResults,
          logs: finalLogs,
          executionTimeMs,
        });
      }

      const stored = (await this.getRun(runId))!;
      return stored;
    } catch (error) {
      const err = error as Error & { code?: string; details?: unknown };

      if (err instanceof ExecutionCancelledError || err.name === 'ExecutionCancelledError') {
        if (persist) {
          await this.updateRunStatus(runId, 'cancelled', { logs: streamedLogs });
          return (await this.getRun(runId))!;
        }
        return {
          id: runId,
          flowId: parsedFlow.id || '',
          status: 'cancelled',
          createdAt,
          startedAt,
          completedAt: Date.now(),
          ttl: options.ttl || 3600,
          inputs,
          logs: streamedLogs,
          executionTimeMs: Date.now() - startedAt,
        };
      }

      const isTimeout =
        err.code === 'EXECUTION_TIMEOUT' ||
        /timeout|timed out/i.test(err.message);
      const runError: RunError = {
        code: err.code || (isTimeout ? 'EXECUTION_TIMEOUT' : 'EXECUTION_FAILED'),
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      };
      const status: RunStatus = isTimeout ? 'timeout' : 'failed';

      if (persist) {
        await this.updateRunStatus(runId, status, {
          error: runError,
          logs: streamedLogs,
          executionTimeMs: Date.now() - startedAt,
        });
        return (await this.getRun(runId))!;
      }

      return {
        id: runId,
        flowId: parsedFlow.id || '',
        status,
        createdAt,
        startedAt,
        completedAt: Date.now(),
        ttl: options.ttl || 3600,
        inputs,
        logs: streamedLogs,
        error: runError,
        executionTimeMs: Date.now() - startedAt,
      };
    }
  }

  /** Execute a flow asynchronously (returns immediately with status/result URLs) */
  async executeFlowAsync(
    flow: FlowData | FlowLike | string | Uint8Array,
    inputs: Record<string, unknown>,
    options: Omit<ExecuteFlowServiceOptions, 'runId' | 'ephemeral'> = {},
  ): Promise<{ runId: string; statusUrl: string; resultUrl: string }> {
    const parsedFlow = parseServerFlow(flow);
    const runId = await this.createRun(parsedFlow.id, inputs, {
      flowApiId: options.flowApiId,
      apiKeyId: options.apiKeyId,
      clientIp: options.clientIp,
      userAgent: options.userAgent,
      ttl: options.ttl,
    });

    this.executeFlowSync(flow, inputs, { ...options, runId })
      .then(async (run) => {
        if (options.webhook && ['completed', 'failed', 'timeout'].includes(run.status)) {
          try {
            await fetch(options.webhook, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ run }),
            });
          } catch (err) {
            console.error(`Webhook call failed for run ${runId}:`, err);
          }
        }
      })
      .catch(console.error);

    const baseUrl = process.env.API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`;
    return {
      runId,
      statusUrl: `${baseUrl}/api/v1/runs/${runId}`,
      resultUrl: `${baseUrl}/api/v1/runs/${runId}/result`,
    };
  }

  /** Cancel a running execution (terminates its worker) */
  async cancelRun(runId: string): Promise<boolean> {
    const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run) return false;
    if (!['pending', 'running'].includes(run.status)) return false;

    const kill = this.activeKills.get(runId);
    if (kill) {
      this.activeKills.delete(runId);
      try {
        kill();
      } catch (err) {
        console.error(`Failed to kill worker for run ${runId}:`, err);
      }
    }

    await this.updateRunStatus(runId, 'cancelled');
    return true;
  }

  /** Convert database record to Run object */
  private recordToRun(
    record: RunRecord,
    artifactRecords: (typeof runArtifacts.$inferSelect)[],
  ): Run {
    const stats = this.runStats.get(record.id);
    return {
      id: record.id,
      flowId: record.flowId,
      flowApiId: record.flowApiId || undefined,
      apiKeyId: record.apiKeyId || undefined,
      clientIp: record.clientIp || undefined,
      userAgent: record.userAgent || undefined,
      status: record.status as RunStatus,
      progress: record.progress ?? undefined,
      currentNode: record.currentNode || undefined,
      createdAt: record.createdAt?.getTime() || Date.now(),
      startedAt: record.startedAt?.getTime(),
      completedAt: record.completedAt?.getTime(),
      ttl: record.ttl,
      expiresAt: record.expiresAt?.getTime(),
      inputs: record.inputs ? JSON.parse(record.inputs) : {},
      outputs: record.outputs ? JSON.parse(record.outputs) : undefined,
      error: record.error ? JSON.parse(record.error) : undefined,
      nodeResults: record.nodeResults ? JSON.parse(record.nodeResults) : undefined,
      logs: record.logs ? JSON.parse(record.logs) : undefined,
      executionTimeMs: record.executionTimeMs ?? undefined,
      ...(stats ? { stats } : {}),
      artifacts: artifactRecords.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type as 'schematic' | 'image' | 'data' | 'file',
        format: a.format,
        filename: `${a.name.replace(/\.[^.]+$/, '') || 'output'}.${a.format}`,
        mimeType: mimeForFormat(a.format),
        size: a.size,
        data: a.data || undefined,
        url: `/api/v1/runs/${record.id}/artifacts/${a.id}`,
      })),
    };
  }
}

export const executionService = ExecutionService.getInstance();
