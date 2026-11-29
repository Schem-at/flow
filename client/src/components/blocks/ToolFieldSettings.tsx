import type { FlowField } from '@flow/core';

interface Props {
  field: FlowField;
  /** Names of the other fields, which a condition can refer to. */
  names: string[];
  onChange: (field: FlowField) => void;
}

/** A field without the optional keys that are empty or off. */
function tidy(field: FlowField): FlowField {
  const next: FlowField = { ...field };
  if (!next.label) delete next.label;
  if (!next.description) delete next.description;
  if (!next.required) delete next.required;
  if (!next.advanced) delete next.advanced;
  if (next.width !== 'half') delete next.width;
  if (!next.when?.field) delete next.when;
  return next;
}

/** How a field is presented in the form: label, help, required, advanced, width and its condition. */
export function ToolFieldSettings({ field, names, onChange }: Props) {
  const condition = field.when;
  const operator = condition && 'not' in condition ? 'not' : 'is';
  const conditionValue = condition?.[operator];
  const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return text; } };
  const patch = (next: Partial<FlowField>) => onChange(tidy({ ...field, ...next }));
  const input = 'mt-1 w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-xs text-neutral-200';
  return <div className="nodrag nopan mt-3 space-y-3 border-t border-white/10 pt-3 text-xs text-neutral-400">
    <label className="block">Label<input aria-label="Label" className={input} placeholder={field.name} value={field.label ?? ''} onChange={e => patch({ label: e.target.value })}/></label>
    <label className="block">Description<textarea aria-label="Description" className={input} value={field.description ?? ''} onChange={e => patch({ description: e.target.value })}/></label>
    <label className="flex gap-2"><input type="checkbox" checked={field.required ?? false} onChange={e => patch({ required: e.target.checked })}/>Required</label>
    <label className="flex gap-2"><input type="checkbox" checked={field.advanced ?? false} onChange={e => patch({ advanced: e.target.checked })}/>Advanced option</label>
    <label className="block">Field width<select aria-label="Field width" className={input} value={field.width ?? 'full'} onChange={e => patch({ width: e.target.value as 'full' | 'half' })}><option value="full">Full row</option><option value="half">Half row</option></select></label>
    <label className="block">Show when<select aria-label="Show when" className={input} value={condition?.field ?? ''} onChange={e => patch({ when: e.target.value ? { field: e.target.value, is: '' } : undefined })}><option value="">Always visible</option>{names.map(name => <option key={name} value={name}>{name}</option>)}</select></label>
    {condition && <div className="flex gap-2"><select aria-label="Condition operator" className={input} value={operator} onChange={e => patch({ when: { field: condition.field, [e.target.value]: conditionValue } })}><option value="is">is</option><option value="not">is not</option></select><input aria-label="Condition value" placeholder="Text, number, true or false" className={input} value={typeof conditionValue === 'string' ? conditionValue : JSON.stringify(conditionValue) ?? ''} onChange={e => patch({ when: { field: condition.field, [operator]: parse(e.target.value) } })}/></div>}
    <p className="text-neutral-500">Grouping and order are part of the flow's interface, not of a single field.</p>
  </div>;
}
