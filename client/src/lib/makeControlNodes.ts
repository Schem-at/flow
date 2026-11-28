/**
 * Default subgraph builders for `branch` (lazy conditional) and `repeat`
 * (iterative reduce/loop) control-flow meta-nodes.
 */

import type { BranchNodeData, RepeatNodeData, BoundaryPort } from '@flow/core';

export function defaultBranchData(): BranchNodeData {
  const thenInput: BoundaryPort = {
    name: 'value',
    internalNodeId: 'branch-then-1',
    internalHandle: 'value',
    externalNodeId: '',
    externalHandle: null,
    type: { kind: 'number' },
  };
  const elseInput: BoundaryPort = {
    name: 'value',
    internalNodeId: 'branch-else-1',
    internalHandle: 'value',
    externalNodeId: '',
    externalHandle: null,
    type: { kind: 'number' },
  };
  const thenOut: BoundaryPort = {
    name: 'result',
    internalNodeId: 'branch-then-1',
    internalHandle: 'output',
    externalNodeId: '',
    externalHandle: null,
    type: { kind: 'number' },
  };
  const elseOut: BoundaryPort = {
    name: 'result',
    internalNodeId: 'branch-else-1',
    internalHandle: 'output',
    externalNodeId: '',
    externalHandle: null,
    type: { kind: 'number' },
  };
  return {
    label: 'Branch (If)',
    thenSubgraph: {
      nodes: [
        {
          id: 'branch-then-1',
          type: 'code',
          data: {
            label: 'Then',
            code: 'const value = input.number("value", 0);\nreturn value * 2;',
            contract: {
              inputs: { value: { kind: 'number' } },
              outputs: { output: { kind: 'number' } },
            },
          },
        },
      ],
      edges: [],
    },
    elseSubgraph: {
      nodes: [
        {
          id: 'branch-else-1',
          type: 'code',
          data: {
            label: 'Else',
            code: 'const value = input.number("value", 0);\nreturn value;',
            contract: {
              inputs: { value: { kind: 'number' } },
              outputs: { output: { kind: 'number' } },
            },
          },
        },
      ],
      edges: [],
    },
    branchInputs: [thenInput],
    elseInputs: [elseInput],
    thenOutputs: [thenOut],
    elseOutputs: [elseOut],
    resultPort: 'result',
    expanded: false,
  };
}

export function defaultRepeatData(): RepeatNodeData {
  const statePort: BoundaryPort = {
    name: 'state',
    internalNodeId: 'repeat-step-1',
    internalHandle: 'state',
    externalNodeId: '',
    externalHandle: null,
    type: { kind: 'number' },
  };
  const indexPort: BoundaryPort = {
    name: 'index',
    internalNodeId: 'repeat-step-1',
    internalHandle: 'index',
    externalNodeId: '',
    externalHandle: null,
    type: { kind: 'number' },
  };
  const outPort: BoundaryPort = {
    name: 'result',
    internalNodeId: 'repeat-step-1',
    internalHandle: 'output',
    externalNodeId: '',
    externalHandle: null,
    type: { kind: 'number' },
  };
  return {
    label: 'Repeat',
    subgraph: {
      nodes: [
        {
          id: 'repeat-step-1',
          type: 'code',
          data: {
            label: 'Step',
            code: 'const state = input.number("state", 0);\nconst index = input.number("index", 0);\nreturn state + index + 1;',
            contract: {
              inputs: { state: { kind: 'number' }, index: { kind: 'number' } },
              outputs: { output: { kind: 'number' } },
            },
          },
        },
      ],
      edges: [],
    },
    bodyInputs: [statePort, indexPort],
    bodyOutputs: [outPort],
    resultPort: 'result',
    defaultCount: 3,
    maxIterations: 1000,
    expanded: false,
  };
}
