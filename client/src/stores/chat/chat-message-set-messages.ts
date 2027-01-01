/**
 * Chat Message Slice — setMessages 实现
 *
 * 从 chat-message.slice.ts 拆出（R04-001 文件行数限制治理）。
 * setMessages：加载历史消息时重建 blocks 结构（tool 结果合并 / 连续 assistant 合并 / groupId 迁移）。
 */
import type {
  Message,
  MessageBlock,
  FilePreview,
  GroupedToolResult,
  ToolResultImageRef,
} from "@/types";
import { normalizeToolResultImages } from "@/utils/toolResultImages";
import { readGroupedToolResults } from "@/utils/groupedToolResults";
import {
  isCompactionSummaryMessage,
  isSnipBoundaryMessage,
} from "@/utils/messageBoundaryTags";
import {
  addFilePathsFromBlocks,
  isSameSessionFilePath,
} from "./chat-file.slice";
import {
  generateGroupId,
  findLastToolCallId,
  rebuildBlocksFromContent,
  hasMeaningfulContentBlocks,
  ensureTextBlockFromContent,
  stripProtocolTagsInBlocks,
  isTransientToolProgressBlock,
} from "./chat-toolcall.slice";
import { setSessionCache, enqueueSaveBlocks } from "./chat-history.slice";
import {
  decodeToolResultContent,
  isInternalNudgeMessage,
  summarizeSerializedToolResult,
} from "@/utils/toolResultText";
import { restorePlanTasks } from "@/utils/planRestore";
import { handleClientError } from "@/utils/handleError";
import {
  switchState,
  cacheToolResult,
  truncateResult,
  preferToolResult,
  resolveApprovalFlags,
  resolvedApprovalInboxIds,
  collectApprovalInboxIds,
  stripStaleApprovalNotice,
  MAX_INLINE_RESULT_LENGTH,
} from "./chat-message-shared";
import type { MessageSet, MessageGet } from "./chat-message.types";
import { http } from "@/services/httpClient";
import { createLogger } from "@/utils/logger";

const logger = createLogger("stores:chat:message:setMessages");

/** 历史兼容：2026-12-02 之前的 `工具执行中 N%` 状态块没有 status 标记，只能按文案兜底 */
const LEGACY_TOOL_PROGRESS_RE = /^工具执行中 \d+%$/;
/** 历史兼容（#2820）：此前首包前「已收到，正在准备本轮请求…」status 块未带标记即落盘 */
const LEGACY_RECEIVED_STATUS_RE = /^⏳ 已收到，正在准备本轮请求/;

/**
 * 加载历史消息时应丢弃的瞬态块：
 * - `progress`（阶段/步骤进度条）；
 * - `工具执行中 N%`（结构化 `status='tool_progress'`，或旧数据的文案形态）。
 */
function isTransientLoadBlock(block: {
  type: string;
  status?: string;
  content?: string;
}): boolean {
  return (
    block.type === "progress" ||
    isTransientToolProgressBlock(block) ||
    (block.type === "status" &&
      (block.status === "compaction" ||
        LEGACY_TOOL_PROGRESS_RE.test(block.content ?? "") ||
        LEGACY_RECEIVED_STATUS_RE.test(block.content ?? "")))
  );
}

/**
 * AB-7 修复：历史加载时归一化 tool_call 块。
 * 流中断/异常退出时，后端落盘的 tool_call 块可能残留 "running" 状态，
 * 若原样渲染，前端工具卡片会永久显示"执行中"。
 * 历史数据代表已完成的一轮，一律归一化为最终态：running → failed。
 *
 * D-REPAIR（2026-08-24）：事件派生块（后端 EventMessageDeriver.makeBlock）无
 * toolCall 对象，只有 toolName/args 扁平字段——此处归一化为 toolCall，否则
 * ToolInlineTags/ToolCallGroup 读 block.toolCall.name 为空 → 工具标签退化为
 * 仅显示状态图标（"✓ ▼"）甚至被 hasMeaningfulContentBlocks 过滤。
 */
function normalizeLoadedBlock(block: MessageBlock): MessageBlock {
  if (block.type === "tool_call") {
    // 事件派生块归一化：toolName/args → toolCall（name 完整，工具名可显示）
    let tc = block.toolCall;
    if (!tc && block.toolName) {
      tc = {
        id: block.toolCallId ?? "",
        name: block.toolName,
        arguments: block.args ?? {},
      };
    }
    if (tc?.status === "running") {
      return {
        ...block,
        isStreaming: false,
        toolCall: { ...tc, status: "failed" },
      };
    }
    if (tc) return { ...block, toolCall: tc, isStreaming: false };
  }
  return { ...block, isStreaming: false };
}

/**
 * N-5（2026-11-06 真机）：**端点态**助手片段不参与气泡合并。
 *
 * 真机（`session_mw4vwtmp38957bec2f`）：同一轮里先后出现「⏸ 等待审批」「⚠️ 本次未能
 * 生成回复」「❌ 编排失败」三段收尾文案，Phase 2 把它们合并进**同一个气泡** ⇒ 用户同时
 * 看到互相矛盾的结论（等待审批 / 未生成 / 已处理 / 异常结束）。
 *
 * 端点态片段各自代表一次"停下来的结论"（暂停 / 失败 / 空输出 / 中止），合并只会制造
 * 矛盾 ⇒ 各自成气泡；正常轮次（`stop` / `tool_calls` / `completed`）的合并行为不变。
 *
 * 判据只读**结构化字段**（`metadata.finishReason` / `metadata.terminationReason` /
 * `metadata.emptyOutputFallback` / 顶层 `finishReason`），禁止比对文案（CS02）。
 */
const TERMINAL_ASSISTANT_REASONS: ReadonlySet<string> = new Set([
  // 等待审批 / 可续中断
  "awaiting_approval",
  "empty_output",
  "output_budget_exhausted",
  "max_turns",
  "budget_exhausted",
  "timeout",
  "compaction_failed",
  // 失败 / 中止
  "error",
  "internal_error",
  "reasoning_error",
  "circuit_breaker",
  "environment_blocked",
  "no_progress",
  "exploration_fatigue",
  "loop_detected",
  "aborted",
  "system_aborted",
  "canceled",
]);

/**
 * 含以下任一块 ⇒ 片段"仍在继续或已有可见成果"，不属于端点态：
 * - `tool_call`：本轮还会继续（工具结果 → 下一段回复），必须与后续片段合并；
 * - `text/question/todo/code_run/workflow_run/deliverable/inbox`：已有用户可见内容。
 *
 * 反过来说：`content` 为空且只剩 `status/thinking/progress` 的片段，是**失败/中止的收尾残片**。
 */
