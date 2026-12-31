/**
 * 工具结果消息构造实现（P2 切片 47 / issue #1802 自 MessageService.ts 抽出）
 */
import type { Message, ContentBlock } from '@modules/session/types/message';
import {
  MessageRole,
  ContentBlockType,
  MessageStatus,
  createMessage,
} from '@modules/session/types/message';
import type { ToolResult } from '@modules/session/types/tool';
import { runRegisteredOutputGuards } from '@openliri/infra/security/outputGuardRegistry';
import { redactSecretsFully } from '@openliri/infra/security/scanner/secret';
import { getLogger } from '@openliri/infra/monitoring';
import {
  resolveToolResultStatusMarker,
  withToolResultStatusMarker,
  normalizeToolResultImages,
  type ToolResultStatusMarker,
} from '@openliri/infra/utils/toolContract';
import {
  EMPTY_SUCCESS_TOOL_RESULT_TEXT,
  classifyToolResult,
  toolResultPayloadText,
  type ToolResultTristate,
} from './toolResultContract';
import { buildRecoveryAction, classifyToolFailure } from './toolFailureText';

const logger = getLogger('chat:messageService');

/**
 * P1-C（2026-12-06）：工具结果状态标记的**唯一判据**（从 `createToolResultMessage` 外移，
 * 避免把该方法的圈复杂度推过 40 的棘轮）。
 *
 * 审批挂起不是终态 ⇒ 返回 `null`（不加标记，避免被误读为已完成）。
 */
/**
 * T-11 Phase B1（2026-12-18）：工具结果图片引用落盘元数据。
 *
 * 只写引用（受管路径 + 元信息），**不写 base64**；不支持图片的路由在请求构建层剥离回落文本。
 */
function buildToolResultImagesMetadata(
  toolResult: ToolResult
): Record<string, unknown> {
  const images = normalizeToolResultImages(toolResult.images);
  return images ? { toolResultImages: images } : {};
}

function resolveMarkerForToolResult(
  toolResult: ToolResult,
  hasError: boolean,
  tristate: ToolResultTristate
): ToolResultStatusMarker | null {
  if (tristate === 'pending-approval') return null;
  return resolveToolResultStatusMarker({
    isError: hasError,
    ...(toolResult.failureKind ? { failureKind: toolResult.failureKind } : {}),
    isEmpty: tristate === 'empty-success',
    noMatch:
      toolResult.metadata?.['searchNoMatch'] === true ||
      toolResult.metadata?.['listingNoMatch'] === true,
    notFound: toolResult.metadata?.['pathNotFound'] === true,
  });
}

