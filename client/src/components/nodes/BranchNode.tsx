/**
 * BranchNode — lazy conditional (`if` / `else`) control-flow node.
 * Unlike `SwitchNode` (eager), ONLY the taken branch's subgraph executes.
 */

import { memo, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { GitBranch, ChevronDown, ChevronRight } from 'lucide-react';
import { useFlowStore } from '../../store/flowStore';
import { useNodeResizeInternals } from '../../hooks/useNodeResizeInternals';
import type { BranchNodeData } from '@flow/core';

type BranchData = Partial<BranchNodeData> & { label?: string };

const BranchNode = memo(({ id, data, selected }: NodeProps & { data: BranchData }) => {
  const selectNode = useFlowStore((s) => s.selectNode);
  const cache = useFlowStore((s) => s.nodeCache[id]);
  const executingNodeId = useFlowStore((s) => s.executingNodeId);
  const updateNodeInternals = useUpdateNodeInternals();
  const rootRef = useRef<HTMLDivElement>(null);
  useNodeResizeInternals(id, rootRef);

  const [expanded, setExpanded] = useState(false);

  const branchInputs = useMemo(() => (Array.isArray(data?.branchInputs) ? data.branchInputs : []), [data?.branchInputs]);
  const thenOutputs = useMemo(() => (Array.isArray(data?.thenOutputs) ? data.thenOutputs : []), [data?.thenOutputs]);
  const thenNodes = Array.isArray(data?.thenSubgraph?.nodes) ? data.thenSubgraph!.nodes : [];
  const elseNodes = Array.isArray(data?.elseSubgraph?.nodes) ? data.elseSubgraph!.nodes : [];

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, updateNodeInternals, branchInputs.length, thenOutputs.length, expanded]);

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
      ? 'border-fuchsia-500/70 ring-1 ring-fuchsia-500/40'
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
        <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-fuchsia-500/20 border border-fuchsia-500/30">
          <GitBranch className="w-4 h-4 text-fuchsia-400" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-sm text-white truncate">{data?.label || 'Branch (If)'}</div>
          <div className="text-[10px] text-neutral-500">
            lazy · {thenNodes.length} then / {elseNodes.length} else
          </div>
        </div>
        <button
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
          className="p-1 rounded hover:bg-neutral-800 text-neutral-400"
          title={expanded ? 'Collapse' : 'Inspect branches'}
        >
          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
      </div>

      <div className="px-3 py-2 space-y-1.5 text-[11px]">
        <div className="relative flex items-center justify-between">
          <Handle
            id="condition"
            type="target"
            position={Position.Left}
            style={{ top: '50%', left: '-18px', transform: 'translateY(-50%)' }}
            className={`!w-3 !h-3 !border-2 !border-neutral-900 ${connectedHandles.has('condition') ? '!bg-fuchsia-400' : '!bg-neutral-600'}`}
          />
          <span className="text-fuchsia-300 font-medium">condition (bool)</span>
          {thenOutputs.length <= 1 && (
            <>
              <span className="text-neutral-300">{thenOutputs[0]?.name || 'result'}</span>
              <Handle
                id={thenOutputs[0]?.name || 'output'}
                type="source"
                position={Position.Right}
                style={{ top: '50%', right: '-18px', transform: 'translateY(-50%)' }}
                className="!w-3 !h-3 !border-2 !border-neutral-900 !bg-fuchsia-400"
              />
            </>
          )}
        </div>

        {branchInputs.map((port) => (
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

        {thenOutputs.length > 1 &&
          thenOutputs.map((port) => (
            <div key={port.name} className="relative flex items-center justify-end text-neutral-300">
              <span>{port.name}</span>
              <Handle
                id={port.name}
                type="source"
                position={Position.Right}
                style={{ top: '50%', right: '-18px', transform: 'translateY(-50%)' }}
                className="!w-2.5 !h-2.5 !border-2 !border-neutral-900 !bg-fuchsia-400"
              />
            </div>
          ))}
      </div>

      {expanded && (
        <div className="px-3 py-2 border-t border-neutral-800 space-y-2 text-[11px]">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-green-400/80 mb-0.5">Then ({thenNodes.length})</div>
            {thenNodes.map((n) => (
              <div key={n.id} className="text-neutral-300 truncate">
                • {String((n.data as { label?: string })?.label ?? n.id)}
              </div>
            ))}
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-neutral-500 mb-0.5">Else ({elseNodes.length})</div>
            {elseNodes.length === 0 ? (
              <div className="text-neutral-600 italic">none (returns undefined)</div>
            ) : (
              elseNodes.map((n) => (
                <div key={n.id} className="text-neutral-400 truncate">
                  • {String((n.data as { label?: string })?.label ?? n.id)}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
});

BranchNode.displayName = 'BranchNode';
export default BranchNode;
