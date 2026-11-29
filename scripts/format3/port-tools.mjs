// One-off: port the authored tool graphs in tools/ to format 3 under flows/.
// tools/ is read only and left untouched. Usage: bun scripts/format3/port-tools.mjs
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { portInputData } from './port.mjs';
// Built core (run `bun run build` in packages/core first).
import { normalizeInterface } from '../../packages/core/dist/index.js';

const root = join(import.meta.dirname, '../..');
const srcDir = join(root, 'tools'), outDir = join(root, 'flows');
const walk = (dir) => readdirSync(dir).flatMap((name) => { const p = join(dir, name); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.json') ? [p] : []; });

for (const path of walk(srcDir)) {
  const rel = relative(srcDir, path);
  const graph = JSON.parse(readFileSync(path, 'utf8'));
  const ported = [];
  const nodes = graph.nodes.map((node) => {
    if (node.type === 'form' || node.type === 'subflow') throw new Error(rel + ': ' + node.type + ' node "' + node.id + '" has to be ported by hand');
    if (node.type !== 'input' && node.type !== 'file_input') return node;
    const result = portInputData(node.type, node.data, node.id);
    for (const note of result.notes) console.log('NOTE ' + rel + ' ' + node.id + ': ' + note);
    ported.push({ id: node.id, ...result });
    return { ...node, data: result.data };
  });
  // The old form sorted fields by order, then grouped them by section name.
  const ordered = ported.filter((p) => !p.data.isConstant).map((p, i) => ({ ...p, i })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.i - b.i);
  const inputs = [], sections = new Map();
  for (const p of ordered) {
    if (!p.group) { inputs.push({ field: p.id }); continue; }
    if (!sections.has(p.group)) {
      const section = { id: 'section_' + (sections.size + 1), label: p.group, items: [] };
      sections.set(p.group, { section, members: [] });
      inputs.push({ section });
    }
    sections.get(p.group).section.items.push({ field: p.id });
    sections.get(p.group).members.push(p);
  }
  // A section whose every field was advanced becomes an advanced section.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const { section, members } of sections.values()) {
    if (members.length && members.every((m) => m.advanced)) {
      section.advanced = true;
      for (const m of members) delete byId.get(m.id).data.field.advanced;
    }
  }
  const { nodes: _n, edges, ...rest } = graph;
  const draft = { ...rest, format: 3, nodes, edges, interface: { version: 1, inputs, outputs: [] } };
  // Store the interface in its normal form, with every input and output listed.
  const out = { ...draft, interface: normalizeInterface(draft) };
  const dest = join(outDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, JSON.stringify(out, null, 2) + '\n');
  console.log('PORTED ' + rel + ': ' + ported.length + ' inputs, ' + sections.size + ' sections');
}
