import { memo, useState } from 'react';
import { Handle, Position, NodeResizer, type NodeProps } from '@xyflow/react';
import { Settings, Lock, Unlock, SlidersHorizontal, Maximize2, RotateCcw, Pin } from 'lucide-react';
import { fieldOf, fieldDefault, fieldLabel, type FlowField } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { FieldWidget } from '../blocks/widgets';
import { InputFieldEditor } from '../blocks/InputFieldEditor';
import { NodeContextMenu, NodeContextMenuItem } from './NodeContextMenu';

/** Kinds whose type can carry a default. */
const HAS_DEFAULT = (field: FlowField) => !['native', 'animation', 'simulation', 'chart', 'object'].includes(field.type.kind);

/** The field with the given value as its default. */
export function withDefault(field: FlowField, value: unknown): FlowField {
  return { ...field, type: { ...field.type, default: value } as FlowField['type'] };
}

/**
 * One input node is one field (`data.field`). The widget is bound to the value
 * on the canvas (`data.value`), which is only what the author is trying out:
 * the default lives in the field's type.
 */
const InputNode = memo(({ id, data, selected, type }: NodeProps) => {
  const updateNodeData = useFlowStore(s => s.updateNodeData);
  const selectNode = useFlowStore(s => s.selectNode);
  const [settings, setSettings] = useState(false);
  const node = { id, type, data: data as Record<string, any> };
  const field = fieldOf(node);
  const label = fieldLabel(field);
  const canvas = data.value;
  const value = canvas ?? fieldDefault(field);
  const hasCanvasValue = canvas !== undefined;
  return <>
    <NodeResizer minWidth={260} minHeight={120} isVisible={!!data.isResizable && !!selected} onResizeEnd={(_, size) => updateNodeData(id, { width: size.width, height: size.height })}/>
    <div className={`group relative rounded-lg border bg-neutral-900 ${selected ? 'border-brand-400/60' : 'border-neutral-700'}`} style={{ width: settings ? Math.max(Number(data.width) || 300, 340) : Number(data.width) || 300 }} onClick={() => selectNode(id)}>
      <header className="flex items-center gap-2 border-b border-white/10 px-3 py-3">
        <SlidersHorizontal size={15} className="shrink-0 text-brand-400"/>
        <div className="min-w-0 flex-1"><p className="truncate text-xs font-medium text-neutral-100">{label}</p><p className="mt-1 truncate font-mono text-[10px] text-neutral-500">{data.isConstant ? 'Constant' : field.name} · {field.type.kind}</p></div>
        <button className="nodrag p-1 text-neutral-400" title="Input settings" aria-label="Input settings" aria-expanded={settings} onClick={() => setSettings(!settings)}><Settings size={14}/></button>
        <button className="nodrag p-1 text-neutral-400" title={data.isConstant ? 'Expose in form and API' : 'Make constant'} aria-pressed={!!data.isConstant} onClick={() => updateNodeData(id, { isConstant: !data.isConstant })}>{data.isConstant ? <Lock size={14}/> : <Unlock size={14}/>}</button>
        <NodeContextMenu><NodeContextMenuItem icon={Maximize2} checked={!!data.isResizable} onClick={() => updateNodeData(id, { isResizable: !data.isResizable })}>Resizable</NodeContextMenuItem></NodeContextMenu>
      </header>
      <div className="nodrag nopan space-y-4 p-3"><FieldWidget type={field.type} value={value} ariaLabel={label} onChange={next => updateNodeData(id, { value: next })}/>
        {hasCanvasValue && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-neutral-500" data-testid="canvas-value-actions">
          <span className="mr-auto">Trying a value on the canvas</span>
          <button className="flex items-center gap-1 text-neutral-300 hover:text-white" title="Go back to the field's default" onClick={() => updateNodeData(id, { value: undefined })}><RotateCcw size={11}/>Reset to default</button>
          {HAS_DEFAULT(field) && <button className="flex items-center gap-1 text-neutral-300 hover:text-white" title="Forms, the CLI and the API will start from this value" onClick={() => updateNodeData(id, { field: withDefault(field, canvas), value: undefined })}><Pin size={11}/>Make this the default</button>}
        </div>}
        {field.description && <p className="text-xs text-neutral-500">{field.description}</p>}
        {settings && <InputFieldEditor node={node} onChange={patch => updateNodeData(id, patch)}/>}
      </div>
      <Handle id="output" type="source" position={Position.Right} className="!h-3 !w-3 !bg-brand-400" title={`${field.name} output`}/>
    </div>
  </>;
});
InputNode.displayName = 'InputNode';
export default InputNode;
