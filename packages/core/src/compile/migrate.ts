/**
 * Flow Schema v2 Migrator & Subflow Lowering.
 *
 * Normalizes all 10 legacy node types into the clean canonical v2 repertoire
 * while remaining 100% pure, idempotent, and lossless:
 *   - static_input / number_input / text_input / boolean_input / select_input -> `input`
 *   - schematic_input -> `input` (file, accept .schem/.litematic/.schematic/.nbt)
 *   - file_output / schematic_output -> `output` (preserving dataType & format)
 *   - schematic_viewer -> `preview` (mode: 'expanded')
 *   - subflow (with embedded `flowDefinition`) -> `group` (so compileFlow folds it natively!)
 *   - asset (image + format: 'rgba') -> PNG base64 (smaller JSON, lossless)
 */

import type { FlowLike } from './flow-compiler.js';
import type { BoundaryPort, GroupNodeData } from './group.js';
import { isAssetNodeData, type AssetNodeData } from '../utils/assets.js';
import { base64ToBytes, bytesToBase64 } from '../utils/base64.js';
import { encodePng } from '../utils/png.js';

const LEGACY_INPUT_MAP: Record<string, { dataType: string; widgetType: string; fieldType?: Record<string, unknown> }> = {
  number_input: { dataType: 'number', widgetType: 'number', fieldType: { kind: 'number' } },
  text_input: { dataType: 'string', widgetType: 'text', fieldType: { kind: 'string' } },
  boolean_input: { dataType: 'boolean', widgetType: 'boolean', fieldType: { kind: 'boolean' } },
  select_input: { dataType: 'string', widgetType: 'select' },
  static_input: { dataType: 'string', widgetType: 'text' },
  schematic_input: {
    dataType: 'file',
    widgetType: 'file',
    fieldType: { kind: 'file', accept: ['.schem', '.litematic', '.schematic', '.nbt'] },
  },
};

/**
 * Node types that no longer exist in the editor or compiler. This module is
 * the only place that knows them: every entry point that accepts a stored flow
 * runs `migrateLegacyNodeTypes` first, so nothing downstream sees these names.
 */
export const LEGACY_NODE_TYPES: ReadonlySet<string> = new Set([
  ...Object.keys(LEGACY_INPUT_MAP),
  'file_output',
  'schematic_output',
  'schematic_viewer',
]);

const SUBGRAPH_KEYS = ['subgraph', 'thenSubgraph', 'elseSubgraph', 'flowDefinition'];

type AnyNode = FlowLike['nodes'][number];

function migrateLegacyNode(node: AnyNode): AnyNode {
  if (!LEGACY_NODE_TYPES.has(node.type)) return node;
  const data = { ...(node.data ?? {}) } as Record<string, unknown>;

  const legacyIn = LEGACY_INPUT_MAP[node.type];
  if (legacyIn) {
    const migratedData: Record<string, unknown> = {
      ...data,
      dataType: data.dataType ?? legacyIn.dataType,
      widgetType: data.widgetType ?? legacyIn.widgetType,
    };
    if (!migratedData.fieldType && legacyIn.fieldType) {
      migratedData.fieldType = { ...legacyIn.fieldType };
    }
    return { ...node, type: 'input', data: migratedData } as AnyNode;
  }
  if (node.type === 'schematic_output') {
    return {
      ...node,
      type: 'output',
      data: { ...data, dataType: data.dataType ?? 'schematic', fieldType: data.fieldType ?? { kind: 'schematic' } },
    } as AnyNode;
  }
  if (node.type === 'file_output') {
    return { ...node, type: 'output', data: { ...data, dataType: data.dataType ?? 'file' } } as AnyNode;
  }
  // schematic_viewer
  return { ...node, type: 'preview', data: { ...data, mode: 'expanded' } } as AnyNode;
}

