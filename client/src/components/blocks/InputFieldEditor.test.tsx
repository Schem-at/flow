import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FLOW_FORMAT, type FlowField } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { InputFieldEditor, fieldNameError } from './InputFieldEditor';

vi.mock('./ContractBuilder', () => ({
  TypeEditor: ({ type, onChange }: any) => React.createElement('div', null,
    React.createElement('span', { 'data-testid': 'kind' }, type.kind),
    React.createElement('button', { onClick: () => onChange({ ...type, max: 99 }) }, 'set max'),
    React.createElement('button', { onClick: () => onChange({ kind: 'string' }) }, 'make text')),
}));

const HEIGHT: FlowField = { name: 'height', type: { kind: 'number', default: 8 } };
const node = { id: 'h', type: 'input', data: { field: HEIGHT, value: 20 } };
const setup = (field: FlowField = HEIGHT) => {
  useFlowStore.getState().loadFlow({ format: FLOW_FORMAT, id: 'f', name: 'f', version: '1', createdAt: 0, edges: [], nodes: [
    { id: 'h', type: 'input', position: { x: 0, y: 0 }, data: { field } },
    { id: 'w', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'width', type: { kind: 'number' } } } },
    { id: 'k', type: 'input', position: { x: 0, y: 0 }, data: { isConstant: true, field: { name: 'depth', type: { kind: 'number' } } } },
  ] });
  const onChange = vi.fn();
  render(<InputFieldEditor node={{ ...node, data: { ...node.data, field } }} onChange={onChange}/>);
  return onChange;
};
const rename = (to: string) => { const el = screen.getByLabelText('Field name'); fireEvent.change(el, { target: { value: to } }); fireEvent.blur(el); };

describe('fieldNameError', () => {
  it('accepts identifiers and refuses everything else', () => {
    for (const ok of ['a', '_a', 'wall_height', 'x9']) expect(fieldNameError(ok, [])).toBe('');
    for (const bad of ['', '9x', 'wall height', 'a-b', 'é', '__proto__', 'constructor']) expect(fieldNameError(bad, [])).toMatch(/letters, numbers and underscores/);
  });
  it('refuses a name another input uses', () => {
    expect(fieldNameError('width', ['width'])).toMatch(/already uses this name/);
  });
});

describe('InputFieldEditor', () => {
  beforeEach(() => useFlowStore.getState().clearFlow());
  afterEach(cleanup);

  it('renames the field', () => {
    const onChange = setup();
    rename('wall_height');
    expect(onChange).toHaveBeenCalledWith({ field: { ...HEIGHT, name: 'wall_height' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refuses a name that is not an identifier', () => {
    const onChange = setup();
    rename('wall height');
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/letters, numbers and underscores/);
  });

  it("refuses another field's name, a constant's included", () => {
    const onChange = setup();
    rename('width');
    expect(screen.getByRole('alert').textContent).toMatch(/already uses this name/);
    rename('depth');
    expect(screen.getByRole('alert').textContent).toMatch(/already uses this name/);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('edits label and description, dropping them again when emptied', () => {
    const onChange = setup();
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Wall height' } });
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, label: 'Wall height' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'In blocks.' } });
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, description: 'In blocks.' } });
    cleanup();
    const again = setup({ ...HEIGHT, label: 'Wall height' });
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: '' } });
    expect(again).toHaveBeenLastCalledWith({ field: HEIGHT });
  });

  it('edits required, advanced and width', () => {
    const onChange = setup();
    fireEvent.click(screen.getByLabelText('Required'));
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, required: true } });
    fireEvent.click(screen.getByLabelText('Advanced option'));
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, advanced: true } });
    fireEvent.change(screen.getByLabelText('Field width'), { target: { value: 'half' } });
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, width: 'half' } });
  });

  it('a type edit keeps the canvas value; a change of kind clears it', () => {
    const onChange = setup();
    fireEvent.click(screen.getByText('set max'));
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, type: { kind: 'number', default: 8, max: 99 } } });
    fireEvent.click(screen.getByText('make text'));
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, type: { kind: 'string' } }, value: undefined });
  });

  it('sets an is / is-not condition on another exposed field, and removes it', () => {
    const onChange = setup();
    const when = screen.getByLabelText('Show when') as HTMLSelectElement;
    // Only exposed fields other than this one can be referred to.
    expect([...when.options].map((o) => o.value)).toEqual(['', 'width']);
    fireEvent.change(when, { target: { value: 'width' } });
    expect(onChange).toHaveBeenLastCalledWith({ field: { ...HEIGHT, when: { field: 'width', is: '' } } });
    cleanup();

    const next = setup({ ...HEIGHT, when: { field: 'width', is: 4 } });
    fireEvent.change(screen.getByLabelText('Condition operator'), { target: { value: 'not' } });
    expect(next).toHaveBeenLastCalledWith({ field: { ...HEIGHT, when: { field: 'width', not: 4 } } });
    fireEvent.change(screen.getByLabelText('Condition value'), { target: { value: 'true' } });
    expect(next).toHaveBeenLastCalledWith({ field: { ...HEIGHT, when: { field: 'width', is: true } } });
    fireEvent.change(screen.getByLabelText('Show when'), { target: { value: '' } });
    expect(next).toHaveBeenLastCalledWith({ field: HEIGHT });
  });

  it('has no section or order inputs: grouping and order belong to the interface', () => {
    setup();
    expect(screen.queryByText('Section')).toBeNull();
    expect(screen.queryByText('Order')).toBeNull();
  });
});
