/**
 * Bridges the v2 BlockContract to the legacy IODefinition consumed by older
 * editor surfaces (port rendering fallbacks, module publishing, input-node
 * auto-creation). New code should use the contract directly.
 */

import type { BlockContract, FlowType, IODefinition, IOPort } from '@flow/core';
import { defaultValueForType } from '@flow/core';

export function flowTypeToLegacyPort(type: FlowType): IOPort {
  switch (type.kind) {
    case 'number':
      return {
        type: 'number',
        default: type.default,
        min: type.min,
        max: type.max,
        step: type.step,
      };
    case 'string':
      return { type: 'string', default: type.default };
    case 'boolean':
      return { type: 'boolean', default: type.default };
    case 'enum':
      return {
        type: 'string',
        options: type.options.map(String),
        default: type.default ?? type.options[0],
      };
    case 'block':
      return { type: 'string', default: type.default ?? 'minecraft:stone' };
    case 'vec3':
      return { type: 'array', default: type.default ?? defaultValueForType(type) };
    case 'list':
      return { type: 'array' };
    case 'schematic':
      return { type: 'schematic' };
    case 'image':
    case 'object':
    case 'palette': case 'username': case 'file': case 'set': case 'native': case 'animation': case 'simulation': case 'chart':
    case 'unknown':
      return { type: 'object' };
  }
}

/**
 * Human-readable TypeScript-ish name for a FlowType, for display only (the
 * legacy port `type` above is a coarse wiring kind: `schematic`/`array`/
 * `object`). Prefer the parser's `typeLabels`, which keep the author's own
 * spelling (alias names etc.); this is the fallback when no source is parsed.
 */
export function describeFlowType(type: FlowType): string {
  switch (type.kind) {
    case 'number':
      return type.widget === 'slider' ? 'Slider' : 'number';
    case 'string':
      return type.multiline ? 'Textarea' : 'string';
    case 'boolean':
      return 'boolean';
    case 'enum':
      return type.options.map((o) => (typeof o === 'string' ? `'${o}'` : String(o))).join(' | ');
    case 'set':
      return `MultiSelect<${type.options.map((o) => `'${o}'`).join(' | ')}>`;
    case 'block':
      return 'Block';
    case 'schematic':
      return 'Schematic';
    case 'image':
      return 'Image';
    case 'vec3':
      return 'Vec3';
    case 'list': {
      const inner = describeFlowType(type.of);
      return `${type.of.kind === 'enum' ? `(${inner})` : inner}[]`;
    }
    case 'object':
      return `{ ${Object.entries(type.fields)
        .map(([k, v]) => `${k}: ${describeFlowType(v)}`)
        .join('; ')} }`;
    case 'native':
      return `Nucleation.${type.className}`;
    case 'palette':
      return 'BlockPalette';
    case 'username':
      return 'MinecraftUsername';
    case 'file':
      return 'ToolFile';
    case 'animation':
      return 'BuildTimeline';
    case 'simulation':
      return 'SimulationView';
    case 'chart':
      return 'ChartData';
    case 'unknown':
      return 'unknown';
  }
}

export function contractToIO(contract: BlockContract): IODefinition {
  const map = (record: Record<string, FlowType>) =>
    Object.fromEntries(Object.entries(record).map(([k, t]) => [k, flowTypeToLegacyPort(t)]));
  return {
    inputs: map(contract.inputs),
    outputs: map(contract.outputs),
  } as IODefinition;
}

/** Best-effort inverse: legacy port → FlowType (widget info is lossy). */
export function legacyPortToFlowType(port: IOPort): FlowType {
  switch (port.type) {
    case 'number':
      return {
        kind: 'number',
        min: port.min,
        max: port.max,
        step: port.step,
        default: port.default as number | undefined,
        // A bounded number renders best as a slider; bare numbers stay plain.
        widget: port.min !== undefined && port.max !== undefined ? 'slider' : undefined,
      };
    case 'string':
      if (port.options?.length) {
        return { kind: 'enum', options: port.options, default: port.default as string | undefined };
      }
      return { kind: 'string', default: port.default as string | undefined };
    case 'boolean':
      return { kind: 'boolean', default: port.default as boolean | undefined };
    case 'schematic':
      return { kind: 'schematic' };
    case 'array':
      return { kind: 'list', of: { kind: 'unknown' } };
    default:
      return { kind: 'unknown' };
  }
}

/**
 * Legacy IODefinition → BlockContract, for module records published before
 * folded sources carried type declarations. Prefer parsing the code itself.
 */
export function ioToContract(io: IODefinition): BlockContract {
  const map = (record: Record<string, IOPort> | undefined) =>
    Object.fromEntries(
      Object.entries(record ?? {}).map(([k, p]) => [k, legacyPortToFlowType(p)])
    );
  return { inputs: map(io.inputs), outputs: map(io.outputs) };
}

/** Contract matching DEFAULT_BLOCK_SOURCE — new nodes get typed ports immediately. */
export const DEFAULT_BLOCK_CONTRACT: BlockContract = {
  inputs: {
    size: { kind: 'number', widget: 'slider', min: 1, max: 32, default: 8 },
    wall: { kind: 'block', default: 'minecraft:stone_bricks' },
  },
  outputs: {
    output: { kind: 'schematic' },
  },
};

/** Default source for a freshly added Script node — zero-boilerplate JS with inline sliders. */
export const DEFAULT_BLOCK_SOURCE = `const size = input.slider('size', { min: 1, max: 32, default: 8 });
const wall = input.block('wall', 'stone_bricks');

const build = Build.create('house');
build.box(0, 0, 0, size, 0, size, 'oak_planks');
build.walls(0, 1, 0, size, 4, size, wall);
return build;
`;
