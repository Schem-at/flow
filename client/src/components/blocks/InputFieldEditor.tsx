import { useState, useEffect } from 'react';
import { FIELD_NAME_RE, fieldOf, isFieldNode, type FlowField } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { TypeEditor } from './ContractBuilder';
import { ToolFieldSettings } from './ToolFieldSettings';

const RESERVED = ['__proto__', 'constructor', 'prototype'];

/** Why a name cannot be used for a field, or '' when it can. */
export function fieldNameError(name: string, otherNames: Iterable<string>): string {
  if (!FIELD_NAME_RE.test(name) || RESERVED.includes(name)) return 'Use letters, numbers and underscores, starting with a letter.';
  if (new Set(otherNames).has(name)) return 'Another input already uses this name.';
  return '';
}

interface Props {
  node: { id: string; type?: string; data: Record<string, any> };
  /** A new field, and `value: undefined` when the canvas value no longer fits the type. */
  onChange: (patch: { field: FlowField; value?: unknown }) => void;
}

/** Edits the one definition an input node carries: `data.field`. */
export function InputFieldEditor({ node, onChange }: Props) {
  const nodes = useFlowStore(s => s.nodes);
  const field = fieldOf(node);
  const others = nodes.filter(n => n.id !== node.id && isFieldNode(n)).map(n => n.data.field?.name).filter((n): n is string => typeof n === 'string');
  const [draft, setDraft] = useState(field.name);
  const [error, setError] = useState('');
  useEffect(() => { setDraft(field.name); setError(''); }, [field.name]);
  return <div className="nodrag nopan space-y-4 border-t border-white/10 pt-4 text-xs text-neutral-400">
    <label className="block">Name<input aria-label="Field name" className="mt-1 w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-2 font-mono text-neutral-200" value={draft} onChange={e => setDraft(e.target.value)} onBlur={() => {
      const problem = fieldNameError(draft, others);
      setError(problem);
      if (!problem && draft !== field.name) onChange({ field: { ...field, name: draft } });
    }}/></label>
    {error && <p role="alert" className="text-red-400">{error}</p>}
    <p className="text-[11px] text-neutral-500">The key used by the API and the command line. The label can change without changing it.</p>
    <div><p className="mb-2">Type, default and constraints</p><TypeEditor type={field.type} onChange={type => onChange({ field: { ...field, type }, ...(type.kind !== field.type.kind ? { value: undefined } : {}) })}/></div>
    <ToolFieldSettings field={field} names={nodes.filter(n => n.id !== node.id && isFieldNode(n) && !n.data.isConstant).map(n => n.data.field?.name).filter((n): n is string => typeof n === 'string')} onChange={next => onChange({ field: next })}/>
  </div>;
}
