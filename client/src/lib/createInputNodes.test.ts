import { beforeEach, describe, expect, it } from 'vitest';
import { FLOW_FORMAT, getFlowContract, type BlockContract } from '@flow/core';
import { useFlowStore } from '../store/flowStore';
import { createInputNodesForNode, missingWidgetableInputs } from './createInputNodes';

const CONTRACT: BlockContract = {
  inputs: {
    height: { kind: 'number', widget: 'slider', min: 1, max: 64, step: 2, default: 8 },
    mode: { kind: 'enum', options: ['flat', 'gable'], default: 'gable' },
    hollow: { kind: 'boolean', default: true },
    shape: { kind: 'schematic' },
  },
  outputs: {},
};
const load = (extraNodes: any[] = [], edges: any[] = []) => useFlowStore.getState().loadFlow({
  format: FLOW_FORMAT, id: 'f', name: 'f', version: '1', createdAt: 0, edges,
  nodes: [{ id: 'build', type: 'code', position: { x: 400, y: 0 }, data: { label: 'Build', code: '', contract: CONTRACT } }, ...extraNodes],
});
const inputs = () => useFlowStore.getState().nodes.filter((n) => n.type === 'input');

describe('createInputNodesForNode', () => {
  beforeEach(() => useFlowStore.getState().clearFlow());

  it("seeds each field from the script contract's type, keeping default and constraints", () => {
    load();
    expect(createInputNodesForNode('build')).toBe(3);
    expect(inputs().map((n) => n.data)).toEqual([
      { field: { name: 'height', type: { kind: 'number', widget: 'slider', min: 1, max: 64, step: 2, default: 8 } } },
      { field: { name: 'mode', type: { kind: 'enum', options: ['flat', 'gable'], default: 'gable' } } },
      { field: { name: 'hollow', type: { kind: 'boolean', default: true } } },
    ]);
  });

  it('writes nothing but the field: no canvas value, no copy of the type elsewhere', () => {
    load();
    createInputNodesForNode('build');
    for (const node of inputs()) expect(Object.keys(node.data)).toEqual(['field']);
  });

  it('wires each new input to the port it was made for', () => {
    load();
    createInputNodesForNode('build');
    const { edges, nodes } = useFlowStore.getState();
    expect(edges.map((e) => [nodes.find((n) => n.id === e.source)?.data.field?.name, e.sourceHandle, e.target, e.targetHandle])).toEqual([
      ['height', 'output', 'build', 'height'],
      ['mode', 'output', 'build', 'mode'],
      ['hollow', 'output', 'build', 'hollow'],
    ]);
    expect(getFlowContract({ nodes, edges }).defaults).toEqual({ height: 8, mode: 'gable', hollow: true });
  });

  it('skips connected ports and names around the fields already in the flow', () => {
    load(
      [
        { id: 'h', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'height', type: { kind: 'number' } } } },
        { id: 'm', type: 'input', position: { x: 0, y: 0 }, data: { field: { name: 'mode', type: { kind: 'string' } } } },
      ],
      [{ id: 'e', source: 'h', target: 'build', sourceHandle: 'output', targetHandle: 'height' }],
    );
    expect(createInputNodesForNode('build')).toBe(2);
    const { nodes, edges } = useFlowStore.getState();
    expect(nodes.filter((n) => n.type === 'input').map((n) => n.data.field?.name)).toEqual(['height', 'mode', 'mode_2', 'hollow']);
    expect(() => getFlowContract({ nodes, edges })).not.toThrow();
    // The handle is still the port name, whatever the field ended up being called.
    expect(edges.map((e) => e.targetHandle)).toEqual(['height', 'mode', 'hollow']);
  });

  it('offers only the kinds a widget can supply', () => {
    expect(missingWidgetableInputs(CONTRACT, new Set(['hollow'])).map(([name]) => name)).toEqual(['height', 'mode']);
  });
});
