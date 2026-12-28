/**
 * 工具失败稳定错误码（#1617，2026-12-28）
 *
 * 与 `ToolFailureKind`（语义大类，见 ToolResult.ts）互补：`metadata.errorCode` 提供
 * 可分类的细粒度稳定码，供模型纠错与监控聚合；禁止调用方匹配 error 文案（CS02）。
 */
export const TOOL_ERROR_CODES = {
  /** 入参不符合 ToolParam 声明 / 工具自定义校验失败 */
  INPUT_INVALID: 'TOOL_INPUT_INVALID',
  /** 出参不符合 tool.outputSchema 声明 */
  OUTPUT_SCHEMA_INVALID: 'TOOL_OUTPUT_SCHEMA_INVALID',
} as const;

export type ToolErrorCode =
  (typeof TOOL_ERROR_CODES)[keyof typeof TOOL_ERROR_CODES];
