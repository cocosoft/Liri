/**
 * ChatMessagePersistence 顶部类型/纯函数与投影载荷辅助（P2 切片 13 / issue #1509 自 messagePersistence.ts 抽出）
 */
import type { Message } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import { DataSessionStatus } from '@modules/session/types/session.js';
import { SessionStatus } from '@modules/session/types/UnifiedSession';
import type { EventLogStorage, SessionGateway } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import { isEmptyAssistantWithoutToolCalls } from '../services/ChatHelper';
import { resolveTurnDisposition } from '../terminationOutput';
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
export function turnEndReason(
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
export function toStoredSessionStatus(state: DataSessionStatus): SessionStatus {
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
export function hashText(text: string): number {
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

/**
 * 投影载荷快照（正文 / blocks / metadata / finishReason）——只用于判断"回写是否真的
 * 改变了投影"，不参与业务判定。
 *
 * 刻意**不含** `lastEventSeq`：该字段由写盘入口按"当前尾 seq"盖章，纳入会让
 * "同一份 blocks 连发两次"恒判为变化（真机同 id 多行的直接成因）。
 */
export function projectionPayload(
  message: Message,
  contentOverride?: string
): string {
  return JSON.stringify({
    content: contentOverride ?? message.content,
    blocks: message.blocks ?? null,
    metadata: message.metadata ?? null,
    finishReason: message.finishReason ?? null,
  });
}
