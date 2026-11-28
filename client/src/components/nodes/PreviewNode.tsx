/**
 * PreviewNode — unified live preview node merging Inspect (compact inline wire
 * tap, zero schematic serialization) and Viewer (expanded 3D/image/table card)
 * behind a single mode toggle.
 */

import { memo, useCallback, useEffect, useRef } from 'react';
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { useShallow } from 'zustand/react/shallow';
import { Eye, Maximize2, Minimize2, ScanEye } from 'lucide-react';
import { useFlowStore } from '../../store/flowStore';
import { useNodeResizeInternals } from '../../hooks/useNodeResizeInternals';
import { previewValue, tappedValue } from './InspectNode';
import ViewerNode from './ViewerNode';

export interface PreviewNodeData {
  label?: string;
  mode?: 'compact' | 'expanded';
  passthrough?: boolean;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

const PreviewNode = memo((props: NodeProps & { data: PreviewNodeData }) => {
  const { id, data, selected } = props;
  const selectNode = useFlowStore((s) => s.selectNode);
  const updateNodeData = useFlowStore((s) => s.updateNodeData);
  const updateNodeInternals = useUpdateNodeInternals();
  const rootRef = useRef<HTMLDivElement>(null);
  const mode = data?.mode ?? 'compact';

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, mode, updateNodeInternals]);
  useNodeResizeInternals(id, rootRef);

  const toggleMode = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      updateNodeData(id, { mode: mode === 'compact' ? 'expanded' : 'compact' });
    },
    [id, mode, updateNodeData]
  );

  const { value, status } = useFlowStore(
    useShallow((state) => {
      const ownCache = state.nodeCache[id];
      if (ownCache?.output !== undefined) {
        const out = ownCache.output as Record<string, unknown>;
        return {
          value: 'default' in out ? out.default : 'output' in out ? out.output : out,
          status: ownCache.status,
        };
      }
      const inputEdge = state.edges.find((e) => e.target === id);
      if (!inputEdge) return { value: undefined, status: 'idle' };
      const sourceCache = state.nodeCache[inputEdge.source];
      return {
        value: tappedValue(sourceCache?.output, inputEdge.sourceHandle),
        status: sourceCache?.status ?? 'idle',
      };
    })
  );

  if (mode === 'expanded') {
    return (
      <div className="relative">
        <ViewerNode {...(props as any)} />
        <button
          onClick={toggleMode}
          title="Collapse to compact wire preview (zero schematic serialization)"
          className="nodrag nopan absolute top-2 right-2 z-20 p-1 rounded bg-neutral-900/90 border border-neutral-700 text-neutral-300 hover:text-white hover:border-teal-500 transition-colors"
        >
          <Minimize2 className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  const preview = previewValue(value);
  const hasValue = value !== undefined && value !== null;

  return (
    <div
      ref={rootRef}
      onClick={() => selectNode(id)}
      className={`
        relative min-w-[168px] max-w-[260px] rounded-lg overflow-visible
        bg-neutral-900/90 backdrop-blur-sm border transition-colors duration-150
        ${selected ? 'border-teal-500 shadow-lg shadow-teal-500/15' : 'border-neutral-700/70'}
      `}
    >
      <div className="relative flex items-center gap-1.5 px-2.5 py-1.5 border-b border-neutral-800/80">
        <Handle
          type="target"
          position={Position.Left}
          id="input"
          style={{ top: '50%', left: '-6px', transform: 'translateY(-50%)' }}
          className="!w-2.5 !h-2.5 !border-2 !border-neutral-900 !bg-teal-400"
        />
        <Handle
          type="source"
          position={Position.Right}
          id="output"
          style={{ top: '50%', right: '-6px', transform: 'translateY(-50%)' }}
          className="!w-2.5 !h-2.5 !border-2 !border-neutral-900 !bg-teal-400"
        />
        <ScanEye className="w-3.5 h-3.5 text-teal-400 flex-shrink-0" />
        <span className="text-xs font-medium text-neutral-200 truncate flex-1">
          {data?.label || 'Preview'}
        </span>
        <button
          onClick={toggleMode}
          title="Expand to full 3D / image / table viewer"
          className="nodrag nopan p-0.5 rounded hover:bg-neutral-800 text-neutral-400 hover:text-teal-300"
        >
          <Maximize2 className="w-3 h-3" />
        </button>
      </div>
      <div className="px-2.5 py-1.5 text-[11px] font-mono text-neutral-300 truncate flex items-center gap-1.5">
        {status === 'running' || status === 'pending' ? (
          <span className="text-amber-400">Running…</span>
        ) : hasValue ? (
          <>
            <Eye className="w-3 h-3 text-teal-500/70 flex-shrink-0" />
            <span className="truncate" title={preview.text}>{preview.text}</span>
          </>
        ) : (
          <span className="text-neutral-500">No value yet</span>
        )}
      </div>
    </div>
  );
});

PreviewNode.displayName = 'PreviewNode';
export default PreviewNode;
