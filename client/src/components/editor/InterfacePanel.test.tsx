/**
 * The Interface panel: the tree of inputs to arrange and present, the form it
 * renders as, and the outputs.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { FLOW_FORMAT, type FlowData, type FlowInterface } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { InterfacePanel } from './InterfacePanel';

vi.mock('../blocks/widgets', async (importOriginal) => ({ ...(await importOriginal<object>()), FieldWidget: ({ ariaLabel, value, onChange }: any) => React.createElement('input', { 'aria-label': `${ariaLabel} value`, value: value ?? '', onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(Number(e.target.value)) }) }));

const num = (name: string, def = 1) => ({ name, type: { kind: 'number' as const, default: def } });
const CONTRACT = { inputs: { cfg: { kind: 'object', fields: {} }, n: { kind: 'number' } }, outputs: {} };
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

const load = (extra: Partial<FlowData> = {}) => {
  useFlowStore.getState().loadFlow(doc({ interface: sized(), ...extra }));
  return render(<InterfacePanel onClose={() => {}}/>);
};
const inputs = () => useFlowStore.getState().exportFlow().interface!.inputs;
const section = () => (inputs().find((item) => 'section' in item) as any)?.section;
/** The tree as it reads on screen: field ids, with a section as [id, ...members]. */
const tree = () => Array.from(screen.getByLabelText('Inputs').children)
  .filter((li) => li.hasAttribute('data-field') || li.hasAttribute('data-section'))
  .map((li) => li.getAttribute('data-field') ?? [li.getAttribute('data-section'), ...Array.from(li.querySelectorAll('[data-field]')).map((f) => f.getAttribute('data-field'))]);

