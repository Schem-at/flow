/**
 * Sections on the canvas.
 *
 * A section lives in `flow.interface` only: it is not a node and is never
 * stored as one. The canvas shows each input section as one card holding its
 * member input nodes, so this module is the boundary between the two shapes:
 *
 *  - `projectCanvas` turns stored nodes into what React Flow renders (a derived
 *    card per section, members parented to it and stacked inside);
 *  - `applyCanvasChanges` turns what React Flow reports back into changes to
 *    stored nodes (a dragged card moves its members; nothing derived is kept);
 *  - `toStoredGraph` is the one place that turns editor state into the stored
 *    document. Save, export, run, copy and group all read through it.
 */
import { applyNodeChanges, type Edge, type Node, type NodeChange } from '@xyflow/react';
import {
  findSection,
  isSectionItem,
  normalizeInterface,
  sectionObjectType,
  type FlowInterface,
  type FlowSection,
  type FlowType,
  type Graph,
  type NodeData,
} from '@flow/core';
import type { FlowNode } from '../store/flowStore';

/** The React Flow node type of the derived card. Never a stored node type. */
export const SECTION_NODE_TYPE = 'section';

/** Geometry of a section card, shared by the projection and the card component. */
export const SECTION_LAYOUT = {
  width: 348,
  padding: 8,
  /** Left strip of each row, on the card, holding the row's "remove" control. */
  gutter: 22,
  gap: 6,
  header: 44,
  headerWithDescription: 60,
  /** Height assumed for a member row until React Flow has measured it. */
  row: 46,
} as const;

/** Width of a member row inside a card. */
export const SECTION_ROW_WIDTH = SECTION_LAYOUT.width - SECTION_LAYOUT.padding * 2 - SECTION_LAYOUT.gutter;

export const sectionHeaderHeight = (section: Pick<FlowSection, 'description'>) =>
  section.description ? SECTION_LAYOUT.headerWithDescription : SECTION_LAYOUT.header;

export interface SectionRow { id: string; y: number; height: number }
export interface SectionNodeData extends Record<string, unknown> {
  section: FlowSection;
  rows: SectionRow[];
}

/** The part of the editor state a flow document is made of. */
export interface CanvasGraph {
  nodes: FlowNode[];
  edges?: Edge[];
  flowInterface: FlowInterface | undefined;
}

/** The editor state as the graph the core functions take. */
export const graphOf = (state: CanvasGraph): Graph => ({ nodes: state.nodes, edges: state.edges ?? [], interface: state.flowInterface });

/** The input sections of a flow, in interface order. */
export function inputSections(state: CanvasGraph): FlowSection[] {
  if (!state.flowInterface) return [];
  return normalizeInterface(graphOf(state)).inputs.filter(isSectionItem).map((item) => item.section);
}

/** The input section with this id, if there is one. */
export function inputSection(state: CanvasGraph, id: string | null | undefined): FlowSection | null {
  if (!id || !state.flowInterface) return null;
  const found = findSection(normalizeInterface(graphOf(state)), id);
  return found && found.kind === 'inputs' ? found.section : null;
}

/** Ids of every section written in an interface, read without normalizing. */
export function sectionIdsIn(flowInterface: FlowInterface | undefined): string[] {
  const raw = flowInterface as Partial<FlowInterface> | undefined;
  const items = [...(Array.isArray(raw?.inputs) ? raw.inputs : []), ...(Array.isArray(raw?.outputs) ? raw.outputs : [])];
  return items.filter(isSectionItem).map((item) => item.section?.id).filter((id): id is string => typeof id === 'string');
}

/**
 * The type a section's object port carries, when `sourceId` is a section:
 * an object of its member fields by name. Null for anything else.
 */
export function sectionSourceType(state: CanvasGraph, sourceId: string | null | undefined): FlowType | null {
  if (!sourceId || !state.flowInterface || state.nodes.some((n) => n.id === sourceId)) return null;
  const section = inputSection(state, sourceId);
  if (!section) return null;
  let type: FlowType;
  try { type = sectionObjectType(graphOf(state), section); } catch { return null; }
  // The same type is the same object, so a store selector can return it.
  const key = JSON.stringify(type);
  const cached = sourceTypeCache.get(sourceId);
  if (cached?.key === key) return cached.type;
  sourceTypeCache.set(sourceId, { key, type });
  return type;
}
const sourceTypeCache = new Map<string, { key: string; type: FlowType }>();

/**
 * Edges with every section source replaced by its member nodes, for walking
 * what is downstream of a node: a member's value reaches whatever the
 * section's object port is wired to.
 */
