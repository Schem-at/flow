import { describe, it, expect } from 'vitest';
import { compileFlow, packFlowBundle, unpackFlowBundleWithCompiled, type FlowLike } from '@flow/core';
import { runFlow } from '../index.js';
import { FlowWorkerPool } from '../parallel.js';

function makeGraphWithDeadBranch(): FlowLike {
  return {
    format: 3,
    nodes: [
      {
        id: 'in_x',
        type: 'input',
        data: { field: { name: 'x', type: { kind: 'number', default: 5 } } },
      },
      {
        id: 'c_sel',
        type: 'constant',
        data: { label: 'sel', value: 0 },
      },
      {
        id: 'live_node',
        type: 'script',
        data: {
          label: 'Live',
          code: `const x = input.number('x', 5);\nreturn x * 10;`,
        },
      },
      {
        id: 'dead_case',
        type: 'script',
        data: {
          label: 'DeadCase',
          code: `const x = input.number('x', 5);\nthrow new Error("dead case must be pruned");\nreturn x;`,
        },
      },
      {
        id: 'dead_orphan',
        type: 'script',
        data: {
          label: 'DeadOrphan',
          code: `throw new Error("orphan scratch node must be pruned");\nreturn 1;`,
        },
      },
      {
        id: 'sw',
        type: 'switch',
        data: { label: 'Pick', caseCount: 2 },
      },
      {
        id: 'out_1',
        type: 'output',
        data: { label: 'answer' },
      },
    ],
    edges: [
      { source: 'in_x', target: 'live_node', targetHandle: 'x' },
      { source: 'in_x', target: 'dead_case', targetHandle: 'x' },
      { source: 'c_sel', target: 'sw', targetHandle: 'selector' },
      { source: 'live_node', target: 'sw', targetHandle: 'case0' },
      { source: 'dead_case', target: 'sw', targetHandle: 'case1' },
      { source: 'sw', target: 'out_1' },
    ],
  };
}

describe('AOT pre-compilation, Release compile profile, and FlowWorkerPool', () => {
  it('prunes unreachable nodes and folds constant switch in release profile', async () => {
    const flow = makeGraphWithDeadBranch();

    const rel = compileFlow(flow, { profile: 'release' });
    expect(rel.prunedNodes).toBe(2); // dead_case + dead_orphan
    expect(rel.functionCode).not.toContain('dead case must be pruned');
    expect(rel.functionCode).not.toContain('orphan scratch node must be pruned');

    const res = await runFlow(flow, { inputs: { x: 7 }, profile: 'release' });
    expect(res.primaryOutput).toBe(70);
    expect(res.stats.prunedNodes).toBe(2);
  });

  it('embeds AOT compiled.json in .flow bundles and hits AOT cache on runFlow', async () => {
    const flow = makeGraphWithDeadBranch();
    const zip = packFlowBundle(flow, { precompile: true, profile: 'release' });

    const unpacked = unpackFlowBundleWithCompiled(zip);
    expect(unpacked.precompiled).not.toBeNull();
    expect(unpacked.precompiled?.profile).toBe('release');
    expect(unpacked.precompiled?.prunedNodes).toBe(2);

    const res = await runFlow(zip, { inputs: { x: 9 } });
    expect(res.primaryOutput).toBe(90);
    expect(res.stats.aotHit).toBe(true);
    expect(res.stats.prunedNodes).toBe(2);
  });

  it('executes heavy schematic map workloads across multiple CPU cores via FlowWorkerPool', async () => {
    const bodyFlow: FlowLike = {
      format: 3,
      nodes: [
        {
          id: 'in_r',
          type: 'input',
          data: { field: { name: 'radius', type: { kind: 'number', default: 4 } } },
        },
        {
          id: 'build',
          type: 'script',
          data: {
            label: 'MakeOrb',
            code: `
const r = input.number('radius', 4);
const b = Build.create('orb_' + r);
b.sphere(0, 0, 0, r, 'minecraft:stone_bricks');
return b;
`,
          },
        },
        { id: 'out', type: 'output', data: { label: 'orb' } },
      ],
      edges: [
        { source: 'in_r', target: 'build', targetHandle: 'radius' },
        { source: 'build', target: 'out' },
      ],
    };

    const pool = new FlowWorkerPool({ size: 2 });
    try {
      await pool.warmUp();
      const items = [{ radius: 3 }, { radius: 4 }, { radius: 5 }, { radius: 6 }];
      const results = (await pool.mapFlow(bodyFlow, items, { decodeNative: true })) as Array<{
        orb: { blockCount(): number };
      }>;

      expect(results).toHaveLength(4);
      const counts = results.map((r) => Number(r.orb.blockCount()));
      expect(counts[0]).toBeGreaterThan(50);
      expect(counts[1]).toBeGreaterThan(counts[0]);
      expect(counts[2]).toBeGreaterThan(counts[1]);
      expect(counts[3]).toBeGreaterThan(counts[2]);
    } finally {
      await pool.terminate();
    }
  }, 20_000);
});
