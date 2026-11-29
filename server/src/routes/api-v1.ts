/**
 * API v1 Routes
 * Format-3 Flow execution API with JSON + multipart/form-data + .flow ZIP
 * support, OpenAPI 3.0 schema generation, typed artifacts, and ZIP bundling.
 */

import { Hono, type Context } from 'hono';
import { eq, and } from 'drizzle-orm';
import { db, flows, flowApis, apiKeys, type NewFlowApi } from '../db/index.js';
import { executionService } from '../services/execution.js';
import {
  buildArtifactsZip,
  FlowExecutionError,
  mimeForFormat,
  parseServerFlow,
} from '../services/flowExecutor.js';
import {
  generateOpenApiSpec,
  generateSlug,
  extractFlowInputs,
  extractFlowOutputs,
} from '../services/openapi.js';
import {
  authMiddleware,
  requireAuth,
  requireScopes,
  canAccessFlow,
  getEffectiveTtl,
  rateLimit,
  generateApiKey,
  createJwt,
  type AuthContext,
} from '../middleware/auth.js';
import { assertFlowFormat, type FlowData, type FlowLike } from '@flow/core';
import type {
  FlowApi,
  ExecuteFlowRequest,
  ExecuteFlowResponse,
  ExecuteOptions,
  AsyncExecuteResponse,
  Run,
  RunStatusResponse,
  ListRunsResponse,
  FlowSchemaResponse,
} from 'shared';

const apiV1Router = new Hono<{
  Variables: {
    auth: AuthContext;
  };
}>();

// Apply auth middleware to all routes
apiV1Router.use('*', authMiddleware);

// Default rate limit
apiV1Router.use('*', rateLimit(100, 60000)); // 100 req/min

// ============================================================================
// Helpers: Request Parsing & Content-Negotiated Responses
// ============================================================================

function parseScalarFormField(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed !== '' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function parseRunPayload(
  c: Context,
): Promise<{
  inputs: Record<string, unknown>;
  options: ExecuteOptions;
  flow?: FlowLike | Uint8Array;
}> {
  const contentType = (c.req.header('content-type') || '').toLowerCase();

  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const inputs: Record<string, unknown> = {};
    let options: ExecuteOptions = {};
    let flow: FlowLike | Uint8Array | undefined;

    for (const [key, entry] of form.entries()) {
      if (typeof entry !== 'string') {
        const file = entry as File;
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (key === 'flow') {
          flow = bytes;
        } else {
          const dot = file.name.lastIndexOf('.');
          const format = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : 'bin';
          inputs[key] = {
            data: bytes,
            filename: file.name,
            format,
            metadata: { name: file.name, fileSize: bytes.byteLength, mimeType: file.type || undefined },
          };
        }
        continue;
      }

      if (key === 'inputs') {
        try {
          const parsed = JSON.parse(entry);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            Object.assign(inputs, parsed);
          }
        } catch {
          throw new FlowExecutionError('INVALID_INPUT', 'Multipart `inputs` field must be valid JSON.');
        }
      } else if (key === 'options') {
        try {
          const parsed = JSON.parse(entry);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            options = parsed as ExecuteOptions;
          }
        } catch {
          throw new FlowExecutionError('INVALID_INPUT', 'Multipart `options` field must be valid JSON.');
        }
      } else if (key === 'flow') {
        try {
          flow = JSON.parse(entry) as FlowLike;
        } catch {
          throw new FlowExecutionError('INVALID_FLOW_FORMAT', 'Multipart `flow` field must be valid JSON.');
        }
      } else {
        inputs[key] = parseScalarFormField(entry);
      }
    }

    return { inputs, options, flow };
  }

  if (
    contentType.includes('application/zip') ||
    contentType.includes('application/octet-stream')
  ) {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const inputs: Record<string, unknown> = {};
    const options: ExecuteOptions = {};
    const url = new URL(c.req.url);
    for (const [k, v] of url.searchParams.entries()) {
      if (k === 'format' || k === 'trace' || k === 'output' || k === 'timeout') continue;
      inputs[k] = parseScalarFormField(v);
    }
    return { inputs, options, flow: bytes };
  }

  const body = (await c.req.json().catch(() => ({}))) as ExecuteFlowRequest & {
    flow?: FlowLike;
    flowData?: FlowLike;
    bundle?: string;
  };
  const flow =
    body.flow ??
    body.flowData ??
    (typeof body.bundle === 'string' ? new Uint8Array(Buffer.from(body.bundle, 'base64')) : undefined);
  return {
    inputs: body.inputs && typeof body.inputs === 'object' ? body.inputs : {},
    options: body.options && typeof body.options === 'object' ? body.options : {},
    flow,
  };
}

