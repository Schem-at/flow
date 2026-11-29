/**
 * The browser side of the GPUI flow-studio editor.
 *
 * flow-studio (Rust, compiled to WASM) runs in a same-origin iframe at
 * /studio/index.html and talks to this app through one object. The app
 * publishes it as window.__FLOW_BRIDGE_HOST__; the studio page wraps it in an
 * adapter of its own window's types and hands the WASM that adapter as
 * window.__FLOW_BRIDGE__. This module builds the object for an editor
 * route: it hands the studio its first document, runs flows in the shared
 * worker, and saves, picks and downloads files through the app's existing code.
 *
 * No React and no worker import here: the worker, the router and the toast
 * surface are passed in, so the whole bridge is testable without a browser.
 */
import {
  assertFlowFormat,
  compileFlow,
  encodePng,
  FLOW_FORMAT,
  validateInputs,
  type FlowData,
} from '@flow/core';
import { EXAMPLE_FLOWS } from './exampleFlows';
import { fromStoredFlow } from './storedFlow';
import { saveFlow as saveFlowToApi, SaveFlowError, type FlowPayload, type SaveMode } from './saveFlow';
import { toast as showToast } from './toast';
import { collectFlowInputs, type TracePlanNode } from './tracePlan';
import { formatProgressLog } from './progressLog';
import { filenameForOutput } from './downloadFile';

// ── The contract (gpui-flow-bridge-contract.md) ─────────────────────────────

export interface FlowSampleSummary {
  id: string;
  name: string;
  description?: string;
}

export interface InitialFlowContext {
  /** Flow format-3 JSON string. */
  flowJson: string;
  /** Backend flow id if saved, else null. */
  flowId: string | null;
  /** Whether the user may overwrite in place (undefined = unknown). */
  canEdit?: boolean;
  samples: FlowSampleSummary[];
  status?: string;
}

export interface BridgeArtifact {
  /** Output name; an element of a list output is "name[0]", "name[0][1]"… */
  key: string;
  /** File extension without the dot. */
  format: string;
  filename: string;
  bytes: Uint8Array;
}

export interface BridgeRunResult {
  success: boolean;
  runnerLabel: string;
  outputsJson: string;
  statsJson?: string | null;
  traceJson?: string | null;
  logs: string[];
  artifacts: BridgeArtifact[];
  error?: string | null;
}

export interface BridgeSaveResult {
  ok: boolean;
  flowId?: string | null;
  mode?: SaveMode;
  message: string;
}

export interface BridgePickedFile {
  name: string;
  bytes: Uint8Array;
}

export interface BridgeFileInput {
  fieldName: string;
  name: string;
  bytes: Uint8Array;
}

export interface FlowBridge {
  getInitialContext(): Promise<InitialFlowContext>;
  loadSample(sampleId: string): Promise<string>;
  runFlow(flowJson: string, inputsJson: string, fileInputs: BridgeFileInput[]): Promise<BridgeRunResult>;
  saveFlow(flowJson: string): Promise<BridgeSaveResult>;
  pickFile(accept: string): Promise<BridgePickedFile | null>;
  downloadFile(filename: string, bytes: Uint8Array): void;
  navigate(path: string): void;
  openDocs(): void;
  onFlowMetaChanged?(meta: { name: string; dirty: boolean }): void;
}

declare global {
  interface Window {
    /** The app's bridge, on the app's window. The studio page adapts it into its own window.__FLOW_BRIDGE__. */
    __FLOW_BRIDGE_HOST__?: FlowBridge;
  }
}

export const RUNNER_LABEL = 'Browser (@flow/core + nucleation.wasm)';

// ── Routes ──────────────────────────────────────────────────────────────────

/** What an editor URL asks for: /editor/:flowId, ?example=<id>, ?tool=<slug>, or nothing. */
export interface StudioRoute {
  flowId?: string | null;
  example?: string | null;
  tool?: string | null;
}

/** One string per document a route opens. A saved flow wins over ?example, which wins over ?tool. */
export function routeIdentity(route: StudioRoute): string {
  if (route.flowId) return 'flow:' + route.flowId;
  if (route.example) return 'example:' + route.example;
  if (route.tool) return 'tool:' + route.tool;
  return 'blank';
}

