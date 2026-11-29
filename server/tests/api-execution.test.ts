/**
 * End-to-end API Execution test suite for the refactored Format-3 +
 * Psychoscript + Release-profile AOT server pipeline:
 *
 *   - POST /api/v1/run (stateless Format-3 JSON, .flow ZIP AOT bundle, multipart, ?format=litematic/zip, ?trace=true)
 *   - POST /api/v1/auth/keys + X-API-Key authentication
 *   - POST /api/v1/flows/:id/publish + GET /api/v1/flows/:slug/schema + /openapi.json
 *   - POST /api/v1/flows/:idOrSlug/run (sync JSON, raw binary download, ZIP download, 400 INVALID_INPUT, async 202 + polling)
 *   - GET /api/v1/runs/:runId, /result, /artifacts/:id, /artifacts.zip
 *   - POST /api/execute (Format-3 JSON, .flow ZIP, trace), /api/execute/script, /api/execute/validate
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { packFlowBundle, readZipArchive } from '@flow/core';

const tempDir = mkdtempSync(join(tmpdir(), 'flow-api-exec-test-'));
process.env.DATABASE_PATH = join(tempDir, 'test.db');
process.env.TOOLS_BACKEND_ENABLED = 'false';

let app: Hono;
let apiKey: string;
let disposePool: () => void;
let stopCleanup: () => void;

const loadFlow = async (name: string) =>
  JSON.parse(await readFile(new URL(`../../flows/${name}.json`, import.meta.url), 'utf8'));

/** Minimal Format-3 flow with a schematic + JSON output and a bundled ZIP output section. */
function makeMultiOutputFlow() {
  return {
    id: 'multi-output-test',
    name: 'Multi Output Test',
    version: '1.0.0',
    format: 3,
    nodes: [
      {
        id: 'size',
        type: 'input',
        position: { x: 0, y: 0 },
        data: {
          field: {
            name: 'size',
            label: 'Box size',
            type: { kind: 'number', min: 1, max: 16, integer: true, default: 3 },
          },
        },
      },
      {
        id: 'block',
        type: 'input',
        position: { x: 0, y: 80 },
        data: {
          field: {
            name: 'block',
            label: 'Block',
            type: { kind: 'block', default: 'minecraft:stone' },
          },
        },
      },
      {
        id: 'gen',
        type: 'code',
        position: { x: 260, y: 40 },
        data: {
          label: 'Build cube',
          code: `
const size = input.slider('size', { min: 1, max: 16, default: 3 });
const block = input.block('block', 'minecraft:stone');
progress(0.5, 'Building cube of size ' + size);
const field = Field.box(size, size, size, 0);
const schematic = field.voxelize(Material.solid(block));
return { schematic, summary: { size, block, volume: size * size * size } };
          `.trim(),
        },
      },
      {
        id: 'out_schem',
        type: 'output',
        position: { x: 540, y: 0 },
        data: { label: 'schematic', dataType: 'schematic' },
      },
      {
        id: 'out_summary',
        type: 'output',
        position: { x: 540, y: 100 },
        data: { label: 'summary' },
      },
    ],
    edges: [
      { id: 'e1', source: 'size', target: 'gen', targetHandle: 'size' },
      { id: 'e2', source: 'block', target: 'gen', targetHandle: 'block' },
      { id: 'e3', source: 'gen', sourceHandle: 'schematic', target: 'out_schem' },
      { id: 'e4', source: 'gen', sourceHandle: 'summary', target: 'out_summary' },
    ],
    interface: {
      version: 1,
      inputs: [{ field: 'size' }, { field: 'block' }],
      outputs: [
        {
          section: {
            id: 'bundle_sec',
            label: 'Build Pack',
            bundle: 'zip',
            items: [{ field: 'out_schem' }, { field: 'out_summary' }],
          },
        },
      ],
    },
  };
}

