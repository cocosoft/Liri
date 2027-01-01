// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 审批恢复路径的消息顺序修复（P0-2，2026-11-06）
 *
 * **真机问题**：回合以 `awaiting_approval` 收尾时会追加一条"⏸ 有工具调用正在等待你的审批…"
 * 的 assistant 消息；批准后 `resumeStream` 重放工具并把结果追加到末尾 ⇒ 送给模型的序列变成
 *   `assistant(tool_calls) → assistant(等待提示) → tool(result)`
 * 违反 Chat Completions 协议（`tool` 必须紧跟声明其 `tool_call_id` 的 assistant 消息），
 * provider 直接 400：`Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`。
 *
 * **处置**：只调整**顺序**，不丢业务内容 —— 把每个 `tool` 结果移到其 owner assistant 之后；
 * 找不到 owner 的 `tool` 消息对模型无意义（也必然 400），直接剔除。
 */

// 2026-11-25：声明取值时统一归一到 OpenAI 形状 —— 兼容 TAOR 落盘的 `{id,name,arguments}`
import { normalizeToolCallDeclarations } from '../utils/toolCallDeclarations.js';
import { unwrapNestedToolResultText } from '@openliri/infra/utils/toolContract';

/** 参与排序的最小消息形状（与 `apiMessages` 结构兼容） */
export interface OrderableChatMessage {
  role?: string;
  tool_calls?: Array<{ id?: unknown }>;
  tool_call_id?: string;
}

/** 收集 assistant 声明的 tool_call_id → 该 assistant 在数组中的下标 */
function collectOwners(
  messages: readonly OrderableChatMessage[]
): Map<string, number> {
  const owners = new Map<string, number>();
  messages.forEach((m, i) => {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) return;
    for (const tc of m.tool_calls) {
      if (typeof tc?.id === 'string' && tc.id) owners.set(tc.id, i);
    }
  });
  return owners;
}

/** 是否已满足「每个 tool 都紧跟其 owner assistant」 */
function isProtocolOrderValid(
  messages: readonly OrderableChatMessage[],
  owners: Map<string, number>
): boolean {
  let currentOwner: number | null = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'tool') {
      const owner = m.tool_call_id ? owners.get(m.tool_call_id) : undefined;
      if (owner === undefined || currentOwner !== owner) return false;
      continue;
    }
    currentOwner =
      m.role === 'assistant' &&
      Array.isArray(m.tool_calls) &&
      m.tool_calls.some((tc) => typeof tc?.id === 'string' && tc.id)
        ? i
        : null;
  }
  return true;
}

/**
 * 把 `tool` 消息移动到其 `tool_calls` 声明者之后；无 owner 的 `tool` 消息剔除。
 *
 * 已是合法顺序时**原样返回同一引用**（调用方可据此跳过额外处理）。
 *
 * @param messages 待发送给模型的消息列表（按原顺序）
 * @returns 合法顺序的消息列表
 */
export function orderToolResultsAfterOwners<T extends OrderableChatMessage>(
  messages: readonly T[]
): readonly T[] {
  const owners = collectOwners(messages);
  if (isProtocolOrderValid(messages, owners)) return messages;

  const toolsByOwner = new Map<number, T[]>();
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    const owner = m.tool_call_id ? owners.get(m.tool_call_id) : undefined;
    if (owner === undefined) continue; // 无 owner ⇒ 对模型无意义，剔除
    const list = toolsByOwner.get(owner) ?? [];
    list.push(m);
    toolsByOwner.set(owner, list);
  }

  const out: T[] = [];
  messages.forEach((m, i) => {
    if (m.role === 'tool') return; // 已随 owner 输出
    out.push(m);
    const tools = toolsByOwner.get(i);
    if (tools) out.push(...tools);
  });
  return out;
}

