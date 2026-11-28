import { uuid } from '../../lib/uuid';
/**
 * Editor Toolbar - Node palette, subflows, and actions
 */

import { useCallback, useState } from 'react';
import {
  Zap,
  FormInput,
  Hash,
  Type,
  ToggleLeft,
  Upload,
  ArrowRightFromLine,
  Eye,
  ChevronDown,
  ChevronUp,
  PanelLeftClose,
  PanelLeftOpen,
  GripVertical,
  Package,
  Archive,
  Globe,
  StickyNote,
  Square,
  Circle,
  Pi,
  PackageOpen,
  ScanEye,
  Boxes,
  GitFork,
  GitBranch,
  Repeat,
  RefreshCw,
  FileArchive,
} from 'lucide-react';
import { useFlowStore, type FlowNode } from '../../store/flowStore';
import { ModuleBrowser } from './ModuleBrowser';
import { features } from '../../config/features';
import { DEFAULT_BLOCK_SOURCE, DEFAULT_BLOCK_CONTRACT, contractToIO } from '../../lib/block/io-compat';
import { EXAMPLE_BLOCKS, EXAMPLE_BLOCK_CONTRACTS } from '../../lib/block/examples';
import { defaultMapData } from '../../lib/makeMap';
import { defaultBranchData, defaultRepeatData } from '../../lib/makeControlNodes';

interface NodeTemplate {
  type: string;
  label: string;
  Icon: typeof Zap;
  description: string;
  color: string;
  bg: string;
  border: string;
  defaultValue?: unknown;
  dataType?: 'number' | 'string' | 'boolean';
  config?: Record<string, unknown>;
  /** Extra top-level node fields (e.g. zIndex for backdrops). */
  nodeProps?: Record<string, unknown>;
  /** Action templates operate on the selection instead of adding a node. */
  action?: 'group';
}

