import { describe, it, expect } from 'vitest';
import {
  extractScriptContract,
  isSimpleScriptSource,
  compileFlow,
  hashFlow,
  hashFlowStructure,
  clearNodeMemoCache,
  SynthaseService,
  WorkerClient,
  MessageHandler,
  MESSAGE_TYPES,
  workerDataStore,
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
          type: 'input',
          data: { field: { name: 'width', type: { kind: 'number', default: 6 } } },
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
          type: 'output',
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

  it('keeps hashFlowStructure stable across input slider drags while invalidating on code/edge edits', () => {
    const base = {
      nodes: [
        { id: 'r', type: 'input', data: { field: { name: 'radius', type: { kind: 'number', default: 12 } } } },
        { id: 'c', type: 'code', data: { label: 'Make', code: 'const radius = input.slider("radius", 12); return radius * 2;' } },
        { id: 'o', type: 'output', data: { label: 'out' } },
      ],
      edges: [
        { source: 'r', sourceHandle: 'output', target: 'c', targetHandle: 'radius' },
        { source: 'c', sourceHandle: 'output', target: 'o', targetHandle: 'input' },
      ],
    };
    const dragged = {
      ...base,
      nodes: base.nodes.map((n) => (n.id === 'r' ? { ...n, data: { ...n.data, value: 24 } } : n)),
    };
    const edited = {
      ...base,
      nodes: base.nodes.map((n) =>
        n.id === 'c'
          ? { ...n, data: { ...n.data, code: 'const radius = input.slider("radius", 12); return radius * 3;' } }
          : n
      ),
    };

    expect(hashFlow(base)).not.toBe(hashFlow(dragged));
    expect(hashFlowStructure(base)).toBe(hashFlowStructure(dragged));
    expect(hashFlowStructure(base)).not.toBe(hashFlowStructure(edited));
  });

  it('memoizes unchanged upstream nodes across runs with mutation-safe Schematic cloning', async () => {
    clearNodeMemoCache();
    let upstreamRuns = 0;
    const service = new SynthaseService({
      Logger: {
        info: (msg: string) => {
          if (msg.includes('UPSTREAM_EXECUTED')) upstreamRuns++;
        },
        log: (msg: string) => {
          if (msg.includes('UPSTREAM_EXECUTED')) upstreamRuns++;
        },
      },
    });

    const flow = {
      nodes: [
        { id: 'size', type: 'input', data: { field: { name: 'size', type: { kind: 'number', default: 4 } } } },
        { id: 'accent', type: 'input', data: { field: { name: 'accent', type: { kind: 'string', default: 'gold_block' } } } },
        {
          id: 'n1',
          type: 'code',
          data: {
            label: 'Island',
            code: `
              const size = input.slider("size", { min: 2, max: 12, default: 4 });
              console.log("UPSTREAM_EXECUTED");
              const b = Build.create("island");
              b.box(0, 0, 0, size, 0, size, "stone");
              return b;
            `,
          },
        },
        {
          id: 'n2',
          type: 'code',
          data: {
            label: 'Cabin',
            code: `
              const island = input.build("island");
              const accent = input.text("accent", "gold_block");
              // Mutate upstream island IN PLACE (must not corrupt n1's cached Schematic!)
              const cabin = Build.create("cabin");
              cabin.box(0, 0, 0, 1, 2, 1, accent);
              island.paste(cabin, 1, 1, 1);
              return { merged: island, blocks: island.blockCount(), top: island.get(1, 2, 1) };
            `,
          },
        },
        { id: 'out1', type: 'output', data: { label: 'schematic' } },
        { id: 'out2', type: 'output', data: { label: 'blocks' } },
        { id: 'out3', type: 'output', data: { label: 'top' } },
      ],
      edges: [
        { source: 'size', sourceHandle: 'output', target: 'n1', targetHandle: 'size' },
        { source: 'n1', sourceHandle: 'output', target: 'n2', targetHandle: 'island' },
        { source: 'accent', sourceHandle: 'output', target: 'n2', targetHandle: 'accent' },
        { source: 'n2', sourceHandle: 'merged', target: 'out1', targetHandle: 'input' },
        { source: 'n2', sourceHandle: 'blocks', target: 'out2', targetHandle: 'input' },
        { source: 'n2', sourceHandle: 'top', target: 'out3', targetHandle: 'input' },
      ],
    };

    const compiled = compileFlow(flow, { trace: true });

    // Run 1: both n1 and n2 execute.
    const r1 = await service.executeScript(compiled.source, { size: 4, accent: 'gold_block' });
    expect(r1.success).toBe(true);
    expect(upstreamRuns).toBe(1);
    const out1 = (r1.result as any).__outputs;
    expect(out1.blocks).toBe(5 * 5 + 2 * 3 * 2); // 25 + 12 = 37
    expect(out1.top).toBe('minecraft:gold_block');

    // Run 2: change ONLY downstream `accent` -> n1 MUST hit cache (upstreamRuns stays 1)
    // AND n1's cached Schematic MUST NOT contain gold_block from Run 1!
    const r2 = await service.executeScript(compiled.source, { size: 4, accent: 'diamond_block' });
    expect(r2.success).toBe(true);
    expect(upstreamRuns).toBe(1);
    const out2 = (r2.result as any).__outputs;
    expect(out2.blocks).toBe(37);
    expect(out2.top).toBe('minecraft:diamond_block');

    // Run 3: change upstream `size` -> n1 invalidates & reruns (upstreamRuns becomes 2).
    const r3 = await service.executeScript(compiled.source, { size: 5, accent: 'diamond_block' });
    expect(r3.success).toBe(true);
    expect(upstreamRuns).toBe(2);
    expect((r3.result as any).__outputs.blocks).toBe(6 * 6 + 12);
  });

  it('executes independent DAG wave nodes in parallel via Promise.all', async () => {
    const events: string[] = [];
    const flow = {
      nodes: [
        {
          id: 'branchA',
          type: 'code',
          data: {
            label: 'Branch A',
            code: `
              const tags = await Schemati.getTags();
              return tags.length + 1;
            `,
          },
        },
        {
          id: 'branchB',
          type: 'code',
          data: {
            label: 'Branch B',
            code: `
              const tags = await Schemati.getTags();
              return tags.length + 10;
            `,
          },
        },
        {
          id: 'merge',
          type: 'code',
          data: {
            label: 'Merge',
            code: `
              const a = input.number("a", 0);
              const b = input.number("b", 0);
              return a + b;
            `,
          },
        },
        { id: 'out', type: 'output', data: { label: 'sum' } },
      ],
      edges: [
        { source: 'branchA', sourceHandle: 'output', target: 'merge', targetHandle: 'a' },
        { source: 'branchB', sourceHandle: 'output', target: 'merge', targetHandle: 'b' },
        { source: 'merge', sourceHandle: 'output', target: 'out', targetHandle: 'input' },
      ],
    };

    const compiled = compileFlow(flow, { trace: true });
    expect(compiled.source).toContain('Promise.all');

    let inflight = 0;
    let maxInflight = 0;
    const service = new SynthaseService({
      Schemati: {
        getTags: async () => {
          inflight++;
          maxInflight = Math.max(maxInflight, inflight);
          events.push(`start:${inflight}`);
          await new Promise((r) => setTimeout(r, 35));
          inflight--;
          return ['x', 'y'];
        },
      },
    });

    const t0 = performance.now();
    const res = await service.executeScript(compiled.source, {});
    const elapsed = performance.now() - t0;
    expect(res.success).toBe(true);
    expect((res.result as any).__outputs.sum).toBe(15);
    expect(maxInflight).toBe(2);
    // `maxInflight === 2` deterministically proves concurrent wave execution;
    // keep a generous wall-clock guard so heavy host CPU load doesn't flake.
    expect(elapsed).toBeLessThan(1000);
  });

  it('deduplicates shared schematic handles in WorkerClient.resolveSchematicHandles and uses Transferables in MessageHandler', async () => {
    const client = new WorkerClient();
    const calls: string[] = [];
    const memo = new Map<string, Promise<unknown>>();
    const tree = {
      __trace: {
        n1: { value: { _schematicHandle: 'h_shared' } },
        viewer: { value: { _schematicHandle: 'h_shared' } },
      },
      __outputs: {
        schematic: { _schematicHandle: 'h_shared' },
      },
    };
    const resolved = await client.resolveSchematicHandles(
      tree,
      async (id) => {
        calls.push(id);
        return { format: 'schem', data: new Uint8Array([1, 2, 3]) };
      },
      0,
      new WeakSet(),
      memo
    );
    expect(calls).toEqual(['h_shared']);
    expect((resolved.__outputs.schematic as any).format).toBe('schem');
    expect(resolved.__trace.n1.value).toBe(resolved.__outputs.schematic);

    // Verify MessageHandler passes ArrayBuffer transferables on GET_DATA_SUCCESS for schematics.
    let lastTransfer: Transferable[] | undefined;
    const handler = new MessageHandler({
      postMessage: (_msg, transfer) => {
        lastTransfer = transfer;
      },
      postProgress: () => {},
    });
    const fakeSchem = { to_schematic: () => new Uint8Array([9, 8, 7, 6]) };
    const handle = workerDataStore.store(fakeSchem, 'schem', { pinned: true });
    try {
      await handler.handleMessage({
        type: MESSAGE_TYPES.GET_DATA,
        payload: { handleId: handle.id },
        id: 1,
      });
      expect(lastTransfer).toBeDefined();
      expect(lastTransfer!.length).toBe(1);
      expect(lastTransfer![0]).toBeInstanceOf(ArrayBuffer);
      expect((lastTransfer![0] as ArrayBuffer).byteLength).toBe(4);
    } finally {
      workerDataStore.clear();
    }
  });

  it('shares memoized Schematics zero-copy via Copy-on-Write, reuses handle IDs, releases stale runs, and exports raw bytes', async () => {
    clearNodeMemoCache();
    workerDataStore.clear();

    const flow = {
      nodes: [
        { id: 'size', type: 'input', data: { field: { name: 'size', type: { kind: 'number', default: 4 } } } },
        { id: 'label', type: 'input', data: { field: { name: 'label', type: { kind: 'string', default: 'v1' } } } },
        {
          id: 'n1',
          type: 'code',
          data: {
            label: 'Base',
            code: `
              const size = input.slider("size", { min: 2, max: 16, default: 4 });
              const b = Build.create("base");
              b.box(0, 0, 0, size, 0, size, "stone");
              return b;
            `,
          },
        },
        {
          id: 'n2',
          type: 'code',
          data: {
            label: 'ReadOnly Stats',
            code: `
              const base = input.build("base");
              const label = input.text("label", "v1");
              // Pure read-only access: CoW MUST NOT clone base!
              return { passthrough: base, summary: label + ":" + base.blockCount() };
            `,
          },
        },
        { id: 'out1', type: 'output', data: { label: 'schematic' } },
        { id: 'out2', type: 'output', data: { label: 'summary' } },
      ],
      edges: [
        { source: 'size', sourceHandle: 'output', target: 'n1', targetHandle: 'size' },
        { source: 'n1', sourceHandle: 'output', target: 'n2', targetHandle: 'base' },
        { source: 'label', sourceHandle: 'output', target: 'n2', targetHandle: 'label' },
        { source: 'n2', sourceHandle: 'passthrough', target: 'out1', targetHandle: 'input' },
        { source: 'n2', sourceHandle: 'summary', target: 'out2', targetHandle: 'input' },
      ],
    };

    const compiled = compileFlow(flow, { trace: true });

    let lastMsg: any;
    const handler = new MessageHandler({
      postMessage: (m) => { lastMsg = m; },
      postProgress: () => {},
    });
    await handler.handleMessage({ type: MESSAGE_TYPES.INITIALIZE, payload: {}, id: 1 });

    // Run 1: produces handle h1 for n1 (and n2's read-only passthrough shares the exact same handle!).
    await handler.handleMessage({
      type: MESSAGE_TYPES.EXECUTE_SCRIPT,
      payload: { code: compiled.source, inputs: { size: 4, label: 'v1' }, options: { returnHandles: true } },
      id: 2,
    });
    const res1 = lastMsg.payload.result;
    const h1 = res1.__outputs.schematic._schematicHandle;
    expect(typeof h1).toBe('string');
    expect(res1.__outputs.schematic._meta?.blockCount).toBe(25);
    expect(res1.__trace.n1.value.output._schematicHandle).toBe(h1);

    // Run 2: change ONLY `label` -> n1 hits CoW memo with ZERO clone -> SAME handle ID `h1`!
    await handler.handleMessage({
      type: MESSAGE_TYPES.EXECUTE_SCRIPT,
      payload: { code: compiled.source, inputs: { size: 4, label: 'v2' }, options: { returnHandles: true } },
      id: 3,
    });
    const res2 = lastMsg.payload.result;
    expect(res2.__outputs.schematic._schematicHandle).toBe(h1);
    expect(res2.__outputs.summary).toBe('v2:25');

    // Run 3: change `size` -> produces a new schematic `h2` AND releases stale `h1` from WorkerDataStore!
    await handler.handleMessage({
      type: MESSAGE_TYPES.EXECUTE_SCRIPT,
      payload: { code: compiled.source, inputs: { size: 5, label: 'v2' }, options: { returnHandles: true } },
      id: 4,
    });
    const res3 = lastMsg.payload.result;
    const h2 = res3.__outputs.schematic._schematicHandle;
    expect(h2).not.toBe(h1);
    expect(res3.__outputs.schematic._meta?.blockCount).toBe(36);
    expect(workerDataStore.get(h1)).toBeNull();
    expect(workerDataStore.get(h2)).not.toBeNull();

    // Direct zero-Base64 serialization returns valid .schem bytes matching base64 export.
    const liveSchem: any = workerDataStore.get(h2);
    if (typeof liveSchem.toSchematicBytes === 'function') {
      const buf = liveSchem.toSchematicBytes();
      const raw = new Uint8Array(buf.len());
      buf.copyInto(0, raw);
      buf.clear();
      const b64Bytes = Uint8Array.from(atob(liveSchem.toSchematicB64()), (c) => c.charCodeAt(0));
      expect(raw).toEqual(b64Bytes);
    }

    workerDataStore.clear();
  });

  it('runs bundled schematic & image asset nodes cleanly in Psychoscript and guards memoized Grids with CoW', async () => {
    clearNodeMemoCache();
    const service = new SynthaseService();

    // Create a small real .schem payload to embed in an asset node.
    const seedRes = await service.executeScript(`
      const b = Build.create("embedded");
      b.box(0, 0, 0, 1, 1, 1, "stone");
      return b;
    `);
    const seedB64 = (seedRes.result as any).output.toSchematicB64();
    // 2x2 RGBA image (16 bytes)
    const imgBytes = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
    const imgB64 = btoa(String.fromCharCode(...imgBytes));

    const assetFlow = {
      nodes: [
        {
          id: 'a_schem',
          type: 'asset',
          data: { label: 'Seed Schem', assetKind: 'schematic', format: 'schem', base64: seedB64 },
        },
        {
          id: 'a_img',
          type: 'asset',
          data: { label: 'Seed Img', assetKind: 'image', format: 'rgba', width: 2, height: 2, base64: imgB64 },
        },
        {
          id: 'c1',
          type: 'code',
          data: {
            label: 'Use Assets',
            code: `
              const s = input.build("s");
              const img = input.image("img");
              s.set(3, 0, 0, "gold_block");
              return { blocks: s.blockCount(), px: img.width * img.height, r0: img.data[0] };
            `,
          },
        },
        { id: 'o1', type: 'output', data: { label: 'blocks' } },
        { id: 'o2', type: 'output', data: { label: 'px' } },
        { id: 'o3', type: 'output', data: { label: 'r0' } },
      ],
      edges: [
        { source: 'a_schem', sourceHandle: 'output', target: 'c1', targetHandle: 's' },
        { source: 'a_img', sourceHandle: 'output', target: 'c1', targetHandle: 'img' },
        { source: 'c1', sourceHandle: 'blocks', target: 'o1', targetHandle: 'input' },
        { source: 'c1', sourceHandle: 'px', target: 'o2', targetHandle: 'input' },
        { source: 'c1', sourceHandle: 'r0', target: 'o3', targetHandle: 'input' },
      ],
    };

    const compiledAsset = compileFlow(assetFlow, { trace: true });
    const assetRes = await service.executeScript(compiledAsset.source, {});
    expect(assetRes.success).toBe(true);
    expect((assetRes.result as any).__outputs).toEqual({ blocks: 9, px: 4, r0: 255 });

    // Grid CoW: mutating a memoized upstream Grid via grid.set() must not corrupt cached Grid!
    const gridFlow = {
      nodes: [
        { id: 'v', type: 'input', data: { field: { name: 'v', type: { kind: 'number', default: 10 } } } },
        {
          id: 'g1',
          type: 'code',
          data: {
            label: 'Make Grid',
            code: `return Grid.create(4, 4, 1);`,
          },
        },
        {
          id: 'g2',
          type: 'code',
          data: {
            label: 'Mutate Grid',
            code: `
              const g = input.grid("g");
              const v = input.number("v", 10);
              const before = g.get(0, 0);
              g.set(0, 0, v);
              return { before, after: g.get(0, 0) };
            `,
          },
        },
        { id: 'out', type: 'output', data: { label: 'res' } },
      ],
      edges: [
        { source: 'g1', sourceHandle: 'output', target: 'g2', targetHandle: 'g' },
        { source: 'v', sourceHandle: 'output', target: 'g2', targetHandle: 'v' },
        { source: 'g2', sourceHandle: 'before', target: 'out', targetHandle: 'input' },
      ],
    };
    const compiledGrid = compileFlow(gridFlow, { trace: true });
    const gr1 = await service.executeScript(compiledGrid.source, { v: 99 });
    expect(gr1.success).toBe(true);
    expect((gr1.result as any).__trace.g2.value).toEqual({ before: 1, after: 99 });
    // Run 2 with different `v` hits g1's cached Grid: `before` MUST still be 1 (not 99!).
    const gr2 = await service.executeScript(compiledGrid.source, { v: 42 });
    expect(gr2.success).toBe(true);
    expect((gr2.result as any).__trace.g2.value).toEqual({ before: 1, after: 42 });
  });
});
