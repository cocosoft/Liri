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
