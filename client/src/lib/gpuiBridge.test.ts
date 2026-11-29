import { describe, it, expect, vi } from 'vitest';
import { compileFlow, FLOW_FORMAT } from '@flow/core';
import {
  collectArtifacts,
  continuesSession,
  createFlowBridge,
  describeValue,
  routeIdentity,
  RUNNER_LABEL,
  sniffFormat,
  starterFlow,
  toBytes,
  type BridgeDeps,
  type BridgeWorker,
  type StudioRoute,
} from './gpuiBridge';
import { EXAMPLE_FLOWS } from './exampleFlows';
import { SaveFlowError } from './saveFlow';

const PNG = [0x89, 0x50, 0x4e, 0x47];
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const jsonResponse = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response;

function ngrd(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(12 + width * height * 4);
  bytes.set([0x4e, 0x47, 0x52, 0x44]);
  new DataView(bytes.buffer).setUint32(4, width, true);
  new DataView(bytes.buffer).setUint32(8, height, true);
  return bytes;
}

function setup(route: StudioRoute, over: Partial<BridgeDeps> = {}) {
  const navigate = vi.fn();
  const notify = vi.fn();
  const worker: BridgeWorker & { executeScript: ReturnType<typeof vi.fn>; getData: ReturnType<typeof vi.fn> } = {
    executeScript: vi.fn(async () => ({ success: true, result: { __outputs: {}, __trace: {} } })),
    getData: vi.fn(async () => null),
  };
  const bridge = createFlowBridge(route, { serverUrl: 'https://api.test', navigate, notify, getWorker: () => worker, ...over });
  return { bridge, navigate, notify, worker };
}

describe('routes', () => {
  it('a saved flow wins over ?example, which wins over ?tool', () => {
    expect(routeIdentity({ flowId: 'a', example: 'x', tool: 't' })).toBe('flow:a');
    expect(routeIdentity({ example: 'x', tool: 't' })).toBe('example:x');
    expect(routeIdentity({ tool: 't' })).toBe('tool:t');
    expect(routeIdentity({})).toBe('blank');
  });

  it('keeps the studio when the URL moves to the flow it just saved, and only then', () => {
    const blank = { identity: 'blank', flowId: null };
    expect(continuesSession(blank, {})).toBe(true);
    expect(continuesSession(blank, { flowId: 'new' })).toBe(false);
    expect(continuesSession({ identity: 'blank', flowId: 'new' }, { flowId: 'new' })).toBe(true);
    expect(continuesSession({ identity: 'flow:a', flowId: 'a' }, { flowId: 'b' })).toBe(false);
    expect(continuesSession({ identity: 'flow:a', flowId: 'a' }, { example: 'x' })).toBe(false);
  });
});

describe('starterFlow', () => {
  it('is a format 3 flow that compiles: a section of two inputs, a code node, an output', () => {
    const flow = starterFlow() as unknown as { format: number; nodes: { type: string }[]; interface: { inputs: { section?: { items: unknown[] } }[] } };
    expect(flow.format).toBe(FLOW_FORMAT);
    expect(flow.nodes.map((n) => n.type)).toEqual(['input', 'input', 'code', 'output']);
    expect(flow.interface.inputs[0].section?.items).toHaveLength(2);
    const compiled = compileFlow(flow as never, { trace: true });
    expect(compiled.nodeOrder).toEqual(['Shape']);
  });
});

