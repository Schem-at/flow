import { useId, type ReactNode } from 'react';
import { isFieldVisible, type ContractField, type FlowContract, type ResolvedSection } from '@flow/core';
import { FieldWidget } from './blocks/widgets';

interface Props {
  /** The flow's contract (`getFlowContract(flow)`): the same tree the CLI and the API schema are built from. */
  contract: FlowContract;
  values: Record<string, unknown>;
  onChange: (name: string, value: unknown) => void;
  disabled?: boolean;
}

/** Scalar kinds sit on one row (label | control); everything else stacks under its label. */
const INLINE_KINDS = new Set(['number', 'boolean', 'enum', 'block', 'username', 'vec3']);

/** Tailwind needs the class names spelled out. */
const GRID = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3' } as const;

/** `staggerIntersectionMode` / `solid_block_on_0` → "Stagger intersection mode" / "Solid block on 0". */
export function humanizeInputName(name: string): string {
  const words = name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
}

function isInline(type: { kind: string; multiline?: boolean }): boolean {
  return INLINE_KINDS.has(type.kind) || (type.kind === 'string' && !type.multiline);
}

type Block = { fields: ContractField[] } | { section: ResolvedSection; fields: ContractField[] };

/**
 * The form of a flow, rendered from its contract: ungrouped fields directly,
 * each section as a block with its label, description and column layout.
 * Advanced sections and fields sit behind an "Advanced options" disclosure.
 */
export function GeneratedToolForm({ contract, values, onChange, disabled }: Props) {
  const id = useId();
  const visible = (fields: ContractField[]) => fields.filter(f => isFieldVisible(f.field, values));

  // Interface order, with runs of ungrouped fields sharing one grid. Advanced
  // sections and advanced ungrouped fields move to the disclosure at the end.
  const main: Block[] = [], advanced: Block[] = [];
  const pushField = (list: Block[], field: ContractField) => {
    const last = list[list.length - 1];
    if (last && !('section' in last)) last.fields.push(field);
    else list.push({ fields: [field] });
  };
  for (const item of contract.interface.inputs) {
    if ('section' in item) {
      const fields = visible(item.section.fields);
      if (fields.length) (item.section.advanced ? advanced : main).push({ section: item.section, fields });
    } else if (isFieldVisible(item.field.field, values)) {
      pushField(item.field.field.advanced ? advanced : main, item.field);
    }
  }

  const renderField = (entry: ContractField) => {
    const { field, name, type, nodeId } = entry;
    const label = field.label || humanizeInputName(name);
    const inline = isInline(type);
    const helpId = `${id}-${nodeId}-help`;
    const span = field.width === 'half' ? '' : 'col-span-full';
    const required = field.required && <span className="ml-0.5 text-brand-400" aria-label="required">*</span>;
    const help = field.description && <p id={helpId} className="tool-field-help col-span-full text-[11px] leading-snug text-neutral-500">{field.description}</p>;
    if (inline) {
      return <fieldset key={nodeId} data-layout="inline" className={`tool-field tool-field--inline min-w-0 ${span}`} aria-describedby={field.description ? helpId : undefined}>
        <legend className="sr-only">{label}</legend>
        <span aria-hidden className="truncate text-xs text-neutral-300" title={label}>{label}{required}</span>
        <div className={`min-w-0 ${type.kind === 'boolean' ? 'justify-self-end' : ''}`}>
          <FieldWidget type={type} value={values[name]} ariaLabel={label} onChange={value => onChange(name, value)}/>
        </div>
        {help}
      </fieldset>;
    }
    return <fieldset key={nodeId} data-layout="stacked" className={`tool-field min-w-0 ${span}`} aria-describedby={field.description ? helpId : undefined}>
      <legend className="mb-1.5 text-xs text-neutral-300">{label}{required}</legend>
      <FieldWidget type={type} value={values[name]} ariaLabel={label} onChange={value => onChange(name, value)}/>
      {help && <div className="mt-1">{help}</div>}
    </fieldset>;
  };

  const grid = (fields: ContractField[], columns: 1 | 2 | 3 = 2, extra = '') =>
    <div data-columns={columns} className={`grid ${GRID[columns]} gap-x-4 gap-y-2.5 ${extra}`}>{fields.map(renderField)}</div>;

  /** A section's fields: the regular ones, then its own advanced ones behind a disclosure. */
  const sectionBody = (section: ResolvedSection, fields: ContractField[], insideAdvanced: boolean) => {
    const regular = insideAdvanced ? fields : fields.filter(f => !f.field.advanced);
    const extra = insideAdvanced ? [] : fields.filter(f => f.field.advanced);
    return <>
      {section.description && <p className="tool-form-section-description mb-2.5 text-xs leading-snug text-neutral-500">{section.description}</p>}
      {regular.length > 0 && grid(regular, section.columns)}
      {extra.length > 0 && <details className="mt-3"><summary className="cursor-pointer text-xs text-neutral-400">Advanced options · {extra.length}</summary>{grid(extra, section.columns, 'mt-2.5')}</details>}
    </>;
  };

  let sectionNumber = 0;
  const renderBlock = (block: Block, index: number, insideAdvanced: boolean): ReactNode => {
    if (!('section' in block)) return <section key={`fields-${index}`} className="tool-form-section">{grid(block.fields)}</section>;
    const { section, fields } = block;
    const number = <span className="font-mono text-[10px] text-neutral-600">{String(++sectionNumber).padStart(2, '0')}</span>;
    const heading = 'flex items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-neutral-400';
    if (section.collapsed) {
      return <details key={section.id} data-section={section.id} className="tool-form-section">
        <summary className={`${heading} cursor-pointer`}>{number}{section.label}</summary>
        <div className="mt-2.5">{sectionBody(section, fields, insideAdvanced)}</div>
      </details>;
    }
    return <section key={section.id} data-section={section.id} className="tool-form-section">
      <h3 className={`${heading} mb-2.5`}>{number}{section.label}</h3>
      {sectionBody(section, fields, insideAdvanced)}
    </section>;
  };

  const advancedCount = advanced.reduce((n, block) => n + block.fields.length, 0);
  return <fieldset disabled={disabled} className="generated-tool-form min-w-0 disabled:opacity-60">
    {!main.length && !advanced.length && <p className="px-4 py-3 text-sm text-neutral-500">This tool is ready to run. No inputs needed.</p>}
    {main.map((block, index) => renderBlock(block, index, false))}
    {advancedCount > 0 && <details className="tool-form-advanced mt-3"><summary className="cursor-pointer text-xs text-neutral-400">Advanced options · {advancedCount}</summary><div className="mt-2.5 space-y-4">{advanced.map((block, index) => renderBlock(block, index, true))}</div></details>}
  </fieldset>;
}
