import { describe, it, expect } from 'vitest';
import {
  normalizeInterface, mergeFields, unmergeSection, moveField, moveSection, updateSection,
  objectSections, sectionObjectType, isSectionItem, fieldOf, assertFlowFormat, FLOW_FORMAT,
} from './index.js';

const input = (id: string, name = id, extra: Record<string, unknown> = {}) => ({
  id, type: 'input', data: { field: { name, type: { kind: 'number', default: 1 } }, ...extra },
});
const output = (id: string, label = id) => ({ id, type: 'output', data: { label } });
const code = (id: string) => ({ id, type: 'code', data: { label: id } });
const flowOf = (nodes: any[], iface?: unknown, edges: any[] = []) => ({ nodes, edges, interface: iface });
const ids = (items: any[]) => items.map((i) => (isSectionItem(i) ? [i.section.id, ...i.section.items.map((r: any) => r.field)] : i.field));

describe('normalizeInterface', () => {
  it('lists every input and output ungrouped, in node order, when there is no interface', () => {
    const iface = normalizeInterface(flowOf([input('a'), code('c'), input('b'), output('o')]));
    expect(iface).toEqual({ version: 1, inputs: [{ field: 'a' }, { field: 'b' }], outputs: [{ field: 'o' }] });
  });

  it('drops dangling references, keeps the first of a duplicate, appends unlisted nodes, removes empty sections', () => {
    const iface = normalizeInterface(flowOf([input('a'), input('b'), input('c')], {
      version: 1,
      inputs: [
        { field: 'gone' },
        { section: { id: 's1', label: 'One', items: [{ field: 'b' }, { field: 'gone' }, { field: 'b' }] } },
        { section: { id: 's2', label: 'Empty', items: [{ field: 'gone' }] } },
        { field: 'b' },
      ],
      outputs: 'nonsense',
    }));
    expect(ids(iface.inputs)).toEqual([['s1', 'b'], 'a', 'c']);
    expect(iface.outputs).toEqual([]);
  });

  it('never throws on malformed input and ignores a section whose id collides with a node', () => {
    expect(() => normalizeInterface({ nodes: [] } as any)).not.toThrow();
    expect(() => normalizeInterface(flowOf([input('a')], { inputs: [null, 3, { section: null }, { section: { id: 5 } }] }))).not.toThrow();
    const iface = normalizeInterface(flowOf([input('a'), input('b')], { inputs: [{ section: { id: 'a', label: 'x', items: [{ field: 'b' }] } }] }));
    expect(ids(iface.inputs)).toEqual(['a', 'b']);
  });

  it('keeps only presentation keys that apply to the kind', () => {
    const iface = normalizeInterface(flowOf([input('a'), output('o')], {
      inputs: [{ section: { id: 's', label: 'S', columns: 2, collapsed: true, advanced: true, emitObject: true, bundle: 'zip', junk: 1, items: [{ field: 'a' }] } }],
      outputs: [{ section: { id: 't', label: 'T', emitObject: true, bundle: 'zip', columns: 9, items: [{ field: 'o' }] } }],
    }));
    expect((iface.inputs[0] as any).section).toEqual({ id: 's', label: 'S', columns: 2, collapsed: true, advanced: true, emitObject: true, items: [{ field: 'a' }] });
    expect((iface.outputs[0] as any).section).toEqual({ id: 't', label: 'T', bundle: 'zip', items: [{ field: 'o' }] });
  });
});

