/**
 * Block and palette data for fields, read from Nucleation.
 *
 * Nucleation's block table is built from the vanilla jars, so it is the
 * ground truth for which blocks, tags and palettes exist. This module is the
 * only source of block data in flow: pickers, validation and the CLI all read
 * through it. Nothing here talks to a server.
 */
// @ts-ignore -- plain JS module shared with the script providers
import { PRESET_STATICS, resolveBlockIds } from '../tools/palette.js';
import type { FlowType, PaletteChoice } from '../types/flow-type.js';

export interface PalettePreset {
  id: string;
  label: string;
}

/** Every palette preset, in the order pickers show them. */
export const PALETTE_PRESETS: readonly PalettePreset[] = [
  { id: 'solid', label: 'Solid blocks' },
  { id: 'survival', label: 'Survival, full blocks' },
  { id: 'all', label: 'All blocks' },
  { id: 'structural', label: 'Structural' },
  { id: 'decorative', label: 'Decorative' },
  { id: 'materials', label: 'Materials' },
  { id: 'concrete', label: 'Concrete' },
  { id: 'wool', label: 'Wool' },
  { id: 'terracotta', label: 'Terracotta' },
  { id: 'wood', label: 'Wood' },
  { id: 'grayscale', label: 'Grayscale' },
  { id: 'custom', label: 'Custom list' },
];

export const isPalettePreset = (id: string): boolean => PALETTE_PRESETS.some((p) => p.id === id);

export interface BlockInfo {
  id: string;
  kind: string;
  base_block: string | null;
  tags: string[];
  full_cube: boolean;
  transparent: boolean;
  color: [number, number, number] | null;
  properties: Record<string, string[]>;
  default_state: Record<string, string>;
}

export interface BlockCatalog {
  palettePresets(allowed?: string[]): PalettePreset[];
  /** The block ids a palette choice resolves to. */
  paletteBlocks(choice: Partial<PaletteChoice> | string): string[];
  blockIds(): string[];
  blockTags(): string[];
  blocksByTag(tag: string): string[];
  blocksByKind(kind: string): string[];
  blockInfo(id: string): BlockInfo | null;
  hasBlock(id: string): boolean;
  /** The ids a block field offers, honouring its tag / kind constraint. */
  blockChoices(type: Extract<FlowType, { kind: 'block' }>): string[];
  /** Why a value is not acceptable for a block or palette field, or null. */
  check(type: FlowType, value: unknown): string | null;
}

/** `stone` / `minecraft:stone[axis=y]` → `minecraft:stone`. */
export function canonicalBlockId(id: string): string {
  const base = String(id).trim().split('[')[0].split('{')[0];
  return base.includes(':') ? base : `minecraft:${base}`;
}

interface NucleationBlocks {
  Blocks: { idsJson(): string; tagsJson(): string; byTagJson(tag: string): string; byKindJson(kind: string): string; getJson(id: string): string };
  Palette: Record<string, unknown>;
  PaletteBuilder: unknown;
}

const lists = new WeakMap<object, Map<string, string[]>>();

/** A catalog over a loaded Nucleation module. Lists are read once and cached per module. */
export function blockCatalog(nucleation: unknown): BlockCatalog {
  const nuc = nucleation as NucleationBlocks;
  if (!nuc?.Blocks || !nuc?.Palette) throw new Error('blockCatalog needs a loaded Nucleation module with Blocks and Palette.');
  let cache = lists.get(nuc as object);
  if (!cache) lists.set(nuc as object, (cache = new Map()));
  const list = (key: string, read: () => string): string[] => {
    let hit = cache!.get(key);
    if (!hit) {
      let parsed: unknown = [];
      try { parsed = JSON.parse(read() || '[]'); } catch { parsed = []; }
      hit = Array.isArray(parsed) ? parsed.map(String) : [];
      cache!.set(key, hit);
    }
    return hit;
  };
  const blockIds = () => list('ids', () => nuc.Blocks.idsJson());
  let idSet: Set<string> | undefined;
  const hasBlock = (id: string) => (idSet ??= new Set(blockIds())).has(canonicalBlockId(id));
  const blocksByTag = (tag: string) => list(`tag:${tag}`, () => nuc.Blocks.byTagJson(tag));
  const blocksByKind = (kind: string) => list(`kind:${kind}`, () => nuc.Blocks.byKindJson(kind));
  const blockChoices = (type: Extract<FlowType, { kind: 'block' }>): string[] => {
    let ids = type.tag ? blocksByTag(type.tag) : blockIds();
    if (type.blockKind) {
      const ofKind = new Set(blocksByKind(type.blockKind));
      ids = ids.filter((id) => ofKind.has(id));
    }
    return ids;
  };
  const paletteBlocks = (choice: Partial<PaletteChoice> | string): string[] =>
    resolveBlockIds(nuc, typeof choice === 'string' ? { preset: choice } : choice);

  return {
    palettePresets: (allowed) => (allowed?.length ? PALETTE_PRESETS.filter((p) => allowed.includes(p.id)) : [...PALETTE_PRESETS]),
    paletteBlocks,
    blockIds,
    blockTags: () => list('tags', () => nuc.Blocks.tagsJson()),
    blocksByTag,
    blocksByKind,
    blockInfo(id) {
      try { return JSON.parse(nuc.Blocks.getJson(canonicalBlockId(id))) as BlockInfo; } catch { return null; }
    },
    hasBlock,
    blockChoices,
    check(type, value) {
      if (type.kind === 'block') {
        if (typeof value !== 'string' || !hasBlock(value)) return `"${String(value)}" is not a Minecraft block`;
        if ((type.tag || type.blockKind) && !blockChoices(type).includes(canonicalBlockId(value))) {
          return `"${value}" is not ${type.tag ? `in the ${type.tag} tag` : `a ${type.blockKind} block`}`;
        }
        return null;
      }
      if (type.kind === 'palette') {
        const choice = (value ?? {}) as Partial<PaletteChoice>;
        const preset = choice.preset ?? 'solid';
        if (!isPalettePreset(preset)) return `"${preset}" is not a palette preset (use one of: ${PALETTE_PRESETS.map((p) => p.id).join(', ')})`;
        for (const id of [...(choice.include ?? []), ...(choice.exclude ?? []), ...Object.keys(choice.replace ?? {}), ...Object.values(choice.replace ?? {})]) {
          if (!hasBlock(id)) return `"${id}" is not a Minecraft block`;
        }
        return null;
      }
      return null;
    },
  };
}

export { PRESET_STATICS as NUCLEATION_PALETTE_STATICS };
