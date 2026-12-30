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
import {
  normalizeToolResultImages,
  resolveToolResultStatusMarker,
  withToolResultStatusMarker,
} from '@openliri/infra/utils/toolContract';
import type { ToolResultImage } from '@openliri/infra/utils/toolContract';

/**
 * TAOR 工具消息（结构形状，刻意不 import `@modules/ai` 的 `ChatMessage` ——
 * `packages/query` 不得新增对 app 的反向依赖；调用方按本形状窄断言即可）。
 */
export interface TaorToolChatMessage {
  role: 'tool';
  content: string;
  tool_call_id: string;
  /** T-11 Phase B1：工具结果图片引用（请求构建层能力门决定是否转图片块） */
  toolResultImages?: ToolResultImage[];
  metadata?: {
    /** 仅失败结果有；成功结果缺省（不得伪造失败） */
    isError?: true;
    error?: string;
    /** 2026-12-06：成功结果也带工具名 —— 事件层 `tool/result.toolName` 的回填依据 */
    toolName: string;
    failureKind?: string;
    /** P1-C（2026-12-06）：工具结果结构化标记（deduped / searchNoMatch / pathNotFound 等） */
    [key: string]: unknown;
  };
}

/** 单条工具结果 → 回灌模型的 tool 消息（位置与 `calls` 对齐由调用方保证） */
export function buildTaorToolMessage(
  toolCallId: string,
  toolName: string,
  r: RawToolResult | undefined
): TaorToolChatMessage {
  const rawContent = r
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
      });
  // P1-C（2026-12-06）：首行状态标记 —— 模型据此区分"事实结果/空输出/失败"，
  // 不再把「检索无匹配」「成功但无输出」当作失败重试。
  const meta = r?.metadata ?? {};
  const isAborted = r?.failureKind === 'aborted';
  const marker = resolveToolResultStatusMarker({
    isError: isAborted ? false : !r || !!r.error,
    ...(r?.failureKind ? { failureKind: r.failureKind } : {}),
    isEmpty: !!r && !r.error && (r.result === null || r.result === undefined),
    noMatch: meta['searchNoMatch'] === true || meta['listingNoMatch'] === true,
    notFound: meta['pathNotFound'] === true,
  });
  // `[未重复执行]` 本身已是首行标记（去重短路结果），不再叠加 `[OK]`；
  // 字符串正文直通，保证该标记确实位于首行（否则会先出现 JSON 引号）。
  const content =
    meta['deduped'] === true
      ? typeof r?.result === 'string'
        ? r.result
        : rawContent
      : withToolResultStatusMarker(rawContent, marker);
  const images = normalizeToolResultImages(r?.images);
  return {
    role: 'tool',
    content,
    tool_call_id: toolCallId,
    ...(images ? { toolResultImages: images } : {}),
    // 2026-12-06：**无条件**携带 toolName（此前只在失败时带 metadata ⇒ 成功结果的
    // `tool/result` 事件缺工具名，诊断/前端回连只能显示 unknown）。
    metadata: {
      toolName,
      // P1-C：结构化标记原样落盘（如 `deduped: true`）
      ...(r?.metadata ?? {}),
      // T-11 Phase B1：持久化图片引用（不塞 TOOL_RESULT.value）
      ...(images ? { toolResultImages: images } : {}),
      // #2709：aborted 是外部中止，不是工具错误；不写 isError:true，单独标记 aborted
      ...(r?.failureKind === 'aborted'
        ? {
            aborted: true as const,
            failureKind: 'aborted',
            ...(r?.error ? { error: String(r.error) } : {}),
          }
        : r?.error
          ? {
              isError: true as const,
              error: String(r.error),
              ...(r.failureKind ? { failureKind: r.failureKind } : {}),
            }
          : {}),
    },
  };
}
