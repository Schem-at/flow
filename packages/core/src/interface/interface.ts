/**
 * The interface: the structure a flow has.
 *
 * `flow.interface` is an ordered tree of sections and field references for a
 * flow's inputs and outputs. It holds node ids and presentation only; field
 * definitions stay on the input nodes, so there is nothing here to drift.
 *
 * Always read it through `normalizeInterface`.
 */
import type { FlowType } from '../types/flow-type.js';
import { fieldOf, isFieldNode, type Graph, type GraphNode } from './field.js';

export interface FieldRef {
  field: string;
}

export interface FlowSection {
  id: string;
  label: string;
  description?: string;
  /** Layout of the section's fields in a form. */
  columns?: 1 | 2 | 3;
  collapsed?: boolean;
  advanced?: boolean;
  /** Inputs only: the section is also a source carrying all its values as one object. */
  emitObject?: boolean;
  /** Outputs only: offer the section's outputs as one archive. */
  bundle?: 'zip';
  items: FieldRef[];
}

export type InterfaceItem = FieldRef | { section: FlowSection };

export interface FlowInterface {
  version: 1;
  inputs: InterfaceItem[];
  outputs: InterfaceItem[];
}

export type InterfaceKind = 'inputs' | 'outputs';

/** The handle id of a section's object port. */
export const SECTION_HANDLE = 'section';

export const isSectionItem = (item: InterfaceItem): item is { section: FlowSection } =>
  !!item && typeof item === 'object' && 'section' in item;

const isOutputNode = (node: GraphNode) => node.type === 'output';

function cleanSection(raw: any, items: FieldRef[], kind: InterfaceKind): FlowSection {
  const section: FlowSection = { id: String(raw.id), label: typeof raw.label === 'string' && raw.label ? raw.label : 'Group', items };
  if (typeof raw.description === 'string' && raw.description) section.description = raw.description;
  if (raw.columns === 1 || raw.columns === 2 || raw.columns === 3) section.columns = raw.columns;
  if (raw.collapsed === true) section.collapsed = true;
  if (raw.advanced === true) section.advanced = true;
  if (kind === 'inputs' && raw.emitObject === true) section.emitObject = true;
  if (kind === 'outputs' && raw.bundle === 'zip') section.bundle = 'zip';
  return section;
}

function normalizeItems(rawItems: unknown, eligible: GraphNode[], nodeIds: Set<string>, sectionIds: Set<string>, kind: InterfaceKind): InterfaceItem[] {
  const eligibleIds = new Set(eligible.map((n) => n.id));
  const seen = new Set<string>();
  const out: InterfaceItem[] = [];
  const take = (ref: any): FieldRef | null => {
    const id = ref && typeof ref === 'object' ? ref.field : undefined;
    if (typeof id !== 'string' || !eligibleIds.has(id) || seen.has(id)) return null;
    seen.add(id);
    return { field: id };
  };
  for (const item of Array.isArray(rawItems) ? rawItems : []) {
    if (item && typeof item === 'object' && 'section' in item) {
      const raw = (item as any).section;
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) continue;
      // A section id must be usable as an edge source, so it can never
      // collide with a node id or another section.
      if (nodeIds.has(raw.id) || sectionIds.has(raw.id)) continue;
      const items = (Array.isArray(raw.items) ? raw.items : []).map(take).filter((r: FieldRef | null): r is FieldRef => r !== null);
      if (!items.length) continue;
      sectionIds.add(raw.id);
      out.push({ section: cleanSection(raw, items, kind) });
    } else {
      const ref = take(item);
      if (ref) out.push(ref);
    }
  }
  for (const node of eligible) if (!seen.has(node.id)) out.push({ field: node.id });
  return out;
}

/**
 * The interface of a flow, made consistent with its nodes: references to
 * missing nodes are dropped, a node listed twice keeps its first place,
 * nodes not listed are appended in node order, and empty sections removed.
 * Never throws.
 */
export function normalizeInterface(flow: Graph): FlowInterface {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const raw = (flow?.interface && typeof flow.interface === 'object' ? flow.interface : {}) as Partial<FlowInterface>;
  const nodeIds = new Set(nodes.map((n) => n.id));
  const sectionIds = new Set<string>();
  return {
    version: 1,
    inputs: normalizeItems(raw.inputs, nodes.filter(isFieldNode), nodeIds, sectionIds, 'inputs'),
    outputs: normalizeItems(raw.outputs, nodes.filter(isOutputNode), nodeIds, sectionIds, 'outputs'),
  };
}

