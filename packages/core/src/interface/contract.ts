/**
 * The contract: what a flow asks for and gives back, resolved from its
 * fields and its interface. The tool form, the CLI and the API schema are
 * three renderings of this one value.
 */
import type { FlowType } from '../types/flow-type.js';
import { toolOutputPorts, type ToolOutputPort } from '../tools/outputs.js';
import { FIELD_NAME_RE, fieldDefault, fieldOf, type FlowField, type Graph, type GraphNode } from './field.js';
import { isSectionItem, normalizeInterface, type FlowSection } from './interface.js';

const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export interface ContractField {
  name: string;
  nodeId: string;
  node: GraphNode;
  field: FlowField;
  type: FlowType;
  default: unknown;
  /** Id of the section this field belongs to, if any. */
  section?: string;
}

export interface ResolvedSection extends Omit<FlowSection, 'items'> {
  fields: ContractField[];
}
export type ResolvedItem = { field: ContractField } | { section: ResolvedSection };

export interface ResolvedOutputSection extends Omit<FlowSection, 'items'> {
  outputs: ToolOutputPort[];
}
export type ResolvedOutputItem = { output: ToolOutputPort } | { section: ResolvedOutputSection };

export type JsonSchema = Record<string, any>;

export interface FlowContract {
  interface: { inputs: ResolvedItem[]; outputs: ResolvedOutputItem[] };
  /** Every exposed field, in interface order. */
  fields: ContractField[];
  defaults: Record<string, unknown>;
  outputs: ToolOutputPort[];
  schema: JsonSchema;
}

