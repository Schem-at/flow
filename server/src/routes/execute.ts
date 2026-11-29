/**
 * Execution API routes
 *
 * User code (scripts and Format-3 flows) is NEVER executed on the main server
 * thread: every execution runs inside a killable Bun worker via
 * `runInExecutionWorker` using the unified Psychoscript + Release AOT pipeline.
 */

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import {
  db,
  flows,
  executions,
  schematics,
  type NewExecution,
  type NewSchematic,
} from '../db/index.js';
import type { CompileProfile, FlowData, FlowLike, SchematicExportFormat } from '@flow/core';
import { FlowExecutionError, parseServerFlow } from '../services/flowExecutor.js';
import { parseToolTimeoutMs, QueueFullError, toolJobStore } from '../services/toolJobs.js';
import {
  runInExecutionWorker,
  EXECUTION_WORKER_GRACE_MS,
  type FlowWorkerResult,
  type ScriptWorkerResult,
} from '../services/workerExecutor.js';

const executeRouter = new Hono();

/**
 * Internal Laravel-to-Flow adapter (synchronous). Runs through the same job
 * store as /api/tool-jobs — same Worker isolation, limits, skin prefetch and
 * outputs[] — and keeps the legacy single-file `output` for old callers.
 */
executeRouter.post('/tool', async (c) => {
  const body = await c.req.json();
  if (!body.graph || !Array.isArray(body.graph.nodes) || !Array.isArray(body.graph.edges)) {
    return c.json({ success: false, error: 'A Flow graph is required.', code: 'validation' }, 422);
  }
  const store = toolJobStore();
  let id: string;
  try {
    id = store.submit('legacy-sync', {
      graph: body.graph,
      inputs: body.inputs ?? {},
      timeoutMs: parseToolTimeoutMs(body.timeout ?? body.graph?.metadata?.tool?.timeout),
    }).id;
  } catch (error) {
    if (error instanceof QueueFullError) {
      c.header('Retry-After', '5');
      return c.json({ success: false, error: error.message, code: 'backend_unavailable' }, 429);
    }
    throw error;
  }
  const cancel = () => store.cancel(id);
  c.req.raw.signal.addEventListener('abort', cancel, { once: true });
  try {
    const job = await store.wait(id);
    if (job.status === 'done') {
      return c.json({ success: true, output: store.legacyOutput(id), outputs: job.outputs });
    }
    return c.json(
      {
        success: false,
        error: job.error?.message ?? 'Tool execution failed.',
        code: job.error?.code ?? 'execution_failed',
      },
      422,
    );
  } finally {
    c.req.raw.signal.removeEventListener('abort', cancel);
  }
});

/**
 * POST /api/execute - Execute a Format-3 flow (JSON `flowData`, saved `flowId`,
 * or `.flow` ZIP bundle via `application/zip` or base64 `bundle`).
 */
