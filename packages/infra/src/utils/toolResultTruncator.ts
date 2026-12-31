/**
 * 工具结果截断与长度上限单一事实源（infra 工具包复用）。
 *
 * 保留头尾各 50%，中间插入截断标记；`truncateToolResult` 默认上限 30KB。
 * `TOOL_RESULT_MAX_LENGTH` 同时服务请求侧截断口径与 token 估算口径，避免两侧漂移。
 */

export const MAX_TOOL_RESULT_CHARS = 30_000;

/**
 * 工具结果长度上限（**单一事实源**）。
 *
 * 2026-10-02（戊 / D-234）：原定义在 `chat/services/ChatHelper.ts`。抽出到 `utils/`（infra）的原因：
 * 1. **请求侧**（`truncateToolResult`，即发给模型的内容）与**估算侧**（`ai/tokenizer/TokenEstimator`
 *    的 token 估算口径）必须使用**同一个上限**，否则估算输入 ≠ 请求输入（实测导致成本放大 70s、
 *    水位虚高至 7559%）；
 * 2. 若估算侧直接 import `chat`，会与既有的 `chat → ai`（`ChatHelper.ts:25`）**构成环** —— 放 infra
 *    层可被双方安全共用（app 层可依赖 infra）。
 *
 * ⚠️ 变更此值会同时影响「发给模型的截断程度」与「token 估算口径」，请一并评估。
 */
export const TOOL_RESULT_MAX_LENGTH = 8000;

/** 通用头尾截断：保留头尾各 50%，中间插入截断标记。 */
export function truncateToolResultHeadTail(
  result: string,
  maxChars: number = MAX_TOOL_RESULT_CHARS
): string {
  if (result.length <= maxChars) return result;

  const half = Math.floor(maxChars / 2);
  return (
    result.slice(0, half) +
    `\n\n[... ${result.length - maxChars} 字符已截断 ...]\n\n` +
    result.slice(-half)
  );
}

export function truncateToolResult(result: string): string {
  return truncateToolResultHeadTail(result, MAX_TOOL_RESULT_CHARS);
}
