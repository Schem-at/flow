import { describe, it, expect } from 'vitest';
import { DEFAULT_BLOCK_SOURCE, DEFAULT_BLOCK_CONTRACT } from './io-compat';
import { parseBlockSource } from './parser';
import { validateBlockSource } from './validateBlock';
import { parseInputWidgets, findInputDeclarations } from './widgets';

describe('DEFAULT_BLOCK_SOURCE (new simple script node template)', () => {
  it('validates cleanly without any generate wrapper or TypeScript boilerplate', async () => {
    const res = await validateBlockSource(DEFAULT_BLOCK_SOURCE);
    expect(res.status).toBe('valid');
  });

  it('derives the expected IO contract directly from input.* calls and return', async () => {
    const parsed = await parseBlockSource(DEFAULT_BLOCK_SOURCE);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.contract).toEqual(DEFAULT_BLOCK_CONTRACT);
  });

  it('surfaces inline widgets and declaration offsets for every input.* call', () => {
    const widgets = parseInputWidgets(DEFAULT_BLOCK_SOURCE);
    expect(widgets.map((w) => [w.name, w.kind])).toEqual([
      ['size', 'slider'],
      ['wall', 'block'],
    ]);
    const decls = findInputDeclarations(DEFAULT_BLOCK_SOURCE);
    expect(decls.has('size')).toBe(true);
    expect(decls.has('wall')).toBe(true);
  });
});
