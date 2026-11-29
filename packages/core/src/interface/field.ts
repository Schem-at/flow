/**
 * The field: the single definition an input node carries.
 *
 * One input node is one field. Its name, label, description and type (with
 * default and constraints) live in `node.data.field` and nowhere else.
 */
import { defaultValueForType, type FlowType } from '../types/flow-type.js';

/** The only flow document format the editor and runtime read. */
export const FLOW_FORMAT = 3;

export const FIELD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const INPUT_NODE_TYPES: ReadonlySet<string> = new Set(['input', 'file_input']);

export interface GraphNode {
  id: string;
  type?: string;
  data?: Record<string, any>;
}
export interface GraphEdge {
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}
export interface Graph {
  nodes: GraphNode[];
  edges?: GraphEdge[];
  interface?: unknown;
}

export interface FieldCondition {
  field: string;
  is?: unknown;
  not?: unknown;
}

export interface FlowField {
  /** Contract key: the API and CLI name. */
  name: string;
  label?: string;
  description?: string;
  /** Carries the default and every constraint (min, max, step, options, accept…). */
  type: FlowType;
  required?: boolean;
  advanced?: boolean;
  width?: 'full' | 'half';
  /** Named custom widget, e.g. 'skin-overlay'. */
  widget?: string;
  when?: FieldCondition;
}

export function isFieldNode(node: GraphNode | undefined | null): boolean {
  return !!node && INPUT_NODE_TYPES.has(node.type ?? '');
}

/** The field an input node declares. Throws when the node has none. */
export function fieldOf(node: GraphNode): FlowField {
  const field = node.data?.field;
  if (!field || typeof field !== 'object' || typeof field.name !== 'string' || !field.type || typeof field.type.kind !== 'string') {
    throw new Error(
      `Input node "${node.id}" has no field definition (data.field). This flow is not in format ${FLOW_FORMAT}.`,
    );
  }
  return field as FlowField;
}

/** What a CLI run, an API call or a tool form starts from. */
export function fieldDefault(field: FlowField): unknown {
  return defaultValueForType(field.type);
}

/** The label to show for a field. */
export function fieldLabel(field: FlowField): string {
  return field.label || field.name;
}

export function isFieldVisible(field: Pick<FlowField, 'when'>, values: Record<string, unknown>): boolean {
  const when = field.when;
  if (!when?.field) return true;
  if ('not' in when && values[when.field] === when.not) return false;
  if ('is' in when && values[when.field] !== when.is) return false;
  return true;
}

/** Refuse any document that is not in the current format. */
export function assertFlowFormat(doc: unknown): void {
  const found = (doc as { format?: unknown } | null | undefined)?.format;
  if (found !== FLOW_FORMAT) {
    throw new Error(
      `Unsupported flow format: found ${found === undefined ? 'none' : JSON.stringify(found)}, expected ${FLOW_FORMAT}. Flows saved in an older format have to be ported.`,
    );
  }
}
