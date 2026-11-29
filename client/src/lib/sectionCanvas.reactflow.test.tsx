/**
 * The projection handed to a real React Flow: the derived card is accepted as
 * the parent of its member nodes, and whatever React Flow reports back leaves
 * the stored nodes stored nodes.
 */
import React from 'react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { ReactFlow } from '@xyflow/react';
import { FLOW_FORMAT, type FlowData } from '@flow/core';
import { useFlowStore } from '../store/flowStore';
import { SECTION_LAYOUT, SECTION_NODE_TYPE, projectCanvas } from './sectionCanvas';
import SectionNode from '../components/nodes/SectionNode';
import InputNode from '../components/nodes/InputNode';

vi.mock('../components/blocks/widgets', async (importOriginal) => ({ ...(await importOriginal<object>()), FieldWidget: ({ ariaLabel }: any) => React.createElement('input', { 'aria-label': ariaLabel, readOnly: true }) }));

beforeAll(() => {
  // jsdom has no ResizeObserver; React Flow needs one to mount.
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as Record<string, unknown>).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
});

const num = (name: string) => ({ name, type: { kind: 'number' as const, default: 1 } });
const DOC: FlowData = {
  format: FLOW_FORMAT, id: 'f', name: 'f', version: '1', createdAt: 0,
  nodes: [
    { id: 'h', type: 'input', position: { x: 10, y: 20 }, data: { field: num('height') } },
    { id: 'w', type: 'input', position: { x: 10, y: 200 }, data: { field: num('width') } },
    { id: 's', type: 'input', position: { x: 10, y: 400 }, data: { field: num('seed') } },
  ],
  edges: [],
  interface: { version: 1, inputs: [{ section: { id: 'size', label: 'Size', emitObject: true, items: [{ field: 'h' }, { field: 'w' }] } }, { field: 's' }], outputs: [] },
};
const nodeTypes = { input: InputNode, [SECTION_NODE_TYPE]: SectionNode };
const onError = vi.fn();
/** Complaints from React Flow, but for jsdom's zero-sized container (004). A child without its parent would be 005. */
const complaints = () => onError.mock.calls.filter(([code]) => code !== '004');

function Canvas() {
  const nodes = useFlowStore((s) => s.nodes);
  const edges = useFlowStore((s) => s.edges);
  const flowInterface = useFlowStore((s) => s.flowInterface);
  const selected = useFlowStore((s) => s.selectedSectionIds);
  const onNodesChange = useFlowStore((s) => s.onNodesChange);
  const canvas = React.useMemo(() => projectCanvas(nodes, flowInterface, selected), [nodes, flowInterface, selected]);
  return <div style={{ width: 800, height: 600 }}><ReactFlow nodes={canvas} edges={edges} onNodesChange={onNodesChange} nodeTypes={nodeTypes} onError={onError}/></div>;
}

describe('the section projection in React Flow', () => {
  beforeEach(() => { useFlowStore.getState().clearFlow(); onError.mockClear(); });
  afterEach(cleanup);

  it('renders the card as the parent of its members, without complaint', () => {
    useFlowStore.getState().loadFlow(DOC);
    const { container } = render(<Canvas/>);
    const node = (id: string) => container.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement;

    expect(complaints()).toEqual([]);
    expect(node('size').className).toContain(`react-flow__node-${SECTION_NODE_TYPE}`);
    expect(node('size').className).toContain('parent');
    expect(node('size').style.width).toBe(`${SECTION_LAYOUT.width}px`);
    // Members are real nodes of their own, drawn as rows of the card.
    for (const id of ['h', 'w']) expect(node(id).querySelector('[data-testid="input-row"]')).toBeTruthy();
    expect(node('s').querySelector('[data-testid="input-row"]')).toBeNull();
    // Each keeps its own port; the card has the one object port.
    expect(node('h').querySelector('[data-handleid="output"]')).toBeTruthy();
    expect(node('size').querySelectorAll('.react-flow__handle')).toHaveLength(1);
    expect(node('size').querySelector('[data-handleid="section"]')).toBeTruthy();
  });

  it('keeps the store free of anything derived through a merge, a drag and an unmerge', () => {
    useFlowStore.getState().loadFlow({ ...DOC, interface: undefined });
    const { container } = render(<Canvas/>);
    const stored = () => useFlowStore.getState().nodes;
    const clean = () => {
      expect(stored().map((n) => n.id)).toEqual(['h', 'w', 's']);
      expect(stored().some((n) => n.type === SECTION_NODE_TYPE || 'parentId' in n || 'extent' in n)).toBe(false);
    };

    let id = '';
    act(() => { id = useFlowStore.getState().mergeIntoSection(['h', 'w'])!; });
    expect(container.querySelector(`.react-flow__node[data-id="${id}"]`)).toBeTruthy();
    clean();
    expect(stored().map((n) => n.position)).toEqual([{ x: 10, y: 20 }, { x: 10, y: 200 }, { x: 10, y: 400 }]);

    act(() => useFlowStore.getState().onNodesChange([{ type: 'position', id, position: { x: 110, y: 120 }, dragging: true }]));
    clean();
    expect(stored().map((n) => n.position)).toEqual([{ x: 110, y: 120 }, { x: 110, y: 300 }, { x: 10, y: 400 }]);

    act(() => { useFlowStore.getState().unmergeSection(id); });
    expect(container.querySelector(`.react-flow__node[data-id="${id}"]`)).toBeNull();
    clean();
    expect(complaints()).toEqual([]);
  });
});
