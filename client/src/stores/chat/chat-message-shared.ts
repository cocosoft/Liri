/**
 * Chat Message Slice 共享模块级状态与工具函数
 *
 * 从 chat-message.slice.ts 拆出（R04-001 文件行数限制治理）。
 * 存放跨方法共享的模块级状态（会话切换锁 / 工具结果缓存）与纯工具函数。
 */
import type { MessageBlock } from "@/types";
import i18n from "@/i18n";
// 2026-11-12：审批等待提示文案（双端唯一来源）+ 渲染期剥离
import { stripAwaitingApprovalNotice } from "@shared/types";

/**
 * 会话切换锁：setMessages 期间挂起流式写入，避免 loadSessions 覆盖流式数据。
 * 用可变对象封装，供多个拆分文件读写（避免 no-import-assign）。
 */
/**
 * P1-19（2026-12-22）：当前消息区是否属于该会话。
 * 后台流收尾/错误不得清掉当前 UI 会话（B）的全局运行态与错误状态。
 */
export function isCurrentUiSession(
  get: () => { messages?: Array<{ session_id?: string }> },
  sid: string,
): boolean {
  const uiSid = get().messages?.[0]?.session_id;
  return !uiSid || uiSid === sid;
}

/**
 * #2684：切换会话解除本地订阅时被中止的 controller（区别于用户显式停止）。
 * 这类 abort 只关闭前端 SSE 读端，后端通过断连宽限进入后台继续，不应写中止检查点/报错。
 */
const detachedControllers = new WeakSet<AbortController>();

export function markStreamDetached(controller: AbortController): void {
  detachedControllers.add(controller);
}

export function isStreamDetached(controller: AbortController): boolean {
  return detachedControllers.has(controller);
}

export const switchState = {
  lock: false,
  pending: [] as Array<{
    sessionId: string;
    assistantId: string;
    blocks: MessageBlock[];
  }>,
};

/**
 * 工具调用全量结果缓存。
 * 设计原则：block 中只存截断摘要（≤2000 字符），全量结果存此处。
 * 渲染时按需通过 toolCallId 获取，避免大内容（grep 全量匹配、file_read 整个文件）撑爆 DOM。
 */
const toolResultFullCache = new Map<string, string>();
/** 全量结果缓存上限（LRU 淘汰，防止长对话内存无限增长） */
export const MAX_TOOL_RESULT_CACHE = 500;

/** block 内联结果最大长度，超出部分截断 */
export const MAX_INLINE_RESULT_LENGTH = 2000;

/** 截断工具结果字符串：保留前 N 字符 + 截断提示 */
export function truncateResult(raw: string): string {
  if (raw.length <= MAX_INLINE_RESULT_LENGTH) return raw;
  const truncated = raw.slice(0, MAX_INLINE_RESULT_LENGTH);
  const lastNewline = truncated.lastIndexOf("\n");
  // 尽量在换行处截断，避免截断在行中间
  const cutPoint =
    lastNewline > MAX_INLINE_RESULT_LENGTH * 0.7
      ? lastNewline
      : MAX_INLINE_RESULT_LENGTH;
  return (
    raw.slice(0, cutPoint) +
    i18n.t("chat.stream.truncatedResult", {
      total: raw.length.toLocaleString(),
    })
  );
}

/** 获取工具调用的全量结果（用于渲染层按需展开） */
export function getToolResultFull(toolCallId: string): string | undefined {
  return toolResultFullCache.get(toolCallId);
}

/**
 * 把工具结果归一为对象（2026-12-02）。
 *
 * 历史消息与流式 `tool/result` 落盘的都是**字符串**；渲染层若直接按对象读，
 * 会出现图片卡「没有可显示的图片」、文件列表漏掉 `result.filePath` 等问题。
 * 截断后的 JSON 由全量结果缓存兜底（`getToolResultFull`）。
 *
 * @returns 解析出的对象；数组 / 非 JSON 文本返回 `null`（调用方自行降级展示原文）
 */
export function parseToolResultObject(
  raw: unknown,
  toolCallId?: string,
): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string") return null;

  const candidates = [raw];
  const full = toolCallId ? getToolResultFull(toolCallId) : undefined;
  if (full && full !== raw) candidates.push(full);

  for (const candidate of candidates) {
    const text = candidate.trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 非 JSON（旧版纯文本结果）⇒ 交由调用方降级展示原文
    }
  }
  return null;
}

