import { assetBytes } from './assets.js';
import { DEFAULT_PALETTE, validateValue, type FlowType } from '../types/flow-type.js';
import { fieldLabel, getFlowContract, isFieldVisible, type BlockCatalog, type Graph } from '../interface/index.js';

export interface ValidateInputsOptions {
  /** When given, block ids and palette presets are checked against Nucleation's block table. */
  catalog?: BlockCatalog;
}

/**
 * Check caller-supplied values against a flow's contract and return the full
 * set of inputs to run with. The editor, the browser player, the CLI and the
 * server all enforce the contract through this one function. The contract
 * functions stay synchronous: without a catalog only shapes are checked.
 */
export function validateInputs(flow: Graph, values: Record<string, unknown>, options: ValidateInputsOptions = {}): Record<string, unknown> {
  const contract = getFlowContract(flow);
  const result: Record<string, unknown> = { ...contract.defaults, ...values };
  for (const name of Object.keys(values)) {
    if (!contract.fields.some((f) => f.name === name)) {
      throw new Error(`Unknown input: ${name}. Available inputs: ${contract.fields.map((f) => f.name).join(', ') || '(none)'}`);
    }
  }
  const coerce = (type: FlowType, v: unknown): unknown => {
    if (type.kind === 'number' && typeof v === 'string' && v.trim()) return Number(v);
    if (type.kind === 'boolean' && [0, 1, '0', '1', 'true', 'false', 'on', 'off'].includes(v as any)) return [1, '1', 'true', 'on'].includes(v as any);
    return v;
  };
  // Normalize dependencies before evaluating conditions, independent of field order.
  for (const { name, type } of contract.fields) result[name] = coerce(type, result[name]);
  for (const { name, field, type, default: def } of contract.fields) {
    const label = fieldLabel(field);
    let value = result[name] ?? def;
    result[name] = value;
    if (!isFieldVisible(field, result)) continue;
    if (value == null || value === '') {
      if (field.required) throw new Error(`${label} is required.`);
      continue;
    }
    const invalid = validateValue(type, value);
    if (invalid) throw new Error(type.kind === 'number' ? `${label} is outside the allowed range.` : `${label}: ${invalid}.`);
    result[name] = value = validateFileValues(type, value, label);
    const blockProblem = options.catalog?.check(type, value);
    if (blockProblem) throw new Error(`${label}: ${blockProblem}.`);
    if (type.kind === 'palette') {
      const p = { ...DEFAULT_PALETTE, ...(value as object) };
      result[name] = p;
      // PHP's associative JSON decoding represents an empty object as [].
      if (Array.isArray(p.replace) && p.replace.length === 0) p.replace = {};
      const ids = (v: unknown) => Array.isArray(v) && v.length <= 10000 && v.every((id) => typeof id === 'string' && /^[\w:.[\]=,-]+$/.test(id));
      if (typeof p.preset !== 'string' || !ids(p.include ?? []) || !ids(p.exclude ?? []) || !p.replace || typeof p.replace !== 'object' || Array.isArray(p.replace) || !ids(Object.keys(p.replace)) || !ids(Object.values(p.replace))) {
        throw new Error(`${label}: invalid palette selection.`);
      }
      if (type.presets?.length && !type.presets.includes(p.preset)) throw new Error(`${label}: preset "${p.preset}" is not allowed here.`);
    }
  }
  return result;
}

/** Decode JSON-safe uploads at any depth before handing values to graph code. */
function validateFileValues(type: FlowType, value: any, label: string): unknown {
  if (type.kind === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, type.fields[key] ? validateFileValues(type.fields[key], item, `${label}.${key}`) : item]));
  if (type.kind === 'list') return value.map((item: unknown, i: number) => validateFileValues(type.of, item, `${label}[${i}]`));
  if (type.kind === 'file') {
    const bytes = assetBytes(value);
    if (type.maxBytes && bytes.byteLength > type.maxBytes) throw new Error(`${label} is too large.`);
    const file = value as any, filename = file.metadata?.name ?? file.name ?? '', ext = (filename.split('.').pop() || file.format || '').toLowerCase();
    if (ext && type.accept?.length && !type.accept.some((a) => (!a.includes('/') ? a.replace(/^\./, '').toLowerCase() === ext : a.endsWith('/*') ? String(file.metadata?.mimeType ?? '').startsWith(a.slice(0, -1)) : file.metadata?.mimeType === a))) throw new Error(`${label}: unsupported file format.`);
    return value && typeof value === 'object' && !(value instanceof Uint8Array) && !(value instanceof ArrayBuffer) ? { ...value, data: bytes } : value;
  }
  return value;
}
