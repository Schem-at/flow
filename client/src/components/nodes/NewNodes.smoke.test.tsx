import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import PreviewNode from './PreviewNode';
import BranchNode from './BranchNode';
import RepeatNode from './RepeatNode';
import ExportNode from './ExportNode';
import { defaultBranchData, defaultRepeatData } from '../../lib/makeControlNodes';
import { useFlowStore } from '../../store/flowStore';

const baseProps = {
  selected: false,
  dragging: false,
  zIndex: 0,
  isConnectable: true,
  positionAbsoluteX: 0,
  positionAbsoluteY: 0,
  deletable: true,
  selectable: true,
  draggable: true,
};

describe('New canonical node components (smoke)', () => {
  beforeEach(() => {
    useFlowStore.setState({ nodes: [], edges: [], nodeCache: {} });
  });

  it('renders PreviewNode in compact wire-tap mode with lightweight schematic metadata', () => {
    useFlowStore.setState({
      nodeCache: {
        p1: {
          status: 'completed',
          output: {
            default: { _schematicHandle: 'h_1', _meta: { blockCount: 13045, dimensions: [40, 24, 40] } },
          },
        },
      },
    });
    render(
      <ReactFlowProvider>
        <PreviewNode id="p1" type="preview" data={{ label: 'Island Tap', mode: 'compact' }} {...baseProps} />
      </ReactFlowProvider>
    );
    expect(screen.getByText('Island Tap')).toBeTruthy();
    expect(screen.getByText(/13,045 blocks/)).toBeTruthy();
  });

  it('renders BranchNode with lazy condition port and branch summary', () => {
    render(
      <ReactFlowProvider>
        <BranchNode id="br1" type="branch" data={defaultBranchData()} {...baseProps} />
      </ReactFlowProvider>
    );
    expect(screen.getByText('Branch (If)')).toBeTruthy();
    expect(screen.getByText(/lazy · 1 then \/ 1 else/)).toBeTruthy();
    expect(screen.getByText('condition (bool)')).toBeTruthy();
  });

  it('renders RepeatNode with initial state and iteration count control', () => {
    render(
      <ReactFlowProvider>
        <RepeatNode id="rep1" type="repeat" data={defaultRepeatData()} {...baseProps} />
      </ReactFlowProvider>
    );
    expect(screen.getByText('Repeat')).toBeTruthy();
    expect(screen.getByText('initial state')).toBeTruthy();
    expect(screen.getByDisplayValue('3')).toBeTruthy();
  });

  it('renders ExportNode with format selector and download button when bytes are present', () => {
    useFlowStore.setState({
      nodeCache: {
        exp1: {
          status: 'completed',
          output: {
            default: { format: 'zip', filename: 'release.zip', data: new Uint8Array(2048) },
          },
        },
      },
    });
    render(
      <ReactFlowProvider>
        <ExportNode
          id="exp1"
          type="export"
          data={{ label: 'Bundle Export', format: 'zip', filename: 'release' }}
          {...baseProps}
        />
      </ReactFlowProvider>
    );
    expect(screen.getByText('Bundle Export')).toBeTruthy();
    expect(screen.getByText(/Download \(2\.0 KB\)/)).toBeTruthy();
  });
});