const NON_TERMINAL_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "tool_call",
  "text",
  "question",
  "todo",
  "code_run",
  "workflow_run",
  "deliverable",
  "inbox",
]);

/**
 * 2026-12-06（真机 `session_mxa7h10r0a91d1ba17`）：**只有状态块的失败残片**。
 *
 * 现场：`❌ 模型服务认证失败` + `⚠️ 本次回复未生成内容` 两段 status 组成的 assistant 片段
 * 没有 `finishReason` / `terminationReason` / metadata ⇒ 旧判据漏判 ⇒ 被 Phase 2 并入
 * 重试成功的那条回复，气泡顶部残留错误文案（用户看到的"AI 回复破裂"）。
 *
 * 判据只读结构化字段（`content` 是否为空 + 块类型），不比对文案（CS02）。
 */
function isBlockOnlyTerminalFragment(message: Message): boolean {
  if ((message.content ?? "").trim()) return false;
  const blocks = message.blocks ?? [];
  if (blocks.length === 0) return false;
  return blocks.every((b) => !NON_TERMINAL_BLOCK_TYPES.has(b.type));
}

/**
 * 2026-12-06：端点残片若只有 status/thinking 块，单独成气泡时会因
 * `hasMeaningfulContentBlocks=false` 渲染成**空气泡**。这里把其文本提升到 `content`，
 * 让失败/中止提示仍可见（不合并、不丢失）。
 */
function withTerminalTextFallback(message: Message): Message {
  if (!isBlockOnlyTerminalFragment(message)) return message;
  const text = (message.blocks ?? [])
    .filter(
      (b) =>
        (b.type === "status" || b.type === "thinking") &&
        (b.content ?? "").trim(),
    )
    .map((b) => (b.content ?? "").trim())
    .join("\n");
  return text ? { ...message, content: text } : message;
}

/**
 * 2026-12-21（真机 E2E 审批续跑）：取得 assistant 消息用于合并的 blocks —— 每段 content 都要
 * 在自己的 blocks 里有对应 text 块。
 *
 * 现场：挂起轮 assistant（`blocks` 含思考兜底 text 块 + tool_call + inbox）与审批续跑的收尾
 * assistant（只落 `content`、`blocks: []`）在 Phase 2 合并；原实现只拼 blocks，合并后
 * `ensureTextBlockFromContent` 因「已有 text 块」提前返回 ⇒ 收尾正文在实时与刷新后都不显示
 * （只剩思考 + 审批芯片）。此处对两侧分别补齐内容块（无 blocks 时复用 rebuild 口径）。
 */
function assistantBlocksForMerge(message: Message): MessageBlock[] {
  const blocks = Array.isArray(message.blocks) ? message.blocks : [];
  const base = hasMeaningfulContentBlocks(blocks)
    ? blocks.map(normalizeLoadedBlock)
    : rebuildBlocksFromContent(message);
  return ensureTextBlockFromContent(base, { content: message.content });
}

function isTerminalAssistantFragment(message: Message): boolean {
  if (isBlockOnlyTerminalFragment(message)) return true;
  const meta = message.metadata as Record<string, unknown> | undefined;
  if (meta?.emptyOutputFallback === true) return true;
  const finish =
    typeof meta?.finishReason === "string"
      ? meta.finishReason
      : message.finishReason;
  const termination =
    typeof message.terminationReason === "string"
      ? message.terminationReason
      : typeof meta?.terminationReason === "string"
        ? meta.terminationReason
        : undefined;
  return (
    (typeof finish === "string" && TERMINAL_ASSISTANT_REASONS.has(finish)) ||
    (typeof termination === "string" &&
      TERMINAL_ASSISTANT_REASONS.has(termination))
  );
}

interface ToolResultEntry {
  content: string;
  isError: boolean;
  images?: ToolResultImageRef[];
}

/**
 * 把工具结果注入 `tool_call` 块（结果摘要 / 终态 / 就地审批标记）。
 *
 * 2026-11-24（真机 `session_mwr473pd502e995dd1`，无事件日志的存量会话）：
 * 原实现只在「assistant 已有 blocks」分支注入；无 blocks 的存量消息走
 * `rebuildBlocksFromContent` 重建后**从不注入** ⇒ 能配对的工具卡也只剩参数、
 * 组头显示「已中断 0/N」，而结果无法显示。现两条路径共用本函数，行为一致。
 */
function attachToolResultsToBlocks(
  blocks: MessageBlock[],
  toolResultsByCallId: ReadonlyMap<string, ToolResultEntry>,
): { blocks: MessageBlock[]; hasMergedResult: boolean } {
  let hasMergedResult = false;
  const mergedBlocks = blocks.map((b) => {
    const block = normalizeLoadedBlock(b);
    if (
      block.type === "tool_call" &&
      block.toolCall?.id &&
      toolResultsByCallId.has(block.toolCall.id)
    ) {
      const fullResultEntry = toolResultsByCallId.get(block.toolCall.id)!;
      const fullResult = fullResultEntry.content;
      hasMergedResult = true;
      // U-06-5：审批等待结果带 pendingApproval + inboxId ⇒ 工具卡片就地审批
      // 2026-11-12：终态结果须**清除**该标记（否则批准后同一调用既显示"已处理"的
      // Inbox 卡、又保留"等待审批 + 批准/拒绝"的工具卡 ⇒ 两张卡）
      const approvalFlags = resolveApprovalFlags(fullResult);
      const isAwaiting = approvalFlags.pendingApproval === true;
      // 只注入截断摘要到 block，全量结果通过 getToolResultFull() 按需获取
      block.toolCall = {
        ...block.toolCall,
        result: truncateResult(fullResult),
        _hasFullResult:
          fullResult.length > MAX_INLINE_RESULT_LENGTH || undefined,
        ...(fullResultEntry.images
          ? { resultImages: fullResultEntry.images }
          : {}),
        pendingApproval: approvalFlags.pendingApproval,
        inboxId: approvalFlags.inboxId,
        status: isAwaiting
          ? // 2026-11-12：待审批不是终态 —— 沿用落盘态可能已是 "completed"，
            // 会把副标题写成「已写入：…」而徽标仍是「⏳ 等待审批」（真机
            // `session_mwd9bnoyc7e3051cde`）。统一按进行中渲染（正在…）。
            "running"
          : fullResultEntry.isError
            ? "failed"
            : "completed",
      };
    }
    return block;
  });
  return { blocks: mergedBlocks, hasMergedResult };
}

