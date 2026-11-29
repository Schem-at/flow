/**
 * The canvas projection of sections: a derived card per input section, its
 * members parented to it, and nothing derived in what is stored.
 */
import { describe, it, expect } from 'vitest';
import type { FlowInterface } from '@flow/core';
import type { FlowNode } from '../store/flowStore';
import {
  SECTION_LAYOUT,
  SECTION_NODE_TYPE,
  expandSectionEdges,
  projectCanvas,
  resolveCanvasDelete,
  sectionSourceType,
  toStoredGraph,
  type SectionNodeData,
} from './sectionCanvas';

const input = (id: string, name: string, y: number, extra: Partial<FlowNode> = {}): FlowNode =>
  ({ id, type: 'input', position: { x: 40, y }, data: { field: { name, type: { kind: 'number', default: 1 } } }, ...extra });
const NODES: FlowNode[] = [input('h', 'height', 0), input('w', 'width', 300), input('s', 'seed', 600), { id: 'c', type: 'code', position: { x: 500, y: 0 }, data: { code: '' } }];
const IFACE = (section: Record<string, unknown> = {}): FlowInterface => ({
  version: 1,
  inputs: [{ field: 's' }, { section: { id: 'size', label: 'Size', items: [{ field: 'w' }, { field: 'h' }], ...section } }],
  outputs: [],
});

describe('projectCanvas', () => {
  it('is the stored nodes themselves when there is no section', () => {
    expect(projectCanvas(NODES, undefined)).toBe(NODES);
    expect(projectCanvas(NODES, { version: 1, inputs: [], outputs: [] })).toBe(NODES);
  });

  it('adds one card per input section, before its members, where the first member is stored', () => {
    const canvas = projectCanvas(NODES, IFACE());
    expect(canvas.map((n) => n.id)).toEqual(['size', 'h', 'w', 's', 'c']);
    const card = canvas[0];
    expect(card).toMatchObject({ id: 'size', type: SECTION_NODE_TYPE, position: { x: 40, y: 300 }, width: SECTION_LAYOUT.width });
    const { section, rows } = card.data as SectionNodeData;
    expect(section.label).toBe('Size');
    expect(rows.map((r) => r.id)).toEqual(['w', 'h']);
  });

  it('parents the members to the card as a vertical stack, and leaves other nodes alone', () => {
    const canvas = projectCanvas(NODES, IFACE());
    const [w, h] = ['w', 'h'].map((id) => canvas.find((n) => n.id === id)!);
    for (const member of [w, h]) expect(member).toMatchObject({ parentId: 'size', extent: 'parent', draggable: false });
    expect(w.position.x).toBe(h.position.x);
    expect(h.position.y).toBe(w.position.y + SECTION_LAYOUT.row + SECTION_LAYOUT.gap);
    expect(w.data).toBe(NODES[1].data);
    expect(canvas.find((n) => n.id === 's')).toBe(NODES[2]);
    expect(canvas.find((n) => n.id === 'c')).toBe(NODES[3]);
  });

  it('stacks by measured height and sizes the card to fit', () => {
    const nodes = NODES.map((n) => (n.id === 'w' ? { ...n, measured: { width: 300, height: 90 } } : n));
    const canvas = projectCanvas(nodes, IFACE({ description: 'In blocks.' }));
    const rows = (canvas[0].data as SectionNodeData).rows;
    expect(rows[1].y - rows[0].y).toBe(90 + SECTION_LAYOUT.gap);
    expect(canvas[0].height).toBe(rows[1].y + rows[1].height + SECTION_LAYOUT.padding);
    expect(rows[0].y).toBe(SECTION_LAYOUT.headerWithDescription + SECTION_LAYOUT.gap);
  });

  it('gives React Flow the same objects while nothing changed', () => {
    const first = projectCanvas(NODES, IFACE());
    const again = projectCanvas([...NODES], IFACE());
    again.forEach((node, index) => expect(node).toBe(first[index]));
    expect(projectCanvas(NODES, IFACE(), ['size'])[0]).toMatchObject({ selected: true });
    expect(projectCanvas(NODES, IFACE(), ['size'])[1]).toBe(first[1]);
  });

  it('never projects the stored positions away', () => {
    projectCanvas(NODES, IFACE());
    expect(NODES.map((n) => n.position.y)).toEqual([0, 300, 600, 0]);
    expect(NODES.some((n) => 'parentId' in n)).toBe(false);
  });
});