function applyQueryOptions(c: Context, options: ExecuteOptions): {
  options: ExecuteOptions;
  outputName?: string;
  wantsZip: boolean;
} {
  const formatQuery = c.req.query('format')?.toLowerCase();
  const traceQuery = c.req.query('trace');
  const timeoutQuery = c.req.query('timeout');
  const outputName = c.req.query('output') || undefined;
  const accept = (c.req.header('accept') || '').toLowerCase();

  const merged: ExecuteOptions = { ...options };
  if (
    formatQuery === 'schem' ||
    formatQuery === 'litematic' ||
    formatQuery === 'mcstructure' ||
    formatQuery === 'snapshot' ||
    formatQuery === 'zip'
  ) {
    merged.format = formatQuery;
  }
  if (traceQuery === '1' || traceQuery === 'true') {
    merged.trace = true;
  }
  if (timeoutQuery) {
    const ms = Number(timeoutQuery);
    if (Number.isFinite(ms) && ms > 0) merged.timeout = ms;
  }

  const wantsZip = merged.format === 'zip' || accept.includes('application/zip');
  return { options: merged, outputName, wantsZip };
}

function httpStatusForRun(run: Run): 200 | 400 | 408 | 413 | 500 {
  if (run.status === 'completed') return 200;
  if (run.status === 'timeout') return 408;
  const code = run.error?.code;
  if (code === 'INVALID_INPUT' || code === 'INVALID_FLOW_FORMAT') return 400;
  if (code === 'OUTPUT_TOO_LARGE') return 413;
  return 500;
}

function sendRunResponse(
  c: Context,
  run: Run,
  opts: { outputName?: string; wantsZip?: boolean; slugOrName?: string } = {},
) {
  const accept = (c.req.header('accept') || '').toLowerCase();
  const wantsJson = accept.includes('application/json');

  if (run.status === 'completed' && run.artifacts && run.artifacts.length > 0) {
    // 1. Explicit ZIP bundle download (?format=zip or Accept: application/zip)
    if (opts.wantsZip && !wantsJson) {
      const zipBytes = buildArtifactsZip(run.artifacts);
      const name = (opts.slugOrName || run.flowId || 'flow-outputs').replace(/[^a-zA-Z0-9._-]+/g, '-');
      return new Response(Buffer.from(zipBytes), {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${name}.zip"`,
          'Content-Length': String(zipBytes.byteLength),
          'X-Run-Id': run.id,
          'X-Execution-Time-Ms': String(run.executionTimeMs || 0),
        },
      });
    }

    // 2. Named output download (?output=<name>) or single artifact when caller doesn't request JSON
    const targetArtifact = opts.outputName
      ? run.artifacts.find((a) => a.name === opts.outputName || a.filename === opts.outputName)
      : !wantsJson && run.artifacts.length === 1
        ? run.artifacts[0]
        : undefined;

    if (targetArtifact && targetArtifact.data) {
      const data = Buffer.from(targetArtifact.data, 'base64');
      const filename = targetArtifact.filename || `${targetArtifact.name}.${targetArtifact.format}`;
      return new Response(data, {
        headers: {
          'Content-Type': targetArtifact.mimeType || mimeForFormat(targetArtifact.format),
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': String(data.byteLength),
          'X-Run-Id': run.id,
          'X-Execution-Time-Ms': String(run.executionTimeMs || 0),
        },
      });
    }
  }

  const response: ExecuteFlowResponse = {
    success: run.status === 'completed',
    runId: run.id,
    status: run.status,
    outputs: run.outputs,
    artifacts: run.artifacts,
    logs: run.logs,
    ...(run.nodeResults ? { nodeResults: run.nodeResults } : {}),
    ...(run.stats ? { stats: run.stats } : {}),
    executionTimeMs: run.executionTimeMs,
    error: run.error,
  };

  return c.json(response, httpStatusForRun(run));
}

