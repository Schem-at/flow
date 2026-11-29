import { describe, it, expect } from 'vitest';
import { getFlowContract } from '@flow/core';
import { parseCliArgs, renderHelp, splitFile, flagName } from '../cliArgs.js';

const input = (id: string, field: Record<string, unknown>) => ({ id, type: 'input', data: { field } });
const flow: any = {
  format: 3,
  nodes: [
    input('h', { name: 'height', label: 'Tower height', description: 'How many blocks tall', type: { kind: 'number', integer: true, min: 3, max: 64, default: 8 } }),
    input('b', { name: 'block', type: { kind: 'block', default: 'minecraft:stone_bricks' } }),
    input('hol', { name: 'hollow', type: { kind: 'boolean', default: true } }),
    input('p', { name: 'palette', type: { kind: 'palette', presets: ['concrete', 'wool'], default: { preset: 'concrete', include: [], exclude: [], replace: {} } } }),
    input('m', { name: 'mode', type: { kind: 'enum', options: ['solid', 'frame'], default: 'solid' } }),
    input('t', { name: 'tags', type: { kind: 'set', options: ['a', 'b', 'c'], default: [] } }),
    input('bs', { name: 'block_size', type: { kind: 'number', default: 1 } }),
    input('f', { name: 'format', type: { kind: 'string', default: 'x' } }),
    input('img', { name: 'image', required: true, type: { kind: 'file' } }),
    input('seed', { name: 'seed', type: { kind: 'number', default: 1 }, required: true }),
  ],
  edges: [],
  interface: {
    version: 1,
    inputs: [
      { section: { id: 's1', label: 'Tower', description: 'Size and material', items: [{ field: 'h' }, { field: 'b' }, { field: 'hol' }] } },
      { section: { id: 's2', label: 'Look', advanced: true, items: [{ field: 'p' }, { field: 'm' }] } },
    ],
    outputs: [],
  },
};
const contract = getFlowContract(flow);
const parse = (...argv: string[]) => parseCliArgs(argv, contract);

describe('splitFile', () => {
  it('takes the first positional as the flow file, skipping built-in values', () => {
    expect(splitFile(['tower.flow', '--height', '20'])).toEqual({ file: 'tower.flow', rest: ['--height', '20'] });
    expect(splitFile(['-o', 'out.schem', '--json', 'tower.flow', '--height', '20'])).toEqual({ file: 'tower.flow', rest: ['-o', 'out.schem', '--json', '--height', '20'] });
    expect(splitFile(['-', '--help'])).toEqual({ file: '-', rest: ['--help'] });
    expect(splitFile(['--help'])).toEqual({ file: null, rest: ['--help'] });
  });

  it('asks for the file first when an input flag comes before it', () => {
    expect(() => splitFile(['--height', '20', 'tower.flow'])).toThrow('Put the flow file before its inputs');
  });
});

