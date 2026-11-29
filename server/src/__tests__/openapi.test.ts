import { describe, it, expect } from 'vitest';
import { extractFlowInputs, extractFlowOutputs, generateSlug } from '../services/openapi.js';
import type { FlowData, NodeData } from '@flow/core';

// ---------------------------------------------------------------------------
// Helpers to build minimal FlowData fixtures
// ---------------------------------------------------------------------------

function makeFlow(nodes: NodeData[]): FlowData {
  return {
    id: 'test-flow',
    name: 'Test Flow',
    version: '1.0.0',
    nodes,
    edges: [],
    createdAt: Date.now(),
  };
}

function makeNode(overrides: Partial<NodeData> & Pick<NodeData, 'id' | 'type'>): NodeData {
  return {
    position: { x: 0, y: 0 },
    data: {},
    ...overrides,
  } as NodeData;
}

// ---------------------------------------------------------------------------
// extractFlowInputs
// ---------------------------------------------------------------------------

const field = (id: string, def: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  makeNode({ id, type: 'input', data: { field: def, ...extra } });

describe('extractFlowInputs', () => {
  it('extracts a number field with its range, default and description', () => {
    const inputs = extractFlowInputs(makeFlow([
      field('n1', { name: 'width', description: 'Width in blocks', type: { kind: 'number', min: 1, max: 64, step: 1, default: 10 } }),
    ]));
    expect(inputs).toEqual([
      { name: 'width', type: 'number', required: false, default: 10, description: 'Width in blocks', min: 1, max: 64, step: 1, nodeId: 'n1' },
    ]);
  });

  it('reports whole-number fields as integer', () => {
    const [input] = extractFlowInputs(makeFlow([field('n1', { name: 'count', type: { kind: 'number', integer: true, default: 3 } })]));
    expect(input).toMatchObject({ name: 'count', type: 'integer', default: 3 });
  });

  it('extracts text, boolean and choice fields', () => {
    const inputs = extractFlowInputs(makeFlow([
      field('t', { name: 'title', type: { kind: 'string', default: 'hi' } }),
      field('b', { name: 'hollow', type: { kind: 'boolean', default: false } }),
      field('c', { name: 'mode', type: { kind: 'enum', options: ['solid', 'frame'], default: 'solid' } }),
    ]));
    expect(inputs.map((i) => [i.name, i.type, i.default])).toEqual([['title', 'string', 'hi'], ['hollow', 'boolean', false], ['mode', 'string', 'solid']]);
    expect(inputs[2]!.options).toEqual(['solid', 'frame']);
  });

  it('treats a file field with no bundled default as a required upload', () => {
    const [input] = extractFlowInputs(makeFlow([makeNode({ id: 'f', type: 'file_input', data: { field: { name: 'image', type: { kind: 'file', accept: ['.png'] } } } })]));
    expect(input).toEqual({ name: 'image', type: 'file', required: true, description: 'Base64 encoded file data', nodeId: 'f' });
  });

  it('honours field.required', () => {
    const [input] = extractFlowInputs(makeFlow([field('n', { name: 'seed', required: true, type: { kind: 'number', default: 1 } })]));
    expect(input!.required).toBe(true);
  });

  it('skips constant inputs', () => {
    const inputs = extractFlowInputs(makeFlow([
      field('a', { name: 'a', type: { kind: 'number', default: 1 } }, { isConstant: true, value: 9 }),
      field('b', { name: 'b', type: { kind: 'number', default: 2 } }),
    ]));
    expect(inputs.map((i) => i.name)).toEqual(['b']);
  });

  it('lists inputs in interface order', () => {
    const flow = makeFlow([
      field('a', { name: 'a', type: { kind: 'number' } }),
      field('b', { name: 'b', type: { kind: 'number' } }),
      field('c', { name: 'c', type: { kind: 'number' } }),
    ]);
    flow.interface = { version: 1, inputs: [{ field: 'c' }, { section: { id: 's', label: 'S', items: [{ field: 'a' }] } }], outputs: [] };
    expect(extractFlowInputs(flow).map((i) => i.name)).toEqual(['c', 'a', 'b']);
  });

  it('refuses an input node that has no field definition', () => {
    expect(() => extractFlowInputs(makeFlow([makeNode({ id: 'old', type: 'input', data: { label: 'x', value: 1 } })]))).toThrow('has no field definition');
  });
});

// ---------------------------------------------------------------------------
// extractFlowOutputs
// ---------------------------------------------------------------------------

describe('extractFlowOutputs', () => {
  it('extracts an output node declared as a schematic', () => {
    const flow = makeFlow([
      makeNode({
        id: 'so1',
        type: 'output',
        data: { label: 'Result Schematic', dataType: 'schematic', config: {} },
      }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      name: 'Result Schematic',
      type: 'schematic',
      nodeId: 'so1',
    });
  });

  it('extracts an output node declared as a file', () => {
    const flow = makeFlow([
      makeNode({
        id: 'fo1',
        type: 'output',
        data: { label: 'Export File', dataType: 'file', config: {} },
      }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      name: 'Export File',
      type: 'file',
      nodeId: 'fo1',
    });
  });

  it('extracts a generic output node using io definition type', () => {
    const flow = makeFlow([
      makeNode({
        id: 'o1',
        type: 'output',
        data: {
          label: 'My Output',
          io: {
            inputs: {},
            outputs: { result: { type: 'number' } },
          },
          config: {},
        },
      }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      name: 'My Output',
      type: 'number',
      nodeId: 'o1',
    });
  });

  it('falls back to "any" when output node has no io definition', () => {
    const flow = makeFlow([
      makeNode({
        id: 'o2',
        type: 'output',
        data: { label: 'Unknown', config: {} },
      }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs[0]!.type).toBe('any');
  });

  it('extracts viewer node with passthrough as output', () => {
    const flow = makeFlow([
      makeNode({
        id: 'v1',
        type: 'viewer',
        data: { label: 'Preview', config: { passthrough: true } },
      }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      name: 'Preview',
      type: 'any',
      nodeId: 'v1',
    });
  });

  it('does NOT extract viewer node without passthrough', () => {
    const flow = makeFlow([
      makeNode({
        id: 'v2',
        type: 'viewer',
        data: { label: 'View Only', config: {} },
      }),
    ]);

    const outputs = extractFlowOutputs(flow);
    // Should return default result since no explicit output found
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.nodeId).toBe('default');
  });

  it('returns a default "result" output when no output nodes exist', () => {
    const flow = makeFlow([
      makeNode({ id: 'code1', type: 'code', data: { config: {} } }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      name: 'result',
      type: 'object',
      nodeId: 'default',
    });
  });

  it('extracts multiple output nodes', () => {
    const flow = makeFlow([
      makeNode({ id: 'o1', type: 'output', data: { label: 'A', config: {} } }),
      makeNode({ id: 'o2', type: 'output', data: { label: 'B', config: {} } }),
      makeNode({ id: 'o3', type: 'output', data: { label: 'C', config: {} } }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs).toHaveLength(3);
    expect(outputs.map((o) => o.name)).toEqual(['A', 'B', 'C']);
  });

  it('uses node id as name when label is absent', () => {
    const flow = makeFlow([
      makeNode({ id: 'output-xyz', type: 'output', data: { config: {} } }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs[0]!.name).toBe('output-xyz');
  });

  it('includes description from config', () => {
    const flow = makeFlow([
      makeNode({
        id: 'o1',
        type: 'output',
        data: { label: 'Described', config: { description: 'Important result' } },
      }),
    ]);

    const outputs = extractFlowOutputs(flow);
    expect(outputs[0]!.description).toBe('Important result');
  });
});

// ---------------------------------------------------------------------------
// generateSlug
// ---------------------------------------------------------------------------

describe('generateSlug', () => {
  it('converts "My Flow" to "my-flow"', () => {
    expect(generateSlug('My Flow')).toBe('my-flow');
  });

  it('converts "Hello World 123" to "hello-world-123"', () => {
    expect(generateSlug('Hello World 123')).toBe('hello-world-123');
  });

  it('strips leading and trailing dashes from "---test---"', () => {
    expect(generateSlug('---test---')).toBe('test');
  });

  it('truncates to 64 characters', () => {
    const long = 'a'.repeat(100);
    const slug = generateSlug(long);
    expect(slug.length).toBe(64);
    expect(slug).toBe('a'.repeat(64));
  });

  it('handles special characters: "Special @#$ chars!" -> "special-chars"', () => {
    expect(generateSlug('Special @#$ chars!')).toBe('special-chars');
  });

  it('returns empty string for empty input', () => {
    expect(generateSlug('')).toBe('');
  });

  it('collapses multiple non-alphanumeric characters into a single dash', () => {
    expect(generateSlug('a   b')).toBe('a-b');
    expect(generateSlug('a---b')).toBe('a-b');
  });

  it('handles purely special-character input', () => {
    expect(generateSlug('@#$%^&')).toBe('');
  });

  it('handles mixed case and numbers', () => {
    expect(generateSlug('CamelCase42Name')).toBe('camelcase42name');
  });

  it('truncates after slug transformation', () => {
    // 60 chars of valid slug + some trailing special chars that become dashes then get stripped
    const input = 'a'.repeat(60) + ' ' + 'b'.repeat(60);
    const slug = generateSlug(input);
    expect(slug.length).toBeLessThanOrEqual(64);
  });
});
