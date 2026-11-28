/**
 * RepeatNode — iterative reduce/loop control-flow node.
 * Threads `{ state, index }` sequentially through `data.subgraph` `count` times.
 */

import { memo, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { RefreshCw, ChevronDown, ChevronRight } from 'lucide-react';
import { useFlowStore } from '../../store/flowStore';
import { useNodeResizeInternals } from '../../hooks/useNodeResizeInternals';
import type { RepeatNodeData } from '@flow/core';

type RepeatData = Partial<RepeatNodeData> & { label?: string };

const RepeatNode = memo(({ id, data, selected }: NodeProps & { data: RepeatData }) => {
  const selectNode = useFlowStore((s) => s.selectNode);
  const updateNodeData = useFlowStore((s) => s.updateNodeData);
  const cache = useFlowStore((s) => s.nodeCache[id]);
  const executingNodeId = useFlowStore((s) => s.executingNodeId);
  const updateNodeInternals = useUpdateNodeInternals();
  const rootRef = useRef<HTMLDivElement>(null);
  useNodeResizeInternals(id, rootRef);

  const [expanded, setExpanded] = useState(false);

  const bodyInputs = useMemo(() => (Array.isArray(data?.bodyInputs) ? data.bodyInputs : []), [data?.bodyInputs]);
  const extraInputs = useMemo(
    () => bodyInputs.filter((p) => p.name !== 'state' && p.name !== 'index'),
    [bodyInputs]
  );
  const subNodes = Array.isArray(data?.subgraph?.nodes) ? data.subgraph!.nodes : [];
  const defaultCount = typeof data?.defaultCount === 'number' ? data.defaultCount : 3;
  const resultPort = typeof data?.resultPort === 'string' ? data.resultPort : 'result';

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, updateNodeInternals, extraInputs.length, expanded]);

  const status = cache?.status ?? 'idle';
  const isExecuting = executingNodeId === id;

  const connectedKey = useFlowStore((s) => {
    const handles: string[] = [];
    for (const e of s.edges) {
      if (e.target === id && e.targetHandle) handles.push(e.targetHandle);
    }
    return handles.join('\0');
  });
  const connectedHandles = useMemo(
    () => new Set(connectedKey ? connectedKey.split('\0') : []),
    [connectedKey]
  );

  const handleClick = useCallback(() => selectNode(id), [id, selectNode]);

  const border = isExecuting
    ? 'border-amber-500/70 shadow-lg shadow-amber-500/20'
    : selected
      ? 'border-sky-500/70 ring-1 ring-sky-500/40'
      : status === 'completed'
        ? 'border-green-500/40'
        : status === 'error'
          ? 'border-red-500/50'
          : 'border-neutral-700';

  return (
    <div
      ref={rootRef}
      onClick={handleClick}
      onDoubleClick={() => setExpanded((v) => !v)}
      className={`relative rounded-xl border bg-neutral-900/95 backdrop-blur min-w-[230px] ${border} transition-colors`}
    >
      <div className="relative flex items-center gap-2 px-3 py-2.5 border-b border-neutral-800">
        <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-sky-500/20 border border-sky-500/30">
          <RefreshCw className="w-4 h-4 text-sky-400" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-sm text-white truncate">{data?.label || 'Repeat'}</div>
          <div className="text-[10px] text-neutral-500">
            {subNodes.length} step node{subNodes.length === 1 ? '' : 's'} · reduce ×{defaultCount}
          </div>
        </div>
        <button
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
          className="p-1 rounded hover:bg-neutral-800 text-neutral-400"
          title={expanded ? 'Collapse' : 'Inspect loop body'}
        >
          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
      </div>

      <div className="px-3 py-2 space-y-1.5 text-[11px]">
        <div className="relative flex items-center justify-between">
          <Handle
            id="initial"
            type="target"
            position={Position.Left}
            style={{ top: '50%', left: '-18px', transform: 'translateY(-50%)' }}
            className={`!w-3 !h-3 !border-2 !border-neutral-900 ${connectedHandles.has('initial') ? '!bg-sky-400' : '!bg-neutral-600'}`}
          />
          <span className="text-neutral-300">initial state</span>
          <span className="text-sky-300">{resultPort}</span>
          <Handle
            id="output"
            type="source"
            position={Position.Right}
            style={{ top: '50%', right: '-18px', transform: 'translateY(-50%)' }}
            className="!w-3 !h-3 !border-2 !border-neutral-900 !bg-sky-400"
          />
        </div>

        <div className="relative flex items-center justify-between gap-2">
          <Handle
            id="count"
            type="target"
            position={Position.Left}
            style={{ top: '50%', left: '-18px', transform: 'translateY(-50%)' }}
            className={`!w-2.5 !h-2.5 !border-2 !border-neutral-900 ${connectedHandles.has('count') ? '!bg-sky-400' : '!bg-neutral-600'}`}
          />
          <span className="text-neutral-400">count</span>
          {!connectedHandles.has('count') && (
            <input
              type="number"
              min={0}
              max={data?.maxIterations ?? 1000}
              value={defaultCount}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => updateNodeData(id, { defaultCount: Math.max(0, Number(e.target.value) || 0) })}
              className="nodrag nopan w-14 px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-right text-white text-[11px]"
            />
          )}
        </div>

        {extraInputs.map((port) => (
          <div key={port.name} className="relative flex items-center text-neutral-300">
            <Handle
              id={port.name}
              type="target"
              position={Position.Left}
              style={{ top: '50%', left: '-18px', transform: 'translateY(-50%)' }}
              className={`!w-2.5 !h-2.5 !border-2 !border-neutral-900 ${connectedHandles.has(port.name) ? '!bg-green-400' : '!bg-neutral-600'}`}
            />
            <span>{port.name}</span>
          </div>
        ))}
      </div>

      {expanded && (
        <div className="px-3 py-2 border-t border-neutral-800 space-y-1 text-[11px]">
          <div className="text-[10px] uppercase tracking-wider text-neutral-500">Body (read-only)</div>
          {subNodes.map((n) => (
            <div key={n.id} className="text-neutral-300 truncate">
              • {String((n.data as { label?: string })?.label ?? n.id)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

RepeatNode.displayName = 'RepeatNode';
export default RepeatNode;