/**
 * Whether a route change keeps the running studio. It does when the route opens
 * the same document, and when it is the URL of the flow the studio just saved:
 * saving a new flow moves the URL to /editor/<id>, and that must not reload the
 * editor the user is working in.
 */
export function continuesSession(session: { identity: string; flowId: string | null }, route: StudioRoute): boolean {
  if (routeIdentity(route) === session.identity) return true;
  return !!route.flowId && route.flowId === session.flowId;
}

// ── Starter flow ────────────────────────────────────────────────────────────

const STARTER_CODE = [
  "const radius = input.slider('radius', { min: 2, max: 24, default: 10 });",
  "const blend = input.slider('blend', { min: 0, max: 12, default: 4 });",
  '',
  "progress(0.3, 'Shaping');",
  '// Two spheres melted into each other. Fields are signed distance shapes: combine them, then fill.',
  'const shape = Field.sphere(radius).smoothUnion(Field.sphere(radius * 0.6).translate(0, radius, 0), blend);',
  '',
  "progress(0.7, 'Filling with blocks');",
  "const material = Material.oklabGradient('#fbbf24', '#9a3412', { family: 'concrete', axis: 'y', min: -radius, max: radius * 1.6, dither: true });",
  "return { schematic: shape.voxelize(material, { name: 'Starter' }) };",
  '',
].join('\n');

/** The document a blank /editor opens: two inputs in a section, one code node, one output. Runs as is. */
export function starterFlow(): FlowData {
  const slider = (min: number, max: number, value: number) => ({ kind: 'number', widget: 'slider', min, max, default: value });
  return {
    format: FLOW_FORMAT,
    id: '',
    name: 'Untitled flow',
    version: '1.0.0',
    createdAt: 0,
    nodes: [
      {
        id: 'starter-radius',
        type: 'input',
        position: { x: 0, y: 0 },
        data: { field: { name: 'radius', label: 'Radius', description: 'Radius of the lower sphere, in blocks', type: { ...slider(2, 24, 10), step: 1, integer: true } } },
      },
      {
        id: 'starter-blend',
        type: 'input',
        position: { x: 0, y: 140 },
        data: { field: { name: 'blend', label: 'Blend', description: 'How far the two spheres melt into each other. 0 is a hard join.', type: { ...slider(0, 12, 4), step: 1, integer: true } } },
      },
      {
        id: 'starter-code',
        type: 'code',
        position: { x: 340, y: 40 },
        data: {
          label: 'Shape',
          code: STARTER_CODE,
          contract: { inputs: { radius: slider(2, 24, 10), blend: slider(0, 12, 4) }, outputs: { schematic: { kind: 'schematic' } } },
        },
      },
      { id: 'starter-output', type: 'output', position: { x: 720, y: 60 }, data: { label: 'schematic' } },
    ],
    edges: [
      { id: 'starter-e-radius', source: 'starter-radius', sourceHandle: 'output', target: 'starter-code', targetHandle: 'radius' },
      { id: 'starter-e-blend', source: 'starter-blend', sourceHandle: 'output', target: 'starter-code', targetHandle: 'blend' },
      { id: 'starter-e-out', source: 'starter-code', sourceHandle: 'schematic', target: 'starter-output', targetHandle: 'input' },
    ],
    interface: {
      version: 1,
      inputs: [{ section: { id: 'starter-settings', label: 'Settings', description: 'Size and smoothness of the shape', items: [{ field: 'starter-radius' }, { field: 'starter-blend' }] } }],
      outputs: [{ field: 'starter-output' }],
    },
  } as unknown as FlowData;
}

// ── Output artifacts ────────────────────────────────────────────────────────

const SCHEMATIC_FORMATS = new Set(['schem', 'schematic', 'litematic', 'nbt', 'mcstructure', 'snapshot']);
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const NGRD_MAGIC = [0x4e, 0x47, 0x52, 0x44];

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer);

/**
 * Bytes from any shape they arrive in: a typed array, an ArrayBuffer, an array
 * of numbers, or the numeric-keyed object a Uint8Array can turn into on its
 * way out of the worker ({0: 31, 1: 139, …}).
 */
export function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return data.every((n) => typeof n === 'number') ? Uint8Array.from(data as number[]) : null;
  if (isDict(data)) {
    const keys = Object.keys(data);
    if (keys.length === 0 || !keys.every((k, i) => k === String(i))) return null;
    const out = new Uint8Array(keys.length);
    for (let i = 0; i < keys.length; i++) out[i] = Number(data[String(i)]);
    return out;
  }
  return null;
}

