import { describe, it, expect } from 'vitest';
import { compileFlow, type FlowLike } from '@flow/core';
import {
  collectFlowInputs,
  collectOutputNames,
  traceValueToCache,
  isFlowInputNode,
  type TracePlanNode,
} from './tracePlan';

const num = (id: string, name: string, def: number, extra: Record<string, unknown> = {}): TracePlanNode =>
  ({ id, type: 'input', data: { field: { name, type: { kind: 'number', default: def } }, ...extra } });

describe('tracePlan: collectFlowInputs', () => {
  it('keys inputs by field name and starts from each default', () => {
    expect(collectFlowInputs([num('a', 'x', 1), num('b', 'y', 2)])).toEqual({ x: 1, y: 2 });
  });

  it('prefers the value on the canvas over the default', () => {
    const nodes = [num('a', 'x', 1, { value: 40 }), num('b', 'y', 2)];
    expect(collectFlowInputs(nodes)).toEqual({ x: 40, y: 2 });
  });

  it('takes a falsy canvas value (0, false, empty text, null) as set; only undefined falls back', () => {
    const nodes: TracePlanNode[] = [
      num('a', 'zero', 5, { value: 0 }),
      { id: 'b', type: 'input', data: { field: { name: 'flag', type: { kind: 'boolean', default: true } }, value: false } },
      { id: 'c', type: 'input', data: { field: { name: 'text', type: { kind: 'string', default: 'hi' } }, value: '' } },
      { id: 'd', type: 'input', data: { field: { name: 'file', type: { kind: 'file', default: { bytes: 1 } } }, value: null } },
      num('e', 'unset', 5, { value: undefined }),
    ];
    expect(collectFlowInputs(nodes)).toEqual({ zero: 0, flag: false, text: '', file: null, unset: 5 });
  });

  it('leaves constants out: they are baked into the flow, not passed in', () => {
    expect(collectFlowInputs([num('a', 'x', 1, { isConstant: true, value: 3 }), num('b', 'y', 2)])).toEqual({ y: 2 });
  });

  it('refuses two fields with one name instead of renaming one', () => {
    expect(() => collectFlowInputs([num('a', 'x', 1), num('b', 'x', 2)])).toThrow(/Duplicate input name "x"/);
  });

  it('a file field starts from the file bundled as its default', () => {
    const nodes: TracePlanNode[] = [
      { id: 'f', type: 'file_input', data: { field: { name: 'f', type: { kind: 'file', default: { bytes: 1 } } } } },
    ];
    expect(collectFlowInputs(nodes)).toEqual({ f: { bytes: 1 } });
  });

  it('isFlowInputNode matches input/file_input only', () => {
    expect(isFlowInputNode({ id: '1', type: 'input', data: { field: { name: '_1', type: { kind: 'string' } } } })).toBe(true);
    expect(isFlowInputNode({ id: '2', type: 'file_input', data: { field: { name: '_2', type: { kind: 'file' } } } })).toBe(true);
    expect(isFlowInputNode({ id: '3', type: 'constant', data: {} })).toBe(false);
    expect(isFlowInputNode({ id: '4', type: 'code', data: {} })).toBe(false);
  });
});

describe('tracePlan: collectOutputNames', () => {
  it('names output nodes by label, de-duping, matching compileFlow', () => {
    const nodes: TracePlanNode[] = [
      { id: 'o1', type: 'output', data: { label: 'routed' } },
      { id: 'o2', type: 'output', data: { label: 'routed' } },
      { id: 'o3', type: 'output', data: {} }, // → 'output'
      { id: 'c', type: 'code', data: {} },
    ];
    const names = collectOutputNames(nodes);
    expect(names.get('o1')).toBe('routed');
    expect(names.get('o2')).toBe('routed_2');
    expect(names.get('o3')).toBe('output');
    expect(names.has('c')).toBe(false);
  });
});

describe('tracePlan: traceValueToCache', () => {
  it('wraps primitives as { output, default }', () => {
    expect(traceValueToCache(70)).toEqual({ output: 70, default: 70 });
  });
  it('spreads objects and adds a default alias', () => {
    const v = { y: 5 };
    expect(traceValueToCache(v)).toEqual({ y: 5, default: v });
  });
  it('wraps arrays as { output, default }', () => {
    const v = [1, 2, 3];
    expect(traceValueToCache(v)).toEqual({ output: v, default: v });
  });
});

describe('tracePlan: name derivation matches compileFlow', () => {
  const ROUTE = `type Inputs = { a: number };
type Outputs = { sum: number };
function generate(inputs) { return { sum: inputs.a + 100 }; }
`;
  const contract = {
    inputs: { a: { kind: 'number' as const } },
    outputs: { sum: { kind: 'number' as const } },
  };

  const flow: FlowLike = {
    nodes: [
      { id: 'in', type: 'input', data: { field: { name: 'base', type: { kind: 'number', default: 7 } } } },
      { id: 'add', type: 'code', data: { label: 'Add', code: ROUTE, contract } },
      { id: 'out', type: 'output', data: { label: 'total' } },
    ],
    edges: [
      { source: 'in', target: 'add', sourceHandle: 'output', targetHandle: 'a' },
      { source: 'add', target: 'out', sourceHandle: 'sum', targetHandle: 'input' },
    ],
  };

  it('input names feed compileFlow.inputs and output names index compileFlow.outputs', () => {
    const planNodes = flow.nodes as unknown as TracePlanNode[];
    const inputs = collectFlowInputs(planNodes);
    expect(inputs).toEqual({ base: 7 });

    const compiled = compileFlow(flow, { trace: true });
    // compileFlow baked the same input name…
    expect(Object.keys(compiled.inputs)).toEqual(['base']);
    // …and exposes the same output name our map indexes by.
    const outNames = collectOutputNames(planNodes);
    expect(outNames.get('out')).toBe('total');
    expect(compiled.outputs).toContain('total');
  });
});
