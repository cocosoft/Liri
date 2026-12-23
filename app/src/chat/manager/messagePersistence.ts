// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatMessagePersistence —— 消息持久化 / 事件投影簇（ChatManager 拆分批 U-22/S3）
 *
 * **来源**：从 `ChatManager` 外移 `_addAndPersistMessage`（156 行）/
 * `_appendEventsForMessage`（163 行）/ `updateMessageBlocks`（133 行）。
 *
 * **职责（单一：消息与事件如何落盘）**：
 *   ① `addAndPersistMessage`：空正文拦截 → 工具结果持久化限额 → 内存投影 →
 *      事件溯源追加 → `messages.jsonl` 落盘（含 `throwOnError` 强一致语义）
 *   ② `appendEventsForMessage`：`MessageToEventMigrator` 转换 → 流式已写事件过滤 →
 *      `toolCallId → seq` 回填 → 逐条 append → 失败 `pendingRepair` + 对账
 *   ③ `updateMessageBlocks`：终态 blocks 合并/去重 → 投影更新 → `updateMessage` 落盘
 *
 * **行为等价**：日志文案、异常与返回值语义**逐字未变**（仅 `this.` → 注入 deps）。
 * `_pendingPersistPromises` 仍归宿主（`flushPendingPersists` 消费同一 Set）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { Message } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import { DataSessionStatus } from '@modules/session/types/session.js';
import { SessionStatus } from '@modules/session/types/UnifiedSession';
import type { EventLogStorage, SessionGateway } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import { MessageToEventMigrator } from '@modules/session';
import { isAwaitingApprovalPayload } from '@openliri/infra/utils/toolContract';
import { shrinkToolResultMessageForPersistence } from '@modules/tools';
import { dedupeToolCallBlocks } from '@openliri/infra/utils/chatBlocks';
import { pickMoreCompleteContent } from '@openliri/infra/utils/common';
import { resolveWorktreeHash } from '@openliri/infra/environment';

import {
  buildUnifiedMessage,
  persistChatMessage,
  isEmptyAssistantWithoutToolCalls,
} from '../services/ChatHelper';
import { buildAssistantTimingData } from '../services/timingEvent';
// P1-2（2026-11-06）：会话状态变更 → 前端单条重取（复用 SSE 广播唯一入口）
import { notifySessionMetaUpdated } from '../services/sessionMetaBroadcast';
// N-3（2026-11-06）：失败/可续/正常收尾原因的**单一分类表**（与收尾文案同源，见 terminationOutput）
// P1-C4（2026-12-11）：会话状态不再各自写谓词链，统一读「原因 → 处置」的唯一表
import { resolveTurnDisposition } from '../terminationOutput';
// S0（2026-12-11）：循环体只 emit 投影事件，本簇是**唯一**订阅者（见 `messageProjection` 头注）
import {
  MessageProjectionBus,
  type MessageProjectionEvent,
} from './messageProjection';

const logger = getLogger('chat:manager');

export interface MessagePersistenceDeps {
  /** 会话内存投影（与宿主共享同一 Map） */
  chatSessions: Map<string, ChatSession>;
  sessionGateway: SessionGateway;
  /** per-session 事件日志实例（宿主缓存） */
  getOrCreateEventLog: (sessionId: string) => EventLogStorage;
  /**
   * P1-2（2026-12-21）：统一受不变量校验的事件追加入口（宿主经 ChatEventLogStore）。
   * 缺省（旧测试替身）回落 eventLog.append，生产装配必须传入。
   */
  appendEventChecked?: (
    sessionId: string,
    event: LiriEvent
  ) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  /** 流式正文是否已进入事件通道（内核文本缓冲或旧事件日志）；缺省回退旧 eventLog 判定 */
  hasStreamedTextForMessage?: (sessionId: string, messageId: string) => boolean;
  /** 会话是否由内核承载（缺省按旧链处理）；内核会话跳过旧 messages→events 迁移 */
  isKernelSession?: (sessionId: string) => Promise<boolean>;
  /** 重启后从事件日志懒重建 `toolCallId → seq`（宿主实现） */
  rebuildToolCallSeqMap: (sessionId: string) => Promise<void>;
  /** 与宿主共享的 `toolCallId → seq` 映射 */
  toolCallSeqMap: Map<string, number>;
  /** 2026-12-05：已有终态 tool/result 的 toolCallId（重放幂等判据） */
  toolResultCallIds: Set<string>;
  /** 2026-12-05：toolCallId → 工具名（回填 tool/result 的 `toolName`） */
  toolCallNameMap: Map<string, string>;
  /** 事件写失败 ⇒ 触发该会话对账（宿主实现） */
  requestReconcile: (sessionId: string, eventLog: EventLogStorage) => void;
  /** 与宿主共享的待落盘 Promise 集合（`flushPendingPersists` 消费） */
  pendingPersistPromises: Set<Promise<void>>;
  createAssistantMessage: (
    content: string,
    options: { sessionId: string; id: string }
  ) => Message;
  getStreamTailSeq: (sessionId: string) => Promise<number>;
  /**
   * 2026-12-11：该会话是否有在飞流（唯一判定点 = 宿主 `isSessionStreaming`）。
   *
   * 用途：blocks 回写落盘后是否**立即折叠**重复快照——流式期间前端 SaveQueue 会
   * 去抖回写多次，若每次都折叠等于每 200ms 全量重写一次投影；收尾后回写才是
   * "最后一次"（`streamFinalize` 的折叠已错过它）。
   */
  isStreaming: (sessionId: string) => boolean;
}

/**
 * 2026-12-05：过滤**已落盘**的工具事件（重放幂等）。
 *
 * 背景：会话恢复 / TAOR 增量持久化会把加载的历史消息再次投影为事件，导致同一
 * `toolCallId` 出现第二条 `tool/result`（且重放路径丢失 `isError` / 嵌套包裹正文）。
 * 以事件日志重建的 id 集合为准做确定性跳过，不再依赖内容指纹窗口。
 *
 * - `assistant/tool_call`：已有同 id 的事件 ⇒ 跳过；
 * - `tool/result`：已有**终态**结果 ⇒ 跳过（`awaiting_approval` 占位不进入终态集合）；
 * - 其他事件原样保留（正文重复由既有流式标记逻辑处理）。
 */
