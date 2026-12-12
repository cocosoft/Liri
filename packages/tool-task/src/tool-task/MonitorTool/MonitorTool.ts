import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * Monitor工具
 * 用于监控系统状态
 */
import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:MonitorTool:MonitorTool');

/**
 * U-03（2026-10-19）：`monitor` 的**模型可见出参结构**（JSON Schema）。
 *
 * `metric` 恒存在；字段随指标类型分两类：
 * - `memory`：heap/RSS 字节与 MB 值；
 * - `cpu`：`usage.user` / `usage.system`。
 *
 * 2026-11-28（11-26 盘点 §7.11）：`disk` / `network` 在本构建**未实现**（原实现返回
 * `success=true` 只有一句 "not fully implemented" ⇒ 假成功）。声明面（入参 enum 与出参
 * schema）已摘除；直调旧取值仍会得到 `success=false` + `metric_unavailable`（见 `execute`）。
 */
const MONITOR_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    metric: {
      type: 'string',
      enum: ['memory', 'cpu'],
      description: '实际监控的指标类型',
    },
    heapTotal: { type: 'number', description: 'V8 堆总量（字节）' },
    heapUsed: { type: 'number', description: 'V8 已用堆（字节）' },
    external: { type: 'number', description: '外部内存（字节）' },
    rss: { type: 'number', description: '常驻内存集（字节）' },
    heapTotalMB: { type: 'number', description: 'V8 堆总量（MB）' },
    heapUsedMB: { type: 'number', description: 'V8 已用堆（MB）' },
    usage: {
      type: 'object',
      description: 'CPU 占用（cpu 分支）',
      properties: {
        user: { type: 'number', description: '用户态微秒数' },
        system: { type: 'number', description: '内核态微秒数' },
      },
      required: ['user', 'system'],
    },
  },
  required: ['metric'],
};

/**
 * Monitor工具类
 */
export class MonitorTool extends BaseTool {
  /**
   * 工具名称
   */
  name = TOOL_NAME_CONSTANTS.monitor;

  /**
   * 工具描述
   */
  description = '监控系统状态和性能';

  /** U-03（2026-10-19）：模型可见出参结构（按 metric 分支） */
  override outputJsonSchema = MONITOR_OUTPUT_JSON_SCHEMA;

  /**
   * 工具参数
   */
  params: ToolParam[] = [
    {
      name: 'metric',
      type: 'string',
      description:
        '要监控的指标类型（memory / cpu；disk / network 本构建未实现）',
      required: false,
      default: 'memory',
      enum: ['memory', 'cpu'],
    },
  ];

  /**
   * 执行工具
   * @param input 工具输入
   * @param context 工具使用上下文
   * @returns 工具执行结果
   */
  async execute(input: any, context: ToolUseContext): Promise<ToolResult> {
    try {
      const { metric = 'memory' } = input || {};

      let result: any = {};

      switch (metric) {
        case 'memory':
          result = this.getMemoryUsage();
          break;
        case 'cpu':
          result = this.getCPUUsage();
          break;
        case 'disk':
        case 'network':
          // 2026-11-28（11-26 盘点 §7.11）：未实现的指标**不再报成功**（原先只有一句
          // "not fully implemented" 且 `success=true` ⇒ 模型会把占位串当数据继续）。
          // 声明面已摘除；此处只为旧调用/直调保留可操作的诚实失败。
          return {
            failureKind: 'env_unavailable',
            success: false,
            error: `metric "${metric}" is not available in this build (only memory / cpu are implemented)`,
            metadata: { reason: 'metric_unavailable', metric },
          };
        default:
          return {
            failureKind: 'tool_error',
            success: false,
            error: 'Invalid metric type. Must be one of: memory, cpu.',
          };
      }

      return {
        success: true,
        data: {
          metric,
          ...result,
        },
      };
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Failed to monitor: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * 获取内存使用情况
   * @returns 内存使用情况
   */
  private getMemoryUsage(): any {
    const memoryUsage = process.memoryUsage();
    return {
      heapTotal: memoryUsage.heapTotal,
      heapUsed: memoryUsage.heapUsed,
      external: memoryUsage.external,
      rss: memoryUsage.rss,
      heapTotalMB: Math.round(memoryUsage.heapTotal / 1024 / 1024),
      heapUsedMB: Math.round(memoryUsage.heapUsed / 1024 / 1024),
    };
  }

  /**
   * 获取CPU使用情况
   * @returns CPU使用情况
   */
  private getCPUUsage(): any {
    // 简化实现，返回当前CPU使用率
    return {
      usage: process.cpuUsage(),
    };
  }
}