/**
 * P0-1（2026-11-06）：消息列表里是否已有**待处理**的审批卡片。
 *
 * 用途：流式回合以「等待审批」收尾后判断是否需要补拉消息。
 * 服务端的 Inbox 块是**读时合成**（`attachPendingApprovalBlocks`），
 * 列表里没有 pending 卡片通常意味着本轮 assistant 消息尚未落盘 ⇒ 可重试一次。
 */
export function hasPendingApprovalCard(
  messages: ReadonlyArray<{ blocks?: MessageBlock[] }>,
): boolean {
  return messages.some((m) =>
    (m.blocks ?? []).some(
      (b) => b.type === "inbox" && b.inboxData?.status === "pending",
    ),
  );
}

/**
 * U-06-5（2026-10-19）：从工具结果**对象或 JSON 文本**提取审批等待信号。
 *
 * `awaiting_approval` 结果由后端返回为结构化 JSON
 * （`{ status: 'awaiting_approval', pendingApproval: true, inboxId }`），
 * 这里只认**结构化字段**（CS02：状态判断不用字符串匹配），非审批结果返回 null。
 */
export function readApprovalSignal(
  raw: unknown,
): { pendingApproval: true; inboxId?: string } | null {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      // 非 JSON（普通文本工具结果）⇒ 无审批信号，非错误路径
      return null;
    }
  }
  if (typeof value !== "object" || value === null) return null;
  const rec = value as { pendingApproval?: unknown; inboxId?: unknown };
  if (rec.pendingApproval !== true) return null;
  return {
    pendingApproval: true,
    inboxId: typeof rec.inboxId === "string" ? rec.inboxId : undefined,
  };
}

/** 兼容入口：仅接受 JSON 文本的审批信号解析（既有调用方不变） */
export function parseApprovalSignal(
  raw: unknown,
): { pendingApproval: true; inboxId?: string } | null {
  return typeof raw === "string" ? readApprovalSignal(raw) : null;
}

/**
 * 2026-11-12：用**最近一次工具结果**刷新工具卡上的审批等待标记。
 *
 * 规则：结果是 `awaiting_approval` ⇒ 置位；任何**终态结果**（成功/失败/普通文本）⇒ 清除。
 * 原实现只置位、从不清除 ⇒ 批准后同一次调用既显示服务端合成的「已处理」Inbox 卡，
 * 又保留工具卡上的「等待审批 + 批准/拒绝」按钮 ⇒ 用户看到**两张卡**（真机
 * `session_mwd632bob8d4318050`：1 个 tool_call、0 次重复执行，卡片却为 2 张）。
 */
export function resolveApprovalFlags(rawResult: unknown): {
  pendingApproval?: boolean;
  inboxId?: string;
} {
  const signal = readApprovalSignal(rawResult);
  if (signal) {
    return { pendingApproval: true, inboxId: signal.inboxId };
  }
  // 终态 ⇒ 显式清除（含 inboxId：就地审批入口随之消失）
  return { pendingApproval: undefined, inboxId: undefined };
}

/**
 * 2026-11-12：同一 toolCallId 的两条工具结果（审批占位 + 批准后的真实结果）谁进映射表。
 *
 * 落盘/事件顺序不可靠（占位可能后到）⇒ 不能只靠"后写覆盖"：**终态优先**。
 */
export function preferToolResult(
  previous: string | undefined,
  next: string,
): boolean {
  if (previous === undefined) return true;
  const prevAwaiting = readApprovalSignal(previous) !== null;
  const nextAwaiting = readApprovalSignal(next) !== null;
  // 终态结果一律采用（两条都终态时保持"后写覆盖"）；唯一拒绝：终态已被记下后，占位又迟到
  return !nextAwaiting || prevAwaiting;
}

/**
 * 2026-11-12：该助手消息是否带「等待审批收尾」标记（结构化字段，不解析正文）。
 *
 * 标记落盘位置有两处：顶层 `finishReason/terminationReason`（事件派生）与
 * `metadata.finishReason/terminationReason`（messages.jsonl 持久化形状）。
 */
export function isAwaitingApprovalTurn(message: {
  role?: string;
  finishReason?: unknown;
  terminationReason?: unknown;
  metadata?: Record<string, unknown>;
}): boolean {
  if (message.role !== "assistant") return false;
  const meta = (message.metadata ?? {}) as {
    finishReason?: unknown;
    terminationReason?: unknown;
  };
  return (
    message.finishReason === "awaiting_approval" ||
    message.terminationReason === "awaiting_approval" ||
    meta.finishReason === "awaiting_approval" ||
    meta.terminationReason === "awaiting_approval"
  );
}

