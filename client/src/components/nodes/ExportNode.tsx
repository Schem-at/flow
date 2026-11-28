/**
 * ExportNode — explicit format conversion & multi-file `.zip` archive node.
 * Converts schematics (`schem`, `litematic`, `mcstructure`, `snapshot`),
 * images (`png`), commands (`mcfunction`), JSON/text, or multi-file objects (`zip`).
 */

import { memo, useCallback, useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { Download, FileArchive, Check } from 'lucide-react';
import { useFlowStore } from '../../store/flowStore';
import type { ExportFormat, ExportNodeData } from '@flow/core';

const FORMAT_OPTIONS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'schem', label: '.schem (Sponge)' },
  { value: 'litematic', label: '.litematic (Litematica)' },
  { value: 'mcstructure', label: '.mcstructure (Bedrock)' },
  { value: 'snapshot', label: '.snapshot (Fast Binary)' },
  { value: 'png', label: '.png (Image)' },
  { value: 'mcfunction', label: '.mcfunction' },
  { value: 'json', label: '.json' },
  { value: 'txt', label: '.txt' },
  { value: 'zip', label: '.zip (Multi-File Bundle)' },
];

type ExportData = Partial<ExportNodeData> & { label?: string };

const ExportNode = memo(({ id, data, selected }: NodeProps & { data: ExportData }) => {
  const selectNode = useFlowStore((s) => s.selectNode);
  const updateNodeData = useFlowStore((s) => s.updateNodeData);
  const cache = useFlowStore((s) => s.nodeCache[id]);
  const [saved, setSaved] = useState(false);

  const format: ExportFormat = (data?.format as ExportFormat) || 'schem';
  const filename = data?.filename || data?.label || 'output';

  const outputObj = (cache?.output as Record<string, unknown> | undefined)?.default as
    | { data?: Uint8Array; base64?: string; filename?: string; format?: string; metadata?: { byteLength?: number; files?: string[] } }
    | undefined;
  const hasBytes = Boolean(outputObj && (outputObj.data instanceof Uint8Array || typeof outputObj.base64 === 'string'));

  const handleDownload = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!outputObj) return;
      let bytes: Uint8Array;
      if (outputObj.data instanceof Uint8Array) {
        bytes = outputObj.data;
      } else if (typeof outputObj.base64 === 'string') {
        const bin = atob(outputObj.base64);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        return;
      }
      const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
        type: 'application/octet-stream',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = outputObj.filename || `${filename}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
    },
    [outputObj, filename, format]
  );

  const byteSize = outputObj?.data?.byteLength ?? outputObj?.metadata?.byteLength;

  return (
    <div
      onClick={() => selectNode(id)}
      className={`
        relative min-w-[220px] rounded-xl border bg-neutral-900/95 backdrop-blur transition-colors
        ${selected ? 'border-emerald-500/80 ring-1 ring-emerald-500/40' : cache?.status === 'completed' ? 'border-emerald-500/40' : 'border-neutral-700'}
      `}
    >
      <div className="relative flex items-center gap-2 px-3 py-2 border-b border-neutral-800">
        <Handle
          id="input"
          type="target"
          position={Position.Left}
          style={{ top: '50%', left: '-6px', transform: 'translateY(-50%)' }}
          className="!w-3 !h-3 !border-2 !border-neutral-900 !bg-emerald-400"
          title="Value or file map to export"
        />
        <Handle
          id="output"
          type="source"
          position={Position.Right}
          style={{ top: '50%', right: '-6px', transform: 'translateY(-50%)' }}
          className="!w-3 !h-3 !border-2 !border-neutral-900 !bg-emerald-400"
          title="Encoded file payload"
        />
        <div className="flex items-center justify-center w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/30">
          <FileArchive className="w-4 h-4 text-emerald-400" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-xs text-white truncate">{data?.label || 'Export'}</div>
          <div className="text-[10px] text-neutral-500 font-mono">.{format}</div>
        </div>
      </div>

      <div className="nodrag nopan px-3 py-2 space-y-2 text-xs">
        <select
          value={format}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => updateNodeData(id, { format: e.target.value as ExportFormat })}
          className="w-full px-2 py-1 rounded bg-neutral-800 border border-neutral-700 text-neutral-200 text-xs focus:outline-none focus:border-emerald-500"
        >
          {FORMAT_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <input
          type="text"
          value={filename}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => updateNodeData(id, { filename: e.target.value })}
          placeholder="filename"
          className="w-full px-2 py-1 rounded bg-neutral-800 border border-neutral-700 text-neutral-200 text-xs font-mono focus:outline-none focus:border-emerald-500"
        />

        {hasBytes && (
          <button
            onClick={handleDownload}
            className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/25 transition-colors text-xs font-medium"
          >
            {saved ? <Check className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
            {saved
              ? 'Saved!'
              : `Download ${byteSize ? `(${(byteSize / 1024).toFixed(1)} KB)` : ''}`}
          </button>
        )}
      </div>
    </div>
  );
});

ExportNode.displayName = 'ExportNode';
export default ExportNode;
