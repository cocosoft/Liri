// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * modelCompactionRequest —— 模型主动压缩请求的进程内登记表（P0-2，2026-12-28 / issue #1817）
 *
 * 职责单一：工具 `context_compact` 只**登记**一次请求；真正执行在工具批次收口后、
 * 下一轮 `reason` 前的 `beforeReasoning`（与既有自动压缩同一收口点）——避免工具执行
 * 中途改写消息数组破坏 `tool_call ↔ tool_result` 配对。
 *
 * 边界：
 * - 仅进程内内存（按 sessionId 隔离；不落盘、不跨进程）；消费即弹出（`take`）；
 * - 请求超过 TTL 未消费则视为过期（不执行旧摘要压缩当前上下文）；
 * - 输入体量上限在登记入口强制（非法输入抛/由调用方先校验）。
 */

/** 模型提交的交接摘要最大字符数（≈ 4k tokens 量级，远高于普通摘要、低于上下文窗口） */
export const MODEL_COMPACTION_SUMMARY_MAX_CHARS = 12_000;

/** 可选关注点提示最大字符数 */
export const MODEL_COMPACTION_FOCUS_MAX_CHARS = 500;

/** 未消费请求的存活时间（ms）：过期丢弃，避免旧摘要误压新上下文 */
export const MODEL_COMPACTION_REQUEST_TTL_MS = 10 * 60_000;

export interface ModelCompactionRequest {
  /** 模型作者的结构化交接摘要（缺省 ⇒ 压缩时由系统生成摘要） */
  summary?: string;
  /** 可选关注点（系统生成摘要时追加到摘要指令） */
  focus?: string;
  /** 登记时间（ms） */
  createdAt: number;
}

const requests = new Map<string, ModelCompactionRequest>();

export interface RegisterModelCompactionInput {
  summary?: string;
  focus?: string;
}

/** 登记一次模型请求压缩（同会话后写覆盖先写） */
export function registerModelCompactionRequest(
  sessionId: string,
  input: RegisterModelCompactionInput
): ModelCompactionRequest {
  const summary = input.summary?.trim();
  const focus = input.focus?.trim();
  const request: ModelCompactionRequest = {
    ...(summary ? { summary } : {}),
    ...(focus ? { focus } : {}),
    createdAt: Date.now(),
  };
  requests.set(sessionId, request);
  return request;
}

/**
 * 取出并消费一次请求（无请求 / 已过期 ⇒ `undefined`）。
 *
 * 消费即弹出：避免一次登记被多次执行；过期请求丢弃（不压缩旧摘要）。
 */
export function takeModelCompactionRequest(
  sessionId: string,
  now: number = Date.now()
): ModelCompactionRequest | undefined {
  const request = requests.get(sessionId);
  if (!request) return undefined;
  requests.delete(sessionId);
  if (now - request.createdAt > MODEL_COMPACTION_REQUEST_TTL_MS)
    return undefined;
  return request;
}

/** 查看但不消费（诊断/测试用） */
export function peekModelCompactionRequest(
  sessionId: string
): ModelCompactionRequest | undefined {
  return requests.get(sessionId);
}

/** 清理某会话的未消费请求（会话删除 / 显式重置） */
export function clearModelCompactionRequest(sessionId: string): void {
  requests.delete(sessionId);
}

/** 测试用：清空全部 */
export function clearAllModelCompactionRequestsForTest(): void {
  requests.clear();
}
