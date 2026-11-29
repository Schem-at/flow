import { isFieldNode } from '@flow/core';
import type { FlowNode } from '../store/flowStore';

const fieldName = (node: FlowNode | undefined): string | undefined =>
  node && isFieldNode(node) && typeof node.data.field?.name === 'string' ? node.data.field.name : undefined;

/**
 * When a field is renamed, the other fields' conditions (`field.when.field`)
 * that refer to it follow. Graph handles and node ids do not change.
 */
export function renameInputConditions(previous: FlowNode[], next: FlowNode[]): FlowNode[] {
  const before = new Map(previous.map(node => [node.id, fieldName(node)]));
  const renames = new Map<string, string>();
  for (const node of next) {
    const was = before.get(node.id), now = fieldName(node);
    if (was && now && was !== now) renames.set(was, now);
  }
  if (!renames.size) return next;
  return next.map(node => {
    const field = isFieldNode(node) ? node.data.field : undefined;
    const name = field?.when && renames.get(field.when.field);
    return field && name ? { ...node, data: { ...node.data, field: { ...field, when: { ...field.when!, field: name } } } } : node;
  });
}