// ---------------------------------------------------------------------------
// N-15（2026-11-06 真机）：审批占位结果的识别
//
// **问题**：工具调用被安全门拦成"待审批"时，会先落一条 `awaiting_approval` 的 tool 结果；
// 批准后续跑**重放**同一调用并落第二条真实结果 ⇒ 同一 `tool_call_id` 被应答两次 ⇒ provider
// 400 `Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`。
// 续跑入口本应用「剔除占位、只留重放结果」，但原判定只认**顶层 `toolCallId`** 与
// **`content` 为数组时的 block.toolCallId**，而占位消息的三种常见形态都会漏判：
//   ① `tool_call_id` 只在 `metadata.toolCallId`（持久化读回的形状）；
//   ② `content` 是 **JSON 字符串**（续跑内 ReAct 循环写回的形状），不是数组；
//   ③ 两者皆无、仅顶层 `toolCallId`（原实现已覆盖）。
// 故此处把"取 tool_call_id"收敛为**单一实现**（三处来源 + 字符串 content 解析）。
// ---------------------------------------------------------------------------

/** 参与「占位结果识别」的最小消息形状 */
export interface ToolResultCarrierMessage {
  role?: string;
  content?: unknown;
  /** API 形状的应答字段（快照/请求消息里是 snake_case，与会话模型的 `toolCallId` 并存） */
  tool_call_id?: string;
  toolCallId?: string;
  metadata?: { toolCallId?: unknown };
}

/** 从 `content`（数组或 JSON 字符串）里的 `tool_result` 块读出 toolCallId */
function readToolCallIdFromContent(content: unknown): string | undefined {
  let blocks: unknown = content;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    // 纯文本结果（工具原始输出）不做 JSON 解析：只尝试 `[` / `{` 开头的结构化载荷
    if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return undefined;
    try {
      blocks = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(blocks)) return undefined;
  for (const raw of blocks) {
    const b = raw as { type?: unknown; toolCallId?: unknown };
    if (
      b?.type === 'tool_result' &&
      typeof b.toolCallId === 'string' &&
      b.toolCallId
    ) {
      return b.toolCallId;
    }
  }
  return undefined;
}

/**
 * 取 tool 结果消息对应的 tool_call_id（API 形状 → 会话形状 → `metadata.toolCallId` → 内容块）。
 *
 * 2026-11-30（S2-b-1 口径 B）：补上 `tool_call_id`（snake）—— 映射后的请求消息与
 * 挂起快照里的 tool 消息都是 API 形状，原实现只认 camel/metadata/内容块 ⇒
 * 对这类消息「按 id 去重」与「剔除重放占位」双双失效（同一 call 应答两次 ⇒ provider 400）。
 */
export function toolResultCallIdOf(
  message: ToolResultCarrierMessage
): string | undefined {
  if (typeof message.tool_call_id === 'string' && message.tool_call_id) {
    return message.tool_call_id;
  }
  if (typeof message.toolCallId === 'string' && message.toolCallId) {
    return message.toolCallId;
  }
  const fromMeta = message.metadata?.toolCallId;
  if (typeof fromMeta === 'string' && fromMeta) return fromMeta;
  return readToolCallIdFromContent(message.content);
}

/**
 * 该 `tool` 消息是否是**待重放调用的旧占位结果**（须在发给模型前剔除）。
 *
 * 判定口径：`role==='tool'` 且其 `tool_call_id` 落在 `replayIds`（本次续跑会重放的调用集合）。
 * 落盘侧**保留**两条（"提交过审批" → "批准后实际结果"）作为审计轨迹，只在发送前剔除。
 */
export function isReplayedToolResult(
  message: ToolResultCarrierMessage,
  replayIds: ReadonlySet<string>
): boolean {
  if (message.role !== 'tool') return false;
  const id = toolResultCallIdOf(message);
  return id !== undefined && replayIds.has(id);
}

/**
 * 取 assistant 消息**声明的** `tool_calls`。
 *
 * 两种载体：持久化的 `metadata.tool_calls`，与事件派生消息的**顶层** `tool_calls`（§31.4 观察项）。
 * 只认前者会让"重启后由事件重建的会话"丢失全部声明 ⇒ 其 tool 结果变成孤立消息（必然 400），
 * 故此处收敛为单一取值入口。
 */
export function declaredToolCallsOf(message: {
  metadata?: { tool_calls?: unknown };
  tool_calls?: unknown;
}): Array<Record<string, unknown>> | undefined {
  const fromMeta = message.metadata?.tool_calls;
  if (Array.isArray(fromMeta) && fromMeta.length > 0) {
    return normalizeToolCallDeclarations(fromMeta);
  }
  const fromTop = message.tool_calls;
  if (Array.isArray(fromTop) && fromTop.length > 0) {
    return normalizeToolCallDeclarations(fromTop);
  }
  return undefined;
}