/**
 * 2026-11-24：把「孤儿工具结果」收敛成折叠组消息。
 *
 * 无事件日志的存量会话里，assistant 的 `tool_calls` 常常只留下其中一步，
 * 后续 `role=tool` 结果找不到调用定义（真机 `session_mwr473pd502e995dd1`：
 * 113 条结果里 98 条无主）。逐条渲染会把一屏铺成几十个「工具返回」气泡
 * ⇒ 这里把**连续**结果合并成一条消息（`metadata.groupedToolResults`），
 * 由 `ToolResultGroup` 折叠渲染。
 *
 * 单条也算一组（本轮用户要求）：不再保留"独立结果卡片"，
 * 统一为一行组头（单条展开即见正文，见 `ToolResultGroup` 的单条分支）。
 *
 * 判据只看结构化字段 `metadata.groupedToolResults`（禁止文案匹配，CS02）。
 */
function coalesceConsecutiveToolResults(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "tool") {
      out.push(msg);
      continue;
    }
    let end = i;
    while (end + 1 < messages.length && messages[end + 1].role === "tool") {
      end++;
    }
    const run = messages.slice(i, end + 1);
    const results: GroupedToolResult[] = run.map((m) => ({
      id: m.id,
      toolCallId: m.toolCallId,
      content: typeof m.content === "string" ? m.content : "",
      timestamp: m.timestamp,
      isError:
        m.metadata?.isError === true || m.metadata?.toolResultState === "error",
      securityIntercepted: m.metadata?.securityIntercepted === true,
      reason:
        typeof m.metadata?.reason === "string" ? m.metadata.reason : undefined,
    }));
    out.push({
      ...run[0],
      // 合成 id：稳定且不与单条结果冲突（虚拟列表 key / 搜索高亮用）
      id: `tool-group-${run[0].id}`,
      content: "",
      metadata: {
        ...(run[0].metadata ?? {}),
        groupedToolResults: results,
      },
    });
    i = end;
  }
  return out;
}

/**
 * 2026-11-24：把已合并的「工具返回组」消息还原为逐条 `role=tool` 消息。
 *
 * `setMessagesImpl` 会被**重复调用**（切换会话、加载更早分页时整表重算），
 * 而上一轮的结果已经是 `metadata.groupedToolResults` 形态（`content` 被清空）。
 * 若不还原，重复处理会把组当成一条空内容结果 ⇒ 正文丢失。
 * 本函数保证幂等：输入原样消息时零开销（不命中直接返回原数组）。
 */
function expandGroupedToolResults(messages: Message[]): Message[] {
  if (!messages.some((m) => m.role === "tool" && m.content === "")) {
    return messages;
  }
  const expanded: Message[] = [];
  for (const m of messages) {
    const grouped = readGroupedToolResults(m);
    if (m.role !== "tool" || grouped.length === 0) {
      expanded.push(m);
      continue;
    }
    for (const g of grouped) {
      expanded.push({
        id: g.id,
        role: "tool",
        content: g.content,
        timestamp: g.timestamp ?? m.timestamp,
        session_id: m.session_id,
        toolCallId: g.toolCallId,
        metadata: {
          ...(g.securityIntercepted ? { securityIntercepted: true } : {}),
          ...(g.reason ? { reason: g.reason } : {}),
          ...(g.isError ? { isError: true, toolResultState: "error" } : {}),
        },
      });
    }
  }
  return expanded;
}

/**
 * 2026-11-24（真机 `session_mwpj4amge75a67ec4f`：审批已处理/已过期，工具组仍显示「等待审批」）：
 *
 * 旧轮次的审批占位结果（`{status:'awaiting_approval', pendingApproval:true, inboxId}`）
 * 会在合并时把工具卡置为待审批。前端原本靠「页面内已合成的 inbox 卡」对账，
 * 但长会话**分页**只加载最近一页 ⇒ 审批卡在更早的页里，对账集合为空，徽标永久残留。
 *
 * 这里按 `toolCall.inboxId` 回查后端真实状态（`GET /v1/inbox/:id`），
 * 非 pending 即清掉 `pendingApproval` / `inboxId`，并把状态置空 ⇒
 * 组头按「已中断」如实展示，而不是谎称等待审批。
 *
 * 边界：只查页面内仍标 pending 且未被本地 inbox 卡对账的 id，最多 20 个；
 * 查询失败（网络等）保持原状，不误清真实待审批。
 */
async function reconcileResolvedToolApprovals(
  set: MessageSet,
  get: MessageGet,
): Promise<void> {
  try {
    const messages: Message[] = get().messages ?? [];
    // P0-4（SESS-04，2026-12-20）：记录对账发起时的会话 —— await 回查期间用户可能已切换会话，
    // 回写前必须校验当前消息区仍是同一会话（否则把旧会话消息覆盖到新会话）。
    const sourceSessionId = messages[0]?.session_id ?? null;
    const knownResolved = resolvedApprovalInboxIds(messages);
    const toCheck = new Set<string>();
    for (const m of messages) {
      for (const b of m.blocks ?? []) {
        const tc = b.type === "tool_call" ? b.toolCall : undefined;
        if (
          tc?.pendingApproval === true &&
          typeof tc.inboxId === "string" &&
          tc.inboxId.length > 0 &&
          !knownResolved.has(tc.inboxId)
        ) {
          toCheck.add(tc.inboxId);
        }
      }
    }
    const ids = [...toCheck].slice(0, 20);
    if (ids.length === 0) return;

    const statuses = await Promise.all(
      ids.map(async (id) => {
        const res = await http.get<{ status?: string }>(
          `/v1/inbox/${encodeURIComponent(id)}`,
        );
        return { id, status: res.ok ? res.data?.status : undefined };
      }),
    );
    const resolved = new Map<string, "replied" | "expired">();
    for (const s of statuses) {
      if (typeof s.status !== "string" || s.status === "pending") continue;
      resolved.set(s.id, s.status === "expired" ? "expired" : "replied");
    }
    if (resolved.size === 0) return;

    // P0-4（SESS-04）：回查期间会话已切换 ⇒ 丢弃本次对账结果（不改当前会话消息）；
    // 同一会话内若有流式新消息，则基于**最新**消息列表打补丁（不覆盖在途更新）。
    const currentMessages: Message[] = get().messages ?? [];
    if ((currentMessages[0]?.session_id ?? null) !== sourceSessionId) {
      // P3-1：此处等价于前端会话作用域守卫（sessionId 不一致即旧会话迟到结果）
      logger.info("[setMessages] 审批对账返回时会话已切换，丢弃旧会话结果", {
        sourceSessionId,
        currentSessionId: currentMessages[0]?.session_id ?? null,
        resolvedCount: resolved.size,
      });
      return;
    }

    let changed = false;
    const patched = currentMessages.map((m) => {
      if (!m.blocks?.length) return m;
      let msgChanged = false;
      const blocks = m.blocks.map((b) => {
        const tc = b.type === "tool_call" ? b.toolCall : undefined;
        if (
          !tc ||
          tc.pendingApproval !== true ||
          !tc.inboxId ||
          !resolved.has(tc.inboxId)
        ) {
          return b;
        }
        msgChanged = true;
        changed = true;
        const outcome = resolved.get(tc.inboxId);
        // 2026-12-04（真机 `session_mx750bpp9ba2bf2918`）：`replied` 是**已批准、续跑在飞**
        // （结果可能尚未落盘 / 在下一页），不得按「已中断」展示；`expired` 才从未执行。
        const resuming = outcome === "replied";
        return {
          ...b,
          isStreaming: resuming ? true : b.isStreaming,
          toolCall: {
            ...tc,
            pendingApproval: undefined,
            inboxId: undefined,
            status: resuming ? ("running" as const) : undefined,
            approvalStatus: outcome,
          },
        };
      });
      return msgChanged ? { ...m, blocks } : m;
    });
    if (changed) {
      logger.info("[setMessages] 按后端状态清除陈旧的工具审批占位", {
        count: resolved.size,
      });
      set({ messages: patched });
    }
  } catch (e) {
    // 对账失败不影响历史渲染；保持原状（真实待审批不能误清）
    handleClientError(
      e,
      {
        module: "stores:chat:message",
        action: "reconcileResolvedToolApprovals",
      },
      "warn",
    );
  }
}

