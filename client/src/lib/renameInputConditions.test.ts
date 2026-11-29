import { expect, it } from 'vitest';
import { renameInputConditions } from './renameInputConditions';
import { getFlowContract } from '@flow/core';
import type { FlowNode } from '../store/flowStore';

const nodes = [
  { id: 'toggle', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'enabled', type: { kind: 'boolean', default: false } } } },
  { id: 'a', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'detail', type: { kind: 'string' }, when: { field: 'enabled', is: true } } } },
  { id: 'b', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'extra', type: { kind: 'string' }, when: { field: 'enabled', not: false } } } },
  { id: 'c', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'other', type: { kind: 'string' }, when: { field: 'detail', is: 'x' } } } },
] as FlowNode[];
const rename = (id: string, name: string) => nodes.map(n => n.id === id ? { ...n, data: { ...n.data, field: { ...n.data.field!, name } } } : n);

it("renaming a field updates the other fields' when.field, keeping the operator and value", () => {
  const next = renameInputConditions(nodes, rename('toggle', 'showDetails'));
  expect(next[1].data.field?.when).toEqual({ field: 'showDetails', is: true });
  expect(next[2].data.field?.when).toEqual({ field: 'showDetails', not: false });
  // A condition on a different field is left alone.
  expect(next[3].data.field?.when).toEqual({ field: 'detail', is: 'x' });
  // Node ids (what edges and the interface refer to) do not change.
  expect(next.map(n => n.id)).toEqual(['toggle', 'a', 'b', 'c']);
  expect(() => getFlowContract({ nodes: next })).not.toThrow();
});

it('does not mutate the nodes it was given', () => {
  renameInputConditions(nodes, rename('toggle', 'showDetails'));
  expect(nodes[1].data.field?.when?.field).toBe('enabled');
});

it('returns the same array when no field was renamed', () => {
  const next = nodes.map(n => n.id === 'toggle' ? { ...n, data: { ...n.data, value: true } } : n);
  expect(renameInputConditions(nodes, next)).toBe(next);
});

it('ignores a node that is new, and non-input nodes that happen to carry a field', () => {
  const added = [...nodes, { id: 'new', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'fresh', type: { kind: 'number' } } } } as FlowNode];
  expect(renameInputConditions(nodes, added)).toBe(added);
  const code = [{ id: 'k', type: 'code', position: { x: 0, y: 0 }, data: { field: { name: 'enabled', type: { kind: 'boolean' } } } }] as FlowNode[];
  const renamed = [{ ...code[0], data: { field: { name: 'x', type: { kind: 'boolean' } } } }] as FlowNode[];
  expect(renameInputConditions(code, renamed)).toBe(renamed);
});
