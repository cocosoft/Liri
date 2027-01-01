/**
 * Message → LiriEvent 纯转换器（v0.5.0 起不再执行旧 messages.jsonl 文件迁移）。
 *
 * 转换规则：
 *   - role: user + content        → user/message
 *   - assistant.content 含 thinking 段 → 拆为 assistant/thinking + assistant/text
 *   - assistant.tool_calls        → 每个拆为 assistant/tool_call
 *   - role: tool + toolCallId     → tool/result（callSeq 由调用方回填）
 *   - blocks[] 中 status 块      → context/compaction
 *   - timestamp                   → time
 */

import { unwrapNestedToolResultText } from '@openliri/infra/utils/toolContract';
import type { LiriEvent } from '@modules/session/types/events';
import type { Message } from '@modules/session/types/message';
// P2-3（2026-10-27）：把工具失败分类写进 `tool/result` 事件（落盘侧校验）
import { isToolFailureKind } from '@modules/session/types/tool';
import { normalizeToolResultImages } from '@openliri/infra/utils/toolContract/ToolResult';
import { MessageStatus } from '@modules/session/types/message';
// ②b（2026-09-24）：工作流 run 记录投影（自包含，从本文件拆出以控行长）
import { projectWorkflowRunEvents } from './workflowRunProjection';

// ─── 类型定义 ───────────────────────────────────────────────────────────────

/** 单条消息转换结果（内部用） */
interface ConvertResult {
  events: LiriEvent[];
  /** 下一可用 seq */
  nextSeq: number;
}

// ─── 常量 ───────────────────────────────────────────────────────────────────

/**
 * thinking 段匹配正则
 *
 * 兼容两种标签：
 *   - <RichMediaReference>...</RichMediaReference>（旧版）
 *   - <thinking>...</thinking>（新版）
 *
 * 兼容未闭合的半截（流式中断场景）：
 *   - 开头未闭合：<thinking>...（直到字符串末尾）
 *   - 结尾未闭合：...</thinking>（从字符串开头匹配）
 */
const THINKING_PATTERN =
  /<RichMediaReference>([\s\S]*?)<\/RichMediaReference>|<thinking>([\s\S]*?)<\/thinking>/gi;

/** 未闭合的 thinking 开头（流式中断） */
const UNCLOSED_THINKING_START = /<RichMediaReference>[\s\S]*$/gi;

/** 未闭合的 thinking 结尾（流式中断） */
const UNCLOSED_THINKING_END = /^[\s\S]*?<\/(?:RichMediaReference|thinking)>/gi;

// ─── MessageToEventMigrator ─────────────────────────────────────────────────

/**
 * 旧数据迁移转换器
 *
 * 一个实例对应一个会话的迁移任务。
 */
export class MessageToEventMigrator {
  constructor(private readonly sessionId: string) {}

