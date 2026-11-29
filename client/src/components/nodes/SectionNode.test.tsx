/**
 * The section card: a header with the group's label and controls, one row per
 * member, and the object port only while "Single wire output" is on.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { FLOW_FORMAT, isSectionItem, type FlowData, type FlowInterface } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { projectCanvas } from '../../lib/sectionCanvas';
import type { ToastDetail } from '../../lib/toast';
import SectionNode from './SectionNode';
import InputNode from './InputNode';

vi.mock('../blocks/widgets', async (importOriginal) => ({ ...(await importOriginal<object>()), FieldWidget: ({ ariaLabel, value, onChange }: any) => React.createElement('input', { 'aria-label': ariaLabel, value: value ?? '', onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(Number(e.target.value)) }) }));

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

const base = { selected: false, dragging: false, zIndex: 0, isConnectable: true, positionAbsoluteX: 0, positionAbsoluteY: 0, deletable: true, selectable: true, draggable: true };

/** The card as the canvas projects it from the store, re-rendered as the store changes. */
function Live({ id }: { id: string }) {
  const nodes = useFlowStore((s) => s.nodes);
  const flowInterface = useFlowStore((s) => s.flowInterface);
  const canvas = projectCanvas(nodes, flowInterface, []);
  const card = canvas.find((n) => n.id === id);
  if (!card) return <p>no card</p>;
  return <>
    <SectionNode {...({ ...base, id, type: card.type, data: card.data } as any)}/>
    {canvas.filter((n) => n.parentId === id).map((n) => <InputNode key={n.id} {...({ ...base, id: n.id, type: n.type, data: n.data, parentId: n.parentId } as any)}/>)}
  </>;
}
const load = (section: Record<string, unknown> = {}, extra: Partial<FlowData> = {}) => {
  useFlowStore.getState().loadFlow(doc({ interface: sized(section), ...extra }));
  return render(<ReactFlowProvider><Live id="size"/></ReactFlowProvider>);
};
const section = () => useFlowStore.getState().exportFlow().interface!.inputs.filter(isSectionItem).map((item) => item.section).find((s) => s.id === 'size');

let toasts: ToastDetail[] = [];
const onToast = (e: Event) => { toasts.push((e as CustomEvent<ToastDetail>).detail); };

describe('SectionNode', () => {
  beforeEach(() => { useFlowStore.getState().clearFlow(); toasts = []; window.addEventListener('flow:toast', onToast); });
  afterEach(() => { cleanup(); window.removeEventListener('flow:toast', onToast); });

  it('shows the label, the description and one row per member', () => {
    load({ description: 'In blocks.' });
    expect((screen.getByLabelText('Group label') as HTMLInputElement).value).toBe('Size');
    expect(screen.getByText('In blocks.')).toBeTruthy();
    expect(screen.getAllByTestId('section-row').map((row) => row.getAttribute('data-node'))).toEqual(['w', 'h']);
    expect(screen.getByLabelText('Remove width from group')).toBeTruthy();
    expect(screen.getByLabelText('Remove height from group')).toBeTruthy();
  });

  it('a member is a compact row with its label, its widget and its own port', () => {
    const { container } = load();
    const rows = screen.getAllByTestId('input-row');
    expect(rows).toHaveLength(2);
    const row = rows.find((r) => r.textContent!.includes('width'))!;
    expect((screen.getByLabelText('width') as HTMLInputElement).value).toBe('4');
    expect(row.querySelector('[data-handleid="output"]')).toBeTruthy();
    // No standalone card chrome inside a group.
    expect(container.querySelector('[data-testid="canvas-value-actions"]')).toBeNull();
    fireEvent.change(screen.getByLabelText('width'), { target: { value: '9' } });
    expect(useFlowStore.getState().nodes.find((n) => n.id === 'w')!.data.value).toBe(9);
  });

  it('has the object port on the header only when "Single wire output" is on', () => {
    const { container } = load();
    const port = () => container.querySelector('[data-testid="section-card"] [data-handleid="section"]');
    expect(port()).toBeNull();
    expect(screen.getByLabelText('Single wire output').getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByLabelText('Single wire output'));
    expect(section()!.emitObject).toBe(true);
    expect(port()).toBeTruthy();
    expect(container.querySelectorAll('[data-testid="section-card"] .react-flow__handle')).toHaveLength(1);
    expect(screen.getByLabelText('Single wire output').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByLabelText('Single wire output'));
    expect(section()!.emitObject).toBeUndefined();
    expect(port()).toBeNull();
  });

  it('turning "Single wire output" off while wired is refused, with the reason', () => {
    load({ emitObject: true }, { edges: [WIRE] });
    fireEvent.click(screen.getByLabelText('Single wire output'));
    expect(section()!.emitObject).toBe(true);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].message).toMatch(/wires from its object port \(to Build\.cfg\)/);
  });

  it('renames inline, on blur or Enter', () => {
    load();
    const label = screen.getByLabelText('Group label') as HTMLInputElement;
    fireEvent.change(label, { target: { value: 'Dimensions' } });
    expect(section()!.label).toBe('Size');
    fireEvent.blur(label);
    expect(section()!.label).toBe('Dimensions');
    // An empty name is not a rename.
    fireEvent.change(label, { target: { value: '  ' } });
    fireEvent.blur(label);
    expect(section()!.label).toBe('Dimensions');
    expect((screen.getByLabelText('Group label') as HTMLInputElement).value).toBe('Dimensions');
  });

  it('"Remove from group" takes one row out and keeps the rest', () => {
    load();
    fireEvent.click(screen.getByLabelText('Remove width from group'));
    expect(section()!.items).toEqual([{ field: 'h' }]);
    expect(useFlowStore.getState().exportFlow().interface!.inputs[2]).toEqual({ field: 'w' });
    expect(screen.getAllByTestId('section-row')).toHaveLength(1);
  });

  it('"Unmerge" dissolves the group and keeps its inputs', () => {
    load();
    fireEvent.click(screen.getByLabelText('Unmerge'));
    expect(section()).toBeUndefined();
    expect(useFlowStore.getState().nodes.map((n) => n.id)).toEqual(['h', 'w', 's', 'c']);
    expect(screen.getByText('no card')).toBeTruthy();
  });

  it('"Unmerge" is refused while the object port is wired', () => {
    load({ emitObject: true }, { edges: [WIRE] });
    fireEvent.click(screen.getByLabelText('Unmerge'));
    expect(section()).toBeTruthy();
    expect(toasts[0].message).toMatch(/Remove it before unmerging/);
  });
});
