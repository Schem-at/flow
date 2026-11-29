/**
 * What outputs download as, and a section of them as one zip. No React here:
 * this is the code the viewers' download buttons and the section's
 * "Download <Label>.zip" both go through.
 */
import { describe, it, expect } from 'vitest';
import { readZipArchive } from '@flow/core';
import { bundleFiles, bundleOutputs, outputFile, uniqueFileNames, zipFileName } from './outputBundle';

const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
const schem = (bytes: number[], format = 'schem') => ({ format, data: Uint8Array.from(bytes) });

describe('outputFile', () => {
  it('names text .txt and anything else .json', () => {
    expect(outputFile('notes', 'hello')!.name).toBe('notes.txt');
    expect(text(outputFile('notes', 'hello')!.bytes)).toBe('hello');
    expect(outputFile('stats', { blocks: 3 })!.name).toBe('stats.json');
    expect(JSON.parse(text(outputFile('stats', { blocks: 3 })!.bytes))).toEqual({ blocks: 3 });
  });

  it('names a file by its own name, else by the output and its format', () => {
    expect(outputFile('pack', { format: 'zip', data: Uint8Array.from([1, 2]) })!.name).toBe('pack.zip');
    expect(outputFile('pack', { format: 'zip', data: Uint8Array.from([1, 2]), metadata: { name: 'my-pack.zip' } })!.name).toBe('my-pack.zip');
    expect(outputFile('raw', Uint8Array.from([9]))!.name).toBe('raw.bin');
    expect(Array.from(outputFile('pack', { format: 'zip', data: 'AQI=' })!.bytes)).toEqual([1, 2]);
  });

  it('names a schematic by its format, from its bytes or from the data behind its handle', () => {
    expect(outputFile('Tower', schem([1, 2, 3], 'litematic'))).toEqual({ name: 'Tower.litematic', bytes: Uint8Array.from([1, 2, 3]) });
    expect(outputFile('Tower', { _schematicHandle: 'h1' }, schem([4, 5]))).toEqual({ name: 'Tower.schem', bytes: Uint8Array.from([4, 5]) });
  });

  it('has no file for nothing, for a handle not resolved, or for a value with its own viewer', () => {
    expect(outputFile('a', undefined)).toBeNull();
    expect(outputFile('a', null)).toBeNull();
    expect(outputFile('a', { _schematicHandle: 'h1' })).toBeNull();
    expect(outputFile('a', { metadata: { nativeType: 'BuildAnimation' }, id: 'x' })).toBeNull();
    expect(outputFile('a', { kind: 'chart', labels: ['x'], values: [1] })).toBeNull();
  });
});

describe('uniqueFileNames', () => {
  it('numbers the repeats before the extension, whatever their case', () => {
    const files = ['a.txt', 'a.txt', 'A.txt', 'a_2.txt', 'plain', 'plain'].map((name) => ({ name, bytes: new Uint8Array() }));
    expect(uniqueFileNames(files).map((f) => f.name)).toEqual(['a.txt', 'a_2.txt', 'A_3.txt', 'a_2_2.txt', 'plain', 'plain_2']);
  });
});

describe('zipFileName', () => {
  it('is the label, made safe as a file name', () => {
    expect(zipFileName('Build files')).toBe('Build files.zip');
    expect(zipFileName('a/b: c?')).toBe('a_b_ c_.zip');
    expect(zipFileName('  ')).toBe('outputs.zip');
  });
});

describe('bundleOutputs', () => {
  it('zips the outputs of a section, each under the name of its own download', () => {
    const zip = bundleOutputs([
      { name: 'Tower', value: schem([1, 2, 3]) },
      { name: 'Materials', value: 'stone,64' },
      { name: 'Report', value: { blocks: 3 } },
    ])!;
    const entries = readZipArchive(zip);
    expect([...entries.keys()]).toEqual(['Tower.schem', 'Materials.txt', 'Report.json']);
    expect(Array.from(entries.get('Tower.schem')!)).toEqual([1, 2, 3]);
    expect(text(entries.get('Materials.txt'))).toBe('stone,64');
    expect(JSON.parse(text(entries.get('Report.json')))).toEqual({ blocks: 3 });
  });

  it('gives entries that would share a name unique ones, and loses none', () => {
    const named = (n: number) => ({ format: 'schem', data: Uint8Array.from([n]), metadata: { name: 'build.schem' } });
    const zip = bundleOutputs([
      { name: 'first', value: { format: 'nbt2', data: Uint8Array.from([1]), metadata: { name: 'build.dat' } } },
      { name: 'second', value: { format: 'nbt2', data: Uint8Array.from([2]), metadata: { name: 'build.dat' } } },
      { name: 'third', value: { format: 'nbt2', data: Uint8Array.from([3]), metadata: { name: 'build.dat' } } },
      { name: 'ignored', value: named(4) },
    ])!;
    const entries = readZipArchive(zip);
    expect([...entries.keys()]).toEqual(['build.dat', 'build_2.dat', 'build_3.dat', 'ignored.schem']);
    expect([...entries.values()].map((bytes) => bytes[0])).toEqual([1, 2, 3, 4]);
  });

  it('skips outputs that have no downloadable bytes', () => {
    const outputs = [
      { name: 'Tower', value: { _schematicHandle: 'h1' }, resolved: schem([7]) },
      { name: 'Pending', value: { _schematicHandle: 'h2' } },
      { name: 'Missing', value: undefined },
      { name: 'Scene', value: { metadata: { nativeType: 'TickSimulation' }, id: 's' } },
      { name: 'Notes', value: 'done' },
    ];
    expect(bundleFiles(outputs).map((f) => f.name)).toEqual(['Tower.schem', 'Notes.txt']);
    expect([...readZipArchive(bundleOutputs(outputs)!).keys()]).toEqual(['Tower.schem', 'Notes.txt']);
  });

  it('is null when no output has a file', () => {
    expect(bundleOutputs([])).toBeNull();
    expect(bundleOutputs([{ name: 'Pending', value: { _schematicHandle: 'h2' } }])).toBeNull();
  });
});
