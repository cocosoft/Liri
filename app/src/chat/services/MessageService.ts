/**
 * 消息服务
 * 负责消息的创建、处理、规范化和排序
 */
import type {
  Message,
  ContentBlock,
  NormalizedMessage,
  CreateMessageParams,
  MessageCategory,
  MessageAttachment,
} from '@modules/session/types/message';
import {
  MessageRole,
  ContentBlockType,
  MessageStatus,
  MessagePriority,
  createMessage,
  normalizeMessage,
  reorderMessages,
} from '@modules/session/types/message';
import type { ToolUse, ToolResult } from '@modules/session/types/tool';
import { runRegisteredOutputGuards } from '@openliri/infra/security/outputGuardRegistry';
import { redactSecretsFully } from '@openliri/infra/security/scanner/secret';
import { getLogger } from '@openliri/infra/monitoring';
// 2026-12-06（P1-C）：工具结果首行状态标记（OK / EMPTY / NO_MATCH / NOT_FOUND / FAILED:kind）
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

/**
 * 消息路由目标
 */
export type MessageRouteTarget =
  | 'user'
  | 'assistant'
  | 'system'
  | 'tool'
  | 'external'
  | 'broadcast';

/**
 * 消息路由信息
 */
export interface MessageRouteInfo {
  target: MessageRouteTarget;
  targetId?: string;
  priority: MessagePriority;
  timestamp: number;
  deliveryAttempts: number;
  delivered: boolean;
  deliveredAt?: number;
}

/**
 * 增强消息接口
 */
export interface EnhancedMessage extends Message {
  status?: MessageStatus;
  priority?: MessagePriority;
  category?: MessageCategory;
  attachments?: MessageAttachment[];
  routeInfo?: MessageRouteInfo;
  processingTime?: number;
  errorDetails?: Record<string, unknown>;
  relatedMessageId?: string;
}

/**
 * 消息服务接口
 */
