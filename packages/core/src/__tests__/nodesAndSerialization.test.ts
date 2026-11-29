import { describe, it, expect } from 'vitest';
import {
  compileFlow,
  migrateFlowToV2,
  migrateLegacyNodeTypes,
  LEGACY_NODE_TYPES,
  lowerSubflowNodes,
  exportSchematicBytes,
  decodeSchematicBytes,
  encodeGridBytes,
  decodeGridBytes,
  encodeWireBlob,
  decodeWireBlob,
  createZipArchive,
  readZipArchive,
  packFlowBundle,
  unpackFlowBundle,
  SynthaseService,
  workerDataStore,
  clearNodeMemoCache,
} from '../index.js';
import { initializeSchematicProvider, loadedNucleationModule } from '../utils/schematic.js';

describe('Unified Wire Serialization & .flow ZIP Bundles', () => {
  it('round-trips Schematic via fast snapshot, schem, and litematic zero-Base64 bytes', async () => {
    await initializeSchematicProvider();
    const nuc = loadedNucleationModule() as Record<string, any>;
    const src = nuc.Schematic.create('wire_test');
    src.fillCuboid(0, 0, 0, 3, 2, 3, 'minecraft:stone_bricks');
    src.setBlock(1, 3, 1, 'minecraft:gold_block');
    const origCount = src.blockCount();
    expect(origCount).toBe(4 * 3 * 4 + 1);

    for (const format of ['snapshot', 'schem', 'litematic'] as const) {
      const bytes = exportSchematicBytes(src, format);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.byteLength).toBeGreaterThan(20);
      const restored = decodeSchematicBytes(bytes, format, nuc) as any;
      expect(restored.blockCount()).toBe(origCount);
      expect(restored.getBlockName(1, 3, 1)).toBe('minecraft:gold_block');
    }
  });

  it('round-trips Grid2D losslessly via NGRD binary codec and WorkerDataStore.serialize', async () => {
    await initializeSchematicProvider();
    const nuc = loadedNucleationModule() as Record<string, any>;
    const g = nuc.Grid2D.create(4, 3, 0);
    g.set(0, 0, 1.5);
    g.set(3, 2, -4.25);

    const bytes = encodeGridBytes(g);
    expect(bytes.byteLength).toBe(12 + 4 * 3 * 4);
    const restored = decodeGridBytes(bytes, nuc) as any;
    expect(restored.width()).toBe(4);
    expect(restored.height()).toBe(3);
    expect(restored.get(0, 0)).toBeCloseTo(1.5, 5);
    expect(restored.get(3, 2)).toBeCloseTo(-4.25, 5);

    // WorkerDataStore.serialize returns real NGRD bytes instead of a stub JSON string.
    const handle = workerDataStore.store(g, 'json', { metadata: { nativeType: 'Grid2D' } });
    try {
      const serialized = workerDataStore.serialize(handle.id);
      expect(serialized?.format).toBe('binary');
      expect(serialized?.data).toBeInstanceOf(Uint8Array);
      const fromStore = decodeGridBytes(serialized!.data as Uint8Array, nuc) as any;
      expect(fromStore.get(3, 2)).toBeCloseTo(-4.25, 5);
    } finally {
      workerDataStore.clear();
    }
  });

  it('packs and unpacks .flow ZIP bundles and compresses raw RGBA image assets to PNG', () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    rgba.fill(200);
    const rgbaB64 = btoa(String.fromCharCode(...rgba));
    const flow = {
      nodes: [
        {
          id: 'img1',
          type: 'asset',
          data: {
            label: 'Heightmap',
            assetKind: 'image',
            format: 'rgba',
            width: 4,
            height: 4,
            base64: rgbaB64,
          },
        },
        { id: 'c1', type: 'code', data: { label: 'Read', code: 'return 1;' } },
      ],
      edges: [],
    };

    const bundle = packFlowBundle(flow);
    const archiveEntries = readZipArchive(bundle);
    expect(archiveEntries.has('flow.json')).toBe(true);
    const assetPaths = Array.from(archiveEntries.keys()).filter((k) => k.startsWith('assets/'));
    expect(assetPaths.length).toBe(1);
    expect(assetPaths[0]).toMatch(/\.png$/);

    const unpacked = unpackFlowBundle(bundle);
    const imgNode = unpacked.nodes.find((n) => n.id === 'img1')!;
    expect(imgNode.data.format).toBe('png');
    expect(typeof imgNode.data.base64).toBe('string');
    expect((imgNode.data.base64 as string).length).toBeGreaterThan(20);
  });

  it('round-trips generic FlowWireBlob values (JSON, text, PNG image)', () => {
    const img = { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(128) };
    const imgBlob = encodeWireBlob(img, { name: 'preview' });
    expect(imgBlob.kind).toBe('image');
    expect(imgBlob.format).toBe('png');
    expect(imgBlob.bytes[0]).toBe(0x89); // PNG magic

    const jsonBlob = encodeWireBlob({ ok: true, count: 7 }, { name: 'stats' });
    expect(decodeWireBlob(jsonBlob)).toEqual({ ok: true, count: 7 });

    const txtBlob = encodeWireBlob('say hello', { format: 'mcfunction', name: 'init' });
    expect(decodeWireBlob(txtBlob)).toBe('say hello');

    const zip = createZipArchive([
      { name: 'a.txt', bytes: new TextEncoder().encode('hello') },
      { name: 'dir/b.bin', bytes: new Uint8Array([1, 2, 3, 4]) },
    ]);
    const files = readZipArchive(zip);
    expect(new TextDecoder().decode(files.get('a.txt')!)).toBe('hello');
    expect(files.get('dir/b.bin')).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
});