executeRouter.post('/', async (c) => {
  try {
    const contentType = (c.req.header('content-type') || '').toLowerCase();
    let flowSource: FlowLike | Uint8Array | undefined;
    let inputs: Record<string, unknown> | undefined;
    let timeout = 60_000;
    let trace = false;
    let profile: CompileProfile | undefined;
    let outputFormat: SchematicExportFormat | undefined;
    let strictInputs = true;
    let savedFlowId: string | undefined;

    if (
      contentType.includes('application/zip') ||
      contentType.includes('application/octet-stream')
    ) {
      flowSource = new Uint8Array(await c.req.arrayBuffer());
      trace = c.req.query('trace') === 'true' || c.req.query('trace') === '1';
      const fmt = c.req.query('format');
      if (fmt === 'schem' || fmt === 'litematic' || fmt === 'mcstructure' || fmt === 'snapshot') {
        outputFormat = fmt;
      }
    } else {
      const body = await c.req.json();
      const { flowData, flowId, bundle } = body;
      inputs = body.inputs;
      if (typeof body.timeout === 'number' && Number.isFinite(body.timeout) && body.timeout > 0) {
        timeout = Math.min(body.timeout, 300_000);
      }
      trace = Boolean(body.trace);
      if (body.profile === 'release' || body.profile === 'interactive') {
        profile = body.profile;
      }
      if (
        body.format === 'schem' ||
        body.format === 'litematic' ||
        body.format === 'mcstructure' ||
        body.format === 'snapshot'
      ) {
        outputFormat = body.format;
      }
      if (body.strictInputs === false) strictInputs = false;

      if (flowData) {
        flowSource = flowData;
      } else if (typeof bundle === 'string') {
        flowSource = new Uint8Array(Buffer.from(bundle, 'base64'));
      } else if (flowId) {
        const storedFlow = await db.select().from(flows).where(eq(flows.id, flowId)).get();
        if (!storedFlow) {
          return c.json({ success: false, error: 'Flow not found' }, 404);
        }
        savedFlowId = storedFlow.id;
        flowSource = JSON.parse(storedFlow.jsonContent);
      } else {
        return c.json(
          { success: false, error: 'Either flowData, flowId, or a .flow bundle is required' },
          400,
        );
      }
    }

    let flow: FlowData;
    try {
      flow = parseServerFlow(flowSource!);
    } catch (error) {
      return c.json(
        {
          success: false,
          code: error instanceof FlowExecutionError ? error.code : 'INVALID_FLOW_FORMAT',
          error: (error as Error).message,
        },
        400,
      );
    }

    const executionId = crypto.randomUUID();
    const persistExecution = Boolean(savedFlowId);
    if (persistExecution) {
      const newExecution: NewExecution = {
        id: executionId,
        flowId: savedFlowId!,
        status: 'running',
        startedAt: new Date(),
      };
      await db.insert(executions).values(newExecution);
    }

    const logs: string[] = [];
    let result: FlowWorkerResult;
    try {
      result = await runInExecutionWorker<FlowWorkerResult>(
        {
          kind: 'flow',
          flow: flowSource instanceof Uint8Array ? flowSource : flow,
          inputs,
          timeout,
          strictInputs,
          trace,
          profile,
          outputFormat,
        },
        {
          timeoutMs: timeout + EXECUTION_WORKER_GRACE_MS,
          onEvent: (event) => {
            const payload = event.payload as Record<string, unknown>;
            if (event.event === 'log') {
              logs.push(`[${payload.level ?? 'info'}] ${payload.message ?? ''}`);
            } else if (event.event === 'progress' && payload.message) {
              logs.push(`${payload.message}`);
            }
          },
        },
      );
    } catch (error) {
      const err = error as Error;
      if (persistExecution) {
        await db
          .update(executions)
          .set({ status: 'error', completedAt: new Date(), error: err.message })
          .where(eq(executions.id, executionId));
      }
      throw err;
    }

    const dbStatus =
      result.status === 'completed'
        ? 'completed'
        : result.status === 'cancelled'
          ? 'cancelled'
          : 'error';

    if (persistExecution) {
      await db
        .update(executions)
        .set({
          status: dbStatus,
          completedAt: new Date(),
          result: JSON.stringify({ outputs: result.outputs, stats: result.stats }),
          error: result.error?.message ?? null,
        })
        .where(eq(executions.id, executionId));
    }

    // Build response outputs (keeping base64 schematic/binary payload on `result`
    // for backward-compatible callers while also returning clean `artifacts` + `stats`).
    const processedOutputs: Record<string, unknown> = { ...result.outputs };
    for (const art of result.artifacts) {
      if (art.type === 'schematic' && persistExecution) {
        const newSchematic: NewSchematic = {
          id: crypto.randomUUID(),
          name: art.name,
          flowId: savedFlowId!,
          executionId,
          format: art.format,
          data: art.base64,
          createdAt: new Date(),
        };
        await db.insert(schematics).values(newSchematic);
      }
      processedOutputs[art.name] = {
        format: art.format,
        data: art.base64,
        metadata: {
          name: art.name,
          filename: art.filename,
          mimeType: art.mimeType,
          fileSize: art.size,
        },
      };
    }

    const allLogs =
      result.logs.length > 0
        ? result.logs.map((l) => `[${l.level}] ${l.message}`)
        : logs;

    const statusCode =
      result.status === 'completed'
        ? 200
        : result.error?.code === 'INVALID_INPUT' || result.error?.code === 'INVALID_FLOW_FORMAT'
          ? 400
          : result.status === 'timeout'
            ? 408
            : result.error?.code === 'OUTPUT_TOO_LARGE'
              ? 413
              : 500;

    return c.json(
      {
        success: result.status === 'completed',
        executionId,
        status: result.status,
        logs: allLogs,
        result: processedOutputs,
        outputs: result.outputs,
        artifacts: result.artifacts.map((a) => ({
          name: a.name,
          type: a.type,
          format: a.format,
          filename: a.filename,
          mimeType: a.mimeType,
          size: a.size,
          data: a.base64,
        })),
        ...(result.nodeResults ? { nodeResults: result.nodeResults } : {}),
        ...(result.stats ? { stats: result.stats } : {}),
        executionTime: result.endTime - result.startTime,
        ...(result.error ? { error: result.error.message, code: result.error.code } : {}),
      },
      statusCode,
    );
  } catch (error) {
    const err = error as Error;
    console.error('Execution error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/execute/script - Execute a single Psychoscript snippet
 */
executeRouter.post('/script', async (c) => {
  try {
    const body = await c.req.json();
    const { code, inputs = {}, timeout = 60000 } = body;

    if (!code) {
      return c.json({ success: false, error: 'Code is required' }, 400);
    }

    const result = await runInExecutionWorker<ScriptWorkerResult>(
      { kind: 'script', code, inputs, timeout },
      { timeoutMs: timeout + EXECUTION_WORKER_GRACE_MS },
    );

    return c.json({
      success: result.success,
      result: result.result,
      schematics: result.schematics,
      hasSchematic: result.hasSchematic,
      executionTime: result.executionTime,
      error: result.error,
    });
  } catch (error) {
    const err = error as Error;
    console.error('Script execution error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/execute/validate - Validate a Psychoscript snippet
 */
executeRouter.post('/validate', async (c) => {
  try {
    const body = await c.req.json();
    const { code } = body;

    if (!code) {
      return c.json({ success: false, error: 'Code is required' }, 400);
    }

    const validation = await runInExecutionWorker<{
      valid: boolean;
      io?: unknown;
      dependencies?: string[];
      error?: string;
    }>({ kind: 'validate', code }, { timeoutMs: 30000 + EXECUTION_WORKER_GRACE_MS });

    return c.json({
      success: true,
      valid: validation.valid,
      io: validation.io,
      dependencies: validation.dependencies,
      error: validation.error,
    });
  } catch (error) {
    const err = error as Error;
    console.error('Validation error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * GET /api/executions - List executions (optionally filtered by flowId)
 */
executeRouter.get('/executions', async (c) => {
  try {
    const flowId = c.req.query('flowId');
    const base = db.select().from(executions);
    const results = flowId
      ? await base.where(eq(executions.flowId, flowId))
      : await base;

    return c.json({
      success: true,
      executions: results.map((e) => ({
        ...e,
        result: e.result ? JSON.parse(e.result) : null,
      })),
    });
  } catch (error) {
    const err = error as Error;
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * GET /api/executions/:id - Get a single execution
 */
executeRouter.get('/executions/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const execution = await db.select().from(executions).where(eq(executions.id, id)).get();

    if (!execution) {
      return c.json({ success: false, error: 'Execution not found' }, 404);
    }

    const schematicResults = await db
      .select()
      .from(schematics)
      .where(eq(schematics.executionId, id));

    return c.json({
      success: true,
      execution: {
        ...execution,
        result: execution.result ? JSON.parse(execution.result) : null,
      },
      schematics: schematicResults,
    });
  } catch (error) {
    const err = error as Error;
    return c.json({ success: false, error: err.message }, 500);
  }
});

export default executeRouter;
