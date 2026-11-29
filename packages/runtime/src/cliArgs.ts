/**
 * Command-line arguments for flow-run, derived from a flow's contract.
 *
 * Every field of the flow becomes a real flag (`--height 20`), grouped in
 * `--help` the way the flow's interface groups it. Built-in options keep their
 * names; `-i name=value` always works and is never ambiguous.
 */
import type { ContractField, FlowContract, FlowType } from '@flow/core';

/** Flag names that always mean the built-in option, never a field. */
export const RESERVED_FLAGS: ReadonlySet<string> = new Set([
  'out', 'out-dir', 'output-key', 'format', 'to', 'input', 'input-file', 'json', 'trace', 'timeout',
  'inspect', 'pack', 'runtime', 'nucleation', 'help', 'zip',
]);

const VALUED: Record<string, string> = {
  '-i': 'input', '--input': 'input', '--input-file': 'input-file', '-o': 'out', '--out': 'out',
  '--output-key': 'output-key', '--out-dir': 'out-dir', '-f': 'format', '--format': 'format', '--to': 'format',
  '--pack': 'pack', '--timeout': 'timeout', '--nucleation': 'nucleation', '--runtime': 'runtime',
};
const SWITCHES: Record<string, string> = {
  '--inspect': 'inspect', '--trace': 'trace', '--json': 'json', '--zip': 'zip', '-h': 'help', '--help': 'help',
};

export interface CliOptions {
  out?: string;
  outputKey?: string;
  outDir?: string;
  format?: string;
  pack?: string;
  timeout?: number;
  nucleation?: string;
  inspect: boolean;
  trace: boolean;
  json: boolean;
  zip: boolean;
  help: boolean;
}

export interface ParsedCli {
  options: CliOptions;
  /** Field values by field name, already typed. */
  inputs: Record<string, unknown>;
  /** Field name → path of a file to load as its value. */
  inputFiles: Record<string, string>;
}

/** The flag spelling of a field name: `block_size` → `block-size`. */
export const flagName = (fieldName: string): string => fieldName.replace(/_/g, '-');

/**
 * The flow file is the first positional argument. Returns it with the
 * remaining arguments untouched, or null when there is none.
 */
export function splitFile(argv: string[]): { file: string | null; rest: string[] } {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg in VALUED) { i++; continue; }
    if (arg in SWITCHES) continue;
    if (arg === '-' || !arg.startsWith('-')) return { file: arg, rest: [...argv.slice(0, i), ...argv.slice(i + 1)] };
    if (arg.startsWith('--')) {
      throw new Error(`Put the flow file before its inputs: flow-run <file> ${arg} …`);
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return { file: null, rest: argv };
}

function parseScalar(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}

/** Turn the text given for a field into a value of the field's type. */
export function coerceValue(name: string, raw: string, type: FlowType | undefined): unknown {
  switch (type?.kind) {
    case 'string': case 'username': case 'block':
      return raw;
    case 'number': {
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(n)) throw new Error(`Input "${name}" expects a number, got "${raw}"`);
      return n;
    }
    case 'boolean':
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      throw new Error(`Input "${name}" expects true or false, got "${raw}"`);
    case 'enum': {
      const hit = type.options.find((o) => String(o) === raw);
      if (hit === undefined) throw new Error(`Input "${name}" expects one of: ${type.options.join(', ')}; got "${raw}"`);
      return hit;
    }
    case 'set':
      return raw === '' ? [] : raw.split(',').map((s) => s.trim());
    case 'vec3': {
      const parts = raw.replace(/^\[|\]$/g, '').split(',').map((s) => Number(s.trim()));
      if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) throw new Error(`Input "${name}" expects x,y,z numbers, got "${raw}"`);
      return parts;
    }
    case 'palette': {
      if (raw.trim().startsWith('{')) {
        try { return JSON.parse(raw); } catch { throw new Error(`Input "${name}" expects a preset name or a JSON palette, got "${raw}"`); }
      }
      return { preset: raw, include: [], exclude: [], replace: {} };
    }
    default:
      return parseScalar(raw);
  }
}

