/**
 * Sections in the editor store: they are edits of `flow.interface`, undoable,
 * refused with the core's message when they would drop a wire, and never a
 * stored node.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FLOW_FORMAT, isSectionItem, type FlowData, type FlowInterface } from '@flow/core';
import { useFlowStore } from './flowStore';
import { projectCanvas, toStoredNodes, SECTION_NODE_TYPE } from '../lib/sectionCanvas';
import { copySelection } from '../lib/flowClipboard';
import type { ToastDetail } from '../lib/toast';

const num = (name: string, def = 1) => ({ name, type: { kind: 'number' as const, default: def } });
const CONTRACT = { inputs: { cfg: { kind: 'object', fields: {} }, n: { kind: 'number' } }, outputs: {} };
const WIRE = { id: 'e1', source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'cfg' };
const doc = (extra: Partial<FlowData> = {}): FlowData => ({
  format: FLOW_FORMAT,
  id: 'f1',
  name: 'Tower',
  version: '1.0.0',
  createdAt: 0,
  nodes: [
    { id: 'h', type: 'input', position: { x: 0, y: 0 }, data: { field: num('height', 8) } },
    { id: 'w', type: 'input', position: { x: 0, y: 100 }, data: { field: num('width', 4) } },
    { id: 's', type: 'input', position: { x: 0, y: 200 }, data: { field: num('seed', 7) } },
    { id: 'c', type: 'code', position: { x: 400, y: 0 }, data: { label: 'Build', code: '', contract: CONTRACT } },
  ] as FlowData['nodes'],
  edges: [],
  ...extra,
});
const sized = (section: Record<string, unknown> = {}): FlowInterface => ({
  version: 1,
  inputs: [{ field: 's' }, { section: { id: 'size', label: 'Size', items: [{ field: 'w' }, { field: 'h' }], ...section } }],
  outputs: [],
});

const store = () => useFlowStore.getState();
const load = (extra: Partial<FlowData> = {}) => store().loadFlow(doc(extra));
const inputs = () => store().exportFlow().interface?.inputs;
const snapshot = () => JSON.stringify({ nodes: store().nodes, edges: store().edges, flowInterface: store().flowInterface, history: store().history.length });

let toasts: ToastDetail[] = [];
const onToast = (e: Event) => { toasts.push((e as CustomEvent<ToastDetail>).detail); };

describe('flowStore: sections', () => {
  beforeEach(() => {
    store().clearFlow();
    toasts = [];
    window.addEventListener('flow:toast', onToast);
  });
  afterEach(() => window.removeEventListener('flow:toast', onToast));

  it('merge creates a section and leaves the stored nodes untouched', () => {
    load();
    const nodesBefore = JSON.parse(JSON.stringify(store().nodes));
    const storedBefore = JSON.parse(JSON.stringify(store().exportFlow().nodes));

    const id = store().mergeIntoSection(['h', 'w'], 'Size');

    expect(id).toBe('section_1');
    expect(store().flowInterface!.inputs).toEqual([{ section: { id: 'section_1', label: 'Size', items: [{ field: 'h' }, { field: 'w' }] } }, { field: 's' }]);
    expect(JSON.parse(JSON.stringify(store().nodes))).toEqual(nodesBefore);
    expect(store().exportFlow().nodes).toEqual(storedBefore);
    // The new card is what is selected.
    expect(store().selectedSectionIds).toEqual(['section_1']);
    expect(toasts).toEqual([]);
  });

  it('a merge the core refuses changes nothing and says why', () => {
    load();
    const before = snapshot();
    expect(store().mergeIntoSection(['h', 'c'])).toBeNull();
    expect(snapshot()).toBe(before);
    expect(toasts).toEqual([{ message: 'Only input nodes or output nodes can be merged into a group.', type: 'error' }]);
  });

  it('unmerge puts the fields back in place, in order', () => {
    load({ interface: sized() });
    expect(store().unmergeSection('size')).toBe(true);
    expect(inputs()).toEqual([{ field: 's' }, { field: 'w' }, { field: 'h' }]);
  });

  it('unmerge is refused while the object port is wired: nothing changes and the message is shown', () => {
    load({ interface: sized({ emitObject: true }), edges: [WIRE] });
    const before = snapshot();

    expect(store().unmergeSection('size')).toBe(false);

    expect(snapshot()).toBe(before);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].message).toMatch(/Group "Size" has 1 wire from its object port \(to Build\.cfg\)/);
    // Deleting the card is the same request, refused the same way.
    store().deleteNode('size');
    expect(snapshot()).toBe(before);
    expect(toasts).toHaveLength(2);
  });

  it('turning the object port off while wired is refused', () => {
    load({ interface: sized({ emitObject: true }), edges: [WIRE] });
    expect(store().updateInterfaceSection('size', { emitObject: false })).toBe(false);
    expect(toasts[0].message).toMatch(/Remove them before turning the port off/);
    expect((inputs()![1] as any).section.emitObject).toBe(true);
  });

  it('deleting a section card unmerges it and keeps the nodes', () => {
    load({ interface: sized() });
    store().deleteNode('size');
    expect(store().nodes.map((n) => n.id)).toEqual(['h', 'w', 's', 'c']);
    expect(inputs()).toEqual([{ field: 's' }, { field: 'w' }, { field: 'h' }]);
  });

  it('removing the last member deletes the wires from the section', () => {
    load({ interface: sized({ emitObject: true }), edges: [WIRE, { id: 'e2', source: 's', sourceHandle: 'output', target: 'c', targetHandle: 'n' }] });

    store().deleteNode('w');
    expect(store().edges.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect((inputs()![1] as any).section.items).toEqual([{ field: 'h' }]);

    // The same through React Flow's own delete.
    store().onNodesChange([{ type: 'remove', id: 'h' }]);
    expect(store().edges.map((e) => e.id)).toEqual(['e2']);
    expect(inputs()).toEqual([{ field: 's' }]);
    expect(store().exportFlow().edges.some((e) => e.source === 'size')).toBe(false);
  });

  it('removeFromSection moves the field to the top level right after its section', () => {
    load({ interface: sized() });
    expect(store().removeFromSection('w')).toBe(true);
    expect(inputs()).toEqual([{ field: 's' }, { section: { id: 'size', label: 'Size', items: [{ field: 'h' }] } }, { field: 'w' }]);
    // The last member leaves in the section's place.
    expect(store().removeFromSection('h')).toBe(true);
    expect(inputs()).toEqual([{ field: 's' }, { field: 'h' }, { field: 'w' }]);
  });

  it('move and update edit the interface', () => {
    load({ interface: sized() });
    store().moveInterfaceSection('size', 0);
    store().moveInterfaceField('s', { section: 'size', index: 1 });
    store().updateInterfaceSection('size', { label: 'Dimensions', columns: 3, collapsed: true });
    expect(inputs()).toEqual([{ section: { id: 'size', label: 'Dimensions', columns: 3, collapsed: true, items: [{ field: 'w' }, { field: 's' }, { field: 'h' }] } }]);
  });

  it('undo and redo go across a merge, and across deleting a member', () => {
    load();
    store().mergeIntoSection(['h', 'w'], 'Size');
    const merged = JSON.parse(JSON.stringify(store().flowInterface));

    store().undo();
    expect(store().flowInterface).toBeUndefined();
    expect(inputs()).toBeUndefined();
    store().redo();
    expect(store().flowInterface).toEqual(merged);

    store().deleteNode('h');
    expect((inputs()![0] as any).section.items).toEqual([{ field: 'w' }]);
    store().undo();
    expect(store().nodes.map((n) => n.id)).toContain('h');
    expect(store().flowInterface).toEqual(merged);
  });

  it('nothing derived reaches the stored document', () => {
    load({ interface: sized({ emitObject: true }), edges: [WIRE] });
    // What React Flow is given has a card and parented members…
    const canvas = projectCanvas(store().nodes, store().flowInterface, []);
    expect(canvas.map((n) => n.type)).toContain(SECTION_NODE_TYPE);
    expect(canvas.filter((n) => n.parentId).map((n) => n.id).sort()).toEqual(['h', 'w']);
    // …and what React Flow reports back about them is mapped onto stored nodes.
    store().onNodesChange([
      { type: 'select', id: 'size', selected: true },
      { type: 'dimensions', id: 'size', dimensions: { width: 348, height: 160 } },
      { type: 'dimensions', id: 'w', dimensions: { width: 300, height: 40 } },
      { type: 'position', id: 'w', position: { x: 30, y: 50 } },
      { type: 'replace', id: 'h', item: canvas.find((n) => n.id === 'h') as any },
      { type: 'add', item: canvas.find((n) => n.id === 'size') as any },
    ]);

    for (const nodes of [store().nodes, store().exportFlow().nodes, toStoredNodes(projectCanvas(store().nodes, store().flowInterface, ['size']))]) {
      expect(nodes.map((n) => n.id)).toEqual(['h', 'w', 's', 'c']);
      expect(nodes.some((n) => n.type === SECTION_NODE_TYPE)).toBe(false);
      expect(nodes.some((n) => 'parentId' in n || 'extent' in n)).toBe(false);
    }
    // Stored positions are the nodes' own, not their place inside the card.
    expect(store().exportFlow().nodes.map((n) => n.position)).toEqual([{ x: 0, y: 0 }, { x: 0, y: 100 }, { x: 0, y: 200 }, { x: 400, y: 0 }]);
    expect(Object.keys(store().exportFlow().nodes[0]).sort()).toEqual(['data', 'id', 'position', 'type']);
    expect(store().selectedSectionIds).toEqual(['size']);
  });

  it('dragging a card moves the stored positions of its members together', () => {
    load({ interface: sized() });
    // The card sits where its first member (w) is stored.
    store().onNodesChange([{ type: 'position', id: 'size', position: { x: 16, y: 132 }, dragging: true }]);
    const at = (id: string) => store().nodes.find((n) => n.id === id)!.position;
    expect(at('w')).toEqual({ x: 16, y: 132 });
    expect(at('h')).toEqual({ x: 16, y: 32 });
    expect(at('s')).toEqual({ x: 0, y: 200 });
  });

  it('an edge from a section survives exportFlow -> loadFlow', () => {
    load({ interface: sized({ emitObject: true }), edges: [WIRE] });
    const saved = JSON.parse(JSON.stringify(store().exportFlow())) as FlowData;
    expect(saved.edges).toEqual([WIRE]);

    store().clearFlow();
    store().loadFlow(saved);
    expect(store().edges).toEqual([WIRE]);
    expect(store().exportFlow().edges).toEqual([WIRE]);
    expect(store().exportFlow().interface).toEqual(sized({ emitObject: true }));
  });

  it('copy and paste of a section makes new member nodes, with new field names, in a new section', () => {
    load({ interface: sized({ emitObject: true, columns: 2 }), edges: [WIRE] });
    store().onNodesChange([{ type: 'select', id: 'size', selected: true }]);

    const clip = copySelection(store())!;
    expect(clip.nodes.map((n) => n.id)).toEqual(['h', 'w']);
    expect(clip.nodes.some((n) => n.type === SECTION_NODE_TYPE)).toBe(false);
    expect(clip.sections.map((s) => s.id)).toEqual(['size']);
    store().pasteClip(clip);

    const nodes = store().nodes;
    expect(nodes).toHaveLength(6);
    expect(nodes.some((n) => n.type === SECTION_NODE_TYPE)).toBe(false);
    const added = nodes.slice(4);
    expect(added.map((n) => n.data.field!.name)).toEqual(['height_2', 'width_2']);
    expect(new Set(nodes.map((n) => n.id)).size).toBe(6);

    const sections = inputs()!.filter(isSectionItem).map((item) => item.section);
    expect(sections).toHaveLength(2);
    const [original, copy] = sections;
    expect(original).toEqual(sized({ emitObject: true, columns: 2 }).inputs[1] && (sized({ emitObject: true, columns: 2 }).inputs[1] as any).section);
    expect(copy.id).not.toBe('size');
    expect(copy).toMatchObject({ label: 'Size', emitObject: true, columns: 2 });
    // The copies, in the section's own order (width, then height).
    const byId = new Map(added.map((n) => [n.id, n.data.field!.name]));
    expect(copy.items.map((ref) => byId.get(ref.field))).toEqual(['width_2', 'height_2']);
    // The copy is what is selected, and one undo takes the whole paste back.
    expect(store().selectedSectionIds).toEqual([copy.id]);
    store().undo();
    expect(store().nodes).toHaveLength(4);
    expect(inputs()!.filter(isSectionItem)).toHaveLength(1);
  });

  it('a wire from a copied section to a copied node is pasted from the new section', () => {
    load({ interface: sized({ emitObject: true }), edges: [WIRE] });
    store().onNodesChange([{ type: 'select', id: 'size', selected: true }, { type: 'select', id: 'c', selected: true }]);
    store().pasteClip(copySelection(store())!);
    const copy = inputs()!.filter(isSectionItem).map((item) => item.section).find((s) => s.id !== 'size')!;
    const pasted = store().edges.filter((e) => e.id !== 'e1');
    expect(pasted).toHaveLength(1);
    expect(pasted[0]).toMatchObject({ source: copy.id, sourceHandle: 'section', targetHandle: 'cfg' });
    expect(store().nodes.some((n) => n.id === pasted[0].target && n.type === 'code')).toBe(true);
  });

  describe('"Group Selection"', () => {
    it('merges a selection of inputs only', () => {
      load();
      store().onNodesChange([{ type: 'select', id: 'h', selected: true }, { type: 'select', id: 's', selected: true }]);
      const id = store().groupSelected();
      expect(store().nodes.map((n) => n.type)).toEqual(['input', 'input', 'input', 'code']);
      expect(inputs()).toEqual([{ section: { id, label: 'Group', items: [{ field: 'h' }, { field: 's' }] } }, { field: 'w' }]);
    });

    it('still makes a group node from a mixed selection', () => {
      load();
      const id = store().groupSelected(['h', 'c']);
      expect(store().nodes.find((n) => n.id === id)?.type).toBe('group');
      expect(store().nodes.some((n) => n.id === 'h')).toBe(false);
      expect(store().exportFlow().nodes.some((n) => (n.type as string) === SECTION_NODE_TYPE)).toBe(false);
    });

    it('a selected section card stands for its members', () => {
      load({ interface: sized() });
      store().onNodesChange([{ type: 'select', id: 'size', selected: true }]);
      // The card alone: its inputs are already that group.
      expect(store().groupSelected()).toBe('size');
      // The card and a block: a group node of the members and the block.
      store().onNodesChange([{ type: 'select', id: 'c', selected: true }]);
      const id = store().groupSelected();
      expect(store().nodes.find((n) => n.id === id)?.type).toBe('group');
      expect(store().nodes.map((n) => n.id).sort()).toEqual([id, 's'].sort());
      expect(inputs()).toEqual([{ field: 's' }]);
    });

    it('refuses to take every member of a wired section into a group node', () => {
      load({ interface: sized({ emitObject: true }), edges: [WIRE] });
      const before = snapshot();
      expect(store().groupSelected(['h', 'w', 's', 'c'])).toBeNull();
      expect(snapshot()).toBe(before);
      expect(toasts[0].message).toMatch(/Group "Size" has wires from its object port/);
    });
  });

  describe('connecting from a section', () => {
    it('its object port fits an object input', () => {
      load({ interface: sized({ emitObject: true }) });
      store().onConnect({ source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'cfg' });
      expect(store().pendingConnection).toBeNull();
      expect(store().edges).toHaveLength(1);
      expect(store().edges[0]).toMatchObject({ source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'cfg' });
    });

    it('and is a type mismatch on anything else, like any other source', () => {
      load({ interface: sized({ emitObject: true }) });
      store().onConnect({ source: 'size', sourceHandle: 'section', target: 'c', targetHandle: 'n' });
      expect(store().edges).toHaveLength(0);
      expect(store().pendingConnection).toMatchObject({
        source: 'size',
        sourceType: { kind: 'object', fields: { width: { kind: 'number', default: 4 }, height: { kind: 'number', default: 8 } } },
        targetType: { kind: 'number' },
      });
    });
  });

  it('a value change in a member makes what the section feeds stale', () => {
    load({ interface: sized({ emitObject: true }), edges: [WIRE] });
    store().setNodeExecutionStatus('c', 'completed', { ok: true });
    store().updateNodeData('h', { value: 20 });
    expect(store().nodeCache.c.status).toBe('stale');
  });
});
