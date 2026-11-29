/**
 * The store carries the flow's interface (`flow.interface`) and reads and
 * writes format 3 only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { FLOW_FORMAT, getFlowContract, normalizeInterface, type FlowData, type FlowInterface } from '@flow/core';
import { useFlowStore } from './flowStore';

const field = (name: string, def = 1) => ({ name, type: { kind: 'number' as const, default: def } });
const doc = (extra: Partial<FlowData> = {}): FlowData => ({
  format: FLOW_FORMAT,
  id: 'f1',
  name: 'Tower',
  version: '1.0.0',
  createdAt: 0,
  nodes: [
    { id: 'h', type: 'input', position: { x: 0, y: 0 }, data: { field: field('height', 8) } },
    { id: 'w', type: 'input', position: { x: 0, y: 100 }, data: { field: field('width', 4) } },
    { id: 's', type: 'input', position: { x: 0, y: 200 }, data: { field: field('seed', 7) } },
  ],
  edges: [],
  ...extra,
});
const INTERFACE: FlowInterface = {
  version: 1,
  inputs: [
    { field: 's' },
    { section: { id: 'size', label: 'Size', description: 'In blocks.', columns: 3, collapsed: true, items: [{ field: 'w' }, { field: 'h' }] } },
  ],
  outputs: [],
};

describe('flowStore: interface and format', () => {
  beforeEach(() => useFlowStore.getState().clearFlow());

  it('loads the interface and writes it back, with format 3', () => {
    useFlowStore.getState().loadFlow(doc({ interface: INTERFACE }));
    expect(useFlowStore.getState().flowInterface).toEqual(INTERFACE);

    const saved = useFlowStore.getState().exportFlow();
    expect(saved.format).toBe(3);
    expect(saved.interface).toEqual(INTERFACE);
    // What is saved is a document the store accepts again, unchanged.
    const reloaded = JSON.parse(JSON.stringify(saved)) as FlowData;
    useFlowStore.getState().clearFlow();
    useFlowStore.getState().loadFlow(reloaded);
    expect(useFlowStore.getState().exportFlow().interface).toEqual(INTERFACE);
    expect(getFlowContract(reloaded).fields.map((f) => f.name)).toEqual(['seed', 'width', 'height']);
  });

  it('a flow without an interface stays without one, and still saves format 3', () => {
    useFlowStore.getState().loadFlow(doc());
    const saved = useFlowStore.getState().exportFlow();
    expect(saved.format).toBe(3);
    expect('interface' in saved).toBe(false);
  });

  it('writes the interface consistent with the nodes: a deleted node leaves it', () => {
    useFlowStore.getState().loadFlow(doc({ interface: INTERFACE }));
    useFlowStore.getState().deleteNode('w');
    const saved = useFlowStore.getState().exportFlow();
    expect(saved.interface).toEqual(normalizeInterface(saved));
    expect(JSON.stringify(saved.interface)).not.toContain('"w"');
    expect(saved.interface!.inputs).toEqual([{ field: 's' }, { section: { ...(INTERFACE.inputs[1] as any).section, items: [{ field: 'h' }] } }]);
  });

  it('clearFlow drops the interface, and loading another flow replaces it', () => {
    useFlowStore.getState().loadFlow(doc({ interface: INTERFACE }));
    useFlowStore.getState().loadFlow(doc());
    expect(useFlowStore.getState().flowInterface).toBeUndefined();
    useFlowStore.getState().loadFlow(doc({ interface: INTERFACE }));
    useFlowStore.getState().clearFlow();
    expect(useFlowStore.getState().flowInterface).toBeUndefined();
  });

  describe('refuses any other format, whole', () => {
    const loaded = () => useFlowStore.getState().loadFlow(doc({ name: 'Kept', interface: INTERFACE }));
    const untouched = () => {
      const state = useFlowStore.getState();
      expect(state.flowName).toBe('Kept');
      expect(state.nodes.map((n) => n.id)).toEqual(['h', 'w', 's']);
      expect(state.flowInterface).toEqual(INTERFACE);
    };

    it('a document with no format', () => {
      loaded();
      const { format: _format, ...old } = doc({ name: 'Old' });
      expect(() => useFlowStore.getState().loadFlow(old as FlowData)).toThrow(/Unsupported flow format: found none, expected 3/);
      untouched();
    });

    it('a document in an older format', () => {
      loaded();
      expect(() => useFlowStore.getState().loadFlow(doc({ name: 'Old', format: 2 }))).toThrow(/found 2, expected 3/);
      untouched();
    });

    it('a document that claims format 3 but has an input node without a field', () => {
      loaded();
      const old = doc({ name: 'Old', nodes: [{ id: 'x', type: 'input', position: { x: 0, y: 0 }, data: { label: 'x', value: 1 } }] });
      expect(() => useFlowStore.getState().loadFlow(old)).toThrow(/Input node "x" has no field definition.*format 3/);
      untouched();
    });
  });

  it('grouping a selection of inputs merges them into a section: no form node, no group node', () => {
    useFlowStore.getState().loadFlow(doc());
    const id = useFlowStore.getState().groupSelected(['h', 'w']);
    const types = useFlowStore.getState().nodes.map((n) => n.type);
    expect(types).toEqual(['input', 'input', 'input']);
    expect(useFlowStore.getState().exportFlow().interface!.inputs[0]).toEqual({ section: { id, label: 'Group', items: [{ field: 'h' }, { field: 'w' }] } });
  });
});

describe('flowStore: canvas value versus default', () => {
  beforeEach(() => {
    useFlowStore.getState().clearFlow();
    useFlowStore.getState().loadFlow(doc());
  });
  const output = (id: string) => (useFlowStore.getState().nodeCache[id]?.output as { output?: unknown } | undefined)?.output;
  const node = (id: string) => useFlowStore.getState().nodes.find((n) => n.id === id)!;

  it('a canvas value is what the node emits; clearing it goes back to the default', () => {
    useFlowStore.getState().updateNodeData('h', { value: 20 });
    expect(output('h')).toBe(20);
    expect(node('h').data.field?.type).toEqual({ kind: 'number', default: 8 });

    useFlowStore.getState().updateNodeData('h', { value: undefined });
    expect(output('h')).toBe(8);
    expect(node('h').data.value).toBeUndefined();
  });

  it('changing the default re-emits it while no canvas value is set', () => {
    useFlowStore.getState().updateNodeData('h', { field: field('height', 12) });
    expect(output('h')).toBe(12);
  });

  it('the canvas value is not saved as the default, and is saved as the canvas value', () => {
    useFlowStore.getState().updateNodeData('h', { value: 20 });
    const saved = JSON.parse(JSON.stringify(useFlowStore.getState().exportFlow())) as FlowData;
    expect(saved.nodes[0].data).toEqual({ field: field('height', 8), value: 20 });
    expect(getFlowContract(saved).defaults.height).toBe(8);
  });
});
