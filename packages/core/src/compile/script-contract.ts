/**
 * Lightweight, synchronous AST contract extractor for Simple Script Nodes.
 *
 * Parses top-level JavaScript (or type-stripped TypeScript) using `acorn` —
 * no 10 MB TypeScript compiler needed — and lifts:
 *   - `input.slider("width", { min: 4, max: 32, default: 10 })`
 *   - `input.number(...)`, `input.text(...)`, `input.toggle(...)`, `input.choice(...)`
 *   - `input.block(...)`, `input.palette(...)`, `input.file(...)`, `input.username(...)`
 *   - `input.object(...)` (a whole section on one wire)
 *   - `input.build(...)`, `input.grid(...)`, `input.field(...)`, `input.image(...)`, `input.vec3(...)`, `input.any(...)`
 * plus top-level `return` shapes into the canonical `BlockContract` (`FlowType`).
 */

import * as acorn from 'acorn';
import { transform } from 'sucrase';
import type { BlockContract, FlowType } from '../types/flow-type.js';

export interface ExtractedScriptContract {
  contract: BlockContract;
  /** True when the script returns a single value (`return house`) rather than `{ a, b }`. */
  singleReturn: boolean;
  /** True when the script has at least one top-level `return` statement. */
  hasTopLevelReturn: boolean;
  warnings: string[];
}

const GENERATE_DECL_RE =
  /(^|[\s;}])(async\s+)?function\s+generate\s*\(|(^|[\s;}])(const|let|var)\s+generate\s*=/;

/** True when `source` uses the zero-boilerplate simple script style (no `generate` wrapper, no `export default`). */
export function isSimpleScriptSource(source: string): boolean {
  if (/^\s*export\s+default\b/m.test(source)) return false;
  return !GENERATE_DECL_RE.test(source);
}

function normalizeBlockDefault(name: unknown): string {
  const s = String(name ?? 'stone').trim();
  if (!s) return 'minecraft:stone';
  const bracket = s.indexOf('[');
  const head = bracket >= 0 ? s.slice(0, bracket) : s;
  return head.includes(':') ? s : `minecraft:${s}`;
}

/** Evaluate a literal AST node (`42`, `-5`, `'oak'`, `true`, `[1,2,3]`, `{ min: 4, max: 32 }`). */
function evalStaticLiteral(node: any): unknown {
  if (!node) return undefined;
  switch (node.type) {
    case 'Literal':
      return node.value;
    case 'UnaryExpression':
      if (node.operator === '-') {
        const v = evalStaticLiteral(node.argument);
        return typeof v === 'number' ? -v : undefined;
      }
      if (node.operator === '+') {
        const v = evalStaticLiteral(node.argument);
        return typeof v === 'number' ? +v : undefined;
      }
      if (node.operator === '!') {
        const v = evalStaticLiteral(node.argument);
        return typeof v === 'boolean' ? !v : undefined;
      }
      return undefined;
    case 'TemplateLiteral':
      if (node.expressions.length === 0 && node.quasis.length === 1) {
        return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
      }
      return undefined;
    case 'ArrayExpression': {
      const out: unknown[] = [];
      for (const el of node.elements) {
        const v = evalStaticLiteral(el);
        if (v !== undefined) out.push(v);
      }
      return out;
    }
    case 'ObjectExpression': {
      const obj: Record<string, unknown> = {};
      for (const prop of node.properties) {
        if (prop.type !== 'Property' || prop.computed) continue;
        const key =
          prop.key.type === 'Identifier'
            ? prop.key.name
            : prop.key.type === 'Literal'
              ? String(prop.key.value)
              : null;
        if (key === null) continue;
        const val = evalStaticLiteral(prop.value);
        if (val !== undefined) obj[key] = val;
      }
      return obj;
    }
    default:
      return undefined;
  }
}