export function expandSectionEdges(state: CanvasGraph): Edge[] {
  const edges = state.edges ?? [];
  if (!state.flowInterface) return edges;
  const nodeIds = new Set(state.nodes.map((n) => n.id));
  if (edges.every((e) => nodeIds.has(e.source))) return edges;
  const members = new Map(inputSections(state).map((s) => [s.id, s.items.map((r) => r.field)]));
  return edges.flatMap((edge) => {
    const ids = members.get(edge.source);
    return ids ? ids.map((source) => ({ ...edge, id: `${edge.id}:${source}`, source })) : [edge];
  });
}

// ── projection ───────────────────────────────────────────────────────────────

const memberCache = new WeakMap<FlowNode, { key: string; node: Node }>();
const cardCache = new Map<string, { key: string; node: Node }>();

/**
 * The nodes React Flow renders: the stored nodes, plus one derived card per
 * input section with its members parented to it. Cards come first (React Flow
 * needs a parent before its children). A card sits where its first member is
 * stored; the other members are stacked under the header whatever their own
 * stored positions are. Objects are reused while nothing about them changed.
 */
export function projectCanvas(nodes: FlowNode[], flowInterface: FlowInterface | undefined, selectedSectionIds: readonly string[] = []): Node[] {
  const sections = inputSections({ nodes, flowInterface });
  if (!sections.length) return nodes;
  const L = SECTION_LAYOUT;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const projected = new Map<string, Node>();
  const cards: Node[] = [];
  for (const section of sections) {
    const members = section.items.map((ref) => byId.get(ref.field)).filter((n): n is FlowNode => !!n);
    if (!members.length) continue;
    let y = sectionHeaderHeight(section) + L.gap;
    const rows: SectionRow[] = [];
    for (const member of members) {
      const height = member.measured?.height ?? L.row;
      rows.push({ id: member.id, y, height });
      const key = `${section.id}:${y}`;
      const cached = memberCache.get(member);
      if (cached?.key === key) projected.set(member.id, cached.node);
      else {
        const node: Node = { ...member, parentId: section.id, extent: 'parent', draggable: false, position: { x: L.padding + L.gutter, y } };
        memberCache.set(member, { key, node });
        projected.set(member.id, node);
      }
      y += height + L.gap;
    }
    const height = y - L.gap + L.padding;
    const origin = members[0].position ?? { x: 0, y: 0 };
    const selected = selectedSectionIds.includes(section.id);
    const key = JSON.stringify([section, rows, origin.x, origin.y, selected]);
    const cached = cardCache.get(section.id);
    if (cached?.key === key) cards.push(cached.node);
    else {
      const data: SectionNodeData = { section, rows };
      const node: Node = {
        id: section.id,
        type: SECTION_NODE_TYPE,
        position: { x: origin.x, y: origin.y },
        width: L.width,
        height,
        // The card's size is computed, not measured: keeping `measured` on the
        // derived object lets React Flow keep the handle bounds it found.
        measured: { width: L.width, height },
        data,
        selected,
      };
      cardCache.set(section.id, { key, node });
      cards.push(node);
    }
  }
  for (const id of cardCache.keys()) if (!cards.some((c) => c.id === id)) cardCache.delete(id);
  return [...cards, ...nodes.map((n) => projected.get(n.id) ?? n)];
}

/** A node without the fields the projection adds. */
export function stripProjection<N extends Node>(node: N): N {
  if (node.parentId === undefined && node.extent === undefined) return node;
  const { parentId: _parentId, extent: _extent, draggable: _draggable, ...rest } = node;
  return rest as N;
}

/**
 * Apply what React Flow reports about the projected nodes to the stored
 * nodes. A card is derived, so of its changes only two mean anything:
 * selection (kept beside the nodes) and position (moves its members' stored
 * positions together). A member's position is laid out by its card and is
 * never taken from React Flow. Deleting a card is not handled here: the
 * editor turns it into an unmerge before React Flow removes anything.
 */