describe('InterfacePanel', () => {
  beforeEach(() => useFlowStore.getState().clearFlow());
  afterEach(cleanup);

  it('lists the inputs as a tree, in interface order', () => {
    load();
    expect(tree()).toEqual(['s', ['size', 'w', 'h']]);
    expect((screen.getByLabelText('Group label') as HTMLInputElement).value).toBe('Size');
  });

  it('move down and move up reorder fields and sections', () => {
    load();
    expect((screen.getByLabelText('Move seed up') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Move seed down'));
    expect(inputs().map((item) => ('section' in item ? item.section.id : item.field))).toEqual(['size', 's']);
    expect(tree()).toEqual([['size', 'w', 'h'], 's']);

    fireEvent.click(screen.getByLabelText('Move group Size down'));
    expect(tree()).toEqual(['s', ['size', 'w', 'h']]);
    fireEvent.click(screen.getByLabelText('Move group Size up'));
    expect(tree()).toEqual([['size', 'w', 'h'], 's']);
  });

  it('move up and down work inside a section, and stop at its ends', () => {
    load();
    expect((screen.getByLabelText('Move width up') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Move height down') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Move width down'));
    expect(section().items).toEqual([{ field: 'h' }, { field: 'w' }]);
    fireEvent.click(screen.getByLabelText('Move width up'));
    expect(section().items).toEqual([{ field: 'w' }, { field: 'h' }]);
  });

  it('the move buttons are real buttons, reachable from the keyboard', () => {
    load();
    const down = screen.getByLabelText('Move seed down');
    expect(down.tagName).toBe('BUTTON');
    expect(down.getAttribute('tabindex')).toBeNull();
    down.focus();
    expect(document.activeElement).toBe(down);
  });

  it('editing the label, description and columns updates the interface', () => {
    load();
    const label = screen.getByLabelText('Group label');
    fireEvent.change(label, { target: { value: 'Dimensions' } });
    fireEvent.blur(label);
    const description = screen.getByLabelText('Group description');
    fireEvent.change(description, { target: { value: 'In blocks.' } });
    fireEvent.blur(description);
    fireEvent.change(screen.getByLabelText('Columns'), { target: { value: '3' } });

    expect(section()).toEqual({ id: 'size', label: 'Dimensions', description: 'In blocks.', columns: 3, items: [{ field: 'w' }, { field: 'h' }] });
    // The preview follows.
    const preview = document.querySelector('[data-section="size"].tool-form-section')!;
    expect(preview.textContent).toContain('Dimensions');
    expect(preview.querySelector('[data-columns="3"]')).toBeTruthy();
  });

  it('collapsed, advanced and "Single wire output" are toggles of the section', () => {
    load();
    fireEvent.click(screen.getByLabelText('Collapsed'));
    fireEvent.click(screen.getByLabelText('Advanced'));
    fireEvent.click(screen.getByLabelText('Single wire output'));
    expect(section()).toMatchObject({ collapsed: true, advanced: true, emitObject: true });
    fireEvent.click(screen.getByLabelText('Collapsed'));
    expect(section().collapsed).toBeUndefined();
  });

  it('moves a field into a section and out of it', () => {
    load();
    fireEvent.change(screen.getByLabelText('Group of seed'), { target: { value: 'size' } });
    expect(tree()).toEqual([['size', 'w', 'h', 's']]);
    fireEvent.change(screen.getByLabelText('Group of width'), { target: { value: '' } });
    expect(tree()).toEqual([['size', 'h', 's'], 'w']);
  });

  it('drag and drop reorders fields, moves them between levels, and reorders sections', () => {
    load();
    const row = (id: string) => document.querySelector(`[data-field="${id}"]`)!;
    const drag = (from: Element, to: Element) => { fireEvent.dragStart(from); fireEvent.dragOver(to); fireEvent.drop(to); };

    drag(row('h'), row('w'));                                   // inside the section: height before width
    expect(tree()).toEqual(['s', ['size', 'h', 'w']]);
    drag(row('s'), row('w'));                                   // into the section, before width
    expect(tree()).toEqual([['size', 'h', 's', 'w']]);
    drag(row('h'), document.querySelector('[data-drop="end"]')!); // out, to the end of the list
    expect(tree()).toEqual([['size', 's', 'w'], 'h']);
    drag(document.querySelector('[data-drag-section="size"]')!, document.querySelector('[data-drop="end"]')!);
    expect(tree()).toEqual(['h', ['size', 's', 'w']]);
    drag(row('h'), document.querySelector('[data-drop="section-end:size"]')!); // into the section, at its end
    expect(tree()).toEqual([['size', 's', 'w', 'h']]);
  });

  it('previews the form from the contract and sets canvas values through it', () => {
    load();
    const form = document.querySelector('.generated-tool-form')!;
    expect(form.querySelector('[data-section="size"]')!.textContent).toContain('Size');
    fireEvent.change(within(form as HTMLElement).getByLabelText('Width value'), { target: { value: '12' } });
    expect(useFlowStore.getState().nodes.find((n) => n.id === 'w')!.data.value).toBe(12);
  });

  it('shows why the contract cannot be resolved, and keeps the tree usable', () => {
    const nodes = doc().nodes.map((n) => (n.id === 'w' ? { ...n, data: { field: num('height', 4) } } : n)) as FlowData['nodes'];
    load({ nodes });
    expect(screen.getByRole('alert').textContent).toMatch(/Duplicate input name "height" on nodes/);
    expect(document.querySelector('.generated-tool-form')).toBeNull();
    expect(tree()).toEqual(['s', ['size', 'w', 'h']]);
    fireEvent.click(screen.getByLabelText('Move seed down'));
    expect(tree()).toEqual([['size', 'w', 'h'], 's']);
  });

  it('lists the outputs, read-only', () => {
    const nodes = [...doc().nodes, { id: 'o', type: 'output', position: { x: 800, y: 0 }, data: { label: 'Tower schematic' } }] as FlowData['nodes'];
    load({ nodes });
    const outputs = screen.getByLabelText('Outputs');
    expect(outputs.textContent).toContain('Tower schematic');
    expect(outputs.querySelector('button, input, select')).toBeNull();
  });

  it('unmerges a section from the tree', () => {
    load();
    fireEvent.click(screen.getByLabelText('Unmerge group Size'));
    expect(tree()).toEqual(['s', 'w', 'h']);
  });
});
