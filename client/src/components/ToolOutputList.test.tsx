/**
 * The outputs of a run in the tool player: arranged as the interface says,
 * a section as a block, and a bundled section with one zip of its outputs.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import { FLOW_FORMAT, getFlowContract, readZipArchive, type FlowData, type FlowInterface } from '@flow/core';
import { ToolOutputList } from './ToolOutputList';

const downloads: { name: string; bytes: Uint8Array }[] = [];
vi.mock('../lib/downloadFile', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  downloadBytes: (name: string, bytes: Uint8Array) => { downloads.push({ name, bytes }); },
}));

const flow = (outputs: FlowInterface['outputs']): FlowData => ({
  format: FLOW_FORMAT,
  id: 'f1',
  name: 'Tower',
  version: '1.0.0',
  createdAt: 0,
  nodes: [
    { id: 'c', type: 'code', position: { x: 0, y: 0 }, data: { label: 'Build', code: '' } },
    { id: 'o1', type: 'output', position: { x: 400, y: 0 }, data: { label: 'Schematic' } },
    { id: 'o2', type: 'output', position: { x: 400, y: 100 }, data: { label: 'Materials' } },
    { id: 'o3', type: 'output', position: { x: 400, y: 200 }, data: { label: 'Report' } },
  ] as FlowData['nodes'],
  edges: ['o1', 'o2', 'o3'].map((target) => ({ id: `e-${target}`, source: 'c', sourceHandle: 'out', target, targetHandle: 'value' })) as FlowData['edges'],
  interface: { version: 1, inputs: [], outputs },
});
const files = (section: Record<string, unknown> = {}): FlowInterface['outputs'] => [
  { field: 'o3' },
  { section: { id: 'files', label: 'Build files', description: 'Everything needed to build it.', items: [{ field: 'o1' }, { field: 'o2' }], ...section } },
];
const RESULT = { Schematic: { _schematicHandle: 'h1' }, Materials: 'stone,64', Report: { blocks: 3 } };
const getData = vi.fn(async () => ({ format: 'schem', data: Uint8Array.from([1, 2, 3]) }));

const show = (outputs: FlowInterface['outputs'], result: Record<string, unknown> = RESULT, props: { disabled?: boolean } = {}) =>
  render(<ToolOutputList items={getFlowContract(flow(outputs)).interface.outputs} outputs={result} getData={getData} {...props}
    renderOutput={(name) => <p data-output={name}>viewer of {name}</p>}/>);
const shown = (root: ParentNode = document) => Array.from(root.querySelectorAll('[data-output]')).map((el) => el.getAttribute('data-output'));

describe('ToolOutputList', () => {
  afterEach(() => { cleanup(); downloads.length = 0; getData.mockClear(); });

  it('shows ungrouped outputs as before, in interface order', () => {
    show([{ field: 'o2' }, { field: 'o3' }, { field: 'o1' }]);
    expect(shown()).toEqual(['Materials', 'Report', 'Schematic']);
    expect(document.querySelector('[data-output-section]')).toBeNull();
    expect(screen.queryByRole('button', { name: /\.zip/ })).toBeNull();
  });

  it('shows a section as a block with its label, its description and its outputs', () => {
    show(files());
    const block = screen.getByRole('region', { name: 'Build files' });
    expect(within(block).getByRole('heading', { name: 'Build files' })).toBeTruthy();
    expect(block.textContent).toContain('Everything needed to build it.');
    expect(shown(block)).toEqual(['Schematic', 'Materials']);
    expect(shown()).toEqual(['Report', 'Schematic', 'Materials']);
  });

  it('offers "Download <Label>.zip" only when the section is bundled', () => {
    show(files());
    expect(screen.queryByRole('button', { name: 'Download Build files.zip' })).toBeNull();
    cleanup();
    show(files({ bundle: 'zip' }));
    expect(screen.getByRole('button', { name: 'Download Build files.zip' })).toBeTruthy();
  });

  it('the zip holds the outputs of the section, resolved from the worker where they are handles', async () => {
    show(files({ bundle: 'zip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Download Build files.zip' }));
    await waitFor(() => expect(downloads).toHaveLength(1));

    expect(getData).toHaveBeenCalledWith('h1');
    expect(downloads[0].name).toBe('Build files.zip');
    const entries = readZipArchive(downloads[0].bytes);
    expect([...entries.keys()]).toEqual(['Schematic.schem', 'Materials.txt']);
    expect(Array.from(entries.get('Schematic.schem')!)).toEqual([1, 2, 3]);
  });

  it('cannot be downloaded together while a run is in progress', () => {
    show(files({ bundle: 'zip' }), RESULT, { disabled: true });
    expect((screen.getByRole('button', { name: 'Download Build files.zip' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says so when no output of the section has a file', async () => {
    show(files({ bundle: 'zip' }), { Schematic: { metadata: { nativeType: 'BuildAnimation' }, id: 'a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Download Build files.zip' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/has a file to download/);
    expect(downloads).toEqual([]);
  });

  it('leaves out a section none of whose outputs was produced, and keeps results the interface does not list', () => {
    show(files({ bundle: 'zip' }), { Report: { blocks: 3 }, extra: 1 });
    expect(document.querySelector('[data-output-section]')).toBeNull();
    expect(shown()).toEqual(['Report', 'extra']);
  });
});
