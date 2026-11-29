/**
 * The input node shows its field and a widget bound to the value on the
 * canvas, with the two actions that relate that value to the field's default.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { FLOW_FORMAT, getFlowContract, type FlowField } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { collectFlowInputs } from '../../lib/tracePlan';
import InputNode, { withDefault } from './InputNode';

vi.mock('../blocks/widgets', async (importOriginal) => ({ ...(await importOriginal<object>()), FieldWidget: ({ ariaLabel, value, onChange }: any) => React.createElement('input', { 'aria-label': ariaLabel, value: value ?? '', onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(Number(e.target.value)) }) }));

const HEIGHT: FlowField = { name: 'height', label: 'Wall height', description: 'In blocks.', type: { kind: 'number', min: 1, max: 64, default: 8 } };

function Live({ id }: { id: string }) {
  const node = useFlowStore((s) => s.nodes.find((n) => n.id === id))!;
  const props = { id, type: 'input', data: node.data, selected: false, dragging: false, zIndex: 0, isConnectable: true, positionAbsoluteX: 0, positionAbsoluteY: 0, deletable: true, selectable: true, draggable: true } as any;
  return <InputNode {...props}/>;
}
const load = (data: Record<string, unknown>) => {
  useFlowStore.getState().loadFlow({ format: FLOW_FORMAT, id: 'f', name: 'f', version: '1', createdAt: 0, edges: [], nodes: [{ id: 'h', type: 'input', position: { x: 0, y: 0 }, data }] });
  return render(<ReactFlowProvider><Live id="h"/></ReactFlowProvider>);
};
const data = () => useFlowStore.getState().nodes[0].data;
const widget = () => screen.getByLabelText('Wall height') as HTMLInputElement;

describe('InputNode', () => {
  beforeEach(() => useFlowStore.getState().clearFlow());
  afterEach(cleanup);

  it('shows the label, the name and the description, and starts on the default', () => {
    load({ field: HEIGHT });
    expect(screen.getByText('Wall height')).toBeTruthy();
    expect(screen.getByText(/^height · number$/)).toBeTruthy();
    expect(screen.getByText('In blocks.')).toBeTruthy();
    expect(widget().value).toBe('8');
    // Nothing is being tried out yet, so there is nothing to reset or pin.
    expect(screen.queryByText('Reset to default')).toBeNull();
    expect(screen.queryByText('Make this the default')).toBeNull();
  });

  it('falls back to the name when the field has no label', () => {
    load({ field: { name: 'height', type: { kind: 'number', default: 8 } } });
    expect(screen.getByLabelText('height')).toBeTruthy();
  });

  it('editing the widget sets the canvas value and leaves the default alone', () => {
    load({ field: HEIGHT });
    fireEvent.change(widget(), { target: { value: '20' } });
    expect(data().value).toBe(20);
    expect(data().field).toEqual(HEIGHT);
    expect(widget().value).toBe('20');
  });

  it('"Reset to default" clears the canvas value', () => {
    load({ field: HEIGHT, value: 20 });
    expect(widget().value).toBe('20');
    fireEvent.click(screen.getByText('Reset to default'));
    expect(data().value).toBeUndefined();
    expect(data().field).toEqual(HEIGHT);
    expect(widget().value).toBe('8');
    expect(screen.queryByText('Reset to default')).toBeNull();
  });

  it('"Make this the default" writes the canvas value into the type and clears it', () => {
    load({ field: HEIGHT, value: 20 });
    fireEvent.click(screen.getByText('Make this the default'));
    expect(data().value).toBeUndefined();
    // Only the default changed: constraints, label and description are kept.
    expect(data().field).toEqual({ ...HEIGHT, type: { kind: 'number', min: 1, max: 64, default: 20 } });
    expect(widget().value).toBe('20');
    const { nodes } = useFlowStore.getState();
    expect(getFlowContract({ nodes }).defaults).toEqual({ height: 20 });
    expect(collectFlowInputs(nodes)).toEqual({ height: 20 });
  });

  it('a falsy canvas value still counts as one', () => {
    load({ field: HEIGHT, value: 0 });
    expect(screen.getByText('Reset to default')).toBeTruthy();
    fireEvent.click(screen.getByText('Make this the default'));
    expect(data().field?.type).toMatchObject({ default: 0 });
  });

  it('offers no default for a type that cannot carry one', () => {
    load({ field: { name: 'height', label: 'Wall height', type: { kind: 'object', fields: {} } }, value: { a: 1 } });
    expect(screen.getByText('Reset to default')).toBeTruthy();
    expect(screen.queryByText('Make this the default')).toBeNull();
  });

  it('withDefault does not mutate the field it was given', () => {
    const next = withDefault(HEIGHT, 3);
    expect(next.type).toMatchObject({ default: 3 });
    expect(HEIGHT.type).toMatchObject({ default: 8 });
  });
});