const startsWith = (bytes: Uint8Array, magic: number[]) => bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);

/** png, zip or ngrd when the bytes say so, else null. */
export function sniffFormat(bytes: Uint8Array): 'png' | 'zip' | 'ngrd' | null {
  if (startsWith(bytes, PNG_MAGIC)) return 'png';
  if (startsWith(bytes, ZIP_MAGIC)) return 'zip';
  if (startsWith(bytes, NGRD_MAGIC)) return 'ngrd';
  return null;
}

function dataUrlBytes(url: string): { mime: string; bytes: Uint8Array } | null {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url);
  if (!match) return null;
  try {
    const text = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
    return { mime: match[1], bytes: Uint8Array.from(text, (c) => c.charCodeAt(0)) };
  } catch {
    return null;
  }
}

const schematicHandle = (v: unknown): string | null => (isDict(v) && typeof v._schematicHandle === 'string' ? v._schematicHandle : null);
/** A handle to a native value (Grid2D…) resident in the worker. */
const nativeHandle = (v: unknown): string | null =>
  isDict(v) && typeof v.id === 'string' && isDict(v.metadata) && typeof v.metadata.nativeType === 'string' ? v.id : null;

function isRgbaImage(v: unknown): v is { width: number; height: number; data: unknown } {
  if (!isDict(v) || typeof v.width !== 'number' || typeof v.height !== 'number') return false;
  const bytes = toBytes(v.data);
  return !!bytes && v.width > 0 && v.height > 0 && bytes.byteLength === v.width * v.height * 4;
}

/** True when a value holds something that is a file rather than JSON, at any depth. */
function hasBinary(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return typeof value === 'string' && value.startsWith('data:image/');
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return true;
  if (Array.isArray(value)) return value.some((item) => hasBinary(item, depth + 1));
  const obj = value as Dict;
  if (schematicHandle(obj) || nativeHandle(obj) || isRgbaImage(obj)) return true;
  if ('data' in obj && ('format' in obj || 'filename' in obj) && toBytes(obj.data)) return true;
  return false;
}

const jsonSafe = (_key: string, v: unknown) => (ArrayBuffer.isView(v) ? '<' + (v as ArrayBufferView).byteLength + ' bytes>' : v);
const extensionOf = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
// eslint-disable-next-line no-control-regex
const safeStem = (key: string) => key.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_') || 'output';

export type ResolveHandle = (handleId: string) => Promise<unknown>;

interface Extracted {
  artifacts: BridgeArtifact[];
  /** What outputsJson says about the value: the value itself when it is JSON, else a description of the file. */
  summary: unknown;
}

function fileOf(key: string, kind: string, format: string, bytes: Uint8Array, filename?: string, extra: Dict = {}): Extracted {
  const name = filename && extensionOf(filename) ? filename : (filename || safeStem(key)) + '.' + format;
  return {
    artifacts: [{ key, format, filename: name, bytes }],
    summary: { kind, format, filename: name, byteLength: bytes.byteLength, ...extra },
  };
}