/**
 * 2026-12-21：该助手消息是否为「审批超时过期」收尾轮（结构化字段，不解析正文）。
 *
 * 过期收口会写 `turn/end{finishReason:'canceled', terminationReason:'approval_expired'}`，
 * 事件派生消息会同时带上 canceled 与 terminationReason；前端据此**不**把它当作用户中断，
 * 避免在过期卡/提示条之外再叠「该回复生成中断」。
 */
export function isApprovalExpiredTurn(message: {
  role?: string;
  terminationReason?: unknown;
  metadata?: Record<string, unknown>;
}): boolean {
  if (message.role !== "assistant") return false;
  const meta = message.metadata as { terminationReason?: unknown } | undefined;
  return (
    message.terminationReason === "approval_expired" ||
    meta?.terminationReason === "approval_expired"
  );
}

/**
 * 2026-11-12：把「等待审批」收尾提示从该消息里剥掉（正文 + `text` 块），其余字段原样。
 *
 * 为什么要剥：审批处理完（批准/拒绝）后，那句「⏸ 有工具调用正在等待你的审批…」会永久
 * 留在气泡里，与实际状态（已处理）矛盾。提示改由**审批卡片**在 pending 时给出。
 * 只在带结构化 `awaiting_approval` 标记的消息上动手，正文其余内容不受影响（CS02）。
 */
export function stripStaleApprovalNotice<
  T extends {
    role?: string;
    content?: unknown;
    blocks?: unknown;
    finishReason?: unknown;
    terminationReason?: unknown;
    metadata?: Record<string, unknown>;
  },
>(message: T): T {
  if (!isAwaitingApprovalTurn(message)) return message;
  const content =
    typeof message.content === "string"
      ? stripAwaitingApprovalNotice(message.content)
      : message.content;
  const rawBlocks = message.blocks;
  const blocks = Array.isArray(rawBlocks)
    ? rawBlocks.map((b) => {
        const block = b as { type?: unknown; content?: unknown };
        if (block?.type !== "text" || typeof block.content !== "string") return b;
        const next = stripAwaitingApprovalNotice(block.content);
        if (next === block.content) return b;
        return { ...(b as Record<string, unknown>), content: next };
      })
    : rawBlocks;
  return { ...message, content, blocks };
}

/**
 * 2026-11-17：按 `inboxId` 汇总审批卡状态（只认结构化字段，CS02 不做文案匹配）。
 *
 * - `pending`：仍待用户处理；
 * - `resolved`：已处理 / 已过期（服务端读时合成，非 pending 即视为已落定）。
 *
 * 同一 `inboxId` 既出现过 pending 又出现过终态时，终态优先（以最后一次合成状态为准的
 * 保守口径：只要出现过终态就不再算等待）。
 */
export function collectApprovalInboxIds(
  messages: ReadonlyArray<{ blocks?: MessageBlock[] }>,
): { pending: Set<string>; resolved: Set<string> } {
  const pending = new Set<string>();
  const resolved = new Set<string>();
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "inbox") continue;
      const inbox = block.inboxData;
      // 非审批类收件项（如提问）不参与"等待审批"判定
      if (!inbox || inbox.type !== "approval") continue;
      const inboxId = inbox.inboxId;
      if (typeof inboxId !== "string" || !inboxId) continue;
      if (inbox.status === "pending") {
        if (!resolved.has(inboxId)) pending.add(inboxId);
      } else {
        pending.delete(inboxId);
        resolved.add(inboxId);
      }
    }
  }
  return { pending, resolved };
}

let resolvedInboxIdsCache: {
  messages: unknown;
  ids: ReadonlySet<string>;
} | null = null;

/**
 * 已处理/已过期审批的 `inboxId` 集合（供工具卡收起 ⏳ 徽标与就地审批按钮）。
 *
 * 以 `messages` **数组引用**为缓存键：zustand 更新会替换数组 ⇒ 每次数据变化只算一遍，
 * 避免每张工具卡各扫一遍全量消息（长会话下是 O(卡片数 × 消息数)）。
 */
export function resolvedApprovalInboxIds(
  messages: ReadonlyArray<{ blocks?: MessageBlock[] }>,
): ReadonlySet<string> {
  if (resolvedInboxIdsCache?.messages === messages) {
    return resolvedInboxIdsCache.ids;
  }
  const ids = collectApprovalInboxIds(messages).resolved;
  resolvedInboxIdsCache = { messages, ids };
  return ids;
}