function migrateLegacyGraph(g: FlowLike): FlowLike {
  let changed = false;
  // The canonical nodes use fixed handle ids ('output' / 'input'); the legacy
  // components used other ids or none, so edges are re-pointed with the node.
  const sourceFix = new Set<string>();
  const targetFix = new Set<string>();

  const nodes = g.nodes.map((node) => {
    let next = migrateLegacyNode(node);
    if (next !== node) {
      changed = true;
      if (next.type === 'input' || next.type === 'preview') sourceFix.add(next.id);
      if (next.type === 'output' || next.type === 'preview') targetFix.add(next.id);
    }
    const data = next.data as Record<string, unknown> | undefined;
    let subData: Record<string, unknown> | undefined;
    for (const key of SUBGRAPH_KEYS) {
      const sub = data?.[key] as FlowLike | undefined;
      if (sub && Array.isArray(sub.nodes)) {
        const migrated = migrateLegacyGraph(sub);
        if (migrated !== sub) (subData ??= { ...data })[key] = migrated;
      }
    }
    if (subData) {
      changed = true;
      next = { ...next, data: subData } as AnyNode;
    }
    return next;
  });
  if (!changed) return g;

  const edges = (g.edges ?? []).map((edge) => {
    const fixSource = sourceFix.has(edge.source) && edge.sourceHandle !== 'output';
    const fixTarget = targetFix.has(edge.target) && edge.targetHandle !== 'input';
    if (!fixSource && !fixTarget) return edge;
    return {
      ...edge,
      ...(fixSource ? { sourceHandle: 'output' } : {}),
      ...(fixTarget ? { targetHandle: 'input' } : {}),
    };
  });
  return { ...g, nodes, edges };
}

/**
 * Rewrite the removed legacy node types to their current equivalents
 * (`*_input` / `schematic_input` -> `input`, `file_output` /
 * `schematic_output` -> `output`, `schematic_viewer` -> `preview`),
 * including inside nested subgraphs. Pure and idempotent; returns the same
 * object when the flow has no legacy nodes.
 */
export function migrateLegacyNodeTypes<T extends FlowLike>(flow: T): T {
  if (!flow || !Array.isArray(flow.nodes)) return flow;
  return migrateLegacyGraph(flow) as T;
}

const SUBFLOW_INPUT_TYPES = new Set([
  'input',
  'static_input',
  'file_input',
  'number_input',
  'text_input',
  'boolean_input',
  'select_input',
  'schematic_input',
]);
const SUBFLOW_OUTPUT_TYPES = new Set(['output', 'file_output', 'schematic_output']);

/**
 * Lower any legacy `subflow` node (carrying an embedded `flowDefinition`) into
 * a canonical `group` node so `compileFlow` compiles the entire graph in one
 * unified pass without needing a separate legacy subflow executor.
 */
export function lowerSubflowNodes<T extends FlowLike>(flow: T): T {
  if (!flow.nodes.some((n) => n.type === 'subflow')) return flow;

  const nodes = flow.nodes.map((node) => {
    if (node.type !== 'subflow') return node;
    const def = (node.data as { flowDefinition?: FlowLike }).flowDefinition;
    if (!def || !Array.isArray(def.nodes) || !Array.isArray(def.edges)) {
      return node;
    }

    const inner = lowerSubflowNodes(def);
    const groupInputs: BoundaryPort[] = [];
    const groupOutputs: BoundaryPort[] = [];
    const internalNodes: FlowLike['nodes'] = [];
    const internalEdges: FlowLike['edges'] = [];

    // Identify inner input/output boundary nodes and rewire their edges onto the
    // derived group boundary ports.
    const innerInputIds = new Set<string>();
    const innerOutputIds = new Set<string>();
    const inputNameById = new Map<string, string>();
    const outputNameById = new Map<string, string>();

    for (const n of inner.nodes) {
      if (SUBFLOW_INPUT_TYPES.has(n.type) && !n.data?.isConstant) {
        innerInputIds.add(n.id);
        inputNameById.set(n.id, String(n.data?.inputName || n.data?.label || n.id));
      } else if (SUBFLOW_OUTPUT_TYPES.has(n.type)) {
        innerOutputIds.add(n.id);
        outputNameById.set(n.id, String(n.data?.label || 'output'));
      } else {
        internalNodes.push(n);
      }
    }

    for (const e of inner.edges) {
      if (innerInputIds.has(e.source)) {
        const portName = inputNameById.get(e.source)!;
        groupInputs.push({
          name: portName,
          internalNodeId: e.target,
          internalHandle: e.targetHandle ?? null,
          externalNodeId: node.id,
          externalHandle: portName,
        });
      } else if (innerOutputIds.has(e.target)) {
        const portName = outputNameById.get(e.target)!;
        groupOutputs.push({
          name: portName,
          internalNodeId: e.source,
          internalHandle: e.sourceHandle ?? null,
          externalNodeId: node.id,
          externalHandle: portName,
        });
      } else {
        internalEdges.push(e);
      }
    }

    const groupData: GroupNodeData = {
      label: node.data.label || 'Group',
      subgraph: {
        nodes: internalNodes,
        edges: internalEdges,
      },
      groupInputs,
      groupOutputs,
    };

    return {
      ...node,
      type: 'group',
      data: groupData,
    };
  });

  return { ...flow, nodes };
}

