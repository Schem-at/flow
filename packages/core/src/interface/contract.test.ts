import { describe, it, expect } from 'vitest';
import { getFlowContract, mergeFields, updateSection } from './index.js';

const input = (id: string, field: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, type: 'input', data: { field, ...extra } });
const num = (name: string, extra: Record<string, unknown> = {}) => ({ name, type: { kind: 'number', default: 8, min: 3, max: 64, ...extra } });

describe('getFlowContract', () => {
  it('orders fields by the interface and resolves sections', () => {
    const flow: any = {
      nodes: [
        input('n1', { ...num('height'), label: 'Tower height', description: 'How tall' }),
        input('n2', { name: 'block', type: { kind: 'block', default: 'minecraft:stone' } }),
        input('n3', { name: 'seed', type: { kind: 'number', default: 1, integer: true } }),
        { id: 'c', type: 'code', data: {} },
        { id: 'o', type: 'output', data: { label: 'tower' } },
      ],
      edges: [{ source: 'c', target: 'o' }],
    };
    flow.interface = updateSection({ ...flow, interface: mergeFields(flow, ['n2', 'n1'], 'Tower') }, 'section_1', { description: 'Size and material', columns: 2 });
    flow.interface = { ...flow.interface, inputs: [flow.interface.inputs[1], flow.interface.inputs[0]] };
    const contract = getFlowContract(flow);
    expect(contract.fields.map((f) => f.name)).toEqual(['seed', 'height', 'block']);
    expect(contract.fields.map((f) => f.section)).toEqual([undefined, 'section_1', 'section_1']);
    expect(contract.defaults).toEqual({ seed: 1, height: 8, block: 'minecraft:stone' });
    expect(contract.interface.inputs[1]).toMatchObject({ section: { id: 'section_1', label: 'Tower', description: 'Size and material', columns: 2 } });
    expect(contract.outputs.map((o) => o.name)).toEqual(['tower']);
    expect(contract.interface.outputs).toEqual([{ output: { name: 'tower', nodeId: 'o', dataType: undefined } }]);
    expect(Object.keys(contract.schema.properties)).toEqual(['seed', 'height', 'block']);
    expect(contract.schema.additionalProperties).toBe(false);
    expect(contract.schema.properties.height).toMatchObject({ title: 'Tower height', description: 'How tall', default: 8 });
    expect(contract.schema.properties.seed.anyOf[0]).toEqual({ type: 'integer' });
    expect(contract.schema['x-interface'].inputs).toEqual([
      { field: 'seed' },
      { section: { id: 'section_1', label: 'Tower', description: 'Size and material', columns: 2, fields: ['height', 'block'] } },
    ]);
  });

  it('leaves constants out, and drops a section that only holds constants', () => {
    const flow: any = { nodes: [input('a', num('a'), { isConstant: true }), input('b', num('b'))], edges: [] };
    flow.interface = mergeFields(flow, ['a']);
    const contract = getFlowContract(flow);
    expect(contract.fields.map((f) => f.name)).toEqual(['b']);
    expect(contract.interface.inputs).toHaveLength(1);
  });

  it('rejects duplicate, invalid and reserved names, naming the nodes', () => {
    expect(() => getFlowContract({ nodes: [input('n1', num('size')), input('n2', num('size'))] })).toThrow('Duplicate input name "size" on nodes "n1" and "n2"');
    expect(() => getFlowContract({ nodes: [input('n1', num('block size'))] })).toThrow('Invalid input name "block size" on node "n1"');
    expect(() => getFlowContract({ nodes: [input('n1', num('constructor'))] })).toThrow('Reserved input name "constructor" on node "n1"');
  });

  it('requires a condition to name a real input, and encodes it in the schema', () => {
    const cond = (field: string) => ({ nodes: [input('m', { name: 'mode', type: { kind: 'enum', options: ['a', 'b'] } }), input('x', { ...num('extra'), required: true, when: { field, is: 'b' } })] });
    expect(() => getFlowContract(cond('nope'))).toThrow('Unknown condition input "nope" on input "extra"');
    const schema = getFlowContract(cond('mode')).schema;
    expect(schema.required).toEqual([]);
    expect(schema.allOf[0].if).toEqual({ properties: { mode: { const: 'b' } }, required: ['mode'] });
    expect(schema.allOf[0].then.required).toEqual(['extra']);
  });

  it('refuses an input node without a field definition', () => {
    expect(() => getFlowContract({ nodes: [{ id: 'old', type: 'input', data: { label: 'x', value: 1 } }] })).toThrow('Input node "old" has no field definition');
  });
});