describe('Flow v2 Schema Migrator & New Control-Flow / Export Nodes', () => {
  it('migrates all legacy node types to v2 idempotently and lowers subflow -> group', async () => {
    const legacy = {
      nodes: [
        { id: 'in_num', type: 'number_input', data: { label: 'x', value: 7 } },
        { id: 'in_txt', type: 'text_input', data: { label: 'name', value: 'hi' } },
        { id: 'in_bool', type: 'boolean_input', data: { label: 'flag', value: true } },
        {
          id: 'sub1',
          type: 'subflow',
          data: {
            label: 'Triple',
            flowDefinition: {
              nodes: [
                { id: 'si', type: 'number_input', data: { label: 'val', value: 1 } },
                { id: 'sc', type: 'code', data: { label: 'Mul3', code: 'const val = input.number("val", 1); return val * 3;' } },
                { id: 'so', type: 'output', data: { label: 'out' } },
              ],
              edges: [
                { source: 'si', sourceHandle: 'output', target: 'sc', targetHandle: 'val' },
                { source: 'sc', sourceHandle: 'output', target: 'so', targetHandle: 'input' },
              ],
            },
          },
        },
        { id: 'v1', type: 'schematic_viewer', data: { label: 'View' } },
        { id: 'o1', type: 'schematic_output', data: { label: 'result' } },
      ],
      edges: [
        { source: 'in_num', sourceHandle: 'output', target: 'sub1', targetHandle: 'val' },
        { source: 'sub1', sourceHandle: 'out', target: 'o1', targetHandle: 'input' },
      ],
    };

    const migrated = migrateFlowToV2(legacy);
    expect((migrated as any).metadata.schemaVersion).toBe(2);
    expect(migrated.nodes.find((n) => n.id === 'in_num')?.type).toBe('input');
    expect(migrated.nodes.find((n) => n.id === 'in_txt')?.type).toBe('input');
    expect(migrated.nodes.find((n) => n.id === 'in_bool')?.type).toBe('input');
    expect(migrated.nodes.find((n) => n.id === 'sub1')?.type).toBe('group');
    expect(migrated.nodes.find((n) => n.id === 'v1')?.type).toBe('preview');
    expect(migrated.nodes.find((n) => n.id === 'o1')?.type).toBe('output');
    // Idempotent
    expect(migrateFlowToV2(migrated)).toEqual(migrated);

    // Lowered subflow compiles & executes natively through compileFlow!
    const compiled = compileFlow(lowerSubflowNodes(legacy), { trace: true });
    const res = await new SynthaseService().executeScript(compiled.source, { x: 7 });
    expect(res.success).toBe(true);
    expect((res.result as any).__outputs.result).toBe(21);
  });

  it('executes branch lazily (untaken branch NEVER runs)', async () => {
    clearNodeMemoCache();
    const ran: string[] = [];
    const service = new SynthaseService({
      Logger: {
        info: (m: string) => ran.push(m),
        log: (m: string) => ran.push(m),
      },
    });

    const flow = {
      nodes: [
        { id: 'cond', type: 'input', data: { label: 'useHeavy', dataType: 'boolean', value: false } },
        { id: 'n', type: 'input', data: { label: 'n', dataType: 'number', value: 5 } },
        {
          id: 'br',
          type: 'branch',
          data: {
            label: 'Lazy If',
            thenSubgraph: {
              nodes: [
                {
                  id: 't1',
                  type: 'code',
                  data: {
                    label: 'Heavy Then',
                    code: 'const v = input.number("v", 0); console.log("RAN_THEN"); return v * 100;',
                  },
                },
              ],
              edges: [],
            },
            elseSubgraph: {
              nodes: [
                {
                  id: 'e1',
                  type: 'code',
                  data: {
                    label: 'Fast Else',
                    code: 'const v = input.number("v", 0); console.log("RAN_ELSE"); return v + 1;',
                  },
                },
              ],
              edges: [],
            },
            branchInputs: [
              { name: 'v', internalNodeId: 't1', internalHandle: 'v', externalNodeId: '', externalHandle: null },
            ],
            elseInputs: [
              { name: 'v', internalNodeId: 'e1', internalHandle: 'v', externalNodeId: '', externalHandle: null },
            ],
            thenOutputs: [
              { name: 'result', internalNodeId: 't1', internalHandle: 'output', externalNodeId: '', externalHandle: null },
            ],
            elseOutputs: [
              { name: 'result', internalNodeId: 'e1', internalHandle: 'output', externalNodeId: '', externalHandle: null },
            ],
            resultPort: 'result',
          },
        },
        { id: 'p', type: 'preview', data: { label: 'Tap', mode: 'compact' } },
        { id: 'out', type: 'output', data: { label: 'ans' } },
      ],
      edges: [
        { source: 'cond', sourceHandle: 'output', target: 'br', targetHandle: 'condition' },
        { source: 'n', sourceHandle: 'output', target: 'br', targetHandle: 'v' },
        { source: 'br', sourceHandle: 'result', target: 'p', targetHandle: 'input' },
        { source: 'p', sourceHandle: 'output', target: 'out', targetHandle: 'input' },
      ],
    };

    const compiled = compileFlow(flow, { trace: true });

    // False branch: ONLY Fast Else runs, Heavy Then NEVER executes!
    const rFalse = await service.executeScript(compiled.source, { useHeavy: false, n: 5 });
    expect(rFalse.success).toBe(true);
    expect((rFalse.result as any).__outputs.ans).toBe(6);
    expect((rFalse.result as any).__trace.p.value).toBe(6);
    expect(ran).toEqual(['RAN_ELSE']);

    // True branch: ONLY Heavy Then runs, Fast Else NEVER executes!
    ran.length = 0;
    const rTrue = await service.executeScript(compiled.source, { useHeavy: true, n: 5 });
    expect(rTrue.success).toBe(true);
    expect((rTrue.result as any).__outputs.ans).toBe(500);
    expect(ran).toEqual(['RAN_THEN']);
  });

  it('executes repeat iteratively over a Build schematic and exports schem + multi-file zip', async () => {
    clearNodeMemoCache();
    const service = new SynthaseService();

    const flow = {
      nodes: [
        { id: 'steps', type: 'input', data: { label: 'steps', dataType: 'number', value: 4 } },
        {
          id: 'seed',
          type: 'script',
          data: {
            label: 'Empty Build',
            code: 'return Build.create("tower");',
          },
        },
        {
          id: 'loop',
          type: 'repeat',
          data: {
            label: 'Stack Floors',
            subgraph: {
              nodes: [
                {
                  id: 'step',
                  type: 'code',
                  data: {
                    label: 'Add Floor',
                    code: `
                      const b = input.build("state");
                      const i = input.number("index", 0);
                      b.box(0, i, 0, 2, i, 2, i % 2 === 0 ? "stone" : "oak_planks");
                      return b;
                    `,
                  },
                },
              ],
              edges: [],
            },
            bodyInputs: [
              { name: 'state', internalNodeId: 'step', internalHandle: 'state', externalNodeId: '', externalHandle: null },
              { name: 'index', internalNodeId: 'step', internalHandle: 'index', externalNodeId: '', externalHandle: null },
            ],
            bodyOutputs: [
              { name: 'result', internalNodeId: 'step', internalHandle: 'output', externalNodeId: '', externalHandle: null },
            ],
            resultPort: 'result',
            defaultCount: 3,
          },
        },
        {
          id: 'exp_schem',
          type: 'export',
          data: { label: 'Export Schem', format: 'schem', filename: 'tower' },
        },
        {
          id: 'pack_bundle',
          type: 'bundle',
          data: {
            label: 'Archive Contents',
            bundleFields: [{ name: 'tower.schem' }, { name: 'notes.txt' }],
          },
        },
        { id: 'notes', type: 'constant', data: { label: 'Notes', value: 'Stacked tower!' } },
        {
          id: 'exp_zip',
          type: 'export',
          data: { label: 'Export Bundle', format: 'zip', filename: 'release' },
        },
        { id: 'o_schem', type: 'output', data: { label: 'schemFile' } },
        { id: 'o_zip', type: 'output', data: { label: 'zipFile' } },
        { id: 'o_raw', type: 'output', data: { label: 'rawBuild' } },
      ],
      edges: [
        { source: 'seed', sourceHandle: 'output', target: 'loop', targetHandle: 'initial' },
        { source: 'steps', sourceHandle: 'output', target: 'loop', targetHandle: 'count' },
        { source: 'loop', sourceHandle: 'output', target: 'exp_schem', targetHandle: 'input' },
        { source: 'loop', sourceHandle: 'output', target: 'pack_bundle', targetHandle: 'tower.schem' },
        { source: 'notes', sourceHandle: 'output', target: 'pack_bundle', targetHandle: 'notes.txt' },
        { source: 'pack_bundle', sourceHandle: 'output', target: 'exp_zip', targetHandle: 'input' },
        { source: 'exp_schem', sourceHandle: 'output', target: 'o_schem', targetHandle: 'input' },
        { source: 'exp_zip', sourceHandle: 'output', target: 'o_zip', targetHandle: 'input' },
        { source: 'loop', sourceHandle: 'output', target: 'o_raw', targetHandle: 'input' },
      ],
    };

    const compiled = compileFlow(flow, { trace: true });
    const res = await service.executeScript(compiled.source, { steps: 4 });
    expect(res.success).toBe(true);

    const out = (res.result as any).__outputs;
    // 4 stacked 3x3 floors = 36 blocks
    expect(out.rawBuild.blockCount()).toBe(36);
    expect(out.schemFile.format).toBe('schem');
    expect(out.schemFile.filename).toBe('tower.schem');
    expect(out.schemFile.data).toBeInstanceOf(Uint8Array);
    expect(out.schemFile.data.byteLength).toBeGreaterThan(30);

    // Multi-file .zip archive contains both tower.schem and notes.txt!
    expect(out.zipFile.format).toBe('zip');
    expect(out.zipFile.filename).toBe('release.zip');
    const unzipped = readZipArchive(out.zipFile.data);
    expect(Array.from(unzipped.keys()).sort()).toEqual(['notes.txt', 'tower.schem']);
    expect(new TextDecoder().decode(unzipped.get('notes.txt')!)).toBe('Stacked tower!');
    expect(unzipped.get('tower.schem')!.byteLength).toBe(out.schemFile.data.byteLength);
  });
});

