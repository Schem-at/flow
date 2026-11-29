import { describe, it, expect } from 'vitest';
import { fromStoredFlow, toStoredFlow } from './storedFlow';

const iface = { version: 1, inputs: [{ field: 'a' }], outputs: [] };

describe('stored flows', () => {
  it('carries format and interface in metadata.flow when saving, keeping other metadata', () => {
    const stored = toStoredFlow({ name: 'x', nodes: [], edges: [], format: 3, interface: iface, metadata: { tags: ['t'] } });
    expect(stored.metadata).toEqual({ tags: ['t'], flow: { format: 3, interface: iface } });
    expect(stored.format).toBe(3);
  });

  it('restores them when the storage kept only nodes, edges and metadata', () => {
    const stored = toStoredFlow({ nodes: [{ id: 'a' }], edges: [], format: 3, interface: iface, metadata: null });
    const fromPlatform = { nodes: stored.nodes, edges: stored.edges };
    expect(fromStoredFlow(fromPlatform, stored.metadata)).toEqual({ nodes: [{ id: 'a' }], edges: [], format: 3, interface: iface });
  });

  it('prefers top-level values when the storage kept them', () => {
    expect(fromStoredFlow({ nodes: [], edges: [], format: 3, interface: iface }, { flow: { format: 2, interface: null } })).toMatchObject({ format: 3, interface: iface });
  });

  it('leaves an old document without either untouched, so it is refused as old', () => {
    const old = { nodes: [], edges: [] };
    expect(fromStoredFlow(old, { tags: [] })).toEqual(old);
    expect(toStoredFlow(old)).toBe(old);
  });
});