/**
 * 同一 `tool_call_id` 只保留**最后一条** `tool` 应答（N-15）。
 *
 * 为什么必须去重：审批链路会为同一调用先后落两条结果——① 待审批占位（`awaiting_approval`）、
 * ② 批准后重放的真实结果。跨**多次**审批续跑时，历史里这类"一对二"会累积；而
 * `isReplayedToolResult` 只能剔除**本次**要重放的调用（`replayIds`），对"往次审批"留下的
 * 重复无能为力 ⇒ 同一 call 被应答两次 ⇒ provider 400。
 *
 * 保留**最后一条**的理由：真实结果总在占位之后（先"提交过审批"，后"批准后执行"）。
 * 无重复时**原样返回同一引用**（零开销，与 {@link orderToolResultsAfterOwners} 一致）。
 */
export function dedupeToolResults<T extends ToolResultCarrierMessage>(
  messages: readonly T[]
): readonly T[] {
  const lastIndexByCallId = new Map<string, number>();
  messages.forEach((m, i) => {
    if (m.role !== 'tool') return;
    const id = toolResultCallIdOf(m);
    if (id !== undefined) lastIndexByCallId.set(id, i);
  });

  const drop = new Set<number>();
  messages.forEach((m, i) => {
    if (m.role !== 'tool') return;
    const id = toolResultCallIdOf(m);
    if (id === undefined) return;
    const last = lastIndexByCallId.get(id);
    if (last !== undefined && last !== i) drop.add(i);
  });
  if (drop.size === 0) return messages;

  return messages.filter((_, i) => !drop.has(i));
}

// ---------------------------------------------------------------------------
// S2-b-1（2026-11-30，口径 B）：审批续跑的**统一输入归一**
//
// 会话重建（`session.messages`）与「调用级挂起」快照（`SuspendedCallContext.apiMessages`）
// 两条路径必须产出同一份"交给模型的输入"：投影形状统一后，走同一个
// 过滤（剔除本次重放的旧占位）→ 去重 → 顺序修正。命中前提是两者**逐字节相等**，
// 因此不允许任何一侧另写一份实现。
// ---------------------------------------------------------------------------

/** 会话持久化消息的**最小字段面**（结构兼容 `Message`；本模块不反向依赖会话模型，便于单测） */
export interface PersistedChatMessage {
  role: string;
  content: unknown;
  toolCallId?: string;
  tool_calls?: unknown;
  metadata?: { toolCallId?: unknown; tool_calls?: unknown };
}

/**
 * 会话消息 → 发送给模型的 API 消息（**纯形状投影**，不做过滤/排序）。
 *
 * 原内联于 `streamResume.resume`；外移原因见上方 S2-b-1 段注释。
 */
export function sessionMessagesToApiMessages(
  messages: readonly PersistedChatMessage[]
): Array<Record<string, unknown>> {
  return messages.map((m) => {
    // N-15：`tool_call_id` 不能只看顶层字段（占位结果把它放在 `metadata.toolCallId`
    // 或 `content` 的块里）⇒ 统一走 `toolResultCallIdOf`，否则去重无法配对。
    const toolCallId = m.role === 'tool' ? toolResultCallIdOf(m) : m.toolCallId;
    // N-15：声明方必须原样带给 provider（`metadata.tool_calls` 为空时回落到顶层
    // `tool_calls`，否则其 tool 结果全成孤立消息 ⇒ 400）。
    const declaredToolCalls =
      m.role === 'assistant' ? declaredToolCallsOf(m) : undefined;
    const rawContent =
      typeof m.content === 'string'
        ? m.content
        : m.content === undefined || m.content === null
          ? ''
          : JSON.stringify(m.content);
    // #2823：持久化工具结果正文可能包成 `[{"type":"tool_result","value":...}]`
    // （JSON 字符串或数组）；直接回灌模型会让已完成结果不可读，模型误以为未执行而重调。
    const content =
      m.role === 'tool' ? unwrapNestedToolResultText(rawContent) : rawContent;
    return {
      role: m.role,
      content,
      ...(declaredToolCalls ? { tool_calls: declaredToolCalls } : {}),
      ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    };
  });
}