/**
 * 2026-11-13：会话当前是否处于「等待审批」（**结构化判定**，CS02 禁止文案匹配）。
 *
 * 真机 `session_mwdcivrue74d4838ff`：审批卡片已渲染，但浮动栏/任务卡仍显示
 * 「已完成 1/6」「已结束」⇒ 用户以为任务跑完了。三处信号任一命中即视为等待：
 *   ① 工具卡 `pendingApproval`（流式 tool_completed / 历史结果合并置位，终态结果会清除）
 *   ② 服务端读时合成的 `inbox` 审批块 `status='pending'`
 *   ③ 末条 assistant 的 `awaiting_approval` 收尾标记（事件 / messages.jsonl 双形状）
 *
 * ③ 只是兜底：若本轮审批卡已存在且已处理（replied/expired），说明审批已走完，
 * 不能让历史收尾标记把状态永久挂成"等待审批"。
 */
export function hasPendingApproval(
  messages: ReadonlyArray<{
    role?: string;
    blocks?: MessageBlock[];
    finishReason?: unknown;
    terminationReason?: unknown;
    metadata?: Record<string, unknown>;
  }>,
): boolean {
  /**
   * 2026-11-17（用户实测：提示常驻但审批面板不存在）：
   * 先按 `inboxId` 对账**审批卡的实际状态**（服务端读时合成 pending / replied / expired），
   * 再判定工具卡上的 `pendingApproval` —— 审批过期/被拒后不会再写终态工具结果，
   * 该标记会永久残留；此前先命中它就 return true，从不与卡片状态对账 ⇒ 界面永远「等待审批」。
   */
  const { pending: pendingInboxIds, resolved: resolvedInboxIds } =
    collectApprovalInboxIds(messages);
  // ① 审批卡仍待处理 ⇒ 会话确实在等用户
  if (pendingInboxIds.size > 0) return true;

  // ①' 工具卡 pendingApproval：其 `inboxId` 对应的卡已处理/已过期 ⇒ 该标记是残留，跳过
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (
        block.type !== "tool_call" ||
        block.toolCall?.pendingApproval !== true
      )
        continue;
      const inboxId = block.toolCall.inboxId;
      if (typeof inboxId === "string" && resolvedInboxIds.has(inboxId)) {
        continue;
      }
      return true;
    }
  }

  // ③ 兜底：若本轮审批卡已存在且已处理（replied/expired），说明审批已走完，
  // 不能让历史收尾标记把状态永久挂成"等待审批"。
  if (resolvedInboxIds.size > 0) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      return isAwaitingApprovalTurn(messages[i]);
    }
  }
  return false;
}

/**
 * 2026-11-24（真机 `session_mwrf18pu00456e0f2b`）：审批提交成功后，把该卡在消息里**就地落定**。
 *
 * 现场：用户点「批准」后后端已 `replied`，但 store 里的合成块仍是 `pending`
 * ⇒ `hasPendingApproval`（任务卡 / 状态栏）在整个续跑期间继续显示「等待审批」，
 * 直到 SSE `inbox:update` 回刷才可能纠正（长回合 / 刷新竞态下会一直挂着）。
 *
 * 只改结构化字段（CS02）：卡块 `pending → replied`；对应工具卡清掉 `pendingApproval / inboxId`
 * （就地审批按钮随之收起）。返回新数组 + 是否有改动（无改动 ⇒ 调用方不触发 set，避免无谓重渲染）。
 */
export function markApprovalResolvedInMessages<
  M extends { blocks?: MessageBlock[] },
>(
  messages: ReadonlyArray<M>,
  inboxId: string,
): { messages: M[]; changed: boolean } {
  if (!inboxId) return { messages: [...messages], changed: false };
  let changed = false;
  const next = messages.map((message) => {
    let blockChanged = false;
    const blocks = (message.blocks ?? []).map((block) => {
      if (
        block.type === "inbox" &&
        block.inboxData?.inboxId === inboxId &&
        block.inboxData.status === "pending"
      ) {
        blockChanged = true;
        return {
          ...block,
          inboxData: { ...block.inboxData, status: "replied" as const },
        };
      }
      if (
        block.type === "tool_call" &&
        block.toolCall?.inboxId === inboxId &&
        block.toolCall.pendingApproval === true
      ) {
        blockChanged = true;
        // 2026-12-04（真机 `session_mx750bpp9ba2bf2918`）：回执成功 ⇒ 后端续跑在飞。
        // 只清 `pendingApproval` 会让 `deriveToolOutcome` 按「流已结束却无终态」判
        // `interrupted` ⇒ 审批卡写「✅ 已批准，正在执行…」、组头同时写「已中断」。
        // 这里显式保留进行中语义（`status=running` + `approvalStatus=replied`）。
        const inFlight =
          block.toolCall.status === undefined ||
          block.toolCall.status === "running";
        return {
          ...block,
          isStreaming: inFlight ? true : block.isStreaming,
          toolCall: {
            ...block.toolCall,
            pendingApproval: undefined,
            inboxId: undefined,
            ...(inFlight
              ? {
                  status: "running" as const,
                  approvalStatus: "replied" as const,
                }
              : {}),
          },
        };
      }
      return block;
    });
    if (!blockChanged) return message;
    changed = true;
    return { ...message, blocks };
  });
  return { messages: next, changed };
}