// ============================================================================
// Flow API Management
// ============================================================================

/**
 * GET /api/v1/flows - List available flow APIs
 */
apiV1Router.get('/flows', requireScopes('flow:read'), async (c) => {
  const auth = c.get('auth');

  let results = await db
    .select({
      id: flowApis.id,
      flowId: flowApis.flowId,
      slug: flowApis.slug,
      title: flowApis.title,
      description: flowApis.description,
      version: flowApis.apiVersion,
      enabled: flowApis.enabled,
      tags: flowApis.tags,
    })
    .from(flowApis)
    .where(eq(flowApis.enabled, true));

  if (auth.flowIds) {
    results = results.filter((r) => auth.flowIds!.includes(r.flowId));
  }

  return c.json({
    success: true,
    flows: results.map((r) => ({
      ...r,
      tags: r.tags ? JSON.parse(r.tags) : [],
    })),
  });
});

/**
 * POST /api/v1/flows/:flowId/publish - Publish a Format-3 flow as an API
 */
apiV1Router.post('/flows/:flowId/publish', requireScopes('flow:read'), async (c) => {
  const flowId = c.req.param('flowId');
  const auth = c.get('auth');

  if (!canAccessFlow(auth, flowId)) {
    return c.json({ success: false, error: { code: 'FLOW_NOT_FOUND', message: 'Flow not found' } }, 404);
  }

  const flow = await db.select().from(flows).where(eq(flows.id, flowId)).get();
  if (!flow) {
    return c.json({ success: false, error: { code: 'FLOW_NOT_FOUND', message: 'Flow not found' } }, 404);
  }

  const flowData: FlowData = JSON.parse(flow.jsonContent);
  try {
    assertFlowFormat(flowData);
  } catch (err) {
    return c.json(
      { success: false, error: { code: 'INVALID_FLOW_FORMAT', message: (err as Error).message } },
      400,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const existing = await db.select().from(flowApis).where(eq(flowApis.flowId, flowId)).get();

  const slug = body.slug || existing?.slug || generateSlug(flow.name);
  const title = body.title || existing?.title || flow.name;
  const description = body.description || existing?.description;
  const tags = body.tags || (existing?.tags ? JSON.parse(existing.tags) : []);
  const defaultTtl = body.defaultTtl || existing?.defaultTtl || 3600;
  const maxTtl = body.maxTtl || existing?.maxTtl || 86400;
  const timeout = body.timeout || existing?.timeout || 60000;

  const flowApi: FlowApi = {
    id: existing?.id || crypto.randomUUID(),
    flowId,
    flowVersion: flow.version,
    slug,
    enabled: true,
    defaultTtl,
    maxTtl,
    timeout,
    title,
    description,
    version: body.version || existing?.apiVersion || '1.0.0',
    tags,
    createdAt: existing?.createdAt?.getTime() || Date.now(),
    updatedAt: Date.now(),
  };

  const baseUrl = process.env.API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`;
  flowApi.openApiSpec = generateOpenApiSpec(flowData, flowApi, baseUrl);

  if (existing) {
    await db
      .update(flowApis)
      .set({
        slug,
        flowVersion: flow.version,
        title,
        description,
        apiVersion: flowApi.version,
        tags: JSON.stringify(tags),
        defaultTtl,
        maxTtl,
        timeout,
        openApiSpec: JSON.stringify(flowApi.openApiSpec),
        updatedAt: new Date(),
      })
      .where(eq(flowApis.id, existing.id));
  } else {
    const newFlowApi: NewFlowApi = {
      id: flowApi.id,
      flowId,
      flowVersion: flow.version,
      slug,
      enabled: true,
      defaultTtl,
      maxTtl,
      timeout,
      title,
      description,
      apiVersion: flowApi.version,
      tags: JSON.stringify(tags),
      openApiSpec: JSON.stringify(flowApi.openApiSpec),
      createdAt: new Date(),
    };
    await db.insert(flowApis).values(newFlowApi);
  }

  return c.json({ success: true, flowApi });
});

/**
 * GET /api/v1/flows/:slug/schema - Get OpenAPI schema + contract summary for a flow
 */
apiV1Router.get('/flows/:slug/schema', async (c) => {
  const slug = c.req.param('slug');

  const flowApi = await db
    .select()
    .from(flowApis)
    .where(and(eq(flowApis.slug, slug), eq(flowApis.enabled, true)))
    .get();

  if (!flowApi) {
    return c.json({ success: false, error: { code: 'FLOW_NOT_FOUND', message: 'Flow API not found' } }, 404);
  }

  const flow = await db.select().from(flows).where(eq(flows.id, flowApi.flowId)).get();
  if (!flow) {
    return c.json({ success: false, error: { code: 'FLOW_NOT_FOUND', message: 'Flow not found' } }, 404);
  }

  const flowData: FlowData = JSON.parse(flow.jsonContent);
  const inputs = extractFlowInputs(flowData);
  const outputs = extractFlowOutputs(flowData);
  const baseUrl = process.env.API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`;

  const response: FlowSchemaResponse & { inputs: unknown; outputs: unknown } = {
    success: true,
    flowId: flowApi.flowId,
    flowName: flow.name,
    inputs,
    outputs,
    schema: generateOpenApiSpec(
      flowData,
      {
        id: flowApi.id,
        flowId: flowApi.flowId,
        flowVersion: flowApi.flowVersion,
        slug: flowApi.slug,
        enabled: flowApi.enabled,
        defaultTtl: flowApi.defaultTtl,
        maxTtl: flowApi.maxTtl,
        timeout: flowApi.timeout,
        title: flowApi.title,
        description: flowApi.description || undefined,
        version: flowApi.apiVersion,
        createdAt: flowApi.createdAt?.getTime() || Date.now(),
      },
      baseUrl,
    ),
  };

  return c.json(response);
});

/**
 * GET /api/v1/flows/:slug/openapi.json - Get raw OpenAPI 3.0 spec
 */
apiV1Router.get('/flows/:slug/openapi.json', async (c) => {
  const slug = c.req.param('slug');

  const flowApi = await db
    .select()
    .from(flowApis)
    .where(and(eq(flowApis.slug, slug), eq(flowApis.enabled, true)))
    .get();

  if (!flowApi) {
    return c.json({ success: false, error: { code: 'FLOW_NOT_FOUND', message: 'Flow API not found' } }, 404);
  }

  const flow = await db.select().from(flows).where(eq(flows.id, flowApi.flowId)).get();
  if (!flow) {
    return c.json({ success: false, error: { code: 'FLOW_NOT_FOUND', message: 'Flow not found' } }, 404);
  }

  const flowData: FlowData = JSON.parse(flow.jsonContent);
  const spec = generateOpenApiSpec(
    flowData,
    {
      id: flowApi.id,
      flowId: flowApi.flowId,
      flowVersion: flowApi.flowVersion,
      slug: flowApi.slug,
      enabled: flowApi.enabled,
      defaultTtl: flowApi.defaultTtl,
      maxTtl: flowApi.maxTtl,
      timeout: flowApi.timeout,
      title: flowApi.title,
      description: flowApi.description || undefined,
      version: flowApi.apiVersion,
      createdAt: flowApi.createdAt?.getTime() || Date.now(),
    },
    process.env.API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`,
  );

  return c.json(spec);
});

// ============================================================================
// Flow Execution
// ============================================================================

/**
 * POST /api/v1/run - Stateless ad-hoc execution of a Format-3 JSON flow or `.flow` ZIP bundle.
 * Accepts JSON (`{ flow, inputs, options }`), raw `.flow` ZIP (`application/zip`),
 * or `multipart/form-data` (`flow` file + scalar/file inputs).
 */
apiV1Router.post('/run', requireScopes('flow:execute'), async (c) => {
  let payload;
  try {
    payload = await parseRunPayload(c);
  } catch (err) {
    const code = err instanceof FlowExecutionError ? err.code : 'INVALID_INPUT';
    return c.json({ success: false, error: { code, message: (err as Error).message } }, 400);
  }

  if (!payload.flow) {
    return c.json(
      { success: false, error: { code: 'INVALID_INPUT', message: 'A Format-3 flow JSON or .flow ZIP bundle is required.' } },
      400,
    );
  }

  let parsedFlow: FlowData;
  try {
    parsedFlow = parseServerFlow(payload.flow);
  } catch (err) {
    const code = err instanceof FlowExecutionError ? err.code : 'INVALID_FLOW_FORMAT';
    return c.json({ success: false, error: { code, message: (err as Error).message } }, 400);
  }

  const { options, outputName, wantsZip } = applyQueryOptions(c, payload.options);
  const timeout = Math.min(options.timeout || 60_000, 300_000);

  const run = await executionService.executeFlowSync(payload.flow, payload.inputs, {
    ...options,
    timeout,
    ephemeral: true,
  });

  return sendRunResponse(c, run, { outputName, wantsZip, slugOrName: parsedFlow.name || parsedFlow.id });
});

/**
 * POST /api/v1/flows/:idOrSlug/run - Execute a saved/published flow by ID or slug.
 * Supports JSON (`{ inputs, options }`), `multipart/form-data` uploads,
 * `?format=schem|litematic|mcstructure|snapshot|zip`, `?output=<name>`, and `?trace=true`.
 */
apiV1Router.post('/flows/:idOrSlug/run', requireScopes('flow:execute'), async (c) => {
  const idOrSlug = c.req.param('idOrSlug');
  const auth = c.get('auth');

  let flow = await db.select().from(flows).where(eq(flows.id, idOrSlug)).get();
  let flowApi = null;

  if (!flow) {
    flowApi = await db
      .select()
      .from(flowApis)
      .where(and(eq(flowApis.slug, idOrSlug), eq(flowApis.enabled, true)))
      .get();

    if (flowApi) {
      flow = await db.select().from(flows).where(eq(flows.id, flowApi.flowId)).get();
    }
  }

  if (!flow || !canAccessFlow(auth, flow.id)) {
    return c.json({ success: false, error: { code: 'FLOW_NOT_FOUND', message: 'Flow not found' } }, 404);
  }

  let flowData: FlowData;
  try {
    flowData = parseServerFlow(flow.jsonContent);
  } catch (err) {
    return c.json(
      { success: false, error: { code: 'INVALID_FLOW_FORMAT', message: (err as Error).message } },
      400,
    );
  }

  let payload;
  try {
    payload = await parseRunPayload(c);
  } catch (err) {
    const code = err instanceof FlowExecutionError ? err.code : 'INVALID_INPUT';
    return c.json({ success: false, error: { code, message: (err as Error).message } }, 400);
  }

  const { options, outputName, wantsZip } = applyQueryOptions(c, payload.options);
  const defaultTtl = flowApi?.defaultTtl || 3600;
  const ttl = getEffectiveTtl(options.ttl, defaultTtl, auth);
  const maxTimeout = flowApi?.timeout || 60_000;
  const timeout = Math.min(options.timeout || maxTimeout, maxTimeout);

  if (options.async) {
    const result = await executionService.executeFlowAsync(flowData, payload.inputs, {
      ...options,
      flowApiId: flowApi?.id,
      apiKeyId: auth.apiKey?.id,
      clientIp: c.req.header('x-forwarded-for') || c.req.header('x-real-ip'),
      userAgent: c.req.header('user-agent'),
      ttl,
      timeout,
      webhook: options.webhook,
    });

    const response: AsyncExecuteResponse = {
      success: true,
      runId: result.runId,
      status: 'pending',
      statusUrl: result.statusUrl,
      resultUrl: result.resultUrl,
    };

    return c.json(response, 202);
  }

  const run = await executionService.executeFlowSync(flowData, payload.inputs, {
    ...options,
    flowApiId: flowApi?.id,
    apiKeyId: auth.apiKey?.id,
    clientIp: c.req.header('x-forwarded-for') || c.req.header('x-real-ip'),
    userAgent: c.req.header('user-agent'),
    ttl,
    timeout,
  });

  return sendRunResponse(c, run, {
    outputName,
    wantsZip,
    slugOrName: flowApi?.slug || generateSlug(flow.name) || flow.id,
  });
});

// ============================================================================
// Run Management
// ============================================================================

/**
 * GET /api/v1/runs - List runs
 */
apiV1Router.get('/runs', requireScopes('run:read'), async (c) => {
  const auth = c.get('auth');
  const flowId = c.req.query('flowId');
  const status = c.req.query('status')?.split(',') as any[];
  const page = parseInt(c.req.query('page') || '1', 10);
  const pageSize = Math.min(parseInt(c.req.query('pageSize') || '20', 10), 100);

  if (auth.flowIds && flowId && !auth.flowIds.includes(flowId)) {
    return c.json({ success: true, runs: [], total: 0, page, pageSize, hasMore: false });
  }

  const result = await executionService.listRuns({
    flowId,
    status,
    page,
    pageSize,
  });

  let filteredRuns = result.runs;
  if (auth.flowIds) {
    filteredRuns = filteredRuns.filter((r) => auth.flowIds!.includes(r.flowId));
  }

  const response: ListRunsResponse = {
    success: true,
    runs: filteredRuns,
    total: result.total,
    page,
    pageSize,
    hasMore: page * pageSize < result.total,
  };

  return c.json(response);
});

/**
 * GET /api/v1/runs/:runId - Get run status
 */
apiV1Router.get('/runs/:runId', requireScopes('run:read'), async (c) => {
  const runId = c.req.param('runId');
  const auth = c.get('auth');

  const run = await executionService.getRun(runId);
  if (!run || !canAccessFlow(auth, run.flowId)) {
    return c.json({ success: false, error: { code: 'RUN_NOT_FOUND', message: 'Run not found' } }, 404);
  }

  const response: RunStatusResponse = { success: true, run };
  return c.json(response);
});

/**
 * GET /api/v1/runs/:runId/result - Get run result (shortcut to outputs + artifact links)
 */
apiV1Router.get('/runs/:runId/result', requireScopes('run:read'), async (c) => {
  const runId = c.req.param('runId');
  const auth = c.get('auth');

  const run = await executionService.getRun(runId);
  if (!run || !canAccessFlow(auth, run.flowId)) {
    return c.json({ success: false, error: { code: 'RUN_NOT_FOUND', message: 'Run not found' } }, 404);
  }

  if (run.status === 'pending' || run.status === 'running') {
    return c.json(
      {
        success: false,
        status: run.status,
        progress: run.progress,
        error: { code: 'RUN_IN_PROGRESS', message: 'Run is still in progress' },
      },
      202,
    );
  }

  return c.json({
    success: run.status === 'completed',
    status: run.status,
    outputs: run.outputs,
    artifacts: run.artifacts?.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      format: a.format,
      filename: a.filename || `${a.name}.${a.format}`,
      mimeType: a.mimeType || mimeForFormat(a.format),
      size: a.size,
      downloadUrl: `/api/v1/runs/${runId}/artifacts/${a.id}`,
    })),
    ...(run.artifacts && run.artifacts.length > 0
      ? { bundleUrl: `/api/v1/runs/${runId}/artifacts.zip` }
      : {}),
    ...(run.stats ? { stats: run.stats } : {}),
    executionTimeMs: run.executionTimeMs,
    error: run.error,
  });
});

/**
 * GET /api/v1/runs/:runId/artifacts.zip - Download all artifacts of a run as one ZIP archive
 */
apiV1Router.get('/runs/:runId/artifacts.zip', requireScopes('run:read'), async (c) => {
  const runId = c.req.param('runId');
  const auth = c.get('auth');

  const run = await executionService.getRun(runId);
  if (!run || !canAccessFlow(auth, run.flowId)) {
    return c.json({ success: false, error: { code: 'RUN_NOT_FOUND', message: 'Run not found' } }, 404);
  }

  if (!run.artifacts || run.artifacts.length === 0) {
    return c.json(
      { success: false, error: { code: 'ARTIFACT_NOT_FOUND', message: 'Run produced no artifacts' } },
      404,
    );
  }

  const zipBytes = buildArtifactsZip(run.artifacts);
  return new Response(Buffer.from(zipBytes), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="run-${runId.slice(0, 8)}-artifacts.zip"`,
      'Content-Length': String(zipBytes.byteLength),
    },
  });
});