export interface MessageService {
  /**
   * 创建用户消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createUserMessage(
    content: string,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 创建助手消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createAssistantMessage(
    content: string | ContentBlock[],
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
      /** P0 根治（2026-08-14）：自定义消息 ID（前端 assistantId 透传复用） */
      id?: string;
    }
  ): Message;

  /**
   * 创建工具使用消息
   * @param toolUse 工具使用
   * @param options 选项
   * @returns 消息对象
   */
  createToolUseMessage(
    toolUse: ToolUse,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 创建工具结果消息
   * @param toolResult 工具结果
   * @param options 选项
   * @returns 消息对象
   */
  createToolResultMessage(
    toolResult: ToolResult,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 创建系统消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createSystemMessage(
    content: string,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message;

  /**
   * 规范化消息
   * @param message 消息对象
   * @returns 规范化的消息对象
   */
  normalizeMessage(message: Message): NormalizedMessage;

  /**
   * 规范化消息列表
   * @param messages 消息列表
   * @returns 规范化的消息列表
   */
  normalizeMessages(messages: Message[]): NormalizedMessage[];

  /**
   * 重新排序消息
   * @param messages 消息列表
   * @returns 排序后的消息列表
   */
  reorderMessages(messages: Message[]): Message[];

  /**
   * 合并消息
   * @param messages 消息列表
   * @returns 合并后的消息列表
   */
  mergeMessages(messages: Message[]): Message[];

  /**
   * 过滤消息
   * @param messages 消息列表
   * @param filter 过滤条件
   * @returns 过滤后的消息列表
   */
  filterMessages(
    messages: Message[],
    filter: (message: Message) => boolean
  ): Message[];

  /**
   * 搜索消息
   * @param messages 消息列表
   * @param query 搜索查询
   * @returns 搜索结果
   */
  searchMessages(messages: Message[], query: string): Message[];

  /**
   * 计算消息长度
   * @param message 消息对象
   * @returns 消息长度
   */
  calculateMessageLength(message: Message): number;

  /**
   * 计算消息列表长度
   * @param messages 消息列表
   * @returns 消息列表长度
   */
  calculateMessagesLength(messages: Message[]): number;

  /**
   * 提取消息内容
   * @param message 消息对象
   * @returns 提取的内容
   */
  extractMessageContent(message: Message): string;

  /**
   * 验证消息
   * @param message 消息对象
   * @returns 验证结果
   */
  validateMessage(message: Message): boolean;

  /**
   * 验证消息列表
   * @param messages 消息列表
   * @returns 验证结果
   */
  validateMessages(messages: Message[]): boolean;

  /**
   * 创建增强消息
   * @param role 消息角色
   * @param content 消息内容
   * @param options 选项
   * @returns 增强消息对象
   */
  createEnhancedMessage(
    role: MessageRole,
    content: string | ContentBlock[],
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
      status?: MessageStatus;
      priority?: MessagePriority;
      category?: MessageCategory;
      attachments?: MessageAttachment[];
      routeInfo?: MessageRouteInfo;
      processingTime?: number;
      errorDetails?: Record<string, unknown>;
      relatedMessageId?: string;
      toolUse?: ToolUse;
      toolResult?: ToolResult;
    }
  ): EnhancedMessage;

  /**
   * 验证增强消息
   * @param message 增强消息对象
   * @returns 验证结果
   */
  validateEnhancedMessage(message: EnhancedMessage): boolean;

  /**
   * 分类消息
   * @param content 消息内容
   * @param role 消息角色
   * @returns 消息分类
   */
  categorizeMessage(
    content: string | ContentBlock[],
    role: MessageRole
  ): MessageCategory;

  /**
   * 格式化消息
   * @param message 消息对象
   * @returns 格式化的消息字符串
   */
  formatMessage(message: Message): string;

  /**
   * 序列化消息
   * @param message 消息对象
   * @returns 序列化的消息字符串
   */
  serializeMessage(message: Message): string;

  /**
   * 反序列化消息
   * @param data 序列化的消息字符串
   * @returns 消息对象
   */
  deserializeMessage(data: string): Message;

  /**
   * 计算消息优先级
   * @param content 消息内容
   * @param role 消息角色
   * @returns 消息优先级
   */
  calculatePriority(
    content: string | ContentBlock[],
    role: MessageRole
  ): MessagePriority;

  /**
   * 添加消息附件
   * @param message 增强消息对象
   * @param attachment 附件
   * @returns 更新后的增强消息对象
   */
  addAttachment(
    message: EnhancedMessage,
    attachment: MessageAttachment
  ): EnhancedMessage;

  /**
   * 移除消息附件
   * @param message 增强消息对象
   * @param attachmentId 附件ID
   * @returns 更新后的增强消息对象
   */
  removeAttachment(
    message: EnhancedMessage,
    attachmentId: string
  ): EnhancedMessage;

  /**
   * 更新消息状态
   * @param message 增强消息对象
   * @param status 消息状态
   * @param errorDetails 错误详情
   * @returns 更新后的增强消息对象
   */
  updateMessageStatus(
    message: EnhancedMessage,
    status: MessageStatus,
    errorDetails?: Record<string, unknown>
  ): EnhancedMessage;

  /**
   * 路由消息
   * @param message 增强消息对象
   * @param target 路由目标
   * @param targetId 目标ID
   * @returns 更新后的增强消息对象
   */
  routeMessage(
    message: EnhancedMessage,
    target: MessageRouteTarget,
    targetId?: string
  ): EnhancedMessage;

  /**
   * 统计消息
   * @param messages 消息列表
   * @param criteria 统计条件
   * @returns 统计结果
   */
  countMessages(
    messages: Message[],
    criteria?: (message: Message) => boolean
  ): number;

  /**
   * 批量创建消息
   * @param messages 消息创建参数列表
   * @returns 消息对象列表
   */
  batchCreateMessages(
    messages: Array<Omit<Message, 'id' | 'createdAt' | 'updatedAt'>>
  ): Message[];

  /**
   * 批量更新消息
   * @param messages 消息对象列表
   * @returns 更新后的消息对象列表
   */
  batchUpdateMessages(messages: Message[]): Message[];

  /**
   * 批量删除消息
   * @param messageIds 消息ID列表
   * @returns 删除结果
   */
  batchDeleteMessages(messageIds: string[]): boolean;
}

/**
 * 消息服务实现
 */
export class MessageServiceImpl implements MessageService {
  /**
   * 创建用户消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createUserMessage(
    content: string,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message {
    return createMessage({
      role: MessageRole.USER,
      content,
      sessionId: options?.sessionId,
      metadata: options?.metadata,
    });
  }

  /**
   * 创建助手消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createAssistantMessage(
    content: string | ContentBlock[],
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
      /** P0 根治（2026-08-14）：自定义消息 ID（前端 assistantId 透传复用） */
      id?: string;
    }
  ): Message {
    return createMessage({
      role: MessageRole.ASSISTANT,
      content,
      sessionId: options?.sessionId,
      metadata: options?.metadata,
      id: options?.id,
    });
  }

  /**
   * 创建工具使用消息
   * @param toolUse 工具使用
   * @param options 选项
   * @returns 消息对象
   */
  createToolUseMessage(
    toolUse: ToolUse,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message {
    const content: ContentBlock[] = [
      {
        type: ContentBlockType.TOOL_CALL,
        value: JSON.stringify(toolUse.arguments),
        toolCallId: toolUse.id,
        toolName: toolUse.function,
        toolArgs: toolUse.arguments,
      },
    ];

    return createMessage({
      role: MessageRole.ASSISTANT,
      content,
      sessionId: options?.sessionId || toolUse.sessionId,
      metadata: options?.metadata,
    });
  }

  /**
   * 创建工具结果消息
   * @param toolResult 工具结果
   * @param options 选项
   * @returns 消息对象
   */
  createToolResultMessage(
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
    const errorText = redactedError?.hit
      ? redactedError.text
      : toolResult.error;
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
    const hasError = tristate === 'error';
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
      normalizeForCompare(payloadText) ===
        normalizeForCompare(String(errorText));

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
    const defaultGuidance = (() => {
      switch (toolResult.failureKind) {
        case 'not_found':
          return '请检查路径/参数是否正确后重试。';
        case 'safety_blocked':
          return '该操作被安全门阻止；请改用被允许的替代方式，或向用户说明原因。';
        case 'sandbox_write_denied':
          return '写入越界被沙箱拒绝；请把产物改写到工作目录或允许的临时/输出目录后重试。';
        case 'env_unavailable':
          return '所需环境/依赖当前不可用；请如实告知用户，不要改用脚本绕过。';
        default:
          return '请基于此错误调整后续方案。';
      }
    })();
    const errorPrefix =
      hasError && !expectedNonzeroExit
        ? `⚠️ 工具执行失败: ${errorText}\n\n${toolHint || defaultGuidance}`
        : '';
    const baseValue = expectedNonzeroExit
      ? payloadText.length > 0
        ? payloadText
        : '命令以非零退出结束（检查/测试未通过），无额外输出。'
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
      ...(hasError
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

  /**
   * 创建系统消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  createSystemMessage(
    content: string,
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Message {
    return createMessage({
      role: MessageRole.SYSTEM,
      content,
      sessionId: options?.sessionId,
      metadata: options?.metadata,
    });
  }

  /**
   * 规范化消息
   * @param message 消息对象
   * @returns 规范化的消息对象
   */
  normalizeMessage(message: Message): NormalizedMessage {
    return normalizeMessage(message);
  }

  /**
   * 规范化消息列表
   * @param messages 消息列表
   * @returns 规范化的消息列表
   */
  normalizeMessages(messages: Message[]): NormalizedMessage[] {
    return messages.map(normalizeMessage);
  }

  /**
   * 重新排序消息
   * @param messages 消息列表
   * @returns 排序后的消息列表
   */
  reorderMessages(messages: Message[]): Message[] {
    return reorderMessages(messages);
  }

  /**
   * 合并消息
   * @param messages 消息列表
   * @returns 合并后的消息列表
   */
  mergeMessages(messages: Message[]): Message[] {
    // 按时间排序
    const sortedMessages = reorderMessages(messages);

    // 合并连续的相同角色的消息
    const mergedMessages: Message[] = [];
    let lastMessage: Message | null = null;

    for (const message of sortedMessages) {
      if (
        lastMessage &&
        lastMessage.role === message.role &&
        lastMessage.role !== MessageRole.TOOL
      ) {
        // 合并内容
        if (
          typeof lastMessage.content === 'string' &&
          typeof message.content === 'string'
        ) {
          lastMessage.content += '\n' + message.content;
          lastMessage.updatedAt = new Date();
        } else if (
          Array.isArray(lastMessage.content) &&
          Array.isArray(message.content)
        ) {
          lastMessage.content = [...lastMessage.content, ...message.content];
          lastMessage.updatedAt = new Date();
        }
      } else {
        mergedMessages.push(message);
        lastMessage = message;
      }
    }

    return mergedMessages;
  }

  /**
   * 过滤消息
   * @param messages 消息列表
   * @param filter 过滤条件
   * @returns 过滤后的消息列表
   */
  filterMessages(
    messages: Message[],
    filter: (message: Message) => boolean
  ): Message[] {
    return messages.filter(filter);
  }

  /**
   * 搜索消息
   * @param messages 消息列表
   * @param query 搜索查询
   * @returns 搜索结果
   */
  searchMessages(messages: Message[], query: string): Message[] {
    const queryLower = query.toLowerCase();

    return messages.filter((message) => {
      const normalizedMessage = this.normalizeMessage(message);
      return normalizedMessage.normalizedContent
        .toLowerCase()
        .includes(queryLower);
    });
  }

  /**
   * 计算消息长度
   * @param message 消息对象
   * @returns 消息长度
   */
  calculateMessageLength(message: Message): number {
    const normalizedMessage = this.normalizeMessage(message);
    return normalizedMessage.length;
  }

  /**
   * 计算消息列表长度
   * @param messages 消息列表
   * @returns 消息列表长度
   */
  calculateMessagesLength(messages: Message[]): number {
    return messages.reduce(
      (total, message) => total + this.calculateMessageLength(message),
      0
    );
  }

  /**
   * 提取消息内容
   * @param message 消息对象
   * @returns 提取的内容
   */
  extractMessageContent(message: Message): string {
    const normalizedMessage = this.normalizeMessage(message);
    return normalizedMessage.normalizedContent;
  }

  /**
   * 验证消息
   * @param message 消息对象
   * @returns 验证结果
   */
  validateMessage(message: Message): boolean {
    // 验证ID
    if (!message.id || message.id.trim() === '') {
      return false;
    }

    // 验证角色
    if (!Object.values(MessageRole).includes(message.role)) {
      return false;
    }

    // 验证内容
    if (message.content === undefined || message.content === null) {
      return false;
    }

    // 验证时间戳
    if (
      !(message.createdAt instanceof Date) ||
      isNaN(message.createdAt.getTime())
    ) {
      return false;
    }

    if (
      !(message.updatedAt instanceof Date) ||
      isNaN(message.updatedAt.getTime())
    ) {
      return false;
    }

    // 验证内容块（如果是数组）
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (
          !block.type ||
          !Object.values(ContentBlockType).includes(block.type)
        ) {
          return false;
        }
        if (block.value === undefined || block.value === null) {
          return false;
        }
      }
    }

    return true;
  }

  /**
   * 验证消息列表
   * @param messages 消息列表
   * @returns 验证结果
   */
  validateMessages(messages: Message[]): boolean {
    return messages.every((message) => this.validateMessage(message));
  }

  /**
   * 创建增强消息
   * @param role 消息角色
   * @param content 消息内容
   * @param options 选项
   * @returns 增强消息对象
   */
  createEnhancedMessage(
    role: MessageRole,
    content: string | ContentBlock[],
    options?: {
      sessionId?: string;
      metadata?: Record<string, unknown>;
      status?: MessageStatus;
      priority?: MessagePriority;
      category?: MessageCategory;
      attachments?: MessageAttachment[];
      routeInfo?: MessageRouteInfo;
      processingTime?: number;
      errorDetails?: Record<string, unknown>;
      relatedMessageId?: string;
      toolUse?: ToolUse;
      toolResult?: ToolResult;
    }
  ): EnhancedMessage {
    let messageContent = content;

    // 如果是工具使用或工具结果，处理内容块
    if (options?.toolUse) {
      messageContent = [
        {
          type: ContentBlockType.TOOL_CALL,
          value: JSON.stringify(options.toolUse.arguments),
          toolCallId: options.toolUse.id,
          toolName: options.toolUse.function,
          toolArgs: options.toolUse.arguments,
        },
      ];
    } else if (options?.toolResult) {
      messageContent = [
        {
          type: ContentBlockType.TOOL_RESULT,
          value: JSON.stringify(options.toolResult.result),
          toolCallId: options.toolResult.toolCallId,
        },
      ];
    }

    const baseMessage = createMessage({
      role,
      content: messageContent,
      sessionId: options?.sessionId,
      metadata: options?.metadata,
    });

    const enhancedMessage: EnhancedMessage = {
      ...baseMessage,
      status: options?.status || MessageStatus.PENDING,
      priority:
        options?.priority || this.calculatePriority(messageContent, role),
      category:
        options?.category || this.categorizeMessage(messageContent, role),
      attachments: options?.attachments,
      routeInfo: options?.routeInfo,
      processingTime: options?.processingTime,
      errorDetails: options?.errorDetails,
      relatedMessageId: options?.relatedMessageId,
    };

    return enhancedMessage;
  }

  /**
   * 验证增强消息
   * @param message 增强消息对象
   * @returns 验证结果
   */
  validateEnhancedMessage(message: EnhancedMessage): boolean {
    if (!this.validateMessage(message)) {
      return false;
    }

    if (!message.status || !message.priority || !message.category) {
      return false;
    }

    if (message.attachments && !Array.isArray(message.attachments)) {
      return false;
    }

    return true;
  }

  /**
   * 分类消息
   * @param content 消息内容
   * @param role 消息角色
   * @returns 消息分类
   */
  categorizeMessage(
    content: string | ContentBlock[],
    role: MessageRole
  ): MessageCategory {
    if (role === MessageRole.SYSTEM) {
      return 'system';
    }

    if (role === MessageRole.TOOL) {
      return 'tool';
    }

    let contentStr: string;
    if (typeof content === 'string') {
      contentStr = content;
    } else {
      contentStr = content.map((block) => block.value).join(' ');
    }

    const lowerContent = contentStr.toLowerCase();

    if (
      lowerContent.includes('error') ||
      lowerContent.includes('failed') ||
      lowerContent.includes('exception')
    ) {
      return 'error';
    }

    if (
      lowerContent.includes('warning') ||
      lowerContent.includes('caution') ||
      lowerContent.includes('alert')
    ) {
      return 'notification';
    }

    if (
      lowerContent.includes('info') ||
      lowerContent.includes('information') ||
      lowerContent.includes('note')
    ) {
      return 'conversation';
    }

    if (
      lowerContent.includes('success') ||
      lowerContent.includes('completed') ||
      lowerContent.includes('done')
    ) {
      return 'conversation';
    }

    if (
      lowerContent.includes('debug') ||
      lowerContent.includes('trace') ||
      lowerContent.includes('log')
    ) {
      return 'debug';
    }

    return 'conversation';
  }

  /**
   * 格式化消息
   * @param message 消息对象
   * @returns 格式化的消息字符串
   */
  formatMessage(message: Message): string {
    let roleStr: string;
    switch (message.role) {
      case MessageRole.USER:
        roleStr = 'User';
        break;
      case MessageRole.ASSISTANT:
        roleStr = 'Assistant';
        break;
      case MessageRole.SYSTEM:
        roleStr = 'System';
        break;
      case MessageRole.TOOL:
        roleStr = 'Tool';
        break;
      default:
        roleStr = 'Unknown';
    }

    let contentStr: string;
    if (typeof message.content === 'string') {
      contentStr = message.content;
    } else {
      contentStr = message.content
        .map((block) => {
          switch (block.type) {
            case ContentBlockType.TEXT:
              return block.value;
            case ContentBlockType.TOOL_CALL:
              return `Tool Call: ${block.toolName}(${JSON.stringify(block.toolArgs)})`;
            case ContentBlockType.TOOL_RESULT:
              return `Tool Result: ${block.value}`;
            default:
              return block.value;
          }
        })
        .join('\n');
    }

    return `${roleStr}: ${contentStr}`;
  }

  /**
   * 序列化消息
   * @param message 消息对象
   * @returns 序列化的消息字符串
   */
  serializeMessage(message: Message): string {
    return JSON.stringify(message);
  }

  /**
   * 反序列化消息
   * @param data 序列化的消息字符串
   * @returns 消息对象
   */
  deserializeMessage(data: string): Message {
    return JSON.parse(data);
  }

  /**
   * 计算消息优先级
   * @param content 消息内容
   * @param role 消息角色
   * @returns 消息优先级
   */
  calculatePriority(
    content: string | ContentBlock[],
    role: MessageRole
  ): MessagePriority {
    if (role === MessageRole.SYSTEM) {
      return MessagePriority.HIGH;
    }

    if (role === MessageRole.TOOL) {
      return MessagePriority.NORMAL;
    }

    let contentStr: string;
    if (typeof content === 'string') {
      contentStr = content;
    } else {
      contentStr = content.map((block) => block.value).join(' ');
    }

    const lowerContent = contentStr.toLowerCase();

    if (
      lowerContent.includes('urgent') ||
      lowerContent.includes('critical') ||
      lowerContent.includes('emergency')
    ) {
      return MessagePriority.CRITICAL;
    }

    if (
      lowerContent.includes('important') ||
      lowerContent.includes('priority')
    ) {
      return MessagePriority.HIGH;
    }

    if (
      lowerContent.includes('please') ||
      lowerContent.includes('request') ||
      lowerContent.includes('need')
    ) {
      return MessagePriority.NORMAL;
    }

    return MessagePriority.LOW;
  }

  /**
   * 添加消息附件
   * @param message 增强消息对象
   * @param attachment 附件
   * @returns 更新后的增强消息对象
   */
  addAttachment(
    message: EnhancedMessage,
    attachment: MessageAttachment
  ): EnhancedMessage {
    if (!message.attachments) {
      message.attachments = [];
    }

    message.attachments.push(attachment);
    message.updatedAt = new Date();
    return message;
  }

  /**
   * 移除消息附件
   * @param message 增强消息对象
   * @param attachmentId 附件ID
   * @returns 更新后的增强消息对象
   */
  removeAttachment(
    message: EnhancedMessage,
    attachmentId: string
  ): EnhancedMessage {
    if (message.attachments) {
      message.attachments = message.attachments.filter(
        (attachment) => attachment.id !== attachmentId
      );
      message.updatedAt = new Date();
    }
    return message;
  }

  /**
   * 更新消息状态
   * @param message 增强消息对象
   * @param status 消息状态
   * @param errorDetails 错误详情
   * @returns 更新后的增强消息对象
   */
  updateMessageStatus(
    message: EnhancedMessage,
    status: MessageStatus,
    errorDetails?: Record<string, unknown>
  ): EnhancedMessage {
    message.status = status;
    if (errorDetails) {
      message.errorDetails = errorDetails;
    }
    message.updatedAt = new Date();
    return message;
  }

  /**
   * 路由消息
   * @param message 增强消息对象
   * @param target 路由目标
   * @param targetId 目标ID
   * @returns 更新后的增强消息对象
   */
  routeMessage(
    message: EnhancedMessage,
    target: MessageRouteTarget,
    targetId?: string
  ): EnhancedMessage {
    message.routeInfo = {
      target,
      targetId,
      priority: message.priority || MessagePriority.NORMAL,
      timestamp: Date.now(),
      deliveryAttempts: 0,
      delivered: false,
    };
    message.updatedAt = new Date();
    return message;
  }

  /**
   * 统计消息
   * @param messages 消息列表
   * @param criteria 统计条件
   * @returns 统计结果
   */
  countMessages(
    messages: Message[],
    criteria?: (message: Message) => boolean
  ): number {
    if (!criteria) {
      return messages.length;
    }
    return messages.filter(criteria).length;
  }

  /**
   * 批量创建消息
   * @param messages 消息创建参数列表
   * @returns 消息对象列表
   */
  batchCreateMessages(
    messages: Array<Omit<Message, 'id' | 'createdAt' | 'updatedAt'>>
  ): Message[] {
    return messages.map((msg) =>
      createMessage({
        role: msg.role,
        content: msg.content,
        sessionId: msg.sessionId,
        metadata: msg.metadata,
        toolCallId: msg.toolCallId,
      })
    );
  }

  /**
   * 批量更新消息
   * @param messages 消息对象列表
   * @returns 更新后的消息对象列表
   */
  batchUpdateMessages(messages: Message[]): Message[] {
    return messages.map((msg) => ({
      ...msg,
      updatedAt: new Date(),
    }));
  }

  /**
   * 批量删除消息
   * @param messageIds 消息ID列表
   * @returns 删除结果
   */
  batchDeleteMessages(messageIds: string[]): boolean {
    // 这里只是一个示例实现，实际删除逻辑需要根据存储方式来实现
    return true;
  }
}

/**
 * 创建消息服务实例
 * @returns 消息服务实例
 */
export function createMessageService(): MessageService {
  return new MessageServiceImpl();
}
