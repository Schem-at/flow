/**
 * The authored tool flows in flows/ are the reference format 3 documents.
 * Every one must load, resolve a contract, compile, and store its interface
 * in normal form.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  assertFlowFormat, compileFlow, FIELD_NAME_RE, getFlowContract, isSectionItem, normalizeInterface, validateInputs,
} from '../index.js';

const dir = join(__dirname, '../../../../flows');
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((name) => {
    const p = join(d, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.json') ? [p] : [];
  });
const files = walk(dir).map((p) => relative(dir, p)).sort();
const load = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'));

describe('authored flows', () => {
  it('ports all nine tools and six showcase examples', () => {
    expect(files).toEqual([
      'build-animation.json',
      'building-footprints.json',
      'circuit-lab.json',
      'examples/floating-sanctuary-nodes.json',
      'examples/gpu-barrel-rom.json',
      'examples/input-output-kitchen-sink.json',
      'examples/palette-gradient-studio.json',
      'examples/procedural-island-nodes.json',
      'examples/redstone-signal-analyzer.json',
      'examples/sculpted-archway-nodes.json',
      'examples/terrain-data-pipeline.json',
      'examples/voxel-dataviz-charts.json',
      'image-to-schematic.json',
      'internal/transform.json',
      'island-cabin-builder.json',
      'model-to-schematic.json',
      'sdf-playground.json',
      'skin-statue.json',
    ]);
  });

  describe.each(files)('%s', (file) => {
    const flow = load(file);

    it('is a format 3 document with no removed constructs', () => {
      expect(() => assertFlowFormat(flow)).not.toThrow();
      for (const node of flow.nodes) {
        expect(['form', 'subflow']).not.toContain(node.type);
        if (node.type === 'input' || node.type === 'file_input') {
          for (const old of ['dataType', 'widgetType', 'config', 'toolField', 'inputName', 'fieldType', 'label']) {
            expect(node.data, `${node.id}.${old}`).not.toHaveProperty(old);
          }
        }
      }
    });

    it('resolves a contract whose fields have identifier names, labels and descriptions', () => {
      const contract = getFlowContract(flow);
      expect(contract.outputs.length).toBeGreaterThan(0);
      for (const field of contract.fields) {
        expect(field.name).toMatch(FIELD_NAME_RE);
        if (!file.startsWith('internal/')) {
          expect(field.field.label, `${field.name} label`).toBeTruthy();
          expect(field.field.description, `${field.name} description`).toBeTruthy();
        }
      }
    });

    it('stores its interface in normal form, with every exposed input and output placed', () => {
      expect(flow.interface).toEqual(normalizeInterface(flow));
      const listed = flow.interface.inputs.flatMap((item: any) => (isSectionItem(item) ? item.section.items : [item])).map((r: any) => r.field);
      const inputIds = flow.nodes.filter((n: any) => n.type === 'input' || n.type === 'file_input').map((n: any) => n.id);
      expect([...listed].sort()).toEqual([...inputIds].sort());
    });

    it('compiles, and its own defaults pass validation', () => {
      const compiled = compileFlow(flow);
      const contract = getFlowContract(flow);
      expect(Object.keys(compiled.inputs).sort()).toEqual(contract.fields.map((f) => f.name).sort());
      // Fields with nothing to fall back on (an upload, a username) need a value from the caller.
      const placeholders = Object.fromEntries(
        contract.fields
          .filter((f) => f.default == null || f.default === '')
          .map((f) => [f.name, f.type.kind === 'username' ? 'Notch' : f.type.kind === 'file' ? new Uint8Array([1]) : f.default]),
      );
      expect(() => validateInputs(flow, placeholders)).not.toThrow();
    });
  });
});