describe('merge and unmerge', () => {
  const flow = () => flowOf([input('a'), input('b'), input('c'), input('d')]);

  it('merges fields into a section where the first one was, leaving nodes untouched', () => {
    const f = flow();
    const nodesBefore = JSON.stringify(f.nodes);
    const iface = mergeFields(f, ['c', 'b'], 'Tower');
    expect(ids(iface.inputs)).toEqual(['a', ['section_1', 'b', 'c'], 'd']);
    expect((iface.inputs[1] as any).section.label).toBe('Tower');
    expect(JSON.stringify(f.nodes)).toBe(nodesBefore);
  });

  it('unmerge restores the original order', () => {
    const f = flow();
    const merged = mergeFields(f, ['b', 'c']);
    const back = unmergeSection({ ...f, interface: merged }, 'section_1');
    expect(back).toEqual(normalizeInterface(f));
  });

  it('pulls a field out of its old section when merging it elsewhere', () => {
    const f = flow();
    const one = mergeFields(f, ['a', 'b']);
    const two = mergeFields({ ...f, interface: one }, ['b', 'c']);
    expect(ids(two.inputs)).toEqual([['section_1', 'a'], ['section_2', 'b', 'c'], 'd']);
  });

  it('refuses to unmerge a section whose object port is wired, naming the wire', () => {
    const f = flowOf([input('a'), input('b'), code('build')], undefined, [{ source: 'section_1', sourceHandle: 'section', target: 'build', targetHandle: 'tower' }]);
    const merged = updateSection({ ...f, interface: mergeFields(f, ['a', 'b'], 'Tower') }, 'section_1', { emitObject: true });
    expect(() => unmergeSection({ ...f, interface: merged }, 'section_1')).toThrow(/Group "Tower" has 1 wire from its object port \(to build\.tower\)/);
    expect(() => updateSection({ ...f, interface: merged }, 'section_1', { emitObject: false })).toThrow(/Remove them before turning the port off/);
  });

  it('will not mix inputs and outputs, or merge a non-interface node', () => {
    const f = flowOf([input('a'), output('o'), code('c')]);
    expect(() => mergeFields(f, ['a', 'o'])).toThrow(/cannot be merged into the same group/);
    expect(() => mergeFields(f, ['a', 'c'])).toThrow(/Only input nodes or output nodes/);
  });

  it('moves fields and sections', () => {
    const f = flow();
    const merged = mergeFields(f, ['b', 'c']);
    const g = { ...f, interface: merged };
    expect(ids(moveField(g, 'd', { section: 'section_1', index: 0 }).inputs)).toEqual(['a', ['section_1', 'd', 'b', 'c']]);
    expect(ids(moveField(g, 'b', { index: 0 }).inputs)).toEqual(['b', 'a', ['section_1', 'c'], 'd']);
    expect(ids(moveSection(g, 'section_1', 0).inputs)).toEqual([['section_1', 'b', 'c'], 'a', 'd']);
  });
});

describe('object sections', () => {
  it('reports sections with emitObject and types their port by field name', () => {
    const f = flowOf([input('n1', 'height'), { id: 'n2', type: 'input', data: { field: { name: 'block', type: { kind: 'block' } } } }]);
    const iface = updateSection({ ...f, interface: mergeFields(f, ['n1', 'n2']) }, 'section_1', { emitObject: true });
    const g = { ...f, interface: iface };
    expect(objectSections(g).map((s) => s.id)).toEqual(['section_1']);
    expect(sectionObjectType(g, objectSections(g)[0])).toEqual({ kind: 'object', fields: { height: { kind: 'number', default: 1 }, block: { kind: 'block' } } });
  });
});

describe('format and fields', () => {
  it('refuses any document that is not format 3, naming what it found', () => {
    expect(() => assertFlowFormat({ format: FLOW_FORMAT })).not.toThrow();
    expect(() => assertFlowFormat({ nodes: [] })).toThrow('Unsupported flow format: found none, expected 3');
    expect(() => assertFlowFormat({ format: 2 })).toThrow('Unsupported flow format: found 2, expected 3');
    expect(() => assertFlowFormat(null)).toThrow('found none');
  });

  it('refuses an input node with no field definition', () => {
    expect(() => fieldOf({ id: 'old', type: 'input', data: { label: 'x', value: 3, dataType: 'number' } })).toThrow('Input node "old" has no field definition (data.field). This flow is not in format 3.');
  });
});