async function extract(key: string, value: unknown, resolve: ResolveHandle): Promise<Extracted> {
  if (value === null || value === undefined) return { artifacts: [], summary: null };

  if (typeof value === 'string') {
    const image = value.startsWith('data:image/') ? dataUrlBytes(value) : null;
    if (image) return fileOf(key, 'image', image.mime === 'image/png' ? 'png' : image.mime.slice(6).replace('+xml', ''), image.bytes);
    const filename = filenameForOutput(key, safeStem(key));
    return { artifacts: [{ key, format: extensionOf(filename), filename, bytes: new TextEncoder().encode(value) }], summary: value };
  }
  if (typeof value !== 'object') return { artifacts: [], summary: value };

  const raw = toBytes(ArrayBuffer.isView(value) || value instanceof ArrayBuffer ? value : null);
  if (raw) {
    const sniffed = sniffFormat(raw);
    return fileOf(key, sniffed === 'png' ? 'image' : sniffed === 'ngrd' ? 'grid' : 'file', sniffed ?? 'bin', raw);
  }

  if (Array.isArray(value)) {
    if (!hasBinary(value)) return jsonArtifact(key, value);
    const parts = await Promise.all(value.map((item, i) => extract(key + '[' + i + ']', item, resolve)));
    return { artifacts: parts.flatMap((p) => p.artifacts), summary: parts.map((p) => p.summary) };
  }

  const obj = value as Dict;

  const schematicId = schematicHandle(obj);
  if (schematicId) {
    const resolved = await resolve(schematicId);
    const bytes = toBytes(isDict(resolved) ? resolved.data : resolved);
    const meta = isDict(obj._meta) ? obj._meta : {};
    if (!bytes) return { artifacts: [], summary: { kind: 'schematic', unavailable: true, ...meta } };
    const format = isDict(resolved) && typeof resolved.format === 'string' && SCHEMATIC_FORMATS.has(resolved.format) ? resolved.format : 'schem';
    return fileOf(key, 'schematic', format, bytes, undefined, meta);
  }

  const nativeId = nativeHandle(obj);
  if (nativeId) {
    const nativeType = String((obj.metadata as Dict).nativeType);
    const resolved = await resolve(nativeId);
    const bytes = isDict(resolved) ? toBytes(resolved.data) : null;
    if (bytes && sniffFormat(bytes) === 'ngrd') {
      const meta = isDict(resolved) && isDict(resolved.metadata) ? resolved.metadata : {};
      return fileOf(key, 'grid', 'ngrd', bytes, undefined, { width: meta.width, height: meta.height });
    }
    return { artifacts: [], summary: { kind: 'native', nativeType } };
  }

  if (isRgbaImage(obj)) {
    const png = encodePng(obj.width, obj.height, toBytes(obj.data)!);
    return fileOf(key, 'image', 'png', png, undefined, { width: obj.width, height: obj.height });
  }

  // Already a file: a serialized schematic, or what an export node produced.
  if ('data' in obj && ('format' in obj || 'filename' in obj)) {
    const bytes = typeof obj.data === 'string' ? new TextEncoder().encode(obj.data) : toBytes(obj.data);
    if (bytes) {
      const filename = typeof obj.filename === 'string' ? obj.filename : isDict(obj.metadata) && typeof obj.metadata.name === 'string' && extensionOf(obj.metadata.name) ? obj.metadata.name : undefined;
      const declared = typeof obj.format === 'string' && obj.format !== 'binary' ? obj.format : '';
      const format = declared || (filename && extensionOf(filename)) || sniffFormat(bytes) || 'bin';
      const kind = SCHEMATIC_FORMATS.has(format) ? 'schematic' : format === 'png' ? 'image' : format === 'ngrd' ? 'grid' : 'file';
      return fileOf(key, kind, format, bytes, filename && extensionOf(filename) ? filename : undefined);
    }
  }

  return jsonArtifact(key, obj);
}

function jsonArtifact(key: string, value: unknown): Extracted {
  const bytes = new TextEncoder().encode(JSON.stringify(value, jsonSafe, 2));
  return { artifacts: [{ key, format: 'json', filename: safeStem(key) + '.json', bytes }], summary: value };
}

/**
 * Every output of a run as files the studio's viewers can open, plus the JSON
 * summary of the outputs. Schematics come out of the worker as handles and are
 * resolved to .schem bytes here; RGBA images are encoded to PNG; grids stay
 * NGRD; text, JSON and already-exported files pass through as bytes. Numbers
 * and booleans have no file and appear only in the summary.
 */
export async function collectArtifacts(
  outputs: Record<string, unknown>,
  resolve: ResolveHandle,
): Promise<{ artifacts: BridgeArtifact[]; summary: Record<string, unknown> }> {
  const artifacts: BridgeArtifact[] = [];
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) {
    const part = await extract(key, value, resolve);
    artifacts.push(...part.artifacts);
    summary[key] = part.summary;
  }
  return { artifacts, summary };
}

/** A trace value with every handle and byte buffer replaced by a short description, so it is JSON. */
export function describeValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return { kind: 'bytes', byteLength: (value as ArrayBuffer).byteLength };
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.map((item) => describeValue(item, depth + 1));
  const obj = value as Dict;
  if (schematicHandle(obj)) return { kind: 'schematic', ...(isDict(obj._meta) ? obj._meta : {}) };
  if (nativeHandle(obj)) return { kind: 'native', nativeType: (obj.metadata as Dict).nativeType };
  if (isRgbaImage(obj)) return { kind: 'image', width: obj.width, height: obj.height };
  const out: Dict = {};
  for (const [k, v] of Object.entries(obj)) out[k] = describeValue(v, depth + 1);
  return out;
}

