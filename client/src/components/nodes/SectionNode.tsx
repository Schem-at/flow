import { memo, useEffect, useState } from 'react';
import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { Cable, Rows3, Ungroup, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { SECTION_HANDLE, fieldLabel, fieldOf } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { SECTION_LAYOUT, sectionHeaderHeight, type SectionNodeData } from '../../lib/sectionCanvas';

/**
 * The card of an input section ("group"). It is a derived view: the section
 * lives in `flow.interface`, and this node exists only on the canvas (see
 * lib/sectionCanvas). Its member input nodes are real nodes parented to it,
 * each drawn as a compact row with its own port; the card draws the header
 * and, per row, the strip that takes the row out of the group.
 */
const SectionNode = memo(({ id, data, selected }: NodeProps) => {
  const { section, rows } = data as SectionNodeData;
  const updateSection = useFlowStore((s) => s.updateInterfaceSection);
  const unmergeSection = useFlowStore((s) => s.unmergeSection);
  const removeFromSection = useFlowStore((s) => s.removeFromSection);
  const selectNode = useFlowStore((s) => s.selectNode);
  const labels = useFlowStore(useShallow((s) => rows.map((row) => {
    const node = s.nodes.find((n) => n.id === row.id);
    try { return node ? fieldLabel(fieldOf(node)) : row.id; } catch { return row.id; }
  })));

  const [draft, setDraft] = useState(section.label);
  useEffect(() => setDraft(section.label), [section.label]);
  const commit = () => {
    const label = draft.trim();
    if (label && label !== section.label) updateSection(id, { label });
    else setDraft(section.label);
  };

  // The object port comes and goes with `emitObject`: have React Flow find it.
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => { updateNodeInternals(id); }, [id, section.emitObject, updateNodeInternals]);

  const headerHeight = sectionHeaderHeight(section);
  const button = 'nodrag rounded p-1 transition-colors hover:bg-neutral-700 hover:text-white';
  return (
    <div
      data-testid="section-card"
      className={`relative h-full w-full rounded-lg border bg-neutral-900/60 ${selected ? 'border-brand-400/60' : 'border-neutral-700'}`}
      onClick={() => selectNode(id)}
    >
      <header className="flex items-start gap-2 border-b border-white/10 px-3 py-2" style={{ height: headerHeight }}>
        <Rows3 size={15} className="mt-1 shrink-0 text-brand-400"/>
        <div className="min-w-0 flex-1">
          <input
            className="nodrag w-full truncate rounded bg-transparent px-1 py-0.5 text-xs font-medium text-neutral-100 outline-none hover:bg-white/5 focus:bg-neutral-800"
            aria-label="Group label"
            title="Rename group"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') { setDraft(section.label); e.currentTarget.blur(); }
              e.stopPropagation();
            }}
          />
          {section.description && <p className="truncate px-1 text-[10px] text-neutral-500" title={section.description}>{section.description}</p>}
        </div>
        <button
          className={`${button} ${section.emitObject ? 'text-brand-400' : 'text-neutral-400'}`}
          title={section.emitObject ? 'Single wire output: on. All values leave as one object from the port on this header.' : 'Single wire output: add one port carrying all values as one object'}
          aria-label="Single wire output"
          aria-pressed={!!section.emitObject}
          onClick={(e) => { e.stopPropagation(); updateSection(id, { emitObject: !section.emitObject }); }}
        ><Cable size={14}/></button>
        <button
          className={`${button} text-neutral-400`}
          title="Unmerge: dissolve the group, keeping its inputs"
          aria-label="Unmerge"
          onClick={(e) => { e.stopPropagation(); unmergeSection(id); }}
        ><Ungroup size={14}/></button>
      </header>
      {rows.map((row, index) => (
        <div
          key={row.id}
          data-testid="section-row"
          data-node={row.id}
          className="absolute left-0 flex items-center justify-end"
          style={{ top: row.y, height: row.height, width: SECTION_LAYOUT.padding + SECTION_LAYOUT.gutter }}
        >
          <button
            className="nodrag rounded p-0.5 text-neutral-600 transition-colors hover:bg-neutral-700 hover:text-white"
            title="Remove from group"
            aria-label={`Remove ${labels[index]} from group`}
            onClick={(e) => { e.stopPropagation(); removeFromSection(row.id); }}
          ><X size={12}/></button>
        </div>
      ))}
      {section.emitObject && (
        <Handle
          id={SECTION_HANDLE}
          type="source"
          position={Position.Right}
          className="!h-3 !w-3 !bg-brand-400"
          style={{ top: headerHeight / 2 }}
          title={`${section.label}: all values as one object`}
        />
      )}
    </div>
  );
});
SectionNode.displayName = 'SectionNode';
export default SectionNode;