/** Parse everything after the flow file, now that the contract is known. */
export function parseCliArgs(argv: string[], contract: Pick<FlowContract, 'fields'>): ParsedCli {
  const options: CliOptions = { inspect: false, trace: false, json: false, zip: false, help: false };
  const inputs: Record<string, unknown> = {};
  const inputFiles: Record<string, string> = {};
  const byFlag = new Map<string, ContractField>();
  for (const f of contract.fields) {
    byFlag.set(f.name, f);
    byFlag.set(flagName(f.name), f);
  }
  const typeOf = (name: string) => contract.fields.find((f) => f.name === name)?.type;

  const setField = (field: ContractField, raw: string) => {
    if (raw.startsWith('@') && raw.length > 1) {
      inputFiles[field.name] = raw.slice(1);
      return;
    }
    const value = coerceValue(field.name, raw, field.type);
    if (field.type.kind === 'set' && Array.isArray(inputs[field.name])) {
      inputs[field.name] = [...(inputs[field.name] as unknown[]), ...(value as unknown[])];
    } else {
      inputs[field.name] = value;
    }
  };
  const setByName = (spec: string, flag: string, fileOnly: boolean) => {
    const eq = spec.indexOf('=');
    if (eq <= 0) throw new Error(`${flag} expects NAME=VALUE, got "${spec}"`);
    const name = spec.slice(0, eq), raw = spec.slice(eq + 1);
    if (fileOnly) { inputFiles[name] = raw; return; }
    if (raw.startsWith('@') && raw.length > 1) { inputFiles[name] = raw.slice(1); return; }
    const type = typeOf(name);
    const value = coerceValue(name, raw, type);
    inputs[name] = type?.kind === 'set' && Array.isArray(inputs[name]) ? [...(inputs[name] as unknown[]), ...(value as unknown[])] : value;
  };

  let fieldsOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--' && !fieldsOnly) { fieldsOnly = true; continue; }

    if (!fieldsOnly && arg in VALUED) {
      const value = next();
      switch (VALUED[arg]) {
        case 'input': setByName(value, arg, false); break;
        case 'input-file': setByName(value, arg, true); break;
        case 'out': options.out = value; break;
        case 'output-key': options.outputKey = value; break;
        case 'out-dir': options.outDir = value; break;
        case 'format': options.format = value; break;
        case 'pack': options.pack = value; break;
        case 'nucleation': options.nucleation = value; break;
        case 'runtime': break; // consumed by the nucleation wrapper; accepted here so it can be passed through
        case 'timeout': {
          const ms = Number(value);
          if (!Number.isFinite(ms) || ms <= 0) throw new Error('--timeout must be a positive number of milliseconds');
          options.timeout = ms;
          break;
        }
      }
      continue;
    }
    if (!fieldsOnly && arg in SWITCHES) {
      (options as unknown as Record<string, boolean>)[SWITCHES[arg]] = true;
      continue;
    }

    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=');
      const flag = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq < 0 ? undefined : arg.slice(eq + 1);
      const negated = flag.startsWith('no-') ? byFlag.get(flag.slice(3)) : undefined;
      const field = byFlag.get(flag);
      if (!field && negated?.type.kind === 'boolean' && inline === undefined) {
        inputs[negated.name] = false;
        continue;
      }
      if (!field) {
        const known = contract.fields.map((f) => `--${flagName(f.name)}`).join(', ') || '(this flow has no inputs)';
        throw new Error(`Unknown option: --${flag}. Inputs: ${known}`);
      }
      if (field.type.kind === 'boolean') {
        // A boolean flag is true on its own; an explicit value is also accepted.
        const peek = argv[i + 1];
        if (inline !== undefined) setField(field, inline);
        else if (peek === 'true' || peek === 'false') { i++; setField(field, peek); }
        else inputs[field.name] = true;
        continue;
      }
      setField(field, inline !== undefined ? inline : next());
      continue;
    }
    throw new Error(arg.startsWith('-') ? `Unknown option: ${arg}` : `Unexpected argument: ${arg}`);
  }
  return { options, inputs, inputFiles };
}

function placeholder(type: FlowType): string {
  switch (type.kind) {
    case 'number': {
      if (type.min != null && type.max != null) return `<${type.min}..${type.max}>`;
      if (type.min != null) return `<${type.min}..>`;
      if (type.max != null) return `<..${type.max}>`;
      return type.integer ? '<int>' : '<number>';
    }
    case 'boolean': return '';
    case 'string': return '<text>';
    case 'username': return '<username>';
    case 'block': return type.tag ? `<${type.tag} block>` : '<block>';
    case 'palette': return type.presets?.length ? `<${type.presets.join('|')}>` : '<preset>';
    case 'enum': return `<${type.options.join('|')}>`;
    case 'set': return `<${type.options.join(',')}>`;
    case 'vec3': return '<x,y,z>';
    case 'file': case 'image': case 'schematic': return '<@path>';
    default: return '<value>';
  }
}

