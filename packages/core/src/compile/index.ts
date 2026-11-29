/**
 * Block compile pipeline — turns a Simple Script Node (plain top-level JS/TS
 * with `input.*` + `return`) OR a `function generate(inputs)` block into a
 * bare async function expression runnable inside Psychoscript.
 */

import { transform } from 'sucrase';
import {
  extractScriptContract,
  isSimpleScriptSource,
  type ExtractedScriptContract,
} from './script-contract.js';

export {
  extractScriptContract,
  isSimpleScriptSource,
  type ExtractedScriptContract,
};

export {
  compileFlow,
  hashFlow,
  hashFlowStructure,
  FlowCompileError,
  type CompiledFlow,
  type CompileFlowOptions,
  type NodeTraceEntry,
  type TracedResult,
  type FlowLike,
} from './flow-compiler.js';

export {
  deriveBoundary,
  groupNodes,
  ungroup,
  nextGroupId,
  isGroupNodeData,
  isMapNodeData,
  isBranchNodeData,
  isRepeatNodeData,
  isExportNodeData,
  type BoundaryPort,
  type GroupBoundary,
  type GroupNodeData,
  type MapNodeData,
  type BranchNodeData,
  type RepeatNodeData,
  type ExportNodeData,
  type ExportFormat,
  type GroupSubgraph,
  type GroupNodeLike,
  type GroupEdge,
  type GroupResult,
  type UngroupResult,
} from './group.js';

export {
  migrateFlowToV2,
  migrateLegacyNodeTypes,
  LEGACY_NODE_TYPES,
  lowerSubflowNodes,
  type MigrateOptions,
} from './migrate.js';

export { contractToTypeScript, composeBlockSource } from './codegen.js';

export class BlockCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockCompileError';
  }
}

export interface CompileOptions {
  contextKeys?: string[];
}

export interface CompiledBlock {
  moduleCode: string;
  /** Bare function expression `(async function(__inputs) { … })` for Psychoscript. */
  functionCode: string;
  /** Type-stripped user source. */
  strippedSource: string;
  warnings: string[];
}

/** Retained for backwards-compatible exports. */
export const SYNTHASE_BASE_CONTEXT_KEYS = [
  'Logger',
  'Calculator',
  'Progress',
  'Random',
  'Table',
] as const;

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const GENERATE_DECL_RE =
  /(^|[\s;}])(async\s+)?function\s+generate\s*\(|(^|[\s;}])(const|let|var)\s+generate\s*=/;

/** True when `source` is any block/script source (simple top-level script OR `function generate`). */
export function isBlockSource(source: string): boolean {
  return !/export\s+default/.test(source);
}

function generateParamList(source: string): string | null {
  const decl = GENERATE_DECL_RE.exec(source);
  if (!decl) return null;
  const gen = source.indexOf('generate', decl.index);
  if (gen < 0) return null;
  const open = source.indexOf('(', gen);
  if (open < 0) return null;
  const arrow = source.indexOf('=>', gen);
  if (arrow >= 0 && arrow < open) return null;
  let depth = 0;
  for (let j = open; j < source.length; j++) {
    const c = source[j];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return source.slice(open + 1, j);
    }
  }
  return null;
}

function splitTopLevel(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === '<' || c === '(' || c === '[' || c === '{') depth++;
    else if (c === '>' || c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  if (start < list.length) out.push(list.slice(start));
  return out.map((p) => p.trim()).filter(Boolean);
}

export function positionalInputNames(source: string): string[] | null {
  const list = generateParamList(source);
  if (list === null) return null;
  const params = splitTopLevel(list);
  if (params.length === 0) return null;

  if (params.length === 1) {
    const p = params[0];
    if (p.startsWith('{')) return null;
    const colon = p.indexOf(':');
    if (colon < 0) return null;
    if (p.slice(colon + 1).trim().startsWith('{')) return null;
    const name = p.slice(0, colon).trim();
    if (name === 'inputs' && /^Inputs\s*$/.test(p.slice(colon + 1).trim())) return null;
    return IDENTIFIER_RE.test(name) ? [name] : null;
  }

  const names = params.map((p) => {
    const colon = p.indexOf(':');
    return (colon < 0 ? p : p.slice(0, colon)).trim();
  });
  return names.every((n) => IDENTIFIER_RE.test(n)) ? names : null;
}

/** Strip TypeScript types; the body runs as plain JS inside Psychoscript. */
export function stripTypes(source: string): string {
  try {
    return transform(source, {
      transforms: ['typescript'],
      disableESTransforms: true,
    }).code;
  } catch (error) {
    throw new BlockCompileError(
      `Type stripping failed: ${(error as Error).message}`
    );
  }
}

/**
 * Compile a block or simple top-level script into a Psychoscript-runnable function expression.
 *
 * - Simple top-level script (`const w = input.slider(...); ... return house;`):
 *   injects `const input = __makeInput(__inputs);`, runs top-level code inside an async IIFE,
 *   and normalizes single-value returns to `{ output: value }`.
 * - `function generate(inputs)` block (incl. folded multi-node flows):
 *   calls `generate(__inputs)` (or positional args) and returns its result verbatim.
 */
export function compileBlock(
  source: string,
  options: CompileOptions = {}
): CompiledBlock {
  const warnings: string[] = [];
  const stripped = stripTypes(source);

  if (/^\s*export\s/m.test(stripped)) {
    throw new BlockCompileError(
      'Scripts must not contain export statements — use `return ...` at the top level'
    );
  }
  if (/^\s*import\s/m.test(stripped)) {
    throw new BlockCompileError(
      'Scripts must not contain import statements — Build, Grid, Field, Palette, Sim, and input are already in scope'
    );
  }

  const contextKeys = (options.contextKeys ?? []).filter((k) => IDENTIFIER_RE.test(k));
  const destructure = contextKeys.length > 0 ? `const { ${contextKeys.join(', ')} } = __ctx;\n` : '';
  const params = contextKeys.length > 0 ? '__inputs, __ctx = {}' : '__inputs';

  const hasEmbeddedSpans = stripped.includes('// @flow-node-start:');
  let body: string;
  if (GENERATE_DECL_RE.test(stripped)) {
    const positional = positionalInputNames(source);
    const call = positional
      ? `generate(${positional.map((n) => `__inputs[${JSON.stringify(n)}]`).join(', ')})`
      : 'generate(__inputs)';
    body = [
      destructure + 'return await (async () => {',
      ...(hasEmbeddedSpans ? [stripped] : ['// @flow-node-start:{"id":"self"}', stripped, '// @flow-node-end:self']),
      '',
      'if (typeof generate !== "function") {',
      '  throw new Error("Block must define a function named generate");',
      '}',
      `return await ${call};`,
      '})();',
    ].join('\n');
  } else {
    // Simple top-level script node: validate syntax + require a top-level return (or input.*)
    const extracted = extractScriptContract(source);
    if (!extracted.hasTopLevelReturn && Object.keys(extracted.contract.inputs).length === 0) {
      throw new BlockCompileError(
        'Script must either `return` a value at the top level or define `function generate(inputs)`'
      );
    }
    body = [
      destructure + 'const input = __makeInput(__inputs);',
      'const __raw = await (async () => {',
      '// @flow-node-start:{"id":"self"}',
      stripped,
      '// @flow-node-end:self',
      '})();',
      'return __normalizeScriptReturn(__raw);',
    ].join('\n');
  }

  return {
    moduleCode: `export default async function (${params}) {\n${body}\n}\n`,
    functionCode: `(async function (${params}) {\n${body}\n})`,
    strippedSource: stripped,
    warnings,
  };
}