export function filterAlreadyPersistedToolEvents(
  events: LiriEvent[],
  // `toolCallSeqMap` 是 Map（id → seq），与 Set 一样只需 `has` 查询
  seenToolCallIds: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  seenTerminalResultIds: ReadonlySet<string>
): LiriEvent[] {
  return events.filter((event) => {
    const data = event.data as { toolCallId?: string } | undefined;
    const toolCallId = data?.toolCallId;
    if (!toolCallId) return true;
    if (event.type === 'assistant/tool_call') {
      return !seenToolCallIds.has(toolCallId);
    }
    if (event.type === 'tool/result') {
      return !seenTerminalResultIds.has(toolCallId);
    }
    return true;
  });
}

/**
 * FIX-8（2026-10-27）：空正文 assistant 消息**是否应拒绝持久化**（纯函数，导出便于单测）。
 *
 * 规则：无可见正文 + 无任何工具调用 + 无 `text`/`tool_call` 块 ⇒ 拒绝
 * （DeepSeek 对"历史里含空 assistant"会级联返回空响应，见下方原注释）。
 *
 * ⚠️ 本轮修复点：工具轮次的 `tool_calls` 在本仓**有两处存放位置**——
 * 顶层 `message.tool_calls` 与 `metadata.tool_calls`（`ReActToolLoop` 写后者）。
 * 原判据只查顶层 ⇒ 真机出现 4 次「空正文助手消息拒绝持久化」且 `blockTypes: []`，
 * 而同一轮 raw response 明确 `hasToolCalls: true（glob×2）`、`textChunkCount: 0`
 * （模型只输出思考 + 工具调用）⇒ **合法工具轮次被丢弃**，历史里缺
 * assistant/tool_call，下一轮模型看不到自己发起过调用。
 */
export function shouldRejectEmptyAssistantMessage(message: Message): boolean {
  // B19 P1-C（2026-12-15）：与上下文构建 / 发送前清洗**共用单一谓词**
  // （`isEmptyAssistantWithoutToolCalls`）—— 旧实现只看"是否有 text 块"，
  // 空串 text 块会被放行并进入内存/磁盘，随后被发送前清洗丢弃（内存/落盘/上下文三轨）。
  return isEmptyAssistantWithoutToolCalls(message);
}

/** 用户重新发言可"重开"的状态（不碰 archived/ended 等生命周期态） */
const REOPENABLE_STATES: ReadonlySet<DataSessionStatus> = new Set([
  DataSessionStatus.REQUIRES_ACTION,
  DataSessionStatus.PAUSED,
  DataSessionStatus.ERROR,
]);

/**
 * 取本轮收尾原因（**结构化字段**，禁止比对收尾文案，CS02）。
 *
 * 三个来源的先后：ReAct 主循环落的 `metadata.finishReason` → SSE 终块落的
 * `metadata.terminationReason`（`timeout` / `compaction_failed` 只有后者）→ 消息顶层
 * `finishReason`（无工具循环时由 StreamPipeline 写 provider 的 stop reason）。
 */
function turnEndReason(
  message: Pick<Message, 'role' | 'metadata' | 'finishReason'>
): string | undefined {
  const meta = message.metadata as
    | { finishReason?: unknown; terminationReason?: unknown }
    | undefined;
  if (typeof meta?.finishReason === 'string') return meta.finishReason;
  if (typeof meta?.terminationReason === 'string') {
    return meta.terminationReason;
  }
  return typeof message.finishReason === 'string'
    ? message.finishReason
    : undefined;
}

/**
 * P1-2 / N-3（2026-11-06）：一轮结束后会话状态的**收敛判定**（纯函数，导出便于单测）。
 *
 * 真机问题（§35 → §N-3）：
 * - §35 只覆盖了 `awaiting_approval` ⇒ 该态现在能正确落 `requires_action`；
 * - 但 `empty_output` / `output_budget_exhausted` / `circuit_breaker` 等**失败收尾**
 *   一律不写状态 ⇒ `GET /v1/sessions/{id}` 仍是 `active`，列表也看不出"上一轮没跑完"。
 *
 * 口径：失败 ⇒ `error`；可续的中断 ⇒ `paused`；等待审批 ⇒ `requires_action`；
 * 正常完成（`stop` / `completed` …）**不改**（`active` 表示"可继续对话"，不是"正在跑"）。
 * 用户重新发言 ⇒ 可重开态回到 `active`（否则徽标会永久挂住）。
 *
 * 本函数只决定**该写成什么**，落盘与失败降级由调用方负责。
 *
 * @param message      本次落盘的消息
 * @param currentState 会话当前内存态
 * @returns 需要迁移到的状态；`null` = 保持不变
 */
export function resolveSessionStateAfterMessage(
  message: Pick<Message, 'role' | 'metadata' | 'finishReason'>,
  currentState: DataSessionStatus
): DataSessionStatus | null {
  if (message.role === 'user') {
    return REOPENABLE_STATES.has(currentState)
      ? DataSessionStatus.ACTIVE
      : null;
  }
  if (message.role !== 'assistant') return null;

  // P1-C4（2026-12-11）：档位判定收敛到 `resolveTurnDisposition`（与 `turn/end.finishReason`
  // 同一张表），本函数只负责「档 → DataSessionStatus」与幂等。
  const disposition = resolveTurnDisposition(turnEndReason(message));
  if (!disposition) return null;

  let next: DataSessionStatus | null = null;
  switch (disposition.sessionStatus) {
    case DataSessionStatus.REQUIRES_ACTION:
      next = DataSessionStatus.REQUIRES_ACTION;
      break;
    case DataSessionStatus.ERROR:
      next = DataSessionStatus.ERROR;
      break;
    case DataSessionStatus.PAUSED:
      next = DataSessionStatus.PAUSED;
      break;
    case DataSessionStatus.ACTIVE:
      // 2026-11-13：正常收尾 ⇒ 清掉上一轮留下的"待审批/已暂停/出错"标记
      // （审批通过后的续跑没有新的 user 消息，否则徽标永久挂住）。
      next = REOPENABLE_STATES.has(currentState)
        ? DataSessionStatus.ACTIVE
        : null;
      break;
    default:
      // 用户主动停止 / 未知原因 ⇒ 不做标记
      next = null;
  }
  // 幂等：已是目标态 ⇒ 不重复落盘/广播
  return next === currentState ? null : next;
}