/**
 * 加载历史消息时为 assistant 消息重建 blocks 结构
 * 确保 AssistantMessage 组件能正确分组渲染（text / tool_call 等）
 * 如果后端已保存 blocks，则直接使用，否则自动重建。
 */
export function setMessagesImpl(
  set: MessageSet,
  get: MessageGet,
  messages: Message[],
): void {
  // 幂等：把上一轮已合并的工具返回组还原为逐条结果（见 expandGroupedToolResults）
  messages = expandGroupedToolResults(messages);
  // 会话切换锁：挂起流式写入，防止 loadSessions 覆盖流式数据
  switchState.lock = true;

  try {
    // 缓存写入：仅当传入完整消息列表时（非空且非增量更新）
    // 使用第一条消息的 session_id 作为缓存 key
    // N-56：仅完整会话结果入缓存——hasOlder=true 表示当前列表只是最近一页，
    // 写缓存会让后续切换命中残缺列表并丢失"加载更早"入口。
    if (messages.length > 0 && messages[0].session_id && !get().hasOlder) {
      const cacheKey = messages[0].session_id;
      setSessionCache(cacheKey, messages);
    }

    // Phase 1: 收集 tool 角色消息，建立 toolCallId → { 结果文本, 是否错误 } 映射
    // 这些工具结果在后端作为独立消息持久化，前端需合并回 assistant 消息的 blocks 中
    // 同时缓存全量结果到缓存，block 中只存截断摘要
    // 2026-11-12：`isError` 一并带出 —— 续跑轮（如"用户拒绝"）的终态失败必须落到工具卡
    // 状态上，否则卡面仍显示"已执行"（真机 `session_mwd7ywosc43b5503e3`）
    const toolResultsByCallId = new Map<string, ToolResultEntry>();
    const filteredMessages: Message[] = [];
    /**
     * N-48（2026-09-20）：暂存 tool 消息引用。
     *
     * 本类消息默认不回列表（结果由 Phase 3 回填进 assistant 的 `tool_call` 块）；
     * 但当**没有任何 assistant 消息引用该 toolCallId** 时（"孤儿" —— 实测 `sessions_yield`
     * 让出轮次的派生结果只有 `[user, tool]`，无助手消息），Phase 3 的回填无处可落，
     * 原实现会把它整体丢弃 ⇒ 用户在 UI 上**完全看不到该工具结果**。
     * 故此处保留引用，待 Phase 3 后判定"未被消费"者放回列表（由 `ToolResultMessage` 渲染）。
     */
    const pendingToolMessages: Message[] = [];

    for (const msg of messages) {
      // #30（2026-10-30）：内部诊断提示（`[系统提示] …`）是喂给模型的，不进用户消息流。
      // 命中即丢弃 —— 否则用户会看到一条"自己没说过的 user 消息"（真机 C4 实证）。
      if (
        typeof msg.content === "string" &&
        isInternalNudgeMessage(msg.content)
      ) {
        continue;
      }
      // 2026-12-06：目标/续跑链路注入的合成提示（结构化标记 `metadata.systemResume`）
      // 同样是模型输入而非用户发言 —— 渲染成 user 气泡会让用户误以为是自己说的。
      if (
        msg.role === "user" &&
        (msg.metadata as Record<string, unknown> | undefined)?.systemResume ===
          true
      ) {
        continue;
      }
      if (msg.role === "tool" && msg.toolCallId) {
        const rawContent = typeof msg.content === "string" ? msg.content : "";
        // P0-2（2026-09-27 真机排查）：tool 消息 content 是"工具结果信封"JSON
        // （`[{"type":"tool_result","value":"…"}]`）。此处是**唯一合并入口** ⇒ 统一
        // 解包 + 迭代解码（单一实现 `utils/toolResultText`），否则信封原样进入
        // `block.toolCall.result`，工具卡"结果"区显示出转义 JSON（真机实测）。
        const decoded = decodeToolResultContent(rawContent);
        // 2026-11-12：同一 toolCallId 可能有两条结果（审批占位 + 批准后的真实结果），
        // 落盘顺序不可靠 ⇒ 终态优先，避免"批准后仍按占位结果渲染等待审批卡"
        const meta = (msg.metadata ?? {}) as {
          isError?: unknown;
          toolResultState?: unknown;
        };
        const resultImages = normalizeToolResultImages(
          (msg.metadata as Record<string, unknown> | undefined)
            ?.toolResultImages,
        );
        const entry: ToolResultEntry = {
          content: decoded,
          isError: meta.isError === true || meta.toolResultState === "error",
          ...(resultImages ? { images: resultImages } : {}),
        };
        if (
          preferToolResult(
            toolResultsByCallId.get(msg.toolCallId)?.content,
            decoded,
          )
        ) {
          toolResultsByCallId.set(msg.toolCallId, entry);
          // 全量结果存入独立缓存（LRU 淘汰），不在 block 中内联
          cacheToolResult(msg.toolCallId, decoded);
        }
        pendingToolMessages.push(msg);
      } else if (
        Array.isArray(msg.blocks) &&
        msg.blocks.some(isTransientLoadBlock)
      ) {
        // 历史兼容：progress 块是执行中的临时状态（此前 freezeAll 未移除被持久化），
        // 加载时过滤，避免"正在执行工具"等状态文字作为正文显示；
        // `工具执行中 N%` 同属瞬态（执行期可见，收尾后不得保留）。
        filteredMessages.push({
          ...msg,
          blocks: msg.blocks.filter((b) => !isTransientLoadBlock(b)),
        });
      } else {
        // #28（2026-10-30）：历史 assistant 正文若是"整包工具结果 JSON"
        // （真机 144 条 `{"data":…,"success":…}`），折叠成一句可读摘要再入列表，
        // 绝不把原始 JSON 铺到气泡里。写入侧已同步修复，这里只兜历史数据。
        const summarized =
          msg.role === "assistant" && typeof msg.content === "string"
            ? summarizeSerializedToolResult(msg.content)
            : null;
        filteredMessages.push(
          summarized ? { ...msg, content: summarized } : msg,
        );
      }
    }

    // #2817：存量污染清洗 —— 历史版本 think-only 兜底曾把 thinking 内容转写为 text 块并落盘。
    // 读时若 assistant 的正文 text / content 与同消息 thinking 一致，则只保留折叠 thinking，
    // 从正文过滤（不改原始事件与磁盘文件）。
    const normalizeThinkCompare = (s: unknown) =>
      String(s ?? "").replace(/\s+/g, " ").trim();
    for (let i = 0; i < filteredMessages.length; i++) {
      const msg = filteredMessages[i];
      if (msg.role !== "assistant") continue;
      const blocks = msg.blocks ?? [];
      const thinkingText = blocks
        .filter((b) => b.type === "thinking")
        .map((b) => b.content ?? "")
        .join("");
      const normThink = normalizeThinkCompare(thinkingText);
      if (!normThink) continue;
      let removedTextBlocks = 0;
      const nextBlocks = blocks.filter((b) => {
        if (b.type !== "text") return true;
        if (normalizeThinkCompare(b.content) === normThink) {
          removedTextBlocks++;
          return false;
        }
        return true;
      });
      const contentMatches =
        typeof msg.content === "string" &&
        normalizeThinkCompare(msg.content) === normThink;
      if (removedTextBlocks === 0 && !contentMatches) continue;
      logger.warn("[setMessages] 清理历史 thinking 误转正文污染", {
        messageId: msg.id,
        removedTextBlocks,
        contentCleared: contentMatches,
      });
      filteredMessages[i] = {
        ...msg,
        blocks: nextBlocks,
        ...(contentMatches ? { content: "" } : {}),
      };
    }

    // Phase 1.5（H-FIX-3 2026-08-21）：按消息 ID 去重，拦截磁盘 JSONL 重复写入行。
    // 后端流式异常/多次 flush 时可能把同 id 的消息写多行到 JSONL，
    // 导致 React Virtual 列表 key={message.id} 冲突——虚拟列表的测量缓存和
    // DOM 复用会被污染，整列表渲染错位，产生"第一条 AI 回复包含第二轮内容"
    // 的视觉错觉。保留同一 id 的最后一条（后者通常是最后写入的完整版本）。
    const seenIds = new Set<string>();
    const dedupMessages: Message[] = [];
    for (let i = filteredMessages.length - 1; i >= 0; i--) {
      const msg = filteredMessages[i];
      if (msg.id && seenIds.has(msg.id)) continue;
      if (msg.id) seenIds.add(msg.id);
      dedupMessages.unshift(msg);
    }

    // Phase 2: 合并连续的 assistant 消息
    // 多轮工具调用时，后端将每轮 LLM 回复存为独立 assistant 消息，
    // 导致加载历史后出现多个"🤖 Liri"气泡。此处合并为一条消息，与流式体验一致。
    //
    // H-FIX-20260822（重复渲染第三道防线）：
    //   如果后一条 assistant 的 content 与上一条完全相同（一字不差的重复回放），
    //   说明后端写入了完整重复的 turn 块（seq 递增但内容一致），此时跳过合并，
    //   避免 Phase 2 把相同内容 ×2 / ×4 叠加。同时记录 warn 便于观测。
    const mergedMessages: Message[] = [];
    let duplicateAssistantSkipCount = 0;
    /** 上一段 assistant 是否为端点残片（用**归一化前**的原始消息判定，避免 content 兜底后误判） */
    let lastAssistantWasTerminal = false;
    for (const rawMsg of dedupMessages) {
      // 端点残片（仅 status/thinking 块）单独成气泡时补齐可见文本，避免空气泡
      const msg =
        rawMsg.role === "assistant" ? withTerminalTextFallback(rawMsg) : rawMsg;
      if (msg.role !== "assistant") {
        mergedMessages.push(msg);
        lastAssistantWasTerminal = false;
        continue;
      }

      const lastIdx = mergedMessages.length - 1;
      const lastMsg = mergedMessages[lastIdx];
      const terminal = isTerminalAssistantFragment(rawMsg);
      if (
        lastMsg &&
        lastMsg.role === "assistant" &&
        // 2026-12-27：压缩摘要/裁剪边界是模型输入边界，不并入相邻 assistant 气泡
        // （否则 compacted_ id 与 metadata.compactionSummary 丢失，摘要气泡退化为普通文本）
        !isCompactionSummaryMessage(lastMsg) &&
        !isCompactionSummaryMessage(msg) &&
        !isSnipBoundaryMessage(lastMsg) &&
        !isSnipBoundaryMessage(msg) &&
        // N-5：端点态（暂停/失败/空输出/中止）互相不合并，各自成气泡
        !lastAssistantWasTerminal &&
        !terminal &&
        // 带 blocksOffset 的消息是传输层裁剪过的分页消息：合并会拼接不同消息的
        // 局部 blocks 并丢失 offset 语义，必须保留独立消息以便按需回补更早过程块。
        !(
          typeof lastMsg.blocksOffset === "number" && lastMsg.blocksOffset > 0
        ) &&
        !(typeof msg.blocksOffset === "number" && msg.blocksOffset > 0)
      ) {
        // 检测：完全相同 content 的重复 assistant → 跳过
        const lastContent = lastMsg.content ?? "";
        const thisContent = msg.content ?? "";
        const identicalContent =
          thisContent.length > 0 &&
          lastContent.length === thisContent.length &&
          lastContent === thisContent;

        // 检测：thisContent 是 lastContent 的重复前缀段（如 last="ABAB" this="AB"）
        // 长度必须 ≥ 8 才触发，避免短句误判。
        const repeatedSuffixSegment =
          thisContent.length >= 8 &&
          lastContent.length >= thisContent.length * 2 &&
          lastContent.endsWith(thisContent) &&
          lastContent
            .slice(0, lastContent.length - thisContent.length)
            .endsWith(thisContent);

        if (identicalContent || repeatedSuffixSegment) {
          duplicateAssistantSkipCount++;
          logger.warn(
            "[setMessages:Phase2] 跳过完全重复的 assistant 消息合并",
            {
              reason: identicalContent
                ? "identical-content"
                : "repeated-suffix-segment",
              len: thisContent.length,
              preview:
                thisContent.slice(0, 80) + (thisContent.length > 80 ? "…" : ""),
              skippedCount: duplicateAssistantSkipCount,
            },
          );
          continue;
        }

        mergedMessages[lastIdx] = {
          ...lastMsg,
          content: (lastMsg.content || "") + (msg.content || ""),
          // N-14（2026-11-06 真机）：合并后的气泡按**最后一段**的时序定位。
          // 原实现沿用首段的 timestamp/lastEventSeq —— 续跑轮次的工具结果没有对应
          // tool_call 块（派生消息只留收尾助手消息），会作为孤儿消息排在更大 seq 上；
          // 此时挂在收尾助手消息里的审批卡片被整条合并气泡拖到这些工具结果**之前**，
          // 用户滚到底部只看到工具返回，看不到「批准/拒绝」（真机复现）。
          timestamp: Math.max(lastMsg.timestamp || 0, msg.timestamp || 0),
          ...(typeof msg.lastEventSeq === "number"
            ? {
                lastEventSeq: Math.max(
                  typeof lastMsg.lastEventSeq === "number"
                    ? lastMsg.lastEventSeq
                    : 0,
                  msg.lastEventSeq,
                ),
              }
            : {}),
          blocks: [
            ...assistantBlocksForMerge(lastMsg),
            ...assistantBlocksForMerge(msg),
          ],
          tool_calls: [
            ...(lastMsg.tool_calls || []),
            ...(msg.tool_calls || []),
          ],
        };
      } else {
        mergedMessages.push({ ...msg });
        lastAssistantWasTerminal = terminal;
      }
    }
    if (duplicateAssistantSkipCount > 0) {
      logger.info("[setMessages:Phase2] 重复 assistant 合并统计", {
        skipped: duplicateAssistantSkipCount,
        dedupMessages: dedupMessages.length,
        mergedMessages: mergedMessages.length,
      });
    }

    // Phase 3: 处理合并后的消息，将工具结果合并到对应 assistant 消息的 tool_call 块中
    const enhancedMessages = mergedMessages.map((msg) => {
      if (msg.role !== "assistant") return msg;

      // H-FIX：只有 blocks 非空且含实际内容块时才走"已有 blocks"分支。
      // 若 blocks 仅含 status/progress（如 compaction 标记），说明流式中状态块被
      // 落盘但正文 text 块缺失，强制走 rebuildBlocksFromContent 从 content 重建。
      if (
        Array.isArray(msg.blocks) &&
        msg.blocks.length > 0 &&
        hasMeaningfulContentBlocks(msg.blocks)
      ) {
        // 先处理已有 blocks：合并工具结果 + 迁移 groupId
        const { blocks: mergedBlocks, hasMergedResult } =
          attachToolResultsToBlocks(msg.blocks, toolResultsByCallId);

        if (hasMergedResult) {
          const merged = { ...msg, blocks: mergedBlocks };
          return {
            ...merged,
            blocks: ensureTextBlockFromContent(merged.blocks, merged),
          };
        }

        // 无匹配工具结果时，执行 groupId 迁移（旧 blocks 兼容）
        const oldBlocksHaveGroupId = msg.blocks.some((b) => b.groupId);
        if (oldBlocksHaveGroupId) {
          const migrated = {
            ...msg,
            blocks: msg.blocks.map((b) => normalizeLoadedBlock(b)),
          };
          return {
            ...migrated,
            blocks: ensureTextBlockFromContent(migrated.blocks, migrated),
          };
        }
        const lastToolCallId = findLastToolCallId(msg);
        const enhancedBlocks = msg.blocks.map((b) => {
          if (b.groupId) return normalizeLoadedBlock(b);
          const id =
            b.toolCallId ||
            b.toolCall?.id ||
            lastToolCallId ||
            generateGroupId();
          return { ...normalizeLoadedBlock(b), groupId: "migrate_" + id }; // "migrate_" 前缀标记历史数据，与流式 "grp_" 区分
        });
        const enhanced = { ...msg, blocks: enhancedBlocks };
        return {
          ...enhanced,
          blocks: ensureTextBlockFromContent(enhanced.blocks, enhanced),
        };
      }

      // 2026-11-24：重建出的 tool_call 块同样要回填工具结果 —— 否则无 blocks 的
      // 存量会话里，能配对的工具卡也只剩参数、组头显示「已中断 0/N」。
      const rebuilt = rebuildBlocksFromContent(msg);
      const { blocks: rebuiltWithResults } = attachToolResultsToBlocks(
        rebuilt,
        toolResultsByCallId,
      );
      return {
        ...msg,
        blocks: rebuiltWithResults,
        tool_calls: undefined,
      };
    });

    // #2812：同一 inboxId 的审批块（历史落盘 + 重连重新合成/重复 attach）按 inboxId 去重，
    // 优先保留已落定（replied/expired）终态，避免重连后出现重复或互相矛盾的审批卡。
    {
      const bestByInbox = new Map<
        string,
        { rank: number; block: Message["blocks"] extends (infer B)[] | undefined ? B : never }
      >();
      const rankOf = (status: unknown) => (status === "pending" ? 1 : 2);
      for (const msg of enhancedMessages) {
        if (msg.role !== "assistant" || !Array.isArray(msg.blocks)) continue;
        for (const b of msg.blocks) {
          const inboxId = (b as { inboxData?: { inboxId?: string; status?: string } })
            .inboxData?.inboxId;
          if (!inboxId) continue;
          const rank = rankOf((b as { inboxData?: { status?: unknown } }).inboxData?.status);
          const prev = bestByInbox.get(inboxId);
          if (!prev || rank > prev.rank) bestByInbox.set(inboxId, { rank, block: b as never });
        }
      }
      if (bestByInbox.size > 0) {
        for (const msg of enhancedMessages) {
          if (msg.role !== "assistant" || !Array.isArray(msg.blocks)) continue;
          const deduped = msg.blocks.filter((b) => {
            const inboxId = (b as { inboxData?: { inboxId?: string } }).inboxData?.inboxId;
            if (!inboxId) return true;
            return bestByInbox.get(inboxId)?.block === (b as never);
          });
          if (deduped.length !== msg.blocks.length) msg.blocks = deduped;
        }
      }
    }

    // 2026-09-27 真机排查：存量 messages.jsonl 的 blocks 在写入路径擦洗上线前落盘，
    // 可能残留 <think>/<response> 协议标签；Phase 3 的"blocks 有效即透传"分支不会净化
    // ⇒ 标签按正文渲染。此处对全部 assistant 消息统一净化一次（与 rebuild 路径同口径）。
    for (const msg of enhancedMessages) {
      if (msg.role === "assistant" && msg.blocks) {
        msg.blocks = stripProtocolTagsInBlocks(msg.blocks);
      }
    }

    /**
     * 2026-11-24（审批状态单一口径）：页内审批卡**已落定**时，就地清掉对应工具卡的
     * `pendingApproval/inboxId` 与「等待」状态（status 置空 ⇒ 组头按「已中断」）。
     *
     * 此前这一步只存在于展示层（`ToolCallGroup` / `ToolExecutionGroup` 各自按
     * `resolvedApprovalInboxIds` 打补丁），而 `setMessages` 合并阶段仍会把
     * 「已处理/已过期」的调用写成 `pendingApproval + status=running` ⇒
     * 任务卡 / 浮动栏 / 会话日志等其它消费方仍可能读到"等待审批"。
     * 现在在**数据源**统一归一，展示层只做防御性兜底。
     * （页内没有卡的情形由 `reconcileResolvedToolApprovals` 异步向后端回查。）
     */
    const inPageResolved = collectApprovalInboxIds(enhancedMessages).resolved;
    if (inPageResolved.size > 0) {
      let cleared = 0;
      for (const msg of enhancedMessages) {
        if (!msg.blocks?.length) continue;
        msg.blocks = msg.blocks.map((block) => {
          const tc = block.type === "tool_call" ? block.toolCall : undefined;
          if (
            !tc ||
            tc.pendingApproval !== true ||
            typeof tc.inboxId !== "string" ||
            !inPageResolved.has(tc.inboxId)
          ) {
            return block;
          }
          cleared++;
          return {
            ...block,
            toolCall: {
              ...tc,
              pendingApproval: undefined,
              inboxId: undefined,
              status: undefined,
            },
          };
        });
      }
      if (cleared > 0) {
        logger.info("[setMessages] 页内审批已落定 ⇒ 清除工具卡等待标记", {
          count: cleared,
        });
      }
    }

    // N-48（2026-09-20）：把**未被任何 assistant 消息消费**的 tool 结果放回列表（孤儿可见性）。
    // 消费判定覆盖三种引用形态（Phase 3 的两条分支都可能消费）：
    //   ① 块内 `toolCall.id`（已归一化块）；② 块内 `toolCallId`（事件派生块）；
    //   ③ 消息级 `tool_calls[].id`（`rebuildBlocksFromContent` 路径）。
    const consumedToolCallIds = new Set<string>();
    for (const msg of enhancedMessages) {
      if (msg.role !== "assistant") continue;
      for (const b of msg.blocks ?? []) {
        const id = b.toolCall?.id ?? b.toolCallId;
        if (id) consumedToolCallIds.add(id);
      }
      for (const tc of msg.tool_calls ?? []) {
        const id = (tc as { id?: string }).id;
        if (id) consumedToolCallIds.add(id);
      }
    }
    // 同一 toolCallId 可能重复出现（投影重复写入，见台账 N-51）⇒ 保留最后一条，与 Phase 1.5 同策略
    //
    // 2026-10-19（真机排查）：分页窗口可能从**一轮中间**开始 —— 位于"页内首条 user 消息"
    // 之前的工具结果，其 assistant tool_call 在**上一页**，不是真正的孤儿（N-48 的语义是
    // 历史数据确实无人消费）。页内没有任何 user 消息 ⇒ 整页都是一轮中间 ⇒ 一律视为边界残片；
    // 缺 `lastEventSeq` 的旧数据保持 N-48 可见性（不做推断）。
    const firstUser = enhancedMessages.find((m) => m.role === "user");
    // #2810：整页全是 tool（enhancedMessages 无任何非 tool）时不得全部按边界残片丢弃，
    // 否则历史会话会被渲染成「暂无消息」；保留折叠组让用户至少看到工具记录。
    const hasNonToolMessage = enhancedMessages.some((m) => m.role !== "tool");
    const isPageBoundaryArtifact = (
      m: (typeof pendingToolMessages)[number],
    ) => {
      if (!firstUser) return hasNonToolMessage;
      const userSeq = firstUser.lastEventSeq;
      const toolSeq = m.lastEventSeq;
      if (typeof userSeq !== "number" || typeof toolSeq !== "number") {
        return false;
      }
      return toolSeq < userSeq;
    };
    const orphanCandidates = pendingToolMessages.filter(
      (m) => m.toolCallId && !consumedToolCallIds.has(m.toolCallId),
    );
    const boundaryArtifacts = orphanCandidates.filter(isPageBoundaryArtifact);
    const orphanToolMessages = [
      ...new Map(
        orphanCandidates
          .filter((m) => !isPageBoundaryArtifact(m))
          .map((m) => [m.toolCallId as string, m]),
      ).values(),
    ];
    if (boundaryArtifacts.length > 0) {
      logger.info("[setMessages:N-48] 丢弃分页边界的孤儿工具结果", {
        count: boundaryArtifacts.length,
        toolCallIds: boundaryArtifacts.map((m) => m.toolCallId),
      });
    }
    if (orphanToolMessages.length > 0) {
      logger.info("[setMessages:N-48] 保留未被消费的 tool 结果（孤儿）", {
        count: orphanToolMessages.length,
        toolCallIds: orphanToolMessages.map((m) => m.toolCallId),
      });
      enhancedMessages.push(...orphanToolMessages);
    }

    // Phase 4: 从历史消息中的 tool_call 块中提取文件路径（仅同步收集，不做异步路径解析）
    const sessionFilesList: FilePreview[] = [];

    for (const msg of enhancedMessages) {
      if (msg.role === "assistant" && msg.blocks) {
        addFilePathsFromBlocks(
          msg.blocks,
          (file) => {
            // 2026-12-03：历史记录里同一产物可能以 `output/a.png` / `output\a.png` /
            // `E:\...\output\a.png` 多种写法出现，仅比较原字符串会留下重复条目。
            if (
              !sessionFilesList.some((f) =>
                isSameSessionFilePath(f.path, file.path),
              )
            ) {
              sessionFilesList.push(file);
            }
          },
          () => get().sessionFiles,
          // 不触发异步 setState：文件路径解析留到预览时按需执行
          () => {},
        );
      }
    }

    // BUG-11 修复（2026-08-23）：移除"历史消息含 question 块 → hasPendingQuestion=true"检测。
    // question 块是持久化消息内容、提交回答后永不移除，此检测会让等待态被历史残留
    // 永久点亮（"AI 正在等待您的回答"死锁根因之一）。真正的等待态只由流式 question
    // chunk（S1）驱动，由 QuestionBlock 提交/流结束/发送新消息清除。

    // BUG-4 修复：sessionFiles 完全替换为当前会话提取的文件列表。
    // 原实现与 get().sessionFiles 合并，切换会话时旧会话文件残留，
    // 导致 knownFilePaths 混入上一会话路径、代码被错误匹配为 FileLink。
    //
    // 排序修复（2026-08-23，消息顺序错乱根因之二）：
    // 按 606833 经验的"单一责任点"规则，统一在 setMessages 做稳定排序。
    // 排序键归一化（B-1，2026-08-23）：lastEventSeq（后端事件派生序，权威）→ timestamp → id。
    //  - 后端 getSessionMessages 已按 lastEventSeq 排序返回（B-2），此排序对其幂等；
    //  - 拦截以下乱序来源：
    //    - JSONL 异步 flush 时写序与逻辑时序不一致
    //    - Phase 1.5 倒序去重的边界情况（相同 id 的多个版本）
    //    - events 派生 + legacy 修复合并后的时序错位（timestamp 同毫秒时 id 字典序与事件序无关）
    //    - 多轮合并后 user/assistant 交叉顺序异常
    // 2026-11-12：剥离「等待审批」收尾提示正文（审批处理完即不再显示，改由审批卡片提示）；
    // 判据走结构化 `awaiting_approval` 标记，只见于该轮助手消息。
    for (let i = 0; i < enhancedMessages.length; i++) {
      enhancedMessages[i] = stripStaleApprovalNotice(enhancedMessages[i]);
    }

    const sortBefore = enhancedMessages.length;
    // P2-9（2026-09-27 审计）：原主键 `lastEventSeq` 对**缺失**者按 0 兜底 ⇒ 缺失方被排到
    // **最前**（无 seq 的消息可能被顶到会话开头，造成整表重排：真机实测
    // `[setMessages:SORT] {total:14, movedCount:14}`）。现改为：**仅当全部消息都有 seq**
    // 才用该主键，否则整体回退 timestamp 序——避免在同一比较器里混用两种键域。
    // 2026-11-18（H1）：主键改为 `firstEventSeq ?? lastEventSeq`（与后端派生/分页**同源**）；
    // 只用 lastEventSeq 会把「回合结束后才落盘的带 id 事件」抬高的消息排到其后 ⇒ 问答翻转。
    const seqOf = (m: (typeof enhancedMessages)[number]): number | undefined =>
      typeof m.firstEventSeq === "number" ? m.firstEventSeq : m.lastEventSeq;
    const allHaveSeq = enhancedMessages.every(
      (m) => typeof seqOf(m) === "number",
    );
    const sortedMessages = [...enhancedMessages].sort((a, b) => {
      // 主键：事件派生序（仅当全体具备时启用）
      if (allHaveSeq) {
        const sa = seqOf(a) as number;
        const sb = seqOf(b) as number;
        if (sa !== sb) return sa - sb;
      }
      // 次键：timestamp 升序（旧→新，从上到下）
      const ta =
        typeof a.timestamp === "number" && Number.isFinite(a.timestamp)
          ? a.timestamp
          : 0;
      const tb =
        typeof b.timestamp === "number" && Number.isFinite(b.timestamp)
          ? b.timestamp
          : 0;
      if (ta !== tb) return ta - tb;
      // 末键：id 字典序（timestamp 相同时的 tie-breaker）
      const ia = typeof a.id === "string" ? a.id : String(a.timestamp ?? "0");
      const ib = typeof b.id === "string" ? b.id : String(b.timestamp ?? "0");
      if (ia < ib) return -1;
      if (ia > ib) return 1;
      return 0;
    });
    const sortedMovedCount = sortedMessages.reduce(
      (cnt, m, i) => cnt + (enhancedMessages[i]?.id === m.id ? 0 : 1),
      0,
    );
    if (sortedMovedCount > 0) {
      logger.warn("[setMessages:SORT] 检测到顺序不一致，已归一化", {
        total: sortBefore,
        movedCount: sortedMovedCount,
        // P2-9：标注本次用的主键域，便于判断"重排"是数据乱序还是键域混用
        primaryKey: allHaveSeq ? "firstEventSeq" : "timestamp",
      });
    }
    // 2026-11-24（批次 3 / B2）：流式中**保留运行态字段** —— 本函数也会被事件驱动的
    // 增量刷新（`mergeRefreshedMessages`）调用，原实现无条件清空 `streamingStatus` /
    // `executionPhase` ⇒ 流式中来一次 inbox 刷新，状态栏/阶段提示就闪断一次。
    // 只有不在流式时才回到空闲态（切会话/历史加载的正常收尾仍生效）。
    const streamingNow = get().isStreaming;
    set({
      // 2026-11-24：连续孤儿工具结果合并为一条（`ToolResultGroup` 折叠渲染），
      // 避免存量会话一屏几十个「工具返回」气泡。
      messages: coalesceConsecutiveToolResults(sortedMessages),
      sessionFiles: sessionFilesList,
      ...(streamingNow ? {} : { streamingStatus: "", executionPhase: null }),
    });

    // 释放会话切换锁后刷新暂存的流式 chunk
    switchState.lock = false;
    if (switchState.pending.length > 0) {
      // 暂存 chunk 的 sessionId 可能与当前会话不一致（跨会话切换），入队到全局 SaveQueue
      const lastChunk = switchState.pending[switchState.pending.length - 1];
      enqueueSaveBlocks(
        lastChunk.sessionId,
        lastChunk.assistantId,
        lastChunk.blocks,
        true, // immediate 保存
      );
      switchState.pending = [];
    }

    // #12：历史加载后从后端恢复 TaskCard 真实状态（fire-and-forget，不阻塞渲染）。
    // 刷新/重连后 planTaskStore 已清空，回退静态快照会永久"执行中"；
    // 后端 Plan 已持久化，扫描 task_decomposition blocks 的 planId 逐个拉取恢复。
    void restorePlanTasks(enhancedMessages);

    // 2026-11-24：分页窗口外的审批卡无法参与前端对账 ⇒ 回查 inbox 真实状态，
    // 清掉已处理/已过期调用的 pendingApproval 残留（fire-and-forget）。
    void reconcileResolvedToolApprovals(set, get);
  } catch (e) {
    // 确保会话切换锁一定释放，防止锁泄漏导致后续流式输出永久阻塞
    switchState.lock = false;
    switchState.pending = [];
    handleClientError(
      e,
      { module: "stores:chat:message", action: "setMessages" },
      "error",
    );
    // 设置空消息列表作为降级，避免界面卡在旧数据上
    set({ messages: [], streamingStatus: "", executionPhase: null });
  }
}