const nodeCategories: { name: string; nodes: NodeTemplate[] }[] = [
  {
    name: 'Logic',
    nodes: [
      {
        type: 'code',
        label: 'Code',
        Icon: Zap,
        description: 'Run a code block',
        color: 'text-green-400',
        bg: 'bg-green-500/10',
        border: 'border-green-500/20',
        config: {
          code: DEFAULT_BLOCK_SOURCE,
          contract: DEFAULT_BLOCK_CONTRACT,
          io: contractToIO(DEFAULT_BLOCK_CONTRACT),
        },
      },
      {
        type: 'preview',
        label: 'Preview',
        Icon: ScanEye,
        description: 'Compact wire tap or expanded 3D/image/table preview',
        color: 'text-teal-400',
        bg: 'bg-teal-500/10',
        border: 'border-teal-500/20',
        config: { mode: 'compact' },
      },
      {
        type: 'viewer',
        label: 'Viewer',
        Icon: Eye,
        description: 'Expanded 3D/image/table preview card',
        color: 'text-pink-400',
        bg: 'bg-pink-500/10',
        border: 'border-pink-500/20',
      },
    ],
  },
  {
    name: 'Inputs',
    nodes: [
      { type: 'form', label: 'Form', Icon: FormInput, description: 'Build a custom form and its input API', color: 'text-brand-300', bg: 'bg-brand-500/10', border: 'border-brand-500/20', config: { fields: [], bundle: { enabled: true, name: 'values' } } },
      {
        type: 'input',
        label: 'Number',
        Icon: Hash,
        description: 'Number input (field or slider)',
        color: 'text-purple-400',
        bg: 'bg-purple-500/10',
        border: 'border-purple-500/20',
        dataType: 'number',
        defaultValue: 0,
        config: { widgetType: 'number' },
      },
      {
        type: 'input',
        label: 'Text',
        Icon: Type,
        description: 'Text input (field or textarea)',
        color: 'text-purple-400',
        bg: 'bg-purple-500/10',
        border: 'border-purple-500/20',
        dataType: 'string',
        defaultValue: '',
        config: { widgetType: 'text' },
      },
      {
        type: 'input',
        label: 'Boolean',
        Icon: ToggleLeft,
        description: 'True/False toggle',
        color: 'text-purple-400',
        bg: 'bg-purple-500/10',
        border: 'border-purple-500/20',
        dataType: 'boolean',
        defaultValue: false,
        config: { widgetType: 'boolean' },
      },
      {
        type: 'file_input',
        label: 'File',
        Icon: Upload,
        description: 'Load file (schematic, image, CSV, etc.)',
        color: 'text-orange-400',
        bg: 'bg-orange-500/10',
        border: 'border-orange-500/20',
      },
      {
        type: 'asset',
        label: 'Asset',
        Icon: Archive,
        description: 'Bundle a schematic/image inside the flow',
        color: 'text-amber-400',
        bg: 'bg-amber-500/10',
        border: 'border-amber-500/20',
      },
    ],
  },
  {
    name: 'Outputs',
    nodes: [
      {
        type: 'output',
        label: 'Output',
        Icon: ArrowRightFromLine,
        description: 'Tool output with preview & download',
        color: 'text-cyan-400',
        bg: 'bg-cyan-500/10',
        border: 'border-cyan-500/20',
      },
      {
        type: 'export',
        label: 'Export',
        Icon: FileArchive,
        description: 'Convert format (.schem/.litematic/.png/.zip)',
        color: 'text-emerald-400',
        bg: 'bg-emerald-500/10',
        border: 'border-emerald-500/20',
        config: { format: 'schem', filename: 'output' },
      },
    ],
  },
  {
    name: 'Meta',
    nodes: [
      {
        type: 'constant',
        label: 'Constant',
        Icon: Pi,
        description: 'Emit a fixed literal value',
        color: 'text-neutral-300',
        bg: 'bg-neutral-500/10',
        border: 'border-neutral-500/20',
        defaultValue: 0,
        config: { dataType: 'number' },
      },
      {
        type: 'reroute',
        label: 'Reroute',
        Icon: Circle,
        description: 'Pass-through dot to tidy wires',
        color: 'text-neutral-300',
        bg: 'bg-neutral-500/10',
        border: 'border-neutral-500/20',
      },
      {
        type: 'bundle',
        label: 'Bundle',
        Icon: Package,
        description: 'Pack named inputs into one object',
        color: 'text-violet-300',
        bg: 'bg-violet-500/10',
        border: 'border-violet-500/20',
        config: { bundleFields: [{ name: 'a' }, { name: 'b' }] },
      },
      {
        type: 'unbundle',
        label: 'Unbundle',
        Icon: PackageOpen,
        description: 'Split an object into named outputs',
        color: 'text-violet-300',
        bg: 'bg-violet-500/10',
        border: 'border-violet-500/20',
        config: { bundleFields: [{ name: 'a' }, { name: 'b' }] },
      },
      {
        type: 'inspect',
        label: 'Inspect',
        Icon: ScanEye,
        description: 'Tap a wire to preview its live value',
        color: 'text-teal-300',
        bg: 'bg-teal-500/10',
        border: 'border-teal-500/20',
      },
      {
        type: 'group',
        label: 'Group Selection',
        Icon: Boxes,
        description: 'Collapse the selected nodes into one group',
        color: 'text-indigo-300',
        bg: 'bg-indigo-500/10',
        border: 'border-indigo-500/20',
        action: 'group',
      },
      {
        type: 'switch',
        label: 'Switch',
        Icon: GitFork,
        description: 'Select one of N inputs by a numeric index',
        color: 'text-amber-300',
        bg: 'bg-amber-500/10',
        border: 'border-amber-500/20',
        config: { caseCount: 2 },
      },
      {
        type: 'branch',
        label: 'Branch (If)',
        Icon: GitBranch,
        description: 'Lazy conditional — only runs the taken branch',
        color: 'text-fuchsia-300',
        bg: 'bg-fuchsia-500/10',
        border: 'border-fuchsia-500/20',
        config: defaultBranchData() as unknown as Record<string, unknown>,
      },
      {
        type: 'map',
        label: 'Map',
        Icon: Repeat,
        description: 'Run a body over every list item → list of results',
        color: 'text-cyan-300',
        bg: 'bg-cyan-500/10',
        border: 'border-cyan-500/20',
        config: defaultMapData() as unknown as Record<string, unknown>,
      },
      {
        type: 'repeat',
        label: 'Repeat',
        Icon: RefreshCw,
        description: 'Iteratively thread state through a body N times',
        color: 'text-sky-300',
        bg: 'bg-sky-500/10',
        border: 'border-sky-500/20',
        config: defaultRepeatData() as unknown as Record<string, unknown>,
      },
      {
        type: 'comment',
        label: 'Comment',
        Icon: StickyNote,
        description: 'Sticky note (no execution)',
        color: 'text-amber-300',
        bg: 'bg-amber-500/10',
        border: 'border-amber-500/20',
        config: { label: '' },
      },
      {
        type: 'frame',
        label: 'Frame',
        Icon: Square,
        description: 'Labeled backdrop behind nodes',
        color: 'text-indigo-300',
        bg: 'bg-indigo-500/10',
        border: 'border-indigo-500/20',
        config: { label: 'Frame' },
        // Render behind regular nodes.
        nodeProps: { zIndex: -1 },
      },
    ],
  },
  {
    // Platform primitives: ready-made blocks that talk to schemati
    // (search / fetch / upload), droppable like any other node.
    name: 'Schemati',
    nodes: EXAMPLE_BLOCKS.filter((b) => b.category === 'platform').map((example) => ({
      type: 'code',
      label: example.name,
      Icon: Globe,
      description: example.description,
      color: 'text-sky-400',
      bg: 'bg-sky-500/10',
      border: 'border-sky-500/20',
      config: {
        label: `Schemati ${example.name}`,
        code: example.source,
        contract: EXAMPLE_BLOCK_CONTRACTS[example.id],
        io: contractToIO(EXAMPLE_BLOCK_CONTRACTS[example.id]),
      },
    })),
  },
  {
    // Every example block, droppable as a ready-made node with typed ports.
    name: 'Examples',
    nodes: EXAMPLE_BLOCKS.filter((b) => !b.category).map((example) => ({
      type: 'code',
      label: example.name,
      Icon: Zap,
      description: example.description,
      color: 'text-emerald-400',
      bg: 'bg-emerald-500/10',
      border: 'border-emerald-500/20',
      config: {
        label: example.name,
        code: example.source,
        contract: EXAMPLE_BLOCK_CONTRACTS[example.id],
        io: contractToIO(EXAMPLE_BLOCK_CONTRACTS[example.id]),
      },
    })),
  },
];

