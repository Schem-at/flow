// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { blockDisplayName, loadBlockCatalog, loadPickerBlocks, loadPresetBlockIds } from './blockData';

describe('block data from Nucleation', () => {
  it('names blocks for display', () => {
    expect(blockDisplayName('minecraft:oak_stairs')).toBe('Oak stairs');
  });

  it('lists every block with colour, kind and tags, and the kinds in use', async () => {
    const { blocks, kinds } = await loadPickerBlocks();
    expect(blocks.length).toBeGreaterThan(500);
    const stairs = blocks.find((b) => b.id === 'minecraft:oak_stairs')!;
    expect(stairs).toMatchObject({ name: 'Oak stairs', kind: 'minecraft:stair' });
    expect(stairs.color).toHaveLength(3);
    expect(kinds).toContain('minecraft:stair');
    expect([...kinds].sort()).toEqual(kinds);
  });

  it('resolves a preset to block ids that all exist', async () => {
    const all = new Set((await loadBlockCatalog()).blockIds());
    const { ids } = await loadPresetBlockIds('wool');
    expect(ids).toContain('minecraft:white_wool');
    expect(ids.every((id) => all.has(id))).toBe(true);
    expect((await loadPresetBlockIds('custom')).ids).toEqual([]);
  });

  it('shares one catalog between callers', async () => {
    expect(await loadBlockCatalog()).toBe(await loadBlockCatalog());
  });
});