beforeAll(async () => {
  const dbMod = await import('../src/db/index.js');
  dbMod.initializeDatabase();

  const { default: flowsRouter } = await import('../src/routes/flows.js');
  const { default: executeRouter } = await import('../src/routes/execute.js');
  const { default: apiV1Router } = await import('../src/routes/api-v1.js');
  const { executionService } = await import('../src/services/execution.js');
  const { disposeExecutionWorkerPool } = await import('../src/services/workerExecutor.js');

  disposePool = disposeExecutionWorkerPool;
  stopCleanup = () => executionService.stopCleanupScheduler();

  app = new Hono()
    .route('/api/flows', flowsRouter)
    .route('/api/execute', executeRouter)
    .route('/api/v1', apiV1Router);

  // Create an API key (also exercises the ESM `apiKeys` fix in api-v1.ts)
  const keyRes = await app.request('/api/v1/auth/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'e2e-test-key',
      scopes: ['flow:read', 'flow:execute', 'flow:execute:async', 'run:read', 'run:cancel', 'schema:read'],
    }),
  });
  expect(keyRes.status).toBe(201);
  const keyBody = (await keyRes.json()) as { apiKey: { key: string } };
  apiKey = keyBody.apiKey.key;
  expect(apiKey.startsWith('pk_')).toBe(true);
});

afterAll(() => {
  stopCleanup?.();
  disposePool?.();
  rmSync(tempDir, { recursive: true, force: true });
});

const authHeaders = (extra: Record<string, string> = {}) => ({
  'X-API-Key': apiKey,
  ...extra,
});