/**
 * GET /api/v1/runs/:runId/artifacts/:artifactId - Download a single artifact
 */
apiV1Router.get('/runs/:runId/artifacts/:artifactId', requireScopes('run:read'), async (c) => {
  const runId = c.req.param('runId');
  const artifactId = c.req.param('artifactId');
  const auth = c.get('auth');

  const run = await executionService.getRun(runId);
  if (!run || !canAccessFlow(auth, run.flowId)) {
    return c.json({ success: false, error: { code: 'RUN_NOT_FOUND', message: 'Run not found' } }, 404);
  }

  const artifact = run.artifacts?.find((a) => a.id === artifactId);
  if (!artifact) {
    return c.json({ success: false, error: { code: 'ARTIFACT_NOT_FOUND', message: 'Artifact not found' } }, 404);
  }
  if (!artifact.data) {
    return c.json({ success: false, error: { code: 'ARTIFACT_NO_DATA', message: 'Artifact has no data' } }, 404);
  }

  const contentType = artifact.mimeType || mimeForFormat(artifact.format);
  const filename = artifact.filename || `${artifact.name}.${artifact.format}`;
  const data = Buffer.from(artifact.data, 'base64');

  return new Response(data, {
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(data.byteLength),
    },
  });
});

/**
 * DELETE /api/v1/runs/:runId - Cancel a run
 */
