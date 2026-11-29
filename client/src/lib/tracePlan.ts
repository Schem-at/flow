import { getFlowContract, isFieldNode, type FlowContract } from '@flow/core';
/**
 * tracePlan — the pure, unit-testable core of the live canvas's SINGLE
 * execution engine.
 *
 * The editor's live canvas runs ONE path: `compileFlow(flow, { trace:true })`
 * → `executeScript(..., { returnHandles:true })` → distribute the per-node
 * `__trace` ({ value, ms, status }) back onto the canvas. This module owns the
 * NON-React, side-effect-free pieces of that path so they can be tested without
 * a worker or a DOM:
 *
 *  1. `collectFlowInputs` — the inputs an editor run starts from, keyed by
 *     field name: the canvas value when set, else the field's default.
 *
 *  2. `outputNodeName` / `collectOutputNames` — mirror compileFlow's output-node
 *     naming (`label || 'output'`, same de-dupe) so `__outputs[name]` can be
 *     mapped back to the right output node.
 *
 *  3. `traceEntryToCache` — shape a single `__trace` entry's value into the
 *     `{ …, default }` cache record the viewer / inspect / preview readers
 *     expect (they look for a named handle, then `default`, then the first key).
 *
 * Keeping these here means the live-run wiring in Editor.tsx is a thin shell
 * over tested logic. See `tracePlan.test.ts`.
 */

/** Minimal node shape this module needs — a subset of the store's FlowNode. */
export interface TracePlanNode {
  id: string;
  type?: string;
  data: Record<string, unknown>;
}

/** True for the nodes that are fields of the flow (`input`, `file_input`). */
export function isFlowInputNode(node: TracePlanNode): boolean {
  return isFieldNode(node);
}

/**
 * The inputs an EDITOR run starts from, keyed by field name: the value on the
 * canvas (`node.data.value`) when the author has set one, else the field's
 * default. Published, tool and API runs never see canvas values: they start
 * from the defaults and the caller's values (`validateInputs`).
 *
 * Takes the flow's nodes, or a contract already resolved from them.
 */
export function collectFlowInputs(source: TracePlanNode[] | FlowContract): Record<string, unknown> {
  const contract = Array.isArray(source) ? getFlowContract({ nodes: source }) : source;
  const inputs: Record<string, unknown> = {};
  for (const field of contract.fields) {
    const canvas = field.node.data?.value;
    inputs[field.name] = canvas !== undefined ? canvas : field.default;
  }
  return inputs;
}

/** Output nodes, whose value comes from `__outputs[name]`. */
export function isFlowOutputNode(node: TracePlanNode): boolean {
  return node.type === 'output';
}

/**
 * Map output node ids to the name compileFlow uses for them in
 * `__outputs` (`label || 'output'`, de-duped with `_2`/… in node order). Only
 * nodes that actually emit an output entry are kept (matches compileFlow, which
 * skips output nodes with no incoming edge — but here we keep all, the caller
 * just won't find a matching `__outputs` key for an unconnected one).
 */
export function collectOutputNames(nodes: TracePlanNode[]): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const node of nodes) {
    if (!isFlowOutputNode(node)) continue;
    const base = (node.data.label as string) || 'output';
    let name = base;
    let i = 2;
    while (used.has(name)) name = `${base}_${i++}`;
    used.add(name);
    names.set(node.id, name);
  }
  return names;
}

/**
 * Shape a resolved trace value into the cache `output` record the canvas
 * readers expect. Objects are spread so a named source-handle key resolves,
 * and a `default` alias is always added so handle-less viewers/outputs find it.
 * Primitives/arrays are wrapped as `{ output, default }`.
 */
export function traceValueToCache(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>), default: value };
  }
  return { output: value, default: value };
}