export interface MigrateOptions {
  /** Compress raw RGBA image assets to PNG base64 (default: true). */
  compressRgbaAssets?: boolean;
  /** Convert `viewer` and `inspect` nodes to unified `preview` nodes (default: false to preserve existing UI tests). */
  unifyPreviewNodes?: boolean;
}

/**
 * Pure, idempotent migration from legacy Flow graphs (schema v1 / 26 types) to
 * canonical Flow v2.
 */
export function migrateFlowToV2<T extends FlowLike>(flow: T, options: MigrateOptions = {}): T {
  const compressRgba = options.compressRgbaAssets !== false;
  const unifyPreview = options.unifyPreviewNodes === true;

  const lowered = migrateLegacyNodeTypes(lowerSubflowNodes(flow));

  const migrateGraph = (g: FlowLike): FlowLike => {
    const nodes = g.nodes.map((node) => {
      const data = { ...(node.data ?? {}) } as Record<string, unknown>;

      if (unifyPreview && (node.type === 'viewer' || node.type === 'inspect')) {
        return {
          ...node,
          type: 'preview',
          data: {
            ...data,
            mode: node.type === 'inspect' ? 'compact' : 'expanded',
          },
        };
      }

      // Compress raw RGBA asset images to lossless PNG
      if (compressRgba && node.type === 'asset' && isAssetNodeData(data)) {
        const asset = data as unknown as AssetNodeData;
        if (asset.assetKind === 'image' && asset.format === 'rgba' && asset.width && asset.height) {
          try {
            const raw = base64ToBytes(asset.base64);
            if (raw.byteLength === asset.width * asset.height * 4) {
              const png = encodePng(asset.width, asset.height, raw);
              return {
                ...node,
                data: {
                  ...data,
                  format: 'png',
                  base64: bytesToBase64(png),
                  size: png.byteLength,
                },
              };
            }
          } catch {
            /* keep original if decode fails */
          }
        }
      }

      // Recurse into embedded subgraphs
      let changedSub = false;
      for (const key of ['subgraph', 'thenSubgraph', 'elseSubgraph']) {
        const sub = data[key] as FlowLike | undefined;
        if (sub && Array.isArray(sub.nodes) && Array.isArray(sub.edges)) {
          data[key] = migrateGraph(sub);
          changedSub = true;
        }
      }
      return changedSub ? { ...node, data } : node;
    });

    return { ...g, nodes };
  };

  const migrated = migrateGraph(lowered) as T & { metadata?: Record<string, unknown> };
  return {
    ...migrated,
    metadata: {
      ...((migrated as { metadata?: Record<string, unknown> }).metadata ?? {}),
      schemaVersion: 2,
    },
  };
}
