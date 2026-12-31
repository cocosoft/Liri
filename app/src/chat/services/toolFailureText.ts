// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具**失败文案**解析（2026-12-12，`INV-EC-O2`「失败如实」）。
 *
 * 从 `ToolExecutionService._executeInternal` 的「检查错误」段外移：原实现只看
 * `error` / `metadata.error`，而 `PlanTool` / `BroadcastTool` / `ChannelTool` 这类工具把
 * 失败文案写在 `output`、成功位放 `success`（`createToolResult(data, { success, output })`）
 * ⇒ 失败信封**没有 `error` 文本**，会话侧投影的 `error` 为空，`buildExecutedToolResultEntry()`
 * 继续按「无 `error` ⇒ `status:'success'`」判定 ⇒ 失败被记成成功（方案 §4 P3 附带发现）。
 *
 * 判据（唯一顺序，不做文本猜测）：
 *  ① `error`（工具契约的错误位）；
 *  ② `metadata.error`（执行层写入的错误位）；
 *  ③ `success === false` ⇒ 取 `output`（工具自述的失败文案）；`output` 也空时给出
 *     **如实原因**（失败必须有文案，不得静默当成功）；
 *  ④ 其余（成功 / 未声明成功位）⇒ `undefined`。
 *
 * 为什么独立成纯函数：`_executeInternal` 圈复杂度 130+，本段只读工具结果；
 * 抽成不依赖 `this` 的函数即可直接单测（见 `app/tests/chat/toolFailureText.test.ts`）。
 */

import {
  isToolFailureKind,
  type ToolFailureKind,
} from '@openliri/infra/utils/toolContract';

/** 统一失败类别（对既有 ToolFailureKind 的语义归并；落盘仍用原枚举） */
export type ToolFailureClass =
  | 'not_found'
  | 'aborted'
  | 'permission_denied'
  | 'sandbox_denied'
  | 'env_unavailable'
  | 'tool_error';

export type RecoveryNextStep =
  | 'retry'
  | 'change_tool'
  | 'request_approval'
  | 'ask_user'
  | 'converge';

export interface ToolFailureResultLike {
  failureKind?: unknown;
  error?: unknown;
  isError?: boolean;
  status?: string;
}

export interface RecoveryContext {
  toolName?: string;
  errorText?: string;
}

export interface RecoveryAction {
  failureClass: ToolFailureClass;
  nextStep: RecoveryNextStep;
  message: string;
}

/** 将工具结果折叠为统一失败类别（未知值保守归为 tool_error） */
export function classifyToolFailure(
  result: ToolFailureResultLike
): ToolFailureClass {
  const kind = typeof result.failureKind === 'string' ? result.failureKind : '';
  switch (kind) {
    case 'not_found':
      return 'not_found';
    case 'aborted':
      return 'aborted';
    case 'permission_denied':
    case 'workspace_escape':
    case 'workspace_escape_pending_approval':
      return 'permission_denied';
    case 'safety_blocked':
    case 'sandbox_write_denied':
    case 'sandbox_integrity_blocked':
      return 'sandbox_denied';
    case 'env_unavailable':
      return 'env_unavailable';
    default:
      return 'tool_error';
  }
}

/** 生成结构化恢复动作与可行动文案（禁止空泛“请调整方案”） */
export function buildRecoveryAction(
  failureClass: ToolFailureClass,
  context: RecoveryContext = {}
): RecoveryAction {
  const tool = context.toolName?.trim() || '该工具';
  switch (failureClass) {
    case 'not_found':
      return {
        failureClass,
        nextStep: 'change_tool',
        message: `${tool} 的目标不存在：请检查路径/参数是否正确后重试，或改用其他可定位目标的工具。`,
      };
    case 'aborted':
      return {
        failureClass,
        nextStep: 'converge',
        message: `${tool} 执行被中止（非工具失败）；请基于已掌握信息给出阶段性结论，不要重复已中止的操作。`,
      };
    case 'permission_denied':
      return {
        failureClass,
        nextStep: 'request_approval',
        message: `${tool} 需要用户批准或权限放行；请在审批入口确认授权后重试，未获批准前不要假设操作已执行。`,
      };
    case 'sandbox_denied':
      return {
        failureClass,
        nextStep: 'change_tool',
        message: `${tool} 被沙箱或安全策略拦截；请改用沙箱允许的工作区路径/安全命令，或说明需要用户调整沙箱策略后再试。`,
      };
    case 'env_unavailable':
      return {
        failureClass,
        nextStep: 'ask_user',
        message: `${tool} 依赖的运行环境/组件不可用；请先安装或配置所需环境，或告知用户当前阻塞点。`,
      };
    default:
      return {
        failureClass,
        nextStep: 'retry',
        message: `${tool} 执行失败：请基于此错误调整后续方案，检查参数与前置条件后重试；连续失败时改用其他工具或方式。`,
      };
  }
}

/** 落盘 failureKind 校验：只接受既有 ToolFailureKind 枚举；非法值按是否有错误降级 */
export function resolvePersistedFailureKind(
  failureKind: unknown,
  hasError: boolean
): ToolFailureKind | undefined {
  if (isToolFailureKind(failureKind)) return failureKind;
  return hasError ? 'tool_error' : undefined;
}

/** 失败文案的读取面（工具契约信封 `ToolResult` 的子集） */
export interface ToolFailureTextSource {
  error?: unknown;
  metadata?: { error?: unknown };
  /** 工具契约的成功位：`false` = 失败（缺省 = 未声明，按非失败处理） */
  success?: boolean;
  /** 人类可读摘要；部分工具把失败文案写在这里而非 `error` */
  output?: unknown;
}

/** 非空文本：字符串原样；对象按 JSON 文本（与搬出前 `JSON.stringify` 同口径） */
function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (value === undefined || value === null) return undefined;
  const text = JSON.stringify(value);
  return text === undefined || text === 'null' ? undefined : text;
}

/**
 * 解析一次工具执行的失败文案；`undefined` = 不是失败。
 *
 * 失败与成功的**唯一判据**仍是「有没有失败文案」（`buildExecutedToolResultEntry()` 同口径），
 * 本函数只负责把「工具契约里所有可能的失败表达」归一成那一份文案。
 */
export function resolveToolFailureText(
  toolName: string,
  result: ToolFailureTextSource
): string | undefined {
  const declared = asText(result.error) ?? asText(result.metadata?.error);
  if (declared !== undefined) return declared;
  if (result.success !== false) return undefined;
  return (
    asText(result.output) ?? `工具「${toolName}」执行失败（工具未提供错误信息）`
  );
}
