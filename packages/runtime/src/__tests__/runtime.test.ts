import { beforeAll, describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readZipArchive } from '@flow/core';
import { join, resolve } from 'node:path';
import {
  inspectFlow,
  packFlowBundle,
  runFlow,
  serializeOutput,
  type FlowLike,
} from '../index.js';
import { ensureNucleationLoaded, runFlowFile, writeFlowOutputs } from '../node.js';
import type { FlowRunResult } from '../index.js';

const pkgRoot = resolve(import.meta.dirname, '../..');
const cliBundle = resolve(pkgRoot, 'dist/flow-cli.mjs');

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(full) : statSync(full).mtimeMs);
  }
  return newest;
}

// The CLI tests run the built standalone bundle, which is not checked in:
// build it when it is missing or older than the sources it is built from.
beforeAll(() => {
  const sources = Math.max(
    newestMtime(resolve(pkgRoot, 'src')),
    newestMtime(resolve(pkgRoot, '../core/src')),
  );
  if (!existsSync(cliBundle) || statSync(cliBundle).mtimeMs < sources) {
    execFileSync('bun', ['scripts/build.mjs'], { cwd: pkgRoot, stdio: 'pipe' });
  }
}, 300_000);

function fakeResult(outputs: Record<string, unknown>): FlowRunResult {
  const keys = Object.keys(outputs);
  return {
    flow: { format: 3, nodes: [], edges: [] },
    outputs,
    primaryKey: keys[0] ?? null,
    primaryOutput: keys.length ? outputs[keys[0]] : undefined,
    logs: [],
    stats: { compileMs: 0, runMs: 0, totalMs: 0, nodeCount: 0, hash: '' },
  };
}

function makeKindFlow(): FlowLike {
  return {
    format: 3,
    nodes: [
      { id: 'in_t', type: 'input', data: { field: { name: 'tag', type: { kind: 'string', default: 'a' } } } },
      {
        id: 'kind',
        type: 'script',
        data: {
          label: 'Kind',
          code: `
const tag = input.text('tag', 'a');
return { kind: typeof tag };
`,
        },
      },
      { id: 'out', type: 'output', data: { label: 'kind' } },
    ],
    edges: [
      { source: 'in_t', target: 'kind', targetHandle: 'tag' },
      { source: 'kind', target: 'out' },
    ],
  };
}