/** 清理全量工具结果缓存（setMessages 加载新会话前调用，防止内存泄漏） */
export function clearToolResultCache(): void {
  toolResultFullCache.clear();
}

/** 写入工具结果全量缓存（LRU 淘汰） */
export function cacheToolResult(toolCallId: string, content: string): void {
  if (toolResultFullCache.size >= MAX_TOOL_RESULT_CACHE) {
    const oldest = toolResultFullCache.keys().next().value;
    if (oldest) toolResultFullCache.delete(oldest);
  }
  toolResultFullCache.set(toolCallId, content);
}

/**
 * 同 toolCallId 的 tool_call 块去重（**合并策略**）。
 *
 * 背景（2026-08-23）：SSE 层 tool_start/tool_end 双 chunk 被重复发送时，
 * 同一 toolCallId 会出现多块（实测"2 带 args + 2 空 args"）。其中：
 *   - tool_start 块：带 arguments（建卡）
 *   - tool_end 块：空 arguments，但带 status/result（终态）
 *
 * 去重须**合并**而非简单 first/last-wins：
 *   - 终态字段（status/result/error）取后到块（tool_end 优先）
 *   - arguments 取首个非空值（保留 tool_start 建卡参数）
 * 否则只取 tool_end 会丢工具参数摘要，只取 tool_start 会丢执行结果。
 *
 * 渲染层（ChatMessage）/ 落盘层（processChunk/SaveQueue）/ 读取层共用此函数。
 */
export function dedupeToolCallBlocks(blocks: MessageBlock[]): MessageBlock[] {
  const merged = new Map<string, MessageBlock>();
  for (const b of blocks) {
    if (b.type !== "tool_call") continue;
    const toolId = b.toolCallId || b.toolCall?.id;
    if (!toolId) continue;
    const existing = merged.get(toolId);
    if (!existing) {
      merged.set(toolId, { ...b, toolCall: { ...b.toolCall! } });
    } else {
      const prev = existing.toolCall!;
      const next = b.toolCall!;
      const prevHasArgs =
        prev.arguments && Object.keys(prev.arguments).length > 0;
      existing.toolCall = {
        ...prev,
        ...next,
        // arguments：保留首个非空值（tool_start 建卡参数），避免 tool_end 空 args 覆盖
        arguments: prevHasArgs ? prev.arguments : next.arguments,
      };
    }
  }
  if (merged.size === 0) return blocks;
  const result: MessageBlock[] = [];
  for (const b of blocks) {
    if (b.type !== "tool_call") {
      result.push(b);
      continue;
    }
    const toolId = b.toolCallId || b.toolCall?.id;
    if (!toolId) {
      result.push(b);
      continue;
    }
    const m = merged.get(toolId);
    if (!m) continue; // 该 toolId 已输出过（首个块位置）→ 跳过后续重复块
    // 每个 toolId 只在首次出现位置输出一次（合并后的终态块）
    result.push(m);
    merged.delete(toolId);
  }
  return result;
}

/** P2-2: 移除指定会话的流控制器，返回新对象（不可变更新）
 * F2 修复（2026-08-24）：新增 expected 引用校验——同会话新流替换旧流时，
 * 旧流 A 结束清理若按 sid 直接 delete，会误删新流 B 已注册的 controller
 * （B 无法停止、isStreaming 提前 false）。传本流 controller 后仅在
 * `controllers[sid] === expected` 时才删除，否则保留（B 的注册不被干扰）。
 * 不传 expected 时保持旧行为（按 sid 删除），供非竞态清理点使用。
 */
export function removeStreamController(
  controllers: Record<string, AbortController>,
  sid: string,
  expected?: AbortController,
): Record<string, AbortController> {
  const next = { ...controllers };
  if (expected !== undefined && next[sid] !== expected) {
    return next; // 已被新流替换，不误删新流 controller
  }
  delete next[sid];
  return next;
}