/**
 * P1-2 / N-3：内存态（`DataSessionStatus`）→ 存储态（`SessionStatus`）显式映射。
 * 两套枚举值域相同但**不 cast**，避免任一侧新增成员时被静默吞掉。
 */
function toStoredSessionStatus(state: DataSessionStatus): SessionStatus {
  switch (state) {
    case DataSessionStatus.PAUSED:
      return SessionStatus.PAUSED;
    case DataSessionStatus.ERROR:
      return SessionStatus.ERROR;
    case DataSessionStatus.REQUIRES_ACTION:
      return SessionStatus.REQUIRES_ACTION;
    default:
      return SessionStatus.ACTIVE;
  }
}

/** 字符串摘要（djb2）：只用于判断"载荷是否变化"，不参与任何业务判定 */
function hashText(text: string): number {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return hash;
}

/**
 * 2026-12-11：落盘载荷签名（导出仅供单测）。
 *
 * 覆盖"正文 / blocks 类型序列 / metadata 键 / finishReason"——任一变化都视为**新载荷**，
 * 仍需追加（保留补写 metadata 的既有语义）；刻意**不含** `lastEventSeq`：
 * 该字段由本入口在写入过程中盖章，纳入会比对自己生成的差异，使幂等判定失效。
 */
export function messagePersistSignature(message: Message): string {
  const content = message.content;
  const contentSig =
    typeof content === 'string'
      ? `${content.length}:${hashText(content)}`
      : `json:${JSON.stringify(content ?? null).length}:${hashText(
          JSON.stringify(content ?? null)
        )}`;
  const blockSig = (message.blocks ?? [])
    .map((block) => (block as { type?: string }).type ?? '')
    .join(',');
  const metaKeys = Object.keys(message.metadata ?? {})
    .sort()
    .join(',');
  return `${contentSig}|${blockSig}|${metaKeys}|${message.finishReason ?? ''}`;
}

export class ChatMessagePersistence {
  /**
   * 2026-12-11：本进程已落盘消息的**载荷签名**（`sessionId → (messageId → signature)`）。
   *
   * 只用于"同一载荷不重复追加"；进程重启后清空（重启后的重写按原路径追加，
   * 避免误跳过真正的更新）。
   */
  private readonly persistedSignatures: Map<string, Map<string, string>> =
    new Map();

  /**
   * P0-3（2026-10-04，D-238 第 1 条）：持久化侧**单轮聚合**窗口（按会话累计工具结果载荷字符）。
   * 用户消息落盘 = 新用户轮 ⇒ 归零；由 `shrinkToolResultMessageForPersistence` 在累计超
   * `TURN_BUDGET_CHARS` 时对后续大块强制 spill（与上下文侧同预算、同文案）。
   */
  private readonly turnToolChars: Map<string, number> = new Map();

  /** SESS-09（2026-12-20）：会话删除时清理该会话的进程内登记（签名缓存 / 单轮聚合计数） */
  clearSessionState(sessionId: string): void {
    this.persistedSignatures.delete(sessionId);
    this.turnToolChars.delete(sessionId);
  }

  /**
   * S0（2026-12-11）：消息投影总线。
   *
   * 循环体（`ReActToolLoop` / `toolOrderPersist` / `toolResultPostProcess` / `StreamPipeline` /
   * `streamFinalize` / `sendMessageFlow`）只 `emit(event)`，本类作为**唯一订阅者**消费事件
   * 并调用既有写盘入口 ⇒ 写盘时机与字段来源不再散落在各调用点。
   */
  readonly projection = new MessageProjectionBus();

  constructor(private readonly deps: MessagePersistenceDeps) {
    // 唯一订阅者 = 本类：事件 → 既有写盘入口（与改造前逐处直调**行为 1:1**）
    this.projection.subscribe((event) => this.applyProjectionEvent(event));
  }

  /**
   * 投影事件 → 写盘入口的唯一分派点。
   *
   * 只做"事件种类 → 既有方法"的映射，**不含**任何业务判定（判定仍在被调方法内，
   * 避免第二套判据）；写盘失败由被调方法按既有语义记录（fire-and-forget 不阻断对话）。
   */
  private async applyProjectionEvent(
    event: MessageProjectionEvent
  ): Promise<void> {
    if (event.type === 'message/append') {
      await this.addAndPersistMessage(event.sessionId, event.message);
      return;
    }
    await this.updateMessageBlocks(
      event.sessionId,
      event.messageId,
      event.blocks,
      event.text
    );
  }