/** #2823：重复快照（同一 assistant 声明相同 tool_calls）只保留一条，避免模型上下文重复声明。 */
function dedupeAssistantDeclarations<T extends OrderableChatMessage>(
  messages: readonly T[]
): readonly T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      const ids = m.tool_calls
        .map((tc) => (typeof tc?.id === 'string' ? tc.id : ''))
        .filter(Boolean);
      if (ids.length > 0) {
        const sig = [...ids].sort().join('|');
        if (seen.has(sig)) continue;
        seen.add(sig);
      }
    }
    out.push(m);
  }
  return out.length === messages.length ? messages : out;
}

/** #2823：同一 owner 下的 tool 结果按 assistant tool_calls 声明顺序重排。 */
export function reorderToolResultsByDeclaration<
  T extends OrderableChatMessage & {
    tool_call_id?: string;
    toolCallId?: string;
    metadata?: { toolCallId?: unknown };
  },
>(messages: readonly T[]): readonly T[] {
  const out = [...messages];
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    const order = new Map<string, number>();
    m.tool_calls.forEach((tc, idx) => {
      if (typeof tc?.id === 'string' && tc.id) order.set(tc.id, idx);
    });
    if (order.size === 0) continue;
    let j = i + 1;
    const tools: T[] = [];
    while (j < out.length && out[j]?.role === 'tool') {
      tools.push(out[j]!);
      j++;
    }
    if (tools.length <= 1) continue;
    const sorted = tools
      .map((t, idx) => ({
        t,
        idx,
        ord: order.get(toolResultCallIdOf(t) ?? '') ?? Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => a.ord - b.ord || a.idx - b.idx)
      .map((x) => x.t);
    for (let k = 0; k < sorted.length; k++) out[i + 1 + k] = sorted[k]!;
  }
  return out;
}

/**
 * #2823：重放调用的声明若已存在于历史 assistant 消息中，`buildToolRoundMessages` 不应再追加
 * 第二个 assistant(tool_calls) 块；直接合并本次 tool 结果并按声明顺序排回 owner 之后。
 */
export function appendReplayResultsWithoutDuplicateAssistant<
  T extends OrderableChatMessage &
    ToolResultCarrierMessage & {
      role?: string;
      tool_call_id?: string;
      metadata?: { toolCallId?: unknown };
    },
>(
  baseMessages: readonly T[],
  builtMessages: readonly T[],
  replayCallIds: readonly string[]
): readonly T[] {
  if (replayCallIds.length === 0) return builtMessages;
  const declared = new Set<string>();
  for (const m of baseMessages) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (typeof tc?.id === 'string' && tc.id) declared.add(tc.id);
    }
  }
  if (!replayCallIds.every((id) => declared.has(id))) return builtMessages;
  const insertedAssistantIdx = baseMessages.length;
  const filtered = builtMessages.filter((m, idx) => {
    if (idx !== insertedAssistantIdx) return true;
    return !(
      m.role === 'assistant' &&
      Array.isArray((m as { tool_calls?: unknown }).tool_calls)
    );
  });
  return reorderToolResultsByDeclaration(
    filtered as readonly (T & ToolResultCarrierMessage)[]
  ) as readonly T[];
}

/**
 * 续跑输入归一：剔除本次将重放的旧占位结果 → 重复声明去重 → 同 id 去重 → tool 结果移到 owner 之后。
 *
 * @param messages 会话投影结果（{@link sessionMessagesToApiMessages}）或挂起快照
 * @param replayIds 本次续跑会重放的调用 id（其历史应答必须剔除，否则同一 call 应答两次）
 */
export function normalizeResumeApiMessages<T extends object>(
  messages: readonly T[],
  replayIds: ReadonlySet<string>
): readonly T[] {
  const carriers = messages as readonly (T &
    OrderableChatMessage &
    ToolResultCarrierMessage)[];
  return reorderToolResultsByDeclaration(
    orderToolResultsAfterOwners(
      dedupeToolResults(
        dedupeAssistantDeclarations(carriers).filter(
          (m) => !isReplayedToolResult(m, replayIds)
        )
      )
    )
  );
}
