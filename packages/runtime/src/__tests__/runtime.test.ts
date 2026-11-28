import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  inspectFlow,
  packFlowBundle,
  runFlow,
  serializeOutput,
  type FlowLike,
} from '../index.js';
import { runFlowFile, writeFlowOutputs } from '../node.js';

function makeTowerFlow(): FlowLike & { metadata: { name: string; schemaVersion: number } } {
  return {
    metadata: { name: 'Mini Tower', schemaVersion: 2 },
    nodes: [
      {
        id: 'in_h',
        type: 'input',
        data: { label: 'height', inputType: 'number', value: 4 },
      },
      {
        id: 'in_blk',
        type: 'input',
        data: { label: 'block', inputType: 'text', value: 'minecraft:stone_bricks' },
      },
      {
        id: 'build',
        type: 'script',
        data: {
          label: 'Build Tower',
          code: `
const height = input.number('height', 4);
const block = input.text('block', 'minecraft:stone_bricks');
const b = Build.create("tower");
for (let y = 0; y < height; y++) {
  b.set(0, y, 0, block);
  b.set(1, y, 0, block);
}
return b;
`,
        },
      },
      {
        id: 'out_1',
        type: 'output',
        data: { label: 'tower' },
      },
    ],
    edges: [
      { source: 'in_h', target: 'build', targetHandle: 'height' },
      { source: 'in_blk', target: 'build', targetHandle: 'block' },
      { source: 'build', target: 'out_1' },
    ],
  };
}

describe('@flow/runtime', () => {
  it('inspects Flow JSON and .flow ZIP bundles without executing', () => {
    const flow = makeTowerFlow();
    const zip = packFlowBundle(flow as any);

    const fromObj = inspectFlow(flow);
    const fromZip = inspectFlow(zip);

    expect(fromObj.name).toBe('Mini Tower');
    expect(fromObj.inputs.map((i) => i.name)).toEqual(['height', 'block']);
    expect(fromObj.outputs.map((o) => o.name)).toEqual(['tower']);
    expect(fromZip).toEqual(fromObj);
  });

  it('runs a .flow ZIP bundle with input overrides and exports .schem bytes', async () => {
    const zip = packFlowBundle(makeTowerFlow() as any);
    const res = await runFlow(zip, {
      inputs: { height: 6, block: 'minecraft:gold_block' },
      trace: true,
    });

    expect(res.primaryKey).toBe('tower');
    expect(res.trace).toBeDefined();
    expect(res.stats.nodeCount).toBe(4);

    const serialized = serializeOutput(res.primaryOutput, 'schem', 'tower');
    expect(serialized.filename).toBe('tower.schem');
    expect(serialized.bytes.byteLength).toBeGreaterThan(20);
    // Sponge schematic is gzipped NBT (0x1f 0x8b)
    expect(serialized.bytes[0]).toBe(0x1f);
    expect(serialized.bytes[1]).toBe(0x8b);
  });

  it('loads a flow from disk, accepts @file schematic inputs, and writes outputs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-runtime-test-'));
    try {
      // First produce a seed .schem
      const seedRes = await runFlow(makeTowerFlow(), { inputs: { height: 3 } });
      const seedSchem = serializeOutput(seedRes.primaryOutput, 'schem', 'seed');
      const seedPath = join(dir, 'seed.schem');
      writeFileSync(seedPath, seedSchem.bytes);

      // Build a flow that loads a schematic input and counts its blocks
      const counterFlow: FlowLike = {
        nodes: [
          {
            id: 'in_s',
            type: 'input',
            data: { label: 'build', dataType: 'schematic', value: null },
          },
          {
            id: 'count',
            type: 'script',
            data: {
              label: 'Count',
              code: `
const build = input.schematic('build');
return { blocks: build.blockCount() };
`,
            },
          },
          { id: 'out', type: 'output', data: { label: 'report' } },
        ],
        edges: [
          { source: 'in_s', target: 'count', targetHandle: 'build' },
          { source: 'count', target: 'out' },
        ],
      };

      const flowPath = join(dir, 'count.json');
      writeFileSync(flowPath, JSON.stringify(counterFlow));

      const res = await runFlowFile(flowPath, {
        inputFiles: { build: seedPath },
      });
      expect(res.primaryOutput).toBe(6);

      const outPath = join(dir, 'report.json');
      const written = writeFlowOutputs(res, { out: outPath });
      expect(written).toHaveLength(1);
      expect(JSON.parse(readFileSync(outPath, 'utf8'))).toBe(6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes the built standalone dist/flow-cli.mjs from an isolated temp directory', () => {
    const cliBundle = resolve(import.meta.dirname, '../../dist/flow-cli.mjs');
    if (!existsSync(cliBundle)) {
      throw new Error(`Expected built CLI bundle at ${cliBundle} — run build first`);
    }

    const dir = mkdtempSync(join(tmpdir(), 'flow-cli-e2e-'));
    try {
      const flowPath = join(dir, 'tower.flow');
      writeFileSync(flowPath, packFlowBundle(makeTowerFlow() as any));

      const inspectRaw = execFileSync(process.execPath, [cliBundle, flowPath, '--inspect', '--json'], {
        cwd: dir,
        encoding: 'utf8',
      });
      const info = JSON.parse(inspectRaw);
      expect(info.name).toBe('Mini Tower');
      expect(info.inputs).toHaveLength(2);

      const outSchem = join(dir, 'custom.schem');
      const runRaw = execFileSync(
        process.execPath,
        [cliBundle, flowPath, '--input', 'height=5', '--input', 'block=minecraft:diamond_block', '-o', outSchem, '--json'],
        { cwd: dir, encoding: 'utf8' },
      );
      const summary = JSON.parse(runRaw);
      expect(summary.written).toHaveLength(1);
      expect(summary.written[0].format).toBe('schem');
      expect(summary.outputs.tower.blockCount).toBe(10);
      expect(existsSync(outSchem)).toBe(true);
      const bytes = readFileSync(outSchem);
      expect(bytes[0]).toBe(0x1f);
      expect(bytes[1]).toBe(0x8b);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
