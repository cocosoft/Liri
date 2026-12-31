/** 把 DSH bridge 暴露的工具描述符映射为 Liri Tool 契约对象（权限分级保守默认）。 */

import type { Tool, ToolParam } from '@openliri/infra/utils/toolContract/Tool';

import type {
  DshBridgeClient,
  DshBridgeToolCallResult,
  DshBridgeToolDescriptor,
} from './bridgeClient';

export type DshLiriToolRiskClass = 'read' | 'write' | 'shell' | 'external';

export interface DshLiriToolCallContext {
  dshToolName: string;
  liriToolName: string;
  args: Record<string, unknown>;
  riskClass: DshLiriToolRiskClass;
}

export interface DshLiriToolOptions {
  toolNamePrefix?: string;
  classifyRisk?: (descriptor: DshBridgeToolDescriptor) => DshLiriToolRiskClass;
  callTimeoutMs?: number;
  authorize?: (request: DshLiriToolCallContext) => Promise<boolean> | boolean;
  onCallError?: (info: { dshToolName: string; error: unknown }) => void;
}

export interface DshLiriToolDescriptor {
  liriName: string;
  dshName: string;
  description: string;
  inputJSONSchema: Record<string, unknown>;
  riskClass: DshLiriToolRiskClass;
}

export const DEFAULT_DSH_TOOL_PREFIX = 'dsh__';

export function toLiriDshToolName(
  dshName: string,
  prefix: string = DEFAULT_DSH_TOOL_PREFIX
): string {
  return `${prefix}${dshName}`;
}

export function mapDshToolDescriptor(
  descriptor: DshBridgeToolDescriptor,
  options: DshLiriToolOptions = {}
): DshLiriToolDescriptor {
  const prefix = options.toolNamePrefix ?? DEFAULT_DSH_TOOL_PREFIX;
  return {
    liriName: toLiriDshToolName(descriptor.name, prefix),
    dshName: descriptor.name,
    description: descriptor.description,
    inputJSONSchema: descriptor.parameters,
    riskClass: options.classifyRisk?.(descriptor) ?? 'write',
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toToolParams(schema: Record<string, unknown>): ToolParam[] {
  const properties = asRecord(schema.properties);
  const requiredRaw = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : [];
  const required = new Set(requiredRaw);
  const params: ToolParam[] = [];
  for (const [name, rawSchema] of Object.entries(properties)) {
    const property = asRecord(rawSchema);
    const type = typeof property.type === 'string' ? property.type : 'string';
    const description =
      typeof property.description === 'string' ? property.description : '';
    const enumValues = Array.isArray(property.enum)
      ? property.enum.filter((item): item is string => typeof item === 'string')
      : undefined;
    params.push({
      name,
      type,
      description,
      required: required.has(name),
      ...(property.default !== undefined ? { default: property.default } : {}),
      ...(enumValues ? { enum: enumValues } : {}),
    });
  }
  return params;
}

function extractTextContent(content: Array<Record<string, unknown>>): string {
  const texts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  }
  return texts.join('\n');
}

export interface DshLiriToolResult {
  success: boolean;
  output?: string;
  data?: unknown;
  error?: string;
  status: 'success' | 'failure';
  failureKind?: string;
}

export function toLiriToolResult(
  result: DshBridgeToolCallResult
): DshLiriToolResult {
  const text = extractTextContent(result.content);
  const output =
    text.length > 0
      ? text
      : result.value !== undefined
        ? JSON.stringify(result.value)
        : '';
  if (result.isError) {
    const errorMessage =
      result.error?.message && result.error.message.length > 0
        ? result.error.message
        : output || 'DSH tool returned an error';
    return {
      success: false,
      output,
      data: result.value !== undefined ? result.value : result.content,
      error: errorMessage,
      status: 'failure',
      ...(result.error?.code ? { failureKind: result.error.code } : {}),
    };
  }
  return {
    success: true,
    output,
    data: result.value !== undefined ? result.value : result.content,
    status: 'success',
  };
}

export function createLiriDshTool(
  descriptor: DshBridgeToolDescriptor,
  client: DshBridgeClient,
  options: DshLiriToolOptions = {}
): Tool {
  const mapped = mapDshToolDescriptor(descriptor, options);
  const argsSchema = mapped.inputJSONSchema;
  const params = toToolParams(argsSchema);
  const outputJsonSchema = { type: 'object' };
  const readOnly = mapped.riskClass === 'read';
  const tool = {
    name: mapped.liriName,
    description: mapped.description,
    params,
    aliases: [],
    inputJSONSchema: argsSchema,
    outputJsonSchema,
    riskClass: mapped.riskClass,
    isEnabled: () => true,
    isReadOnly: () => readOnly,
    isDestructive: () => !readOnly,
    isConcurrencySafe: () => readOnly,
    execute: async (
      input: unknown,
      _context?: unknown,
      _onProgress?: unknown
    ) => {
      const args = asRecord(input);
      if (options.authorize) {
        let allowed = false;
        try {
          allowed = await options.authorize({
            dshToolName: descriptor.name,
            liriToolName: mapped.liriName,
            args,
            riskClass: mapped.riskClass,
          });
        } catch (error) {
          options.onCallError?.({ dshToolName: descriptor.name, error });
          return {
            success: false,
            error: `DSH tool permission check failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            status: 'failure',
          };
        }
        if (!allowed) {
          return {
            success: false,
            error: 'DSH tool call denied by permission gate',
            failureKind: 'permission_denied',
            status: 'failure',
          };
        }
      }
      try {
        const result = await client.callTool(
          descriptor.name,
          args,
          options.callTimeoutMs !== undefined
            ? { timeoutMs: options.callTimeoutMs }
            : {}
        );
        return toLiriToolResult(result);
      } catch (error) {
        options.onCallError?.({ dshToolName: descriptor.name, error });
        return {
          success: false,
          error: `DSH tool call failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          status: 'failure',
        };
      }
    },
    getInfo: () => ({
      name: mapped.liriName,
      description: mapped.description,
      params,
      aliases: [],
      inputJSONSchema: argsSchema,
      outputJsonSchema,
      readOnly,
      destructive: !readOnly,
      concurrencySafe: readOnly,
    }),
  } as unknown as Tool;
  return tool;
}

export function createLiriDshTools(
  descriptors: DshBridgeToolDescriptor[],
  client: DshBridgeClient,
  options: DshLiriToolOptions = {}
): Tool[] {
  return descriptors.map((descriptor) =>
    createLiriDshTool(descriptor, client, options)
  );
}