function flowTypeFromInputCall(method: string, args: any[]): { name: string; type: FlowType } | null {
  if (args.length === 0) return null;
  const rawName = evalStaticLiteral(args[0]);
  if (typeof rawName !== 'string' || !rawName.trim()) return null;
  const name = rawName.trim();
  const arg1 = evalStaticLiteral(args[1]);
  const arg2 = evalStaticLiteral(args[2]);
  const opts = (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1)
    ? arg1
    : arg2 && typeof arg2 === 'object' && !Array.isArray(arg2)
      ? arg2
      : {}) as Record<string, unknown>;

  switch (method) {
    case 'slider':
      return {
        name,
        type: {
          kind: 'number',
          widget: 'slider',
          min: typeof opts.min === 'number' ? opts.min : 0,
          max: typeof opts.max === 'number' ? opts.max : 100,
          ...(typeof opts.step === 'number' ? { step: opts.step } : {}),
          default:
            typeof opts.default === 'number'
              ? opts.default
              : typeof arg1 === 'number'
                ? arg1
                : typeof opts.min === 'number'
                  ? opts.min
                  : 10,
        },
      };
    case 'number':
    case 'int':
    case 'float':
      return {
        name,
        type: {
          kind: 'number',
          widget: 'input',
          ...(typeof opts.min === 'number' ? { min: opts.min } : {}),
          ...(typeof opts.max === 'number' ? { max: opts.max } : {}),
          ...(typeof opts.step === 'number' ? { step: opts.step } : {}),
          default:
            typeof opts.default === 'number'
              ? opts.default
              : typeof arg1 === 'number'
                ? arg1
                : 0,
        },
      };
    case 'text':
    case 'string':
      return {
        name,
        type: {
          kind: 'string',
          default:
            typeof opts.default === 'string'
              ? opts.default
              : typeof arg1 === 'string'
                ? arg1
                : '',
          ...(opts.multiline ? { multiline: true } : {}),
          ...(opts.required ? { required: true } : {}),
        },
      };
    case 'toggle':
    case 'bool':
    case 'boolean':
      return {
        name,
        type: {
          kind: 'boolean',
          default:
            typeof opts.default === 'boolean'
              ? opts.default
              : typeof arg1 === 'boolean'
                ? arg1
                : false,
        },
      };
    case 'choice':
    case 'select':
    case 'enum': {
      const rawOpts = Array.isArray(arg1)
        ? arg1
        : Array.isArray(opts.options)
          ? opts.options
          : [];
      const options = rawOpts.filter(
        (v): v is string | number => typeof v === 'string' || typeof v === 'number'
      );
      const def =
        typeof arg2 === 'string' || typeof arg2 === 'number'
          ? arg2
          : typeof opts.default === 'string' || typeof opts.default === 'number'
            ? opts.default
            : options[0];
      return {
        name,
        type: {
          kind: 'enum',
          options: options.length > 0 ? options : ['default'],
          ...(def !== undefined ? { default: def } : {}),
        },
      };
    }
    case 'block':
      return {
        name,
        type: {
          kind: 'block',
          default: normalizeBlockDefault(
            typeof opts.default === 'string' ? opts.default : typeof arg1 === 'string' ? arg1 : 'stone'
          ),
        },
      };
    case 'object':
      // A whole section arriving on one wire. Its fields are known from the
      // section, not from the script, so the port accepts any object.
      return { name, type: { kind: 'object', fields: {} } };
    case 'palette':
      return {
        name,
        type: {
          kind: 'palette',
          ...(opts.default && typeof opts.default === 'object'
            ? { default: opts.default as any }
            : opts.preset
              ? { default: { preset: String(opts.preset), include: [], exclude: [], replace: {} } as any }
              : {}),
        },
      };
    case 'file':
      return {
        name,
        type: {
          kind: 'file',
          ...(Array.isArray(opts.accept) ? { accept: opts.accept.map(String) } : {}),
          ...(typeof opts.maxBytes === 'number' ? { maxBytes: opts.maxBytes } : {}),
        },
      };
    case 'username':
      return {
        name,
        type: {
          kind: 'username',
          default: typeof opts.default === 'string' ? opts.default : typeof arg1 === 'string' ? arg1 : '',
        },
      };
    case 'vec3': {
      const v = Array.isArray(arg1) ? arg1 : Array.isArray(opts.default) ? opts.default : [0, 0, 0];
      return {
        name,
        type: {
          kind: 'vec3',
          default: [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 0)],
        },
      };
    }
    case 'build':
    case 'schematic':
      return { name, type: { kind: 'schematic' } };
    case 'grid':
      return { name, type: { kind: 'native', className: 'Grid2D' } };
    case 'field':
      return { name, type: { kind: 'native', className: 'Field' } };
    case 'image':
      return { name, type: { kind: 'image' } };
    case 'any':
    default:
      return { name, type: { kind: 'unknown' } };
  }
}

