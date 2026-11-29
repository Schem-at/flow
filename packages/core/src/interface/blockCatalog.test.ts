import { describe, it, expect, beforeAll } from 'vitest';
import { blockCatalog, canonicalBlockId, getFlowContract, PALETTE_PRESETS, type BlockCatalog } from './index.js';
import { validateInputs } from '../tools/validate.js';
import { initializeSchematicProvider, loadedNucleationModule } from '../utils/schematic.js';

let catalog: BlockCatalog;
beforeAll(async () => {
  await initializeSchematicProvider();
  catalog = blockCatalog(loadedNucleationModule());
});

describe('blockCatalog', () => {
  it('lists the presets, including survival and custom', () => {
    const ids = catalog.palettePresets().map((p) => p.id);
    for (const id of ['solid', 'survival', 'custom', 'concrete', 'wool', 'all']) expect(ids).toContain(id);
    expect(catalog.palettePresets(['wool', 'concrete']).map((p) => p.id)).toEqual(['concrete', 'wool']);
    expect(PALETTE_PRESETS.every((p) => p.label)).toBe(true);
  });

  it('resolves presets to real blocks from the block table', () => {
    const all = new Set(catalog.blockIds());
    expect(all.size).toBeGreaterThan(500);
    const concrete = catalog.paletteBlocks('concrete');
    expect(concrete.length).toBeGreaterThan(10);
    expect(concrete.every((id) => all.has(id))).toBe(true);
    expect(concrete).toContain('minecraft:white_concrete');
    expect(catalog.paletteBlocks('custom')).toEqual([]);
    expect(catalog.paletteBlocks({ preset: 'custom', include: ['minecraft:stone'] })).toEqual(['minecraft:stone']);
    const survival = catalog.paletteBlocks('survival');
    expect(survival.length).toBeGreaterThan(50);
    expect(survival.length).toBeLessThan(catalog.paletteBlocks('all').length);
    expect(survival.every((id) => all.has(id))).toBe(true);
  });

  it('knows tags, kinds and block facts', () => {
    expect(catalog.blockTags()).toContain('minecraft:wool');
    expect(catalog.blocksByTag('wool')).toContain('minecraft:white_wool');
    expect(catalog.blocksByKind('minecraft:stair')).toContain('minecraft:oak_stairs');
    expect(catalog.blockInfo('oak_stairs')).toMatchObject({ id: 'minecraft:oak_stairs', kind: 'minecraft:stair' });
    expect(catalog.blockInfo('not_a_block')).toBeNull();
    expect(catalog.hasBlock('stone')).toBe(true);
    expect(catalog.hasBlock('minecraft:oak_stairs[facing=north]')).toBe(true);
    expect(canonicalBlockId('stone')).toBe('minecraft:stone');
  });

  it('offers and checks block choices under a tag or kind constraint', () => {
    const wool = { kind: 'block', tag: 'wool' } as const;
    expect(catalog.blockChoices(wool)).toContain('minecraft:red_wool');
    expect(catalog.blockChoices(wool)).not.toContain('minecraft:stone');
    expect(catalog.check(wool, 'red_wool')).toBeNull();
    expect(catalog.check(wool, 'minecraft:stone')).toBe('"minecraft:stone" is not in the wool tag');
    expect(catalog.check({ kind: 'block' }, 'minecraft:nope')).toBe('"minecraft:nope" is not a Minecraft block');
    expect(catalog.check({ kind: 'block', blockKind: 'minecraft:stair' }, 'stone')).toBe('"stone" is not a minecraft:stair block');
  });

  it('checks palette choices', () => {
    expect(catalog.check({ kind: 'palette' }, { preset: 'wool', include: ['stone'], exclude: [], replace: {} })).toBeNull();
    expect(catalog.check({ kind: 'palette' }, { preset: 'rainbow' })).toMatch(/"rainbow" is not a palette preset/);
    expect(catalog.check({ kind: 'palette' }, { preset: 'wool', include: ['minecraft:nope'] })).toBe('"minecraft:nope" is not a Minecraft block');
  });
});

describe('validateInputs with a catalog', () => {
  const flow = {
    nodes: [
      { id: 'b', type: 'input', data: { field: { name: 'block', label: 'Block', type: { kind: 'block', tag: 'wool', default: 'minecraft:white_wool' } } } },
      { id: 'p', type: 'input', data: { field: { name: 'palette', label: 'Palette', type: { kind: 'palette', presets: ['wool', 'concrete'], default: { preset: 'wool', include: [], exclude: [], replace: {} } } } } },
    ],
  };

  it('accepts the defaults and valid choices', () => {
    expect(getFlowContract(flow).defaults.block).toBe('minecraft:white_wool');
    expect(() => validateInputs(flow, {}, { catalog })).not.toThrow();
    expect(() => validateInputs(flow, { block: 'red_wool', palette: { preset: 'concrete' } }, { catalog })).not.toThrow();
  });

  it('rejects a block outside the tag, an unknown block, and a preset the author did not allow', () => {
    expect(() => validateInputs(flow, { block: 'minecraft:stone' }, { catalog })).toThrow('Block: "minecraft:stone" is not in the wool tag.');
    expect(() => validateInputs(flow, { block: 'minecraft:nope' }, { catalog })).toThrow('Block: "minecraft:nope" is not a Minecraft block.');
    expect(() => validateInputs(flow, { palette: { preset: 'wood' } }, { catalog })).toThrow('Palette: preset "wood" is not allowed here.');
  });

  it('checks shape only when no catalog is given', () => {
    expect(() => validateInputs(flow, { block: 'minecraft:nope' })).not.toThrow();
  });
});
