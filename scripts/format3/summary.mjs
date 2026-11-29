import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { getFlowContract, compileFlow, normalizeInterface } from '../../packages/core/dist/index.js';
const dir = join(import.meta.dirname, '../../flows');
const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.json') ? [p] : []; });
for (const p of walk(dir)) {
  const flow = JSON.parse(readFileSync(p, 'utf8'));
  const c = getFlowContract(flow);
  let compiled = 'ok';
  try { compileFlow(flow); } catch (e) { compiled = 'COMPILE FAIL: ' + e.message; }
  const normal = JSON.stringify(normalizeInterface(flow)) === JSON.stringify(flow.interface);
  const items = c.interface.inputs.map((i) => 'section' in i ? `[${i.section.label}${i.section.advanced ? '*' : ''}: ${i.section.fields.map((f) => f.name + (f.field.advanced ? '*' : '')).join(', ')}]` : i.field.name);
  console.log(relative(dir, p) + ' fmt=' + flow.format + ' compile=' + compiled + ' normal=' + normal + ' outputs=' + c.outputs.map((o) => o.name).join(',') + '\n   ' + items.join(' '));
}
