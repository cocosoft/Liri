import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * ConfigTool
 *
 * 通过工具接口管理应用配置，支持读取、设置、删除配置项
 */

import { BaseTool } from '@openliri/tool-base';
import {
  getConfig,
  getConfigValue,
  setConfigValue,
  resetConfigToDefaults,
} from '@openliri/infra/config';
import type { ToolParam } from '@openliri/infra/utils/toolContract';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:ConfigTool:ConfigTool');

export interface ConfigToolInput {
  action: 'get' | 'set' | 'delete' | 'list';
  key?: string;
  value?: any;
}

/**
 * `data` 的文本渲染（`output` 契约为 string）。
 *
 * 2026-12-02（B3）：`get` 可能读到任意类型（对象 / 数字 / 布尔 / undefined），
 * 不能再把原值直接塞进 `output`（类型谎言，且下游 `String()` 结果不可预期）。
 */
function toOutputText(value: unknown): string {
  if (typeof value === 'string') return value;
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

export class ConfigTool extends BaseTool<ConfigToolInput> {
  name = TOOL_NAME_CONSTANTS.config;
  description = 'Manage application configuration';

  override tags = [ToolTag.SYSTEM];

  /**
   * U-03（2026-11-23）：模型可见出参结构。
   *
   * 2026-12-02（B3）：`data` = 结构化主载荷（与其它工具一致，消费方读 `data` 即可）；
   * `output` = 同载荷的**文本**渲染（`output` 的类型是 string，此前 `get` 把任意类型塞进
   * `output` 属类型谎言，且 HTTP 出口把它映射到 `result`、`data` 恒为 null）。
   */
  override outputJsonSchema = {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: '是否成功' },
      data: {
        description:
          '结构化主载荷：get 为读到的配置值；set 为 {key,value}；delete 为 {key}；list 为全部配置对象',
      },
      output: {
        type: 'string',
        description:
          'data 的文本渲染（get 为值的文本；set/delete 为回执；list 为 JSON 文本）',
      },
      error: { type: 'string', description: '失败原因（失败分支）' },
    },
    required: ['success'],
  };

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      description: 'Action to perform: get, set, delete, list',
      required: true,
    },
    {
      name: 'key',
      type: 'string',
      description: 'Configuration key',
      required: false,
    },
    {
      name: 'value',
      type: 'string',
      description: 'Configuration value',
      required: false,
    },
  ];

  override async execute(
    input: ConfigToolInput,
    context: ToolUseContext
  ): Promise<ToolResult> {
    switch (input.action) {
      case 'get':
        return this.getConfig(input.key!);
      case 'set':
        return this.setConfig(input.key!, input.value);
      case 'delete':
        return this.deleteConfig(input.key!);
      case 'list':
        return this.listConfig();
      default:
        return {
          failureKind: 'tool_error',
          success: false,
          error: 'Invalid action',
        };
    }
  }

  private async getConfig(key: string): Promise<ToolResult> {
    try {
      const value = getConfigValue(key);
      return {
        success: true,
        data: value,
        output: toOutputText(value),
      };
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: (error as Error).message,
      };
    }
  }

  private async setConfig(key: string, value: any): Promise<ToolResult> {
    try {
      setConfigValue(key, value);
      return {
        success: true,
        data: { key, value },
        output: `Set ${key} = ${toOutputText(value)}`,
      };
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: (error as Error).message,
      };
    }
  }

  private async deleteConfig(key: string): Promise<ToolResult> {
    try {
      setConfigValue(key, undefined);
      return {
        success: true,
        data: { key },
        output: `Deleted ${key}`,
      };
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: (error as Error).message,
      };
    }
  }

  private async listConfig(): Promise<ToolResult> {
    try {
      const allConfig = getConfig();
      return {
        success: true,
        data: allConfig,
        output: JSON.stringify(allConfig, null, 2),
      };
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: (error as Error).message,
      };
    }
  }

  override isEnabled(): boolean {
    return true;
  }
}
