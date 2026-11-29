#!/usr/bin/env node
/**
 * flow-run — Standalone CLI for executing, inspecting, and packing Flow graphs
 * (`.flow` ZIP bundles and `.json` v1/v2 flows).
 *
 * Also invoked by `nucleation flow`.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  inspectFlow,
  packFlowBundle,
  summarizeOutputs,
  type ExportFormat,
} from './index.js';
import {
  loadFlowFile,
  runFlowFile,
  writeFlowOutputs,
} from './node.js';

const USAGE = `usage: flow-run <file.flow|file.json|-> [options]

Execute, inspect, or pack a Flow graph headlessly with Nucleation WASM + Psychoscript.

Options:
  -i, --input KEY=VALUE       Set a flow input, parsed according to the input's declared
                              type (prefix with @path to load a file as bytes/text/JSON)
      --input-file KEY=PATH   Load a file from disk into input KEY
  -o, --out PATH              Write the flow's output to PATH (or '-' for stdout)
      --output-key NAME       Which output -o writes when the flow has several
      --out-dir DIR           Write all named outputs into DIR
  -f, --format FMT            Output format: schem|litematic|mcstructure|snapshot|png|mcfunction|json|txt|zip
      --inspect               Inspect inputs, outputs, nodes, and assets without running
      --pack OUT.flow         Pack/migrate a .json flow into a portable .flow ZIP bundle
      --trace                 Include per-node timings in --json summary
      --json                  Print machine-readable JSON summary to stdout
      --timeout MS            Execution timeout in milliseconds (default: 30000)
      --nucleation PATH       Explicit path to nucleation ESM entrypoint
  -h, --help                  Show this help text
`;

function parseScalarValue(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

/** Parse a `-i KEY=VALUE` string according to the input's declared type. */
function coerceInputValue(key: string, raw: string, kind: string | undefined): unknown {
  switch (kind) {
    case 'string':
    case 'username':
    case 'block':
      return raw;
    case 'number': {
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(n)) {
        throw new Error(`Input "${key}" expects a number, got "${raw}"`);
      }
      return n;
    }
    case 'boolean':
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      throw new Error(`Input "${key}" expects true or false, got "${raw}"`);
    default:
      return parseScalarValue(raw);
  }
}

function splitKeyValue(spec: string, flag: string): [string, string] {
  const idx = spec.indexOf('=');
  if (idx <= 0) {
    throw new Error(`${flag} expects KEY=VALUE, got "${spec}"`);
  }
  return [spec.slice(0, idx), spec.slice(idx + 1)];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    process.stderr.write(USAGE);
    process.exit(argv.length === 0 ? 2 : 0);
  }

  let filePath: string | null = null;
  const rawInputs: Array<[string, string]> = [];
  const inputFiles: Record<string, string> = {};
  let out: string | undefined;
  let outputKey: string | undefined;
  let outDir: string | undefined;
  let format: ExportFormat | undefined;
  let inspect = false;
  let packOut: string | undefined;
  let trace = false;
  let jsonOut = false;
  let timeout = 30_000;
  let nucleationPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };

    if (arg === '-i' || arg === '--input') {
      const [k, v] = splitKeyValue(next(), arg);
      if (v.startsWith('@') && v.length > 1) {
        inputFiles[k] = v.slice(1);
      } else {
        rawInputs.push([k, v]);
      }
    } else if (arg === '--input-file') {
      const [k, p] = splitKeyValue(next(), arg);
      inputFiles[k] = p;
    } else if (arg === '-o' || arg === '--out') {
      out = next();
    } else if (arg === '--output-key') {
      outputKey = next();
    } else if (arg === '--out-dir') {
      outDir = next();
    } else if (arg === '-f' || arg === '--format') {
      format = next() as ExportFormat;
    } else if (arg === '--inspect') {
      inspect = true;
    } else if (arg === '--pack') {
      packOut = next();
    } else if (arg === '--trace') {
      trace = true;
    } else if (arg === '--json') {
      jsonOut = true;
    } else if (arg === '--timeout') {
      timeout = Number(next());
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new Error('--timeout must be a positive number of milliseconds');
      }
    } else if (arg === '--nucleation') {
      nucleationPath = next();
    } else if (!arg.startsWith('-') || arg === '-') {
      if (!filePath) {
        filePath = arg;
      } else {
        throw new Error(`Unexpected argument: ${arg}`);
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!filePath) {
    process.stderr.write(USAGE);
    process.exit(2);
  }

  if (inspect) {
    const flow = await loadFlowFile(filePath);
    const info = inspectFlow(flow);
    if (jsonOut) {
      process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    } else {
      process.stdout.write(`${info.name} (schema v${info.schemaVersion})\n`);
      if (info.description) process.stdout.write(`  ${info.description}\n`);
      process.stdout.write(`  nodes: ${info.nodeCount}, edges: ${info.edgeCount}\n`);
      if (info.inputs.length > 0) {
        process.stdout.write('  inputs:\n');
        for (const inp of info.inputs) {
          process.stdout.write(
            `    - ${inp.name} (${inp.type}${inp.required ? ', required' : ''}) = ${JSON.stringify(inp.defaultValue)}\n`,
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
    }
    return;
  }

  if (packOut) {
    const flow = await loadFlowFile(filePath);
    const bytes = packFlowBundle(flow as any);
    const dest = resolve(packOut);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    if (jsonOut) {
      process.stdout.write(JSON.stringify({ packed: dest, byteLength: bytes.byteLength }, null, 2) + '\n');
    } else {
      process.stderr.write(`Packed ${dest} (${(bytes.byteLength / 1024).toFixed(1)} KiB)\n`);
    }
    return;
  }

  // Load once (stdin can only be read once) so inputs can be typed from the
  // flow's own contract before running.
  const flow = await loadFlowFile(filePath);
  const kinds = new Map<string, string>();
  for (const inp of inspectFlow(flow).inputs) kinds.set(inp.id, inp.type);
  for (const inp of inspectFlow(flow).inputs) kinds.set(inp.name, inp.type);
  const inputs: Record<string, unknown> = {};
  for (const [k, v] of rawInputs) inputs[k] = coerceInputValue(k, v, kinds.get(k));

  const result = await runFlowFile(flow, {
    inputs,
    inputFiles,
    timeout,
    trace,
    nucleationPath,
    onLog: (entry) => {
      if (!jsonOut) {
        process.stderr.write(`[${entry.level}] ${entry.message}\n`);
      }
    },
  });

  const written = writeFlowOutputs(result, { out, outDir, format, outputKey });

  if (out === '-') {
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
  } else {
    const summary = summarizeOutputs(result.outputs);
    if (written.length > 0) {
      for (const w of written) {
        process.stderr.write(`Wrote ${w.key} -> ${w.path} (${w.format}, ${w.byteLength} bytes)\n`);
      }
    } else {
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    }
    process.stderr.write(
      `Done in ${result.stats.totalMs}ms (${result.stats.nodeCount} nodes, compile ${result.stats.compileMs}ms, run ${result.stats.runMs}ms)\n`,
    );
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`flow-run error: ${msg}\n`);
  process.exit(1);
});
