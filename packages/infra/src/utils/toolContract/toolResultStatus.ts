// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具结果状态标记（P1-C，2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 真机痛点：模型收到「检索无匹配」「成功但无输出」「目标不存在」时，正文语义接近失败，
 * 只能靠整段文案自行判断，于是反复重试或更换参数。本模块给**模型可见**的工具结果加
 * **首行结构化标记**，把"这是事实结果 / 这是失败"变成可一眼识别的契约：
 *
 *   `[OK]` / `[EMPTY]` / `[NO_MATCH]` / `[NOT_FOUND]` / `[FAILED:<kind>]`
 *
 * 只做**展示层标记**，不改 `isError` / `failureKind` 判定（INV-EC-O2 的事实源仍是工具结果本身）。
 * 纯函数、零依赖，供 chat（`createToolResultMessage`）与 query（`buildTaorToolMessage`）共用。
 */

/** 工具结果首行状态标记 */
export type ToolResultStatusMarker =
  | '[OK]'
  | '[EMPTY]'
  | '[NO_MATCH]'
  | '[NOT_FOUND]'
  // 2026-12-08：检查/测试类命令的非零退出是**有效结果**（tsc 报错 / 测试失败），
  // 不是工具故障；用独立标记避免模型读成 [FAILED] 后重试（真机 session_mxene16…）。
  | '[EXIT_NONZERO]'
  // #2709：外部取消/级联中止不是工具故障，使用中性标记避免模型误判重试
  | '[ABORTED]'
  | `[FAILED:${string}]`;

/** 已带标记的正文（含历史去重结果）不再重复加前缀（幂等） */
const EXISTING_MARKER_RE =
  /^\[(?:OK|EMPTY|NO_MATCH|NOT_FOUND|EXIT_NONZERO|ABORTED|FAILED:[A-Za-z0-9_]+|未重复执行)\]/;

/**
 * 解析状态标记（优先级：失败 > 目标不存在 > 无匹配 > 空输出 > 正常）。
 *
 * @param input.isError 工具结果是否失败（`error` 非空）
 * @param input.failureKind 结构化失败分类；失败时缺省按 `tool_error`
 * @param input.isEmpty 成功但无输出（三态契约的 `empty-success`）
 * @param input.noMatch 检索/列举无匹配（事实结果，不是失败）
 * @param input.notFound 目标不存在（事实结果，不是失败）
 */
export function resolveToolResultStatusMarker(input: {
  isError?: boolean;
  failureKind?: string;
  isEmpty?: boolean;
  noMatch?: boolean;
  notFound?: boolean;
}): ToolResultStatusMarker {
  // #2709：aborted / 级联中止优先归为中性状态，不因 error 字段存在写成 [FAILED:aborted]
  if (input.failureKind === 'aborted') return '[ABORTED]';
  if (input.isError) {
    // 非零退出但命令本身执行成功（测试未通过 / 类型检查有错）⇒ 事实结果标记，
    // 不写 [FAILED]，避免模型把它当工具故障而重试。
    if (input.failureKind === 'expected_nonzero_exit') return '[EXIT_NONZERO]';
    return `[FAILED:${input.failureKind || 'tool_error'}]`;
  }
  if (input.notFound || input.failureKind === 'not_found') return '[NOT_FOUND]';
  if (input.noMatch) return '[NO_MATCH]';
  if (input.isEmpty) return '[EMPTY]';
  return '[OK]';
}

/**
 * 把标记放在正文首行（幂等：已带标记 / `[未重复执行]` 的正文原样返回）。
 */
export function withToolResultStatusMarker(
  content: string,
  marker: ToolResultStatusMarker
): string {
  if (EXISTING_MARKER_RE.test(content.trimStart())) return content;
  return `${marker}\n${content}`;
}
