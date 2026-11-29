#!/usr/bin/env node
/**
 * flow-run — run, inspect or pack a Flow graph (`.flow` bundle or format 3
 * `.json`). Each of the flow's inputs is a flag; `flow-run <file> --help`
 * lists them. Also invoked by `nucleation flow`.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { getFlowContract } from '@flow/core';
import { inspectFlow, packFlowBundle, summarizeOutputs, type ExportFormat } from './index.js';
import { loadFlowFile, runFlowFile, writeFlowOutputs } from './node.js';
import { GENERIC_USAGE, parseCliArgs, renderHelp, splitFile } from './cliArgs.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const wantsHelp = (() => {
    const end = argv.indexOf('--');
    const head = end < 0 ? argv : argv.slice(0, end);
    return head.includes('-h') || head.includes('--help');
  })();
  if (argv.length === 0) {
    process.stderr.write(GENERIC_USAGE);
    process.exit(2);
  }

  const { file, rest } = splitFile(argv);
  if (!file) {
    (wantsHelp ? process.stdout : process.stderr).write(GENERIC_USAGE);
    process.exit(wantsHelp ? 0 : 2);
  }

  const flow = await loadFlowFile(file);
  const contract = getFlowContract(flow as any);
  const meta = (flow as { name?: string; description?: string; metadata?: { name?: string; description?: string } });

  if (wantsHelp) {
    process.stdout.write(renderHelp(contract, {
      file,
      name: meta.metadata?.name || meta.name,
      description: meta.metadata?.description || meta.description,
    }));
    return;
  }

  const { options, inputs, inputFiles } = parseCliArgs(rest, contract);
  const jsonOut = options.json;

  if (options.inspect) {
    const info = inspectFlow(flow);
    if (jsonOut) {
      process.stdout.write(JSON.stringify(info, null, 2) + '\n');
      return;
    }
    process.stdout.write(`${info.name} (format ${info.format})\n`);
    if (info.description) process.stdout.write(`  ${info.description}\n`);
    process.stdout.write(`  nodes: ${info.nodeCount}, edges: ${info.edgeCount}\n`);
    if (info.inputs.length > 0) {
      process.stdout.write('  inputs:\n');
      for (const inp of info.inputs) {
        process.stdout.write(
          `    - ${inp.name} (${inp.type}${inp.required ? ', required' : ''}${inp.section ? `, ${inp.section}` : ''}) = ${JSON.stringify(inp.defaultValue)}\n`,
        );
      }
    }
    if (info.outputs.length > 0) {
      process.stdout.write('  outputs:\n');
      for (const o of info.outputs) {
        process.stdout.write(`    - ${o.name} (${o.kind}${o.format ? ` .${o.format}` : ''})\n`);
      }
    }
    if (info.assets.length > 0) {
      process.stdout.write(`  assets: ${info.assets.map((a) => `${a.label}(${a.kind})`).join(', ')}\n`);
    }
    return;
  }

  if (options.pack) {
    const bytes = packFlowBundle(flow as any);
    const dest = resolve(options.pack);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    if (jsonOut) {
      process.stdout.write(JSON.stringify({ packed: dest, byteLength: bytes.byteLength }, null, 2) + '\n');
    } else {
      process.stderr.write(`Packed ${dest} (${(bytes.byteLength / 1024).toFixed(1)} KiB)\n`);
    }
    return;
  }

  const result = await runFlowFile(flow, {
    inputs,
    inputFiles,
    timeout: options.timeout ?? 30_000,
    trace: options.trace,
    nucleationPath: options.nucleation,
    onLog: (entry) => {
      if (!jsonOut) process.stderr.write(`[${entry.level}] ${entry.message}\n`);
    },
  });

  const written = writeFlowOutputs(result, {
    out: options.out,
    outDir: options.outDir,
    format: options.format as ExportFormat | undefined,
    outputKey: options.outputKey,
    zip: options.zip,
  });

  if (options.out === '-') {
    // Raw output bytes own stdout; diagnostics go to stderr.
    process.stderr.write(
      `Executed ${result.stats.nodeCount} nodes in ${result.stats.totalMs}ms (compile ${result.stats.compileMs}ms, run ${result.stats.runMs}ms)\n`,
    );
    return;
  }

  if (jsonOut) {
    process.stdout.write(
      JSON.stringify(
        {
          outputs: summarizeOutputs(result.outputs),
          written,
          stats: result.stats,
          logs: result.logs,
          ...(result.trace ? { trace: result.trace } : {}),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }
  if (written.length > 0) {
    for (const w of written) process.stderr.write(`Wrote ${w.key} -> ${w.path} (${w.format}, ${w.byteLength} bytes)\n`);
  } else {
    process.stdout.write(JSON.stringify(summarizeOutputs(result.outputs), null, 2) + '\n');
  }
  process.stderr.write(
    `Done in ${result.stats.totalMs}ms (${result.stats.nodeCount} nodes, compile ${result.stats.compileMs}ms, run ${result.stats.runMs}ms)\n`,
  );
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`flow-run error: ${msg}\n`);
  process.exit(1);
});