describe('getInitialContext', () => {
  it('opens the starter on a blank /editor and lists every example as a sample', async () => {
    const { bridge } = setup({});
    const ctx = await bridge.getInitialContext();
    expect(ctx.flowId).toBeNull();
    expect(ctx.status).toBeUndefined();
    expect(JSON.parse(ctx.flowJson).nodes.map((n: { id: string }) => n.id)).toContain('starter-code');
    expect(ctx.samples.map((s) => s.id)).toEqual(EXAMPLE_FLOWS.map((f) => f.id));
    expect(ctx.samples.every((s) => typeof s.name === 'string' && s.name)).toBe(true);
  });

  it('opens ?example=<id> with no backend id, so Save creates a new flow', async () => {
    const example = EXAMPLE_FLOWS[0];
    const { bridge } = setup({ example: example.id });
    const ctx = await bridge.getInitialContext();
    const doc = JSON.parse(ctx.flowJson);
    expect(doc.name).toBe(example.name);
    expect(doc.id).toBe('');
    expect(doc.format).toBe(FLOW_FORMAT);
    expect(ctx.flowId).toBeNull();
  });

  it('says so when the example does not exist, and opens the starter', async () => {
    const ctx = await setup({ example: 'nope' }).bridge.getInitialContext();
    expect(ctx.status).toContain('nope');
    expect(JSON.parse(ctx.flowJson).name).toBe('Untitled flow');
  });

  it('fetches /editor/:flowId with credentials and restores format and interface from metadata.flow', async () => {
    const iface = { version: 1, inputs: [], outputs: [] };
    const fetchImpl = vi.fn(async () => jsonResponse({ success: true, flow: {
      id: 'f1', name: 'Mine', version: '2.0.0', canEdit: false,
      jsonContent: { nodes: [{ id: 'o', type: 'output', position: { x: 0, y: 0 }, data: { label: 'out' } }], edges: [] },
      metadata: { description: 'd', flow: { format: 3, interface: iface } },
    } }));
    const { bridge } = setup({ flowId: 'f1', example: 'ignored' }, { fetchImpl: fetchImpl as never });
    const ctx = await bridge.getInitialContext();
    expect(fetchImpl).toHaveBeenCalledWith('https://api.test/api/flows/f1', { credentials: 'include' });
    expect(ctx.flowId).toBe('f1');
    expect(ctx.canEdit).toBe(false);
    expect(bridge.currentFlowId()).toBe('f1');
    const doc = JSON.parse(ctx.flowJson);
    expect(doc).toMatchObject({ format: 3, interface: iface, name: 'Mine', version: '2.0.0', id: 'f1' });
  });

  it('leaves canEdit out when the API does not say', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ success: true, flow: { id: 'f1', name: 'x', jsonContent: { format: 3, nodes: [], edges: [] } } }));
    const ctx = await setup({ flowId: 'f1' }, { fetchImpl: fetchImpl as never }).bridge.getInitialContext();
    expect('canEdit' in ctx).toBe(false);
  });

  it('opens the starter with the reason when the flow cannot be fetched, and holds no id to save over', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ success: false, error: 'Flow not found' }));
    const { bridge } = setup({ flowId: 'gone' }, { fetchImpl: fetchImpl as never });
    const ctx = await bridge.getInitialContext();
    expect(ctx.status).toBe('Could not open this flow: Flow not found');
    expect(ctx.flowId).toBeNull();
    expect(bridge.currentFlowId()).toBeNull();
  });

  it('refuses a saved flow that is not format 3 instead of handing it to the studio', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ success: true, flow: { id: 'old', name: 'Old', jsonContent: { nodes: [], edges: [] } } }));
    const { bridge } = setup({ flowId: 'old' }, { fetchImpl: fetchImpl as never });
    const ctx = await bridge.getInitialContext();
    expect(ctx.status).toBeTruthy();
    expect(ctx.flowId).toBeNull();
    expect(JSON.parse(ctx.flowJson).name).toBe('Untitled flow');
  });

  it('opens ?tool=<slug> as a remix with no backend id', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ graph: { format: 3, name: 'Circle', nodes: [], edges: [], metadata: { tool: { timeout: 30 } } } }));
    const { bridge } = setup({ tool: 'circle gen' }, { fetchImpl: fetchImpl as never });
    const ctx = await bridge.getInitialContext();
    expect(fetchImpl).toHaveBeenCalledWith('https://api.test/api/tools/definitions/circle%20gen', { credentials: 'include' });
    const doc = JSON.parse(ctx.flowJson);
    expect(doc.name).toBe('Circle (Remix)');
    expect(doc.metadata).toEqual({ tool: { timeout: 30 }, remixedFromTool: 'circle gen' });
    expect(ctx.flowId).toBeNull();
  });

  it('says so when the tool cannot be opened', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, false));
    const ctx = await setup({ tool: 'x' }, { fetchImpl: fetchImpl as never }).bridge.getInitialContext();
    expect(ctx.status).toBe('Could not open this tool.');
  });
});

describe('loadSample', () => {
  it('returns the format 3 JSON of every example', async () => {
    const { bridge } = setup({});
    for (const example of EXAMPLE_FLOWS) {
      const doc = JSON.parse(await bridge.loadSample(example.id));
      expect(doc.format).toBe(FLOW_FORMAT);
      expect(doc.name).toBe(example.name);
      expect(doc.nodes).toHaveLength(example.nodes.length);
      expect(doc.id).toBe('');
    }
  });

  it('rejects an id that is not an example', async () => {
    await expect(setup({}).bridge.loadSample('nope')).rejects.toThrow('nope');
  });
});