describe('migrateLegacyNodeTypes', () => {
  const legacy = () => ({
    nodes: [
      { id: 'a', type: 'number_input', data: { label: 'n', value: 1 } },
      { id: 'b', type: 'text_input', data: {} },
      { id: 'c', type: 'boolean_input', data: {} },
      { id: 'd', type: 'select_input', data: {} },
      { id: 'e', type: 'static_input', data: {} },
      { id: 'f', type: 'schematic_input', data: {} },
      { id: 'g', type: 'file_output', data: {} },
      { id: 'h', type: 'schematic_output', data: {} },
      { id: 'i', type: 'schematic_viewer', data: {} },
      { id: 'code', type: 'code', data: {} },
    ],
    edges: [
      { source: 'f', target: 'i' },
      { source: 'i', target: 'h' },
      { source: 'code', sourceHandle: 'result', target: 'g', targetHandle: 'file' },
    ],
  });

  it('rewrites every removed node type and re-points its edges', () => {
    const out = migrateLegacyNodeTypes(legacy());
    expect(Object.fromEntries(out.nodes.map((n) => [n.id, n.type]))).toEqual({
      a: 'input', b: 'input', c: 'input', d: 'input', e: 'input', f: 'input',
      g: 'output', h: 'output', i: 'preview', code: 'code',
    });
    expect(out.nodes.some((n) => LEGACY_NODE_TYPES.has(n.type))).toBe(false);
    expect(out.nodes.find((n) => n.id === 'a')?.data).toMatchObject({ label: 'n', value: 1, dataType: 'number' });
    expect(out.nodes.find((n) => n.id === 'f')?.data).toMatchObject({ dataType: 'file' });
    expect(out.nodes.find((n) => n.id === 'h')?.data).toMatchObject({ dataType: 'schematic' });
    expect(out.edges).toEqual([
      { source: 'f', target: 'i', sourceHandle: 'output', targetHandle: 'input' },
      { source: 'i', target: 'h', sourceHandle: 'output', targetHandle: 'input' },
      { source: 'code', sourceHandle: 'result', target: 'g', targetHandle: 'input' },
    ]);
  });

  it('is idempotent and leaves a current flow untouched', () => {
    const once = migrateLegacyNodeTypes(legacy());
    expect(migrateLegacyNodeTypes(once)).toBe(once);
    const current = { nodes: [{ id: 'x', type: 'input', data: {} }], edges: [] };
    expect(migrateLegacyNodeTypes(current)).toBe(current);
  });

  it('migrates nodes nested inside subgraphs', () => {
    const flow = {
      nodes: [
        {
          id: 'grp',
          type: 'group',
          data: { subgraph: { nodes: [{ id: 'inner', type: 'number_input', data: {} }], edges: [] } },
        },
      ],
      edges: [],
    };
    const out = migrateLegacyNodeTypes(flow);
    expect((out.nodes[0].data as any).subgraph.nodes[0].type).toBe('input');
  });

  it('lets compileFlow accept a flow that still uses removed node types', () => {
    const compiled = compileFlow({
      nodes: [
        { id: 'h', type: 'number_input', data: { label: 'height', value: 4 } },
        { id: 's', type: 'code', data: { label: 'Double', code: 'const height = input.number("height", 1); return height * 2;' } },
        { id: 'o', type: 'schematic_output', data: { label: 'result' } },
      ],
      edges: [
        { source: 'h', target: 's', targetHandle: 'height' },
        { source: 's', target: 'o' },
      ],
    });
    expect(compiled.inputs).toHaveProperty('height', 4);
    expect(compiled.outputs).toContain('result');
  });
});
