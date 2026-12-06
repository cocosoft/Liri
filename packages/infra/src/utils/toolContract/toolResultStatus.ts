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
  | `[FAILED:${string}]`;

/** 已带标记的正文（含历史去重结果）不再重复加前缀（幂等） */
const EXISTING_MARKER_RE =
  /^\[(?:OK|EMPTY|NO_MATCH|NOT_FOUND|FAILED:[A-Za-z0-9_]+|未重复执行)\]/;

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
  if (input.isError) {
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