export function createToolResultMessageImpl(
  toolResult: ToolResult,
  options?: {
    sessionId?: string;
    metadata?: Record<string, unknown>;
  }
): Message {
  // 把 error 显式注入 content，确保 LLM 看到工具失败原因
  // （避免 LLM 把"空 result"误判为成功，默默切换方案）
  // 2026-11-24（会话 `session_mwurduuh1b0b38db30`）：**字符串直通**（与模型请求侧
  // `toToolResultRawText` 同一实现）。原 `JSON.stringify(result)` 会给纯文本再套引号、
  // 把 `\r\n` 转义成字面量 ⇒ 本函数是「落盘 + 回灌模型」的单一收口，一处修好三面（事件 /
  // 模型 / 前端卡片）同时生效；对象型结构化出参仍 JSON 化。
  let resultJson = toolResultPayloadText(toolResult.result);
  // G-8（2026-10-18）：**工具回传**输出护栏接入点（评审门禁 §2-#1①）。
  // 本函数是工具结果「落盘 + 回灌模型」的单一收口（ReAct 串行/并发路径、
  // ChatManager 非循环路径均经此）⇒ 打码后文本同时进入 events.jsonl 与后续
  // 模型上下文（所见即所存，§1.6）。`OUTPUT_GUARD=false` 默认 ⇒ 空注册 ⇒
  // `runRegisteredOutputGuards` 返回 null ⇒ 零行为变更。
  // 残留（如实）：toolResultRegistry / 循环检测仍持原始结果（回滚基线与重复
  // 判定需要原口径），其不回灌模型；调用方日志 detail 走既有日志脱敏管线。
  const gatedResult = runRegisteredOutputGuards(resultJson ?? '');
  if (
    gatedResult &&
    (gatedResult.blocked || gatedResult.redactedBy.length > 0)
  ) {
    logger.warn('createToolResultMessage:output_guard_applied', {
      sessionId: options?.sessionId ?? toolResult.sessionId,
      toolCallId: toolResult.toolCallId,
      blocked: gatedResult.blocked,
      redactedBy: gatedResult.redactedBy,
      resultLen: (resultJson ?? '').length,
    });
    resultJson = gatedResult.text;
  }
  // 2026-12-01（真机 `session_mx433mdt40288b9d5b`）：**落盘前去敏**。
  // 工具结果（如 `file_read` 读凭据文件）此前原样进入 messages/events/transcript/FTS
  // （实证：同一 api_key 在 messages 出现 82 次、FTS 分片 4 次）。本函数既是「落盘」
  // 也是「回灌模型」的单一收口 ⇒ 在此做一次即可同时覆盖三面。
  // 只用**已知秘密形态表**（`redactSecretsFully`：sk- / ghp_ / AKIA / Bearer / 连接串），
  // 不做激进的长 hex/base64 截断，避免误伤代码/哈希类结果。
  const redactedPayload = redactSecretsFully(resultJson ?? '');
  const redactedError = toolResult.error
    ? redactSecretsFully(String(toolResult.error))
    : null;
  const errorText = redactedError?.hit ? redactedError.text : toolResult.error;
  if (redactedPayload.hit || redactedError?.hit) {
    logger.warn('createToolResultMessage:secret_redacted', {
      sessionId: options?.sessionId ?? toolResult.sessionId,
      toolCallId: toolResult.toolCallId,
      toolName: toolResult.toolName,
      payloadHit: redactedPayload.hit,
      errorHit: redactedError?.hit === true,
    });
    resultJson = redactedPayload.text;
  }
  // 2026-11-01：三态判定收敛到 `toolResultContract`（CS01 归一化）。
  // 此前只有「失败 / 其它」两态 ⇒ 成功但无输出时模型收到 `""` 或空，
  // 与「调用没生效」不可区分（`undefined` 甚至直接落成 `undefined`）。
  const tristate = classifyToolResult(toolResult);
  const isAborted = toolResult.failureKind === 'aborted';
  const hasError = tristate === 'error' && !isAborted;
  /**
   * FIX-7（2026-10-27）：**错误文本去重**。
   *
   * 真机实测（`session_mvq91mtme1e76c5808` 的 `events.jsonl`）：安全门拦截的
   * tool/result 里同一句失败文本出现两次 ——
   * `⚠️ 工具执行失败: X … --- "X"`（`error` 前缀一次、payload 又一次）。
   * 模型侧与导出都被放大成噪音（自检报告称"错误回显 3～10 倍"的主要来源）。
   * 处置：payload 与 error 语义相同（去引号/压空白后相等）⇒ 只保留前缀；
   * payload 与 error 不同（如带 stderr / 结构化详情）⇒ 维持原格式保留全文。
   */
  const payloadText = (() => {
    const raw = resultJson;
    if (raw === undefined || raw === 'null' || raw === 'undefined') return '';
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === 'string' ? parsed : raw;
    } catch {
      return raw;
    }
  })();
  // 2026-12-18（T-06 / D-10）：payload 可能带 `[FAILED:xxx]` 状态标记与外层引号
  // （`createToolResultMessage` 此前在真机把同一句错误重复回显两次），比较前先剥离。
  const normalizeForCompare = (s: string): string =>
    s
      .trim()
      .replace(/^\[(?:FAILED[^\]]*|OK|EMPTY)\]\s*/i, '')
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const payloadIsSameAsError =
    hasError &&
    payloadText.length > 0 &&
    normalizeForCompare(payloadText) === normalizeForCompare(String(errorText));

  // 2026-12-08：检查/测试类命令的非零退出是**有效结果**（tsc 报错 / 测试失败），
  // 不是工具故障。不加「工具执行失败」前缀，避免模型被误导重试
  //（真机 `session_mxene16h360a2fef4b`：`bun test` 失败被读成工具故障）。
  const expectedNonzeroExit =
    hasError && toolResult.failureKind === 'expected_nonzero_exit';
  // 2026-12-18（T-06 / D-10）：失败指引优先用工具提供的 metadata.hint；
  // 无 hint 时按 failureKind 给默认指引，不再无条件追加「不要默默切换为其他工具」
  //（真机 session_mxsmu6dgce2732a507：该句把模型唯一合理的换通道也堵死，被迫写 30+ 脚本自救）。
  const toolHint =
    typeof toolResult.metadata?.hint === 'string'
      ? toolResult.metadata.hint.trim()
      : '';
  const defaultGuidance = buildRecoveryAction(
    classifyToolFailure({
      failureKind: toolResult.failureKind,
      error: toolResult.error,
    }),
    {
      toolName: toolResult.toolName,
      errorText: typeof errorText === 'string' ? errorText : undefined,
    }
  ).message;
  const errorPrefix =
    hasError && !expectedNonzeroExit
      ? `⚠️ 工具执行失败: ${errorText}\n\n${toolHint || defaultGuidance}`
      : '';
  const expectedNonzeroFallback =
    typeof errorText === 'string' ? errorText.trim() : '';
  const abortText =
    typeof errorText === 'string' && errorText.trim().length > 0
      ? `工具执行已中止（外部取消，不是工具故障，无需重试）: ${errorText.trim()}`
      : '工具执行已中止（外部取消，不是工具故障，无需重试）';
  const baseValue = isAborted
    ? payloadText.trim().length > 0 && !payloadIsSameAsError
      ? `${abortText}\n\n---\n\n${resultJson}`
      : abortText
    : expectedNonzeroExit
      ? payloadText.trim().length > 0
        ? payloadText
        : expectedNonzeroFallback ||
          '命令以非零退出结束（检查/测试未通过），无额外输出。'
      : hasError
        ? payloadText.length === 0 || payloadIsSameAsError
          ? errorPrefix
          : `${errorPrefix}\n\n---\n\n${resultJson}`
        : tristate === 'empty-success'
          ? EMPTY_SUCCESS_TOOL_RESULT_TEXT
          : // 空串兜底：`toolResultPayloadText` 对 `undefined`（函数/symbol 等不可序列化值）
            // 仍返回 undefined；此时三态已判为 empty-success，正常不会走到这里
            (resultJson ?? '');
  // P1-C（2026-12-06）：首行状态标记 —— 模型一眼区分「事实结果 / 空输出 / 失败」。
  // 审批挂起不是终态（批准后会产出真正结果）⇒ 不加标记，避免被误读为已完成。
  const marker = resolveMarkerForToolResult(toolResult, hasError, tristate);
  const value = marker
    ? withToolResultStatusMarker(baseValue, marker)
    : baseValue;

  const content: ContentBlock[] = [
    {
      type: ContentBlockType.TOOL_RESULT,
      value,
      toolCallId: toolResult.toolCallId,
    },
  ];
  const imagesMetadata = buildToolResultImagesMetadata(toolResult);

  return createMessage({
    role: MessageRole.TOOL,
    content,
    toolCallId: toolResult.toolCallId,
    sessionId: options?.sessionId || toolResult.sessionId,
    // T-13-a（2026-10-17）：失败状态位**在构造处落定** —— 事件投影
    // （`MessageToEventMigrator.isToolError`）与误调用率口径都读这两个持久化标记，
    // 此前只有文案前缀 ⇒ `tool/result.isError` 恒 false（U-13 实测暴露）。
    // P2-3（2026-10-27）：失败**分类**同批落盘 —— 原仅活在内存 `ToolResultEntry` 里，
    // 重启后"为什么失败"无从判断（续跑短路 / 误调用率口径都要读）。
    ...(isAborted
      ? {
          // #2709：aborted 落 CANCELED，不写 FAILED/isError=true/error 状态，避免污染工具错误率
          status: MessageStatus.CANCELED,
          metadata: {
            ...(options?.metadata ?? {}),
            ...(toolResult.toolName ? { toolName: toolResult.toolName } : {}),
            isError: false,
            aborted: true,
            failureKind: 'aborted',
            toolResultState: 'aborted',
            ...(toolResult.error ? { error: String(toolResult.error) } : {}),
            ...imagesMetadata,
          },
        }
      : hasError
        ? {
            status: MessageStatus.FAILED,
            metadata: {
              ...(options?.metadata ?? {}),
              // F30（2026-11-22）：落工具名 ⇒ 持久化侧可按工具声明的结果上限
              ...(toolResult.toolName ? { toolName: toolResult.toolName } : {}),
              isError: true,
              // 2026-11-01：三态落盘为可审计标记（`error` / `success` / `empty-success`），
              // 让"空转"可被度量（统计 empty-success 占比），而不只是靠模型行为反推。
              toolResultState: tristate,
              ...(toolResult.failureKind
                ? { failureKind: toolResult.failureKind }
                : {}),
              ...imagesMetadata,
            },
          }
        : {
            metadata: {
              ...(options?.metadata ?? {}),
              ...(toolResult.toolName ? { toolName: toolResult.toolName } : {}),
              toolResultState: tristate,
              ...imagesMetadata,
              // 2026-12-01（§8）：**非失败形态的结构化归因也要落盘** ——
              // `not_found` 按 INV-EC-O2 不置 isError（事实性回答），此前只在 hasError
              // 分支写 failureKind ⇒ `MessageToEventMigrator` 读不到，事件层恒缺该分类
              // （实测全库 `"failureKind":"not_found"` 0 条）。
              ...(toolResult.failureKind
                ? { failureKind: toolResult.failureKind }
                : {}),
              // 2026-12-01：审批挂起落显式标记 —— 下游（统计/UI/续跑）据此跳过，
              // 不再把"等待审批"当已完成工具。
              ...(tristate === 'pending-approval'
                ? { pendingApproval: true }
                : {}),
            },
          }),
  });
}
