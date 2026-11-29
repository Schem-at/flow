import React from 'react';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GeneratedToolForm } from './GeneratedToolForm';
import { getFlowContract, type FlowField, type FlowInterface } from '@flow/core';
vi.mock('./blocks/widgets', () => ({ FieldWidget: ({ ariaLabel, value, onChange }: any) => React.createElement('input', { 'aria-label': ariaLabel, value: value ?? '', onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value) }) }));
afterEach(cleanup);

const input = (id: string, field: FlowField) => ({ id, type: 'input', data: { field } });
const num = (id: string, name: string, extra: Partial<FlowField> = {}) => input(id, { name, type: { kind: 'number', default: 1 }, ...extra });
const contractOf = (nodes: ReturnType<typeof input>[], inputs: FlowInterface['inputs'] = []) =>
  getFlowContract({ nodes, interface: { version: 1, inputs, outputs: [] } });
const labels = (root: ParentNode = document) => [...root.querySelectorAll('input[aria-label]')].map(el => el.getAttribute('aria-label'));

it('follows field conditions and keeps the field name when the label changes', () => {
  const contract = contractOf([
    input('shade', { name: 'shading', label: 'Lighting', type: { kind: 'string', default: 'flat' } }),
    input('light', { name: 'strength', label: 'Light strength', advanced: true, when: { field: 'shading', is: 'directional' }, type: { kind: 'number' } }),
  ], [{ section: { id: 'look', label: 'Appearance', items: [{ field: 'shade' }, { field: 'light' }] } }]);
  const onChange = vi.fn();
  const view = render(<GeneratedToolForm contract={contract} values={{ shading: 'flat' }} onChange={onChange}/>);
  expect(screen.queryByLabelText('Light strength')).toBeNull();
  view.rerender(<GeneratedToolForm contract={contract} values={{ shading: 'directional' }} onChange={onChange}/>);
  expect(screen.getByText('Advanced options · 1')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Light strength'), { target: { value: '3' } });
  expect(onChange).toHaveBeenCalledWith('strength', '3');
  expect(screen.getByText('Appearance')).toBeTruthy();
});

it('renders a section as a block with its label, description and column layout', () => {
  const contract = contractOf([num('s', 'seed'), num('w', 'width'), num('h', 'height'), num('d', 'depth'), num('a', 'angle'), num('b', 'bias')], [
    { field: 's' },
    { section: { id: 'size', label: 'Size', description: 'How big the build is, in blocks.', columns: 3, items: [{ field: 'w' }, { field: 'h' }, { field: 'd' }] } },
    { section: { id: 'tilt', label: 'Tilt', items: [{ field: 'a' }, { field: 'b' }] } },
  ]);
  const { container } = render(<GeneratedToolForm contract={contract} values={contract.defaults} onChange={() => {}}/>);

  const size = container.querySelector('[data-section="size"]') as HTMLElement;
  expect(size.tagName).toBe('SECTION');
  expect(size.classList.contains('tool-form-section')).toBe(true);
  expect(within(size).getByRole('heading', { level: 3 }).textContent).toContain('Size');
  expect(within(size).getByText('How big the build is, in blocks.')).toBeTruthy();
  const grid = size.querySelector('[data-columns]') as HTMLElement;
  expect(grid.getAttribute('data-columns')).toBe('3');
  expect(grid.classList.contains('grid-cols-3')).toBe(true);
  expect(labels(grid)).toEqual(['Width', 'Height', 'Depth']);

  // Two columns unless the section says otherwise, and no description when there is none.
  const tilt = container.querySelector('[data-section="tilt"]') as HTMLElement;
  expect(tilt.querySelector('[data-columns]')!.getAttribute('data-columns')).toBe('2');
  expect(tilt.querySelector('.tool-form-section-description')).toBeNull();

  // The ungrouped field is rendered directly, outside every section block.
  expect(screen.getByLabelText('Seed').closest('[data-section]')).toBeNull();
  expect(labels()).toEqual(['Seed', 'Width', 'Height', 'Depth', 'Angle', 'Bias']);
});

it('renders in interface order, not node order, and marks half-width fields', () => {
  const contract = contractOf([num('w', 'width', { label: 'Width', width: 'half' }), num('h', 'height', { label: 'Height' })], [{ field: 'h' }, { field: 'w' }]);
  const onChange = vi.fn();
  render(<GeneratedToolForm contract={contract} values={contract.defaults} onChange={onChange}/>);
  expect(labels()).toEqual(['Height', 'Width']);
  expect(screen.getByLabelText('Width').closest('fieldset.tool-field')!.classList.contains('col-span-full')).toBe(false);
  expect(screen.getByLabelText('Height').closest('fieldset.tool-field')!.classList.contains('col-span-full')).toBe(true);
  fireEvent.change(screen.getByLabelText('Width'), { target: { value: '8' } });
  expect(onChange).toHaveBeenCalledWith('width', '8');
});

it('puts a collapsed section inside a disclosure', () => {
  const contract = contractOf([num('a', 'alpha')], [{ section: { id: 'extra', label: 'Extras', collapsed: true, items: [{ field: 'a' }] } }]);
  const { container } = render(<GeneratedToolForm contract={contract} values={contract.defaults} onChange={() => {}}/>);
  const block = container.querySelector('[data-section="extra"]') as HTMLDetailsElement;
  expect(block.tagName).toBe('DETAILS');
  expect(block.open).toBe(false);
  expect(block.querySelector('summary')!.textContent).toContain('Extras');
  expect(labels(block)).toEqual(['Alpha']);
});

it('moves advanced sections and advanced ungrouped fields behind "Advanced options"', () => {
  const contract = contractOf([num('a', 'alpha'), num('b', 'beta', { advanced: true }), num('c', 'gamma'), num('d', 'delta')], [
    { field: 'a' },
    { field: 'b' },
    { section: { id: 'tuning', label: 'Tuning', advanced: true, items: [{ field: 'c' }, { field: 'd' }] } },
  ]);
  const { container } = render(<GeneratedToolForm contract={contract} values={contract.defaults} onChange={() => {}}/>);
  const disclosure = screen.getByText('Advanced options · 3').closest('details') as HTMLElement;
  expect(labels(disclosure)).toEqual(['Beta', 'Gamma', 'Delta']);
  expect(disclosure.querySelector('[data-section="tuning"] h3')!.textContent).toContain('Tuning');
  expect(screen.getByLabelText('Alpha').closest('details')).toBeNull();
  expect(container.querySelectorAll('details')).toHaveLength(1);
});

it('leaves out a section whose fields are all hidden, and says so when nothing is asked', () => {
  const contract = contractOf([
    input('m', { name: 'mode', type: { kind: 'string', default: 'a' } }),
    num('x', 'extra', { when: { field: 'mode', not: 'a' } }),
  ], [{ field: 'm' }, { section: { id: 'more', label: 'More', items: [{ field: 'x' }] } }]);
  const view = render(<GeneratedToolForm contract={contract} values={{ mode: 'a' }} onChange={() => {}}/>);
  expect(view.container.querySelector('[data-section="more"]')).toBeNull();
  view.rerender(<GeneratedToolForm contract={contract} values={{ mode: 'b' }} onChange={() => {}}/>);
  expect(view.container.querySelector('[data-section="more"]')).not.toBeNull();
  view.rerender(<GeneratedToolForm contract={contractOf([])} values={{}} onChange={() => {}}/>);
  expect(screen.getByText('This tool is ready to run. No inputs needed.')).toBeTruthy();
});

it('shows the description as help and marks required fields', () => {
  const contract = contractOf([num('h', 'height', { description: 'In blocks.', required: true })]);
  render(<GeneratedToolForm contract={contract} values={contract.defaults} onChange={() => {}}/>);
  expect(screen.getByText('In blocks.').classList.contains('tool-field-help')).toBe(true);
  expect(screen.getByLabelText('required')).toBeTruthy();
});

it('humanizes unlabelled input names', async () => {
  const { humanizeInputName } = await import('./GeneratedToolForm');
  expect(humanizeInputName('staggerIntersectionMode')).toBe('Stagger intersection mode');
  expect(humanizeInputName('solidBlockOn0')).toBe('Solid block on 0');
  expect(humanizeInputName('words_per_row')).toBe('Words per row');
  expect(humanizeInputName('xStagger')).toBe('X stagger');
});

it('lays scalar fields out on one row and stacks large ones', () => {
  const contract = contractOf([
    input('a', { name: 'bitWidth', type: { kind: 'number', default: 2 } }),
    input('b', { name: 'invertWord', type: { kind: 'boolean', default: true } }),
    input('c', { name: 'data', type: { kind: 'string', multiline: true, default: '0123' } }),
  ]);
  const { container } = render(<GeneratedToolForm contract={contract} values={contract.defaults} onChange={() => {}}/>);
  const layouts = [...container.querySelectorAll('fieldset.tool-field')].map(el => [el.querySelector('legend')?.textContent, el.getAttribute('data-layout')]);
  expect(layouts).toEqual([['Bit width', 'inline'], ['Invert word', 'inline'], ['Data', 'stacked']]);
  expect(screen.getByLabelText('Bit width')).toBeTruthy();
});
