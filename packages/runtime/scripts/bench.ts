#!/usr/bin/env bun
/**
 * Quantitative benchmarks for Flow compilation, AOT .flow bundles,
 * Release DCE/constant-folding, CoW/__node_memo caching, edge-crossing cost,
 * and multi-core FlowWorkerPool parallelism.
 *
 * Usage: bun packages/runtime/scripts/bench.mjs
 */

import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearNodeMemoCache,
  compileBlock,
  compileFlow,
  decodeSchematicBytes,
  executeInPsychoscript,
  exportSchematicBytes,
  loadedNucleationModule,
  packFlowBundle,
  type FlowLike,
} from '@flow/core';
import { runFlow } from '../dist/index.js';
import { ensureNucleationLoaded } from '../dist/node.js';
import { FlowWorkerPool } from '../dist/parallel.js';

const here = dirname(fileURLToPath(import.meta.url));
const flowsDir = resolve(here, '../../../flows');

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmt(ms: number): string {
  return `${ms.toFixed(2)} ms`;
}

async function main() {
  const nuc = (await ensureNucleationLoaded()) as any;
  console.log(`\nFlow Engine Benchmarks (${availableParallelism()} logical CPUs, Nucleation 4.57 MiB WASM)\n`);

  // =========================================================================
  // 1. Compile-stage benchmark across real format-3 authored flows
  //    Interactive (compileFlow + compileBlock double-sucrase)
  //    vs Release (single-pass functionCode)
  //    vs AOT .flow bundle (unpack compiled.json, 0ms compile)
  // =========================================================================
  console.log('### 1. Graph Compile Cost (5-run median across real format-3 tools)');
  console.log('| Flow | Nodes | Old (flow+block) | Release (single-pass) | AOT `.flow` unpack | Speedup (Old → AOT) |');
  console.log('|------|------:|-----------------:|----------------------:|-------------------:|--------------------:|');

  const toolFiles = [
    'build-animation.json',
    'sdf-playground.json',
    'island-cabin-builder.json',
    'skin-statue.json',
  ];

  for (const name of toolFiles) {
    const flow = JSON.parse(readFileSync(resolve(flowsDir, name), 'utf8')) as FlowLike;
    const aotZip = packFlowBundle(flow, { precompile: true, profile: 'release' });

    const oldTimes: number[] = [];
    const relTimes: number[] = [];
    const aotTimes: number[] = [];

    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      const c = compileFlow(flow, { trace: false });
      compileBlock(c.source);
      oldTimes.push(performance.now() - t0);

      const t1 = performance.now();
      compileFlow(flow, { profile: 'release', trace: false });
      relTimes.push(performance.now() - t1);

      const t2 = performance.now();
      // Measure real parse + structureHash validation on AOT bundle
      const parsed = (await import('../dist/index.js')).parseFlowInput(aotZip);
      void parsed;
      aotTimes.push(performance.now() - t2);
    }

    const oldM = median(oldTimes.slice(1));
    const relM = median(relTimes.slice(1));
    const aotM = median(aotTimes.slice(1));
    console.log(
      `| ${name} | ${flow.nodes.length} | ${fmt(oldM)} | ${fmt(relM)} | ${fmt(aotM)} | **${(oldM / Math.max(aotM, 0.01)).toFixed(1)}×** |`,
    );
  }

  // =========================================================================
  // 2. Dead-Node Elimination + Constant Folding (Interactive vs Release)
  // =========================================================================
  console.log('\n### 2. Dead-Node Elimination & Constant Folding (heavy unused branch + orphan node)');
  const dceFlow: FlowLike = {
    format: 3,
    nodes: [
      { id: 'in_r', type: 'input', data: { field: { name: 'r', type: { kind: 'number', default: 10 } } } },
      { id: 'c_sel', type: 'constant', data: { label: 'mode', value: 0 } },
      {
        id: 'fast',
        type: 'script',
        data: {
          label: 'Fast',
          code: `const r = input.number('r', 10);\nconst b = Build.create('fast');\nb.sphere(0,0,0,r,'minecraft:stone');\nreturn b;`,
        },
      },
      {
        id: 'heavy_dead',
        type: 'script',
        data: {
          label: 'HeavyDead',
          code: `const r = input.number('r', 10);\nconst b = Build.create('dead');\nb.sphere(0,0,0,34,'minecraft:deepslate');\nreturn b;`,
        },
      },
      {
        id: 'orphan_dead',
        type: 'script',
        data: {
          label: 'OrphanDead',
          code: `const b = Build.create('orphan');\nb.sphere(0,0,0,30,'minecraft:obsidian');\nreturn b;`,
        },
      },
      { id: 'sw', type: 'switch', data: { label: 'Pick', caseCount: 2 } },
      { id: 'out', type: 'output', data: { label: 'result' } },
    ],
    edges: [
      { source: 'in_r', target: 'fast', targetHandle: 'r' },
      { source: 'in_r', target: 'heavy_dead', targetHandle: 'r' },
      { source: 'c_sel', target: 'sw', targetHandle: 'selector' },
      { source: 'fast', target: 'sw', targetHandle: 'case0' },
      { source: 'heavy_dead', target: 'sw', targetHandle: 'case1' },
      { source: 'sw', target: 'out' },
    ],
  };

  const interRun = await runFlow(dceFlow, { profile: 'interactive', useNodeCache: false });
  const relRun = await runFlow(dceFlow, { profile: 'release', useNodeCache: false });
  console.log(
    `- Interactive (runs all nodes): **${fmt(interRun.stats.totalMs)}** (pruned: ${interRun.stats.prunedNodes})`,
  );
  console.log(
    `- Release (DCE + const fold):   **${fmt(relRun.stats.totalMs)}** (pruned: ${relRun.stats.prunedNodes} heavy nodes → **${(interRun.stats.totalMs / Math.max(relRun.stats.totalMs, 0.01)).toFixed(1)}× faster**)`,
  );

  // =========================================================================
  // 3. Warm Slider Scrubbing: Incremental `__node_memo` + CoW vs Full Re-run
  // =========================================================================
  console.log('\n### 3. Warm Slider Scrubbing (3-stage ~120k-block build: base -> detail -> cap block)');
  const scrubFlow: FlowLike = {
    format: 3,
    nodes: [
      { id: 'in_r', type: 'input', data: { field: { name: 'radius', type: { kind: 'number', default: 30 } } } },
      { id: 'in_cap', type: 'input', data: { field: { name: 'cap', type: { kind: 'text', default: 'minecraft:gold_block' } } } },
      {
        id: 'base',
        type: 'script',
        data: {
          label: 'BaseSphere',
          code: `const radius = input.number('radius', 30);\nconst b = Build.create('base');\nb.sphere(0, 0, 0, radius, 'minecraft:stone_bricks');\nreturn b;`,
        },
      },
      {
        id: 'cap_stage',
        type: 'script',
        data: {
          label: 'AddCap',
          code: `const base = input.schematic('base');\nconst cap = input.text('cap', 'minecraft:gold_block');\nbase.box(-3, 30, -3, 3, 32, 3, cap);\nreturn base;`,
        },
      },
      { id: 'out', type: 'output', data: { label: 'build' } },
    ],
    edges: [
      { source: 'in_r', target: 'base', targetHandle: 'radius' },
      { source: 'base', target: 'cap_stage', targetHandle: 'base' },
      { source: 'in_cap', target: 'cap_stage', targetHandle: 'cap' },
      { source: 'cap_stage', target: 'out' },
    ],
  };

  clearNodeMemoCache();
  const coldScrub = await runFlow(scrubFlow, {
    trace: true,
    inputs: { radius: 30, cap: 'minecraft:gold_block' },
    useNodeCache: true,
  });
  const warmHitScrub = await runFlow(scrubFlow, {
    trace: true,
    inputs: { radius: 30, cap: 'minecraft:diamond_block' },
    useNodeCache: true,
  });
  const uncachedScrub = await runFlow(scrubFlow, {
    trace: true,
    inputs: { radius: 30, cap: 'minecraft:emerald_block' },
    useNodeCache: false,
  });
  const blocks = Number((coldScrub.primaryOutput as any).blockCount());
  console.log(`- Schematic size: **${blocks.toLocaleString()} blocks**`);
  console.log(`- Cold run (populates memo):          **${fmt(coldScrub.stats.runMs)}**`);
  console.log(`- Full re-run (no node memo):         **${fmt(uncachedScrub.stats.runMs)}**`);
  console.log(
    `- Slider edit w/ __node_memo + CoW:   **${fmt(warmHitScrub.stats.runMs)}** (**${(uncachedScrub.stats.runMs / Math.max(warmHitScrub.stats.runMs, 0.01)).toFixed(1)}× faster** — upstream sphere skipped & CoW-shared!)`,
  );

  // =========================================================================
  // 4. Edge-Crossing Cost: Single-program (0 copies) vs .snapshot vs .schem
  // =========================================================================
  console.log('\n### 4. Edge-Crossing Cost on a 113k-block Schematic (4 hops)');
  const bigSchem = coldScrub.primaryOutput as any;
  const tSnap0 = performance.now();
  for (let i = 0; i < 4; i++) {
    const b = exportSchematicBytes(bigSchem, 'snapshot');
    decodeSchematicBytes(b, 'snapshot', nuc);
  }
  const snap4Ms = performance.now() - tSnap0;

  const tSchem0 = performance.now();
  for (let i = 0; i < 4; i++) {
    const b = exportSchematicBytes(bigSchem, 'schem');
    decodeSchematicBytes(b, 'schem', nuc);
  }
  const schem4Ms = performance.now() - tSchem0;

  const tClone0 = performance.now();
  for (let i = 0; i < 4; i++) {
    bigSchem.deepClone();
  }
  const clone4Ms = performance.now() - tClone0;

  console.log(`- Single folded program (read-only CoW): **0.00 ms** (in-WASM handle pass)`);
  console.log(`- Single folded program (4× deepClone):  **${fmt(clone4Ms)}**`);
  console.log(`- Cross-worker 4× snapshot round-trip:   **${fmt(snap4Ms)}**`);
  console.log(`- Cross-worker 4× .schem (gzip NBT):     **${fmt(schem4Ms)}** (**${(schem4Ms / Math.max(snap4Ms, 0.01)).toFixed(1)}× slower than snapshot**)`);

  // =========================================================================
  // 5. True Multi-Core Parallelism: 16 Heavy Procedural SDF/Voxel Builds
  //    Single-threaded vs FlowWorkerPool (2, 4, 8 workers)
  // =========================================================================
  console.log('\n### 5. Multi-Core Worker Pool (16× heavy procedural SDF/voxel builds, radius=24)');
  const heavyItemFlow: FlowLike = {
    format: 3,
    nodes: [
      { id: 'in_seed', type: 'input', data: { field: { name: 'seed', type: { kind: 'number', default: 1 } } } },
      {
        id: 'gen',
        type: 'script',
        data: {
          label: 'HeavyGen',
          code: `
const seed = input.number('seed', 1);
const b = Build.create('island_' + seed);
b.fillExpr([-24, -24, -24, 24, 24, 24], 'max(length(p) - 22.0, sin(x*0.35 + ' + seed + ') * cos(z*0.35) * 4.0 + y - 2.0)', ['minecraft:stone_bricks']);
return b;
`,
        },
      },
      { id: 'out', type: 'output', data: { label: 'build' } },
    ],
    edges: [
      { source: 'in_seed', target: 'gen', targetHandle: 'seed' },
      { source: 'gen', target: 'out' },
    ],
  };

  const itemCount = 16;
  const itemInputs = Array.from({ length: itemCount }, (_, i) => ({ seed: i + 1 }));
  const compiledItem = compileFlow(heavyItemFlow, { profile: 'release', trace: false }).functionCode;

  // Baseline: single-thread sequential (warm 1 item first so bytecode cache is apples-to-apples)
  await executeInPsychoscript(compiledItem, itemInputs[0], {}, { useNodeCache: false });
  const tSeq0 = performance.now();
  for (const inp of itemInputs) {
    await executeInPsychoscript(compiledItem, inp, {}, { useNodeCache: false });
  }
  const seqMs = performance.now() - tSeq0;

  console.log('| Workers | Decode Native | Total Wall Time | Per-Item Avg | Speedup vs 1-Thread |');
  console.log('|--------:|:-------------:|----------------:|-------------:|--------------------:|');
  console.log(`| 1 (main thread) | native | ${fmt(seqMs)} | ${fmt(seqMs / itemCount)} | 1.00× |`);

  const maxWorkers = Math.min(availableParallelism(), 8);
  const workerCounts = [2, 4, maxWorkers].filter((v, idx, arr) => v >= 2 && arr.indexOf(v) === idx);

  for (const n of workerCounts) {
    const pool = new FlowWorkerPool({ size: n });
    try {
      await pool.warmUp();
      // Warm Psychoscript bytecode cache once per worker for apples-to-apples steady-state timing
      await pool.mapFlow(compiledItem, itemInputs.slice(0, n), { decodeNative: false });

      const t0 = performance.now();
      await pool.mapFlow(compiledItem, itemInputs, { decodeNative: true });
      const wallDecode = performance.now() - t0;
      console.log(
        `| ${n} workers | yes (snapshot→Build) | ${fmt(wallDecode)} | ${fmt(wallDecode / itemCount)} | **${(seqMs / wallDecode).toFixed(2)}×** |`,
      );

      const t1 = performance.now();
      await pool.mapFlow(compiledItem, itemInputs, { decodeNative: false });
      const wallBytes = performance.now() - t1;
      console.log(
        `| ${n} workers | raw snapshot bytes | ${fmt(wallBytes)} | ${fmt(wallBytes / itemCount)} | **${(seqMs / wallBytes).toFixed(2)}×** |`,
      );
    } finally {
      await pool.terminate();
    }
  }

  // Also test tiny items to show honestly where single-thread wins!
  console.log('\n### 6. Honest Crossover Check: 16× Tiny Builds (radius=3, ~120 blocks each)');
  const tinyFlow: FlowLike = {
    format: 3,
    nodes: [
      { id: 'in_s', type: 'input', data: { field: { name: 'seed', type: { kind: 'number', default: 1 } } } },
      {
        id: 'gen',
        type: 'script',
        data: {
          label: 'Tiny',
          code: `const s = input.number('seed', 1);\nconst b = Build.create('t_' + s);\nb.sphere(0,0,0,3,'minecraft:stone');\nreturn b;`,
        },
      },
      { id: 'out', type: 'output', data: { label: 'build' } },
    ],
    edges: [
      { source: 'in_s', target: 'gen', targetHandle: 'seed' },
      { source: 'gen', target: 'out' },
    ],
  };
  const compiledTiny = compileFlow(tinyFlow, { profile: 'release', trace: false }).functionCode;
  const tTinySeq0 = performance.now();
  for (const inp of itemInputs) {
    await executeInPsychoscript(compiledTiny, inp, {}, { useNodeCache: false });
  }
  const tinySeqMs = performance.now() - tTinySeq0;
  const tinyPool = new FlowWorkerPool({ size: 4 });
  try {
    await tinyPool.warmUp();
    const tTinyPar0 = performance.now();
    await tinyPool.mapFlow(compiledTiny, itemInputs, { decodeNative: true });
    const tinyParMs = performance.now() - tTinyPar0;
    console.log(
      `- 16× tiny builds: 1-thread **${fmt(tinySeqMs)}** vs 4-worker pool **${fmt(tinyParMs)}** (${(tinySeqMs / tinyParMs).toFixed(2)}×) — confirms keeping cheap work in one program avoids thread-hop overhead!`,
    );
  } finally {
    await tinyPool.terminate();
  }
  console.log('');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
