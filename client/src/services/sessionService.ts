import type {
  ApprovalMode,
  LiriEvent,
  Message,
  MessageBlock,
  Session,
  SecurityTier,
  SecurityTierPreset,
  SessionPermissionMode,
  SessionSandboxPermissionLevel,
  SessionStatus,
  SessionWorkspaceInfo,
} from "../types";
import { http as apiHttp, unwrapOrThrow } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { createLogger } from "../utils/logger";
import { handleClientError } from "../utils/handleError";
import { getOTelTracing } from "../monitoring/otel";
import { setSessionCache } from "../stores/chat/chat-history.slice";
import { importLegacyMessages } from "../stores/chat/legacyMessageImporter";
import i18n from "../i18n";

const logger = createLogger("sessionService");
const isTauri =
  typeof window !== "undefined" &&
  ("__TAURI__" in window || "__TAURI_INTERNALS__" in window);

// 是否已降级到内存模式（后端不可用时设为 true）
let _isUsingFallback = false;

/** 获取当前是否处于降级模式 */
export function isUsingFallback(): boolean {
  return _isUsingFallback;
}

/**
 * N-45（2026-09-20）：取会话**运行态**（流式状态 + yield 状态）。
 *
 * `yieldState` 由后端**读时派生**：`'waiting'` = 本轮已让出、仍在等子任务结算；
 * `'unresolved'` = 已让出但未能自动恢复（进程重启 / 结算丢失）。
 *
 * 走**会话级端点**而非消息字段：真实让出轮次的承载消息会被前端 store 丢弃
 * （`chat-message-set-messages.ts` 只回填有 assistant 配对的 tool 消息，详见台账 N-48），
 * 故会话级状态不受消息管道影响。
 */
/**
 * 会话运行态（`GET /v1/sessions/:id/streaming`）
 *
 * 等待态可见性（2026-09-27 Spec `wait-state-visibility.md` D1）：
 * `pendingWake` = 本会话存在**待触发**的自唤醒等待（`sleep_for` / `sleep_until` /
 * `wake_on_job` / `wake_on_event`）。这类等待**不进** `YieldRegistry` ⇒ 其等待期
 * `yieldState` 为 `undefined`，此前前端因此看不到"仍在等"（界面看起来"答完了"）。
 */
export interface SessionRuntimeStatus {
  streaming: boolean;
  /**
   * 2026-12-02（B4）：本会话是否有**可 attach 的 run**。
   *
   * `streaming` 只说明后端有在跑的流；审批后续跑由服务端内部 `resumeStream()` 启动，
   * 不经 HTTP 流的 `beginRun` ⇒ attach 必 404。UI 仅当本字段为 true 时提供「接入」。
   * 缺省（旧后端）按 `false` 处理（不显示注定失败的动作）。
   */
  attachable?: boolean;
  yieldState?: "waiting" | "unresolved";
  /** 待触发唤醒（多条时取 `triggerAt` 最早的一条；`triggerAt` 仅 timer 类才有） */
  pendingWake?: {
    kind: "timer" | "completion" | "event";
    triggerAt?: number;
    createdAt: number;
  };
  /**
   * 2026-12-02：会话**持久化状态**（后端 `GET /v1/sessions/:id/streaming` 同源下发）。
   *
   * 浮动栏「等待审批」改以 `requires_action` 为唯一判据（原为前端消息派生，
   * 与侧栏徽标是两套判据）。未知/脏值原样透传但不参与判定。
   */
  sessionStatus?: SessionStatus;
}

export async function getSessionRuntimeStatus(
  sessionId: string,
): Promise<SessionRuntimeStatus> {
  const res = await apiHttp.get<{
    streaming?: boolean;
    attachable?: boolean;
    yieldState?: "waiting" | "unresolved";
    sessionStatus?: string;
    pendingWake?: {
      kind?: "timer" | "completion" | "event";
      triggerAt?: number;
      createdAt?: number;
    };
  }>(ENDPOINTS.session.streaming(sessionId));
  const pw = res.data?.pendingWake;
  return {
    streaming: res.data?.streaming === true,
    attachable: res.data?.attachable === true,
    yieldState: res.data?.yieldState,
    // 2026-12-02：持久化会话状态（缺省 ⇒ 不提供，调用方按未知处理；不造默认值）
    ...(typeof res.data?.sessionStatus === "string"
      ? { sessionStatus: res.data.sessionStatus as SessionStatus }
      : {}),
    // 缺字段即"无待触发"（不造默认值）；createdAt 缺失视为非法条目、整条丢弃
    ...(pw && pw.kind && typeof pw.createdAt === "number"
      ? {
          pendingWake: {
            kind: pw.kind,
            ...(typeof pw.triggerAt === "number"
              ? { triggerAt: pw.triggerAt }
              : {}),
            createdAt: pw.createdAt,
          },
        }
      : {}),
  };
}

/**
 * 停止后端该会话正在进行的回复（2026-12-02，B4）。
 *
 * 与本地 `stopMessage()` 的分工：后者只 abort 当前页面的读端（attach 观察者断开
 * **不会**中止后端，见 Spec `stream-attach.md`）；本方法才是「让后端停下来」的
 * 显式信号，覆盖审批后续跑（服务端内部 `resumeStream()`，本页无本地 controller）。
 *
 * 后端幂等：无在跑的流 ⇒ `stopped:false`（不报错）。
 */
export async function stopSessionStream(
  sessionId: string,
): Promise<{ sessionId: string; stopped: boolean }> {
  const res = await apiHttp.post<{ sessionId?: string; stopped?: boolean }>(
    ENDPOINTS.session.stop(sessionId),
  );
  const data = unwrapOrThrow(res);
  return {
    sessionId: data?.sessionId ?? sessionId,
    stopped: data?.stopped === true,
  };
}

// ─── B2（2026-10-30）：按轮摘要契约 ───
/**
 * 一轮的摘要（`roundIndex` 为**绝对轮号**，相对整会话历史）。
 *
 * 与 `client/src/utils/roundSummaries.ts` 的 `RoundSummary` 区别：后者只覆盖**已加载消息**，
 * `roundIndex` 是相对序号；本类型的轮号由后端按全量历史给出，用于把未加载轮次补齐到导航器。
 */
export interface SessionRoundSummary {
  roundIndex: number;
  userMsgId: string;
  userMsg: string;
  assistantMsg: string;
  timestamp: number;
}

// ─── 消息列表规范化：收敛后端响应包装差异 ───
/**
 * normalizeMessageList — 把 `GET /v1/sessions/:id/messages` 的响应统一为 `Message[]`。
 *
 * 该端点 HTTP 路径返回**对象包装** `{ messages: [...] }`，Tauri 回退命令
 * `get_session_messages` 返回裸数组。本模块对外的契约为 `Promise<Message[]>`，
 * 此前 `getMessages` 直接 `return res.data` ⇒ **把对象当数组传出**（类型断言掩盖），
 * 上游 4 个消费者全部受损：`setMessages` 抛 `messages is not iterable`（聊天区被清空）、
 * `importLegacyMessages` 的 `messages.map` 抛错（`loadConversation` 兜底失效）、
 * 会话导出 `persisted.length > 0` 恒 false（静默降级为内存快照）。
 *
 * @param data 原始响应（数组或 `{ messages }` 包装，亦可能是异常形态）
 * @returns 消息数组（异常形态返回空数组）
 */
export function normalizeMessageList(data: unknown): Message[] {
  if (Array.isArray(data)) return data as Message[];
  const wrapped = (data as { messages?: unknown } | null | undefined)?.messages;
  return Array.isArray(wrapped) ? (wrapped as Message[]) : [];
}

// ─── A2：events 回放规范化（防重复渲染的双保险防线） ───
/**
 * normalizeEventsForReplay — 回放前对 events 做规范化，防御重复渲染。
 *
 * 后端写入层只保证 seq 单调递增（相同 seq 拒绝），但无法拦截以下异常：
 *   ① 同一个 turn 块（turn/start → assistant/* → turn/end）被完整回放多次
 *      （每次 seq 递增，写入层无法识别内容重复）
 *   ② 增量合并缓存时出现 seq 重叠（cached tailSeq ≥ 新拉 fromSeq）
 *   ③ 历史损坏行 / 非法 seq 行
 *
 * 处理步骤（按优先级）：
 *   Step 1: 过滤无效事件（seq 非正整数 / JSON 损坏）
 *   Step 2: 按 seq 去重（保留 seq 第一次出现的事件，后者丢弃）
 *   Step 3: 按 seq 升序排序（后端保证单调，但缓存合并 + 增量可能乱序）
 *   Step 4: 重复 turn 块跳过 —— turn/start 的 turn 号已出现过，
 *           则从该 turn/start 起（含）直到下一个 turn/end（含）之间的所有事件全部丢弃。
 *           这是修复 "重新打开会话 AI 输出重复 N 次" 的关键防线。
 *
 * @param events 原始 events（可能含重复 seq / 重复 turn 块）
 * @param loggerLabel 用于日志的标签（如 sessionId）
 * @returns 规范化后的 events（保证 seq 唯一 + 单调 + 无重复 turn 回放）
 */
