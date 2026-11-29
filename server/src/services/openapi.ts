/**
 * OpenAPI 3.0 Schema Generator for Flow Format-3 APIs
 */

import type { FlowData, FlowType, NodeData } from '@flow/core';
import { getFlowContract } from '@flow/core';
import type {
  OpenApiSpec,
  OpenApiSchema,
  FlowApi,
} from 'shared';

/**
 * Input parameter extracted from a Format-3 flow contract
 */
export interface FlowInput {
  name: string;
  type: string;
  required: boolean;
  default?: unknown;
  description?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  flowType?: FlowType;
  nodeId: string;
}

/**
 * Output field extracted from a flow
 */
export interface FlowOutput {
  name: string;
  type: string;
  format?: string;
  description?: string;
  nodeId: string;
}

/**
 * Extract inputs from a flow definition: its contract's fields, in interface
 * order. Constant inputs are not part of the contract.
 */
export function extractFlowInputs(flow: FlowData): FlowInput[] {
  return getFlowContract(flow).fields.map(({ name, nodeId, field, type, default: def }) => {
    const isFile = type.kind === 'file' || type.kind === 'schematic' || type.kind === 'image';
    return {
      name,
      type: openApiTypeName(type),
      required: Boolean(field.required) || (isFile && def == null),
      ...(isFile || def == null ? {} : { default: def }),
      description: field.description ?? (isFile ? 'Base64 encoded file data' : undefined),
      ...(type.kind === 'number' ? { min: type.min, max: type.max, step: type.step } : {}),
      ...(type.kind === 'enum' ? { options: type.options.map(String) } : {}),
      ...(type.kind === 'set' ? { options: type.options.map(String) } : {}),
      nodeId,
    };
  });
}

/** The OpenAPI-facing type name of a Format-3 field type. */
function openApiTypeName(type: FlowType): string {
  switch (type.kind) {
    case 'number':
      return type.integer ? 'integer' : 'number';
    case 'boolean':
      return 'boolean';
    case 'string':
    case 'username':
    case 'block':
    case 'enum':
      return 'string';
    case 'set':
    case 'list':
    case 'vec3':
      return 'array';
    case 'file':
    case 'image':
      return 'file';
    case 'schematic':
      return 'schematic';
    case 'palette':
    case 'object':
      return 'object';
    default:
      return 'any';
  }
}

/**
 * Extract outputs from a flow definition (`output` nodes, `export` nodes,
 * and legacy `viewer` nodes with passthrough).
 */
export function extractFlowOutputs(flow: FlowData): FlowOutput[] {
  const outputs: FlowOutput[] = [];

  for (const node of flow.nodes) {
    if (node.type === 'output') {
      const format = typeof (node.data as { format?: unknown }).format === 'string'
        ? (node.data as { format: string }).format
        : undefined;
      outputs.push({
        name: node.data.label || node.id,
        type: inferOutputType(node),
        ...(format ? { format } : {}),
        description:
          (node.data as { description?: string }).description ??
          (node.data.config?.description as string | undefined),
        nodeId: node.id,
      });
    } else if (node.type === 'export') {
      const data = node.data as { filename?: string; label?: string; format?: string; description?: string };
      const format = typeof data.format === 'string' ? data.format : 'schem';
      outputs.push({
        name: data.filename || data.label || node.id,
        type: ['schem', 'litematic', 'mcstructure', 'snapshot'].includes(format) ? 'schematic' : 'file',
        format,
        ...(data.description ? { description: data.description } : {}),
        nodeId: node.id,
      });
    } else if (node.type === 'viewer' && node.data.config?.passthrough) {
      outputs.push({
        name: node.data.label || node.id,
        type: 'any',
        description: 'Viewer passthrough output',
        nodeId: node.id,
      });
    }
  }

  if (outputs.length === 0) {
    outputs.push({
      name: 'result',
      type: 'object',
      description: 'Flow execution result',
      nodeId: 'default',
    });
  }

  return outputs;
}

