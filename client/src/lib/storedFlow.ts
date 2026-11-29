/**
 * Flows saved through the platform API.
 *
 * The platform stores a flow as its `nodes` and `edges` plus a `metadata`
 * object, and drops any other top-level key. A flow's `format` and
 * `interface` are top-level parts of the document, so they also travel in
 * `metadata.flow` when saving and are put back when loading. The flow server
 * in this repo keeps them at the top level; this covers the storage that does
 * not.
 */
interface Envelope { format?: unknown; interface?: unknown }

/** Copy `format` and `interface` into `metadata.flow` for saving. */
export function toStoredFlow<T extends object>(doc: T): T {
  const top = doc as Envelope & { metadata?: Record<string, unknown> | null };
  if (top.format === undefined && top.interface === undefined) return doc;
  const flow: Envelope = { format: top.format, interface: top.interface };
  return { ...doc, metadata: { ...(top.metadata ?? {}), flow } };
}

/** The stored graph with `format` and `interface` restored from wherever they survived. */
export function fromStoredFlow<T extends object>(graph: T, metadata?: Record<string, unknown> | null): T & Envelope {
  const kept = (metadata?.flow && typeof metadata.flow === 'object' ? metadata.flow : {}) as Envelope;
  const top = graph as Envelope;
  return {
    ...graph,
    ...(top.format === undefined && kept.format !== undefined ? { format: kept.format } : {}),
    ...(top.interface === undefined && kept.interface !== undefined ? { interface: kept.interface } : {}),
  };
}
