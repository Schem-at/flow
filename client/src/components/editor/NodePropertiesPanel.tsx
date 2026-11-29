/**
 * NodePropertiesPanel - Edit node properties in a modal
 * For an input node: the canvas value and the field definition (data.field)
 */

import { Info, Lock, Unlock, SlidersHorizontal } from 'lucide-react';
import { fieldDefault, fieldLabel, isFieldNode } from '@flow/core';
import { useFlowStore } from '../../store/flowStore';
import { FieldWidget } from '../blocks/widgets';
import { InputFieldEditor } from '../blocks/InputFieldEditor';

interface NodePropertiesPanelProps {
  nodeId: string;
}

export function NodePropertiesPanel({ nodeId }: NodePropertiesPanelProps) {
  const { nodes, updateNodeData } = useFlowStore();
  const node = nodes.find((n) => n.id === nodeId);

  if (!node) {
    return (
      <div className="h-full flex items-center justify-center text-neutral-500 p-8">
        <div className="text-center">
          <Info className="w-8 h-8 mx-auto mb-2 opacity-50" />
          <p>Node not found</p>
        </div>
      </div>
    );
  }

  const isInputNode = isFieldNode(node);
  const field = isInputNode ? node.data.field : undefined;
  const isConstant = node.data.isConstant ?? false;
  const Icon = isInputNode ? SlidersHorizontal : Info;
  const colors = isInputNode
    ? { bg: 'bg-purple-500/10', border: 'border-purple-500/20', text: 'text-purple-400' }
    : { bg: 'bg-neutral-500/10', border: 'border-neutral-500/20', text: 'text-neutral-400' };

  const getNodeTitle = () => {
    if (isInputNode) {
      return field ? fieldLabel(field) : 'Input';
    }
    return node.type?.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) || 'Node';
  };

  return (
    <div className="p-6 max-h-[60vh] overflow-y-auto">
      {/* Node Type Header */}
      <div className="flex items-center gap-3 mb-6 pb-6 border-b border-neutral-800/50">
        <div className={`flex items-center justify-center w-12 h-12 rounded-xl ${colors.bg} border ${colors.border}`}>
          <Icon className={`w-6 h-6 ${colors.text}`} />
        </div>
        <div className="flex-1">
          <div className="font-semibold text-white text-lg">
            {getNodeTitle()}
          </div>
          <div className="text-sm text-neutral-500">
            Node ID: <code className="text-neutral-400">{node.id.slice(0, 20)}...</code>
          </div>
        </div>
        
        {/* Constant Toggle (for input nodes) */}
        {isInputNode && (
          <button
            onClick={() => updateNodeData(nodeId, { isConstant: !isConstant })}
            className={`
              flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-all
              ${isConstant 
                ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30' 
                : 'bg-neutral-800/50 text-neutral-400 border border-neutral-700/50 hover:text-white'
              }
            `}
            title={isConstant ? 'Constant (not exposed in API)' : 'Exposed (visible in API)'}
          >
            {isConstant ? (
              <>
                <Lock className="w-4 h-4" />
                Constant
              </>
            ) : (
              <>
                <Unlock className="w-4 h-4" />
                Exposed
              </>
            )}
          </button>
        )}
      </div>

      {/* Properties */}
      <div className="space-y-5">
        {/* Label (an input node's label is part of its field, below) */}
        {!isInputNode && (
          <div>
            <label className="block text-sm font-medium text-neutral-300 mb-2">Label</label>
            <input
              type="text"
              value={node.data.label || ''}
              onChange={(e) => updateNodeData(nodeId, { label: e.target.value })}
              className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:outline-none focus:border-purple-500"
              placeholder="Enter node label..."
            />
          </div>
        )}

        {/* The value on the canvas, then the field definition */}
        {field && (
          <div>
            <label className="block text-sm font-medium text-neutral-300 mb-2">Value on the canvas</label>
            <FieldWidget type={field.type} value={node.data.value ?? fieldDefault(field)} ariaLabel={fieldLabel(field)} onChange={(value) => updateNodeData(nodeId, { value })} />
            <p className="mt-2 text-xs text-neutral-500">
              Editor runs use this value. Forms, the CLI and the API start from the field's default.
              {node.data.value !== undefined && (
                <button className="ml-2 text-neutral-300 hover:text-white" onClick={() => updateNodeData(nodeId, { value: undefined })}>Reset to default</button>
              )}
            </p>
            <InputFieldEditor node={{ id: node.id, type: node.type, data: node.data }} onChange={(patch) => updateNodeData(nodeId, patch)} />
          </div>
        )}

        {/* Constant explanation */}
        {isInputNode && (
          <div className={`p-3 rounded-lg border ${isConstant ? 'bg-amber-500/5 border-amber-500/20' : 'bg-neutral-800/30 border-neutral-700/30'}`}>
            <div className="flex items-start gap-2 text-xs">
              {isConstant ? (
                <>
                  <Lock className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                  <div>
                    <span className="font-medium text-amber-400">Constant Mode</span>
                    <p className="text-neutral-500 mt-0.5">
                      This value is fixed and won't appear in the API or execution inputs.
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <Unlock className="w-4 h-4 text-neutral-400 flex-shrink-0 mt-0.5" />
                  <div>
                    <span className="font-medium text-neutral-300">Exposed Mode</span>
                    <p className="text-neutral-500 mt-0.5">
                      This input will be visible when executing the flow and available via API.
                    </p>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Position info */}
        <div className="pt-5 border-t border-neutral-800/50">
          <label className="block text-sm font-medium text-neutral-300 mb-3">Position</label>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-neutral-500 mb-1">X</label>
              <div className="px-3 py-2 bg-neutral-900/50 border border-neutral-800/50 rounded-lg text-sm text-neutral-400 font-mono">
                {Math.round(node.position.x)}
              </div>
            </div>
            <div>
              <label className="block text-xs text-neutral-500 mb-1">Y</label>
              <div className="px-3 py-2 bg-neutral-900/50 border border-neutral-800/50 rounded-lg text-sm text-neutral-400 font-mono">
                {Math.round(node.position.y)}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