/** Heuristic type inference for a returned expression using tracked local variable kinds. */
function inferExprType(node: any, varTypes: Map<string, FlowType>): FlowType {
  if (!node) return { kind: 'unknown' };
  if (node.type === 'Identifier') {
    return varTypes.get(node.name) ?? { kind: 'unknown' };
  }
  if (node.type === 'Literal') {
    if (typeof node.value === 'number') return { kind: 'number' };
    if (typeof node.value === 'string') return { kind: 'string' };
    if (typeof node.value === 'boolean') return { kind: 'boolean' };
  }
  if (node.type === 'AwaitExpression') {
    return inferExprType(node.argument, varTypes);
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    const obj = node.callee.object;
    const prop = node.callee.property?.type === 'Identifier' ? node.callee.property.name : '';
    const objName = obj?.type === 'Identifier' ? obj.name : '';

    if (
      (objName === 'Build' && prop === 'create') ||
      (objName === 'world' && prop === 'create') ||
      prop === 'toHeightmap' ||
      prop === 'toBiomes' ||
      prop === 'voxelize' ||
      prop === 'imageToSchematic' ||
      prop === 'bake' ||
      prop === 'pixelArt' ||
      prop === 'statue'
    ) {
      return { kind: 'schematic' };
    }
    if (objName === 'Grid' || ['normalize', 'clamp', 'scaleOffset', 'terrace', 'blur', 'erode'].includes(prop)) {
      const base = obj?.type === 'Identifier' ? varTypes.get(obj.name) : undefined;
      if (objName === 'Grid' || (base?.kind === 'native' && base.className === 'Grid2D')) {
        return { kind: 'native', className: 'Grid2D' };
      }
    }
    if (objName === 'Field') {
      return { kind: 'native', className: 'Field' };
    }
    if (objName === 'Sim' && prop === 'from') {
      return { kind: 'simulation' };
    }
    if (prop === 'blockCount' || prop === 'fillExpr' || prop === 'replace') {
      return { kind: 'number' };
    }
    if (prop === 'counts') {
      return { kind: 'list', of: { kind: 'unknown' } };
    }
    if (prop === 'get' || prop === 'slice' || prop === 'map' || prop === 'filter' || prop === 'preview') {
      return { kind: 'unknown' };
    }
    if (objName === 'input' && prop) {
      const parsed = flowTypeFromInputCall(prop, node.arguments ?? []);
      if (parsed) return parsed.type;
    }
    // Chained Build / Field / Grid methods (e.g. Build.create().box(...), Field.sphere(10).smoothUnion(...))
    const chained = inferExprType(obj, varTypes);
    if (chained.kind === 'schematic' || chained.kind === 'native') return chained;
  }
  if (node.type === 'ObjectExpression') {
    const fields: Record<string, FlowType> = {};
    for (const prop of node.properties ?? []) {
      if (prop.type !== 'Property' || prop.computed) continue;
      const key =
        prop.key.type === 'Identifier'
          ? prop.key.name
          : prop.key.type === 'Literal'
            ? String(prop.key.value)
            : null;
      if (key) fields[key] = inferExprType(prop.value, varTypes);
    }
    return { kind: 'object', fields };
  }
  if (node.type === 'NewExpression' && node.callee?.type === 'Identifier') {
    if (node.callee.name === 'Schematic' || node.callee.name === 'Build') return { kind: 'schematic' };
    if (node.callee.name === 'Image') return { kind: 'image' };
  }
  return { kind: 'unknown' };
}

