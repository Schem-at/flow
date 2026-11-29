// One-off codemod: rewrite literal old-shape input nodes in test files and
// example flows to format 3. Usage: bun scripts/format3/codemod.mjs <files…>
import ts from 'typescript';
import { readFileSync, writeFileSync } from 'node:fs';
import { portInputData, jsLiteral } from './port.mjs';

const INPUT_TYPES = new Set(['input', 'file_input']);
let changed = 0, skipped = 0;
for (const path of process.argv.slice(2)) {
  const text = readFileSync(path, 'utf8');
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const edits = [];
  const prop = (obj, name) => obj.properties.find((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const type = prop(node, 'type'), data = prop(node, 'data'), id = prop(node, 'id');
      if (type && ts.isStringLiteralLike(type.initializer) && INPUT_TYPES.has(type.initializer.text) && data && ts.isObjectLiteralExpression(data.initializer) && !prop(data.initializer, 'field')) {
        const where = path + ':' + (sf.getLineAndCharacterOfPosition(node.getStart()).line + 1);
        let value;
        try { value = new Function('return (' + data.initializer.getText() + ')')(); }
        catch (e) { skipped++; console.log('SKIP ' + where + ' (' + String(e.message).slice(0, 60) + ')'); ts.forEachChild(node, visit); return; }
        const nodeId = id && ts.isStringLiteralLike(id.initializer) ? id.initializer.text : undefined;
        if (!value.inputName && !value.label && !nodeId) { skipped++; console.log('SKIP ' + where + ' (no name)'); ts.forEachChild(node, visit); return; }
        const ported = portInputData(type.initializer.text, value, nodeId);
        edits.push({ start: data.initializer.getStart(), end: data.initializer.getEnd(), text: jsLiteral(ported.data) });
        for (const n of ported.notes) console.log('NOTE ' + where + ' ' + n);
        if (ported.group) console.log('NOTE ' + where + ' had group "' + ported.group + '"');
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!edits.length) continue;
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  writeFileSync(path, out);
  changed += edits.length;
  console.log('PORTED ' + edits.length + ' in ' + path);
}
console.log('done: ' + changed + ' ported, ' + skipped + ' skipped');