// Schemati palette category is gated behind the schematiNodes feature flag.
const visibleCategories = features.schematiNodes
  ? nodeCategories
  : nodeCategories.filter((c) => c.name !== 'Schemati');

// ============================================================================
// Main Toolbar Component
// ============================================================================

export function Toolbar() {
  const addNode = useFlowStore((state) => state.addNode);
  const groupSelected = useFlowStore((state) => state.groupSelected);

  const [expandedCategories, setExpandedCategories] = useState<string[]>(['Logic', 'Inputs', 'Outputs', 'Meta', 'Schemati']);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<'nodes' | 'modules'>('nodes');

  const toggleCategory = (category: string) => {
    setExpandedCategories(prev => 
      prev.includes(category) 
        ? prev.filter(c => c !== category)
        : [...prev, category]
    );
  };

  const handleAddNode = useCallback((template: NodeTemplate) => {
    // Action templates (group) operate on the current selection.
    if (template.action === 'group') {
      groupSelected();
      return;
    }
    const id = `${template.type}-${uuid().slice(0, 8)}`;
    const newNode: FlowNode = {
      id,
      type: template.type,
      position: { x: 100 + Math.random() * 100, y: 100 + Math.random() * 100 },
      data: {
        label: template.label,
        value: template.defaultValue,
        dataType: template.dataType,
        ...template.config
      },
      ...template.nodeProps,
    };
    addNode(newNode);
  }, [addNode, groupSelected]);

  const onDragStart = (event: React.DragEvent, nodeType: string, template?: NodeTemplate) => {
    event.dataTransfer.setData('application/reactflow', nodeType);

    if (template) {
      event.dataTransfer.setData('application/reactflow-data', JSON.stringify({
        label: template.label,
        value: template.defaultValue,
        dataType: template.dataType,
        ...template.config
      }));
      if (template.nodeProps) {
        event.dataTransfer.setData(
          'application/reactflow-nodeprops',
          JSON.stringify(template.nodeProps)
        );
      }
    }

    event.dataTransfer.effectAllowed = 'move';
  };

  if (isCollapsed) {
    return (
      <div className="h-full border-r border-neutral-800/30 bg-[#07070a] flex flex-col items-center py-3 px-1.5 gap-2">
        <button
          onClick={() => setIsCollapsed(false)}
          className="p-2 rounded-lg text-neutral-500 hover:text-white hover:bg-white/5 transition-all"
          title="Expand Toolbar"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
        <div className="w-px flex-1 bg-neutral-800/30" />
        {/* Quick-add icons when collapsed */}
        {visibleCategories.flatMap(c => c.nodes).slice(0, 5).map(node => (
          <button
            key={node.type}
            onClick={() => handleAddNode(node)}
            className={`p-1.5 rounded-lg hover:bg-white/5 transition-all ${node.color}`}
            title={node.label}
          >
            <node.Icon className="w-4 h-4" />
          </button>
        ))}
      </div>
    );
  }

  return (
    <>
      <div className="h-full w-60 bg-[#07070a] border-r border-neutral-800/30 flex flex-col shrink-0">
        <div className="px-3 py-2 border-b border-neutral-800/30 flex items-center justify-between">
          <div className="flex items-center gap-1">
            <button
              onClick={() => setActiveTab('nodes')}
              className={`flex items-center gap-1.5 px-2 py-1 text-[10px] font-medium rounded transition-colors ${
                activeTab === 'nodes' ? 'bg-white/[0.07] text-white' : 'text-neutral-500 hover:text-neutral-300'
              }`}
            >
              <Zap className="w-3 h-3 text-green-400" />
              Nodes
            </button>
            {features.modules && (
              <button
                onClick={() => setActiveTab('modules')}
                className={`flex items-center gap-1.5 px-2 py-1 text-[10px] font-medium rounded transition-colors ${
                  activeTab === 'modules' ? 'bg-white/[0.07] text-white' : 'text-neutral-500 hover:text-neutral-300'
                }`}
              >
                <Package className="w-3 h-3 text-cyan-400" />
                Modules
              </button>
            )}
          </div>
          <button
            onClick={() => setIsCollapsed(true)}
            className="p-1 hover:bg-white/5 rounded text-neutral-600 hover:text-neutral-300 transition-colors"
            title="Collapse"
          >
            <PanelLeftClose className="w-3.5 h-3.5" />
          </button>
        </div>

        {features.modules && activeTab === 'modules' ? (
          <ModuleBrowser />
        ) : (
        /* Categories */
        <div className="p-2 space-y-0.5 flex-1 overflow-y-auto custom-scrollbar">
          {/* Built-in node categories */}
          {visibleCategories.map((category) => (
            <div key={category.name}>
              <button
                onClick={() => toggleCategory(category.name)}
                className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium text-neutral-400 hover:text-neutral-200 transition-colors rounded-lg hover:bg-white/5"
              >
                <span>{category.name}</span>
                {expandedCategories.includes(category.name) ? (
                  <ChevronUp className="w-3 h-3" />
                ) : (
                  <ChevronDown className="w-3 h-3" />
                )}
              </button>

              {expandedCategories.includes(category.name) && (
                <div className="mt-1 space-y-1 ml-2">
                  {category.nodes.map((node) => (
                    <div
                      key={node.type + node.label}
                      draggable
                      onDragStart={(event) => onDragStart(event, node.type, node)}
                      onClick={() => handleAddNode(node)}
                      className="group flex items-center gap-2.5 px-2 py-2 rounded-lg hover:bg-white/[0.04] cursor-grab active:cursor-grabbing transition-all"
                    >
                      <div className={`p-1.5 rounded-md ${node.bg} ${node.border} border`}>
                        <node.Icon className={`w-3.5 h-3.5 ${node.color}`} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-xs font-medium text-neutral-300 group-hover:text-white transition-colors">
                          {node.label}
                        </div>
                        <div className="text-[10px] text-neutral-600 truncate leading-tight">
                          {node.description}
                        </div>
                      </div>
                      <GripVertical className="w-3 h-3 text-neutral-800 opacity-0 group-hover:opacity-100 transition-opacity" />
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}

        </div>
        )}
      </div>
    </>
  );
}