// ── The bridge ──────────────────────────────────────────────────────────────

/** The part of the shared WorkerClient the bridge uses. */
export interface BridgeWorker {
  executeScript(
    code: string,
    inputs: Record<string, unknown>,
    options: { timeout?: number; returnHandles?: boolean },
  ): Promise<{ success: boolean; result?: unknown; error?: { message?: string } | null }>;
  getData(handleId: string): Promise<unknown>;
  on?(event: string, listener: (payload: never) => void): void;
  off?(event: string, listener: (payload: never) => void): void;
}

export interface BridgeDeps {
  serverUrl: string;
  /** React Router's navigate. */
  navigate(path: string, options?: { replace?: boolean }): void;
  /** The page's shared worker client (hooks/useLocalExecutor). Called on the first run. */
  getWorker(): BridgeWorker;
  fetchImpl?: typeof fetch;
  save?: typeof saveFlowToApi;
  notify?: typeof showToast;
  examples?: FlowData[];
  /** Where to send a signed-out user who tries to save. */
  loginUrl?: () => string;
  onMeta?(meta: { name: string; dirty: boolean }): void;
}

export interface FlowBridgeSession extends FlowBridge {
  readonly route: StudioRoute;
  /** The backend id of the open flow: the route's, or the one a save created. */
  currentFlowId(): string | null;
}

type FlowDoc = FlowData & { nodes: TracePlanNode[]; metadata?: Dict };
type CompileInput = Parameters<typeof compileFlow>[0];

function parseFlow(flowJson: string): FlowDoc {
  let doc: unknown;
  try {
    doc = JSON.parse(flowJson);
  } catch {
    throw new Error('The flow is not valid JSON.');
  }
  assertFlowFormat(doc as never);
  return doc as FlowDoc;
}

