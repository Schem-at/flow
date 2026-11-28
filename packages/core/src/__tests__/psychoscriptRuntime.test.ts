import { describe, it, expect } from 'vitest';
import {
  extractScriptContract,
  isSimpleScriptSource,
  compileFlow,
  SynthaseService,
} from '../index.js';

describe('Simple Script Nodes + PsychoscriptRuntime', () => {
  it('extracts input.* sliders, blocks, choices, and return outputs without TS compiler', () => {
    const src = `
      const width = input.slider("width", { min: 4, max: 32, default: 10 });
      const wall = input.block("wall", "stone_bricks");
      const roof = input.choice("roof", ["flat", "gable"], "gable");
      const hollow = input.toggle("hollow", true);

      const house = Build.create("cabin");
      house.box(0, 0, 0, width, 0, width, "oak_planks");
      house.walls(0, 1, 0, width, 5, width, wall);
      return house;
    `;
    expect(isSimpleScriptSource(src)).toBe(true);
    const { contract, singleReturn } = extractScriptContract(src);
    expect(singleReturn).toBe(true);
    expect(contract.inputs.width).toEqual({
      kind: 'number',
      widget: 'slider',
      min: 4,
      max: 32,
      default: 10,
    });
    expect(contract.inputs.wall).toEqual({ kind: 'block', default: 'minecraft:stone_bricks' });
    expect(contract.inputs.roof).toEqual({
      kind: 'enum',
      options: ['flat', 'gable'],
      default: 'gable',
    });
    expect(contract.inputs.hollow).toEqual({ kind: 'boolean', default: true });
    expect(contract.outputs.output).toEqual({ kind: 'schematic' });
  });

  it('executes a simple script with auto-batched Build ops inside Psychoscript', async () => {
    const service = new SynthaseService();
    const res = await service.executeScript(
      `
        const w = input.slider("width", { min: 2, max: 16, default: 6 });
        const b = Build.create("mini_house");
        b.box(0, 0, 0, w, 0, w, "oak_planks");
        b.walls(0, 1, 0, w, 3, w, "stone_bricks");
        for (let x = 1; x < w; x += 2) b.set(x, 2, 0, "glass");
        return b;
      `,
      { width: 4 }
    );
    expect(res.success).toBe(true);
    const schem = (res.result as any)?.output;
    expect(schem).toBeTruthy();
    expect(typeof schem.blockCount).toBe('function');
    expect(schem.blockCount()).toBeGreaterThan(40);
  });

  it('folds a multi-node flow of simple script nodes and passes Build handles cleanly', async () => {
    const flow = {
      nodes: [
        {
          id: 'w',
          type: 'number_input',
          data: { label: 'width', value: 6 },
        },
        {
          id: 'n1',
          type: 'code',
          data: {
            label: 'Base',
            code: `
              const width = input.slider("width", { min: 4, max: 16, default: 8 });
              const b = Build.create("base");
              b.box(0, 0, 0, width, 0, width, "stone");
              return b;
            `,
          },
        },
        {
          id: 'n2',
          type: 'code',
          data: {
            label: 'Add Pillar',
            code: `
              const base = input.build("base");
              base.line(0, 1, 0, 0, 5, 0, "gold_block");
              return { final: base, blocks: base.blockCount() };
            `,
          },
        },
        {
          id: 'out1',
          type: 'schematic_output',
          data: { label: 'schematic' },
        },
        {
          id: 'out2',
          type: 'output',
          data: { label: 'count' },
        },
      ],
      edges: [
        { source: 'w', sourceHandle: 'output', target: 'n1', targetHandle: 'width' },
        { source: 'n1', sourceHandle: 'output', target: 'n2', targetHandle: 'base' },
        { source: 'n2', sourceHandle: 'final', target: 'out1', targetHandle: 'input' },
        { source: 'n2', sourceHandle: 'blocks', target: 'out2', targetHandle: 'input' },
      ],
    };

    const compiled = compileFlow(flow, { trace: true });
    const service = new SynthaseService();
    const res = await service.executeScript(compiled.source, { width: 5 });
    expect(res.success).toBe(true);
    const traced = res.result as any;
    expect(traced.__outputs.count).toBe(6 * 6 + 5);
    expect(traced.__outputs.schematic.blockCount()).toBe(6 * 6 + 5);
  });

  it('aborts synchronous infinite loops cleanly via Psychoscript timeoutMs', async () => {
    const service = new SynthaseService();
    const res = await service.executeScript(`while (true) {}\nreturn 1;`, {}, { timeout: 120 });
    expect(res.success).toBe(false);
    expect(res.error?.message).toMatch(/time|timeout|limit/i);
  });

  it('blocks ambient globals (fetch, process, eval)', async () => {
    const service = new SynthaseService();
    const res = await service.executeScript(`
      return {
        hasFetch: typeof fetch !== "undefined",
        hasProcess: typeof process !== "undefined",
        hasWindow: typeof window !== "undefined",
      };
    `);
    expect(res.success).toBe(true);
    expect(res.result).toEqual({
      hasFetch: false,
      hasProcess: false,
      hasWindow: false,
    });
  });

  it('remaps Psychoscript error line numbers back to exact 1-based user lines (single node and folded flow)', async () => {
    const service = new SynthaseService();
    const single = await service.executeScript(
      [
        'const a = 1;',
        'const b = 2;',
        'const c = unknownBoomVar + a + b;',
        'return c;',
      ].join('\n'),
    );
    expect(single.success).toBe(false);
    expect(single.error?.message).toMatch(/line 3\b/i);

    const flow = {
      nodes: [
        {
          id: 'good',
          type: 'code',
          data: { label: 'Good', code: 'return 10;' },
        },
        {
          id: 'bad',
          type: 'code',
          data: {
            label: 'Bad Node',
            code: [
              'const x = input.number("x", 1);',
              'const y = x + 1;',
              'const z = (null).boom + y;',
              'return z;',
            ].join('\n'),
          },
        },
        { id: 'out', type: 'output', data: { label: 'res' } },
      ],
      edges: [
        { source: 'good', sourceHandle: 'output', target: 'bad', targetHandle: 'x' },
        { source: 'bad', sourceHandle: 'output', target: 'out', targetHandle: 'input' },
      ],
    };

    // Non-trace folded run: error points at line 3 and identifies nodeId 'bad'.
    const folded = compileFlow(flow);
    const hardRes = await service.executeScript(folded.source, {});
    expect(hardRes.success).toBe(false);
    expect(hardRes.error?.nodeId).toBe('bad');
    expect(hardRes.error?.message).toMatch(/line 3\b/i);

    // Trace folded run: __trace.bad.message also carries remapped line 3.
    const tracedCompiled = compileFlow(flow, { trace: true });
    const traceRes = await service.executeScript(tracedCompiled.source, {});
    expect(traceRes.success).toBe(true);
    const trace = (traceRes.result as any).__trace;
    expect(trace.bad.status).toBe('error');
    expect(trace.bad.message).toMatch(/line 3\b/i);
  });

  it('bridges Schemati, Image (incl. Grid.toRgba), Bytes, and Mcfunction inside Psychoscript', async () => {
    let uploadedBytes: Uint8Array | null = null;
    const base = await new SynthaseService().executeScript(`
      const b = Build.create("seed");
      b.box(0, 0, 0, 1, 1, 1, "stone");
      return b;
    `);
    const seedSchem = (base.result as any).output;
    const seedBytes = Uint8Array.from(atob(seedSchem.toSchematicB64()), (c) => c.charCodeAt(0));

    const service = new SynthaseService({
      Schemati: {
        searchSchematics: async (opts: any) => [{ id: 's1', shortId: 'ab12', name: `Found ${opts.search}` }],
        getSchematicData: async () => ({ format: 'schem', data: seedBytes, metadata: { name: 'seed.schem' } }),
        getTags: async () => ['house', 'terrain'],
        uploadSchematic: async (payload: any, opts: any) => {
          uploadedBytes = payload.data;
          return { id: 'up1', shortId: 'up1', name: opts.name };
        },
      },
    });

    const res = await service.executeScript(`
      const tags = await Schemati.getTags();
      const hits = await Schemati.searchSchematics({ search: "cabin" });
      const fetched = await Schemati.getSchematic("ab12");
      fetched.set(2, 0, 0, "gold_block");
      const uploaded = await Schemati.uploadSchematic(fetched, { name: "remixed" });

      const grid = Grid.fromField(Field.perlin2(0.1, 7, 2), 8, 8).normalize();
      const img = Image.fromField(grid, "terrain");

      const encoded = Bytes.toBase64(Bytes.fromUtf8("hi!"));
      const decoded = Bytes.toUtf8(Bytes.fromBase64(encoded));

      const mc = Mcfunction.builder()
        .comment("demo")
        .setblock([0, 1, 0], "stone")
        .toString();

      return {
        tags,
        firstId: Schemati.displayId(hits[0]),
        blocks: fetched.blockCount(),
        uploadedName: uploaded.name,
        imgSize: [img.width, img.height, img.data.length],
        decoded,
        mc,
      };
    `);

    expect(res.success).toBe(true);
    const out = res.result as any;
    expect(out.tags).toEqual(['house', 'terrain']);
    expect(out.firstId).toBe('ab12');
    expect(out.blocks).toBe(9);
    expect(out.uploadedName).toBe('remixed');
    expect(uploadedBytes).toBeInstanceOf(Uint8Array);
    expect((uploadedBytes as unknown as Uint8Array).byteLength).toBeGreaterThan(20);
    expect(out.imgSize).toEqual([8, 8, 8 * 8 * 4]);
    expect(out.decoded).toBe('hi!');
    expect(out.mc).toContain('# demo');
    expect(out.mc).toContain('setblock ~0 ~1 ~0 minecraft:stone');
  });
});