  /**
   * 单条 Message → LiriEvent[] 转换
   *
   * @param message 旧消息
   * @param startSeq 起始 seq
   * @param baseTime 默认时间戳（message 缺失 timestamp 时用）
   * @returns events 数组与下一可用 seq
   *
   * 注意：tool/result 的 callSeq 此处填 -1 占位，主流程负责回填
   */
  convertMessage(
    message: Message,
    startSeq: number,
    baseTime: number
  ): ConvertResult {
    const events: LiriEvent[] = [];
    let seq = startSeq;
    const time = this.extractTime(message, baseTime);
    const sessionId = this.sessionId;

    if (message.role === 'user') {
      // P1-5 缺口修复（2026-08-23）：user 分支透传 messageId（message.id），
      // 非流式落盘/恢复重建的用户消息参与 v1 事件聚合，不再只能靠投影兜底。
      // F4（2026-08-25）+ 2026-08-30 补修：replyToId 有值才写入（undefined 键会触发
      // D1 无损 JSON 校验拒绝（event.data.replyToId: undefined）→ invalid-event → pendingRepair）。
      // 同时兼容顶层与 metadata 两处来源——session-handlers 写前落盘将 replyToId
      // 存入 metadata.replyToId（顶层无该键），仅读顶层会导致数据丢失 + undefined 键。
      const msgWithReply = message as unknown as {
        replyToId?: string;
        metadata?: { replyToId?: string; questionId?: string };
      };
      const replyToId =
        msgWithReply.replyToId || msgWithReply.metadata?.replyToId || '';
      // A1 T3（2026-10-05）：透传 metadata.questionId —— 标记"本条消息是对哪一问的答复"，
      // 供挂起清单投影判定提问是否已解析（无该字段 ⇒ 投影无法从事件日志重建挂起态）。
      const questionId = msgWithReply.metadata?.questionId || '';
      events.push({
        type: 'user/message',
        schemaVersion: 1,
        seq: seq++,
        time,
        sessionId,
        data: {
          content: this.extractStringContent(message.content),
          messageId: message.id,
          ...(replyToId ? { replyToId } : {}),
          ...(questionId ? { questionId } : {}),
        },
      });
    } else if (message.role === 'assistant') {
      this.convertAssistantMessage(message, sessionId, time, seq, events);
      // 更新 seq：events 已追加，下一个 seq 是 startSeq + events.length
      seq = startSeq + events.length;
    } else if (message.role === 'tool' && message.toolCallId) {
      // P1-5（2026-08-23）：tool/result.messageId = 归属 assistant 消息 id。
      // 读取顺序：metadata.parentMessageId → metadata.parentUuid → 顶层 parentUuid（N6 回退），
      // 覆盖存量带 parentUuid 的 tool 消息；v0 无任何来源 → messageId 缺省待归组。
      const meta = (message.metadata ?? {}) as Record<string, unknown>;
      const parentMsgId =
        (meta.parentMessageId as string) ||
        (meta.parentUuid as string) ||
        (message as unknown as { parentUuid?: string }).parentUuid;
      // T2.3（2026-08-23）：callSeq 直读 —— ReActToolLoop 在 toolResultMsg.metadata 携带
      // callSeq（= tool_call 事件 seq，A1③ 闭环）；无则 -1 占位由 _toolCallSeqMap 回填兜底。
      const callSeq = typeof meta.callSeq === 'number' ? meta.callSeq : -1;
      // ②b（2026-09-24）：工作流 run 记录投影 —— 恒排在 `tool/result` **之前**，
      // 保证同一 run 的事件在 seq 上先于承载它的工具结果（回放序 = 发生序）。
      // 投影实现见 `./workflowRunProjection`（自包含，从本文件拆出）。
      const workflowEvents = projectWorkflowRunEvents(meta, {
        sessionId,
        time,
        startSeq: seq,
      });
      for (const workflowEvent of workflowEvents) events.push(workflowEvent);
      seq += workflowEvents.length;
      const toolResultImages = normalizeToolResultImages(meta.toolResultImages);
      events.push({
        type: 'tool/result',
        // KB-MIG-SCHEMA（2026-08-29）：原 `schemaVersion: parentMsgId ? 1 : undefined`
        // 在 v0 数据无 parent 来源时产生"键存在但值 undefined"→ sanitizeEvent 的
        // assertJsonValue 拒绝（undefined 不可 JSON 序列化）→ append 拒绝 → 迁移死锁
        // （反复 cleanupFailedMigration 删 events.jsonl 再重试）。条件展开仅在
        // 有 parent 时携带该键。
        ...(parentMsgId ? { schemaVersion: 1 } : {}),
        seq: seq++,
        time,
        sessionId,
        data: {
          callSeq,
          toolCallId: message.toolCallId,
          // 2026-12-05：透传工具名，避免诊断侧只能靠 toolCallId 回连 tool_call 事件
          // （事件重放/裁剪后回连失败会记成 unknown）。
          ...(typeof meta.toolName === 'string' && meta.toolName
            ? { toolName: meta.toolName }
            : {}),
          // 2026-12-05：工具结果可能被历史重放二次包裹为 `[{"type":"tool_result",
          // "value":"..."}]` 字符串；投影时还原为最内层正文，避免事件里出现嵌套 JSON
          // 与 `isError` 误判（真机 call_00_e4EPDdo1my6rp6ETQcEw1284）。
          result: this.extractToolResultText(message.content),
          isError: this.isToolError(message),
          // P2-3（2026-10-27）：失败分类随事件落盘（缺省不写键 —— undefined 键会被
          // D1 无损 JSON 校验拒绝，见下方 messageId 同因）
          ...(isToolFailureKind(meta.failureKind)
            ? { failureKind: meta.failureKind }
            : {}),
          // 工具结果图片引用随事件透传（聊天 UI 可直接展示；不内联 base64）
          ...(toolResultImages ? { images: toolResultImages } : {}),
          // 2026-08-30：parentMsgId 可选——v0 数据无 parent 来源时 undefined 键会触发
          // D1 无损 JSON 校验拒绝（event.data.messageId: undefined → invalid-event）
          ...(parentMsgId ? { messageId: parentMsgId } : {}),
        },
      });
    }
    // system 角色消息不转换（不在事件流范围内，按需后续扩展）

    return { events, nextSeq: seq };
  }

  // ─── 内部：assistant 消息拆分 ───────────────────────────────────────────

