/**
 * Output ports of a flow, named exactly as compileFlow names the keys of the
 * compiled `generate()` result (label, de-duplicated with _2, _3 …; only
 * output nodes with an incoming edge count).
 */
export type ToolOutputKind = 'schematic' | 'image' | 'text' | 'json';

export interface ToolOutputPort {
  name: string;
  nodeId: string;
  /** The declared value type for the port (fieldType.kind / dataType). */
  dataType?: string;
  /** Explicit serialization format for schematic ports ('schem' | 'litematic'). */
  format?: string;
}

export function toolOutputPorts(graph: { nodes?: any[]; edges?: any[] }): ToolOutputPort[] {
  const used = new Set<string>();
  const ports: ToolOutputPort[] = [];
  for (const node of graph.nodes ?? []) {
    if (node.type !== 'output') continue;
    if (!(graph.edges ?? []).some((e: any) => e.target === node.id)) continue;
    const base = node.data?.label || 'output';
    let name = base, i = 2;
    while (used.has(name)) name = `${base}_${i++}`;
    used.add(name);
    const dataType = node.data?.fieldType?.kind ?? node.data?.dataType;
    ports.push({ name, nodeId: node.id, dataType, ...(node.data?.format ? { format: String(node.data.format) } : {}) });
  }
  return ports;
}
