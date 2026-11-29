/**
 * The legacy node types (number_input, schematic_output, …) no longer exist in
 * the editor. A stored flow that still uses them must be rewritten to current
 * nodes when it is loaded, or its nodes would render as unknown types.
 */
import { describe, it, expect } from 'vitest';
import { useFlowStore } from './flowStore';
import { nodeTypes } from '../components/nodes';

const LEGACY = [
  'static_input', 'number_input', 'text_input', 'boolean_input', 'select_input',
  'file_output', 'schematic_input', 'schematic_output', 'schematic_viewer',
];

describe('legacy node types', () => {
  it('are not registered with the canvas', () => {
    for (const type of LEGACY) expect(Object.keys(nodeTypes)).not.toContain(type);
  });

  it('are rewritten to current nodes when a stored flow is loaded', () => {
    const at = { x: 0, y: 0 };
    useFlowStore.getState().loadFlow({
      id: 'f',
      name: 'old',
      version: '1.0.0',
      createdAt: 0,
      nodes: [
        { id: 'n', type: 'number_input', position: at, data: { label: 'w', value: 3 } },
        { id: 's', type: 'schematic_input', position: at, data: {} },
        { id: 'v', type: 'schematic_viewer', position: at, data: {} },
        { id: 'o', type: 'schematic_output', position: at, data: {} },
        { id: 'fo', type: 'file_output', position: at, data: {} },
      ],
      edges: [
        { id: 'e1', source: 's', target: 'v' },
        { id: 'e2', source: 'v', target: 'o' },
      ],
    } as never);

    const { nodes, edges } = useFlowStore.getState();
    expect(nodes.map((n) => n.type)).toEqual(['input', 'input', 'preview', 'output', 'output']);
    expect(nodes[0].data).toMatchObject({ label: 'w', value: 3, dataType: 'number' });
    for (const edge of edges) {
      expect(edge).toMatchObject({ sourceHandle: 'output', targetHandle: 'input' });
    }
  });
});