  /**
   * 转换 assistant 消息
   *
   * 拆分顺序（按时间）：
   *   1. thinking 段（从 content 中提取）→ assistant/thinking
   *   2. 剩余正文 → assistant/text
   *   3. tool_calls → 每个一个 assistant/tool_call
   *
   * 空 content + 空 tool_calls 的 assistant 消息不产生任何事件
   * （防历史污染，对齐 ChatManager._addAndPersistMessage 的空消息拦截）
   */
  private convertAssistantMessage(
    message: Message,
    sessionId: string,
    time: number,
    startSeq: number,
    events: LiriEvent[]
  ): void {
    let seq = startSeq;
    const rawContent = this.extractStringContent(message.content);

    // Step 1: 提取 thinking 段
    const { thinkingText, remainingContent } = this.extractThinking(rawContent);

    if (thinkingText.trim()) {
      events.push({
        type: 'assistant/thinking',
        schemaVersion: 1,
        seq: seq++,
        time,
        sessionId,
        data: { content: thinkingText.trim(), messageId: message.id },
      });
    }

    // Step 2: 剩余正文（去掉 thinking 后的纯 text）
    const textContent = this.stripAllStructuralTags(remainingContent).trim();
    if (textContent) {
      events.push({
        type: 'assistant/text',
        schemaVersion: 1,
        seq: seq++,
        time,
        sessionId,
        data: { content: textContent, messageId: message.id },
      });
    }

    // Step 3: tool_calls 拆为独立事件
    // ⚠ 修复（2026-08-23，根因：ReActToolLoop 把 tool_calls 写入 metadata.tool_calls，
    // 而这里只读 message.tool_calls → assistant/tool_call 事件从未写入 events.jsonl，
    // 导致重新进入会话时工具调用过程在回放中完全丢失，对话顺序错乱）。
    // 修复：同时兼容 message.tool_calls 与 metadata.tool_calls 两个位置。
    const metaToolCalls = (
      message.metadata as Record<string, unknown> | undefined
    )?.tool_calls as Array<Record<string, unknown>> | undefined;
    const rawToolCalls = [
      ...(message.tool_calls ?? []),
      ...(metaToolCalls ?? []),
    ];
    // 按 id 去重（两个位置可能同时存在相同调用）
    const seenCallIds = new Set<string>();
    const toolCalls = rawToolCalls.filter((tc) => {
      const id = String(this.extractToolCallId(tc) ?? '');
      if (!id) return true;
      if (seenCallIds.has(id)) return false;
      seenCallIds.add(id);
      return true;
    });
    for (const tc of toolCalls) {
      const toolCallId = this.extractToolCallId(tc);
      const name = this.extractToolCallName(tc);
      const args = this.extractToolCallArgs(tc);
      events.push({
        type: 'assistant/tool_call',
        schemaVersion: 1,
        seq: seq++,
        time,
        sessionId,
        data: {
          toolCallId,
          name,
          args,
          messageId: message.id,
        },
      });
    }

    // 注：seq 已通过 events.push 隐式递增，调用方通过 events.length 计算 nextSeq
  }

  /**
   * 从 content 中提取 thinking 段
   *
   * 兼容：
   *   - <RichMediaReference>...</RichMediaReference>
   *   - <thinking>...</thinking>
   *   - 未闭合的半截（流式中断）
   *
   * 返回：{ thinkingText, remainingContent }
   *   - thinkingText: 所有匹配到的 thinking 段拼接
   *   - remainingContent: 移除 thinking 段后的剩余内容
   */
  private extractThinking(rawContent: string): {
    thinkingText: string;
    remainingContent: string;
  } {
    const thinkingParts: string[] = [];

    // 闭合标签匹配
    let remaining = rawContent.replace(
      THINKING_PATTERN,
      (_match, group1, group2) => {
        const text = group1 || group2 || '';
        if (text.trim()) thinkingParts.push(text);
        return ''; // 移除已匹配的 thinking 段
      }
    );

    // 未闭合的半截开头（流式中断：开头有 <thinking> 但没闭合）
    remaining = remaining.replace(UNCLOSED_THINKING_START, (match) => {
      // 提取 <thinking> 标签后的内容
      const tagMatch = match.match(/>([\s\S]*)$/);
      const text = tagMatch ? tagMatch[1] : '';
      if (text.trim()) thinkingParts.push(text);
      return '';
    });

    // 未闭合的半截结尾（开头是 thinking 内容，</thinking> 在前面被截断）
    remaining = remaining.replace(UNCLOSED_THINKING_END, (match) => {
      // 提取 </thinking> 标签前的内容
      const tagMatch = match.match(
        /^([\s\S]*?)<\/(?:RichMediaReference|thinking)>/i
      );
      const text = tagMatch ? tagMatch[1] : '';
      if (text.trim()) thinkingParts.push(text);
      return '';
    });

    return {
      thinkingText: thinkingParts.join('\n\n'),
      remainingContent: remaining,
    };
  }

