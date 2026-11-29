import { useState, type ReactNode } from 'react';
import { Archive } from 'lucide-react';
import type { ResolvedOutputItem, ResolvedOutputSection } from '@flow/core';
import { bundleOutputs, zipFileName } from '../lib/outputBundle';
import { downloadBytes } from '../lib/downloadFile';

interface Props {
  /** The outputs of the tool as its interface arranges them (`contract.interface.outputs`). */
  items?: ResolvedOutputItem[];
  /** What the run produced, by output name. */
  outputs: Record<string, unknown>;
  /** Resolves a worker data handle (a resident schematic) to its serialized data. */
  getData?: (id: string) => Promise<unknown>;
  /** A run is in progress: nothing can be downloaded together yet. */
  disabled?: boolean;
  renderOutput: (name: string, value: unknown) => ReactNode;
}

const has = (outputs: Record<string, unknown>, name: string) => Object.prototype.hasOwnProperty.call(outputs, name);

/**
 * The outputs of a run, in the order and groups of the tool's interface. A
 * section is a block with its label and description; one with `bundle: 'zip'`
 * also offers all its outputs as one archive. Anything the run produced that
 * the interface does not list follows, ungrouped, so no result is ever hidden.
 */
export function ToolOutputList({ items = [], outputs, getData, disabled = false, renderOutput }: Props) {
  const listed = new Set<string>();
  const output = (name: string) => {
    listed.add(name);
    const viewer = renderOutput(name, outputs[name]);
    return /^(metadata|stats|info)$/i.test(name)
      ? <details key={name} className="my-4 border-t border-white/10 pt-4"><summary className="mb-3 cursor-pointer text-xs text-neutral-400">{name}</summary>{viewer}</details>
      : <div key={name} className="mb-6"><h3 className="mb-3 text-xs text-neutral-500">{name}</h3>{viewer}</div>;
  };

  const arranged = items.map((item) => {
    if ('output' in item) return has(outputs, item.output.name) ? output(item.output.name) : null;
    const names = item.section.outputs.map((port) => port.name).filter((name) => has(outputs, name));
    if (!names.length) return null;
    return <OutputSection key={item.section.id} section={item.section} names={names} outputs={outputs} getData={getData} disabled={disabled}>
      {names.map(output)}
    </OutputSection>;
  });
  const rest = Object.keys(outputs).filter((name) => !listed.has(name)).map(output);
  return <>{arranged}{rest}</>;
}

function OutputSection({ section, names, outputs, getData, disabled, children }: {
  section: ResolvedOutputSection;
  names: string[];
  outputs: Record<string, unknown>;
  getData?: (id: string) => Promise<unknown>;
  disabled: boolean;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const downloadZip = async () => {
    setBusy(true);
    setError('');
    try {
      const entries = await Promise.all(names.map(async (name) => {
        const value = outputs[name] as { _schematicHandle?: string } | null | undefined;
        const resolved = value?._schematicHandle && getData ? await getData(value._schematicHandle) : undefined;
        return { name, value, resolved };
      }));
      const zip = bundleOutputs(entries);
      if (zip) downloadBytes(zipFileName(section.label), zip);
      else setError('None of these outputs has a file to download.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return <section data-output-section={section.id} aria-label={section.label} className="mb-6 rounded-lg border border-neutral-800/60 bg-white/[0.02]">
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-neutral-800/60 px-3 py-2.5">
      <div className="min-w-0">
        <h3 className="text-sm text-neutral-200">{section.label}</h3>
        {section.description && <p className="mt-0.5 text-xs leading-snug text-neutral-500">{section.description}</p>}
      </div>
      {section.bundle === 'zip' && <button type="button" disabled={disabled || busy} onClick={downloadZip}
        className="inline-flex shrink-0 items-center gap-1.5 rounded border border-white/15 px-3 py-1.5 text-xs text-neutral-200 hover:bg-white/10 disabled:opacity-40">
        <Archive size={13} aria-hidden/>{busy ? 'Preparing…' : `Download ${section.label}.zip`}
      </button>}
    </header>
    {error && <p role="alert" className="px-3 pt-2 text-xs text-red-400">{error}</p>}
    <div className="px-3 pt-3">{children}</div>
  </section>;
}
