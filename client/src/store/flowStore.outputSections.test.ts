/**
 * Output sections in the editor store: edits of `flow.interface.outputs`
 * through the same actions as input sections. They are presentation and
 * packaging only, so they never become a card on the canvas.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FLOW_FORMAT, type FlowData } from '@flow/core';
import { useFlowStore } from './flowStore';
import { projectCanvas, SECTION_NODE_TYPE } from '../lib/sectionCanvas';
import type { ToastDetail } from '../lib/toast';

const num = (name: string) => ({ name, type: { kind: 'number' as const, default: 1 } });
const doc = (extra: Partial<FlowData> = {}): FlowData => ({
  format: FLOW_FORMAT,
  id: 'f1',
  name: 'Tower',
  version: '1.0.0',
  createdAt: 0,
  nodes: [
    { id: 'h', type: 'input', position: { x: 0, y: 0 }, data: { field: num('height') } },
    { id: 'c', type: 'code', position: { x: 400, y: 0 }, data: { label: 'Build', code: '' } },
    { id: 'o1', type: 'output', position: { x: 800, y: 0 }, data: { label: 'Schematic' } },
    { id: 'o2', type: 'output', position: { x: 800, y: 100 }, data: { label: 'Materials' } },
    { id: 'o3', type: 'output', position: { x: 800, y: 200 }, data: { label: 'Report' } },
  ] as FlowData['nodes'],
  edges: [],
  ...extra,
});

const store = () => useFlowStore.getState();
const outputs = () => store().exportFlow().interface!.outputs;
const order = () => outputs().map((item) => ('section' in item ? [item.section.id, ...item.section.items.map((r) => r.field)] : item.field));
const snapshot = () => JSON.stringify({ nodes: store().nodes, edges: store().edges, flowInterface: store().flowInterface, history: store().history.length });

let toasts: ToastDetail[] = [];
const onToast = (e: Event) => { toasts.push((e as CustomEvent<ToastDetail>).detail); };

describe('flowStore: output sections', () => {
  beforeEach(() => {
    store().clearFlow();
    toasts = [];
    window.addEventListener('flow:toast', onToast);
    store().loadFlow(doc());
  });
  afterEach(() => window.removeEventListener('flow:toast', onToast));

  it('grouping outputs creates an output section and leaves the nodes untouched', () => {
    const nodesBefore = JSON.parse(JSON.stringify(store().nodes));
    const storedBefore = JSON.parse(JSON.stringify(store().exportFlow().nodes));

    const id = store().mergeIntoSection(['o1', 'o2'], 'Files');

    expect(id).toBe('section_1');
    expect(outputs()).toEqual([{ section: { id: 'section_1', label: 'Files', items: [{ field: 'o1' }, { field: 'o2' }] } }, { field: 'o3' }]);
    expect(store().exportFlow().interface!.inputs).toEqual([{ field: 'h' }]);
    expect(JSON.parse(JSON.stringify(store().nodes))).toEqual(nodesBefore);
    expect(store().exportFlow().nodes).toEqual(storedBefore);
    expect(toasts).toEqual([]);
  });

  it('the canvas has no card for an output section, and nothing on it is selected in its place', () => {
    const id = store().mergeIntoSection(['o1', 'o2'], 'Files')!;

    const canvas = projectCanvas(store().nodes, store().flowInterface, store().selectedSectionIds);
    expect(canvas.some((n) => n.type === SECTION_NODE_TYPE || n.id === id)).toBe(false);
    expect(canvas.map((n) => n.id)).toEqual(['h', 'c', 'o1', 'o2', 'o3']);
    expect(canvas.every((n) => !n.parentId)).toBe(true);
    expect(store().selectedSectionIds).toEqual([]);
    expect(store().selectedNodeId).not.toBe(id);
  });

  it('an input section still gets its card next to an output section', () => {
    store().mergeIntoSection(['o1', 'o2'], 'Files');
    const input = store().mergeIntoSection(['h'], 'Size')!;
    const cards = projectCanvas(store().nodes, store().flowInterface).filter((n) => n.type === SECTION_NODE_TYPE);
    expect(cards.map((n) => n.id)).toEqual([input]);
  });

  it('the zip option sets and clears bundle', () => {
    const id = store().mergeIntoSection(['o1', 'o2'], 'Files')!;
    const section = () => (outputs()[0] as unknown as { section: Record<string, unknown> }).section;

    expect(store().updateInterfaceSection(id, { bundle: 'zip' })).toBe(true);
    expect(section().bundle).toBe('zip');
    expect(store().updateInterfaceSection(id, { bundle: undefined })).toBe(true);
    expect('bundle' in section()).toBe(false);
  });

  it('label and description are edited like those of an input section', () => {
    const id = store().mergeIntoSection(['o1', 'o2'], 'Files')!;
    store().updateInterfaceSection(id, { label: 'Build files', description: 'Everything to build it.' });
    expect(outputs()[0]).toEqual({ section: { id, label: 'Build files', description: 'Everything to build it.', items: [{ field: 'o1' }, { field: 'o2' }] } });
  });

  it('outputs and output sections reorder', () => {
    const id = store().mergeIntoSection(['o1', 'o2'], 'Files')!;
    expect(order()).toEqual([[id, 'o1', 'o2'], 'o3']);

    expect(store().moveInterfaceSection(id, 1)).toBe(true);
    expect(order()).toEqual(['o3', [id, 'o1', 'o2']]);
    expect(store().moveInterfaceField('o2', { section: id, index: 0 })).toBe(true);
    expect(order()).toEqual(['o3', [id, 'o2', 'o1']]);
    expect(store().moveInterfaceField('o3', { section: id, index: 2 })).toBe(true);
    expect(order()).toEqual([[id, 'o2', 'o1', 'o3']]);
    expect(store().removeFromSection('o1')).toBe(true);
    expect(order()).toEqual([[id, 'o2', 'o3'], 'o1']);
  });

  it('ungroup puts the outputs back in place, and undo restores the section', () => {
    const id = store().mergeIntoSection(['o2', 'o3'], 'Files')!;
    expect(store().unmergeSection(id)).toBe(true);
    expect(order()).toEqual(['o1', 'o2', 'o3']);
    store().undo();
    expect(order()).toEqual(['o1', [id, 'o2', 'o3']]);
  });

  it('inputs and outputs cannot be merged together: nothing changes and the core says why', () => {
    const before = snapshot();
    expect(store().mergeIntoSection(['h', 'o1'])).toBeNull();
    expect(snapshot()).toBe(before);
    expect(toasts).toEqual([{ message: 'Inputs and outputs cannot be merged into the same group.', type: 'error' }]);
  });

  it('an output cannot be moved into an input section', () => {
    const input = store().mergeIntoSection(['h'], 'Size')!;
    const before = snapshot();
    expect(store().moveInterfaceField('o1', { section: input, index: 0 })).toBe(false);
    expect(snapshot()).toBe(before);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('error');
  });
});