export function normalizeEventsForReplay(
  events: LiriEvent[],
  loggerLabel: string = "unknown",
): LiriEvent[] {
  // Step 1: 过滤无效事件
  const validEvents = events.filter(
    (e) =>
      e && typeof e.seq === "number" && Number.isFinite(e.seq) && e.seq > 0,
  );
  const invalidCount = events.length - validEvents.length;

  // Step 2: 按 seq 去重（保留首次出现）
  const seenSeqs = new Set<number>();
  const dedupSeqs: LiriEvent[] = [];
  let duplicateSeqCount = 0;
  for (const e of validEvents) {
    if (seenSeqs.has(e.seq)) {
      duplicateSeqCount++;
      continue;
    }
    seenSeqs.add(e.seq);
    dedupSeqs.push(e);
  }

  // Step 3: 按 seq 升序排序
  dedupSeqs.sort((a, b) => a.seq - b.seq);

  // Step 4: 重复 turn 块跳过（仅限"连续重复回放"）
  // 场景：后端异常时同一个 turn 块被完整回放多次（seq 递增但 turn 号相同、内容相同）。
  //
  // ⚠ 修复（2026-08-23，根因：后端重启后 _toolRoundCount 归零 → turn 号重新从 1 开始）：
  // 原实现用全局 seenTurns 集合判断"turn 号是否出现过"，会把重启后的新对话
  // （turn=1 与历史 turn=1 同号，但中间隔着其他 turn / user/message，是合法的新一轮）
  // 误判为"重复回放"并整块删除 → 重新进入会话时信息不全、顺序错乱。
  // 修复：改为"连续重复"判定——仅当上一次 turn 与本 turn 号相同且已正常 turn/end
  // （紧邻重复）才跳过；user/message 是对话边界，遇到时重置判定状态。
  let lastTurnNo: number | null = null; // 上一次 turn/start 的 turn 号
  let lastTurnEnded = false; // 上一次 turn 是否已 turn/end（紧邻重复的必要条件）
  const normalized: LiriEvent[] = [];
  let skipUntilTurnEnd = false;
  let skipStartSeq = 0;
  let skipCount = 0;
  let skippedTurnsCount = 0;

  for (const e of dedupSeqs) {
    if (skipUntilTurnEnd) {
      skipCount++;
      if (e.type === "turn/end") {
        skipUntilTurnEnd = false;
        skippedTurnsCount++;
        logger.warn("[normalizeEvents] 跳过重复 turn 块结束", {
          sessionId: loggerLabel,
          seq: e.seq,
          skipStartSeq,
          skipCount,
        });
      }
      continue;
    }

    if (e.type === "turn/start") {
      const data = e.data as { turn: number } | undefined;
      const turnNo = data?.turn;
      if (
        typeof turnNo === "number" &&
        Number.isFinite(turnNo) &&
        lastTurnNo === turnNo &&
        lastTurnEnded
      ) {
        // 连续重复（同 turn 号紧邻且已完整结束）→ 开启跳过模式直到 turn/end
        skipUntilTurnEnd = true;
        skipStartSeq = e.seq;
        skipCount = 1;
        logger.warn(
          "[normalizeEvents] 检测到连续重复 turn/start，开启跳过至 turn/end",
          {
            sessionId: loggerLabel,
            turn: turnNo,
            seq: e.seq,
          },
        );
        continue;
      }
      if (typeof turnNo === "number" && Number.isFinite(turnNo)) {
        lastTurnNo = turnNo;
      }
      lastTurnEnded = false;
    } else if (e.type === "turn/end") {
      // 记录上一次 turn 已正常结束（供"连续重复"判定）
      lastTurnEnded = true;
    } else if (e.type === "user/message") {
      // 用户消息是新的对话边界：后端重启后 turn 号重新计数是合法场景，
      // 重置判定状态，避免把重启后的新 turn 误判为重复回放
      lastTurnNo = null;
      lastTurnEnded = false;
    }

    normalized.push(e);
  }

  // 如果遇到文件末尾仍在 skipUntilTurnEnd（缺少 turn/end 收尾），记录一条 warn
  if (skipUntilTurnEnd) {
    logger.warn("[normalizeEvents] 文件尾仍在跳过态（缺少 turn/end 收尾）", {
      sessionId: loggerLabel,
      skipStartSeq,
      skipCount,
    });
  }

  const totalRemoved =
    invalidCount + duplicateSeqCount + (dedupSeqs.length - normalized.length);
  if (totalRemoved > 0 || skippedTurnsCount > 0) {
    logger.info("[normalizeEvents] events 规范化完成", {
      sessionId: loggerLabel,
      input: events.length,
      output: normalized.length,
      removed: totalRemoved,
      invalid: invalidCount,
      duplicateSeq: duplicateSeqCount,
      skippedTurns: skippedTurnsCount,
    });
  }
  return normalized;
}

async function getTauriCore() {
  if (!isTauri) return null;
  try {
    return await import("@tauri-apps/api/core");
  } catch (e) {
    handleClientError(e, {
      module: "services:session",
      action: "getTauriCore",
    });
    return null;
  }
}

function createMemorySessionService() {
  _isUsingFallback = true;
  return {
    list: async (): Promise<Session[]> => [],
    create: async (title: string): Promise<Session> => ({
      id: `local-${Date.now()}`,
      title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messageCount: 0,
      roundCount: 0,
    }),
    switch: async (_id: string): Promise<Session> => ({
      id: _id,
      title: "恢复的会话",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messageCount: 0,
      roundCount: 0,
    }),
    delete: async (_id: string): Promise<void> => {},
    rename: async (_id: string, _title: string): Promise<void> => {},
    getCurrent: async (): Promise<Session | null> => null,
  };
}

async function tryTauri<T>(
  method: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  const core = await getTauriCore();
  if (!core) return null;
  try {
    return await core.invoke<T>(method, args);
  } catch (e) {
    handleClientError(e, { module: "services:session", action: "tryTauri" });
    return null;
  }
}

/**
 * 展平 metadata 字段到顶级（BUG #12 展平修复）
 * 后端在 metadata 中存储 titleAutoGenerated，统一提取到顶层字段
 * 同时提取 model → modelId, workspaceId, tasksOverride 等会话绑定资源
 */
function flattenSession<S extends Session | null>(session: S): S {
  if (!session) return session;
  const raw = session as unknown as {
    metadata?: {
      titleAutoGenerated?: boolean;
      model?: string;
      workspaceId?: string;
      providerId?: string;
      workspacePath?: string;
      projectId?: string;
      tasksOverride?: Record<string, string>;
      pinned?: boolean;
      workMode?: "plan" | "do";
      /** B1（2026-11-09）：会话自主度（`demand` = 许愿式；缺省 === interactive） */
      autonomy?: "interactive" | "demand";
      /** 回复详略档（`/effort` 或输入区「回复设置」写入；后端 system prompt 侧消费） */
      effortLevel?: "low" | "medium" | "high" | "auto";
      /** PR-3：会话级审批模式（`auto-local` = 只读 + 工作区内本地写自动执行） */
      approvalMode?: "ask" | "auto-local";
      /** P1（2026-11-04）：会话级权限模式（9 档；null/缺省 ⇒ 跟随进程默认档） */
      permission_mode?: string | null;
      /** 2026-12-20（P0 默认安全 Web UI）：会话级沙箱权限位（三档 preset 写入） */
      sandboxPermissionLevel?: string;
      /** 会话类型（本地桌面会话 = local） */
      sessionType?: string;
      /** 2026-11-21（P1-2）：最近一次审批已过期（未执行）的时间戳 */
      approvalExpiredAt?: number;
      /** A6（2026-12-02）：崩溃恢复 / 启动对账标记（给状态徽标补原因摘要） */
      crashRecovery?: string;
      statusReconcile?: string;
      /** 2026-12-25：会话读状态/归档 */
      lastReadAt?: number;
      archivedAt?: string | null;
    };
  };
  const rawAutonomy =
    raw.metadata?.autonomy ?? (session as { autonomy?: unknown }).autonomy;
  const autonomy =
    rawAutonomy === "interactive" || rawAutonomy === "demand"
      ? rawAutonomy
      : undefined;
  const rawSandboxLevel =
    raw.metadata?.sandboxPermissionLevel ??
    (session as { sandboxPermissionLevel?: unknown }).sandboxPermissionLevel;
  const sandboxPermissionLevel: SessionSandboxPermissionLevel | undefined =
    rawSandboxLevel === "readonly" ||
    rawSandboxLevel === "standard" ||
    rawSandboxLevel === "full"
      ? rawSandboxLevel
      : undefined;
  const rawSessionType =
    raw.metadata?.sessionType ??
    (session as { sessionType?: unknown }).sessionType ??
    (session as { type?: unknown }).type;
  const sessionType =
    typeof rawSessionType === "string" ? rawSessionType : undefined;
  return {
    ...session,
    titleAutoGenerated: raw.metadata?.titleAutoGenerated,
    pinned: raw.metadata?.pinned || (session as { pinned?: boolean }).pinned,
    workMode:
      raw.metadata?.workMode ||
      (session as { workMode?: "plan" | "do" }).workMode,
    // B1（2026-11-09）：自主度（只认白名单值；缺省/脏值 ⇒ undefined === interactive）
    autonomy,
    // PR-3：审批模式（缺省 ask；只认白名单值）
    approvalMode:
      raw.metadata?.approvalMode === "auto-local"
        ? "auto-local"
        : (session as { approvalMode?: "ask" | "auto-local" }).approvalMode ===
            "auto-local"
          ? "auto-local"
          : "ask",
    effortLevel:
      raw.metadata?.effortLevel ||
      (session as { effortLevel?: "low" | "medium" | "high" | "auto" })
        .effortLevel,
    // P1（2026-11-04）：权限模式（只认字符串；null/脏值 ⇒ 视为"跟随默认"，不造默认值）
    permissionMode:
      typeof raw.metadata?.permission_mode === "string"
        ? (raw.metadata.permission_mode as SessionPermissionMode)
        : undefined,
    // 2026-12-20（P0 默认安全 Web UI）：会话级沙箱权限位与会话类型
    ...(sandboxPermissionLevel ? { sandboxPermissionLevel } : {}),
    ...(sessionType ? { sessionType } : {}),
    modelId: raw.metadata?.model || session.modelId,
    providerId: raw.metadata?.providerId || session.providerId,
    workspaceId: raw.metadata?.workspaceId || session.workspaceId,
    workspacePath:
      raw.metadata?.workspacePath ||
      (session as { workspacePath?: string }).workspacePath,
    tasksOverride:
      (raw.metadata?.tasksOverride as Record<string, string> | undefined) ||
      session.tasksOverride,
    // N-64（2026-09-20）：项目归属的**权威事实面** —— 后端 `effectiveProjectId()`
    // 即以 `metadata.projectId` 优先判定（legacy `workspaceId` 的 `project-` 前缀兜底），
    // 此前 flatten 未提取该字段 ⇒ 前端消费点只能退而用 `workspaceId`（后端创建时不写）
    // ⇒ "项目是否已有会话"恒判为否 ⇒ 反复创建。此处补齐提取。
    projectId:
      raw.metadata?.projectId || (session as { projectId?: string }).projectId,
    // 2026-11-21（P1-2）：最近一次审批已过期（未执行）的持久化时间戳
    approvalExpiredAt:
      typeof raw.metadata?.approvalExpiredAt === "number"
        ? raw.metadata.approvalExpiredAt
        : (session as { approvalExpiredAt?: number }).approvalExpiredAt,
    // A6（2026-12-02）：崩溃恢复 / 启动对账标记（只取字符串；缺省/脏值 ⇒ 不提供原因）
    crashRecovery:
      typeof raw.metadata?.crashRecovery === "string"
        ? raw.metadata.crashRecovery
        : (session as { crashRecovery?: string }).crashRecovery,
    statusReconcile:
      typeof raw.metadata?.statusReconcile === "string"
        ? raw.metadata.statusReconcile
        : (session as { statusReconcile?: string }).statusReconcile,
    hasUnread: (session as { hasUnread?: unknown }).hasUnread === true,
    ...(raw.metadata?.lastReadAt !== undefined
      ? { lastReadAt: raw.metadata.lastReadAt }
      : {}),
    ...(raw.metadata?.archivedAt !== undefined
      ? { archivedAt: raw.metadata.archivedAt }
      : {}),
  };
}

