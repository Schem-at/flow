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

  describe('outputs', () => {
    const OUT = [
      { id: 'o1', type: 'output', position: { x: 800, y: 0 }, data: { label: 'Tower schematic' } },
      { id: 'o2', type: 'output', position: { x: 800, y: 100 }, data: { label: 'Materials' } },
      { id: 'o3', type: 'output', position: { x: 800, y: 200 }, data: { label: 'Report' } },
    ];
    const loadOutputs = (outputs: FlowInterface['outputs'] = []) =>
      load({ nodes: [...doc().nodes, ...OUT] as FlowData['nodes'], interface: { ...sized(), outputs } });
    const grouped = (section: Record<string, unknown> = {}): FlowInterface['outputs'] =>
      [{ field: 'o3' }, { section: { id: 'files', label: 'Files', items: [{ field: 'o1' }, { field: 'o2' }], ...section } }];
    const list = () => screen.getByLabelText('Outputs');
    const outputs = () => useFlowStore.getState().exportFlow().interface!.outputs;
    const outputSection = () => (outputs().find((item) => 'section' in item) as any)?.section;
    const outputTree = () => Array.from(list().children)
      .filter((li) => li.hasAttribute('data-field') || li.hasAttribute('data-section'))
      .map((li) => li.getAttribute('data-field') ?? [li.getAttribute('data-section'), ...Array.from(li.querySelectorAll('[data-field]')).map((f) => f.getAttribute('data-field'))]);

    it('lists the outputs as a tree, by their labels', () => {
      loadOutputs(grouped());
      expect(outputTree()).toEqual(['o3', ['files', 'o1', 'o2']]);
      expect(list().textContent).toContain('Tower schematic');
      expect((within(list()).getByLabelText('Output group label') as HTMLInputElement).value).toBe('Files');
    });

    it('"Group outputs" makes a section of the ticked outputs and leaves the nodes alone', () => {
      loadOutputs();
      const nodesBefore = JSON.stringify(useFlowStore.getState().exportFlow().nodes);
      const group = screen.getByRole('button', { name: 'Group outputs' }) as HTMLButtonElement;
      expect(group.disabled).toBe(true);

      fireEvent.click(screen.getByLabelText('Select output Materials'));
      fireEvent.click(screen.getByLabelText('Select output Report'));
      expect(group.disabled).toBe(false);
      fireEvent.click(group);

      expect(outputs()).toEqual([{ field: 'o1' }, { section: { id: 'section_1', label: 'Outputs', items: [{ field: 'o2' }, { field: 'o3' }] } }]);
      expect(outputTree()).toEqual(['o1', ['section_1', 'o2', 'o3']]);
      expect(JSON.stringify(useFlowStore.getState().exportFlow().nodes)).toBe(nodesBefore);
      // The selection is used up, and the inputs are as they were.
      expect(group.disabled).toBe(true);
      expect(tree()).toEqual(['s', ['size', 'w', 'h']]);
    });

    it('ungroups a section, keeping its outputs in place', () => {
      loadOutputs(grouped());
      fireEvent.click(screen.getByLabelText('Ungroup outputs Files'));
      expect(outputTree()).toEqual(['o3', 'o1', 'o2']);
    });

    it('edits the label and description of a section', () => {
      loadOutputs(grouped());
      const label = screen.getByLabelText('Output group label');
      fireEvent.change(label, { target: { value: 'Build files' } });
      fireEvent.blur(label);
      const description = screen.getByLabelText('Output group description');
      fireEvent.change(description, { target: { value: 'Everything to build it.' } });
      fireEvent.blur(description);
      expect(outputSection()).toEqual({ id: 'files', label: 'Build files', description: 'Everything to build it.', items: [{ field: 'o1' }, { field: 'o2' }] });
    });

    it('"Download together as .zip" sets bundle, and unticking removes it', () => {
      loadOutputs(grouped());
      const zip = screen.getByLabelText('Download together as .zip') as HTMLInputElement;
      expect(zip.checked).toBe(false);
      fireEvent.click(zip);
      expect(outputSection().bundle).toBe('zip');
      expect((screen.getByLabelText('Download together as .zip') as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByLabelText('Download together as .zip'));
      expect('bundle' in outputSection()).toBe(false);
    });

    it('an output section has no form options: they are for inputs', () => {
      loadOutputs(grouped());
      const block = list().querySelector('[data-section="files"]')!;
      expect(within(block as HTMLElement).queryByLabelText('Columns')).toBeNull();
      expect(within(block as HTMLElement).queryByLabelText('Single wire output')).toBeNull();
      expect(screen.getByLabelText('Inputs').querySelector('[aria-label="Download together as .zip"]')).toBeNull();
    });

    it('the arrow buttons reorder outputs and sections, and are real buttons', () => {
      loadOutputs(grouped());
      const up = screen.getByLabelText('Move output Report up') as HTMLButtonElement;
      expect(up.tagName).toBe('BUTTON');
      expect(up.disabled).toBe(true);
      fireEvent.click(screen.getByLabelText('Move output Report down'));
      expect(outputTree()).toEqual([['files', 'o1', 'o2'], 'o3']);
      fireEvent.click(screen.getByLabelText('Move output group Files down'));
      expect(outputTree()).toEqual(['o3', ['files', 'o1', 'o2']]);
      fireEvent.click(screen.getByLabelText('Move output Materials up'));
      expect(outputTree()).toEqual(['o3', ['files', 'o2', 'o1']]);
      expect((screen.getByLabelText('Move output Materials up') as HTMLButtonElement).disabled).toBe(true);
    });

    it('moves an output into a section and out of it', () => {
      loadOutputs(grouped());
      fireEvent.change(screen.getByLabelText('Group of output Report'), { target: { value: 'files' } });
      expect(outputTree()).toEqual([['files', 'o1', 'o2', 'o3']]);
      fireEvent.change(screen.getByLabelText('Group of output Materials'), { target: { value: '' } });
      expect(outputTree()).toEqual([['files', 'o1', 'o3'], 'o2']);
    });

    it('drag and drop reorders outputs and sections, within the outputs only', () => {
      loadOutputs(grouped());
      const row = (id: string) => document.querySelector(`[data-field="${id}"]`)!;
      const drag = (from: Element, to: Element) => { fireEvent.dragStart(from); fireEvent.dragOver(to); fireEvent.drop(to); };

      drag(row('o2'), row('o1'));                                   // inside the section
      expect(outputTree()).toEqual(['o3', ['files', 'o2', 'o1']]);
      drag(row('o3'), document.querySelector('[data-drop="section-end:files"]')!);
      expect(outputTree()).toEqual([['files', 'o2', 'o1', 'o3']]);
      drag(row('o1'), document.querySelector('[data-drop="end:outputs"]')!);
      expect(outputTree()).toEqual([['files', 'o2', 'o3'], 'o1']);
      drag(document.querySelector('[data-drag-section="files"]')!, document.querySelector('[data-drop="end:outputs"]')!);
      expect(outputTree()).toEqual(['o1', ['files', 'o2', 'o3']]);

      // An output dropped among the inputs, or an input among the outputs, goes nowhere.
      drag(row('o1'), row('w'));
      drag(row('s'), row('o2'));
      drag(row('s'), document.querySelector('[data-drop="end:outputs"]')!);
      expect(outputTree()).toEqual(['o1', ['files', 'o2', 'o3']]);
      expect(tree()).toEqual(['s', ['size', 'w', 'h']]);
    });
  });

  it('unmerges a section from the tree', () => {
    load();
    fireEvent.click(screen.getByLabelText('Unmerge group Size'));
    expect(tree()).toEqual(['s', 'w', 'h']);
  });
});
