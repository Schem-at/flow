import { expect, it } from 'vitest';
import { validateInputs } from './validate';
import image from '../../../../flows/image-to-schematic.json';
import sdf from '../../../../flows/sdf-playground.json';

it('normalizes multipart numeric and boolean fields before graph execution', () => {
  expect(validateInputs(image, { file: new Uint8Array(1), width: '8', dither: '0' })).toMatchObject({ width: 8, dither: false });
});
it('rejects non-finite or oversized values independently of the form widget', () => {
  expect(() => validateInputs(image, { width: 'Infinity', file: new Uint8Array(1) })).toThrow('allowed range');
  expect(() => validateInputs(sdf, { radius: 100000 })).toThrow('allowed range');
});

it('checks visibility against defaults even when the dependency follows the field', () => {
  const graph = { nodes: [
    { id: 'light', type: 'input', data: { field: { name: 'light', type: { kind: 'number', max: 1, default: 100 }, when: { field: 'shading', is: 'directional' } } } },
    { id: 'shading', type: 'input', data: { field: { name: 'shading', type: { kind: 'string', default: 'directional' } } } },
  ] };
  expect(() => validateInputs(graph, {})).toThrow('light is outside the allowed range');
  expect(() => validateInputs(graph, { shading: 'flat' })).not.toThrow();
});