describe('Refactored API v1 — Stateless Execution (POST /api/v1/run)', () => {
  test('executes sdf-playground Format-3 JSON with Release profile stats and artifacts', async () => {
    const sdf = await loadFlow('sdf-playground');
    const res = await app.request('/api/v1/run', {
      method: 'POST',
      headers: authHeaders({
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: JSON.stringify({
        flow: sdf,
        inputs: { radius: 8, blend: 2 },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.status).toBe('completed');
    expect(body.stats).toMatchObject({
      profile: 'release',
      nodeCount: 6,
    });
    expect(body.outputs.schematic).toMatchObject({
      kind: 'schematic',
      format: 'schem',
    });
    expect(body.outputs.definition).toBeDefined();
    const schemArtifact = body.artifacts.find((a: any) => a.name === 'schematic');
    expect(schemArtifact).toBeDefined();
    expect(schemArtifact.format).toBe('schem');
    const bytes = Buffer.from(schemArtifact.data, 'base64');
    expect([...bytes.subarray(0, 2)]).toEqual([0x1f, 0x8b]); // gzip NBT
  }, 30000);

  test('executes a pre-compiled .flow ZIP bundle with aotHit=true and ?format=litematic', async () => {
    const sdf = await loadFlow('sdf-playground');
    const bundleBytes = packFlowBundle(sdf, { precompile: true, profile: 'release' });

    const res = await app.request('/api/v1/run?format=litematic&radius=7', {
      method: 'POST',
      headers: authHeaders({
        'Content-Type': 'application/zip',
        Accept: 'application/json',
      }),
      body: Buffer.from(bundleBytes),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.stats.aotHit).toBe(true);
    const schemArtifact = body.artifacts.find((a: any) => a.name === 'schematic');
    expect(schemArtifact.format).toBe('litematic');
    expect(schemArtifact.filename).toBe('schematic.litematic');
  }, 30000);

  test('returns per-node trace timings when ?trace=true', async () => {
    const flow = makeMultiOutputFlow();
    const res = await app.request('/api/v1/run?trace=true', {
      method: 'POST',
      headers: authHeaders({
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: JSON.stringify({ flow, inputs: { size: 4 } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.stats.profile).toBe('interactive');
    expect(body.nodeResults).toBeDefined();
    expect(body.nodeResults.gen).toMatchObject({ nodeId: 'gen', status: 'completed' });
    expect(body.outputs.summary).toEqual({ size: 4, block: 'minecraft:stone', volume: 64 });
    // Output section with bundle: 'zip' produces a zip artifact automatically!
    const zipArt = body.artifacts.find((a: any) => a.format === 'zip');
    expect(zipArt).toBeDefined();
    const zipFiles = readZipArchive(new Uint8Array(Buffer.from(zipArt.data, 'base64')));
    expect(zipFiles.has('schematic.schem')).toBe(true);
    expect(zipFiles.has('summary.json')).toBe(true);
  }, 30000);

  test('returns 400 INVALID_INPUT for out-of-range, unknown, or invalid Minecraft block inputs', async () => {
    const flow = makeMultiOutputFlow();

    // Unknown input key
    const unknownRes = await app.request('/api/v1/run', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({ flow, inputs: { nonexistent: 123 } }),
    });
    expect(unknownRes.status).toBe(400);
    expect(((await unknownRes.json()) as any).error.code).toBe('INVALID_INPUT');

    // Out-of-range number
    const rangeRes = await app.request('/api/v1/run', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({ flow, inputs: { size: 999 } }),
    });
    expect(rangeRes.status).toBe(400);
    expect(((await rangeRes.json()) as any).error.code).toBe('INVALID_INPUT');

    // Invalid Minecraft block ID caught by live Nucleation blockCatalog
    const blockRes = await app.request('/api/v1/run', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({ flow, inputs: { block: 'minecraft:definitely_not_a_real_block_xyz' } }),
    });
    expect(blockRes.status).toBe(400);
    expect(((await blockRes.json()) as any).error.code).toBe('INVALID_INPUT');
  }, 30000);

  test('supports multipart/form-data flow + scalar inputs and ?format=zip download', async () => {
    const flow = makeMultiOutputFlow();
    const form = new FormData();
    form.append('flow', new File([JSON.stringify(flow)], 'cube.json', { type: 'application/json' }));
    form.append('size', '2');

    const res = await app.request('/api/v1/run?format=zip', {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    const zipBytes = new Uint8Array(await res.arrayBuffer());
    const entries = readZipArchive(zipBytes);
    expect(entries.has('schematic.schem')).toBe(true);
  }, 30000);

  test('traced execution surfaces node failure as HTTP 500 while preserving nodeResults', async () => {
    const broken = makeMultiOutputFlow();
    (broken.nodes[2]!.data as { code: string }).code = 'throw new Error("boom in node");';
    const res = await app.request('/api/v1/run?trace=true', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({ flow: broken, inputs: {} }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.status).toBe('failed');
    expect(body.error.nodeId).toBe('gen');
    expect(body.error.message).toContain('boom in node');
    expect(body.nodeResults.gen.status).toBe('failed');
  }, 30000);

  test('rejects legacy non-format-3 flows with 400 INVALID_FLOW_FORMAT', async () => {
    const res = await app.request('/api/v1/run', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        flow: { id: 'old', name: 'Old', format: 2, nodes: [], edges: [] },
        inputs: {},
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe('INVALID_FLOW_FORMAT');
  });
});

describe('Refactored API v1 — Saved/Published Flow Lifecycle, OpenAPI, Async & Artifacts', () => {
  let savedFlowId: string;
  const slug = 'multi-output-api';

  test('saves, publishes, serves accurate OpenAPI 3.0.3 schema, runs sync & async, and serves artifacts + ZIP', async () => {
    const flow = makeMultiOutputFlow();

    // 1. Save flow via POST /api/flows
    const createRes = await app.request('/api/flows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(flow),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as any;
    savedFlowId = created.flow.id;

    // 2. Publish via POST /api/v1/flows/:flowId/publish
    const pubRes = await app.request(`/api/v1/flows/${savedFlowId}/publish`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ slug, title: 'Multi Output API' }),
    });
    expect(pubRes.status).toBe(200);

    // 3. Inspect OpenAPI spec (fixed /api/v1/runs/{runId} & artifacts.zip paths)
    const specRes = await app.request(`/api/v1/flows/${slug}/openapi.json`);
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as any;
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.paths[`/api/v1/flows/${slug}/run`]).toBeDefined();
    expect(spec.paths['/api/v1/runs/{runId}']).toBeDefined();
    expect(spec.paths['/api/v1/runs/{runId}/artifacts.zip']).toBeDefined();

    // 4. Synchronous run by slug with ?output=schematic returns raw gzip .schem
    const rawRes = await app.request(`/api/v1/flows/${slug}/run?output=schematic`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ inputs: { size: 3 } }),
    });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get('content-disposition')).toContain('schematic.schem');
    expect(rawRes.headers.get('x-run-id')).toBeTruthy();
    const schemBytes = new Uint8Array(await rawRes.arrayBuffer());
    expect([schemBytes[0], schemBytes[1]]).toEqual([0x1f, 0x8b]);

    // 5. Async run (202) -> poll /api/v1/runs/:runId/result -> download single artifact & .zip
    const asyncRes = await app.request(`/api/v1/flows/${slug}/run`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({ inputs: { size: 2 }, options: { async: true } }),
    });
    expect(asyncRes.status).toBe(202);
    const { runId } = (await asyncRes.json()) as { runId: string };

    let resultBody: any;
    for (let i = 0; i < 80; i++) {
      const poll = await app.request(`/api/v1/runs/${runId}/result`, { headers: authHeaders() });
      if (poll.status === 200) {
        resultBody = await poll.json();
        break;
      }
      await Bun.sleep(50);
    }
    expect(resultBody?.success).toBe(true);
    expect(resultBody.outputs.summary.volume).toBe(8);
    expect(resultBody.bundleUrl).toBe(`/api/v1/runs/${runId}/artifacts.zip`);

    const schemArt = resultBody.artifacts.find((a: any) => a.name === 'schematic');
    const dlRes = await app.request(schemArt.downloadUrl, { headers: authHeaders() });
    expect(dlRes.status).toBe(200);
    const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
    expect([dlBytes[0], dlBytes[1]]).toEqual([0x1f, 0x8b]);

    const zipRes = await app.request(resultBody.bundleUrl, { headers: authHeaders() });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('content-type')).toBe('application/zip');
    const zipEntries = readZipArchive(new Uint8Array(await zipRes.arrayBuffer()));
    expect(zipEntries.has('schematic.schem')).toBe(true);
  }, 30000);
});

describe('Refactored /api/execute routes (flow, .flow bundle, script, validate)', () => {
  test('POST /api/execute executes Format-3 flowData with trace + stats', async () => {
    const flow = makeMultiOutputFlow();
    const res = await app.request('/api/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowData: flow, inputs: { size: 3 }, trace: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.outputs.summary.volume).toBe(27);
    expect(body.result.schematic.format).toBe('schem');
    expect(body.artifacts.some((a: any) => a.name === 'schematic')).toBe(true);
    expect(body.nodeResults.gen.status).toBe('completed');
    expect(body.stats.nodeCount).toBe(5);
  }, 30000);

  test('POST /api/execute/script and /api/execute/validate run via Psychoscript', async () => {
    const code = `
const r = input.slider('r', 4);
const s = Field.sphere(r).voxelize(Material.solid('minecraft:stone'));
return { s, diameter: r * 2 };
    `.trim();

    const valRes = await app.request('/api/execute/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(valRes.status).toBe(200);
    const valBody = (await valRes.json()) as any;
    expect(valBody.valid).toBe(true);
    expect(valBody.io.inputs.r).toBeDefined();

    const runRes = await app.request('/api/execute/script', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, inputs: { r: 3 } }),
    });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as any;
    expect(runBody.success).toBe(true);
    expect(runBody.hasSchematic).toBe(true);
    expect(runBody.result.diameter).toBe(6);
    expect(runBody.schematics.s).toBeTruthy();
  }, 30000);
});
