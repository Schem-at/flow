import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { Archive, ArrowDown, ArrowUp, GripVertical, Rows3, Ungroup, X } from 'lucide-react';
import {
  fieldLabel,
  fieldOf,
  getFlowContract,
  isSectionItem,
  normalizeInterface,
  type FlowContract,
  type FlowSection,
  type InterfaceKind,
} from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { toStoredGraph } from '../../lib/sectionCanvas';
import { collectFlowInputs } from '../../lib/tracePlan';
import { GeneratedToolForm } from '../GeneratedToolForm';

interface Props {
  onClose: () => void;
}

/** What is being dragged, and the tree (inputs or outputs) it belongs to: it can only be dropped there. */
type Dragged = { kind: 'field' | 'section'; id: string; tree: InterfaceKind };
/** A place in a tree: an index at the top level, or inside a section. */
type Place = { section?: string; index: number };

const iconButton = 'rounded p-1 text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-neutral-400';
const textInput = 'w-full rounded border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-100 outline-none focus:border-brand-400/60';

/** A text input that commits on blur or Enter, so typing is one edit, not one per key. */
function DraftInput({ value, onCommit, required, ...rest }: { value: string; onCommit: (value: string) => void; required?: boolean; 'aria-label': string; placeholder?: string; className?: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const next = draft.trim();
    if (next === value || (required && !next)) setDraft(value);
    else onCommit(next);
  };
  return <input {...rest} className={rest.className ?? textInput} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { setDraft(value); } }}/>;
}

/**
 * The interface of the flow: the trees of its inputs and of its outputs
 * (sections and fields, in order) to arrange and present, and the form the
 * inputs render as. Output sections exist here only: they are how results are
 * presented and packaged, never cards on the canvas. Every edit goes through
 * the store's interface actions, so it is undoable and a refused edit says why.
 */