describe('toStoredGraph', () => {
  it('keeps id, type, position and data of the stored nodes, and plain edges', () => {
    const nodes = NODES.map((n) => ({ ...n, selected: true, measured: { width: 1, height: 1 } }));
    const stored = toStoredGraph({ nodes, edges: [{ id: 'e', source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'cfg', selected: true }], flowInterface: IFACE({ emitObject: true }) });
    expect(stored.nodes).toEqual(NODES.map(({ id, type, position, data }) => ({ id, type, position, data })));
    expect(stored.edges).toEqual([{ id: 'e', source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'cfg' }]);
    expect(stored.interface).toEqual(IFACE({ emitObject: true }));
    expect('interface' in toStoredGraph({ nodes, flowInterface: undefined })).toBe(false);
  });

  it('drops a derived card and un-parents its members even when handed the projection', () => {
    const stored = toStoredGraph({ nodes: projectCanvas(NODES, IFACE()) as FlowNode[], flowInterface: IFACE() });
    expect(stored.nodes.map((n) => n.id)).toEqual(['h', 'w', 's', 'c']);
    expect(JSON.stringify(stored.nodes)).not.toMatch(/parentId|extent|"section"/);
  });
});

describe('sections as sources', () => {
  const state = { nodes: NODES, edges: [{ id: 'e', source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'cfg' }], flowInterface: IFACE({ emitObject: true }) };

  it('types the object port from the member fields', () => {
    expect(sectionSourceType(state, 'size')).toEqual({ kind: 'object', fields: { width: { kind: 'number', default: 1 }, height: { kind: 'number', default: 1 } } });
    expect(sectionSourceType(state, 'size')).toBe(sectionSourceType(state, 'size'));
    expect(sectionSourceType(state, 'h')).toBeNull();
    expect(sectionSourceType(state, 'nope')).toBeNull();
  });

  it('a member is upstream of what the section feeds', () => {
    expect(expandSectionEdges(state).map((e) => [e.source, e.target])).toEqual([['w', 'c'], ['h', 'c']]);
  });
});

describe('resolveCanvasDelete', () => {
  const edge = { id: 'e', source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'cfg' };
  const state = { nodes: NODES, edges: [edge], flowInterface: IFACE({ emitObject: true }) };
  const canvas = () => projectCanvas(NODES, state.flowInterface, ['size']);

  it('a selected card is unmerged: its members and its wires stay', () => {
    // React Flow hands over the card, its children, and every edge touching them.
    const pending = { nodes: canvas().filter((n) => n.id !== 's' && n.id !== 'c'), edges: [edge] };
    expect(resolveCanvasDelete(pending, state)).toEqual({ nodes: [], edges: [], unmerge: ['size'] });
  });

  it('members selected with the card are deleted, and an emptied section takes its wires', () => {
    const selected = canvas().filter((n) => n.id !== 's' && n.id !== 'c').map((n) => ({ ...n, selected: true }));
    const resolved = resolveCanvasDelete({ nodes: selected, edges: [edge] }, state);
    expect(resolved.nodes.map((n) => n.id)).toEqual(['h', 'w']);
    expect(resolved.edges).toEqual([edge]);
    expect(resolved.unmerge).toEqual([]);
  });

  it('leaves an ordinary delete as it is', () => {
    const pending = { nodes: [NODES[3]], edges: [edge] };
    expect(resolveCanvasDelete(pending, state)).toEqual({ ...pending, unmerge: [] });
  });
});
