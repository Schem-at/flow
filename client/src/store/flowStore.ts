import { uuid } from '../lib/uuid';
import { renameInputConditions } from '../lib/renameInputConditions';
/**
 * Zustand store for managing flow state with execution cache
 */

import { create } from 'zustand';
import {
  type Node,
  type Edge,
  type OnNodesChange,
  type OnEdgesChange,
  type OnConnect,
  applyEdgeChanges,
  addEdge,
} from '@xyflow/react';
import type {
  FlowData,
  IODefinition,
  NodeData,
  BlockContract,
  FlowType,
  GroupNodeData,
  MapNodeData,
  GroupNodeLike,
  GroupEdge,
  FlowField,
  FlowInterface,
  FlowSection,
  Graph,
} from '@flow/core';
import { toast } from '../lib/toast';
import {
  applyCanvasChanges,
  expandSectionEdges,
  graphOf,
  inputSection,
  inputSections,
  sectionIdsIn,
  sectionSourceType,
  toStoredGraph,
} from '../lib/sectionCanvas';
import { pasteClip as pasteClipInto, type FlowClip } from '../lib/flowClipboard';
import {
  FLOW_FORMAT,
  INPUT_NODE_TYPES,
  assertFlowFormat,
  fieldOf,
  fieldDefault,
  isFieldNode,
  normalizeInterface,
  mergeFields,
  unmergeSection as unmergeInterfaceSection,
  moveField,
  moveSection,
  updateSection,
  sectionOf,
  isSectionItem,
  isTypeCompatible,
  groupNodes as deriveGroup,
  ungroup as inlineGroup,
  nextGroupId,
} from '@flow/core';

// ============================================================================
// Types
// ============================================================================

export type NodeExecutionStatus = 'idle' | 'pending' | 'running' | 'completed' | 'error' | 'stale' | 'cached';

export interface ExecutionError {
  message: string;
  type?: string;
  stack?: string;
  lineNumber?: number;
  columnNumber?: number;
  codeSnippet?: string;
}

export interface NodeExecutionCache {
  status: NodeExecutionStatus;
  output?: unknown;
  error?: ExecutionError;
  lastExecutedAt?: number;
  executionTime?: number;  // Duration in milliseconds
  inputHash?: string;  // Hash of inputs to detect changes
  fromCache?: boolean;  // Whether this result was reused from cache
}

export type ExecutionMode = 'manual' | 'live';

export interface ExecutionSettings {
  mode: ExecutionMode;  // 'manual' = wait for explicit run, 'live' = auto-run on input change
  runStaleOnly: boolean;  // When running, only execute stale nodes
}

export interface FlowNode extends Node {
  data: {
    label?: string;
    code?: string;
    value?: unknown;
    width?: number;
    height?: number;
    io?: IODefinition;
    contract?: BlockContract;
    fieldType?: FlowType;  // v2 blocks: FlowType contract (drives ports)
    moduleRef?: {              // Shared-module reference for code nodes
      id: string;
      slug: string;
      version: string;
      pinned?: boolean;
    };
    config?: Record<string, unknown>;
    /** Input nodes: the one definition of the field (name, label, type with default and constraints). */
    field?: FlowField;
    isConstant?: boolean;      // Input nodes: baked into the flow, not exposed
    // Constant nodes: the literal's type.
    dataType?: 'number' | 'string' | 'boolean';
    // Bundle / unbundle (object meta-nodes): named field list. For a bundle
    // each field is an INPUT port (packed into one object); for an unbundle
    // each field is an OUTPUT port (plucked off the incoming object).
    bundleFields?: Array<{ name: string }>;
    // Group / map / repeat meta-nodes: embedded subgraph + boundary contract.
    subgraph?: GroupNodeData['subgraph'];
    groupInputs?: GroupNodeData['groupInputs'];
    groupOutputs?: GroupNodeData['groupOutputs'];
    // Branch (lazy conditional) meta-node
    thenSubgraph?: GroupNodeData['subgraph'];
    elseSubgraph?: GroupNodeData['subgraph'];
    branchInputs?: GroupNodeData['groupInputs'];
    elseInputs?: GroupNodeData['groupInputs'];
    thenOutputs?: GroupNodeData['groupOutputs'];
    elseOutputs?: GroupNodeData['groupOutputs'];
    // Repeat (iterative loop) meta-node
    defaultCount?: number;
    maxIterations?: number;
    // Preview node ('compact' wire tap <-> 'expanded' full viewer)
    mode?: 'compact' | 'expanded';
    // Export / Asset node format & filename
    format?: string;
    filename?: string;
    // Switch / select meta-node: number of `case` input ports (default 2).
    caseCount?: number;
    // Map / iterate meta-node: body boundary contract (reuses the subgraph shape
    // above). `item`/`index` are body INPUTS; `result` (resultPort) is collected.
    bodyInputs?: MapNodeData['bodyInputs'];
    bodyOutputs?: MapNodeData['bodyOutputs'];
    resultPort?: string;
    // Viewer node specific
    passthrough?: boolean;     // If true, viewer passes value to output
    // File input/output node specific
    fileName?: string;         // Original filename
    customFileName?: string;   // Custom output filename
    outputFormat?: string;     // Override output format
    isResizable?: boolean;    // Whether viewer node is resizable
  };
}

// History entry for undo/redo
interface HistoryEntry {
  nodes: FlowNode[];
  edges: Edge[];
  flowInterface?: FlowInterface;
  timestamp: number;
}

const MAX_HISTORY_SIZE = 50;