function inferOutputType(node: NodeData): string {
  const declared = (node.data as { dataType?: unknown }).dataType;
  if (declared === 'schematic' || declared === 'file' || declared === 'image') return declared;

  const io = node.data.io;
  if (io?.outputs) {
    const firstOutput = Object.values(io.outputs)[0];
    if (firstOutput) return firstOutput.type;
  }

  return 'any';
}

function toOpenApiSchema(type: string, input?: FlowInput, flowType?: FlowType): OpenApiSchema {
  if (flowType?.kind === 'vec3') {
    return {
      type: 'array',
      items: { type: 'number' },
      description: input?.description || '3D vector [x, y, z]',
      default: input?.default,
    };
  }
  if (flowType?.kind === 'set') {
    return {
      type: 'array',
      items: { type: 'string', enum: flowType.options },
      description: input?.description,
      default: input?.default,
    };
  }
  if (flowType?.kind === 'palette') {
    return {
      type: 'object',
      description: input?.description || 'Minecraft block palette selection',
      default: input?.default,
      properties: {
        preset: { type: 'string' },
        include: { type: 'array', items: { type: 'string' } },
        exclude: { type: 'array', items: { type: 'string' } },
        replace: { type: 'object' },
      },
    };
  }

  switch (type) {
    case 'number':
    case 'float':
    case 'double':
      return {
        type: 'number',
        description: input?.description,
        default: input?.default as number,
        minimum: input?.min,
        maximum: input?.max,
      };

    case 'integer':
    case 'int':
      return {
        type: 'integer',
        description: input?.description,
        default: input?.default as number,
        minimum: input?.min,
        maximum: input?.max,
      };

    case 'boolean':
    case 'bool':
      return {
        type: 'boolean',
        description: input?.description,
        default: input?.default as boolean,
      };

    case 'string':
    case 'text': {
      const schema: OpenApiSchema = {
        type: 'string',
        description: input?.description,
        default: input?.default as string,
      };
      if (input?.options) {
        schema.enum = input.options;
      }
      return schema;
    }

    case 'schematic':
      return {
        type: 'string',
        format: 'byte',
        description: input?.description || 'Base64 encoded schematic data (.schem / .litematic / .mcstructure)',
      };

    case 'file':
    case 'image':
      return {
        type: 'string',
        format: 'byte',
        description: input?.description || 'Base64 encoded file data',
      };

    case 'array':
      return {
        type: 'array',
        items: { type: 'string' },
        description: input?.description,
      };

    case 'object':
      return {
        type: 'object',
        description: input?.description,
      };

    default:
      return {
        description: input?.description,
      };
  }
}

/**
 * Generate OpenAPI 3.0.3 spec for a Format-3 Flow API
 */