export function findSection(iface: FlowInterface, sectionId: string): { kind: InterfaceKind; section: FlowSection } | null {
  for (const kind of ['inputs', 'outputs'] as const) {
    for (const item of iface[kind]) if (isSectionItem(item) && item.section.id === sectionId) return { kind, section: item.section };
  }
  return null;
}

/** Input sections that are also object sources. */
export function objectSections(flow: Graph): FlowSection[] {
  return normalizeInterface(flow).inputs.filter(isSectionItem).map((i) => i.section).filter((s) => s.emitObject);
}

/** The id of the section a node belongs to, if any. */
export function sectionOf(iface: FlowInterface, nodeId: string): FlowSection | null {
  for (const kind of ['inputs', 'outputs'] as const) {
    for (const item of iface[kind]) if (isSectionItem(item) && item.section.items.some((r) => r.field === nodeId)) return item.section;
  }
  return null;
}

/** The type of a section's object port: an object of its member fields by name. */
export function sectionObjectType(flow: Graph, section: FlowSection): FlowType {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const fields: Record<string, FlowType> = {};
  for (const ref of section.items) {
    const node = byId.get(ref.field);
    if (!node) continue;
    const field = fieldOf(node);
    fields[field.name] = field.type;
  }
  return { kind: 'object', fields };
}

function nextSectionId(flow: Graph, iface: FlowInterface): string {
  const taken = new Set(flow.nodes.map((n) => n.id));
  for (const kind of ['inputs', 'outputs'] as const) for (const item of iface[kind]) if (isSectionItem(item)) taken.add(item.section.id);
  let n = 1;
  while (taken.has(`section_${n}`)) n++;
  return `section_${n}`;
}

function kindOfNodes(iface: FlowInterface, nodeIds: string[]): InterfaceKind {
  const inList = (kind: InterfaceKind, id: string) =>
    iface[kind].some((item) => (isSectionItem(item) ? item.section.items.some((r) => r.field === id) : item.field === id));
  const kinds = new Set(nodeIds.map((id) => (inList('inputs', id) ? 'inputs' : inList('outputs', id) ? 'outputs' : null)));
  if (kinds.has(null)) throw new Error('Only input nodes or output nodes can be merged into a group.');
  if (kinds.size !== 1) throw new Error('Inputs and outputs cannot be merged into the same group.');
  return [...kinds][0] as InterfaceKind;
}

function wiresFrom(flow: Graph, sectionId: string) {
  return (flow.edges ?? []).filter((e) => e.source === sectionId);
}

function describeWires(flow: Graph, sectionId: string): string {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  return wiresFrom(flow, sectionId)
    .map((e) => `${byId.get(e.target)?.data?.label || e.target}${e.targetHandle ? '.' + e.targetHandle : ''}`)
    .join(', ');
}

/** One item with the given fields removed; null when nothing of it is left. */
function stripItem(flow: Graph, item: InterfaceItem, ids: Set<string>): InterfaceItem | null {
  if (!isSectionItem(item)) return ids.has(item.field) ? null : item;
  const kept = item.section.items.filter((r) => !ids.has(r.field));
  if (kept.length === item.section.items.length) return item;
  if (kept.length) return { section: { ...item.section, items: kept } };
  if (wiresFrom(flow, item.section.id).length) {
    throw new Error(`Group "${item.section.label}" still has wires from its object port (to ${describeWires(flow, item.section.id)}). Remove them first.`);
  }
  return null;
}

/** Remove fields from wherever they sit, dropping a section they leave empty. */
function withoutFields(flow: Graph, items: InterfaceItem[], ids: Set<string>): InterfaceItem[] {
  return items.map((item) => stripItem(flow, item, ids)).filter((item): item is InterfaceItem => item !== null);
}

/**
 * Merge nodes into a new section, placed where the first of them was.
 * Only `flow.interface` changes: no node is created, moved or removed.
 */