  async addAndPersistMessage(
    sessionId: string,
    message: Message,
    options?: { throwOnError?: boolean; forceRepersist?: boolean }
  ): Promise<void> {
    const deps = this.deps;
    // 2026-12-11（真机同 id 三行）：**磁盘写入幂等闸门**。
    // 内存侧按 id 收敛（下方 `session.messages.find`），磁盘却是追加写 —— 同一轮里
    // `StreamPipeline` / `streamMessageFlow` / `streamFinalize` 各调一次 ⇒ messages.jsonl
    // 出现同 id、同时间戳、同正文的多行（`session_mxitw1z40a7eaab3f7` 实测 3 行）。
    // 判据：**本次进程写过的同一 id + 同一载荷签名**才跳过；载荷真的变了（补 metadata /
    // 补 blocks）仍按旧路径追加，避免"跳过更新导致磁盘丢内容"。
    const signatures = this.persistedSignatures.get(sessionId) ?? new Map();
    this.persistedSignatures.set(sessionId, signatures);
    const initialSignature = messagePersistSignature(message);
    const previous = signatures.get(message.id);
    let alreadyPersisted =
      !options?.forceRepersist && previous === initialSignature;
    // 先登记再 await：并发（同一 tick 内多路调用）也不会重复追加
    signatures.set(message.id, initialSignature);
    // P1 修复（2026-08-15）：空正文消息告警；2026-08-20 升级为拦截（QQ 空响应事故）：
    // DeepSeek 对"历史含空 assistant 消息/连续多条 assistant"会直接返回空响应
    // （chunkCount=0, finishReason=stop）。若空 assistant 再落盘，污染逐轮累积，
    // 形成恶性循环（每轮都空）。故空正文 + 无 toolCalls/tool_call 块 + 无 text 块的
    // assistant 消息直接拒绝持久化（含工具活动的空 content 是合法 tool 轮次，仍允许）。
    // F3（2026-09-04）：放行条件从"顶层 tool_calls"扩到"blocks 含 tool_call"——
    // 工具轮次助手消息若仅以 block 承载 toolCall（无顶层 tool_calls 字段）会被误拒。
    if (shouldRejectEmptyAssistantMessage(message)) {
      const blockTypes = (message.blocks ?? []).map(
        (b) => (b as { type?: unknown }).type
      );
      // 工具轮次快照（含 tool_call 块）放行——事件溯源按 messageId 聚合，拒绝会造成
      // 中断/崩溃场景的孤立 assistant/tool_call 事件；真正的"终态真空"仍拦截。
      logger.warn('chat:空正文助手消息拒绝持久化（防历史污染）', {
        sessionId,
        messageId: message.id,
        blockTypes: blockTypes.filter(Boolean),
      });
      return;
    }
    // T2 / D-236（2026-10-02）：**持久化侧同口径改写**（spec `.trae/specs/tool-result-persistence-limit.md` §3.1）。
    // 此前限额只在上下文侧生效、持久化存原文 ⇒ 样本会话 `messages.jsonl` 30.43MB（单条 ≈14MB）；
    // 此处复用 `ToolResultPersister` 的**同一阈值与同一文案**（阈值经 `SINGLE_RESULT_LIMIT_CHARS` 单一事实源），
    // 使磁盘与上下文一致，全量仍可在 `tool-results/{toolCallId}.txt` 回读。
    // D-240（2026-10-02）：门禁**不再要求 `string`** —— 工具结果消息的 `content` 在生产是
    // `ContentBlock[]`（`MessageService.createToolResultMessage` 构造），原 `typeof === 'string'`
    // 门禁恒 false ⇒ 整条 T2 未生效。
    // P0-3（2026-10-04，D-238 第 1 条）：持久化侧单轮聚合窗口。
    if (message.role === 'user') this.turnToolChars.set(sessionId, 0);
    const turnAcc = { chars: this.turnToolChars.get(sessionId) ?? 0 };
    if (message.content !== undefined && message.content !== null) {
      try {
        const shrunk = await shrinkToolResultMessageForPersistence(
          {
            id: message.id,
            // 落盘文件名取 `Message.toolCallId`（生产实况）—— 与上下文侧 `normalizedToolCall.id`
            // 同名同物，避免同一结果在两侧各写一份文件
            toolCallId: message.toolCallId,
            content: message.content,
            metadata: message.metadata,
          },
          { turnAcc }
        );
        // 写回累计（无论本次是否改写都要记，供本轮后续消息判定）
        this.turnToolChars.set(sessionId, turnAcc.chars);
        if (shrunk.changed) {
          message.content = shrunk.content as Message['content'];
          // D-238 第 2 条（2026-10-02）：回写落盘路径/长度，与上下文侧 `metadata.toolResultPath`
          // /`toolResultFullChars` 同字段。
          message.metadata = {
            ...(message.metadata ?? {}),
            toolResultPath: shrunk.toolResultPath,
            toolResultFullChars: shrunk.toolResultFullChars,
          };
        }
      } catch (e) {
        // CS03（落盘失败最小回退）：全量落盘是本机 IO，失败概率极低；失败时**保留原文**
        handleError(e, {
          module: 'chat:manager',
          action: 'shrinkToolResultBeforePersist',
          context: { sessionId, messageId: message.id },
        }).catch(() => {});
      }
    }
    const session = deps.chatSessions.get(sessionId);
    // D5 消息级模型落盘兜底：assistant 消息未携带 model 时，回填会话当前模型
    if (
      message.role === 'assistant' &&
      !message.metadata?.model &&
      session?.metadata?.model
    ) {
      message.metadata = {
        ...(message.metadata ?? {}),
        model: session.metadata.model,
      };
    }
    // SESS-15（2026-12-20）：签名必须在载荷改写（工具结果缩容 / model 回填）**之后**重算。
    // 原实现只按改写前签名判重 ⇒ 这两类消息二次落盘时判为「新载荷」而重复追加同 id 多行。
    const finalSignature = messagePersistSignature(message);
    if (finalSignature !== initialSignature) {
      if (!options?.forceRepersist && previous === finalSignature) {
        alreadyPersisted = true;
      }
      signatures.set(message.id, finalSignature);
    }
    if (session) {
      // B4（2026-08-23）：流式结束复用占位对象——updateMessageBlocks 已创建同 id 占位
      //（前端 messageId 透传），此处更新该对象而非新建 push，避免内存/磁盘双条同 id
      const existing = session.messages.find((m) => m.id === message.id);
      if (existing) {
        Object.assign(existing, message);
        message = existing;
      } else {
        session.messages.push(message);
      }
      session.updatedAt = new Date();
      session.metadata.lastActivityAt = new Date();
      session.metadata.totalMessages = session.messages.length;
      // P1-2（2026-11-06）：等待审批 ⇒ `requires_action`（含跨重启落盘）
      this.syncConversationState(session, message);
      // 会话恢复后清除崩溃标记（正常使用说明已恢复）
      if (session.metadata.crashRecovery) {
        delete session.metadata.crashRecovery;
        delete session.metadata.crashedAt;
        delete session.metadata.lastActivityBeforeCrash;
      }
    }
    const persistPromise = (async () => {
      // 2026-12-21（P0-1 空回复修复）：同一载荷已落盘 ⇒ 不重复追加事件与投影行。
      // 终态收口会再次投递 `message/append`（见 streamFinalize）：未变化时由签名闸门跳过，
      // 变化时按新载荷追加；此处提前返回避免旧路径把同一批事件/耗时重复写一遍。
      if (alreadyPersisted) return;
      // M1 事件溯源：在 messages.jsonl 落盘前，先把消息追加到事件日志。
      // 复用 Migrator 的 convertMessage 逻辑（CS01 归一化），避免重复实现。
      // 事件追加失败不阻断主路径（CS03），只记日志。
      try {
        await this.appendEventsForMessage(sessionId, message);
      } catch (e) {
        // @ignore-catch — 事件日志写入失败不阻断消息落盘
        handleError(e, {
          module: 'chat:manager',
          action: 'appendEventsForMessage',
          context: { sessionId, messageId: message.id },
        }).catch(() => {});
      }
      // 2026-12-03（投影版本戳完备性）：`lastEventSeq` 此前只由 `updateMessageBlocks`
      // 盖章 ⇒ 用户 / 工具消息的投影行普遍无版本戳（真机 `session_mx750bpp9ba2bf2918`
      // 79 行中 76 行缺失）。重启装载后消息失去可折叠 seq ⇒ `deriveCompactionFold`
      // 只能取到助手消息的 seq，压缩区间边界不精确。
      // 事件已在上一步追加 ⇒ 以当前尾 seq 补齐；**已有值不覆盖**（助手消息的精确戳优先）。
      if (typeof message.lastEventSeq !== 'number') {
        try {
          message.lastEventSeq = await deps.getStreamTailSeq(sessionId);
        } catch {
          // @ignore-catch — 尾 seq 获取失败不阻断消息落盘（下次更新会再补戳）
        }
      }
      try {
        // BUG-H（2026-08-26）：透传 throwOnError——persistChatMessage 底层
        // 空 catch 已修复为可上抛，此处才能真正感知落盘失败
        // 2026-12-11：已落过盘则**不再追加**（幂等闸门，见方法头注释）
        if (!alreadyPersisted) {
          await persistChatMessage(deps.sessionGateway, sessionId, message, {
            throwOnError: options?.throwOnError,
          });
        }
      } catch (e) {
        // 写入失败 ⇒ 撤销登记，允许后续重试（不得把"没写成功"记成"已写"）
        signatures.delete(message.id);
        // 问题二-1（2026-08-26）：调用方要求落盘强一致时（如用户回答），
        // 失败必须上抛 → HTTP 层返回失败，前端可感知并重试；否则维持吞错降级
        if (options?.throwOnError) throw e;
        // @ignore-catch — 持久化失败不阻断主流程，由 handleError 统一记录
        handleError(e, {
          module: 'chat:manager',
          action: 'persistMessage',
          context: { sessionId },
        }).catch(() => {});
      }
    })();
    deps.pendingPersistPromises.add(persistPromise);
    // 完成后自动从集合中移除，避免内存泄漏
    persistPromise.finally(() =>
      deps.pendingPersistPromises.delete(persistPromise)
    );
    await persistPromise;
  }

