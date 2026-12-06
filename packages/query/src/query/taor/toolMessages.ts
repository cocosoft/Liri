/**
 * taor/toolMessages.ts — TAOR 工具结果消息构造（2026-12-01 抽取）
 *
 * 抽取动机：`TAORLoop.ts` 已顶 `R04-001` 2000 行上限；本次为修复"失败被记成功"
 * 需给 tool 消息带上 `metadata.isError/error/failureKind/toolName`。
 *
 * 关键：TAOR 的 tool 消息此前是**裸文本**（不带任何失败标记）⇒ `MessageToEventMigrator`
 * 只能按成功落盘（真机 `session_mx433mdt40288b9d5b`：bash 安全拦截 / 级联跳过均记
 * `isError:false`）。失败标记由本模块统一带上，持久化侧（`taorContext.persistMessage`）
 * 再交给 `createToolResultMessage` —— 与 ReAct 路径同一收口。
 */
import type { RawToolResult } from '../ReActLoop.js';

/**
 * TAOR 工具消息（结构形状，刻意不 import `@modules/ai` 的 `ChatMessage` ——
 * `packages/query` 不得新增对 app 的反向依赖；调用方按本形状窄断言即可）。
 */
export interface TaorToolChatMessage {
  role: 'tool';
  content: string;
  tool_call_id: string;
  metadata?: {
    /** 仅失败结果有；成功结果缺省（不得伪造失败） */
    isError?: true;
    error?: string;
    /** 2026-12-06：成功结果也带工具名 —— 事件层 `tool/result.toolName` 的回填依据 */
    toolName: string;
    failureKind?: string;
  };
}

/** 单条工具结果 → 回灌模型的 tool 消息（位置与 `calls` 对齐由调用方保证） */
export function buildTaorToolMessage(
  toolCallId: string,
  toolName: string,
  r: RawToolResult | undefined
): TaorToolChatMessage {
  return {
    role: 'tool',
    content: r
      ? JSON.stringify(
          r.result ??
            r.error ?? {
              _toolError: 'empty_result',
              hint: '工具未返回有效结果，请告知用户遇到了什么问题',
            }
        )
      : JSON.stringify({
          _toolError: 'no_result',
          hint: '工具调用失败，未获取到任何结果，请告知用户',
        }),
    tool_call_id: toolCallId,
    // 2026-12-06：**无条件**携带 toolName（此前只在失败时带 metadata ⇒ 成功结果的
    // `tool/result` 事件缺工具名，诊断/前端回连只能显示 unknown）。
    metadata: {
      toolName,
      ...(r?.error
        ? {
            isError: true as const,
            error: String(r.error),
            ...(r.failureKind ? { failureKind: r.failureKind } : {}),
          }
        : {}),
    },
  };
}
