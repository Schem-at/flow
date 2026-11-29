/**
 * Copy and paste on the canvas, sections included.
 *
 * A selected section card stands for the section plus its member nodes:
 * copying it copies the members, and pasting recreates the section around the
 * copies. A clip holds stored nodes only, never a derived card.
 */
import { addEdge, type Edge } from '@xyflow/react';
import {
  isFieldNode,
  isSectionItem,
  mergeFields,
  moveField,
  normalizeInterface,
  updateSection,
  type FlowInterface,
  type FlowSection,
} from '@flow/core';
import type { FlowNode } from '../store/flowStore';
import { copiedInputData, fieldNamesIn } from './inputFields';
import { graphOf, inputSections, stripProjection, type CanvasGraph } from './sectionCanvas';
import { uuid } from './uuid';

export interface FlowClip {
  nodes: FlowNode[];
  edges: Edge[];
  sections: FlowSection[];
}

/**
 * What is selected, as a clip: the selected nodes, the members of the selected
 * section cards, the wires among them, and those sections. `fallbackId` is
 * used when nothing is multi-selected (the single selected node or card).
 */
export function copySelection(state: CanvasGraph & { selectedSectionIds: string[] }, fallbackId?: string | null): FlowClip | null {
  const all = inputSections(state);
  const nodeIds = new Set(state.nodes.filter((n) => n.selected).map((n) => n.id));
  let sections = all.filter((s) => state.selectedSectionIds.includes(s.id));
  if (!nodeIds.size && !sections.length && fallbackId) {
    const section = all.find((s) => s.id === fallbackId);
    if (section) sections = [section]; else nodeIds.add(fallbackId);
  }
  for (const section of sections) for (const ref of section.items) nodeIds.add(ref.field);
  const nodes = state.nodes.filter((n) => nodeIds.has(n.id)).map(stripProjection);
  if (!nodes.length) return null;
  const sources = new Set([...nodeIds, ...sections.map((s) => s.id)]);
  const edges = (state.edges ?? []).filter((e) => sources.has(e.source) && nodeIds.has(e.target));
  return { nodes, edges, sections: JSON.parse(JSON.stringify(sections)) as FlowSection[] };
}

const sectionIds = (iface: FlowInterface) => iface.inputs.filter(isSectionItem).map((item) => item.section.id);

/**
 * A graph with a clip pasted into it. Every node is a new node; a pasted input
 * is a new field with a name that is free in the flow; a pasted section is a
 * new section around the new members, with the same label, presentation and
 * member order.
 */
export function pasteClip(clip: FlowClip, graph: CanvasGraph, offset = { x: 50, y: 50 }) {
  const idMap = new Map(clip.nodes.map((node) => [node.id, `${node.type}-${uuid().slice(0, 8)}`]));
  const names = fieldNamesIn(graph.nodes);
  const added: FlowNode[] = clip.nodes.map((node) => {
    const data = isFieldNode(node) ? copiedInputData(node.data, names) : { ...node.data };
    if (isFieldNode(node) && data.field) names.push(data.field.name);
    return { ...node, id: idMap.get(node.id)!, position: { x: node.position.x + offset.x, y: node.position.y + offset.y }, data, selected: true };
  });
  const nodes = [...graph.nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), ...added];

  let flowInterface = graph.flowInterface;
  const sectionMap = new Map<string, string>();
  const current = () => graphOf({ nodes, edges: graph.edges, flowInterface });
  for (const section of clip.sections) {
    const members = section.items.map((ref) => idMap.get(ref.field)).filter((id): id is string => !!id);
    if (!members.length) continue;
    const before = new Set(sectionIds(normalizeInterface(current())));
    flowInterface = mergeFields(current(), members, section.label);
    const id = sectionIds(flowInterface).find((candidate) => !before.has(candidate))!;
    // mergeFields orders members as the nodes are listed; put them back in the section's order.
    if (members.length > 1) members.forEach((member, index) => { flowInterface = moveField(current(), member, { section: id, index }); });
    const { id: _id, items: _items, label: _label, ...presentation } = section;
    flowInterface = updateSection(current(), id, presentation);
    sectionMap.set(section.id, id);
  }

  let edges = graph.edges ?? [];
  for (const edge of clip.edges) {
    const source = idMap.get(edge.source) ?? sectionMap.get(edge.source);
    const target = idMap.get(edge.target);
    if (!source || !target) continue;
    edges = addEdge({ source, target, sourceHandle: edge.sourceHandle ?? null, targetHandle: edge.targetHandle ?? null }, edges);
  }
  return { nodes, edges, flowInterface, nodeIds: added.map((n) => n.id), sectionIds: [...sectionMap.values()] };
}