/**
 * 创建会话
 * @param title 会话标题
 * @param options 可选：绑定模型ID、工作空间ID
 */
/** 消息全文搜索命中（/v1/sessions/messages/search） */
export interface MessageSearchHit {
  id: string;
  sessionId?: string;
  messageId?: string;
  title: string;
  content: string;
  snippet: string;
  score: number;
  timestamp: number;
}

/** 消息全文搜索元信息（meta=1 时返回） */
export interface MessageSearchMeta {
  skippedShards: number;
  timedOut: boolean;
}

export const sessionService = {
  /**
   * 列出会话。
   *
   * 2026-10-31（隔离缺陷 P2）：可选传入作用域 —— 后端 `applySessionScopeFilter`
   * 是唯一实现，`lite` / 非 `lite` 同口径。**不传 = 全量**（统计页、项目计数等
   * 依赖全量的调用方保持原行为）。
   */
  list: (opts?: {
    moduleType?: string;
    projectId?: string;
    includeArchived?: boolean;
  }): Promise<Session[]> => {
    return getOTelTracing().asyncWrap("services:session:list", async () => {
      try {
        const params = new URLSearchParams();
        if (opts?.moduleType?.trim()) {
          params.set("moduleType", opts.moduleType.trim());
        }
        if (opts?.projectId?.trim()) {
          params.set("projectId", opts.projectId.trim());
        }
        if (opts?.includeArchived) {
          params.set("includeArchived", "true");
        }
        const query = params.toString();
        const url = query
          ? `${ENDPOINTS.session.base}?${query}`
          : ENDPOINTS.session.base;
        const res = await apiHttp.get<Session[]>(url);
        if (res.ok) {
          _isUsingFallback = false;
          return (res.data ?? []).map(flattenSession);
        }
        logger.warn("获取会话列表失败", { error: res.error });
      } catch (e) {
        handleClientError(e, { module: "services:session", action: "list" });
        // 网络错误，尝试降级
      }
      const result = await tryTauri<Session[]>("list_sessions");
      if (result) return result.map(flattenSession);
      // F-01：后端与 Tauri 均不可用时不返回假空列表——原实现静默降级到内存服务
      // （内存服务 list 恒为 []），被 loadChatSessions 视作"权威空列表"→ 当前会话被误清空
      // （标题回"请选择会话"、currentSessionId 被 persist 写盘，刷新也回不来）。
      // 与 switch/delete/rename 的"上抛"策略对齐：真失败即抛错，由调用方
      // （loadChatSessions catch 分支保留现有会话）处理，而非伪装成合法空列表。
      throw new Error(i18n.t("chat.sessionListFailed"));
    });
  },

  /**
   * P2-4（2026-12-07）：分页列出会话（仅列表首屏/加载更多使用）。
   *
   * 后端契约：`GET /v1/sessions?paginated=1&limit=N&offset=M` ⇒
   * `{ items, total, limit, offset }`；不传 `paginated=1` 时仍返回数组，
   * 既有调用方（统计页、项目计数等）行为不变。
   */
  listPage: (opts: {
    limit: number;
    offset: number;
    moduleType?: string;
    projectId?: string;
  }): Promise<{ items: Session[]; total: number }> => {
    return getOTelTracing().asyncWrap("services:session:listPage", async () => {
      try {
        const params = new URLSearchParams();
        params.set("paginated", "1");
        params.set("limit", String(Math.max(1, Math.floor(opts.limit))));
        params.set("offset", String(Math.max(0, Math.floor(opts.offset))));
        if (opts.moduleType?.trim()) {
          params.set("moduleType", opts.moduleType.trim());
        }
        if (opts.projectId?.trim()) {
          params.set("projectId", opts.projectId.trim());
        }
        const res = await apiHttp.get<{
          items?: Session[];
          total?: number;
        }>(`${ENDPOINTS.session.base}?${params.toString()}`);
        if (res.ok) {
          _isUsingFallback = false;
          const data = res.data as unknown;
          // 兼容旧后端：未识别 paginated=1 时仍返回数组 ⇒ 本地切片
          if (Array.isArray(data)) {
            const all = (data as Session[]).map(flattenSession);
            const offset = Math.max(0, Math.floor(opts.offset));
            return {
              items: all.slice(offset, offset + Math.max(1, opts.limit)),
              total: all.length,
            };
          }
          const page = data as { items?: Session[]; total?: number } | null;
          const items = (page?.items ?? []).map(flattenSession);
          return { items, total: page?.total ?? items.length };
        }
        logger.warn("获取会话分页失败", { error: res.error });
      } catch (e) {
        handleClientError(e, {
          module: "services:session",
          action: "listPage",
        });
      }
      // Tauri 降级：无分页接口 ⇒ 全量拉取后本地切片（语义与后端一致）
      const result = await tryTauri<Session[]>("list_sessions");
      if (result) {
        const all = result.map(flattenSession);
        const offset = Math.max(0, Math.floor(opts.offset));
        return {
          items: all.slice(offset, offset + Math.max(1, opts.limit)),
          total: all.length,
        };
      }
      throw new Error(i18n.t("chat.sessionListFailed"));
    });
  },

  /**
   * 全文搜索历史消息（后端 FTS5 倒排索引）
   * 2026-09-18：全局搜索"搜不到历史消息"根因是只过滤会话标题，
   * 未调用后端消息全文搜索；此方法接入 /v1/sessions/messages/search。
   */
  searchMessages: (
    q: string,
    limit?: number,
    opts?: { moduleType?: string },
  ): Promise<MessageSearchHit[]> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchMessages",
      async () => {
        const params = new URLSearchParams({ q });
        if (limit) params.set("limit", String(limit));
        // N-66：作用域下推 —— 仅侧栏传（当前模块）；全局搜索不传 ⇒ 保持跨模块语义
        if (opts?.moduleType) params.set("moduleType", opts.moduleType);
        const res = await apiHttp.get<MessageSearchHit[]>(
          `${ENDPOINTS.session.messagesSearch}?${params.toString()}`,
        );
        if (res.ok) return res.data ?? [];
        throw new Error(
          res.error?.message ?? i18n.t("chat.searchMessagesFailed"),
        );
      },
    );
  },

  /**
   * 全文搜索历史消息（带元信息）
   * 2026-12-07：`meta=1` ⇒ 后端返回 `{results, meta}`，UI 可提示“部分结果”。
   */
  searchMessagesWithMeta: (
    q: string,
    limit?: number,
    opts?: { moduleType?: string },
  ): Promise<{ results: MessageSearchHit[]; meta: MessageSearchMeta }> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchMessagesWithMeta",
      async () => {
        const params = new URLSearchParams({ q, meta: "1" });
        if (limit) params.set("limit", String(limit));
        if (opts?.moduleType) params.set("moduleType", opts.moduleType);
        const res = await apiHttp.get<{
          results: MessageSearchHit[];
          meta: MessageSearchMeta;
        }>(`${ENDPOINTS.session.messagesSearch}?${params.toString()}`);
        if (res.ok) {
          return (
            res.data ?? {
              results: [],
              meta: { skippedShards: 0, timedOut: false },
            }
          );
        }
        throw new Error(
          res.error?.message ?? i18n.t("chat.searchMessagesFailed"),
        );
      },
    );
  },

  create: (
    title: string,
    options?: {
      modelId?: string;
      workspaceId?: string;
      workspacePath?: string;
      moduleType?: string;
      projectId?: string;
      temporary?: boolean;
    },
  ): Promise<Session> => {
    return getOTelTracing().asyncWrap(
      "services:session:createSession",
      async () => {
        try {
          const body: Record<string, unknown> = { title };
          if (options?.modelId) body.model = options.modelId;
          if (options?.workspaceId) body.workspaceId = options.workspaceId;
          if (options?.workspacePath)
            body.workspace_path = options.workspacePath;
          if (options?.moduleType) body.moduleType = options.moduleType;
          if (options?.projectId) body.projectId = options.projectId;
          // A1 临时对话：temporary=true 透传（后端写入 metadata 持久化标记）
          if (options?.temporary === true) body.temporary = true;
          const res = await apiHttp.post<Session>(ENDPOINTS.session.base, body);
          if (res.ok) {
            _isUsingFallback = false;
            return flattenSession(res.data as Session);
          }
          logger.warn("创建会话失败", { error: res.error });
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "create",
          });
          // 网络错误
        }
        const result = await tryTauri<Session>("create_session", { title });
        if (result) return flattenSession(result);
        // W1 修复：HTTP 与 Tauri 均不可用时，原实现返回内存假会话（id 为 local-*，
        // list() 返回空、刷新即失，UI 却显示"创建成功"——静默假成功）。
        // 改为显式抛错，由调用方展示失败（对齐 switch() 的 N1 404 上抛语义）。
        throw new Error(i18n.t("chat.createSessionUnavailable"));
      },
    );
  },

  /**
   * D3（2026-08-24）：事件级 fork——复制源会话事件前缀生成分支会话
   * @param sourceId 源会话 ID
   * @param options boundary（缺省 = 源 tailSeq，fork 全量历史）、childTitle、
   *   truncateBeforeMessageId（2026-10-16：「编辑并另存为分支」只保留该消息**之前**的
   *   历史；边界由后端在源会话事件上解析，`boundary` 解析为 0 时子会话为零种子）
   * @returns 子会话 + 复制边界与数量；open turn / 无效 boundary / 截断目标不在事件日志
   *   时后端 400 → 抛错
   */
  forkSession: (
    sourceId: string,
    options?: {
      boundary?: number;
      childTitle?: string;
      truncateBeforeMessageId?: string;
    },
  ): Promise<{ session: Session; boundary: number; copied: number }> => {
    return getOTelTracing().asyncWrap(
      "services:session:forkSession",
      async () => {
        const body: Record<string, unknown> = {};
        if (options?.boundary !== undefined) body.boundary = options.boundary;
        if (options?.childTitle !== undefined)
          body.childTitle = options.childTitle;
        if (options?.truncateBeforeMessageId !== undefined)
          body.truncateBeforeMessageId = options.truncateBeforeMessageId;
        const res = await apiHttp.post<{
          session: Session;
          boundary: number;
          copied: number;
        }>(ENDPOINTS.session.fork(sourceId), body);
        if (!res.ok) {
          const msg = (res.data as { error?: { message?: string } } | null)
            ?.error?.message;
          throw new Error(msg ?? i18n.t("chat.branchCreateFailed"));
        }
        return {
          session: flattenSession(res.data?.session as Session),
          boundary: res.data?.boundary ?? 0,
          copied: res.data?.copied ?? 0,
        };
      },
    );
  },

  /** 2026-12-25：会话读取切面 opening 快照（observation + liveTurnSnapshot） */
  getObservation: (sessionId: string): Promise<unknown> => {
    return getOTelTracing().asyncWrap("services:session:observation", async () => {
      const res = await apiHttp.get<unknown>(
        ENDPOINTS.session.observation(sessionId),
      );
      if (!res.ok || !res.data) {
        throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionObservationFailed"));
      }
      return res.data;
    });
  },

  /** 2026-12-25：全日志 turn outline */
  getTurnOutline: (
    sessionId: string,
    limit?: number,
  ): Promise<{
    turns: Array<{
      turnIndex: number;
      turnId?: string;
      startSeq: number;
      endSeq: number | null;
      status: "open" | "settled";
      userPreview: string;
      assistantPreview: string;
    }>;
    totalTurns: number;
    lastSeq: number;
    eventRevision: string;
    hasMore?: boolean;
  }> => {
    return getOTelTracing().asyncWrap("services:session:turnOutline", async () => {
      const params: Record<string, string> = {};
      if (limit !== undefined) params.limit = String(limit);
      const res = await apiHttp.get<{
        turns: Array<{
          turnIndex: number;
          turnId?: string;
          startSeq: number;
          endSeq: number | null;
          status: "open" | "settled";
          userPreview: string;
          assistantPreview: string;
        }>;
        totalTurns: number;
        lastSeq: number;
        eventRevision: string;
        hasMore?: boolean;
      }>(ENDPOINTS.session.turnOutline(sessionId), { params });
      if (!res.ok || !res.data) {
        throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionTurnOutlineFailed"));
      }
      return res.data;
    });
  },

  /** 2026-12-25：全日志结构化事件搜索 */
  searchEvents: (
    sessionId: string,
    opts: {
      q: string;
      types?: string[];
      kinds?: Array<"message" | "tool">;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{
    hits: Array<{
      seq: number;
      type: string;
      time: number;
      role?: string;
      toolName?: string;
      messageId?: string;
      snippet: string;
      score: number;
    }>;
    total: number;
    nextCursor?: string;
    eventRevision: string;
  }> => {
    return getOTelTracing().asyncWrap("services:session:searchEvents", async () => {
      const params: Record<string, string> = { q: opts.q };
      if (opts.types?.length) params.types = opts.types.join(",");
      if (opts.kinds?.length) params.kinds = opts.kinds.join(",");
      if (opts.limit !== undefined) params.limit = String(opts.limit);
      if (opts.cursor) params.cursor = opts.cursor;
      const res = await apiHttp.get<{
        hits: Array<{
          seq: number;
          type: string;
          time: number;
          role?: string;
          toolName?: string;
          messageId?: string;
          snippet: string;
          score: number;
        }>;
        total: number;
        nextCursor?: string;
        eventRevision: string;
      }>(ENDPOINTS.session.eventsSearch(sessionId), { params });
      if (!res.ok || !res.data) {
        throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionEventSearchFailed"));
      }
      return res.data;
    });
  },

  /** 2026-12-25：服务端脱敏转录 Markdown 导出（blob 响应） */
  exportTranscriptMarkdown: (
    sessionId: string,
    opts?: { redact?: boolean },
  ): Promise<Blob> => {
    return getOTelTracing().asyncWrap(
      "services:session:exportTranscriptMarkdown",
      async () => {
        const params: Record<string, string> = { format: "md" };
        if (opts?.redact === false) params.redact = "0";
        const res = await apiHttp.get<Blob>(
          ENDPOINTS.session.exportTranscript(sessionId),
          { params, responseType: "blob" },
        );
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "导出会话转录失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：跨会话引用只读上下文（脱敏 + 预算裁剪） */
  getSessionReferenceContext: (
    ids: string[],
    opts?: { maxMessages?: number; maxChars?: number },
  ): Promise<{
    references: Array<{
      sessionId: string;
      label: string;
      exists: boolean;
      archived: boolean;
      messageCount: number;
      messages: Array<{ role: string; content: string }>;
      truncated: boolean;
    }>;
    text: string;
    truncated: boolean;
    byteLength: number;
    redactedCount: number;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:getSessionReferenceContext",
      async () => {
        const params: Record<string, string> = { ids: ids.join(",") };
        if (opts?.maxMessages !== undefined) {
          params.maxMessages = String(opts.maxMessages);
        }
        if (opts?.maxChars !== undefined) {
          params.maxChars = String(opts.maxChars);
        }
        const res = await apiHttp.get<{
          references: Array<{
            sessionId: string;
            label: string;
            exists: boolean;
            archived: boolean;
            messageCount: number;
            messages: Array<{ role: string; content: string }>;
            truncated: boolean;
          }>;
          text: string;
          truncated: boolean;
          byteLength: number;
          redactedCount: number;
        }>(ENDPOINTS.session.sessionReferenceContext, { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "构建会话引用上下文失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：解析跨会话引用目标（存在性/标题/归档状态） */
  resolveSessionReferences: (
    ids: string[],
  ): Promise<{
    references: Array<{
      sessionId: string;
      exists: boolean;
      label: string;
      title?: string;
      archived: boolean;
      moduleType?: string;
    }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:resolveSessionReferences",
      async () => {
        const res = await apiHttp.get<{
          references: Array<{
            sessionId: string;
            exists: boolean;
            label: string;
            title?: string;
            archived: boolean;
            moduleType?: string;
          }>;
        }>(ENDPOINTS.session.resolveSessionReferences, {
          params: { ids: ids.join(",") },
        });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "解析会话引用失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：会话全日志遥测统计（token/缓存/错误/耗时） */
  getSessionStats: (
    sessionId: string,
  ): Promise<{
    messageCount: number;
    userMessageCount: number;
    assistantMessageCount: number;
    turnCount: number;
    toolCallCount: number;
    toolResultCount: number;
    compactionCount: number;
    eventCount: number;
    turns: number;
    steps: number;
    toolCalls: number;
    llmRequests: number;
    llmWallMs: number;
    toolWallMs: number;
    firstTokenMs?: number;
    decodeMs?: number;
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalTokens: number;
    llmErrorCount: number;
    llmAbortedCount: number;
    toolErrorCount: number;
    lastSeq: number;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:getSessionStats",
      async () => {
        const res = await apiHttp.get<{
          messageCount: number;
          userMessageCount: number;
          assistantMessageCount: number;
          turnCount: number;
          toolCallCount: number;
          toolResultCount: number;
          compactionCount: number;
          eventCount: number;
          turns: number;
          steps: number;
          toolCalls: number;
          llmRequests: number;
          llmWallMs: number;
          toolWallMs: number;
          firstTokenMs?: number;
          decodeMs?: number;
          promptTokens: number;
          completionTokens: number;
          cacheReadTokens: number;
          cacheCreationTokens: number;
          totalTokens: number;
          llmErrorCount: number;
          llmAbortedCount: number;
          toolErrorCount: number;
          lastSeq: number;
        }>(ENDPOINTS.session.stats(sessionId));
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "获取会话统计失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：服务端转录导出（json 便于客户端直接消费；md 由服务端文本接口提供） */
  exportTranscriptJson: (
    sessionId: string,
    opts?: { redact?: boolean },
  ): Promise<{
    sessionId: string;
    title: string;
    exportedAt: number;
    messageCount: number;
    messages: Array<{ role: string; content: string }>;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:exportTranscript",
      async () => {
        const params: Record<string, string> = { format: "json" };
        if (opts?.redact === false) params.redact = "0";
        const res = await apiHttp.get<{
          sessionId: string;
          title: string;
          exportedAt: number;
          messageCount: number;
          messages: Array<{ role: string; content: string }>;
        }>(ENDPOINTS.session.exportTranscript(sessionId), { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "导出会话转录失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：跨会话结构化事件搜索 */
  searchAllEvents: (opts: {
    q: string;
    types?: string[];
    kinds?: Array<"message" | "tool">;
    moduleType?: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<{
    hits: Array<{
      seq: number;
      type: string;
      time: number;
      role?: string;
      toolName?: string;
      messageId?: string;
      snippet: string;
      score: number;
      sessionId: string;
      sessionTitle?: string;
    }>;
    total: number;
    nextCursor?: string;
    revision?: string;
    staleCursor?: boolean;
    searchedSessions?: number;
    filteredSessions?: { archivedExcluded: number; moduleExcluded: number };
    truncated?: boolean;
    truncationReasons?: string[];
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:searchAllEvents",
      async () => {
        const params: Record<string, string> = { q: opts.q };
        if (opts.types?.length) params.types = opts.types.join(",");
        if (opts.kinds?.length) params.kinds = opts.kinds.join(",");
        if (opts.moduleType) params.moduleType = opts.moduleType;
        if (opts.includeArchived) params.includeArchived = "true";
        if (opts.limit !== undefined) params.limit = String(opts.limit);
        if (opts.cursor) params.cursor = opts.cursor;
        const res = await apiHttp.get<{
          hits: Array<{
            seq: number;
            type: string;
            time: number;
            role?: string;
            toolName?: string;
            messageId?: string;
            snippet: string;
            score: number;
            sessionId: string;
            sessionTitle?: string;
          }>;
          total: number;
          nextCursor?: string;
          revision?: string;
          staleCursor?: boolean;
          searchedSessions?: number;
          filteredSessions?: { archivedExcluded: number; moduleExcluded: number };
          truncated?: boolean;
          truncationReasons?: string[];
        }>(ENDPOINTS.session.allEventsSearch, { params });
        if (!res.ok || !res.data) {
          throw new Error(
            typeof res.error === "string" && res.error
              ? res.error
              : "跨会话事件搜索失败",
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：会话读状态 */
  getReadState: (
    sessionId: string,
  ): Promise<{
    sessionId: string;
    lastReadSeq: number;
    lastReadAt?: number;
    lastSeq: number;
    hasUnread: boolean;
  }> => {
    return getOTelTracing().asyncWrap("services:session:readState", async () => {
      const res = await apiHttp.get<{
        sessionId: string;
        lastReadSeq: number;
        lastReadAt?: number;
        lastSeq: number;
        hasUnread: boolean;
      }>(ENDPOINTS.session.readState(sessionId));
      if (!res.ok || !res.data) {
        throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionReadStateGetFailed"));
      }
      return res.data;
    });
  },

  markRead: (
    sessionId: string,
    lastReadSeq?: number,
  ): Promise<{
    sessionId: string;
    lastReadSeq: number;
    lastReadAt?: number;
    lastSeq: number;
    hasUnread: boolean;
  }> => {
    return getOTelTracing().asyncWrap("services:session:markRead", async () => {
      const body: Record<string, unknown> = {};
      if (lastReadSeq !== undefined) body.lastReadSeq = lastReadSeq;
      const res = await apiHttp.post<{
        sessionId: string;
        lastReadSeq: number;
        lastReadAt?: number;
        lastSeq: number;
        hasUnread: boolean;
      }>(ENDPOINTS.session.readState(sessionId), body);
      if (!res.ok || !res.data) {
        throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionReadStateUpdateFailed"));
      }
      return res.data;
    });
  },

  /** 2026-12-25：归档/取消归档（不删除事件与子会话） */
  archive: (sessionId: string): Promise<{ ok: boolean }> => {
    return getOTelTracing().asyncWrap("services:session:archive", async () => {
      const res = await apiHttp.post<{ ok: boolean }>(
        ENDPOINTS.session.archive(sessionId),
        {},
      );
      if (!res.ok) throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionArchiveFailed"));
      return res.data ?? { ok: true };
    });
  },

  unarchive: (sessionId: string): Promise<{ ok: boolean }> => {
    return getOTelTracing().asyncWrap("services:session:unarchive", async () => {
      const res = await apiHttp.post<{ ok: boolean }>(
        ENDPOINTS.session.unarchive(sessionId),
        {},
      );
      if (!res.ok) throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionUnarchiveFailed"));
      return res.data ?? { ok: true };
    });
  },

  getLineage: (
    sessionId: string,
  ): Promise<{
    sessionId: string;
    parentSessionId?: string;
    seedLength?: number;
    ancestors: Array<{ id: string; title?: string }>;
    children: Array<{ id: string; title?: string }>;
  }> => {
    return getOTelTracing().asyncWrap("services:session:lineage", async () => {
      const res = await apiHttp.get<{
        sessionId: string;
        parentSessionId?: string;
        seedLength?: number;
        ancestors: Array<{ id: string; title?: string }>;
        children: Array<{ id: string; title?: string }>;
      }>(ENDPOINTS.session.lineage(sessionId));
      if (!res.ok || !res.data) {
        throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionLineageFailed"));
      }
      return res.data;
    });
  },

  getInputQueue: (
    sessionId: string,
  ): Promise<{
    items: Array<{
      inputId: string;
      text: string;
      source: string;
      status: string;
      createdAt: number;
    }>;
    eventRevision?: string;
  }> => {
    return getOTelTracing().asyncWrap("services:session:inputQueue", async () => {
      const res = await apiHttp.get<{
        items: Array<{
          inputId: string;
          text: string;
          source: string;
          status: string;
          createdAt: number;
        }>;
        eventRevision?: string;
      }>(ENDPOINTS.session.inputQueue(sessionId));
      if (!res.ok || !res.data) {
        throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionInputQueueFailed"));
      }
      return res.data;
    });
  },

  cancelQueuedInput: (
    sessionId: string,
    inputId: string,
  ): Promise<{ ok: boolean }> => {
    return getOTelTracing().asyncWrap("services:session:cancelInput", async () => {
      const res = await apiHttp.delete<{ ok: boolean }>(
        ENDPOINTS.session.steerCancel(sessionId, inputId),
      );
      if (!res.ok) throw new Error(typeof res.error === "string" && res.error ? res.error : i18n.t("chat.sessionCancelQueuedInputFailed"));
      return res.data ?? { ok: true };
    });
  },

  switch: (id: string): Promise<Session> => {
    return getOTelTracing().asyncWrap(
      "services:session:switchSession",
      async () => {
        try {
          const res = await apiHttp.post<Session>(
            ENDPOINTS.session.switchById(id),
          );
          if (res.ok) {
            _isUsingFallback = false;
            return flattenSession(res.data as Session);
          }
          // N1 修复：404 = 会话不存在（后端 P2-3 已改为显式 404，不再静默重建空会话）。
          // 原实现静默降级到内存假会话（title:"恢复的会话"），switchChatSession 无
          // 假会话检测 → 空壳会话"复活"。404 直接抛出，由调用方清理残留并切换。
          // #10 修复：与 delete/rename 统一为 status>=400 上抛——原实现仅 404 上抛，
          // HTTP 500 等业务失败仍降级到内存假会话，switchChatSession 用它覆盖标题并
          // set currentSessionId，制造"切换成功"假象。
          const status = res.error?.code ?? 500;
          logger.warn("切换会话失败（后端明确错误，不再降级）", {
            id,
            error: res.error,
          });
          if (status >= 400) {
            const err = new Error(
              i18n.t("chat.switchSessionFailed", {
                message: res.error?.message ?? `HTTP ${status}`,
              }),
            );
            (err as unknown as Record<string, unknown>).statusCode = status;
            throw err;
          }
        } catch (e) {
          // 业务错误（带 statusCode）直接上抛（不做 Tauri/内存降级）
          if ((e as { statusCode?: number })?.statusCode) throw e;
          handleClientError(e, {
            module: "services:session",
            action: "switch",
          });
          // 网络错误
        }
        const result = await tryTauri<Session>("switch_session", { id });
        if (result) return flattenSession(result);
        return createMemorySessionService().switch(id);
      },
    );
  },

  delete: (id: string): Promise<void> => {
    return getOTelTracing().asyncWrap(
      "services:session:deleteSession",
      async () => {
        try {
          const res = await apiHttp.delete<void>(ENDPOINTS.session.byId(id));
          if (res.ok) {
            _isUsingFallback = false;
            return;
          }
          // R1 修复（复查闭环 BUG-3）：后端明确失败（5xx）时抛错、不做降级——
          // BUG-3 后端已改为持久化删除失败返回 500，若前端仍静默降级成功，
          // deleteChatSession 会清理本地记录 → 用户看到删除成功但磁盘残留，
          // 刷新后会话"复活"（BUG-3 想消灭的场景依然存在）。
          // 与 switch 的 N1（404 抛错）同思路：明确业务错误上抛，仅纯网络错误
          // （fetch 抛出进 catch）才尝试 Tauri/内存降级。
          const status = res.error?.code ?? 500;
          logger.warn("删除会话失败（后端明确错误，不再降级）", {
            id,
            error: res.error,
          });
          // P3 修复（2026-08-14 排查）：status >= 400 上抛——原实现仅覆盖 5xx，
          // 404（会话不存在）仍走 Tauri/内存降级 →「假删除成功」残留（R1 只覆盖 5xx）。
          // 404 与 switch 的 N1 一致：明确业务错误上抛，由调用方清理残留并切换。
          if (status >= 400) {
            const err = new Error(
              `删除会话失败: ${res.error?.message ?? `HTTP ${status}`}`,
            );
            (err as unknown as Record<string, unknown>).statusCode = status;
            throw err;
          }
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "delete",
          });
          // 纯网络错误（fetch 抛出）→ 尝试 Tauri/内存降级；业务错误（5xx）直接上抛
          if ((e as { statusCode?: number })?.statusCode) throw e;
          // 网络错误
        }
        const result = await tryTauri<void>("delete_session", { id });
        if (result !== null) return;
        return createMemorySessionService().delete(id);
      },
    );
  },

  rename: (id: string, title: string): Promise<void> => {
    return getOTelTracing().asyncWrap(
      "services:session:renameSession",
      async () => {
        // 排查日志：rename 全链路（开始/后端成功/业务失败/网络降级），
        // 与 switchChatSession 的"①开始/✅完成"风格对齐
        logger.info("rename:①开始", { id, title });
        try {
          const res = await apiHttp.put<void>(ENDPOINTS.session.byId(id), {
            title,
          });
          if (res.ok) {
            _isUsingFallback = false;
            logger.info("rename:✅后端重命名成功", { id });
            return;
          }
          // L6 修复（会话系统排查 2026-08-13）：后端明确失败（4xx/5xx）时抛带
          // statusCode 的错误并上抛，不做 Tauri/内存降级——与 delete 的 R1 修复、
          // switch 的 N1 修复策略一致。原实现所有错误都降级到内存 fallback，
          // 重命名失败被"假成功"吞掉（内存改了、刷新丢），用户无法感知后端失败。
          const status = res.error?.code ?? 500;
          logger.warn("rename:❌后端明确失败（业务错误，不再降级）", {
            id,
            title,
            status,
            error: res.error,
          });
          const err = new Error(
            i18n.t("chat.renameSessionFailed", {
              message: res.error?.message ?? `HTTP ${status}`,
            }),
          );
          (err as unknown as Record<string, unknown>).statusCode = status;
          throw err;
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "rename",
          });
          // 业务错误（带 statusCode）直接上抛；仅纯网络错误（fetch 抛出）降级
          if ((e as { statusCode?: number })?.statusCode) throw e;
          // 网络错误路径：先尝试 Tauri fallback，再内存 fallback
          logger.warn("rename:网络错误，尝试 Tauri 降级", {
            id,
            title,
            error: e instanceof Error ? e.message : String(e),
          });
          const result = await tryTauri<void>("rename_session", { id, title });
          if (result !== null) {
            logger.info("rename:✅Tauri 降级成功", { id });
            return;
          }
          // 内存 fallback（与 delete/switch 一致）
          logger.warn("rename:Tauri 不可用，降级内存模式（重启后不生效）", {
            id,
          });
          return createMemorySessionService().rename(id, title);
        }
      },
    );
  },

  /**
   * M1-T1.3（2026-08-31）：会话置顶/取消置顶——PATCH meta（pinned-only 更新
   * 后端不 touch updatedAt，列表不会因置顶操作重排）
   */
  setPinned: (id: string, pinned: boolean): Promise<void> => {
    return getOTelTracing().asyncWrap(
      "services:session:setPinned",
      async () => {
        const res = await apiHttp.patch<void>(ENDPOINTS.session.meta(id), {
          pinned,
        });
        if (!res.ok) {
          const status = res.error?.code ?? 500;
          const err = new Error(
            `置顶会话失败: ${res.error?.message ?? `HTTP ${status}`}`,
          );
          (err as unknown as Record<string, unknown>).statusCode = status;
          throw err;
        }
        _isUsingFallback = false;
      },
    );
  },

  getCurrent: async (): Promise<Session | null> => {
    try {
      const res = await apiHttp.get<Session | null>(ENDPOINTS.session.current);
      if (res.ok) {
        _isUsingFallback = false;
        return flattenSession(res.data as Session | null);
      }
      logger.warn("获取当前会话失败", { error: res.error });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "getCurrent",
      });
      // 网络错误
    }
    const result = await tryTauri<Session | null>("get_current_session");
    if (result !== null) return flattenSession(result);
    return createMemorySessionService().getCurrent();
  },

  get: async (id: string): Promise<Session | null> => {
    try {
      const res = await apiHttp.get<Session>(ENDPOINTS.session.byId(id));
      if (res.ok) {
        _isUsingFallback = false;
        return flattenSession(res.data as Session);
      }
      logger.warn("获取会话失败", { id, error: res.error });
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "get" });
      // 网络错误
    }
    const result = await tryTauri<Session | null>("get_session", { id });
    if (result !== null) return flattenSession(result);
    return createMemorySessionService()
      .list()
      .then((sessions) => sessions.find((s) => s.id === id) || null)
      .catch(() => null);
  },

  /**
   * 2026-12-05（会话工作目录显示与修改）：生效工作目录快照。
   *
   * HTTP-only（无 Tauri IPC）：接口不可用 ⇒ `null`（调用方显示"未知"，不臆造目录）。
   */
  getWorkspaceInfo: async (
    id: string,
  ): Promise<SessionWorkspaceInfo | null> => {
    try {
      const res = await apiHttp.get<SessionWorkspaceInfo>(
        ENDPOINTS.session.workspace(id),
      );
      if (res.ok) {
        _isUsingFallback = false;
        return res.data ?? null;
      }
      logger.warn("获取会话工作目录失败", { id, error: res.error });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "getWorkspaceInfo",
      });
    }
    return null;
  },

  getMessages: (sessionId: string): Promise<Message[]> => {
    return getOTelTracing().asyncWrap(
      "services:session:getMessages",
      async () => {
        try {
          const res = await apiHttp.get<Message[] | { messages?: Message[] }>(
            ENDPOINTS.session.messages(sessionId),
          );
          if (res.ok) {
            _isUsingFallback = false;
            return normalizeMessageList(res.data);
          }
          logger.warn("获取会话消息失败", { sessionId, error: res.error });
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "getMessages",
          });
          // 网络错误
        }
        const result = await tryTauri<Message[]>("get_session_messages", {
          sessionId,
        });
        if (result) return result;
        return [];
      },
    );
  },

  /**
   * 按需回补单条消息更早的过程块（首屏只带尾部窗口，避免单页数百 KB）。
   */
  loadMessageBlocks: async (
    sessionId: string,
    messageId: string,
    offset: number,
    limit = 40,
  ): Promise<{
    blocks: MessageBlock[];
    offset: number;
    total: number;
    hasEarlier: boolean;
    hasLater: boolean;
  } | null> => {
    try {
      const qs = new URLSearchParams({
        offset: String(Math.max(0, Math.floor(offset))),
        limit: String(Math.max(1, Math.floor(limit))),
      });
      const res = await apiHttp.get<{
        blocks?: MessageBlock[];
        offset?: number;
        total?: number;
        hasEarlier?: boolean;
        hasLater?: boolean;
      }>(`${ENDPOINTS.session.messageBlocks(sessionId, messageId)}?${qs}`);
      if (res.ok && res.data && Array.isArray(res.data.blocks)) {
        return {
          blocks: res.data.blocks,
          offset:
            typeof res.data.offset === "number" ? res.data.offset : 0,
          total: typeof res.data.total === "number" ? res.data.total : 0,
          hasEarlier: res.data.hasEarlier === true,
          hasLater: res.data.hasLater === true,
        };
      }
      logger.warn("加载更早消息块失败", {
        sessionId,
        messageId,
        error: res.error,
      });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "loadMessageBlocks",
      });
    }
    return null;
  },

  /**
   * B2（2026-10-30，一致性核查 §9.4）：整会话**按轮摘要**（一次请求，绝对轮号）。
   *
   * 服务端复用消息派生路径（含派生缓存），只做"按轮切分 + 60 字摘要"，不新增落盘 IO。
   * 失败时返回空数组并记 DEBUG 日志：调用方（轮次导航）回退为"只显示已加载轮次"，
   * 不影响会话可用性。
   */
  getRoundSummaries: async (
    sessionId: string,
    limit?: number,
  ): Promise<SessionRoundSummary[]> => {
    try {
      const qs = limit ? `?limit=${limit}` : "";
      const res = await apiHttp.get<{ rounds?: SessionRoundSummary[] }>(
        `${ENDPOINTS.session.roundSummaries(sessionId)}${qs}`,
      );
      if (res.ok) return res.data?.rounds ?? [];
      logger.debug("获取按轮摘要失败（导航回退为已加载轮次）", {
        sessionId,
        error: res.error,
      });
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "getRoundSummaries",
      });
    }
    return [];
  },

  /**
   * M2-3 + G7（2026-08-23 更新）：加载会话对话数据（后端统一派生）
   *
   * P2-2（2026-08-23）：统一消费后端派生结果——后端 getSessionMessages 已实现
   * "事件派生优先（事件聚合 + 投影 lastEventSeq 版本覆盖）+ 投影兜底"，前端不再
   * 自行 events 派生 / 3 信号损坏检测 / legacy 合并 / 10 分钟匹配窗 / timestamp 二次排序。
   * （v0.1 的"增量双通道"设计已被后端派生内部吸收：覆盖判定在后端完成，前端无需
   * events 增量 + 投影增量双通道。）
   *
   * 回退：后端派生/投影失败（网络/异常）→ legacy messages 规整。
   */
  loadConversation: (
    sessionId: string,
    options?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      cursor?: string;
    },
  ): Promise<{
    messages: Message[];
    source: "events" | "legacy";
    hasMore: boolean;
    nextCursor?: string;
    projectionRevision?: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:loadConversation",
      async () => {
        // P2-2（2026-08-23）：统一消费后端派生结果（评审 G7）——
        // 后端 getSessionMessages 已实现"事件派生优先（事件聚合 + 投影覆盖）+ 投影兜底"，
        // 前端不再自行 events 派生 / 3 信号损坏检测 / legacy 合并 / 10 分钟匹配窗。
        try {
          // KB-LONG-SESSION（2026-08-29）：长会话分页——limit >0 时后端只返回末尾 limit 条
          // （hasMore=true 表示还有更早），前端"加载更早"用 before=最早消息 lastEventSeq 续拉。
          const qs = new URLSearchParams();
          if (options?.limit != null) qs.set("limit", String(options.limit));
          if (options?.before != null) qs.set("before", String(options.before));
          if (options?.cursor != null) qs.set("cursor", options.cursor);
          // #27（2026-10-30）：可见条目预算 —— 后端按"非 tool 消息条数"切页，
          // 工具记录不再占首屏预算（真机 limit=30 里 27 条是 tool 记录）。
          if (options?.maxVisible != null)
            qs.set("maxVisible", String(options.maxVisible));
          const queryStr = qs.toString();
          const res = await apiHttp.get<
            | Message[]
            | {
                messages: Message[];
                hasMore: boolean;
                nextCursor?: string;
                projectionRevision?: string;
              }
          >(
            `${ENDPOINTS.session.messages(sessionId)}${queryStr ? `?${queryStr}` : ""}`,
          );
          if (res.ok && res.data) {
            // 兼容旧格式（纯数组）与新格式（{ messages, hasMore }）
            const data = res.data;
            const messages = Array.isArray(data)
              ? data.slice()
              : (data.messages ?? []).slice();
            const hasMore = !Array.isArray(data)
              ? data.hasMore === true
              : false;
            const nextCursor =
              !Array.isArray(data) && typeof data.nextCursor === "string"
                ? data.nextCursor
                : undefined;
            const projectionRevision =
              !Array.isArray(data) &&
              typeof data.projectionRevision === "string"
                ? data.projectionRevision
                : undefined;
            // N-56：仅完整会话结果入缓存。分页结果（limit 非空）只有最近一页，
            // 写入缓存会让"切走再切回"命中残缺列表且丢失"加载更早"入口。
            if (messages.length > 0 && options?.limit == null) {
              setSessionCache(sessionId, messages);
            }
            logger.info("loadConversation: 消费后端派生结果", {
              sessionId,
              messageCount: messages.length,
              hasMore,
              limit: options?.limit ?? null,
              before: options?.before ?? null,
            });
            return {
              messages,
              source: "events",
              hasMore,
              ...(nextCursor !== undefined ? { nextCursor } : {}),
              ...(projectionRevision !== undefined
                ? { projectionRevision }
                : {}),
            };
          }
          logger.warn("loadConversation 获取会话消息失败", {
            sessionId,
            error: res.error,
          });
        } catch (e) {
          handleClientError(e, {
            module: "services:session",
            action: "loadConversation",
          });
        }

        // 回退：投影路径（后端 getMessages 已派生/投影，importLegacyMessages 规整）
        const rawFallback = await sessionService.getMessages(sessionId);
        const fallbackMessages = importLegacyMessages(rawFallback);
        return { messages: fallbackMessages, source: "legacy", hasMore: false };
      },
    );
  },

  clearAll: async (): Promise<void> => {
    try {
      const res = await apiHttp.delete<void>(ENDPOINTS.session.base);
      if (res.ok) {
        _isUsingFallback = false;
        return;
      }
      logger.warn("清除所有会话失败", { error: res.error });
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "clearAll" });
      // 网络错误
    }
    const result = await tryTauri<void>("clear_all_sessions");
    if (result !== null) return;
  },

  /**
   * A′（2026-09-23）：按**显式 id 列表**批删会话（`POST /v1/sessions/batch-delete`）。
   *
   * 前端"清空历史"由此 1 个请求完成，替代 N 个逐条 `DELETE /v1/sessions/:id`
   * —— 会话多时逐条会撞浏览器同源 6 连接上限，表现为"点了清不掉"。
   * 作用域由调用方按 id 判定，后端不做模块推断（消除方案 A 前后端口径不一致）。
   *
   * @param ids 待删除会话 id 列表（后端要求：非空数组、元素 `/^[A-Za-z0-9_-]{1,128}$/`、≤5000）
   * @returns `{ deleted, failed }` 实际删除/失败计数；后端非 ok 时 **抛错**（不静默成功）
   */
  batchDelete: async (
    ids: string[],
  ): Promise<{ deleted: number; failed: number }> => {
    return getOTelTracing().asyncWrap(
      "services:session:batchDelete",
      async () => {
        const res = await apiHttp.post<{
          success?: boolean;
          deleted?: number;
          failed?: number;
        }>(ENDPOINTS.session.batchDelete, { ids });
        if (!res.ok || res.data?.success !== true) {
          const msg = (
            res.data as { error?: { message?: string } } | null | undefined
          )?.error?.message;
          logger.warn("批量删除会话失败", {
            count: ids.length,
            error: res.error,
          });
          throw new Error(msg ?? i18n.t("chat.batchDeleteSessionsFailed"));
        }
        _isUsingFallback = false;
        return {
          deleted: res.data?.deleted ?? 0,
          failed: res.data?.failed ?? 0,
        };
      },
    );
  },

  /**
   * 删除单条消息
   */
  deleteMessage: async (
    sessionId: string,
    messageId: string,
  ): Promise<{ messages: Array<Record<string, unknown>> }> => {
    try {
      const res = await apiHttp.delete<{
        success: boolean;
        messages: Array<Record<string, unknown>>;
      }>(ENDPOINTS.session.messageById(sessionId, messageId));
      if (res.ok && res.data) {
        _isUsingFallback = false;
        return { messages: res.data.messages };
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "deleteMessage",
      });
      throw e;
    }
    throw new Error(i18n.t("chat.deleteMessageFailed"));
  },

  /**
   * 截断消息（回退到指定消息之前）
   */
  truncateMessages: async (
    sessionId: string,
    beforeMessageId: string,
  ): Promise<{
    messages: Array<Record<string, unknown>>;
    remainingRollbacks: number;
    undoResults?: Array<{ roundId: number; success: boolean; error?: string }>;
  }> => {
    try {
      const res = await apiHttp.post<{
        success: boolean;
        messages: Array<Record<string, unknown>>;
        remainingRollbacks: number;
        undoResults?: Array<{
          roundId: number;
          success: boolean;
          error?: string;
        }>;
      }>(ENDPOINTS.session.messagesTruncate(sessionId), {
        beforeMessageId,
      });
      if (res.ok && res.data) {
        _isUsingFallback = false;
        return {
          messages: res.data.messages,
          remainingRollbacks: res.data.remainingRollbacks,
          undoResults: res.data.undoResults,
        };
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "truncateMessages",
      });
      throw e;
    }
    throw new Error(i18n.t("chat.truncateMessagesFailed"));
  },

  /**
   * 更新会话元数据（绑定模型、工作空间等）
   * M1-T1.3：后端 PATCH /v1/sessions/{id}/meta 已实现（session-handlers.ts）；
   * 请求失败返回 false（handleClientError 已记录），调用方按需降级
   */
  updateSessionMeta: async (
    sessionId: string,
    meta: {
      modelId?: string;
      providerId?: string;
      workspaceId?: string;
      tasksOverride?: Record<string, string>;
      /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；输入区开关写入，后端 PATCH meta 落库） */
      workMode?: "plan" | "do";
      /**
       * B1（2026-11-09）：会话自主度（`demand` = 许愿式）。
       * 未经 UI 暴露（与行为一起在 B2 上线）；缺省（不传）⇒ 不改动会话已有自主度。
       */
      autonomy?: "interactive" | "demand";
      /**
       * P4b（2026-10-16）：会话级**工具能力 profile**（TG-4）能力标签（如 `media` / `coding`）
       * ⇒ 后端把对应工具类别追加进本会话可见白名单。
       * **程序化写入口**（渠道 / 侧车按需注入，对齐 TG-4），非 UI 开关；
       * 用户级可见性控制走设置页（`PUT /v1/settings/tools`）。未传 ⇒ 零行为变更。
       */
      toolProfile?: string[];
      /**
       * PR-3（2026-10-23）：会话级**审批模式**。
       * `auto-local` = 只读 + 会话工作区内的本地写自动执行（后端受 `FEATURE_SESSION_AUTO_LOCAL`
       * 开关约束，默认关）；缺省 `ask`。
       */
      approvalMode?: "ask" | "auto-local";
      /**
       * P1（2026-11-04）：会话级**权限模式**（UI 第三层；9 档，后端 400 校验）。
       * `null` ⇒ 清除会话覆盖、跟随进程默认档。
       */
      permissionMode?: SessionPermissionMode | null;
      /**
       * 2026-12-19：默认安全三档 preset（`workspace` 仅工作区 / `ask` 需确认 / `full` 全开）。
       * 由后端 `resolveSecurityTier` 单一映射到 approval_mode / permission_mode；
       * 与上面两个字段互斥（同时传后端 400）。
       */
      securityTier?: SecurityTier;
      /**
       * P0-1（2026-11-05）：会话工作区**重新定位**（绝对路径；后端校验「已存在目录」）。
       * 用户在工作区失效提示条里选中新目录后写入，下一轮工具 cwd 即跟随。
       * 2026-12-05：`null` = 清除会话覆盖（回落到项目目录 / 兜底目录）。
       */
      workspacePath?: string | null;
    },
  ): Promise<boolean> => {
    try {
      const body: Record<string, unknown> = {};
      if (meta.modelId !== undefined) body.model = meta.modelId;
      if (meta.providerId !== undefined) body.provider_id = meta.providerId;
      if (meta.workspaceId !== undefined) body.workspace_id = meta.workspaceId;
      if (meta.tasksOverride !== undefined)
        body.tasks_override = meta.tasksOverride;
      if (meta.workMode !== undefined) body.work_mode = meta.workMode;
      // B1（2026-11-09）：自主度（后端白名单校验，非法值 400）
      if (meta.autonomy !== undefined) body.autonomy = meta.autonomy;
      if (meta.toolProfile !== undefined) body.tool_profile = meta.toolProfile;
      if (meta.approvalMode !== undefined)
        body.approval_mode = meta.approvalMode;
      // P1（2026-11-04）：权限模式（`null` 是合法值 = 清除会话覆盖，故用 !== undefined 判）
      if (meta.permissionMode !== undefined)
        body.permission_mode = meta.permissionMode;
      // 2026-12-19：三档 preset（后端白名单校验 + 单一映射，非法值 400）
      if (meta.securityTier !== undefined)
        body.security_tier = meta.securityTier;
      // P0-1（2026-11-05）：工作区重新定位（后端校验绝对路径 + 已存在目录）
      if (meta.workspacePath !== undefined)
        body.workspace_path = meta.workspacePath;
      const res = await apiHttp.patch(ENDPOINTS.session.meta(sessionId), body);
      if (res.ok) {
        _isUsingFallback = false;
        return true;
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "updateSessionMeta",
      });
      // 网络错误
    }
    logger.debug("updateSessionMeta 静默降级：PATCH API 不可用", { sessionId });
    return false;
  },

  /**
   * 2026-12-20（P0 默认安全 Web UI）：切换会话安全三档 preset。
   *
   * 与 CLI `/permissions tier set` 走同一后端入口（`PATCH /v1/sessions/:id/meta { security_tier }`），
   * 底层字段由后端 `resolveSecurityTier` 单一映射；返回后端回显的 `security_preset`，
   * 前端据此刷新本地会话（不自行复制映射表）。失败/响应缺少合法 preset ⇒ 返回 null（不伪造成功）。
   */
  updateSessionSecurityTier: async (
    sessionId: string,
    tier: SecurityTier,
    options?: { autonomy?: "interactive" | "demand" },
  ): Promise<SecurityTierPreset | null> => {
    try {
      const body: Record<string, unknown> = { security_tier: tier };
      if (options?.autonomy !== undefined) body.autonomy = options.autonomy;
      const res = await apiHttp.patch(ENDPOINTS.session.meta(sessionId), body);
      if (res.ok) {
        _isUsingFallback = false;
        const preset = (res.data as { security_preset?: unknown } | undefined)
          ?.security_preset;
        if (preset && typeof preset === "object") {
          const p = preset as Record<string, unknown>;
          if (
            p.tier === tier &&
            (p.approvalMode === "ask" || p.approvalMode === "auto-local") &&
            typeof p.permissionMode === "string" &&
            (p.permissionLevel === "readonly" ||
              p.permissionLevel === "standard" ||
              p.permissionLevel === "full")
          ) {
            return {
              tier: p.tier as SecurityTier,
              approvalMode: p.approvalMode as ApprovalMode,
              permissionMode: p.permissionMode as SessionPermissionMode,
              sandboxEnabled: p.sandboxEnabled !== false,
              permissionLevel:
                p.permissionLevel as SessionSandboxPermissionLevel,
            };
          }
        }
        logger.debug("updateSessionSecurityTier 响应缺少有效 security_preset", {
          sessionId,
          tier,
        });
        return null;
      }
    } catch (e) {
      handleClientError(e, {
        module: "services:session",
        action: "updateSessionSecurityTier",
      });
    }
    logger.debug("updateSessionSecurityTier 失败：PATCH API 不可用", {
      sessionId,
      tier,
    });
    return null;
  },

  compact: async (sessionId: string): Promise<unknown | null> => {
    try {
      const res = await apiHttp.post(ENDPOINTS.session.compact(sessionId));
      if (res.ok) {
        _isUsingFallback = false;
        return res.data;
      }
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "compact" });
      // 网络错误
    }
    logger.debug("compact 静默降级：API 不可用", { sessionId });
    return null;
  },

  // P2-22 同步：后端 prune 为全量修剪（无单会话实现），路由为 POST /v1/sessions/prune
  prune: async (): Promise<unknown | null> => {
    try {
      const res = await apiHttp.post(ENDPOINTS.session.prune);
      if (res.ok) {
        _isUsingFallback = false;
        return res.data;
      }
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "prune" });
      // 网络错误
    }
    logger.debug("prune 静默降级：API 不可用");
    return null;
  },

  getMemory: async (
    sessionId: string,
    query?: string,
    topK?: number,
  ): Promise<{ items: unknown[]; sessionId: string } | null> => {
    try {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (topK) params.set("topK", String(topK));
      const qs = params.toString();
      const url = `${ENDPOINTS.session.memory(sessionId)}${qs ? `?${qs}` : ""}`;
      const res = await apiHttp.get<{ items: unknown[]; sessionId: string }>(
        url,
      );
      if (res.ok) {
        _isUsingFallback = false;
        return res.data as { items: unknown[]; sessionId: string } | null;
      }
    } catch (e) {
      handleClientError(e, { module: "services:session", action: "getMemory" });
      // 网络错误
    }
    logger.debug("getMemory 静默降级：API 不可用", { sessionId });
    return null;
  },
};