apiV1Router.delete('/runs/:runId', requireScopes('run:cancel'), async (c) => {
  const runId = c.req.param('runId');
  const auth = c.get('auth');

  const run = await executionService.getRun(runId);
  if (!run || !canAccessFlow(auth, run.flowId)) {
    return c.json({ success: false, error: { code: 'RUN_NOT_FOUND', message: 'Run not found' } }, 404);
  }

  const cancelled = await executionService.cancelRun(runId);
  if (!cancelled) {
    return c.json(
      {
        success: false,
        error: {
          code: 'EXECUTION_CANCELLED',
          message: 'Run cannot be cancelled (already completed or not running)',
        },
      },
      400,
    );
  }

  return c.json({ success: true, message: 'Run cancelled' });
});

// ============================================================================
// API Key Management (admin endpoints)
// ============================================================================

/**
 * POST /api/v1/auth/keys - Create a new API key
 */
apiV1Router.post('/auth/keys', async (c) => {
  const body = await c.req.json();
  const { name, scopes, flowIds, maxTtl, expiresIn } = body;

  if (!name || !scopes || !Array.isArray(scopes)) {
    return c.json(
      {
        success: false,
        error: { code: 'INVALID_INPUT', message: 'Name and scopes are required' },
      },
      400,
    );
  }

  const { key, prefix, hash } = await generateApiKey();
  const now = new Date();
  const expiresAt = expiresIn ? new Date(now.getTime() + expiresIn * 1000) : undefined;
  const apiKeyId = crypto.randomUUID();

  await db.insert(apiKeys).values({
    id: apiKeyId,
    name,
    keyHash: hash,
    keyPrefix: prefix,
    scopes: JSON.stringify(scopes),
    flowIds: flowIds ? JSON.stringify(flowIds) : null,
    maxTtl: maxTtl || null,
    createdAt: now,
    expiresAt: expiresAt || null,
    isActive: true,
  });

  return c.json(
    {
      success: true,
      apiKey: {
        id: apiKeyId,
        key,
        prefix,
        name,
        scopes,
        flowIds,
        maxTtl,
        expiresAt: expiresAt?.toISOString(),
      },
    },
    201,
  );
});

/**
 * POST /api/v1/auth/token - Exchange API key for JWT
 */
apiV1Router.post('/auth/token', requireAuth, async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => ({}));
  const { expiresIn = 3600 } = body;

  if (!auth.apiKey) {
    return c.json(
      {
        success: false,
        error: { code: 'INVALID_INPUT', message: 'API key authentication required to get JWT' },
      },
      400,
    );
  }

  let exp = Math.floor(Date.now() / 1000) + expiresIn;
  if (auth.maxTtl && expiresIn > auth.maxTtl) {
    exp = Math.floor(Date.now() / 1000) + auth.maxTtl;
  }

  const token = await createJwt({
    sub: auth.apiKey.id,
    exp,
    scopes: auth.scopes,
    flowIds: auth.flowIds,
    maxTtl: auth.maxTtl,
  });

  return c.json({
    success: true,
    token,
    expiresAt: new Date(exp * 1000).toISOString(),
  });
});

export default apiV1Router;
