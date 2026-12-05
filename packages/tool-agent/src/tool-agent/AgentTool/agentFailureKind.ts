// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 子代理未完成时的结构化归因（INV-EC-O2，2026-12-05）。
 *
 * 从 `AgentTool.ts` 拆出：该文件已接近 R04-001 的 2000 行上限；
 * 归因判据独立后既控行长，也让“中止类 vs 执行异常”的口径单一可测。
 */
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract';

export function resolveAgentFailureKind(
  terminationReason: string | undefined
): ToolFailureKind {
  return terminationReason === 'aborted' ||
    terminationReason === 'system_aborted'
    ? 'aborted'
    : 'tool_error';
}