export function mergeFields(flow: Graph, nodeIds: string[], label = 'Group'): FlowInterface {
  const iface = normalizeInterface(flow);
  const ids = [...new Set(nodeIds)];
  if (ids.length < 1) throw new Error('Select at least one input to group.');
  const kind = kindOfNodes(iface, ids);
  const wanted = new Set(ids);
  // Order the members as they currently appear, and remember where the first one was.
  const ordered: string[] = [];
  let insertAt = -1;
  iface[kind].forEach((item, index) => {
    const here = isSectionItem(item) ? item.section.items.map((r) => r.field) : [item.field];
    for (const id of here) if (wanted.has(id)) { ordered.push(id); if (insertAt < 0) insertAt = index; }
  });
  // The new section goes where the first member was: in its slot if that
  // was a single field, or right after the section it was pulled out of.
  const rest: InterfaceItem[] = [];
  let position = 0;
  iface[kind].forEach((item, index) => {
    const kept = stripItem(flow, item, wanted);
    if (kept) rest.push(kept);
    if (index === insertAt) position = rest.length;
  });
  const section: FlowSection = { id: nextSectionId(flow, iface), label, items: ordered.map((field) => ({ field })) };
  rest.splice(position, 0, { section });
  return { ...iface, [kind]: rest };
}

/**
 * Dissolve a section back into single items, in place. Refused while its
 * object port is wired, so connections are never dropped silently.
 */
export function unmergeSection(flow: Graph, sectionId: string): FlowInterface {
  const iface = normalizeInterface(flow);
  const found = findSection(iface, sectionId);
  if (!found) throw new Error(`There is no group "${sectionId}".`);
  const wires = wiresFrom(flow, sectionId);
  if (wires.length) {
    throw new Error(
      `Group "${found.section.label}" has ${wires.length} wire${wires.length === 1 ? '' : 's'} from its object port (to ${describeWires(flow, sectionId)}). Remove ${wires.length === 1 ? 'it' : 'them'} before unmerging.`,
    );
  }
  const items = iface[found.kind].flatMap((item) => (isSectionItem(item) && item.section.id === sectionId ? item.section.items : [item]));
  return { ...iface, [found.kind]: items };
}

/** Move a field to a position at the top level or inside a section. */
export function moveField(flow: Graph, nodeId: string, target: { section?: string; index: number }): FlowInterface {
  const iface = normalizeInterface(flow);
  const kind = kindOfNodes(iface, [nodeId]);
  if (target.section) {
    const dest = findSection(iface, target.section);
    if (!dest || dest.kind !== kind) throw new Error(`There is no group "${target.section}" to move into.`);
  }
  const items = withoutFields(flow, iface[kind], new Set([nodeId]));
  if (!target.section) {
    items.splice(Math.max(0, Math.min(target.index, items.length)), 0, { field: nodeId });
    return { ...iface, [kind]: items };
  }
  return {
    ...iface,
    [kind]: items.map((item) => {
      if (!isSectionItem(item) || item.section.id !== target.section) return item;
      const members = [...item.section.items];
      members.splice(Math.max(0, Math.min(target.index, members.length)), 0, { field: nodeId });
      return { section: { ...item.section, items: members } };
    }),
  };
}

/** Move a whole section to a new top-level position. */
export function moveSection(flow: Graph, sectionId: string, index: number): FlowInterface {
  const iface = normalizeInterface(flow);
  const found = findSection(iface, sectionId);
  if (!found) throw new Error(`There is no group "${sectionId}".`);
  const items = iface[found.kind].filter((item) => !(isSectionItem(item) && item.section.id === sectionId));
  items.splice(Math.max(0, Math.min(index, items.length)), 0, { section: found.section });
  return { ...iface, [found.kind]: items };
}

/** Change a section's label, description or presentation. */
export function updateSection(flow: Graph, sectionId: string, patch: Partial<Omit<FlowSection, 'id' | 'items'>>): FlowInterface {
  const iface = normalizeInterface(flow);
  const found = findSection(iface, sectionId);
  if (!found) throw new Error(`There is no group "${sectionId}".`);
  if (patch.emitObject === false && wiresFrom(flow, sectionId).length) {
    throw new Error(`Group "${found.section.label}" has wires from its object port (to ${describeWires(flow, sectionId)}). Remove them before turning the port off.`);
  }
  return {
    ...iface,
    [found.kind]: iface[found.kind].map((item) =>
      isSectionItem(item) && item.section.id === sectionId
        ? { section: cleanSection({ ...item.section, ...patch }, item.section.items, found.kind) }
        : item,
    ),
  };
}