function makeTowerFlow(): FlowLike & { metadata: { name: string; schemaVersion: number } } {
  return {
    format: 3,
    metadata: { name: 'Mini Tower', schemaVersion: 2 },
    nodes: [
      {
        id: 'in_h',
        type: 'input',
        data: { field: { name: 'height', type: { kind: 'number', default: 4 } } },
      },
      {
        id: 'in_blk',
        type: 'input',
        data: { field: { name: 'block', type: { kind: 'string', default: 'minecraft:stone_bricks' } } },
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
        format: 3,
        nodes: [
          {
            id: 'in_s',
            type: 'input',
            data: { field: { name: 'build', type: { kind: 'schematic' } } },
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

describe('serializeOutput', () => {
  const envelope = { data: new Uint8Array([1, 2, 3, 4]), format: 'litematic', filename: 'a.litematic' };

  it('passes an export envelope through in its own format', () => {
    const out = serializeOutput(envelope, 'litematic', 'x');
    expect(out.filename).toBe('a.litematic');
    expect(out.bytes).toBe(envelope.data);
    expect(serializeOutput(envelope, undefined, 'x').format).toBe('litematic');
  });

  it('refuses to write an export envelope under a different format', () => {
    expect(() => serializeOutput(envelope, 'schem', 'x')).toThrow(/already encoded as \.litematic/);
  });

  it('refuses to write text or JSON values as a binary format', () => {
    expect(() => serializeOutput('hello', 'schem', 'x')).toThrow(/Cannot write text output/);
    expect(() => serializeOutput({ a: 1 }, 'png', 'x')).toThrow(/Cannot write JSON value output/);
    expect(new TextDecoder().decode(serializeOutput({ a: 1 }, 'json', 'x').bytes)).toContain('"a": 1');
  });

  it('encodes an RGBA image asset as PNG rather than raw pixels', () => {
    const image = { format: 'rgba', width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) };
    const out = serializeOutput(image, undefined, 'pixel');
    expect(out.filename).toBe('pixel.png');
    expect([...out.bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});

describe('writeFlowOutputs', () => {
  it('keeps flow-supplied filenames inside --out-dir', () => {
    const base = mkdtempSync(join(tmpdir(), 'flow-outdir-'));
    try {
      const outDir = join(base, 'a', 'out');
      const written = writeFlowOutputs(
        fakeResult({
          evil: { data: new Uint8Array([9]), format: 'bin', filename: '../escaped.bin' },
          abs: { data: new Uint8Array([9]), format: 'bin', filename: join(base, 'abs.bin') },
          dots: { data: new Uint8Array([9]), format: 'bin', filename: '..' },
        }),
        { outDir },
      );
      expect(existsSync(join(base, 'a', 'escaped.bin'))).toBe(false);
      expect(existsSync(join(base, 'abs.bin'))).toBe(false);
      expect(readdirSync(outDir).sort()).toEqual(['abs.bin', 'dots', 'escaped.bin']);
      for (const w of written) expect(w.path.startsWith(outDir)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('does not let two outputs with the same filename overwrite each other', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-outdir-'));
    try {
      writeFlowOutputs(
        fakeResult({
          a: { data: new Uint8Array([1]), format: 'bin', filename: 'same.bin' },
          b: { data: new Uint8Array([2]), format: 'bin', filename: 'Same.bin' },
        }),
        { outDir: dir },
      );
      expect(readdirSync(dir).sort()).toEqual(['Same-2.bin', 'same.bin']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires an explicit key to write one of several outputs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-out-'));
    try {
      const result = fakeResult({ first: 'one', second: 'two' });
      const out = join(dir, 'x.txt');
      expect(() => writeFlowOutputs(result, { out })).toThrow(/2 outputs \(first, second\)/);
      expect(() => writeFlowOutputs(result, { out, outputKey: 'third' })).toThrow(/Unknown output "third"/);
      writeFlowOutputs(result, { out, outputKey: 'second' });
      expect(readFileSync(out, 'utf8')).toBe('two');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('inputs and Nucleation loading', () => {
  it('rejects an input override that matches no flow input', async () => {
    await expect(runFlow(makeTowerFlow(), { inputs: { heigth: 7 } })).rejects.toThrow(
      /Unknown input "heigth"\. Available inputs: height, block/,
    );
  });

  it('accepts overrides by input node id', async () => {
    const res = await runFlow(makeTowerFlow(), { inputs: { in_h: 2 } });
    expect(serializeOutput(res.primaryOutput, 'schem', 't').bytes.byteLength).toBeGreaterThan(20);
    await expect(runFlow(makeTowerFlow(), { inputs: { nope: 1 }, strictInputs: false })).resolves.toBeDefined();
  });

  it('fails when a named Nucleation module path does not exist', async () => {
    await expect(ensureNucleationLoaded('/nonexistent/nucleation/index.mjs')).rejects.toThrow(
      /Nucleation module not found at \/nonexistent\/nucleation\/index\.mjs/,
    );
    await expect(
      runFlowFile(makeTowerFlow(), { nucleationPath: '/nonexistent/nucleation/index.mjs' }),
    ).rejects.toThrow(/Nucleation module not found/);
  });
});

describe('flow-cli.mjs input handling', () => {
  it('keeps a numeric-looking value as text for a text input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-cli-kind-'));
    try {
      const flowPath = join(dir, 'kind.json');
      writeFileSync(flowPath, JSON.stringify(makeKindFlow()));
      const raw = execFileSync(process.execPath, [cliBundle, flowPath, '-i', 'tag=123', '--json'], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(JSON.parse(raw).outputs.kind).toBe('string');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits non-zero on a mistyped input name or a non-numeric number', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-cli-typo-'));
    try {
      const flowPath = join(dir, 'tower.flow');
      writeFileSync(flowPath, packFlowBundle(makeTowerFlow() as any));
      const typo = spawnSync(process.execPath, [cliBundle, flowPath, '-i', 'heigth=5'], { cwd: dir, encoding: 'utf8' });
      expect(typo.status).toBe(1);
      expect(typo.stderr).toContain('Unknown input "heigth"');
      const nan = spawnSync(process.execPath, [cliBundle, flowPath, '-i', 'height=tall'], { cwd: dir, encoding: 'utf8' });
      expect(nan.status).toBe(1);
      expect(nan.stderr).toContain('expects a number');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('format 3 and sections', () => {
  it('refuses a document that is not format 3', async () => {
    const old = { nodes: [{ id: 'in', type: 'input', data: { label: 'x', value: 1 } }], edges: [] } as any;
    expect(() => inspectFlow(old)).toThrow('Unsupported flow format: found none, expected 3');
    await expect(runFlow(JSON.stringify({ ...old, format: 2 }))).rejects.toThrow('Unsupported flow format: found 2, expected 3');
  });

  it('delivers a whole section to a script as one object', async () => {
    const flow: FlowLike = {
      format: 3,
      nodes: [
        { id: 'n_h', type: 'input', data: { field: { name: 'height', type: { kind: 'number', default: 4 } } } },
        { id: 'n_w', type: 'input', data: { field: { name: 'width', type: { kind: 'number', default: 3 } } } },
        {
          id: 'calc',
          type: 'script',
          data: {
            label: 'Area',
            code: `
const tower = input.object('tower');
return { area: tower.height * tower.width };
`,
          },
        },
        { id: 'out', type: 'output', data: { label: 'area' } },
      ],
      edges: [
        { source: 'sec', sourceHandle: 'section', target: 'calc', targetHandle: 'tower' },
        { source: 'calc', target: 'out' },
      ],
      interface: {
        version: 1,
        inputs: [{ section: { id: 'sec', label: 'Tower', emitObject: true, items: [{ field: 'n_h' }, { field: 'n_w' }] } }],
        outputs: [],
      },
    };
    expect((await runFlow(flow)).primaryOutput).toBe(12);
    expect((await runFlow(flow, { inputs: { height: 10 } })).primaryOutput).toBe(30);
    const info = inspectFlow(flow);
    expect(info.inputs.map((i) => [i.name, i.section])).toEqual([['height', 'Tower'], ['width', 'Tower']]);
  });
});

describe('contract enforcement at run time', () => {
  const flow = (): FlowLike => ({
    format: 3,
    nodes: [
      { id: 'h', type: 'input', data: { field: { name: 'height', label: 'Height', type: { kind: 'number', integer: true, min: 3, max: 64, default: 8 } } } },
      { id: 'b', type: 'input', data: { field: { name: 'block', label: 'Block', type: { kind: 'block', tag: 'wool', default: 'minecraft:white_wool' } } } },
      { id: 's', type: 'script', data: { label: 'Echo', code: "\nconst height = input.number('height', 8);\nconst block = input.block('block', 'white_wool');\nreturn { out: block + ':' + height };\n" } },
      { id: 'o', type: 'output', data: { label: 'out' } },
    ],
    edges: [
      { source: 'h', target: 's', targetHandle: 'height' },
      { source: 'b', target: 's', targetHandle: 'block' },
      { source: 's', target: 'o' },
    ],
  });

  it('runs with defaults and with valid values', async () => {
    expect((await runFlow(flow())).primaryOutput).toBe('minecraft:white_wool:8');
    expect((await runFlow(flow(), { inputs: { height: 20, block: 'red_wool' } })).primaryOutput).toBe('minecraft:red_wool:20');
  });

  it('rejects a value outside the declared range, a fraction for a whole number, and a block outside the tag', async () => {
    await expect(runFlow(flow(), { inputs: { height: 999 } })).rejects.toThrow('Height is outside the allowed range.');
    await expect(runFlow(flow(), { inputs: { height: 4.5 } })).rejects.toThrow('Height is outside the allowed range.');
    await expect(runFlow(flow(), { inputs: { block: 'minecraft:stone' } })).rejects.toThrow('Block: "minecraft:stone" is not in the wool tag.');
  });
});

describe('output sections and --zip', () => {
  function bundledResult(): FlowRunResult {
    const result = fakeResult({
      tower: { data: new Uint8Array([1, 2, 3]), format: 'schem', filename: 'tower.schem' },
      preview: 'a picture',
      notes: 'loose output',
    });
    result.flow = {
      format: 3,
      nodes: [
        { id: 'c', type: 'code', data: {} },
        { id: 'o1', type: 'output', data: { label: 'tower' } },
        { id: 'o2', type: 'output', data: { label: 'preview' } },
        { id: 'o3', type: 'output', data: { label: 'notes' } },
      ],
      edges: [{ source: 'c', target: 'o1' }, { source: 'c', target: 'o2' }, { source: 'c', target: 'o3' }],
      interface: {
        version: 1,
        inputs: [],
        outputs: [{ section: { id: 's', label: 'Build', description: 'Everything to place it', bundle: 'zip', items: [{ field: 'o1' }, { field: 'o2' }] } }],
      },
    };
    return result;
  }

  it('writes individual files by default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-zip-'));
    try {
      writeFlowOutputs(bundledResult(), { outDir: dir });
      expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'preview.txt', 'tower.schem']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes a bundled section as one archive with --zip, leaving other outputs as files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-zip-'));
    try {
      const written = writeFlowOutputs(bundledResult(), { outDir: dir, zip: true });
      expect(readdirSync(dir).sort()).toEqual(['Build.zip', 'notes.txt']);
      expect(written.map((w) => [w.key, w.format]).sort()).toEqual([['Build', 'zip'], ['notes', 'txt']]);
      const entries = readZipArchive(new Uint8Array(readFileSync(join(dir, 'Build.zip'))));
      expect([...entries.keys()].sort()).toEqual(['preview.txt', 'tower.schem']);
      expect([...entries.get('tower.schem')!]).toEqual([1, 2, 3]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('flow-cli.mjs flags and help', () => {
  function sectionedTower(): FlowLike {
    const flow = makeTowerFlow() as FlowLike;
    flow.interface = {
      version: 1,
      inputs: [{ section: { id: 'sec', label: 'Tower', description: 'Size and material', items: [{ field: 'in_h' }, { field: 'in_blk' }] } }],
      outputs: [],
    };
    return flow;
  }
  const run = (dir: string, args: string[]) => spawnSync(process.execPath, [cliBundle, ...args], { cwd: dir, encoding: 'utf8' });

  it('accepts inputs as flags and prints help grouped by section', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-cli-flags-'));
    try {
      const flowPath = join(dir, 'tower.flow');
      writeFileSync(flowPath, packFlowBundle(sectionedTower() as any));

      const help = run(dir, [flowPath, '--help']);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('Tower Size and material:');
      expect(help.stdout).toMatch(/--height <number>\s+\(default 4\)/);
      expect(help.stdout).toMatch(/--block <text>\s+\(default minecraft:stone_bricks\)/);

      const ok = run(dir, [flowPath, '--height', '5', '--block', 'minecraft:diamond_block', '--json']);
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout).outputs.tower.blockCount).toBe(10);

      const typo = run(dir, [flowPath, '--heigth', '5']);
      expect(typo.status).toBe(1);
      expect(typo.stderr).toContain('Unknown option: --heigth. Inputs: --height, --block');

      const generic = run(dir, ['--help']);
      expect(generic.status).toBe(0);
      expect(generic.stdout).toContain('usage: flow-run <file.flow|file.json|->');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
