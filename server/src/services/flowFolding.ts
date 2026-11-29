/**
 * Flow compilation cache — compiles a Format-3 flow graph ONCE per
 * (structureHash, profile, trace) tuple using `@flow/core`'s Release profile
 * (DCE + static constant folding + direct `functionCode`) by default.
 *
 * Pure string/AST transformation (no user code runs), safe on the main thread.
 */

import {
  compileFlow,
  hashFlowStructure,
  type CompileProfile,
  type CompiledFlow,
  type FlowLike,
} from '@flow/core';

const MAX_ENTRIES = 100;
const cache = new Map<string, CompiledFlow>();

export interface FoldOutcome {
  folded: CompiledFlow | null;
  cached: boolean;
  reason?: string;
}

export function getFoldedFlow(
  flow: FlowLike,
  options: { profile?: CompileProfile; trace?: boolean } = {},
): FoldOutcome {
  const trace = Boolean(options.trace);
  const profile: CompileProfile = options.profile ?? (trace ? 'interactive' : 'release');

  let hash: string;
  try {
    hash = hashFlowStructure(flow);
  } catch (error) {
    return { folded: null, cached: false, reason: (error as Error).message };
  }

  const key = `${hash}:${profile}:${trace ? 1 : 0}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return { folded: hit, cached: true };
  }

  try {
    const folded = compileFlow(flow, { profile, trace });
    cache.set(key, folded);
    if (cache.size > MAX_ENTRIES) {
      cache.delete(cache.keys().next().value!);
    }
    return { folded, cached: false };
  } catch (error) {
    return { folded: null, cached: false, reason: (error as Error).message };
  }
}

export function foldCacheStats(): { entries: number } {
  return { entries: cache.size };
}