export function InterfacePanel({ onClose }: Props) {
  const nodes = useFlowStore((s) => s.nodes);
  const edges = useFlowStore((s) => s.edges);
  const flowInterface = useFlowStore((s) => s.flowInterface);
  const moveField = useFlowStore((s) => s.moveInterfaceField);
  const moveSection = useFlowStore((s) => s.moveInterfaceSection);
  const updateSection = useFlowStore((s) => s.updateInterfaceSection);
  const unmergeSection = useFlowStore((s) => s.unmergeSection);
  const removeFromSection = useFlowStore((s) => s.removeFromSection);
  const mergeIntoSection = useFlowStore((s) => s.mergeIntoSection);
  const updateNodeData = useFlowStore((s) => s.updateNodeData);
  const [dragged, setDragged] = useState<Dragged | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);

  const flow = useMemo(() => toStoredGraph({ nodes, edges, flowInterface }), [nodes, edges, flowInterface]);
  const iface = useMemo(() => normalizeInterface(flow), [flow]);
  const byId = useMemo(() => new Map(flow.nodes.map((n) => [n.id, n])), [flow]);
  const sectionsOf = (tree: InterfaceKind) => iface[tree].filter(isSectionItem).map((item) => item.section);

  // The contract is what the form, the CLI and the API are built from. When it
  // cannot be resolved (two inputs with one name…), say why; the tree stays usable.
  const { contract, contractError } = useMemo((): { contract?: FlowContract; contractError?: string } => {
    try { return { contract: getFlowContract(flow) }; }
    catch (error) { return { contractError: (error as Error).message }; }
  }, [flow]);

  const ports = useMemo(() => new Map((contract?.outputs ?? []).map((port) => [port.nodeId, port])), [contract]);
  const describe = (tree: InterfaceKind, id: string) => {
    const node = byId.get(id);
    if (tree === 'outputs') {
      const port = ports.get(id);
      const detail = port ? [port.name, port.dataType].filter(Boolean).join(' · ') : contract ? 'not connected' : 'output';
      return { label: (node?.data as { label?: string } | undefined)?.label || 'output', detail };
    }
    try {
      const field = fieldOf(node!);
      return { label: fieldLabel(field), detail: `${node!.data?.isConstant ? 'constant' : field.name} · ${field.type.kind}` };
    } catch {
      return { label: id, detail: 'no field' };
    }
  };

  // ── drag and drop ──────────────────────────────────────────────────────────
  const locate = (tree: InterfaceKind, id: string): Place => {
    for (const [index, item] of iface[tree].entries()) {
      if (!isSectionItem(item)) { if (item.field === id) return { index }; continue; }
      const at = item.section.items.findIndex((ref) => ref.field === id);
      if (at >= 0) return { section: item.section.id, index: at };
    }
    return { index: -1 };
  };
  const topIndex = (tree: InterfaceKind, sectionId: string) => iface[tree].findIndex((item) => isSectionItem(item) && item.section.id === sectionId);
  /** Drop what is being dragged so that it lands at `place` of `tree`, counted in the list as it is now. */
  const dropAt = (tree: InterfaceKind, place: Place) => {
    const what = dragged;
    setDragged(null);
    setOver(null);
    if (!what || what.tree !== tree) return; // an input cannot be dropped among the outputs, nor the reverse
    // The core functions take the item out first, then insert: shift the index past what moved.
    let index = place.index;
    if (what.kind === 'section') {
      if (place.section) return; // a group cannot go inside a group
      if (topIndex(tree, what.id) < index) index -= 1;
      moveSection(what.id, index);
      return;
    }
    const from = locate(tree, what.id);
    if (from.index < 0) return;
    if (from.section === place.section && from.index < index) index -= 1;
    if (from.section && !place.section) {
      const home = sectionsOf(tree).find((s) => s.id === from.section);
      if (home && home.items.length === 1 && topIndex(tree, home.id) < index) index -= 1; // its emptied group goes too
    }
    moveField(what.id, { section: place.section, index });
  };
  const dragSource = (what: Dragged) => ({
    draggable: true,
    onDragStart: (e: DragEvent) => { e.stopPropagation(); e.dataTransfer?.setData('text/plain', what.id); setDragged(what); },
    onDragEnd: () => { setDragged(null); setOver(null); },
  });
  const dropTarget = (tree: InterfaceKind, key: string, place: Place) => ({
    'data-drop': key,
    onDragOver: (e: DragEvent) => {
      if (!dragged || dragged.tree !== tree || (dragged.kind === 'section' && place.section)) return;
      e.preventDefault();
      e.stopPropagation();
      if (over !== key) setOver(key);
    },
    onDrop: (e: DragEvent) => { e.preventDefault(); e.stopPropagation(); dropAt(tree, place); },
  });
  const mark = (key: string) => (over === key ? 'border-t-brand-400' : 'border-t-transparent');

  // ── selecting outputs to group ─────────────────────────────────────────────
  const outputIds = new Set(flow.nodes.filter((n) => n.type === 'output').map((n) => n.id));
  const pickedOutputs = picked.filter((id) => outputIds.has(id));
  const togglePicked = (id: string) => setPicked((ids) => (ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]));
  const groupPicked = () => {
    // The core refuses a mixed or empty selection; the store shows why.
    if (mergeIntoSection(pickedOutputs, 'Outputs')) setPicked([]);
  };

  // ── rows ───────────────────────────────────────────────────────────────────
  const moveButtons = (name: string, index: number, count: number, move: (index: number) => void) => <>
    <button className={iconButton} aria-label={`Move ${name} up`} title="Move up" disabled={index === 0} onClick={() => move(index - 1)}><ArrowUp size={13}/></button>
    <button className={iconButton} aria-label={`Move ${name} down`} title="Move down" disabled={index >= count - 1} onClick={() => move(index + 1)}><ArrowDown size={13}/></button>
  </>;

  const fieldRow = (tree: InterfaceKind, id: string, index: number, count: number, section?: FlowSection) => {
    const { label, detail } = describe(tree, id);
    const name = tree === 'outputs' ? `output ${label}` : label;
    const sections = sectionsOf(tree);
    const key = `field:${id}`;
    return <li key={id} data-field={id} {...dragSource({ kind: 'field', id, tree })} {...dropTarget(tree, key, { section: section?.id, index })}
      className={`flex items-center gap-1.5 rounded border border-t-2 border-neutral-800 bg-neutral-900 px-1.5 py-1 ${mark(key)}`}>
      {tree === 'outputs' && <input type="checkbox" className="shrink-0 accent-brand-400" aria-label={`Select ${name}`} title="Select to group"
        checked={pickedOutputs.includes(id)} onChange={() => togglePicked(id)}/>}
      <GripVertical size={13} className="shrink-0 cursor-grab text-neutral-600" aria-hidden/>
      <div className="min-w-0 flex-1"><p className="truncate text-xs text-neutral-100">{label}</p><p className="truncate font-mono text-[10px] text-neutral-500">{detail}</p></div>
      {(sections.length > 0) && <select
        className="max-w-[7.5rem] rounded border border-neutral-800 bg-neutral-900 px-1 py-0.5 text-[11px] text-neutral-300"
        aria-label={`Group of ${name}`}
        title="Move into or out of a group"
        value={section?.id ?? ''}
        onChange={(e) => {
          const to = sections.find((s) => s.id === e.target.value);
          if (to) moveField(id, { section: to.id, index: to.items.length });
          else if (section) removeFromSection(id);
        }}
      >
        <option value="">No group</option>
        {sections.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>}
      {moveButtons(name, index, count, (to) => moveField(id, { section: section?.id, index: to }))}
    </li>;
  };

  const check = (section: FlowSection, key: 'collapsed' | 'advanced' | 'emitObject', text: string, title: string) =>
    <label className="flex items-center gap-1.5 text-[11px] text-neutral-300" title={title}>
      <input type="checkbox" className="accent-brand-400" checked={!!section[key]} onChange={(e) => updateSection(section.id, { [key]: e.target.checked })}/>{text}
    </label>;

  const sectionBlock = (tree: InterfaceKind, section: FlowSection, index: number, count: number) => {
    const outputs = tree === 'outputs';
    const noun = outputs ? 'Output group' : 'Group';
    const key = `section:${section.id}`;
    const endKey = `section-end:${section.id}`;
    return <li key={section.id} data-section={section.id} {...dropTarget(tree, key, { index })}
      className={`rounded-lg border border-t-2 border-neutral-700 bg-neutral-900/60 ${mark(key)}`}>
      <div className="flex items-center gap-1.5 border-b border-white/10 px-1.5 py-1.5">
        <span {...dragSource({ kind: 'section', id: section.id, tree })} data-drag-section={section.id} className="shrink-0 cursor-grab text-neutral-600" title="Drag to reorder" aria-hidden><GripVertical size={13}/></span>
        {outputs ? <Archive size={13} className="shrink-0 text-brand-400" aria-hidden/> : <Rows3 size={13} className="shrink-0 text-brand-400" aria-hidden/>}
        <div className="min-w-0 flex-1"><DraftInput aria-label={`${noun} label`} required value={section.label} onCommit={(label) => updateSection(section.id, { label })}/></div>
        {moveButtons(`${noun.toLowerCase()} ${section.label}`, index, count, (to) => moveSection(section.id, to))}
        {outputs
          ? <button className={iconButton} aria-label={`Ungroup outputs ${section.label}`} title="Ungroup: dissolve the group, keeping its outputs" onClick={() => unmergeSection(section.id)}><Ungroup size={13}/></button>
          : <button className={iconButton} aria-label={`Unmerge group ${section.label}`} title="Unmerge: dissolve the group, keeping its inputs" onClick={() => unmergeSection(section.id)}><Ungroup size={13}/></button>}
      </div>
      <div className="space-y-2 p-2">
        <DraftInput aria-label={`${noun} description`} placeholder="Description (optional)" value={section.description ?? ''} onCommit={(description) => updateSection(section.id, { description })}/>
        {outputs
          ? <label className="flex items-center gap-1.5 text-[11px] text-neutral-300" title={`Offer one "Download ${section.label}.zip" with every output of this group, next to their own downloads`}>
              <input type="checkbox" className="accent-brand-400" checked={section.bundle === 'zip'}
                onChange={(e) => updateSection(section.id, { bundle: e.target.checked ? 'zip' : undefined })}/>Download together as .zip
            </label>
          : <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <label className="flex items-center gap-1.5 text-[11px] text-neutral-300">Columns
                <select aria-label="Columns" className="rounded border border-neutral-800 bg-neutral-900 px-1 py-0.5 text-[11px] text-neutral-200" value={section.columns ?? 2}
                  onChange={(e) => updateSection(section.id, { columns: Number(e.target.value) as 1 | 2 | 3 })}>
                  <option value={1}>1</option><option value={2}>2</option><option value={3}>3</option>
                </select>
              </label>
              {check(section, 'collapsed', 'Collapsed', 'Start folded in the form')}
              {check(section, 'advanced', 'Advanced', 'Show under "Advanced options"')}
              {check(section, 'emitObject', 'Single wire output', 'Add one port carrying all values of the group as one object')}
            </div>}
        <ol className="space-y-1" aria-label={`${outputs ? 'Outputs' : 'Inputs'} in ${section.label}`}>
          {section.items.map((ref, at) => fieldRow(tree, ref.field, at, section.items.length, section))}
          <li {...dropTarget(tree, endKey, { section: section.id, index: section.items.length })} aria-hidden
            className={`h-2 border-t-2 ${mark(endKey)}`}/>
        </ol>
      </div>
    </li>;
  };

  const treeList = (tree: InterfaceKind) => {
    const endKey = tree === 'inputs' ? 'end' : 'end:outputs';
    return <ol className="space-y-1.5" aria-label={tree === 'inputs' ? 'Inputs' : 'Outputs'}>
      {iface[tree].map((item, index) => isSectionItem(item)
        ? sectionBlock(tree, item.section, index, iface[tree].length)
        : fieldRow(tree, item.field, index, iface[tree].length))}
      <li {...dropTarget(tree, endKey, { index: iface[tree].length })} aria-hidden className={`h-3 border-t-2 ${mark(endKey)}`}/>
    </ol>;
  };

  const heading = 'mb-2 text-[11px] font-medium uppercase tracking-wider text-neutral-400';
  return <aside className="absolute bottom-0 right-0 top-0 z-30 flex w-full max-w-3xl flex-col border-l border-white/10 bg-neutral-950 shadow-2xl" aria-label="Interface">
    <header className="flex shrink-0 items-center justify-between border-b border-white/10 p-4">
      <div><h2 className="text-sm font-medium text-white">Interface</h2><p className="mt-1 text-xs text-neutral-500">What this tool asks for and gives back: order, groups and layout. The form, the CLI and the API follow it.</p></div>
      <button aria-label="Close interface panel" onClick={onClose} className="p-2 text-neutral-400 hover:text-white"><X size={16}/></button>
    </header>
    <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-2 md:overflow-hidden">
      <div className="space-y-6 p-4 md:overflow-y-auto">
        <section>
          <h3 className={heading}>Inputs</h3>
          {iface.inputs.length === 0
            ? <p className="text-xs text-neutral-500">No inputs yet. Add an input node to the canvas.</p>
            : treeList('inputs')}
          <p className="mt-2 text-[11px] leading-snug text-neutral-600">Drag to reorder, or use the arrows. To make a group, select inputs on the canvas and choose "Merge inputs into group".</p>
        </section>
        <section>
          <h3 className={heading}>Outputs</h3>
          {iface.outputs.length === 0
            ? <p className="text-xs text-neutral-500">No outputs yet.</p>
            : <>
                {treeList('outputs')}
                <div className="mt-1 flex items-center gap-2">
                  <button type="button" disabled={pickedOutputs.length === 0} onClick={groupPicked}
                    className="inline-flex items-center gap-1.5 rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-200 transition-colors hover:bg-neutral-800 disabled:opacity-40 disabled:hover:bg-transparent">
                    <Archive size={13} aria-hidden/>Group outputs
                  </button>
                  <span className="text-[11px] text-neutral-500" aria-live="polite">{pickedOutputs.length ? `${pickedOutputs.length} selected` : 'Tick outputs to group them.'}</span>
                </div>
                <p className="mt-2 text-[11px] leading-snug text-neutral-600">A group shows its outputs together under one heading, and can offer them as one .zip. Groups of outputs are not drawn on the canvas.</p>
              </>}
        </section>
      </div>
      <div className="border-t border-white/10 p-4 md:overflow-y-auto md:border-l md:border-t-0">
        <h3 className={heading}>Form preview</h3>
        {contract
          ? <>
              <p className="mb-3 text-[11px] leading-snug text-neutral-600">Changes here set the value on the canvas. A field's default is set on its input node.</p>
              <GeneratedToolForm contract={contract} values={collectFlowInputs(contract)} onChange={(name, value) => {
                const field = contract.fields.find((f) => f.name === name);
                if (field) updateNodeData(field.nodeId, { value });
              }}/>
            </>
          : <p role="alert" className="rounded border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-300">{contractError}</p>}
      </div>
    </div>
  </aside>;
}
