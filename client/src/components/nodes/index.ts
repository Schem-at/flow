/**
 * Node type exports
 */

import CodeNode from './CodeNode';
import InputNode from './InputNode';
import FormNode from './FormNode';
import OutputNode from './OutputNode';
import ViewerNode from './ViewerNode';
import FileInputNode from './FileInputNode';
import SubflowNode from './SubflowNode';
import AssetNode from './AssetNode';
import CommentNode from './CommentNode';
import FrameNode from './FrameNode';
import RerouteNode from './RerouteNode';
import ConstantNode from './ConstantNode';
import BundleNode from './BundleNode';
import UnbundleNode from './UnbundleNode';
import InspectNode from './InspectNode';
import GroupNode from './GroupNode';
import SwitchNode from './SwitchNode';
import MapNode from './MapNode';
import PreviewNode from './PreviewNode';
import BranchNode from './BranchNode';
import RepeatNode from './RepeatNode';
import ExportNode from './ExportNode';
import { withNodeBoundary } from './NodeErrorBoundary';

/**
 * Every node component is wrapped in a per-node error boundary
 * (`withNodeBoundary`) so a single throwing node renders a compact fallback card
 * instead of unwinding the React tree and blanking the WHOLE canvas. The
 * boundary preserves displayName and forwards all NodeProps — see
 * `NodeErrorBoundary.tsx` for the rationale and the fallback/edge tradeoff.
 *
 * `wrap()` applies the boundary so the type registered with React Flow is always
 * the boundaried component, for ALL node types (core, I/O, meta-nodes).
 */
const wrap = withNodeBoundary;

export const nodeTypes = {
  // Core nodes
  code: wrap(CodeNode),
  script: wrap(CodeNode),

  // Universal I/O nodes
  file_input: wrap(InputNode),
  output: wrap(OutputNode),
  export: wrap(ExportNode),

  // Unified input node - handles primitive data types
  input: wrap(InputNode),

  // Dense multi-field input form (expands to input + bundle nodes at compile)
  form: wrap(FormNode),

  // Unified preview node (compact wire tap <-> expanded 3D/image/table viewer)
  preview: wrap(PreviewNode),
  // Viewer node - accepts any input (expanded alias)
  viewer: wrap(ViewerNode),

  // Bundled binary asset (saved inside the flow)
  asset: wrap(AssetNode),

  // Subflow node - embedded reusable flows (auto-lowered to group at compile)
  subflow: wrap(SubflowNode),

  // Meta / visual-tidiness nodes
  comment: wrap(CommentNode),     // sticky note (decorative)
  frame: wrap(FrameNode),         // backdrop rectangle (decorative)
  reroute: wrap(RerouteNode),     // pass-through wire dot
  constant: wrap(ConstantNode),   // emits a literal value

  // Semantic "object" meta-nodes
  bundle: wrap(BundleNode),       // packs named inputs into one object
  unbundle: wrap(UnbundleNode),   // splits an object into named outputs
  inspect: wrap(InspectNode),     // transparent value tap with a live preview

  // Group / subflow meta-node (collapsed nested subgraph)
  group: wrap(GroupNode),

  // Control-flow meta-nodes
  switch: wrap(SwitchNode),       // selects one of N case inputs by a selector index
  branch: wrap(BranchNode),       // lazy conditional if/else (runs only taken branch)
  map: wrap(MapNode),             // iterates a body subgraph over a list → list
  repeat: wrap(RepeatNode),       // iterative reduce/loop over a body subgraph

};

export { CodeNode, InputNode, OutputNode, ExportNode, ViewerNode, PreviewNode, FileInputNode, SubflowNode, AssetNode, CommentNode, FrameNode, RerouteNode, ConstantNode, BundleNode, UnbundleNode, InspectNode, GroupNode, SwitchNode, BranchNode, MapNode, RepeatNode };
