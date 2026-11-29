import { getFlowContract, type FlowContract, type Graph } from '@flow/core';
import { GeneratedToolForm } from '../GeneratedToolForm';
import { collectFlowInputs } from '../../lib/tracePlan';
import { X } from 'lucide-react';

interface Props {
  /** The flow on the canvas: nodes, edges and interface. */
  flow: Graph;
  updateNode: (id: string, data: Record<string, unknown>) => void;
  onClose: () => void;
}
export function ToolFormPreview({ flow, updateNode, onClose }: Props) {
  let contract: FlowContract;
  try { contract = getFlowContract(flow); }
  catch (error) { return <aside className="absolute right-0 top-0 z-30 max-w-md bg-neutral-950 p-5 text-red-400"><p role="alert">{String(error)}</p><button onClick={onClose}>Close</button></aside>; }
  return <aside className="absolute bottom-0 right-0 top-0 z-30 w-full max-w-md overflow-y-auto border-l border-white/10 bg-neutral-950 shadow-2xl" aria-label="Tool form preview">
    <header className="sticky top-0 z-10 flex items-center justify-between border-b border-white/10 bg-neutral-950 p-5"><div><h2 className="text-sm font-medium text-white">Tool form</h2><p className="mt-1 text-xs text-neutral-500">Changes set the value on the canvas. A field's default is set on its input node.</p></div><button aria-label="Close form preview" onClick={onClose} className="p-2 text-neutral-400"><X size={16}/></button></header>
    <GeneratedToolForm contract={contract} values={collectFlowInputs(contract)} onChange={(name, value) => {
      const field = contract.fields.find(f => f.name === name);
      if (field) updateNode(field.nodeId, { value });
    }}/>
  </aside>;
}
