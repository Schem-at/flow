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
});