describe('parseCliArgs', () => {
  it('reads field flags by type', () => {
    const { inputs } = parse('--height', '20', '--block', 'oak_planks', '--mode=frame', '--palette', 'wool');
    expect(inputs).toEqual({ height: 20, block: 'oak_planks', mode: 'frame', palette: { preset: 'wool', include: [], exclude: [], replace: {} } });
  });

  it('handles booleans: bare, negated and explicit', () => {
    expect(parse('--hollow').inputs).toEqual({ hollow: true });
    expect(parse('--no-hollow').inputs).toEqual({ hollow: false });
    expect(parse('--hollow=false').inputs).toEqual({ hollow: false });
    expect(parse('--hollow', 'false', '--height', '5').inputs).toEqual({ hollow: false, height: 5 });
    expect(parse('--hollow', '--height', '5').inputs).toEqual({ hollow: true, height: 5 });
  });

  it('accumulates a repeated set flag and accepts comma lists', () => {
    expect(parse('--tags', 'a', '--tags', 'b,c').inputs).toEqual({ tags: ['a', 'b', 'c'] });
  });

  it('accepts hyphens for underscores', () => {
    expect(flagName('block_size')).toBe('block-size');
    expect(parse('--block-size', '4').inputs).toEqual({ block_size: 4 });
    expect(parse('--block_size', '4').inputs).toEqual({ block_size: 4 });
  });

  it('loads @path values as files', () => {
    expect(parse('--image', '@photo.png').inputFiles).toEqual({ image: 'photo.png' });
    expect(parse('-i', 'image=@photo.png').inputFiles).toEqual({ image: 'photo.png' });
    expect(parse('--input-file', 'image=photo.png').inputFiles).toEqual({ image: 'photo.png' });
  });

  it('keeps built-in meaning for a reserved name; -i and -- reach the field', () => {
    const builtin = parse('--format', 'litematic');
    expect(builtin.options.format).toBe('litematic');
    expect(builtin.inputs).toEqual({});
    expect(parse('-i', 'format=abc').inputs).toEqual({ format: 'abc' });
    const passthrough = parse('--format', 'schem', '--', '--format', 'abc', '--height', '9');
    expect(passthrough.options.format).toBe('schem');
    expect(passthrough.inputs).toEqual({ format: 'abc', height: 9 });
  });

  it('reads the built-in options', () => {
    const { options } = parse('-o', 'a.schem', '--out-dir', 'out', '--zip', '--json', '--trace', '--timeout', '5000', '--output-key', 'tower', '--to', 'schem', '--runtime', '/x/flow-cli.mjs');
    expect(options).toEqual({ out: 'a.schem', outDir: 'out', zip: true, json: true, trace: true, timeout: 5000, outputKey: 'tower', format: 'schem', inspect: false, help: false });
  });

  it('rejects unknown flags listing the inputs, bad numbers, bad choices and missing values', () => {
    expect(() => parse('--heigth', '5')).toThrow('Unknown option: --heigth. Inputs: --height, --block, --hollow');
    expect(() => parse('--height', 'tall')).toThrow('Input "height" expects a number, got "tall"');
    expect(() => parse('--mode', 'round')).toThrow('Input "mode" expects one of: solid, frame; got "round"');
    expect(() => parse('--height')).toThrow('Missing value for --height');
    expect(() => parse('stray')).toThrow('Unexpected argument: stray');
  });
});

describe('renderHelp', () => {
  const help = renderHelp(contract, { file: 'tower.flow', name: 'Tower', description: 'Builds a tower' });

  it('groups inputs by section with ranges, defaults and descriptions', () => {
    expect(help).toContain('usage: flow-run tower.flow [inputs] [options]');
    expect(help).toContain('Tower: Builds a tower');
    expect(help).toContain('Tower Size and material:');
    expect(help).toMatch(/--height <3\.\.64>\s+Tower height\. How many blocks tall \(default 8\)/);
    expect(help).toMatch(/--block <block>\s+\(default stone_bricks\)/);
    expect(help).toMatch(/--hollow\s+\(default true\) \(or --no-hollow\)/);
    expect(help).toContain('Look (advanced):');
    expect(help).toMatch(/--palette <concrete\|wool>\s+\(default concrete\)/);
    expect(help).toMatch(/--mode <solid\|frame>\s+\(default solid\)/);
    expect(help).toContain('Other inputs:');
    expect(help).toMatch(/--tags <a,b,c>\s+\(repeatable\)/);
    expect(help).toMatch(/--block-size <number>\s+\(default 1\)/);
    expect(help).toMatch(/--image <@path>\s+\(required\)/);
    expect(help).toMatch(/--seed <number>\s+\(default 1\)\n/);
  });

  it('says how to reach a field whose name is a built-in flag', () => {
    expect(help).toMatch(/-i format=<text>\s+\(default x\) \(--format is a built-in option\)/);
  });

  it('lists the built-in options and orders sections before loose inputs as the interface does', () => {
    expect(help).toContain('--out-dir DIR');
    expect(help.indexOf('Tower Size and material:')).toBeLessThan(help.indexOf('Look (advanced):'));
    expect(help.indexOf('Look (advanced):')).toBeLessThan(help.indexOf('Other inputs:'));
  });
});