describe('toBytes / sniffFormat', () => {
  it('reads typed arrays, buffers, number arrays and the numeric-keyed object a worker can return', () => {
    expect(toBytes(new Uint8Array([1, 2]))).toEqual(new Uint8Array([1, 2]));
    expect(toBytes(new Uint8ClampedArray([1, 2]))).toEqual(new Uint8Array([1, 2]));
    expect(toBytes(new Uint8Array([1, 2]).buffer)).toEqual(new Uint8Array([1, 2]));
    expect(toBytes([31, 139])).toEqual(new Uint8Array([31, 139]));
    expect(toBytes({ 0: 31, 1: 139, 2: 8 })).toEqual(new Uint8Array([31, 139, 8]));
    expect(toBytes({ a: 1 })).toBeNull();
    expect(toBytes({})).toBeNull();
    expect(toBytes('x')).toBeNull();
  });

  it('recognizes png, zip and ngrd by their first bytes', () => {
    expect(sniffFormat(new Uint8Array([...PNG, 1]))).toBe('png');
    expect(sniffFormat(new Uint8Array([0x50, 0x4b, 3, 4]))).toBe('zip');
    expect(sniffFormat(ngrd(1, 1))).toBe('ngrd');
    expect(sniffFormat(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(sniffFormat(new Uint8Array())).toBeNull();
  });
});

describe('collectArtifacts', () => {
  const none = async () => null;

  it('resolves a schematic handle to .schem bytes', async () => {
    const schem = new Uint8Array([31, 139, 8, 0]);
    const resolve = vi.fn(async () => ({ format: 'schem', data: schem }));
    const { artifacts, summary } = await collectArtifacts({ build: { _schematicHandle: 'h1', _meta: { blockCount: 12, dimensions: [2, 3, 2] } } }, resolve);
    expect(resolve).toHaveBeenCalledWith('h1');
    expect(artifacts).toEqual([{ key: 'build', format: 'schem', filename: 'build.schem', bytes: schem }]);
    expect(summary.build).toEqual({ kind: 'schematic', format: 'schem', filename: 'build.schem', byteLength: 4, blockCount: 12, dimensions: [2, 3, 2] });
  });

  it('reads schematic bytes that arrived as a numeric-keyed object', async () => {
    const { artifacts } = await collectArtifacts({ s: { _schematicHandle: 'h' } }, async () => ({ format: 'schem', data: { 0: 31, 1: 139 } }));
    expect(artifacts[0].bytes).toEqual(new Uint8Array([31, 139]));
  });

  it('reports a schematic whose handle is gone, with no file', async () => {
    const { artifacts, summary } = await collectArtifacts({ s: { _schematicHandle: 'h' } }, none);
    expect(artifacts).toEqual([]);
    expect(summary.s).toEqual({ kind: 'schematic', unavailable: true });
  });

  it('passes an already serialized schematic through in its own format', async () => {
    const { artifacts } = await collectArtifacts({ s: { format: 'litematic', data: new Uint8Array([1]) } }, none);
    expect(artifacts[0]).toMatchObject({ format: 'litematic', filename: 's.litematic' });
  });

  it('encodes an RGBA image as PNG', async () => {
    const { artifacts, summary } = await collectArtifacts({ preview: { width: 2, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]) } }, none);
    expect(artifacts[0].format).toBe('png');
    expect(artifacts[0].filename).toBe('preview.png');
    expect([...artifacts[0].bytes.slice(0, 4)]).toEqual(PNG);
    expect(summary.preview).toMatchObject({ kind: 'image', width: 2, height: 1 });
  });

  it('decodes a PNG data URL', async () => {
    const url = 'data:image/png;base64,' + btoa(String.fromCharCode(...PNG, 7));
    const { artifacts } = await collectArtifacts({ img: url }, none);
    expect(artifacts[0]).toMatchObject({ key: 'img', format: 'png', filename: 'img.png' });
    expect([...artifacts[0].bytes]).toEqual([...PNG, 7]);
  });

  it('keeps a grid as NGRD, from a worker handle or as raw bytes', async () => {
    const grid = ngrd(3, 2);
    const handle = { id: 'g1', format: 'json', metadata: { nativeType: 'Grid2D' } };
    const { artifacts, summary } = await collectArtifacts(
      { heightmap: handle, raw: grid },
      async () => ({ format: 'binary', data: grid, metadata: { nativeType: 'Grid2D', width: 3, height: 2 } }),
    );
    expect(artifacts.map((a) => [a.key, a.format, a.filename])).toEqual([['heightmap', 'ngrd', 'heightmap.ngrd'], ['raw', 'ngrd', 'raw.ngrd']]);
    expect(artifacts[0].bytes).toBe(grid);
    expect(summary.heightmap).toMatchObject({ kind: 'grid', width: 3, height: 2 });
  });

  it('describes a native value that has no file form', async () => {
    const { artifacts, summary } = await collectArtifacts(
      { field: { id: 'n1', format: 'json', metadata: { nativeType: 'Field' } } },
      async () => ({ format: 'json', data: '{"type":"Nucleation.Field","resident":true}' }),
    );
    expect(artifacts).toEqual([]);
    expect(summary.field).toEqual({ kind: 'native', nativeType: 'Field' });
  });

  it('keeps the name and format an export node chose', async () => {
    const zip = new Uint8Array([0x50, 0x4b, 3, 4]);
    const { artifacts } = await collectArtifacts({ pack: { format: 'zip', filename: 'datapack.zip', data: zip }, named: { filename: 'tower.schem', data: new Uint8Array([1]) } }, none);
    expect(artifacts[0]).toEqual({ key: 'pack', format: 'zip', filename: 'datapack.zip', bytes: zip });
    expect(artifacts[1]).toMatchObject({ format: 'schem', filename: 'tower.schem' });
  });

  it('writes text as UTF-8, with the output name as the extension when it is one', async () => {
    const { artifacts, summary } = await collectArtifacts({ mcfunction: 'say hi', notes: 'héllo' }, none);
    expect(artifacts.map((a) => [a.format, a.filename])).toEqual([['mcfunction', 'mcfunction.mcfunction'], ['txt', 'notes.txt']]);
    expect(text(artifacts[1].bytes)).toBe('héllo');
    expect(summary).toEqual({ mcfunction: 'say hi', notes: 'héllo' });
  });

  it('writes objects and plain lists as JSON, and gives numbers, booleans and null no file', async () => {
    const { artifacts, summary } = await collectArtifacts({ stats: { blocks: 3 }, list: [1, 2], count: 4, ok: true, nothing: null }, none);
    expect(artifacts.map((a) => [a.key, a.format, a.filename])).toEqual([['stats', 'json', 'stats.json'], ['list', 'json', 'list.json']]);
    expect(JSON.parse(text(artifacts[0].bytes))).toEqual({ blocks: 3 });
    expect(summary).toEqual({ stats: { blocks: 3 }, list: [1, 2], count: 4, ok: true, nothing: null });
  });

  it('gives each schematic of a list its own file, keyed by position', async () => {
    const resolve = vi.fn(async (id: string) => ({ format: 'schem', data: new Uint8Array([id.length]) }));
    const { artifacts, summary } = await collectArtifacts({ tiles: [[{ _schematicHandle: 'a' }], [{ _schematicHandle: 'bb' }]] }, resolve);
    expect(artifacts.map((a) => [a.key, a.filename])).toEqual([['tiles[0][0]', 'tiles[0][0].schem'], ['tiles[1][0]', 'tiles[1][0].schem']]);
    expect((summary.tiles as unknown[][])[1][0]).toMatchObject({ kind: 'schematic', byteLength: 1 });
  });

  it('makes filenames safe when an output name is not', async () => {
    const { artifacts } = await collectArtifacts({ 'a/b:c': { x: 1 } }, none);
    expect(artifacts[0].filename).toBe('a_b_c.json');
  });
});

