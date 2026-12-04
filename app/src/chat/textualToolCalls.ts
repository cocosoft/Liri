/**
 * 文本工具调用还原（2026-12-04）
 *
 * 真机 `session_mx750bpp9ba2bf2918`：deepseek-v4-flash 把工具调用写进正文 ——
 *   `<｜｜DSML｜｜ invoke name="glob"> … </｜｜DSML｜｜ invoke>`
 * 流式 ReAct 路径此前**不做** `parserRegistry.parseFallback`（仅 TAORLoop 做），
 * 于是该轮零工具执行、用户只收到一次正文（"只回复一次"）。
 *
 * 本函数只做**纯解析**：可解析 ⇒ 返回「去掉工具块的正文 + 真实 tool_calls」；
 * 解析不出 ⇒ 返回 null，交回既有 `malformed` 续接兜底（不在此臆造调用）。
 */
import { parserRegistry } from '@modules/ai';
import type { ParsedToolCall } from '@modules/ai';

import { stripOrphanToolTags } from './services/context/thinkTags';

export interface TextualToolCallRecovery {
  /** 去掉工具调用块后的可见正文 */
  content: string;
  toolCalls: ParsedToolCall[];
}

/** 解析器产出的 `arguments` 是 JSON 字符串；`ChatResponse` 契约要求对象 */
function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function recoverTextualToolCalls(
  content: string
): TextualToolCallRecovery | null {
  if (!content.trim()) return null;
  const parsed = parserRegistry.parseFallback(content);
  if (!parsed.toolCalls?.length) return null;
  return {
    // 解析只剥离 invoke/parameter 块；DSML 外层标记由统一清理函数兜底移除
    content: stripOrphanToolTags(parsed.content ?? ''),
    toolCalls: parsed.toolCalls.map((tc) => ({
      id: tc.id,
      name: tc.name,
      arguments: parseArguments(tc.arguments),
    })),
  };
}
