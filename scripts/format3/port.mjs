// One-off porting helpers: rewrite an old-shape input node's data to format 3.
// Development tooling only. Nothing in packages/, client/ or server/ imports this.

const CATEGORIES = { schematic: ['.litematic', '.schematic', '.schem', '.nbt'], image: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'], data: ['.csv', '.json', '.xml', '.yaml', '.yml'], text: ['.txt', '.md'] };
const DEFAULT_PALETTE = { preset: 'solid', include: [], exclude: [], replace: {} };
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** The FlowType the old three-way declaration resolved to (old inputFieldType). */
function oldFieldType(nodeType, d) {
  const f = d.toolField ?? {}, c = { ...d, ...d.config, ...f };
  if (d.fieldType) return { ...d.fieldType };
  const value = d.value ?? c.default;
  const kind = f.kind ?? d.dataType ?? (nodeType === 'file_input' ? 'file' : typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : value && typeof value === 'object' ? 'unknown' : 'string');
  const options = Array.isArray(c.options) ? c.options.map((o) => (typeof o === 'object' ? o.value : o)) : Object.keys(c.options ?? {});
  switch (kind) {
    case 'palette': return { kind: 'palette' };
    case 'username': return { kind: 'username' };
    case 'file': {
      const legacy = Array.isArray(d.acceptedTypes) && !d.acceptedTypes.includes('binary') ? d.acceptedTypes.flatMap((x) => CATEGORIES[x] ?? []) : [];
      return clean({ kind: 'file', accept: c.accept ?? (legacy.length ? legacy : undefined), maxBytes: c.max_kb ? c.max_kb * 1024 : undefined });
    }
    case 'set': return clean({ kind: 'set', options, labels: Array.isArray(c.options) ? undefined : c.options });
    case 'format': case 'enum': case 'select': return clean({ kind: 'enum', options, labels: Array.isArray(c.options) ? undefined : c.options });
    case 'number': case 'int': case 'float': return clean({ kind: 'number', min: c.min, max: c.max, step: c.step ?? (kind === 'int' ? 1 : undefined), integer: kind === 'int' ? true : undefined, widget: d.widgetType === 'slider' ? 'slider' : undefined });
    case 'bool': case 'boolean': return { kind: 'boolean' };
    case 'object': case 'unknown': case 'array': return { kind: 'unknown' };
    case 'image': return { kind: 'image' };
    case 'schematic': return { kind: 'schematic' };
    default: return options.length ? { kind: 'enum', options } : clean({ kind: 'string', multiline: d.widgetType === 'textarea' ? true : undefined });
  }
}

export function toIdentifier(text) {
  const s = String(text).trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[0-9]/.test(s) ? '_' + s : s || 'input';
}

/**
 * Port one input node. Returns the new data, the section label the old
 * toolField named (if any) with its order, and notes for a human to check.
 */
export function portInputData(nodeType, data, nodeId) {
  const d = data ?? {}, tf = d.toolField ?? {}, notes = [];
  const type = oldFieldType(nodeType, d);
  if (tf.kind === 'int' && type.kind === 'number') { type.integer = true; }
  const oldName = d.inputName || d.label || nodeId;
  let name = oldName;
  if (!NAME_RE.test(String(name ?? ''))) {
    name = toIdentifier(name ?? 'input');
    notes.push(`name "${oldName}" -> "${name}"`);
  }
  const oldDefault = (nodeType === 'file_input' ? d.fileData ?? d.value : d.value) ?? d.config?.default ?? (type.kind === 'palette' ? DEFAULT_PALETTE : undefined);
  const fromType = d.fieldType && 'default' in d.fieldType ? d.fieldType.default : undefined;
  const def = oldDefault ?? fromType;
  if (!d.isConstant && def !== undefined && def !== null) type.default = def;
  if (d.isConstant && fromType !== undefined) type.default = fromType;
  const when = tf.when ? clean({ field: tf.when.field, ...('not' in tf.when ? { not: tf.when.not } : { is: 'is' in tf.when ? tf.when.is : tf.when.equals }) }) : undefined;
  const label = tf.label ?? (d.label && d.label !== name ? d.label : undefined);
  const field = clean({
    name, label, description: tf.help ?? tf.description ?? d.description, type,
    required: tf.required || undefined, advanced: tf.advanced || undefined,
    width: tf.width === 'half' ? 'half' : undefined, widget: tf.widget, when,
  });
  const out = clean({
    field,
    ...(d.isConstant ? { isConstant: true, value: d.value } : {}),
    isResizable: d.isResizable, width: d.width, height: d.height,
  });
  return { data: out, group: tf.group, order: tf.order, advanced: !!tf.advanced, notes };
}

/** Print a plain value as a single-quoted JS literal. */
export function jsLiteral(v) {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n') + "'";
  if (Array.isArray(v)) return '[' + v.map(jsLiteral).join(', ') + ']';
  const entries = Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : jsLiteral(k)) + ': ' + jsLiteral(x));
  return entries.length ? '{ ' + entries.join(', ') + ' }' : '{}';
}