describe('describeValue', () => {
  it('replaces handles and buffers so a trace is JSON', () => {
    const value = { s: { _schematicHandle: 'h', _meta: { blockCount: 2 } }, g: { id: 'x', metadata: { nativeType: 'Grid2D' } }, b: new Uint8Array(5), n: [1, 'a'] };
    expect(JSON.parse(JSON.stringify(describeValue(value)))).toEqual({
      s: { kind: 'schematic', blockCount: 2 }, g: { kind: 'native', nativeType: 'Grid2D' }, b: { kind: 'bytes', byteLength: 5 }, n: [1, 'a'],
    });
  });
});

describe('runFlow', () => {
  const flowJson = JSON.stringify(starterFlow());

  it('compiles with trace, runs in the worker with handles, and returns files, trace and stats', async () => {
    const { bridge, worker } = setup({});
    const schem = new Uint8Array([31, 139]);
    worker.executeScript.mockResolvedValue({ success: true, result: {
      __outputs: { schematic: { _schematicHandle: 'h1', _meta: { blockCount: 5 } } },
      __trace: { 'starter-code': { status: 'ok', ms: 3, value: { schematic: { _schematicHandle: 'h1', _meta: { blockCount: 5 } } } } },
    } });
    worker.getData.mockResolvedValue({ format: 'schem', data: schem });

    const result = await bridge.runFlow(flowJson, JSON.stringify({ radius: 4 }), []);

    const [source, inputs, options] = worker.executeScript.mock.calls[0];
    expect(source).toBe(compileFlow(starterFlow() as never, { trace: true }).source);
    expect(inputs).toEqual({ radius: 4, blend: 4 });
    expect(options).toEqual({ returnHandles: true, timeout: 60000 });

    expect(result.success).toBe(true);
    expect(result.error).toBeNull();
    expect(result.runnerLabel).toBe(RUNNER_LABEL);
    expect(result.artifacts).toEqual([{ key: 'schematic', format: 'schem', filename: 'schematic.schem', bytes: schem }]);
    expect(JSON.parse(result.outputsJson).schematic).toMatchObject({ kind: 'schematic', format: 'schem', byteLength: 2, blockCount: 5 });
    expect(JSON.parse(result.traceJson!)['starter-code']).toEqual({ status: 'ok', ms: 3, value: { schematic: { kind: 'schematic', blockCount: 5 } } });
    const stats = JSON.parse(result.statsJson!);
    expect(stats.nodeCount).toBeGreaterThan(0);
    expect(typeof stats.hash).toBe('string');
    for (const key of ['compileMs', 'runMs', 'totalMs']) expect(typeof stats[key]).toBe('number');
  });

  it('starts from the values on the canvas when the studio passes none', async () => {
    const flow = starterFlow() as unknown as { nodes: { id: string; data: Record<string, unknown> }[] };
    flow.nodes.find((n) => n.id === 'starter-radius')!.data.value = 12;
    const { bridge, worker } = setup({});
    await bridge.runFlow(JSON.stringify(flow), '', []);
    expect(worker.executeScript.mock.calls[0][1]).toMatchObject({ radius: 12 });
  });

  it('passes an attached file to its field as bytes with its name', async () => {
    const flow = {
      format: 3, id: '', name: 'f', version: '1', createdAt: 0,
      nodes: [
        { id: 'in', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'source', type: { kind: 'schematic' } } } },
        { id: 'out', type: 'output', position: { x: 0, y: 0 }, data: { label: 'copy' } },
      ],
      edges: [{ id: 'e', source: 'in', sourceHandle: 'output', target: 'out', targetHandle: 'input' }],
    };
    const { bridge, worker } = setup({});
    const bytes = new Uint8Array([9, 8, 7]);
    const result = await bridge.runFlow(JSON.stringify(flow), '{}', [{ fieldName: 'source', name: 'castle.litematic', bytes }]);
    expect(result.error).toBeNull();
    const passed = worker.executeScript.mock.calls[0][1].source;
    expect(passed.format).toBe('litematic');
    expect(passed.data).toBe(bytes);
    expect(passed.metadata).toEqual({ name: 'castle.litematic', fileSize: 3 });
  });

  it('collects the log lines the worker reports during the run, and stops listening after', async () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const { bridge, worker } = setup({});
    worker.on = (event, listener) => void listeners.set(event, listener as never);
    worker.off = vi.fn((event) => void listeners.delete(event));
    worker.executeScript.mockImplementation(async () => {
      listeners.get('progress')?.({ message: 'Log: placing blocks', data: { level: 'info' } });
      listeners.get('progress')?.({ message: 'tick', percent: 40 });
      return { success: true, result: { __outputs: {}, __trace: {} } };
    });
    const result = await bridge.runFlow(flowJson, '{}', []);
    expect(result.logs).toEqual(['[INFO] placing blocks']);
    expect(listeners.size).toBe(0);
  });

  it('reports a node that failed, and still returns the outputs that were produced', async () => {
    const { bridge, worker } = setup({});
    worker.executeScript.mockResolvedValue({ success: true, result: { __outputs: { note: 'partial' }, __trace: { 'starter-code': { status: 'error', message: 'boom' } } } });
    const result = await bridge.runFlow(flowJson, '{}', []);
    expect(result.success).toBe(false);
    expect(result.error).toBe('starter-code: boom');
    expect(result.artifacts).toHaveLength(1);
  });

  it('returns the worker error instead of throwing', async () => {
    const { bridge, worker } = setup({});
    worker.executeScript.mockResolvedValue({ success: false, error: { message: 'Timed out' } });
    expect(await bridge.runFlow(flowJson, '{}', [])).toMatchObject({ success: false, error: 'Timed out', artifacts: [], outputsJson: '{}' });
    worker.executeScript.mockRejectedValue(new Error('Worker not ready'));
    expect(await bridge.runFlow(flowJson, '{}', [])).toMatchObject({ success: false, error: 'Worker not ready' });
  });

  it('does not reach the worker for bad JSON, a wrong format, or a value out of range', async () => {
    const { bridge, worker } = setup({});
    expect((await bridge.runFlow('{nope', '{}', [])).error).toBe('The flow is not valid JSON.');
    expect((await bridge.runFlow(JSON.stringify({ nodes: [], edges: [] }), '{}', [])).success).toBe(false);
    expect((await bridge.runFlow(flowJson, '[1]', [])).error).toContain('JSON object');
    const outOfRange = await bridge.runFlow(flowJson, JSON.stringify({ radius: 999 }), []);
    expect(outOfRange.success).toBe(false);
    expect(outOfRange.error).toBeTruthy();
    expect(worker.executeScript).not.toHaveBeenCalled();
  });

  it('uses the timeout the flow declares, capped at five minutes', async () => {
    const { bridge, worker } = setup({});
    await bridge.runFlow(JSON.stringify({ ...starterFlow(), metadata: { tool: { timeout: 120 } } }), '{}', []);
    await bridge.runFlow(JSON.stringify({ ...starterFlow(), metadata: { tool: { timeout: 9999 } } }), '{}', []);
    expect(worker.executeScript.mock.calls.map((c) => c[2].timeout)).toEqual([120000, 300000]);
  });
});

