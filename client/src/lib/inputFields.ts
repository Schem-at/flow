/**
 * Building the field an input node carries (`data.field`). Every place that
 * creates an input node goes through here, so names are always valid, unique
 * identifiers and a field is always complete from the start.
 */
import { FIELD_NAME_RE, isFieldNode, type FlowField, type FlowType } from '@flow/core';

/** What the palette offers: the kinds a new input node can start as. */
export type NewInputKind = 'number' | 'string' | 'boolean' | 'file';

const STARTERS: Record<NewInputKind, { name: string; label: string; type: FlowType }> = {
  number: { name: 'number', label: 'Number', type: { kind: 'number', default: 0 } },
  string: { name: 'text', label: 'Text', type: { kind: 'string', default: '' } },
  boolean: { name: 'toggle', label: 'Toggle', type: { kind: 'boolean', default: false } },
  file: { name: 'file', label: 'File', type: { kind: 'file' } },
};

/** Any text as an identifier: `Wall height (m)` → `Wall_height_m`. */
export function toFieldName(text: string, fallback = 'input'): string {
  const cleaned = String(text ?? '').trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const name = /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
  return FIELD_NAME_RE.test(name) ? name : fallback;
}

/** `base`, or `base_2`, `base_3`… when it is taken. */
export function uniqueFieldName(base: string, existingNames: Iterable<string>): string {
  const taken = new Set(existingNames);
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
  return name;
}

/** The names already used by the input nodes of a flow (constants included, so exposing one later cannot collide). */
export function fieldNamesIn(nodes: Array<{ id: string; type?: string; data?: Record<string, any> }>): string[] {
  return nodes.filter(isFieldNode).map((node) => node.data?.field?.name).filter((name): name is string => typeof name === 'string');
}

/**
 * A field of the given type. `name` is made a unique identifier; when that
 * changes it, the original text is kept as the label.
 */
export function fieldFromType(name: string, type: FlowType, existingNames: Iterable<string> = []): FlowField {
  const identifier = uniqueFieldName(toFieldName(name), existingNames);
  const label = name.trim();
  return { name: identifier, ...(label && label !== identifier && toFieldName(label) !== label ? { label } : {}), type };
}

/** A fresh field for a new input node from the palette: `number`, `number_2`… */
export function newInputField(kind: NewInputKind, existingNames: Iterable<string> = []): FlowField {
  const starter = STARTERS[kind];
  const name = uniqueFieldName(starter.name, existingNames);
  const suffix = name.slice(starter.name.length + 1);
  return { name, label: suffix ? `${starter.label} ${suffix}` : starter.label, type: { ...starter.type } };
}

/** The data of a new input node from the palette. */
export function newInputNodeData(kind: NewInputKind, nodes: Parameters<typeof fieldNamesIn>[0]): { field: FlowField } {
  return { field: newInputField(kind, fieldNamesIn(nodes)) };
}

/**
 * The data for a copy of an input node (duplicate, paste): the same field
 * under a name that is free in the flow, `height` → `height_2`.
 */
export function copiedInputData<T extends { field?: FlowField }>(data: T, existingNames: Iterable<string>): T {
  if (!data.field) return { ...data };
  return { ...data, field: { ...data.field, name: uniqueFieldName(data.field.name, existingNames) } };
}