  /**
   * 去除所有结构化标签（response/tool_call 等）
   *
   * 与前端 ensureTextBlockFromContent 的 stripStructuralTags 逻辑对齐
   */
  private stripAllStructuralTags(content: string): string {
    return content
      .replace(/<\/?response>/gi, '')
      .replace(/<\/?tool_call>/gi, '')
      .replace(/<\/?context>/gi, '')
      .trim();
  }

  // ─── 内部：消息字段提取 ──────────────────────────────────────────────────

  /**
   * 提取字符串形式的 content
   *
   * 兼容 Message.content 的两种类型：
   *   - string：直接返回
   *   - ContentBlock[]：拼接所有块的 value
   */
  private extractStringContent(content: string | unknown[]): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          if (typeof block === 'object' && block !== null) {
            const value = (block as { value?: unknown }).value;
            if (typeof value === 'string') return value;
          }
          return '';
        })
        .join('');
    }
    return '';
  }

  /**
   * 2026-12-05：提取工具结果的**最内层正文**。
   *
   * 历史重放/重复持久化可能把已经序列化的 `tool_result` 块再包一层（甚至多层），
   * 形成 `[{"type":"tool_result","value":"[{\"type\":\"tool_result\",...}]"}]`。
   * 投影侧若原样落盘，会让 `isError` 以 `[` 开头而判假、并把嵌套 JSON 回灌模型。
   * 本方法只对 `type === 'tool_result'` 的块递归解包（最多 4 层），普通字符串原样返回。
   */
  private extractToolResultText(content: string | unknown[]): string {
    // 解包实现下沉 infra（2026-12-05）：历史重放可能嵌套多层，会话装载侧
    // （`bootstrap.toChatMessageFromStored`）需要同一判据，避免两处各写一份。
    return unwrapNestedToolResultText(this.extractStringContent(content));
  }

  /** 提取消息时间戳（epoch ms） */
  private extractTime(message: Message, baseTime: number): number {
    const ts = message.startedAt ?? message.createdAt ?? message.updatedAt;
    if (ts instanceof Date) {
      const ms = ts.getTime();
      if (Number.isFinite(ms)) return ms;
    }
    if (typeof ts === 'string') {
      const ms = Date.parse(ts);
      if (Number.isFinite(ms)) return ms;
    }
    return baseTime;
  }

  /** 判断 tool 消息是否为错误结果 */
  private isToolError(message: Message): boolean {
    if (message.status === MessageStatus.FAILED) return true;
    // 兼容：metadata 中标记错误
    if (message.metadata?.isError === true) return true;
    // 兼容：content 中含错误标识（先还原嵌套 tool_result，避免以 `[` 开头漏判）。
    // 失败文案实际以 `⚠️ 工具执行失败:` 开头（`createToolResultMessage` 统一前缀），
    // 故剥掉警示符后再判，避免「嵌套包裹 + 无 isError 元数据」的历史消息漏判。
    const content = this.extractToolResultText(message.content)
      .toLowerCase()
      .trimStart()
      .replace(/^⚠️\s*/, '');
    if (content.startsWith('error:') || content.startsWith('工具执行失败')) {
      return true;
    }
    return false;
  }

  // ─── 内部：tool_calls 字段提取 ────────────────────────────────────────────

  /** 提取 tool_call ID */
  private extractToolCallId(tc: Record<string, unknown>): string {
    return String(tc.id ?? tc.toolCallId ?? '');
  }

  /** 提取 tool_call 函数名 */
  private extractToolCallName(tc: Record<string, unknown>): string {
    const fn = tc.function as { name?: string } | undefined;
    return String(fn?.name ?? tc.name ?? '');
  }

  /**
   * 提取 tool_call 参数（解析 JSON 字符串为对象）。
   *
   * **三种形状**：① OpenAI 嵌套 `{function:{arguments}}`；② 内部扁平 `{name,arguments}`
   * （`ParsedToolCall` / TAOR 早期落盘形状）；③ 旧别名 `{args}`。
   * 原实现只读 ①③ ⇒ 命中 ② 时静默返回 `{}`，事件侧工具参数空洞
   * （真机 `session_mwpqutxtdcef00c938`：非流式 TAOR 轮 `tool_call=12 / argsEmpty=12`）。
   * 与 `extractToolCallId` / `extractToolCallName` 的两形状兼容口径对齐。
   */
  private extractToolCallArgs(tc: Record<string, unknown>): unknown {
    const fn = tc.function as { arguments?: string | unknown } | undefined;
    const argsRaw = fn?.arguments ?? tc.arguments ?? tc.args;
    if (typeof argsRaw === 'string') {
      try {
        return JSON.parse(argsRaw);
      } catch {
        return argsRaw; // 解析失败返回原字符串
      }
    }
    return argsRaw ?? {};
  }

  // ─── 内部：文件 IO ───────────────────────────────────────────────────────
}