export function applyCanvasChanges(
  changes: NodeChange<FlowNode>[],
  state: CanvasGraph & { selectedSectionIds: string[] },
): { nodes: FlowNode[]; selectedSectionIds: string[]; applied: NodeChange<FlowNode>[] } {
  const sections = inputSections(state);
  if (!sections.length) {
    const applied = changes.filter((c) => !(c.type === 'add' && c.item.type === SECTION_NODE_TYPE));
    return {
      nodes: applied.length ? applyNodeChanges(applied, state.nodes) : state.nodes,
      selectedSectionIds: state.selectedSectionIds.length ? [] : state.selectedSectionIds,
      applied,
    };
  }
  const sectionById = new Map(sections.map((s) => [s.id, s]));
  const memberIds = new Set(sections.flatMap((s) => s.items.map((r) => r.field)));
  const stored = new Map(state.nodes.map((n) => [n.id, n]));
  const selected = new Set(state.selectedSectionIds.filter((id) => sectionById.has(id)));
  let selectionChanged = selected.size !== state.selectedSectionIds.length;
  const moves = new Map<string, { dx: number; dy: number }>();
  const applied: NodeChange<FlowNode>[] = [];

  for (const change of changes) {
    if (change.type === 'add') {
      if (change.item.type !== SECTION_NODE_TYPE) applied.push({ ...change, item: stripProjection(change.item) });
      continue;
    }
    const section = sectionById.get(change.id);
    if (section) {
      if (change.type === 'select') {
        if (change.selected !== selected.has(change.id)) selectionChanged = true;
        if (change.selected) selected.add(change.id); else selected.delete(change.id);
      } else if (change.type === 'position' && change.position) {
        const origin = stored.get(section.items[0]?.field)?.position ?? { x: 0, y: 0 };
        const delta = { dx: change.position.x - origin.x, dy: change.position.y - origin.y };
        for (const ref of section.items) moves.set(ref.field, delta);
      }
      continue;
    }
    if (change.type === 'replace') {
      const item = stripProjection(change.item);
      const position = memberIds.has(change.id) ? stored.get(change.id)?.position ?? item.position : item.position;
      if (item.type !== SECTION_NODE_TYPE) applied.push({ ...change, item: { ...item, position } });
      continue;
    }
    if (change.type === 'position' && memberIds.has(change.id)) continue;
    applied.push(change);
  }

  let nodes = applied.length ? applyNodeChanges(applied, state.nodes) : state.nodes;
  if (moves.size) {
    nodes = nodes.map((node) => {
      const move = moves.get(node.id);
      return move && (move.dx || move.dy) ? { ...node, position: { x: node.position.x + move.dx, y: node.position.y + move.dy } } : node;
    });
  }
  return { nodes, selectedSectionIds: selectionChanged ? [...selected] : state.selectedSectionIds, applied };
}

/**
 * What a delete on the canvas really removes. React Flow hands over the
 * selected nodes, the children of a selected parent, and every edge touching
 * them. A selected card is unmerged instead of deleted, so its members stay
 * unless they were selected themselves, and so do the wires of what stays.
 */
export function resolveCanvasDelete<N extends Node, E extends Edge>(
  pending: { nodes: N[]; edges: E[] },
  state: CanvasGraph,
): { nodes: N[]; edges: E[]; unmerge: string[] } {
  const cards = new Set(pending.nodes.filter((n) => n.type === SECTION_NODE_TYPE).map((n) => n.id));
  if (!cards.size) return { ...pending, unmerge: [] };
  const nodes = pending.nodes.filter((n) => !cards.has(n.id) && (!n.parentId || !cards.has(n.parentId) || n.selected));
  const going = new Set(nodes.map((n) => n.id));
  // A section emptied by this delete goes with its members, and so do its wires.
  const emptied = new Set(inputSections(state).filter((s) => s.items.every((r) => going.has(r.field))).map((s) => s.id));
  const edges = pending.edges.filter((e) => e.selected || going.has(e.source) || going.has(e.target) || emptied.has(e.source));
  return { nodes, edges, unmerge: [...cards].filter((id) => !emptied.has(id)) };
}

// ── stored document ──────────────────────────────────────────────────────────

export interface StoredGraph {
  nodes: NodeData[];
  edges: Array<{ id: string; source: string; target: string; sourceHandle?: string; targetHandle?: string }>;
  interface?: FlowInterface;
}

/**
 * The stored nodes of a list of editor or canvas nodes: `id`, `type`,
 * `position` and `data`, nothing React Flow added. A derived section card is
 * dropped, and a node that was projected into one gets its absolute position
 * back, so nothing derived can reach a saved, exported or compiled flow.
 */
export function toStoredNodes(nodes: readonly Node[]): NodeData[] {
  const cards = new Map(nodes.filter((n) => n.type === SECTION_NODE_TYPE).map((n) => [n.id, n]));
  return nodes
    .filter((node) => node.type !== SECTION_NODE_TYPE)
    .map((node) => {
      const card = node.parentId ? cards.get(node.parentId) : undefined;
      const position = card ? { x: card.position.x + node.position.x, y: card.position.y + node.position.y } : node.position;
      return { id: node.id, type: node.type as NodeData['type'], position, data: node.data as NodeData['data'] };
    });
}

/**
 * THE conversion from editor state to the stored document: stored nodes,
 * plain edges, and the interface made consistent with the nodes. A flow that
 * never had an interface stays without one.
 */
export function toStoredGraph(state: CanvasGraph): StoredGraph {
  const nodes = toStoredNodes(state.nodes);
  const edges = (state.edges ?? []).map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle ?? undefined,
    targetHandle: edge.targetHandle ?? undefined,
  }));
  return {
    nodes,
    edges,
    ...(state.flowInterface ? { interface: normalizeInterface({ nodes, edges, interface: state.flowInterface }) } : {}),
  };
}