interface FlowState {
  // Flow data
  flowId: string | null;
  flowName: string;
  flowMetadata: FlowData['metadata'];
  flowVersion: string;
  /** Sections and order of the inputs and outputs (`flow.interface`); read it through normalizeInterface. */
  flowInterface: FlowInterface | undefined;
  nodes: FlowNode[];
  edges: Edge[];
  /**
   * Selected section cards. A card is a derived view (see lib/sectionCanvas),
   * so its selection is kept here and never on a node.
   */
  selectedSectionIds: string[];
  
  // History for undo/redo
  history: HistoryEntry[];
  historyIndex: number;  // Current position in history (-1 means at present)
  isUndoRedoing: boolean;  // Flag to prevent recording during undo/redo
  
  // Execution state
  nodeCache: Record<string, NodeExecutionCache>;
  executingNodeId: string | null;
  isExecuting: boolean;
  executionLogs: string[];
  liveExecutionTimer: ReturnType<typeof setTimeout> | null;
  /** Live progress for the currently executing node (from Progress.report). */
  nodeProgress: Record<string, { percent?: number; message?: string } | undefined>;
  /** A type-mismatched connection awaiting the user's decision. */
  pendingConnection: {
    source: string;
    sourceHandle?: string | null;
    target: string;
    targetHandle?: string | null;
    sourceType: FlowType;
    targetType: FlowType;
  } | null;
  
  // UI state
  selectedNodeId: string | null;
  debugMode: boolean;  // Show data flow debug info on edges
  
  // Actions
  setFlowId: (id: string | null) => void;
  setFlowName: (name: string) => void;
  setFlowInterface: (flowInterface: FlowInterface | undefined) => void;
  setNodes: (nodes: FlowNode[]) => void;
  setEdges: (edges: Edge[]) => void;
  onNodesChange: OnNodesChange<FlowNode>;
  onEdgesChange: OnEdgesChange;
  onConnect: OnConnect;
  
  // Node operations
  addNode: (node: FlowNode) => void;
  updateNodeData: (nodeId: string, data: Partial<FlowNode['data']>) => void;
  deleteNode: (nodeId: string) => void;
  selectNode: (nodeId: string | null) => void;

  // Group meta-node
  /** Collapse the given (or currently-selected) nodes into one group node. */
  groupSelected: (nodeIds?: string[]) => string | null;
  /** Inline a group node's subgraph back into the parent flow. */
  ungroupNode: (groupId: string) => void;

  // Interface sections (flow.interface). Each edit is one undo step; a refused
  // edit leaves the flow untouched and shows why in a toast.
  /** Merge input nodes into a new section. Returns its id, or null when refused. */
  mergeIntoSection: (nodeIds: string[], label?: string) => string | null;
  /** Dissolve a section, keeping its nodes. Refused while its object port is wired. */
  unmergeSection: (sectionId: string) => boolean;
  moveInterfaceField: (nodeId: string, target: { section?: string; index: number }) => boolean;
  moveInterfaceSection: (sectionId: string, index: number) => boolean;
  updateInterfaceSection: (sectionId: string, patch: Partial<Omit<FlowSection, 'id' | 'items'>>) => boolean;
  /** Take a field out of its section, to the top level right after it. */
  removeFromSection: (nodeId: string) => boolean;
  /** Paste a clip (lib/flowClipboard) as new nodes and new sections. */
  pasteClip: (clip: FlowClip) => void;
  
  // Execution cache
  setNodeExecutionStatus: (nodeId: string, status: NodeExecutionStatus, output?: unknown, error?: ExecutionError, executionTime?: number) => void;
  setNodeOutput: (nodeId: string, output: unknown) => void;
  invalidateNode: (nodeId: string) => void;
  invalidateDownstream: (nodeId: string) => void;
  clearAllCache: () => void;
  getNodeCache: (nodeId: string) => NodeExecutionCache | undefined;
  isEdgeReady: (edgeId: string) => boolean;
  
  // Execution
  setIsExecuting: (isExecuting: boolean) => void;
  setExecutingNodeId: (nodeId: string | null) => void;
  addExecutionLog: (log: string) => void;
  clearExecutionLogs: () => void;
  setNodeProgress: (nodeId: string, progress: { percent?: number; message?: string } | undefined) => void;
  setPendingConnection: (pending: FlowState['pendingConnection']) => void;
  
  // Debug
  setDebugMode: (enabled: boolean) => void;
  toggleDebugMode: () => void;
  
  // Execution settings
  executionSettings: ExecutionSettings;
  setExecutionMode: (mode: ExecutionMode) => void;
  setRunStaleOnly: (runStaleOnly: boolean) => void;
  
  // Smart execution helpers
  getStaleNodes: () => FlowNode[];
  getNodesToExecute: (onlyStale?: boolean) => FlowNode[];
  markNodeCached: (nodeId: string) => void;
  
  // Flow operations
  loadFlow: (flow: FlowData) => void;
  exportFlow: () => FlowData;
  clearFlow: () => void;
  
  // Input node helpers
  getExposedInputs: () => FlowNode[];
  
  // History operations
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
  pushHistory: () => void;  // Manually push current state to history
}

// ============================================================================
// Helpers
// ============================================================================

/** The declared type of an input node, or null while it has no field. */
function inputNodeType(node: FlowNode): FlowType | null {
  try { return fieldOf(node).type; } catch { return null; }
}