function walkAst(node: any, visit: (n: any) => void): void {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'start' || key === 'end' || key === 'loc' || key === 'type') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) walkAst(item, visit);
    } else if (child && typeof child === 'object' && typeof child.type === 'string') {
      walkAst(child, visit);
    }
  }
}

/**
 * Extract a `BlockContract` from a zero-boilerplate simple script.
 * Wraps the script in an async function before parsing so top-level `return` and `await` are valid JS.
 */
export function extractScriptContract(source: string): ExtractedScriptContract {
  const warnings: string[] = [];
  let js = source;
  try {
    js = transform(source, { transforms: ['typescript'], disableESTransforms: true }).code;
  } catch (err) {
    throw new Error(`Syntax error: ${(err as Error).message}`);
  }

  // Wrap in an async function so top-level `return` and `await` parse cleanly in Acorn.
  const wrapped = `async function __script__() {\n${js}\n}`;
  let ast: any;
  try {
    ast = acorn.parse(wrapped, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (err) {
    throw new Error(`Syntax error: ${(err as Error).message}`);
  }

  const fnBody = ast.body[0]?.body;
  const inputs: Record<string, FlowType> = {};
  const varTypes = new Map<string, FlowType>();

  // 1. Collect all `input.<method>(name, ...)` calls anywhere in the script,
  //    plus top-level `const/let x = ...` inferred types for output typing.
  walkAst(fnBody, (node) => {
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.object?.type === 'Identifier' &&
      node.callee.object.name === 'input' &&
      node.callee.property?.type === 'Identifier'
    ) {
      const extracted = flowTypeFromInputCall(node.callee.property.name, node.arguments ?? []);
      if (extracted && !(extracted.name in inputs)) {
        inputs[extracted.name] = extracted.type;
      }
    }
  });

  for (const stmt of fnBody?.body ?? []) {
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.type === 'Identifier' && decl.init) {
          varTypes.set(decl.id.name, inferExprType(decl.init, varTypes));
        }
      }
    }
  }

  // 2. Inspect top-level return statements (do not descend into nested functions).
  const outputs: Record<string, FlowType> = {};
  let singleReturn = true;
  let sawReturn = false;

  const scanReturns = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      return; // ignore returns inside helper functions
    }
    if (node.type === 'ReturnStatement') {
      sawReturn = true;
      const arg = node.argument;
      if (arg?.type === 'ObjectExpression') {
        singleReturn = false;
        for (const prop of arg.properties) {
          if (prop.type !== 'Property' || prop.computed) continue;
          const key =
            prop.key.type === 'Identifier'
              ? prop.key.name
              : prop.key.type === 'Literal'
                ? String(prop.key.value)
                : null;
          if (!key) continue;
          if (!(key in outputs) || outputs[key].kind === 'unknown') {
            outputs[key] = inferExprType(prop.value, varTypes);
          }
        }
      } else if (arg) {
        const inferred = inferExprType(arg, varTypes);
        if (!('output' in outputs) || outputs.output.kind === 'unknown') {
          outputs.output = inferred;
        }
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'type') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) scanReturns(item);
      } else if (child && typeof child === 'object' && typeof child.type === 'string') {
        scanReturns(child);
      }
    }
  };

  for (const stmt of fnBody?.body ?? []) {
    scanReturns(stmt);
  }

  if (!sawReturn || Object.keys(outputs).length === 0) {
    outputs.output = { kind: 'unknown' };
    singleReturn = true;
  }

  return {
    contract: { inputs, outputs },
    singleReturn,
    hasTopLevelReturn: sawReturn,
    warnings,
  };
}
