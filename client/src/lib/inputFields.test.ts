import { describe, expect, it } from 'vitest';
import { FIELD_NAME_RE, fieldDefault, getFlowContract } from '@flow/core';
import { copiedInputData, fieldFromType, fieldNamesIn, newInputField, newInputNodeData, toFieldName, uniqueFieldName } from './inputFields';

describe('newInputField', () => {
  it('starts each kind with a typed default and a readable label', () => {
    expect(newInputField('number')).toEqual({ name: 'number', label: 'Number', type: { kind: 'number', default: 0 } });
    expect(newInputField('string')).toEqual({ name: 'text', label: 'Text', type: { kind: 'string', default: '' } });
    expect(newInputField('boolean')).toEqual({ name: 'toggle', label: 'Toggle', type: { kind: 'boolean', default: false } });
    expect(newInputField('file').type).toEqual({ kind: 'file' });
  });

  it('numbers the name when it is taken: number, number_2, number_3', () => {
    expect(newInputField('number', ['number']).name).toBe('number_2');
    expect(newInputField('number', ['number', 'number_2'])).toMatchObject({ name: 'number_3', label: 'Number 3' });
  });

  it('never shares the type object between two fields', () => {
    const a = newInputField('number'), b = newInputField('number', [a.name]);
    expect(a.type).not.toBe(b.type);
  });

  it('gives nodes a contract accepts, however many are added', () => {
    const nodes: Array<{ id: string; type: string; data: Record<string, any> }> = [];
    for (const kind of ['number', 'number', 'string', 'boolean', 'number'] as const) {
      nodes.push({ id: `n${nodes.length}`, type: 'input', data: { field: newInputField(kind, fieldNamesIn(nodes)) } });
    }
    expect(getFlowContract({ nodes }).fields.map((f) => f.name)).toEqual(['number', 'number_2', 'text', 'toggle', 'number_3']);
  });
});

describe('fieldFromType', () => {
  it('keeps the whole type: constraints, options and default', () => {
    const type = { kind: 'number', min: 1, max: 64, step: 2, default: 8, widget: 'slider' } as const;
    const field = fieldFromType('height', type);
    expect(field).toEqual({ name: 'height', type });
    expect(fieldDefault(field)).toBe(8);
    expect(fieldFromType('mode', { kind: 'enum', options: ['a', 'b'], default: 'b' }).type).toEqual({ kind: 'enum', options: ['a', 'b'], default: 'b' });
  });

  it('turns any text into a unique identifier and keeps the text as the label', () => {
    expect(fieldFromType('Wall height (m)', { kind: 'number' })).toEqual({ name: 'Wall_height_m', label: 'Wall height (m)', type: { kind: 'number' } });
    expect(fieldFromType('size', { kind: 'number' }, ['size']).name).toBe('size_2');
    expect(fieldFromType('9lives', { kind: 'number' }).name).toBe('_9lives');
    expect(fieldFromType('???', { kind: 'string' }).name).toBe('input');
  });
});

describe('names', () => {
  it('toFieldName always yields an identifier', () => {
    for (const text of ['a b', ' x ', '1', '', 'é', 'ok_name', '__proto__x']) expect(toFieldName(text)).toMatch(FIELD_NAME_RE);
  });
  it('uniqueFieldName leaves a free name alone', () => {
    expect(uniqueFieldName('a', ['b'])).toBe('a');
    expect(uniqueFieldName('a', ['a', 'a_2'])).toBe('a_3');
  });
  it('fieldNamesIn reads input nodes only, constants included', () => {
    expect(fieldNamesIn([
      { id: '1', type: 'input', data: { field: { name: 'a', type: { kind: 'number' } } } },
      { id: '2', type: 'file_input', data: { isConstant: true, field: { name: 'b', type: { kind: 'file' } } } },
      { id: '3', type: 'code', data: { field: { name: 'c' } } },
      { id: '4', type: 'input', data: {} as Record<string, any> },
    ])).toEqual(['a', 'b']);
  });
});

describe('node data', () => {
  const height = { field: { name: 'height', label: 'Height', type: { kind: 'number' as const, min: 1, default: 8 } }, value: 12 };

  it('newInputNodeData is a field and nothing else, named against the flow', () => {
    const nodes = [{ id: 'a', type: 'input', data: { field: { name: 'number', type: { kind: 'number' as const } } } }];
    expect(newInputNodeData('number', nodes)).toEqual({ field: { name: 'number_2', label: 'Number 2', type: { kind: 'number', default: 0 } } });
  });

  it('a copy keeps the definition and the canvas value under a free name', () => {
    const copy = copiedInputData(height, ['height']);
    expect(copy).toEqual({ ...height, field: { ...height.field, name: 'height_2' } });
    expect(height.field.name).toBe('height');
    expect(copiedInputData(height, ['height', 'height_2']).field.name).toBe('height_3');
  });

  it('a copy into a flow where the name is free keeps it', () => {
    expect(copiedInputData(height, ['width']).field.name).toBe('height');
  });
});