/** What an input node emits in the editor: the canvas value when set, else the field's default. */
export function canvasValue(node: { id: string; type?: string; data: Record<string, any> }): unknown {
  if (node.data.value !== undefined) return node.data.value;
  try { return fieldDefault(fieldOf(node)); } catch { return undefined; }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/**
 * Get all downstream nodes from a given node
 */
function getDownstreamNodes(nodeId: string, edges: Edge[]): Set<string> {
  const downstream = new Set<string>();
  const queue = [nodeId];
  
  while (queue.length > 0) {
    const current = queue.shift()!;
    const outgoingEdges = edges.filter(e => e.source === current);
    
    for (const edge of outgoingEdges) {
      if (!downstream.has(edge.target)) {
        downstream.add(edge.target);
        queue.push(edge.target);
      }
    }
  }
  
  return downstream;
}

/**
 * Deep clone nodes and edges for history
 */
function cloneFlowState(nodes: FlowNode[], edges: Edge[], flowInterface?: FlowInterface): Omit<HistoryEntry, 'timestamp'> {
  return {
    nodes: JSON.parse(JSON.stringify(nodes)),
    edges: JSON.parse(JSON.stringify(edges)),
    flowInterface: flowInterface ? JSON.parse(JSON.stringify(flowInterface)) : undefined,
  };
}

/**
 * The interface and edges after nodes were removed: references to the removed
 * nodes leave the interface, and a section left empty takes the wires from
 * its object port with it (nothing is left to carry them).
 */
function settleInterface(flowInterface: FlowInterface | undefined, nodes: FlowNode[], edges: Edge[]): { flowInterface: FlowInterface | undefined; edges: Edge[] } {
  if (!flowInterface) return { flowInterface, edges };
  const next = normalizeInterface({ nodes, edges, interface: flowInterface });
  const live = new Set(sectionIdsIn(next));
  const dead = new Set(sectionIdsIn(flowInterface).filter((id) => !live.has(id)));
  return { flowInterface: next, edges: dead.size ? edges.filter((edge) => !dead.has(edge.source)) : edges };
}

/** The selected node ids, with each selected section card standing for its member nodes. */
export function selectedNodeIds(state: Pick<FlowState, 'nodes' | 'edges' | 'flowInterface' | 'selectedSectionIds'>): string[] {
  const ids = new Set(state.nodes.filter((n) => n.selected).map((n) => n.id));
  if (state.selectedSectionIds.length) {
    for (const section of inputSections(state)) {
      if (state.selectedSectionIds.includes(section.id)) for (const ref of section.items) ids.add(ref.field);
    }
  }
  return state.nodes.filter((n) => ids.has(n.id)).map((n) => n.id);
}

// ============================================================================
// Store
// ============================================================================

const initialNodes: FlowNode[] = [];
const initialEdges: Edge[] = [];

export const useFlowStore = create<FlowState>((set, get) => {
  /**
   * One edit of the interface through a core function. A thrown Error is the
   * core refusing the edit: its message is shown and nothing changes.
   */
  const editInterface = (compute: (graph: Graph) => FlowInterface): boolean => {
    const state = get();
    let next: FlowInterface;
    try {
      next = compute(graphOf(state));
    } catch (error) {
      toast((error as Error).message, 'error');
      return false;
    }
    if (!state.isUndoRedoing) get().pushHistory();
    const live = new Set(sectionIdsIn(next));
    set({ flowInterface: next, selectedSectionIds: state.selectedSectionIds.filter((id) => live.has(id)) });
    return true;
  };

  return {
  // Initial state
  flowId: null,
  flowName: 'Untitled Tool',
  flowMetadata: {},
  flowVersion: '1.0.0',
  flowInterface: undefined,
  nodes: initialNodes,
  edges: initialEdges,
  selectedSectionIds: [],
  
  // History state
  history: [],
  historyIndex: -1,
  isUndoRedoing: false,
  
  nodeCache: {},
  executingNodeId: null,
  nodeProgress: {},
  pendingConnection: null,
  selectedNodeId: null,
  isExecuting: false,
  executionLogs: [],
  liveExecutionTimer: null,
  debugMode: false,
  
  // Execution settings
  executionSettings: {
    mode: 'manual',
    runStaleOnly: false,
  },

  // Setters
  setFlowId: (id) => set({ flowId: id }),
  setFlowName: (name) => set({ flowName: name }),
  setFlowInterface: (flowInterface) => set({ flowInterface }),
  setNodes: (nodes) => set({ nodes }),
  setEdges: (edges) => set({ edges }),

  // Debug mode
  setDebugMode: (enabled) => set({ debugMode: enabled }),
  toggleDebugMode: () => set((state) => ({ debugMode: !state.debugMode })),
  
  // Execution settings
  setExecutionMode: (mode) => set((state) => ({
    executionSettings: { ...state.executionSettings, mode },
  })),
  setRunStaleOnly: (runStaleOnly) => set((state) => ({
    executionSettings: { ...state.executionSettings, runStaleOnly },
  })),
  
  // Smart execution helpers
  getStaleNodes: () => {
    const state = get();
    return state.nodes.filter(n => {
      const cache = state.nodeCache[n.id];
      return cache?.status === 'stale' || cache?.status === 'idle' || !cache;
    });
  },
  
  getNodesToExecute: (onlyStale = false) => {
    const state = get();
    if (!onlyStale) {
      return state.nodes;
    }
    
    // For stale-only execution, we need to include:
    // 1. All stale nodes
    // 2. All nodes that depend on stale nodes (they need inputs)
    const staleIds = new Set<string>();
    
    // First pass: find all stale/idle nodes
    for (const node of state.nodes) {
      const cache = state.nodeCache[node.id];
      if (cache?.status === 'stale' || cache?.status === 'idle' || !cache) {
        staleIds.add(node.id);
      }
    }
    
    // Second pass: Add all downstream nodes from stale nodes
    const edges = expandSectionEdges(state);
    for (const nodeId of Array.from(staleIds)) {
      const downstream = getDownstreamNodes(nodeId, edges);
      for (const downId of downstream) {
        staleIds.add(downId);
      }
    }
    
    return state.nodes.filter(n => staleIds.has(n.id));
  },
  
  markNodeCached: (nodeId) => {
    const state = get();
    const currentCache = state.nodeCache[nodeId];
    // Preserve all metadata (executionTime, lastExecutedAt, etc.) when marking as cached
    if (currentCache?.status === 'completed' || currentCache?.status === 'cached') {
      set({
        nodeCache: {
          ...state.nodeCache,
          [nodeId]: {
            ...currentCache,
            status: 'cached',
            fromCache: true,
            // Keep all existing metadata
          },
        },
      });
    }
  },

  // React Flow handlers
  onNodesChange: (changes) => {
    const state = get();
    
    // Check if this is a structural change that should be recorded
    // Changes come from the projected canvas (lib/sectionCanvas): they are
    // mapped back onto stored nodes, so a derived section card never lands here.
    const routed = applyCanvasChanges(changes, state);
    const hasStructuralChange = routed.applied.some(
      c => c.type === 'remove' || c.type === 'add'
    );
    
    // For position changes, we debounce by not recording every move
    // Instead we'll record on mouseup (handled separately)
    
    if (hasStructuralChange && !state.isUndoRedoing) {
      get().pushHistory();
    }
    
    const removed = routed.applied.some(c => c.type === 'remove');
    set({
      nodes: routed.nodes,
      selectedSectionIds: routed.selectedSectionIds,
      ...(removed ? settleInterface(state.flowInterface, routed.nodes, state.edges) : {}),
    });
  },
  
  onEdgesChange: (changes) => {
    const state = get();
    
    // Record history for edge removals
    const hasRemoval = changes.some(c => c.type === 'remove');
    if (hasRemoval && !state.isUndoRedoing) {
      get().pushHistory();
    }
    
    set({
      edges: applyEdgeChanges(changes, state.edges),
    });
  },
  
  onConnect: (connection) => {
    const state = get();

    // Type compatibility: when both port FlowTypes are known, refuse
    // incompatible edges (the registry of kinds knows what flows into what).
    const portType = (
      nodeId: string | null,
      handle: string | null | undefined,
      direction: 'source' | 'target'
    ): FlowType | null => {
      if (!nodeId) return null;
      const node = state.nodes.find((n) => n.id === nodeId);
      // A section's object port: an object of its member fields.
      if (!node) return direction === 'source' ? sectionSourceType(state, nodeId) : null;
      const data = node.data as Record<string, unknown>;
      const contract = data.contract as BlockContract | undefined;
      if (contract && handle) {
        return (direction === 'source' ? contract.outputs : contract.inputs)[handle] ?? null;
      }
      if (isFieldNode(node)) return inputNodeType(node);
      if (node.type === 'asset' && direction === 'source') {
        const assetKind = data.assetKind as string | undefined;
        if (assetKind === 'image') return { kind: 'image' };
        if (assetKind === 'schematic') return { kind: 'schematic' };
        // unknown/binary payload — let it connect anywhere
      }
      return null;
    };

    const sourceType = portType(connection.source, connection.sourceHandle, 'source');
    const targetType = portType(connection.target, connection.targetHandle, 'target');
    if (sourceType && targetType && !isTypeCompatible(sourceType, targetType)) {
      // Hand the decision to the user: adapt the target block's contract,
      // force the connection, or cancel. The editor renders the prompt.
      set({
        pendingConnection: {
          source: connection.source!,
          sourceHandle: connection.sourceHandle,
          target: connection.target!,
          targetHandle: connection.targetHandle,
          sourceType,
          targetType,
        },
      });
      get().addExecutionLog(
        `⚠ Type mismatch: ${sourceType.kind} → ${targetType.kind} (${connection.sourceHandle} → ${connection.targetHandle})`
      );
      return;
    }

    // Record history before adding edge
    if (!state.isUndoRedoing) {
      get().pushHistory();
    }

    // When a new connection is made, invalidate the target node
    const targetId = connection.target;
    if (targetId) {
      get().invalidateNode(targetId);
    }

    set({
      edges: addEdge(connection, state.edges),
    });
  },

  // Node operations
  addNode: (node) => {
    const state = get();
    
    // Record history before adding node
    if (!state.isUndoRedoing) {
      get().pushHistory();
    }
    
    set({
      nodes: [...state.nodes, node],
      nodeCache: {
        ...state.nodeCache,
        [node.id]: { status: 'idle' },
      },
    });
  },

  updateNodeData: (nodeId, data) => {
    const state = get();
    const node = state.nodes.find(n => n.id === nodeId);
    const isInputNode = isFieldNode(node);
    // Constant nodes are value producers too — the compiler bakes their `value`
    // as a literal, so a value change must re-run the flow in live mode exactly
    // like an input node (otherwise tweaking a constant does nothing live).
    const isValueNode = isInputNode || node?.type === 'constant';

    // For input/constant nodes, update the cache with the new value immediately
    // For code nodes, invalidate on code changes
    const shouldInvalidate = 'code' in data && !isValueNode;
    
    const nextNodes = renameInputConditions(state.nodes, state.nodes.map((node) =>
      node.id === nodeId
        ? { ...node, data: { ...node.data, ...data } }
        : node
    ));
    set({ nodes: nextNodes });
    
    // What an input node emits is its canvas value, or its field's default when
    // none is set — so a change to either one re-runs downstream. Other edits
    // to the field (label, description, layout) change nothing that runs.
    const updated = nextNodes.find(n => n.id === nodeId);
    const emitsDifferently = isInputNode && 'field' in data && !!node && !!updated
      && (!sameValue(canvasValue(node), canvasValue(updated)) || node.data.field?.name !== updated.data.field?.name);
    const valueChanged = isValueNode && ('value' in data || emitsDifferently);
    if (valueChanged) {
      const output = isInputNode && updated ? canvasValue(updated) : data.value;
      get().setNodeOutput(nodeId, { output });
      get().invalidateDownstream(nodeId);

      // Emit event for live execution if in live mode (debounced)
      const currentTimer = get().liveExecutionTimer;
      if (currentTimer) {
        clearTimeout(currentTimer);
      }

      const timer = setTimeout(() => {
        const currentSettings = get().executionSettings;
        if (currentSettings.mode === 'live') {
          window.dispatchEvent(new CustomEvent('polymerase:liveExecutionTrigger', {
            detail: { sourceNodeId: nodeId, type: 'input-change' }
          }));
        }
        set({ liveExecutionTimer: null });
      }, 300);

      set({ liveExecutionTimer: timer });
    } else if (shouldInvalidate) {
      get().invalidateNode(nodeId);

      // Emit event for live execution if in live mode (debounced)
      const currentTimer = get().liveExecutionTimer;
      if (currentTimer) {
        clearTimeout(currentTimer);
      }

      const timer = setTimeout(() => {
        const currentSettings = get().executionSettings;
        if (currentSettings.mode === 'live') {
          window.dispatchEvent(new CustomEvent('polymerase:liveExecutionTrigger', {
            detail: { sourceNodeId: nodeId, type: 'code-change' }
          }));
        }
        set({ liveExecutionTimer: null });
      }, 300);
      
      set({ liveExecutionTimer: timer });
    }
  },

  deleteNode: (nodeId) => {
    const state = get();

    if (!state.nodes.some((node) => node.id === nodeId)) {
      // A section card is a view of its members: deleting it unmerges the
      // section and keeps the nodes.
      if (inputSection(state, nodeId)) get().unmergeSection(nodeId);
      return;
    }
    
    // Record history before deleting
    if (!state.isUndoRedoing) {
      get().pushHistory();
    }
    
    const newCache = { ...state.nodeCache };
    delete newCache[nodeId];
    
    const nodes = state.nodes.filter((node) => node.id !== nodeId);
    const edges = state.edges.filter(
      (edge) => edge.source !== nodeId && edge.target !== nodeId
    );
    set({
      nodes,
      ...settleInterface(state.flowInterface, nodes, edges),
      selectedNodeId: state.selectedNodeId === nodeId ? null : state.selectedNodeId,
      nodeCache: newCache,
    });
  },

  selectNode: (nodeId) => {
    set({ selectedNodeId: nodeId });
  },

  // ── Group meta-node ───────────────────────────────────────────
  groupSelected: (nodeIds) => {
    const state = get();
    const byId = new Map(state.nodes.map((n) => [n.id, n]));
    const sections = inputSections(state);
    // A section card stands for its member nodes.
    const expand = (id: string) => (byId.has(id) ? [id] : sections.find((s) => s.id === id)?.items.map((r) => r.field) ?? []);
    // Resolve the selection: explicit ids → React Flow `selected` → single sel.
    let ids = nodeIds && nodeIds.length ? nodeIds.flatMap(expand) : selectedNodeIds(state);
    if (ids.length === 0 && state.selectedNodeId) ids = expand(state.selectedNodeId);
    ids = [...new Set(ids)];
    // Need at least 2 nodes to be a meaningful group (1 is allowed but odd).
    if (ids.length === 0) return null;

    // Two or more inputs and nothing else: they merge into a section of the
    // interface. No node is created, so the inputs keep their own ports.
    if (ids.length >= 2 && ids.every((id) => isFieldNode(byId.get(id)))) {
      const current = sections.find((s) => s.items.some((r) => r.field === ids[0]));
      if (current && current.items.length === ids.length && current.items.every((r) => ids.includes(r.field))) return current.id;
      return get().mergeIntoSection(ids);
    }

    // A group node takes its nodes out of the flow. A section that would lose
    // every member this way cannot keep the wires from its object port.
    const taken = new Set(ids);
    for (const section of sections) {
      if (section.items.every((r) => taken.has(r.field)) && state.edges.some((e) => e.source === section.id)) {
        toast(`Group "${section.label}" has wires from its object port. Remove them, or unmerge it, before grouping its inputs with other nodes.`, 'error');
        return null;
      }
    }

    // Producing-port FlowType resolver, so boundary ports carry real types.
    const typeOf = (sourceId: string, handle: string | null | undefined): FlowType => {
      const node = byId.get(sourceId);
      if (!node) return sectionSourceType(state, sourceId) ?? { kind: 'unknown' };
      const contract = node.data.contract;
      if (contract) {
        const keys = Object.keys(contract.outputs);
        const key = handle && keys.includes(handle) ? handle : keys.length === 1 ? keys[0] : handle ?? '';
        if (key && contract.outputs[key]) return contract.outputs[key];
      }
      if (isFieldNode(node)) return inputNodeType(node) ?? { kind: 'unknown' };
      if (node.type === 'constant') {
        const dt = node.data.dataType;
        if (dt === 'number') return { kind: 'number' };
        if (dt === 'boolean') return { kind: 'boolean' };
        return { kind: 'string' };
      }
      return { kind: 'unknown' };
    };

    if (!state.isUndoRedoing) get().pushHistory();

    const groupId = nextGroupId();
    const result = deriveGroup(
      state.nodes as unknown as GroupNodeLike[],
      state.edges as unknown as GroupEdge[],
      ids,
      { groupId, label: 'Group', typeOf }
    );

    // Centroid of the selection for the group node's position.
    const sel = ids.map((id) => byId.get(id)).filter(Boolean) as FlowNode[];
    const cx = sel.reduce((s, n) => s + (n.position?.x ?? 0), 0) / sel.length;
    const cy = sel.reduce((s, n) => s + (n.position?.y ?? 0), 0) / sel.length;

    // The transform returns plain GroupNodeLike objects (no React Flow props);
    // re-attach position/selected for nodes that survive, and build the group.
    const surviving = result.nodes
      .filter((n) => n.id !== groupId)
      .map((n) => byId.get(n.id))
      .filter(Boolean) as FlowNode[];
    const groupNode = result.nodes.find((n) => n.id === groupId)!;
    const newGroup: FlowNode = {
      id: groupId,
      type: 'group',
      position: { x: cx, y: cy },
      data: groupNode.data as FlowNode['data'],
      selected: true,
    };

    const newCache = { ...state.nodeCache };
    for (const id of ids) delete newCache[id];
    newCache[groupId] = { status: 'idle' };

    const groupedNodes = [...surviving.map((n) => ({ ...n, selected: false })), newGroup];
    set({
      nodes: groupedNodes,
      ...settleInterface(state.flowInterface, groupedNodes, result.edges as unknown as Edge[]),
      selectedSectionIds: [],
      selectedNodeId: groupId,
      nodeCache: newCache,
    });
    return groupId;
  },

  ungroupNode: (groupId) => {
    const state = get();
    const node = state.nodes.find((n) => n.id === groupId);
    if (!node) return;

    const group = node;
    if (group.type !== 'group') return;
    const data = group.data as unknown as GroupNodeData;
    if (!data.subgraph) return;

    if (!state.isUndoRedoing) get().pushHistory();

    const result = inlineGroup(
      state.nodes as unknown as GroupNodeLike[],
      state.edges as unknown as GroupEdge[],
      groupId
    );

    // Restore React Flow node props: subgraph nodes carry their own
    // position/data already (captured at group time); offset them around the
    // group's current position so they don't all stack at the origin.
    const gx = group.position?.x ?? 0;
    const gy = group.position?.y ?? 0;
    const subIds = new Set(data.subgraph.nodes.map((n) => n.id));
    const survivors = new Map(state.nodes.filter((n) => n.id !== groupId).map((n) => [n.id, n]));

    let i = 0;
    const restored: FlowNode[] = result.nodes.map((n) => {
      const prev = survivors.get(n.id);
      if (prev) return prev;
      // Reconstructed subgraph node.
      const sub = n as unknown as FlowNode;
      const pos = sub.position ?? { x: gx + (i % 3) * 220, y: gy + Math.floor(i / 3) * 140 };
      i++;
      return { ...sub, position: pos, selected: subIds.has(n.id) };
    });

    const newCache = { ...state.nodeCache };
    delete newCache[groupId];
    for (const id of subIds) if (!newCache[id]) newCache[id] = { status: 'idle' };

    set({
      nodes: restored,
      edges: result.edges as unknown as Edge[],
      selectedNodeId: null,
      nodeCache: newCache,
    });
  },

  // ── Interface sections ────────────────────────────────────────
  mergeIntoSection: (nodeIds, label) => {
    const before = new Set(sectionIdsIn(get().flowInterface));
    if (!editInterface((graph) => mergeFields(graph, nodeIds, label))) return null;
    const created = sectionIdsIn(get().flowInterface).find((id) => !before.has(id)) ?? null;
    // Only an input section is a card on the canvas; an output section lives in the Interface panel alone.
    if (created && inputSection(get(), created)) {
      // The new card is what is selected now, in place of the nodes it holds.
      set((state) => ({
        nodes: state.nodes.map((n) => (n.selected ? { ...n, selected: false } : n)),
        selectedSectionIds: [created],
        selectedNodeId: created,
      }));
    }
    return created;
  },

  unmergeSection: (sectionId) => {
    if (!editInterface((graph) => unmergeInterfaceSection(graph, sectionId))) return false;
    if (get().selectedNodeId === sectionId) set({ selectedNodeId: null });
    return true;
  },

  moveInterfaceField: (nodeId, target) => editInterface((graph) => moveField(graph, nodeId, target)),

  moveInterfaceSection: (sectionId, index) => editInterface((graph) => moveSection(graph, sectionId, index)),

  updateInterfaceSection: (sectionId, patch) => editInterface((graph) => updateSection(graph, sectionId, patch)),

  removeFromSection: (nodeId) => editInterface((graph) => {
    const iface = normalizeInterface(graph);
    const section = sectionOf(iface, nodeId);
    if (!section) throw new Error('This input is not in a group.');
    const kind = iface.inputs.some((item) => isSectionItem(item) && item.section.id === section.id) ? 'inputs' : 'outputs';
    const at = iface[kind].findIndex((item) => isSectionItem(item) && item.section.id === section.id);
    // Right after its section; in the section's own place when it was the last member.
    return moveField(graph, nodeId, { index: section.items.length > 1 ? at + 1 : at });
  }),

  pasteClip: (clip) => {
    const state = get();
    let pasted: ReturnType<typeof pasteClipInto>;
    try {
      pasted = pasteClipInto(clip, state);
    } catch (error) {
      toast((error as Error).message, 'error');
      return;
    }
    if (!state.isUndoRedoing) get().pushHistory();
    const inSection = new Set(
      inputSections({ nodes: pasted.nodes, edges: pasted.edges, flowInterface: pasted.flowInterface })
        .filter((s) => pasted.sectionIds.includes(s.id))
        .flatMap((s) => s.items.map((r) => r.field)),
    );
    const nodeCache = { ...state.nodeCache };
    for (const id of pasted.nodeIds) nodeCache[id] = { status: 'idle' };
    set({
      // A pasted section is selected as its card, not as its members.
      nodes: pasted.nodes.map((n) => (inSection.has(n.id) ? { ...n, selected: false } : n)),
      edges: pasted.edges,
      flowInterface: pasted.flowInterface,
      selectedSectionIds: pasted.sectionIds,
      nodeCache,
    });
  },

  // Execution cache
  setNodeExecutionStatus: (nodeId, status, output, error, executionTime) => {
    set({
      nodeCache: {
        ...get().nodeCache,
        [nodeId]: {
          ...get().nodeCache[nodeId],
          status,
          output: output !== undefined ? output : get().nodeCache[nodeId]?.output,
          error,  // Store full structured ExecutionError
          lastExecutedAt: status === 'completed' ? Date.now() : get().nodeCache[nodeId]?.lastExecutedAt,
          executionTime: executionTime !== undefined ? executionTime : get().nodeCache[nodeId]?.executionTime,
        },
      },
    });
  },
  
  setNodeOutput: (nodeId, output) => {
    set({
      nodeCache: {
        ...get().nodeCache,
        [nodeId]: {
          ...get().nodeCache[nodeId],
          status: 'completed',
          output,
          lastExecutedAt: Date.now(),
        },
      },
    });
  },
  
  invalidateNode: (nodeId) => {
    const state = get();
    const downstream = getDownstreamNodes(nodeId, expandSectionEdges(state));
    
    const newCache = { ...state.nodeCache };
    
    // Mark this node as stale
    newCache[nodeId] = {
      ...newCache[nodeId],
      status: 'stale',
    };
    
    // Mark all downstream nodes as stale
    for (const downstreamId of downstream) {
      newCache[downstreamId] = {
        ...newCache[downstreamId],
        status: 'stale',
      };
    }
    
    set({ nodeCache: newCache });
  },
  
  invalidateDownstream: (nodeId) => {
    const state = get();
    const downstream = getDownstreamNodes(nodeId, expandSectionEdges(state));
    
    const newCache = { ...state.nodeCache };
    
    for (const downstreamId of downstream) {
      newCache[downstreamId] = {
        ...newCache[downstreamId],
        status: 'stale',
      };
    }
    
    set({ nodeCache: newCache });
  },
  
  clearAllCache: () => {
    const newCache: Record<string, NodeExecutionCache> = {};
    for (const node of get().nodes) {
      newCache[node.id] = { status: 'idle' };
    }
    set({ nodeCache: newCache });
  },
  
  getNodeCache: (nodeId) => {
    return get().nodeCache[nodeId];
  },
  
  isEdgeReady: (edgeId) => {
    const state = get();
    const edge = state.edges.find(e => e.id === edgeId);
    if (!edge) return false;
    
    const sourceCache = state.nodeCache[edge.source];
    return sourceCache?.status === 'completed';
  },

  // Execution
  setIsExecuting: (isExecuting) => set({ isExecuting }),

  setNodeProgress: (nodeId, progress) =>
    set((state) => ({ nodeProgress: { ...state.nodeProgress, [nodeId]: progress } })),

  setPendingConnection: (pending) => set({ pendingConnection: pending }),
  setExecutingNodeId: (nodeId) => set({ executingNodeId: nodeId }),
  
  addExecutionLog: (log) => {
    set({
      executionLogs: [...get().executionLogs, `[${new Date().toLocaleTimeString()}] ${log}`],
    });
  },
  
  clearExecutionLogs: () => set({ executionLogs: [] }),

  // Flow operations
  loadFlow: (flow) => {
    // The current format only. Both checks throw before any state is touched,
    // so a document in another format is refused whole, never half-loaded.
    assertFlowFormat(flow);
    for (const node of flow.nodes) if (isFieldNode(node)) fieldOf(node);
    const nodeTypes = new Map(flow.nodes.map(node => [node.id, node.type]));
    const inputTypes = INPUT_NODE_TYPES;
    const newCache: Record<string, NodeExecutionCache> = {};
    for (const node of flow.nodes) {
      newCache[node.id] = { status: 'idle' };
    }
    
    set({
      flowId: flow.id,
      flowName: flow.name,
      flowMetadata: flow.metadata ?? {},
      flowVersion: flow.version ?? '1.0.0',
      flowInterface: flow.interface,
      nodes: flow.nodes.map((node: NodeData) => ({
        id: node.id,
        type: node.type,
        position: node.position,
        data: node.data,
      })),
      edges: flow.edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: inputTypes.has(nodeTypes.get(edge.source) ?? '') ? 'output' : edge.sourceHandle,
        targetHandle: nodeTypes.get(edge.target) === 'output' ? 'input' : edge.targetHandle,
      })),
      nodeCache: newCache,
      selectedSectionIds: [],
      executionLogs: [],
      // Clear history when loading a new flow
      history: [],
      historyIndex: -1,
    });
  },

  exportFlow: () => {
    const state = get();
    // The stored document: stored nodes only, never a derived section card.
    const stored = toStoredGraph(state);
    return {
      format: FLOW_FORMAT,
      id: state.flowId || uuid(),
      name: state.flowName,
      version: state.flowVersion,
      metadata: state.flowMetadata,
      // The interface is written consistent with the nodes; a flow that never had one stays without one.
      ...stored,
      createdAt: Date.now(),
    };
  },

  clearFlow: () => {
    set({
      flowId: null,
      flowName: 'Untitled Tool',
  flowMetadata: {},
  flowVersion: '1.0.0',
      flowInterface: undefined,
      nodes: [],
      edges: [],
      selectedSectionIds: [],
      nodeCache: {},
      selectedNodeId: null,
      executionLogs: [],
      // Clear history when clearing flow
      history: [],
      historyIndex: -1,
    });
  },
  
  // Input node helpers
  getExposedInputs: () => {
    const state = get();
    return state.nodes.filter(
      node => isFieldNode(node) && !node.data.isConstant
    );
  },
  
  // History operations
  pushHistory: () => {
    const state = get();
    if (state.isUndoRedoing) return;  // Don't record during undo/redo
    
    const entry: HistoryEntry = {
      ...cloneFlowState(state.nodes, state.edges, state.flowInterface),
      timestamp: Date.now(),
    };
    
    // If we're not at the end of history, truncate future entries
    let newHistory = state.historyIndex >= 0 
      ? state.history.slice(0, state.historyIndex + 1)
      : [...state.history];
    
    // Add new entry
    newHistory.push(entry);
    
    // Limit history size
    if (newHistory.length > MAX_HISTORY_SIZE) {
      newHistory = newHistory.slice(-MAX_HISTORY_SIZE);
    }
    
    set({
      history: newHistory,
      historyIndex: -1,  // Reset to present
    });
  },
  
  undo: () => {
    const state = get();
    
    // Calculate which history entry to go to
    const currentIndex = state.historyIndex === -1 
      ? state.history.length - 1  // We're at present, go to last history entry
      : state.historyIndex - 1;   // Go back one more
    
    if (currentIndex < 0 || state.history.length === 0) return;  // Nothing to undo
    
    // If at present, save current state first
    if (state.historyIndex === -1) {
      const currentEntry: HistoryEntry = {
        ...cloneFlowState(state.nodes, state.edges, state.flowInterface),
        timestamp: Date.now(),
      };
      set({
        history: [...state.history, currentEntry],
        isUndoRedoing: true,
      });
    } else {
      set({ isUndoRedoing: true });
    }
    
    const targetEntry = state.history[currentIndex];
    
    set({
      nodes: JSON.parse(JSON.stringify(targetEntry.nodes)),
      edges: JSON.parse(JSON.stringify(targetEntry.edges)),
      flowInterface: targetEntry.flowInterface ? JSON.parse(JSON.stringify(targetEntry.flowInterface)) : undefined,
      selectedSectionIds: [],
      historyIndex: currentIndex,
      isUndoRedoing: false,
    });
  },
  
  redo: () => {
    const state = get();
    
    if (state.historyIndex === -1 || state.historyIndex >= state.history.length - 1) {
      return;  // Nothing to redo (at present or at end)
    }
    
    const nextIndex = state.historyIndex + 1;
    const targetEntry = state.history[nextIndex];
    
    set({
      isUndoRedoing: true,
    });
    
    // If next is the last entry (present), just restore and reset index
    const isAtPresent = nextIndex === state.history.length - 1;
    
    set({
      nodes: JSON.parse(JSON.stringify(targetEntry.nodes)),
      edges: JSON.parse(JSON.stringify(targetEntry.edges)),
      flowInterface: targetEntry.flowInterface ? JSON.parse(JSON.stringify(targetEntry.flowInterface)) : undefined,
      selectedSectionIds: [],
      historyIndex: isAtPresent ? -1 : nextIndex,
      isUndoRedoing: false,
    });
  },
  
  canUndo: () => {
    const state = get();
    // Can undo if there's history and we're either at present or not at the first entry
    return state.history.length > 0 && (state.historyIndex === -1 || state.historyIndex > 0);
  },
  
  canRedo: () => {
    const state = get();
    // Can redo if we're in history (not at present)
    return state.historyIndex !== -1 && state.historyIndex < state.history.length - 1;
  },
  };
});

/** "Merge inputs into group": the selected inputs become a section of the interface. */
export function mergeSelectedInputs(): string | null {
  const state = useFlowStore.getState();
  let ids = selectedNodeIds(state);
  if (!ids.length && state.selectedNodeId && state.nodes.some((n) => n.id === state.selectedNodeId)) ids = [state.selectedNodeId];
  return state.mergeIntoSection(ids);
}

/** "Unmerge group": the selected section card, or the section of the selected input. */
export function unmergeSelectedSection(): boolean {
  const state = useFlowStore.getState();
  const sections = inputSections(state);
  const selected = selectedNodeIds(state);
  const id = state.selectedSectionIds[0]
    ?? sections.find((s) => s.id === state.selectedNodeId)?.id
    ?? sections.find((s) => s.items.some((r) => selected.includes(r.field) || r.field === state.selectedNodeId))?.id;
  if (!id) {
    toast('Select a group, or an input inside one, to unmerge.', 'info');
    return false;
  }
  return state.unmergeSection(id);
}