/** Native values remain identified explicitly; JSON transports can provide encoded assets. */
export function flowTypeInputSchema(type: FlowType): JsonSchema {
  switch (type.kind) {
    case 'number': return { type: type.integer ? 'integer' : 'number', ...(type.min != null ? { minimum: type.min } : {}), ...(type.max != null ? { maximum: type.max } : {}) };
    case 'boolean': return { type: 'boolean' };
    case 'string': return { type: 'string' };
    case 'username': return { type: 'string', pattern: '^[A-Za-z0-9_]{1,16}$' };
    case 'block': return { type: 'string', minLength: 1 };
    case 'enum': return { enum: type.options };
    case 'set': return { type: 'array', items: { type: 'string', enum: type.options } };
    case 'vec3': return { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
    case 'list': return { type: 'array', items: flowTypeInputSchema(type.of), ...(type.length != null ? { minItems: type.length, maxItems: type.length } : {}) };
    case 'object': return { type: 'object', properties: Object.fromEntries(Object.entries(type.fields).map(([key, value]) => [key, flowTypeInputSchema(value)])), required: Object.keys(type.fields) };
    case 'file': return { 'x-flow-type': 'file', 'x-accept': type.accept ?? [], ...(type.maxBytes ? { 'x-maxBytes': type.maxBytes } : {}) };
    case 'palette': return { type: 'object', 'x-flow-type': 'palette', properties: { preset: { type: 'string' }, include: { type: 'array', items: { type: 'string' } }, exclude: { type: 'array', items: { type: 'string' } }, replace: { type: 'object', additionalProperties: { type: 'string' } } } };
    case 'unknown': return {};
    default: return { 'x-flow-type': type.kind, ...(type.kind === 'native' ? { 'x-class': type.className } : {}) };
  }
}

const sectionMeta = (section: FlowSection) => {
  const { items: _items, ...meta } = section;
  return meta;
};

/**
 * Resolve a flow's contract. Constant inputs are not part of it. Throws when
 * a field name is not an identifier, is reserved, or is used twice.
 */
export function getFlowContract(flow: Graph): FlowContract {
  const iface = normalizeInterface(flow);
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const names = new Map<string, string>();
  const fields: ContractField[] = [];

  const resolve = (nodeId: string, section?: string): ContractField | null => {
    const node = byId.get(nodeId)!;
    if (node.data?.isConstant) return null;
    const field = fieldOf(node);
    if (!FIELD_NAME_RE.test(field.name)) {
      throw new Error(`Invalid input name "${field.name}" on node "${node.id}": names must be letters, digits and underscores, and not start with a digit.`);
    }
    if (RESERVED_NAMES.has(field.name)) throw new Error(`Reserved input name "${field.name}" on node "${node.id}".`);
    const other = names.get(field.name);
    if (other !== undefined) throw new Error(`Duplicate input name "${field.name}" on nodes "${other}" and "${node.id}". Input names must be unique.`);
    names.set(field.name, node.id);
    const resolved: ContractField = { name: field.name, nodeId: node.id, node, field, type: field.type, default: fieldDefault(field), ...(section ? { section } : {}) };
    fields.push(resolved);
    return resolved;
  };

  const inputs: ResolvedItem[] = [];
  for (const item of iface.inputs) {
    if (isSectionItem(item)) {
      const members = item.section.items.map((ref) => resolve(ref.field, item.section.id)).filter((f): f is ContractField => f !== null);
      if (members.length) inputs.push({ section: { ...sectionMeta(item.section), fields: members } });
    } else {
      const field = resolve(item.field);
      if (field) inputs.push({ field });
    }
  }

  const ports = toolOutputPorts(flow);
  const portByNode = new Map(ports.map((p) => [p.nodeId, p]));
  const outputs: ResolvedOutputItem[] = [];
  for (const item of iface.outputs) {
    if (isSectionItem(item)) {
      const members = item.section.items.map((ref) => portByNode.get(ref.field)).filter((p): p is ToolOutputPort => !!p);
      if (members.length) outputs.push({ section: { ...sectionMeta(item.section), outputs: members } });
    } else {
      const port = portByNode.get(item.field);
      if (port) outputs.push({ output: port });
    }
  }

  const properties: JsonSchema = Object.create(null);
  const required: string[] = [];
  const allOf: JsonSchema[] = [];
  for (const { name, field, type, default: def } of fields) {
    const annotations = { title: field.label || name, ...(field.description ? { description: field.description } : {}), ...(def != null ? { default: def } : {}) };
    const valueSchema = flowTypeInputSchema(type);
    // Optional empty fields are accepted by the runtime. Required fields cannot be blank.
    const constraints = field.required ? { allOf: [valueSchema, { not: { enum: [null, ''] } }] } : { anyOf: [valueSchema, { enum: [null, ''] }] };
    const when = field.when;
    properties[name] = { ...annotations, ...(!when ? constraints : {}) };
    if (!when) {
      if (field.required) required.push(name);
      continue;
    }
    if (!names.has(when.field)) throw new Error(`Unknown condition input "${when.field}" on input "${name}".`);
    const condition = { ...('not' in when ? { not: { const: when.not } } : {}), ...('is' in when ? { const: when.is } : {}) };
    allOf.push({ if: { properties: { [when.field]: condition }, required: [when.field] }, then: { properties: { [name]: constraints }, ...(field.required ? { required: [name] } : {}) } });
  }

  return {
    interface: { inputs, outputs },
    fields,
    defaults: Object.fromEntries(fields.map((f) => [f.name, f.default])),
    outputs: ports,
    schema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
      ...(allOf.length ? { allOf } : {}),
      'x-interface': {
        inputs: inputs.map((item) => ('section' in item ? { section: { ...sectionMetaResolved(item.section), fields: item.section.fields.map((f) => f.name) } } : { field: item.field.name })),
        outputs: outputs.map((item) => ('section' in item ? { section: { ...sectionMetaResolved(item.section), outputs: item.section.outputs.map((o) => o.name) } } : { output: item.output.name })),
      },
    },
  };
}

function sectionMetaResolved(section: ResolvedSection | ResolvedOutputSection) {
  const { fields: _f, outputs: _o, ...meta } = section as ResolvedSection & ResolvedOutputSection;
  return meta;
}