export function generateOpenApiSpec(
  flow: FlowData,
  flowApi: FlowApi,
  baseUrl: string = '',
): OpenApiSpec {
  const contractFields = getFlowContract(flow).fields;
  const flowTypesByName = new Map(contractFields.map((f) => [f.name, f.type]));
  const inputs = extractFlowInputs(flow);
  const outputs = extractFlowOutputs(flow);

  const inputProperties: Record<string, OpenApiSchema> = {};
  const multipartProperties: Record<string, OpenApiSchema> = {};
  const requiredInputs: string[] = [];
  let hasFileInputs = false;

  for (const input of inputs) {
    const ft = flowTypesByName.get(input.name);
    const schema = toOpenApiSchema(input.type, input, ft);
    inputProperties[input.name] = schema;
    const isFile = input.type === 'file' || input.type === 'schematic' || input.type === 'image';
    if (isFile) {
      hasFileInputs = true;
      multipartProperties[input.name] = {
        type: 'string',
        format: 'binary',
        description: input.description,
      };
    } else {
      multipartProperties[input.name] = schema;
    }
    if (input.required) {
      requiredInputs.push(input.name);
    }
  }

  const outputProperties: Record<string, OpenApiSchema> = {};
  for (const output of outputs) {
    outputProperties[output.name] = toOpenApiSchema(output.type);
  }

  const requestContent: Record<string, { schema: OpenApiSchema }> = {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          inputs: {
            type: 'object',
            properties: inputProperties,
            required: requiredInputs.length > 0 ? requiredInputs : undefined,
          },
          options: {
            type: 'object',
            properties: {
              timeout: {
                type: 'integer',
                description: 'Execution timeout in milliseconds',
                default: flowApi.timeout,
              },
              ttl: {
                type: 'integer',
                description: 'Result TTL in seconds',
                default: flowApi.defaultTtl,
                maximum: flowApi.maxTtl,
              },
              async: {
                type: 'boolean',
                description: 'If true, returns 202 immediately with a run ID',
                default: false,
              },
              trace: {
                type: 'boolean',
                description: 'Include per-node execution trace & timings',
                default: false,
              },
              format: {
                type: 'string',
                enum: ['schem', 'litematic', 'mcstructure', 'snapshot', 'zip'],
                description: 'Override schematic output format or request a ZIP bundle',
              },
              strictInputs: {
                type: 'boolean',
                description: 'Reject unknown input keys (default true)',
                default: true,
              },
              webhook: {
                type: 'string',
                format: 'uri',
                description: 'URL to POST result when complete (async only)',
              },
            },
          },
        },
      },
    },
  };

  if (hasFileInputs) {
    requestContent['multipart/form-data'] = {
      schema: {
        type: 'object',
        properties: {
          ...multipartProperties,
          inputs: { type: 'string', description: 'Optional JSON-encoded input overrides' },
          options: { type: 'string', description: 'Optional JSON-encoded ExecuteOptions' },
        },
        required: requiredInputs.length > 0 ? requiredInputs : undefined,
      },
    };
  }

  const spec: OpenApiSpec = {
    openapi: '3.0.3',
    info: {
      title: flowApi.title || flow.name,
      description: flowApi.description || flow.metadata?.description || `API for ${flow.name} flow`,
      version: flowApi.version,
    },
    servers: baseUrl ? [{ url: baseUrl, description: 'Flow API Server' }] : undefined,
    paths: {
      [`/api/v1/flows/${flowApi.slug}/run`]: {
        post: {
          operationId: `run_${flowApi.slug.replace(/-/g, '_')}`,
          summary: `Execute ${flow.name}`,
          description: flowApi.description || `Execute the ${flow.name} flow`,
          tags: flowApi.tags || ['flows'],
          parameters: [
            {
              name: 'format',
              in: 'query',
              required: false,
              description: 'Output format override (schem, litematic, mcstructure, snapshot, zip)',
              schema: {
                type: 'string',
                enum: ['schem', 'litematic', 'mcstructure', 'snapshot', 'zip'],
              },
            },
            {
              name: 'output',
              in: 'query',
              required: false,
              description: 'Download a specific named output artifact directly',
              schema: { type: 'string' },
            },
            {
              name: 'trace',
              in: 'query',
              required: false,
              description: 'Include per-node timings and trace output',
              schema: { type: 'boolean' },
            },
          ],
          requestBody: {
            required: requiredInputs.length > 0,
            content: requestContent,
          },
          responses: {
            '200': {
              description: 'Successful execution (JSON summary or raw artifact/ZIP based on Accept header / ?format)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      runId: { type: 'string', format: 'uuid' },
                      status: {
                        type: 'string',
                        enum: ['completed', 'pending', 'running'],
                      },
                      outputs: {
                        type: 'object',
                        properties: outputProperties,
                      },
                      artifacts: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/Artifact' },
                      },
                      stats: { $ref: '#/components/schemas/ExecutionStats' },
                      executionTimeMs: { type: 'integer' },
                      error: { $ref: '#/components/schemas/RunError' },
                    },
                  },
                },
                'application/zip': {
                  schema: { type: 'string', format: 'binary' },
                },
                'application/octet-stream': {
                  schema: { type: 'string', format: 'binary' },
                },
              },
            },
            '202': {
              description: 'Async execution accepted',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      runId: { type: 'string', format: 'uuid' },
                      status: { type: 'string', enum: ['pending', 'running'] },
                      statusUrl: { type: 'string', format: 'uri' },
                      resultUrl: { type: 'string', format: 'uri' },
                    },
                  },
                },
              },
            },
            '400': {
              description: 'Invalid input or unsupported flow format',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
            '401': {
              description: 'Unauthorized',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
            '404': {
              description: 'Flow not found',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
            '408': {
              description: 'Execution timed out',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
            '429': {
              description: 'Rate limited',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
            '500': {
              description: 'Execution error',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
          },
          security: [{ apiKey: [] }, { bearerAuth: [] }],
        },
      },
      '/api/v1/runs/{runId}': {
        get: {
          operationId: `get_run_${flowApi.slug.replace(/-/g, '_')}`,
          summary: 'Get run status',
          description: 'Get the status, outputs, and artifacts of a run',
          tags: flowApi.tags || ['runs'],
          parameters: [
            {
              name: 'runId',
              in: 'path',
              required: true,
              description: 'Run ID',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Run status',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Run' } },
              },
            },
            '404': {
              description: 'Run not found',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
          },
          security: [{ apiKey: [] }, { bearerAuth: [] }],
        },
      },
      '/api/v1/runs/{runId}/artifacts.zip': {
        get: {
          operationId: `download_run_zip_${flowApi.slug.replace(/-/g, '_')}`,
          summary: 'Download all run artifacts as ZIP',
          tags: ['runs'],
          parameters: [
            {
              name: 'runId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'ZIP archive of all run artifacts',
              content: {
                'application/zip': { schema: { type: 'string', format: 'binary' } },
              },
            },
            '404': {
              description: 'Run or artifacts not found',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Error' } },
              },
            },
          },
          security: [{ apiKey: [] }, { bearerAuth: [] }],
        },
      },
      [`/api/v1/flows/${flowApi.slug}/schema`]: {
        get: {
          operationId: `get_schema_${flowApi.slug.replace(/-/g, '_')}`,
          summary: 'Get flow schema',
          description: 'Get the input/output contract and OpenAPI schema for this flow',
          tags: ['schema'],
          responses: {
            '200': {
              description: 'Flow schema',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      inputs: { type: 'object', properties: inputProperties },
                      outputs: { type: 'object', properties: outputProperties },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Error: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                details: {},
              },
              required: ['code', 'message'],
            },
          },
          required: ['success', 'error'],
        },
        ExecutionStats: {
          type: 'object',
          properties: {
            compileMs: { type: 'number' },
            runMs: { type: 'number' },
            totalMs: { type: 'number' },
            nodeCount: { type: 'integer' },
            hash: { type: 'string' },
            profile: { type: 'string', enum: ['release', 'interactive'] },
            aotHit: { type: 'boolean' },
            prunedNodes: { type: 'integer' },
          },
        },
        Run: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            flowId: { type: 'string' },
            status: {
              type: 'string',
              enum: ['pending', 'running', 'completed', 'failed', 'cancelled', 'timeout', 'expired'],
            },
            progress: { type: 'integer', minimum: 0, maximum: 100 },
            currentNode: { type: 'string' },
            createdAt: { type: 'integer' },
            startedAt: { type: 'integer' },
            completedAt: { type: 'integer' },
            inputs: { type: 'object' },
            outputs: { type: 'object' },
            artifacts: {
              type: 'array',
              items: { $ref: '#/components/schemas/Artifact' },
            },
            stats: { $ref: '#/components/schemas/ExecutionStats' },
            error: { $ref: '#/components/schemas/RunError' },
            executionTimeMs: { type: 'integer' },
          },
        },
        Artifact: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            type: { type: 'string', enum: ['schematic', 'image', 'data', 'file'] },
            format: { type: 'string' },
            filename: { type: 'string' },
            mimeType: { type: 'string' },
            size: { type: 'integer' },
            data: { type: 'string', format: 'byte' },
            url: { type: 'string', format: 'uri' },
          },
        },
        RunError: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
            details: {},
            nodeId: { type: 'string' },
            stack: { type: 'string' },
          },
        },
      },
      securitySchemes: {
        apiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'API key for authentication',
        },
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'JWT token for authentication',
        },
      },
    },
  };

  return spec;
}

/**
 * Generate a URL-friendly slug from a flow name
 */
export function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
}