describe('saveFlow', () => {
  const flowJson = JSON.stringify({ ...starterFlow(), name: 'Tower' });

  it('creates a flow from an unsaved canvas, moves the URL to it, and updates it in place after', async () => {
    const save = vi.fn()
      .mockResolvedValueOnce({ flow: { id: 'new1', name: 'Tower', status: 'draft' }, mode: 'created' })
      .mockResolvedValueOnce({ flow: { id: 'new1', name: 'Tower' }, mode: 'updated' });
    const { bridge, navigate, notify } = setup({}, { save });

    const first = await bridge.saveFlow(flowJson);
    expect(save.mock.calls[0][0]).toMatchObject({ name: 'Tower', format: 3 });
    expect(save.mock.calls[0][1]).toMatchObject({ flowId: null, canEdit: undefined, serverUrl: 'https://api.test' });
    expect(first).toEqual({ ok: true, flowId: 'new1', mode: 'created', message: 'Tool saved as a draft' });
    expect(navigate).toHaveBeenCalledWith('/editor/new1', { replace: true });
    expect(notify).toHaveBeenCalledWith('Tool saved as a draft', 'success');
    expect(bridge.currentFlowId()).toBe('new1');

    const second = await bridge.saveFlow(flowJson);
    expect(save.mock.calls[1][1]).toMatchObject({ flowId: 'new1', canEdit: true });
    expect(second).toMatchObject({ ok: true, mode: 'updated', message: 'Tool saved' });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("saves someone else's flow as a copy, using the id and canEdit the load returned", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ success: true, flow: { id: 'theirs', name: 'Theirs', canEdit: false, jsonContent: { format: 3, nodes: [], edges: [] } } }));
    const save = vi.fn().mockResolvedValue({ flow: { id: 'mine', name: 'Theirs (copy)' }, mode: 'copied' });
    const { bridge, navigate, notify } = setup({ flowId: 'theirs' }, { save, fetchImpl: fetchImpl as never });
    await bridge.getInitialContext();
    const result = await bridge.saveFlow(flowJson);
    expect(save.mock.calls[0][1]).toMatchObject({ flowId: 'theirs', canEdit: false });
    expect(result).toMatchObject({ ok: true, flowId: 'mine', mode: 'copied' });
    expect(result.message).toContain('saved as your own copy');
    expect(navigate).toHaveBeenCalledWith('/editor/mine', { replace: false });
    expect(notify).toHaveBeenCalledWith(result.message, 'success');
  });

  it('names an unnamed flow rather than sending an empty name', async () => {
    const save = vi.fn().mockResolvedValue({ flow: { id: 'x', name: 'Untitled flow' }, mode: 'created' });
    await setup({}, { save }).bridge.saveFlow(JSON.stringify({ ...starterFlow(), name: '' }));
    expect(save.mock.calls[0][0].name).toBe('Untitled flow');
  });

  it('reports a failed save with a toast and keeps the URL', async () => {
    const save = vi.fn().mockRejectedValue(new SaveFlowError('You are banned.', 403));
    const { bridge, navigate, notify } = setup({}, { save });
    expect(await bridge.saveFlow(flowJson)).toEqual({ ok: false, flowId: null, message: 'You are banned.' });
    expect(notify).toHaveBeenCalledWith('You are banned.', 'error');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('offers sign-in when the save was refused for being signed out', async () => {
    const save = vi.fn().mockRejectedValue(new SaveFlowError('Sign in to save flows.', 401));
    const { bridge, notify } = setup({}, { save, loginUrl: () => 'https://site/login' });
    expect((await bridge.saveFlow(flowJson)).ok).toBe(false);
    expect(notify).toHaveBeenCalledWith('Sign in to save flows.', 'error', { href: 'https://site/login', hrefLabel: 'Sign in' });
  });

  it('does not call the API for a document that is not a format 3 flow', async () => {
    const save = vi.fn();
    const { bridge, notify } = setup({}, { save });
    expect((await bridge.saveFlow('{bad')).ok).toBe(false);
    expect((await bridge.saveFlow(JSON.stringify({ nodes: [], edges: [] }))).ok).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

describe('browser helpers', () => {
  function captureInput() {
    const clicked: HTMLInputElement[] = [];
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      clicked.push(this);
    });
    return { get input() { return clicked[0]; }, restore: () => click.mockRestore() };
  }

  it('pickFile resolves with the chosen file name and bytes, and removes its input', async () => {
    const captured = captureInput();
    const picked = setup({}).bridge.pickFile('.schem,.litematic');
    const input = captured.input;
    expect(input.accept).toBe('.schem,.litematic');
    Object.defineProperty(input, 'files', { value: [{ name: 'castle.schem', arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }] });
    input.dispatchEvent(new Event('change'));
    expect(await picked).toEqual({ name: 'castle.schem', bytes: new Uint8Array([1, 2, 3]) });
    expect(document.body.contains(input)).toBe(false);
    captured.restore();
  });

  it('pickFile resolves null when the picker is cancelled', async () => {
    const captured = captureInput();
    const picked = setup({}).bridge.pickFile('');
    captured.input.dispatchEvent(new Event('cancel'));
    expect(await picked).toBeNull();
    captured.restore();
  });

  it('downloadFile clicks a link named after the file and revokes its URL', async () => {
    vi.useFakeTimers();
    const blobs: Blob[] = [];
    const create = vi.fn((blob: Blob) => (blobs.push(blob), 'blob:x'));
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    let downloaded = '';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloaded = this.download + '|' + this.getAttribute('href');
    });
    setup({}).bridge.downloadFile('tower.schem', new Uint8Array([1, 2, 3, 4]));
    expect(downloaded).toBe('tower.schem|blob:x');
    expect(blobs[0].size).toBe(4);
    expect(document.querySelector('a[download]')).toBeNull();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:x');
    click.mockRestore();
    vi.useRealTimers();
  });

  it('navigate goes through the router, openDocs raises the docs event, and meta changes are forwarded', () => {
    const onMeta = vi.fn();
    const { bridge, navigate } = setup({}, { onMeta });
    bridge.navigate('/mine');
    expect(navigate).toHaveBeenCalledWith('/mine');
    const opened = vi.fn();
    window.addEventListener('flow:open-docs', opened);
    bridge.openDocs();
    window.removeEventListener('flow:open-docs', opened);
    expect(opened).toHaveBeenCalledTimes(1);
    bridge.onFlowMetaChanged!({ name: 'Tower', dirty: true });
    expect(onMeta).toHaveBeenCalledWith({ name: 'Tower', dirty: true });
  });
});