  /**
   * P1-2 / N-3（2026-11-06）：把「回合收尾 / 用户重开」的会话状态**同步到存储**。
   *
   * 内存态与存储态是两套模型（`ChatSession.state` ⇄ `UnifiedSession.status`），
   * 本方法做一次显式映射（不 cast，避免两套枚举漂移被静默掩盖）。
   * 仅在**状态真的变化**时落盘；落盘失败只 warn（下次落消息会再同步，CS03）。
   */
  private syncConversationState(session: ChatSession, message: Message): void {
    const next = resolveSessionStateAfterMessage(message, session.state);
    // 2026-11-21（产品决策）：两条路径都要清掉「审批已过期（未执行）」标记，
    // 否则列表徽标会在两种情形下挂错：
    // ① 用户重新发言（新一轮开始）；
    // ② 本轮**新进入** requires_action（有了可回复的新卡，「上次已过期」不再是最新事实）。
    // 与状态写入合并为**一次**落盘，避免两次读改写互相覆盖。
    const enteringRequiresAction =
      next === DataSessionStatus.REQUIRES_ACTION &&
      session.state !== DataSessionStatus.REQUIRES_ACTION;
    const clearExpiredMarker =
      (message.role === 'user' || enteringRequiresAction) &&
      session.metadata.approvalExpiredAt !== undefined;
    if (clearExpiredMarker) {
      delete session.metadata.approvalExpiredAt;
      delete session.metadata.approvalExpiredInboxId;
    }
    if (!next && !clearExpiredMarker) return;
    if (next) session.state = next;
    void (async () => {
      try {
        const stored = await this.deps.sessionGateway.getSession(session.id);
        if (!stored) return;
        if (next) stored.status = toStoredSessionStatus(next);
        if (clearExpiredMarker && stored.metadata) {
          delete stored.metadata.approvalExpiredAt;
          delete stored.metadata.approvalExpiredInboxId;
        }
        await this.deps.sessionGateway.updateSession(stored);
        logger.info('会话状态已同步（回合收尾）', {
          sessionId: session.id,
          state: next ?? session.state,
          clearedApprovalExpired: clearExpiredMarker,
        });
        // 通知前端：客户端 `useNotificationSSE` 已订阅 `session:meta_updated`，
        // 会单条重取该会话并回填状态徽标（否则列表要等下次整表刷新才更新）。
        await notifySessionMetaUpdated(session.id);
      } catch (e) {
        logger.warn('会话状态落盘失败（下次落消息会再同步）', {
          sessionId: session.id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    })();
  }

  /**
   * 2026-11-13：消息**已落盘**（跳过 addAndPersistMessage）时，仍按最新 metadata 收敛会话状态。
   *
   * 真机 `session_mwdcivrue74d4838ff`：`streamFinalize` 把
   * `terminationReason='awaiting_approval'` 挂到出口消息时，该消息多已由工具轮次落盘
   * ⇒ 上面的状态同步不会执行，`session.json`/列表停在 `active`，审批期间看不到"待审批"。
   */
  syncStateForMessage(sessionId: string, message: Message): void {
    const session = this.deps.chatSessions.get(sessionId);
    if (!session) return;
    this.syncConversationState(session, message);
  }

  /**
   * M1 事件溯源：把消息转换为事件并追加到 per-session 事件日志。
   *
   * 流程：
   *   1. 获取 per-session EventLogStorage 实例（缓存）
   *   2. 首次使用时检测并迁移旧数据
   *   3. 复用 MessageToEventMigrator.convertMessage 转换
   *   4. 内存维护 toolCallId → seq 映射，回填 tool/result.callSeq
   *   5. 逐条 append（不批量，避免阻塞主路径）
   *
   * 失败处理：
   *   - append 返回 `session-dir-missing`：主动放弃（会话已被删除），不告警
   *   - append 返回其他失败：记 warn 日志，不抛错
   */
  async appendEventsForMessage(
    sessionId: string,
    message: Message
  ): Promise<void> {
    const deps = this.deps;
    const kernelSession = deps.isKernelSession
      ? await deps.isKernelSession(sessionId)
      : false;
    const eventLog = deps.getOrCreateEventLog(sessionId);

    // 首次使用时检测是否需要迁移旧数据（内核承载会话不得反向写旧 events.jsonl）
    if (!kernelSession && !eventLog.exists()) {
      const migrator = new MessageToEventMigrator(
        eventLog,
        sessionId,
        resolveWorktreeHash()
      );
      if (migrator.needsMigration()) {
        logger.info('chat:manager 自动触发事件日志迁移', { sessionId });
        const result = await migrator.migrate();
        logger.info('chat:manager 迁移完成', {
          sessionId,
          migrated: result.migrated,
          generated: result.generated,
          errors: result.errors.length,
        });
      }
    }

    // 2026-12-05：重放幂等前置 —— 先把已落盘事件里的 toolCallId / 终态结果集合重建出来，
    // 供下方过滤使用。该重建按会话只扫一次（`_toolCallSeqMapRebuilt` 去重）。
    await deps.rebuildToolCallSeqMap(sessionId);

    // P3-7a（2026-09-02）：批量事件在逐条 append 时统一归 0，由 append 在 mutex 内
    // 原子分配 seq——替换"getTailSeq + 1"起点，根治与实时流事件并发读同一 tailSeq 的 duplicate-seq。
    // convertMessage 生成的临时 seq（0 起）仅用于过滤与类型判定，不作为最终 seq。
    const migrator = new MessageToEventMigrator(
      eventLog,
      sessionId,
      resolveWorktreeHash()
    );
    const { events } = migrator.convertMessage(message, 0, Date.now());

    // 2026-12-05：回填 `toolName` —— TAOR / 实时持久化路径创建的工具消息 metadata
    // 只有 `toolResultState` / `toolCallId`，不含工具名 ⇒ 事件被诊断侧记成 `unknown`。
    // 以 `assistant/tool_call.name` 重建的映射为准（懒重建已在上方执行）。
    for (const event of events) {
      if (event.type !== 'tool/result') continue;
      const data = event.data as { toolCallId?: string; toolName?: string };
      if (!data.toolName && data.toolCallId) {
        const name = deps.toolCallNameMap.get(data.toolCallId);
        if (name) data.toolName = name;
      }
    }

    // 修复（P0-根因修复，替代 tailSeq>0 的宽泛判断）：
    // 只有明确带 __streamedEventsWritten 标记的消息才跳过完整 text/thinking 事件，
    // 避免流式 chunk 与完整正文双份写入导致前端回放重复。
    const hasStreamedMarker = Boolean(
      (message.metadata as Record<string, unknown> | undefined)
        ?.__streamedEventsWritten
    );
    // N-59 修复（2026-09-24）：标记是**传递值**，实测会在落盘路径上丢失 ——
    // 按 CS02 改问**事件层事实**：该 messageId 是否已写过正文。
    const streamedTextWritten =
      message.role === 'assistant' &&
      (deps.hasStreamedTextForMessage
        ? deps.hasStreamedTextForMessage(sessionId, message.id)
        : eventLog.hasStreamedTextForMessage(message.id));
    // N-6（2026-11-06）：续跑路径**只**实时写了 tool_call 事件（没有流式正文事件）——
    // 此时只过滤 tool_call，正文/思考事件仍要照常写（否则续跑轮的可见正文丢失）。
    const toolCallsWritten = Boolean(
      (message.metadata as Record<string, unknown> | undefined)
        ?.__toolCallsWritten
    );
    let filteredEvents = events;
    if (
      (hasStreamedMarker || streamedTextWritten || toolCallsWritten) &&
      message.role === 'assistant'
    ) {
      const before = events.length;
      const skipText = hasStreamedMarker || streamedTextWritten;
      const skipToolCalls = skipText || toolCallsWritten;
      // P0-fix-4（2026-08-23）：流式路径已实时写入 tool_call 事件（工具循环内 tool_start 时），
      // 落盘时同样过滤 assistant/tool_call，避免与实时写入的事件重复（按 id 去重靠过滤实现）。
      filteredEvents = events.filter(
        (e) =>
          !(
            skipText &&
            (e.type === 'assistant/text' ||
              // F-2（2026-09-02）：流式 text 已以 text-batch 聚合事件实时写入，
              // 最终落盘同样过滤，避免与完整正文双份写入
              e.type === 'assistant/text-batch' ||
              e.type === 'assistant/thinking')
          ) && !(skipToolCalls && e.type === 'assistant/tool_call')
      );
      const removed = before - filteredEvents.length;
      if (removed > 0) {
        logger.debug(
          'chat:appendEventsForMessage 过滤流式已写过的 text/thinking/tool_call 事件',
          {
            sessionId,
            messageId: message.id,
            hasStreamedMarker,
            removedCount: removed,
            remainingTypes: filteredEvents.map((e) => e.type),
          }
        );
      }
    }

    // 2026-12-05：确定性幂等过滤 —— 已落盘的 tool_call / 终态 tool/result 不再重复写入。
    // 仅靠内容指纹窗口在压缩 / 正文改写场景会失配（真机 12-04 仍出现 147 条重复结果）。
    const beforeDedupe = filteredEvents.length;
    filteredEvents = filterAlreadyPersistedToolEvents(
      filteredEvents,
      deps.toolCallSeqMap,
      deps.toolResultCallIds
    );
    if (filteredEvents.length !== beforeDedupe) {
      logger.debug(
        'chat:appendEventsForMessage 跳过已落盘的工具事件（重放幂等）',
        {
          sessionId,
          messageId: message.id,
          removed: beforeDedupe - filteredEvents.length,
        }
      );
    }

    // T2.2（2026-08-23）：重启后 _toolCallSeqMap 为空，tool/result.callSeq 未指定时
    // 从 events 懒重建映射（每个会话一次，结果缓存），避免 -1/0 占位影响前端 callSeq 配对。
    const needsRebuild = filteredEvents.some(
      (e) =>
        e.type === 'tool/result' &&
        !((e.data as { callSeq: number }).callSeq > 0)
    );
    if (needsRebuild) await deps.rebuildToolCallSeqMap(sessionId);

    // 逐条追加
    for (const event of filteredEvents) {
      // P3-7a：seq 归 0 交由 append 在 mutex 内原子分配（根治并发 duplicate-seq）
      event.seq = 0;
      // tool/result 的 callSeq 未指向具体调用（0/-1）→ 从 map 回填真实 tool_call 事件 seq（A1 闭环）。
      // 2026-12-06：不再只认 `-1`；映射缺失时保持 -1 并告警 —— 绝不交给存储层填成
      // "事件自身 seq"（那会让前端按 callSeq 配对错位，真机 session_mxaxhbevc6e723c708）。
      if (event.type === 'tool/result') {
        const data = event.data as { callSeq: number; toolCallId: string };
        if (!(data.callSeq > 0)) {
          const resolved = deps.toolCallSeqMap.get(data.toolCallId);
          if (resolved && resolved > 0) {
            data.callSeq = resolved;
          } else {
            data.callSeq = -1;
            logger.warn(
              'chat:tool/result.callSeq 无法回填（对应 tool_call 事件缺失）',
              {
                sessionId,
                toolCallId: data.toolCallId,
                messageId: message.id,
              }
            );
          }
        }
      }
      const result = deps.appendEventChecked
        ? await deps.appendEventChecked(sessionId, event)
        : await eventLog.append(event);
      // tool_call 事件分配后回填 map（用 append 返回的真实 seq，前端按 callSeq 配对）
      if (event.type === 'assistant/tool_call' && result.ok) {
        const data = event.data as { toolCallId?: string; name?: string };
        if (data.toolCallId) {
          deps.toolCallSeqMap.set(data.toolCallId, result.tailSeq);
          // 2026-12-05：同步登记工具名 —— 后续同会话的 tool/result 回填依赖此映射
          //（懒重建每会话只扫一次，看不到本方法刚写入的 tool_call）。
          if (data.name) {
            deps.toolCallNameMap.set(data.toolCallId, data.name);
          }
        }
      }
      // 2026-12-05：终态 tool/result 成功落盘后登记，供本次会话后续重放幂等跳过。
      if (event.type === 'tool/result' && result.ok) {
        const data = event.data as { toolCallId?: string; result?: unknown };
        if (data.toolCallId && !isAwaitingApprovalPayload(data.result)) {
          deps.toolResultCallIds.add(data.toolCallId);
        }
      }
      if (
        !result.ok &&
        // TB-14/E1-a：会话已被外部进程删除 ⇒ 主动放弃落盘，非真实写失败（不告警/不触发对账）
        result.reason !== 'session-dir-missing'
      ) {
        // A-7（2026-08-23）：写事件失败 → 投影消息打 pendingRepair 标记 + 触发该会话对账。
        logger.warn('chat:manager 事件追加失败，标记投影消息 pendingRepair', {
          sessionId,
          messageId: message.id,
          seq: event.seq,
          type: event.type,
          reason: result.reason,
        });
        message.metadata = {
          ...(message.metadata ?? {}),
          pendingRepair: true,
        };
        deps.requestReconcile(sessionId, eventLog);
      }
    }

    // TR-14-A（2026-09-22）：回合级耗时落事件（**真实墙钟** = 流式开始 → 完成）。
    const timingData = buildAssistantTimingData(message);
    if (timingData) {
      const timingEvent: LiriEvent = {
        type: 'metric/timing',
        seq: 0, // 由 append 在 mutex 内原子分配（P3-7a）
        time: Date.now(),
        sessionId,
        data: timingData,
      };
      const timingResult = deps.appendEventChecked
        ? await deps.appendEventChecked(sessionId, timingEvent)
        : await eventLog.append(timingEvent);
      if (!timingResult.ok) {
        logger.warn('metric/timing 事件追加失败（回合级耗时）', {
          sessionId,
          messageId: message.id,
          reason: timingResult.reason,
        });
      }
    }
  }

  /**
   * 更新消息的 blocks 结构并持久化
   * 使用 storage.updateMessage 按 ID 替换，避免重复追加
   */
  async updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string
  ): Promise<void> {
    const deps = this.deps;
    // T1.1（2026-08-23）：落盘前对同 toolCallId 的 tool_call 块合并去重（终态优先 + 保留首非空 arguments），
    // 与前端 SaveQueue 同策略；对历史污染数据 + SSE 重复发送产生的重复做防御兜底。
    blocks = dedupeToolCallBlocks(blocks);
    const session = deps.chatSessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    let message = session.messages.find((m) => m.id === messageId);

    if (!message) {
      // P1-6（N2/B4，2026-08-23）：前端 id 未命中时**不再取"最后一条 assistant"**——
      // 前端传入的 messageId 即事件 messageId，必须按它直接创建占位（id 与事件侧一致），
      // 否则投影消息 id ≠ 事件 messageId，§5.1 按消息对位失败。
      logger.debug(
        'updateMessageBlocks: 前端 id 未命中，按 messageId 创建占位',
        {
          sessionId,
          messageId,
          blockCount: blocks.length,
        }
      );
      message = deps.createAssistantMessage('', { sessionId, id: messageId });
      if (text !== undefined) message.content = text;
      message.blocks = blocks;
      message.createdAt = new Date();
      message.updatedAt = new Date();
      // B19 P1-C（2026-12-15）：占位创建是空 assistant 绕过落盘拒绝的**唯一入口**
      // （前端 SaveQueue / blocks 回写先于 assistant 消息创建到达）。空正文且无工具调用
      // 的助手消息不得进入内存历史（否则每轮发送前都要被 history_sanitize 丢弃）。
      if (shouldRejectEmptyAssistantMessage(message)) {
        logger.debug('updateMessageBlocks: 空正文助手消息跳过占位创建', {
          sessionId,
          messageId,
          blockTypes: blocks.map((b) => b.type).filter(Boolean),
        });
        return;
      }
      session.messages.push(message);
      await persistChatMessage(deps.sessionGateway, sessionId, message);
      return;
    } else {
      logger.debug('updateMessageBlocks: 前端 id 直接命中', {
        sessionId,
        messageId,
        blockCount: blocks.length,
      });
    }

    // P0-1②（2026-10-04）：无工具回合终稿修复时，content 必须与 blocks 同步
    // （否则导出 / 下一轮上下文仍读到修复前的旧文本）
    // 2026-12-11：**改动前**快门投影载荷，用于判定本次回写是否真的改变了投影。
    // 真机 `session_mxiuip534c9f298ae0`：流末 finalSave（chat-message-stream）与去抖
    // SaveQueue（chat-history）会对同一消息连发两次**相同 blocks** ⇒ 旧实现每发一次都
    // 追加一整行（messages.jsonl 同 id 3 行，最后一行还是丢了 finishReason 的残缺快照）。
    const previousProjection = projectionPayload(message);
    // L-修复（2026-08-23）：content 为空但 blocks 含 text 时聚合 text 到 content。
    // 规则单点实现见 `pickMoreCompleteContent`（`@modules/utils/common`），读路径同源。
    const nextContent = text !== undefined ? text : message.content;
    const rawContent = typeof nextContent === 'string' ? nextContent : '';
    const blocksText = blocks
      .filter(
        (b) =>
          b.type === 'text' &&
          typeof b.content === 'string' &&
          (b.content as string).trim().length > 0
      )
      .map((b) => b.content as string)
      .join('')
      .trim();
    const content = pickMoreCompleteContent(rawContent, blocksText);
    // B19 P1-C：回写不得把已有消息退化成空 assistant（空正文 + 无工具调用）。
    if (
      shouldRejectEmptyAssistantMessage({
        ...message,
        content,
        blocks,
      } as Message)
    ) {
      logger.debug('updateMessageBlocks: 空正文助手消息跳过回写', {
        sessionId,
        messageId: message.id,
        blockTypes: blocks.map((b) => b.type).filter(Boolean),
      });
      return;
    }
    if (text !== undefined) message.content = text;
    message.blocks = blocks;
    session.updatedAt = new Date();
    session.metadata.lastActivityAt = new Date();
    if (projectionPayload(message, content) === previousProjection) {
      // 载荷（正文 / blocks / metadata / finishReason）**逐字节等价** ⇒ 无需落盘。
      // 此前即使载荷不变也会刷新 `lastEventSeq` 并追加一行"只有版本戳不同"的快照，
      // 属纯写放大（同 id 多行的第二来源）。
      logger.debug('updateMessageBlocks: 投影载荷无变化，跳过落盘', {
        sessionId,
        messageId: message.id,
        requestedId: messageId,
        blockCount: blocks.length,
      });
      return;
    }
    // 2026-12-11：投影正文回写内存 —— 否则内存与磁盘正文分叉，下一次
    // `addAndPersistMessage` 仍按旧正文落盘。
    message.content = content;
    // P1-6（G8/N11）：投影版本戳 lastEventSeq = 写盘时刻的会话全局事件 seq。
    let lastEventSeq: number | undefined;
    try {
      lastEventSeq = await deps.getStreamTailSeq(sessionId);
      message.lastEventSeq = lastEventSeq;
    } catch {
      // @ignore-catch — tailSeq 获取失败不阻断 blocks 落盘
    }
    // 2026-12-11：走**唯一构造点**（与 `persistChatMessage` 同口径），修复"回写行
    // 丢掉 finishReason / startedAt"的字段倒退。
    const unifiedMessage = buildUnifiedMessage(sessionId, message, {
      content,
      lastEventSeq,
    });
    try {
      // P0 修复（2026-08-14 排查）：必须用实际消息 id（msg-xxx）而非调用方传入的
      // 前端 UUID。原实现 storage.updateMessage 按 UUID 查找 → 找不到 idx 静默 return
      // → blocks 永不落盘。
      await deps.sessionGateway.updateMessage(
        sessionId,
        message.id,
        unifiedMessage
      );
      logger.debug('updateMessageBlocks: blocks 已提交落盘', {
        sessionId,
        messageId: message.id,
        requestedId: messageId,
        blockCount: blocks.length,
      });
      // 2026-12-11：增量写语义 = 同 id 追加新快照（旧行仍在文件里），读侧后写覆盖
      // 保证正确性；但**回合收尾后的回写**（流已结束）不会再触达 `streamFinalize`
      // 的折叠入口 ⇒ 磁盘永久留着同 id 多行。此处按"非流式才折叠"补齐收尾：
      // `foldMessageProjection` 在无重复快照时是 no-op，不产生额外全量重写。
      if (!deps.isStreaming(sessionId)) {
        void deps.sessionGateway
          .foldMessageProjection(sessionId)
          .catch((err: unknown) => {
            logger.warn('updateMessageBlocks: 折叠重复快照失败（不影响回写）', {
              sessionId,
              messageId: message.id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
    } catch (err) {
      // 更新失败不应影响主消息流
      handleError(err, {
        module: 'chat:manager',
        action: 'updateMessage_appendAssistant',
      });
    }
  }
}

/**
 * 投影载荷快照（正文 / blocks / metadata / finishReason）——只用于判断"回写是否真的
 * 改变了投影"，不参与业务判定。
 *
 * 刻意**不含** `lastEventSeq`：该字段由写盘入口按"当前尾 seq"盖章，纳入会让
 * "同一份 blocks 连发两次"恒判为变化（真机同 id 多行的直接成因）。
 */
function projectionPayload(message: Message, contentOverride?: string): string {
  return JSON.stringify({
    content: contentOverride ?? message.content,
    blocks: message.blocks ?? null,
    metadata: message.metadata ?? null,
    finishReason: message.finishReason ?? null,
  });
}
