/**
 * End-to-end tests for SynthaseService running on the Psychoscript + Nucleation runtime.
 */
import { describe, it, expect } from 'vitest';
import { SynthaseService } from '../services/SynthaseService.js';

const makeService = () => new SynthaseService();

describe('SynthaseService (Psychoscript + Nucleation runtime)', () => {
  it('runs a typed block source end-to-end with Build and returns a native Schematic', async () => {
    const service = makeService();

    const source = `
function helper(n: number): number {
  return n + 1;
}

function generate(inputs: { a: number; b: number }) {
  const schem = Build.create('test');
  schem.set(0, 0, 0, 'stone');
  return {
    sum: helper(inputs.a) + inputs.b,
    block: schem.get(0, 0, 0),
    schem,
  };
}
`;

    const result = await service.executeScript(source, { a: 2, b: 3 });

    expect(result.success).toBe(true);
    const value = result.result as Record<string, unknown>;
    expect(value.sum).toBe(6);
    expect(value.block).toBe('minecraft:stone');
    expect(result.hasSchematic).toBe(true);
    expect(result.schematics).toHaveProperty('schem');
    expect(typeof result.executionTime).toBe('number');
  });

  it('denies network and host authority inside blocks', async () => {
    const service = makeService();

    const source = `
function generate(inputs: {}) {
  return {
    fetch: typeof fetch,
    xhr: typeof XMLHttpRequest,
    process: typeof globalThis.process,
  };
}
`;

    const result = await service.executeScript(source, {});
    expect(result.success).toBe(true);
    expect(result.result).toEqual({
      fetch: 'undefined',
      xhr: 'undefined',
      process: 'undefined',
    });
  });

  it('rejects deadlocked promises and enforces timeout on infinite loops', async () => {
    const service = makeService();

    const deadlock = await service.executeScript(
      `function generate() { return new Promise(() => {}); }`,
      {},
      { timeout: 100 },
    );
    expect(deadlock.success).toBe(false);
    expect(deadlock.error?.message).toMatch(/never settle|timeout/i);

    const infiniteLoop = await service.executeScript(
      `function generate() { while (true) {} }`,
      {},
      { timeout: 50 },
    );
    expect(infiniteLoop.success).toBe(false);
    expect(infiniteLoop.error?.message).toMatch(/time|timeout|limit/i);
  });

  it('surfaces block errors as execution failures', async () => {
    const service = makeService();

    const source = `
function generate(inputs: {}) {
  throw new Error('block exploded');
}
`;

    const result = await service.executeScript(source, {});
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('block exploded');
  });
});