export function createFlowBridge(route: StudioRoute, deps: BridgeDeps): FlowBridgeSession {
  const doFetch = (...args: Parameters<typeof fetch>) => (deps.fetchImpl ?? fetch)(...args);
  const notify = deps.notify ?? showToast;
  const save = deps.save ?? saveFlowToApi;
  const examples = deps.examples ?? EXAMPLE_FLOWS;
  const samples: FlowSampleSummary[] = examples.map((flow) => {
    const description = (flow.metadata as { description?: unknown } | undefined)?.description;
    return { id: flow.id, name: flow.name, ...(typeof description === 'string' && description ? { description } : {}) };
  });

  let flowId: string | null = null;
  let canEdit: boolean | undefined;

  const context = (doc: unknown, extra: Partial<InitialFlowContext> = {}): InitialFlowContext => ({
    flowJson: JSON.stringify(doc),
    flowId: null,
    samples,
    ...extra,
  });
  /** The starter document with the reason the requested one could not be opened. */
  const fallback = (status: string) => context(starterFlow(), { status });

  async function savedFlow(id: string): Promise<InitialFlowContext> {
    let flow: Dict;
    try {
      const res = await doFetch(deps.serverUrl + '/api/flows/' + encodeURIComponent(id), { credentials: 'include' });
      const json = (await res.json()) as { success?: boolean; error?: string; flow?: Dict };
      if (!json.success || !json.flow) throw new Error(json.error || 'Flow not found');
      flow = json.flow;
    } catch (err) {
      return fallback('Could not open this flow: ' + (err as Error).message);
    }
    const metadata = (flow.metadata ?? undefined) as Dict | undefined;
    const doc = { ...fromStoredFlow((flow.jsonContent ?? {}) as Dict, metadata), id: flow.id, name: flow.name, version: flow.version, metadata };
    try {
      assertFlowFormat(doc as never);
    } catch (err) {
      return fallback((err as Error).message);
    }
    flowId = String(flow.id);
    canEdit = typeof flow.canEdit === 'boolean' ? flow.canEdit : undefined;
    return context(doc, { flowId, ...(canEdit === undefined ? {} : { canEdit }) });
  }

  async function officialTool(slug: string): Promise<InitialFlowContext> {
    try {
      const res = await doFetch(deps.serverUrl + '/api/tools/definitions/' + encodeURIComponent(slug), { credentials: 'include' });
      if (!res.ok) throw new Error('Could not open this tool.');
      const { graph } = (await res.json()) as { graph: Dict };
      const doc = { ...graph, id: '', name: String(graph.name ?? slug) + ' (Remix)', metadata: { ...((graph.metadata as Dict) ?? {}), remixedFromTool: slug } };
      assertFlowFormat(doc as never);
      return context(doc);
    } catch (err) {
      return fallback((err as Error).message || 'Could not open this tool.');
    }
  }

  const sample = (id: string) => examples.find((flow) => flow.id === id);
  /** Examples are never saved in place: no id, so Save creates a new flow. */
  const sampleDoc = (flow: FlowData) => ({ ...flow, id: '', createdAt: Date.now() });

  const bridge: FlowBridgeSession = {
    route,
    currentFlowId: () => flowId,

    async getInitialContext() {
      if (route.flowId) return savedFlow(route.flowId);
      if (route.example) {
        const flow = sample(route.example);
        return flow ? context(sampleDoc(flow)) : fallback('No example named "' + route.example + '".');
      }
      if (route.tool) return officialTool(route.tool);
      return context(starterFlow());
    },

    async loadSample(sampleId) {
      const flow = sample(sampleId);
      if (!flow) throw new Error('No example named "' + sampleId + '".');
      return JSON.stringify(sampleDoc(flow));
    },

    async runFlow(flowJson, inputsJson, fileInputs) {
      const logs: string[] = [];
      const failed = (error: string, statsJson: string | null = null): BridgeRunResult => ({
        success: false, runnerLabel: RUNNER_LABEL, outputsJson: '{}', statsJson, traceJson: null, logs, artifacts: [], error,
      });
      const started = performance.now();

      let doc: FlowDoc;
      let source: string;
      let inputs: Record<string, unknown>;
      let stats: { compileMs: number; nodeCount: number; hash: string };
      try {
        doc = parseFlow(flowJson);
        const given = inputsJson.trim() ? (JSON.parse(inputsJson) as unknown) : {};
        if (!isDict(given)) throw new Error('Inputs must be a JSON object of field name to value.');
        // An editor run starts from what is on the canvas, then what the studio passed, then attached files.
        const values: Record<string, unknown> = { ...collectFlowInputs(doc.nodes), ...given };
        for (const file of fileInputs ?? []) {
          values[file.fieldName] = {
            format: extensionOf(file.name) || 'bin',
            // Re-viewed in this window: the studio's arrays come from the iframe's realm.
            data: toBytes(file.bytes) ?? file.bytes,
            metadata: { name: file.name, fileSize: file.bytes.byteLength },
          };
        }
        inputs = validateInputs(doc as never, values);
        const compiled = compileFlow(doc as CompileInput, { trace: true });
        source = compiled.source;
        stats = { compileMs: performance.now() - started, nodeCount: doc.nodes.length, hash: compiled.hash };
      } catch (err) {
        return failed((err as Error).message || 'The flow could not be compiled.');
      }

      const worker = deps.getWorker();
      const onProgress = (payload: { message?: string; percent?: number }) => {
        if (typeof payload?.percent === 'number') return; // progress ticks would flood the log
        const line = formatProgressLog(payload as never);
        if (line) logs.push(line);
      };
      worker.on?.('progress', onProgress as never);
      const runStarted = performance.now();
      const timeoutSeconds = Number((doc.metadata?.tool as Dict | undefined)?.timeout) || 60;
      try {
        const raw = await worker.executeScript(source, inputs, { returnHandles: true, timeout: Math.min(300000, timeoutSeconds * 1000) });
        const runMs = performance.now() - runStarted;
        const statsJson = () => JSON.stringify({ ...stats, runMs, totalMs: performance.now() - started });
        if (!raw.success) return failed(raw.error?.message || 'Flow execution failed', statsJson());

        const result = (isDict(raw.result) ? raw.result : {}) as Dict;
        const trace = isDict(result.__trace) ? (result.__trace as Record<string, Dict>) : null;
        const outputs = (trace ? (isDict(result.__outputs) ? result.__outputs : {}) : result) as Record<string, unknown>;
        const resolve = (id: string) => worker.getData(id);
        const { artifacts, summary } = await collectArtifacts(outputs, resolve);
        // Also materialize intermediate `preview` / `viewer` node artifacts from the live trace
        // so canvas preview cards render inline thumbnails (PNGs, NGRD heightmaps, intermediate
        // 3D schematics, tables, etc.) and open full interactive viewers when clicked.
        if (trace) {
          const usedKeys = new Set(artifacts.map((a) => a.key));
          for (const node of doc.nodes) {
            if (node.type !== 'preview' && node.type !== 'viewer') continue;
            const entry = trace[node.id];
            if (!entry || entry.status !== 'ok' || entry.value === undefined || entry.value === null) continue;
            const rawLabel = typeof node.data?.label === 'string' ? node.data.label.trim() : '';
            const key = rawLabel && !usedKeys.has(rawLabel) ? rawLabel : node.id;
            if (usedKeys.has(key)) continue;
            const part = await extract(key, entry.value, resolve);
            if (part.artifacts.length > 0) {
              usedKeys.add(key);
              artifacts.push(...part.artifacts);
            }
          }
        }
        const failures = Object.entries(trace ?? {}).filter(([, entry]) => entry.status === 'error');
        return {
          success: failures.length === 0,
          runnerLabel: RUNNER_LABEL,
          outputsJson: JSON.stringify(summary, jsonSafe),
          statsJson: statsJson(),
          traceJson: trace ? JSON.stringify(Object.fromEntries(Object.entries(trace).map(([id, entry]) => [id, { ...entry, value: describeValue(entry.value) }]))) : null,
          logs,
          artifacts,
          error: failures.length ? failures.map(([id, entry]) => id + ': ' + String(entry.message ?? 'failed')).join('\n') : null,
        };
      } catch (err) {
        return failed((err as Error).message || 'Flow execution failed');
      } finally {
        worker.off?.('progress', onProgress as never);
      }
    },

    async saveFlow(flowJson) {
      try {
        const doc = parseFlow(flowJson);
        const outcome = await save({ ...doc, name: doc.name || 'Untitled flow' } as unknown as FlowPayload, { flowId, canEdit, serverUrl: deps.serverUrl, fetchImpl: deps.fetchImpl });
        const { flow, mode } = outcome;
        flowId = flow.id;
        canEdit = true;
        if (mode === 'created' || mode === 'copied') deps.navigate('/editor/' + flow.id, { replace: mode === 'created' });
        const message = mode === 'copied'
          ? "This flow belongs to someone else, so it was saved as your own copy. You're now editing the copy."
          : flow.status === 'draft' ? 'Tool saved as a draft' : 'Tool saved';
        notify(message, 'success');
        return { ok: true, flowId: flow.id, mode, message };
      } catch (err) {
        const message = (err as Error).message || 'Save failed';
        if (err instanceof SaveFlowError && err.status === 401 && deps.loginUrl) notify(message, 'error', { href: deps.loginUrl(), hrefLabel: 'Sign in' });
        else notify(message, 'error');
        return { ok: false, flowId, message };
      }
    },

    pickFile(accept) {
      return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        if (accept) input.accept = accept;
        input.style.display = 'none';
        let settled = false;
        const finish = (value: BridgePickedFile | null) => {
          if (settled) return;
          settled = true;
          input.remove();
          resolve(value);
        };
        input.addEventListener('change', () => {
          const file = input.files?.[0];
          if (!file) return finish(null);
          file.arrayBuffer().then((buffer) => finish({ name: file.name, bytes: new Uint8Array(buffer) }), () => finish(null));
        });
        input.addEventListener('cancel', () => finish(null));
        document.body.appendChild(input);
        input.click();
      });
    },

    downloadFile(filename, bytes) {
      // Copied: the bytes may be a view into WASM memory, which can move before the browser reads the blob.
      const url = URL.createObjectURL(new Blob([bytes.slice().buffer]));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    navigate(path) {
      deps.navigate(path);
    },

    openDocs() {
      window.dispatchEvent(new CustomEvent('flow:open-docs'));
    },

    onFlowMetaChanged(meta) {
      deps.onMeta?.({ name: String(meta?.name ?? ''), dirty: !!meta?.dirty });
    },
  };
  return bridge;
}