function describeDefault(field: ContractField): string {
  const def = field.default;
  if (def == null || def === '' || field.type.kind === 'file' || field.type.kind === 'image' || field.type.kind === 'schematic') return '';
  if (field.type.kind === 'palette') return `(default ${(def as { preset?: string }).preset ?? 'solid'})`;
  if (Array.isArray(def)) return def.length ? `(default ${def.join(',')})` : '';
  if (typeof def === 'object') return '';
  return `(default ${field.type.kind === 'block' ? String(def).replace(/^minecraft:/, '') : String(def)})`;
}

const BUILTIN_HELP = `Options:
  -i, --input NAME=VALUE    Set an input by name (always works; @path loads a file)
      --input-file NAME=PATH
  -o, --out PATH            Write the flow's output to PATH ('-' for stdout)
      --output-key NAME     Which output -o writes when the flow has several
      --out-dir DIR         Write every output into DIR
      --zip                 With --out-dir, write bundled output groups as .zip files
  -f, --format FMT          schem|litematic|mcstructure|snapshot|png|mcfunction|json|txt|zip
      --inspect             Show inputs, outputs and nodes without running
      --pack OUT.flow       Pack a .json flow into a .flow bundle
      --trace               Include per-node timings in the --json summary
      --json                Print a machine-readable summary
      --timeout MS          Execution timeout (default 30000)
      --nucleation PATH     Path to a nucleation ESM entrypoint
  -h, --help                Show this help
      --                    Treat everything after it as inputs only`;

export const GENERIC_USAGE = `usage: flow-run <file.flow|file.json|-> [inputs] [options]

Run, inspect or pack a Flow graph. Each of the flow's inputs is a flag:
  flow-run tower.flow --height 20 --block stone_bricks -o tower.schem
  flow-run tower.flow --help      list this flow's inputs

${BUILTIN_HELP}
`;

/** The help text for one flow: its inputs as flags, grouped as its interface groups them. */
export function renderHelp(contract: Pick<FlowContract, 'interface'>, info: { file: string; name?: string; description?: string }): string {
  const lines: string[] = [];
  lines.push(`usage: flow-run ${info.file} [inputs] [options]`, '');
  if (info.name) lines.push(info.description ? `${info.name}: ${info.description}` : info.name, '');

  const row = (field: ContractField): [string, string] => {
    const flag = `--${flagName(field.name)}`;
    const reserved = RESERVED_FLAGS.has(flagName(field.name));
    const left = reserved ? `-i ${field.name}=${placeholder(field.type) || '<true|false>'}` : `${flag}${placeholder(field.type) ? ' ' + placeholder(field.type) : ''}`;
    const text = [
      field.field.label && field.field.label !== field.name ? field.field.label : '',
      field.field.description ?? '',
    ].filter(Boolean).join('. ');
    const notes = [
      describeDefault(field),
      // "required" only tells the caller something when there is no default to fall back on.
      field.field.required && !describeDefault(field) ? '(required)' : '',
      field.type.kind === 'boolean' && !reserved ? `(or --no-${flagName(field.name)})` : '',
      field.type.kind === 'set' && !reserved ? '(repeatable)' : '',
      reserved ? `(--${flagName(field.name)} is a built-in option)` : '',
    ].filter(Boolean).join(' ');
    return [left, [text, notes].filter(Boolean).join(' ')];
  };

  const blocks: Array<{ title: string; rows: Array<[string, string]> }> = [];
  let loose: Array<[string, string]> = [];
  const flush = () => { if (loose.length) { blocks.push({ title: blocks.length ? 'Other inputs' : 'Inputs', rows: loose }); loose = []; } };
  for (const item of contract.interface.inputs) {
    if ('section' in item) {
      flush();
      const s = item.section;
      const title = [s.label, s.advanced ? '(advanced)' : '', s.description ? ` ${s.description}` : ''].filter(Boolean).join(' ').replace('  ', ' ');
      blocks.push({ title, rows: s.fields.map(row) });
    } else {
      loose.push(row(item.field));
    }
  }
  flush();
  const width = Math.min(34, Math.max(0, ...blocks.flatMap((b) => b.rows.map(([left]) => left.length))));
  for (const block of blocks) {
    lines.push(`${block.title}:`);
    for (const [left, right] of block.rows) lines.push(`  ${left.padEnd(width)}  ${right}`.trimEnd());
    lines.push('');
  }
  if (!blocks.length) lines.push('This flow has no inputs.', '');
  lines.push(BUILTIN_HELP, '');
  return lines.join('\n');
}
