// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具审批「发卡前可执行性预检」注册表（Q1，2026-11-30）
 *
 * 为什么需要注册表：`chat/services/ToolExecutionService` 需要知道"这个调用批准后是否真的
 * 可执行"，但**不得直接 import 到工具的模块子目录**（R03-002 模块出口单一）。由工具在
 * 自身模块加载时注册预检，执行层按工具名查表 —— 与 `ToolRegistry` 的"注册-查询"同构。
 *
 * 契约：预检**纯函数、无副作用**；返回非 `null` ⇒ 调用方直接返回该拦截结果、**不发审批卡**。
 * 未注册 ⇒ 行为与既有完全一致（照旧发卡）。
 */

import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';

/** 预检结论（窄形状；调用方自行映射到自己的结果类型） */
export interface ApprovalPreviewBlock {
  message: string;
  /** 与工具契约同一失败分类枚举（`safety_blocked` / `permission_denied` …） */
  failureKind?: NonNullable<ToolResult['failureKind']>;
}

/** 预检实现：入参为工具参数；`null` = 可执行（可正常发卡） */
export type ApprovalPreviewFn = (
  args: Record<string, unknown>
) => ApprovalPreviewBlock | null;

const registry = new Map<string, ApprovalPreviewFn>();

/** 注册某工具的预检（同一工具重复注册以最后一次为准；工具模块加载时调用） */
export function registerApprovalPreview(
  toolName: string,
  fn: ApprovalPreviewFn
): void {
  registry.set(toolName, fn);
}

/** 查询某工具的预检（未注册 ⇒ `undefined`） */
export function getApprovalPreview(
  toolName: string
): ApprovalPreviewFn | undefined {
  return registry.get(toolName);
}

/** 清空注册表（**仅测试用**：用例间隔离） */
export function resetApprovalPreviews(): void {
  registry.clear();
}
