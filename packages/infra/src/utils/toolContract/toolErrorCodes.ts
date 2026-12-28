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
  /** 工具不存在 / 未注册 */
  NOT_FOUND: 'TOOL_NOT_FOUND',
  /** 权限规则 / Plan Mode 等硬拒绝 */
  PERMISSION_DENIED: 'TOOL_PERMISSION_DENIED',
  /** 需要人工审批（尚未批准） */
  APPROVAL_REQUIRED: 'TOOL_APPROVAL_REQUIRED',
  /** 执行超时 */
  TIMEOUT: 'TOOL_TIMEOUT',
  /** 执行被中止（abort signal） */
  ABORTED: 'TOOL_ABORTED',
} as const;

export type ToolErrorCode =
  (typeof TOOL_ERROR_CODES)[keyof typeof TOOL_ERROR_CODES];
