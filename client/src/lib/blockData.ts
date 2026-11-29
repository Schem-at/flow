/**
 * Block and palette data for the editor's pickers, read from Nucleation
 * running in the page. Nucleation's block table comes from the vanilla jars,
 * so the pickers offer exactly what the runtime will accept. No server call.
 */
import { blockCatalog, initializeSchematicProvider, loadedNucleationModule, type BlockCatalog } from '@flow/core';

export interface PickerBlock {
  id: string;
  name: string;
  color: number[];
  kind: string;
  tags: string[];
}

let catalogPromise: Promise<BlockCatalog> | undefined;

/** The block catalog, loading Nucleation on first use. */
export function loadBlockCatalog(): Promise<BlockCatalog> {
  return (catalogPromise ??= (async () => {
    if (!loadedNucleationModule()) await initializeSchematicProvider();
    return blockCatalog(loadedNucleationModule());
  })().catch((error) => {
    catalogPromise = undefined;
    throw error;
  }));
}

/** `minecraft:oak_stairs` → "Oak stairs". */
export function blockDisplayName(id: string): string {
  const words = id.replace(/^minecraft:/, '').replace(/_/g, ' ');
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

/** Every block with the facts the pickers filter and draw by, plus the kinds in use. */
export async function loadPickerBlocks(): Promise<{ blocks: PickerBlock[]; kinds: string[] }> {
  const catalog = await loadBlockCatalog();
  const blocks: PickerBlock[] = [];
  const kinds = new Set<string>();
  for (const id of catalog.blockIds()) {
    const info = catalog.blockInfo(id);
    if (!info) continue;
    kinds.add(info.kind);
    blocks.push({ id, name: blockDisplayName(id), color: info.color ?? [], kind: info.kind, tags: info.tags ?? [] });
  }
  return { blocks, kinds: [...kinds].sort() };
}

/** The block ids a palette preset contains. */
export async function loadPresetBlockIds(preset: string): Promise<{ ids: string[] }> {
  return { ids: (await loadBlockCatalog()).paletteBlocks(preset) };
}
