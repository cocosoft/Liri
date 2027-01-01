/**
 * Chat Message Slice 类型定义
 *
 * 从 chat-message.slice.ts 拆出（R04-001 文件行数限制治理）。
 * 仅含 MessageSlice 接口，实现见 chat-message.slice.ts。
 */
import type { Message, MessageBlock, AttachedImage } from "@/types";
import type { FileSlice } from "./chat-file.slice";
export interface MessageSlice {
  messages: Message[];
  /** KB-LONG-SESSION（2026-08-29）：长会话分页——是否还有更早历史消息（首次载入超阈值时） */
  hasOlder: boolean;
  /**
   * 分页游标：已加载内容中最早一条的**后端** `lastEventSeq`（下一页请求的 `before`）。
   * 不能改用 `store.messages[0].lastEventSeq` —— store 列表经过 tool 结果吸收（进 blocks）
   * 与连续 assistant 合并后，已与后端分页边界不一致（实测游标偏后 ⇒ 下一页与当前页重叠
   * 且 `hasMore` 恒为 true，更早历史永远取不到）。
   */
  oldestSeq: number | null;
  /** Task 16：服务端稳定历史分页 cursor（优先于 oldestSeq/before） */
  nextCursor: string | null;
  /** 当前读取切面的 projectionRevision（变化时丢弃过期分页页） */
  projectionRevision: string | null;
  /** 加载更早历史消息进行中（防重） */
  loadingOlder: boolean;
  isSending: boolean;
  isInputBlocked: boolean;
  isStreaming: boolean;
  /** 流式响应实时状态文本，用于 ChatInput 状态栏显示 */
  streamingStatus: string;
  /**
   * 运行态探测信号（2026-11-24）：递增即触发 `useWaitState` **立即重拉**会话运行态。
   *
   * 为什么需要：审批通过后后端自动续跑，期间**没有客户端 SSE 连接**（批准前那条 chatStream
   * 已收尾）。后端在续跑启动时广播 `session:resumed`，`useNotificationSSE` 收到即调用
   * `nudgeRuntimeProbe()` ⇒ 浮动栏立即恢复「在后台运行」并继续轮询；否则要等续跑**结束**
   * 的 `session:continued` 才知道（真机实测中间 62 秒界面没有任何运行态）。
   */
  runtimeProbeNonce: number;
  /** 按会话记录是否有待回答的 question 块（P2-3：多会话并行互不串扰） */
  hasPendingQuestion: Record<string, boolean>;
  /** 执行阶段追踪数据，由后端 ExecutionPhaseTracker 通过流式事件推送 */
  executionPhase: {
    phase:
      | "analyzing"
      | "designing"
      | "implementing"
      | "verifying"
      | "presenting"
      | null;
    progress: number;
    description: string;
  } | null;
  error: string | null;
  /** 结构化错误码 — SSE 协议增强 (CS02)，替代 ChatArea 字符串匹配 */
  errorCode: string | null;
  replyMessage: Message | null;
  /** 待设置的回复引用 ID（streamMessage 中创建用户消息时读取） */
  pendingReplyToId: string | null;
  /** 正在编辑的消息（用户消息） */
  editTarget: Message | null;
  /**
   * 流控制器索引（P2-2 多会话并行）：sessionId → AbortController。
   * 取代原单一 abortController —— 不同会话的流互不中止，可并行流式。
   */
  streamControllers: Record<string, AbortController>;
  /**
   * #12（2026-09-16）根因修复：当前活跃流所在会话（显式字段）。
   * 取代"从 messages[0].session_id 反推"——messages 被清空时无法定位流，
   * 导致 stopMessage 失效（#7 同根）。流注册时置 sid、该会话无活跃流时清空。
   */
  activeStreamSessionId: string | null;
  /** 消息队列：流式输出中用户发送的新消息（放开输入限制后使用） */
  messageQueue: Array<{
    content: string;
    sessionId?: string;
    images?: AttachedImage[];
    workMode?: "plan" | "do";
    chatMode?: string;
  }>;
  /** P2-6: 中止恢复提示 — 上次任务被中止，有可恢复的检查点 */
  recoverySessionId: string | null;
  /**
   * 阶段2 断连挂起：sid → 暂停信息。流式重试耗尽后不结束流，
   * 挂起等待后端恢复（自动/手动）续传；phase 标记等待中/恢复倒计时中。
   * N8-2：挂起时 controller 从 streamControllers 移入此处——
   * 挂起流从全局 isStreaming 推导中排除，避免阻塞其他会话的输入/队列。
   */
  pausedStreams: Record<
    string,
    {
      since: number;
      phase: "waiting" | "recovering";
      controller?: AbortController;
    }
  >;

  addMessage: (message: Message) => void;
  /**
   * U-05 残余（2026-10-19）：**增量刷新**消息（事件驱动：审批续跑 / 通知更新）。
   * 与 `setMessages` 的区别：保留已加载的更早历史与分页游标，不整表替换。
   */
  mergeRefreshedMessages: (messages: Message[]) => void;
  /**
   * 2026-11-24（真机 `session_mwrf18pu00456e0f2b`）：审批提交成功后**立即**在本地把该卡落定。
   *
   * 后端已 `replied`，但 store 里的合成块仍是 `pending` ⇒ `hasPendingApproval`
   * （任务卡 / 状态栏）在整个续跑期间持续显示「等待审批」。按 `inboxId` 就地纠正，
   * 不依赖 SSE `inbox:update` 回刷的时序（长回合 / 刷新竞态下会一直挂着）。
   */
  markApprovalResolved: (inboxId: string) => void;
  sendMessage: (
    content: string,
    sessionId?: string,
    images?: import("@/types").AttachedImage[],
  ) => Promise<void>;
  /** 将消息加入队列（流式输出中不阻塞输入） */
  enqueueMessage: (
    content: string,
    sessionId?: string,
    options?: {
      images?: AttachedImage[];
      workMode?: "plan" | "do";
      chatMode?: string;
    },
  ) => void;
  /** 消费队列中的下一条消息 */
  dequeueAndSend: (sessionId?: string) => Promise<void>;
  /** 清理指定会话的排队消息；不传 sessionId 清空全部队列 */
  clearSessionQueue: (sessionId?: string) => void;
  streamMessage: (
    content: string,
    sessionId?: string,
    workMode?: "plan" | "do",
    attachedImages?: AttachedImage[],
    existingUserMessageId?: string,
    /** P1（2026-11-04）：会话模式（随消息下发；后端落到会话 metadata.chatMode） */
    chatMode?: string,
  ) => Promise<void>;
  /** #2 修复：重新生成指定 AI 消息（传入点击的 assistant 消息 id），
   *  原实现忽略点击哪条、永远重发最后一条且误删其后对话 */
  regenerateMessage: (
    assistantMsgId: string,
    sessionId?: string,
  ) => Promise<void>;
  /** 在出错后重试（传入出错的 assistant 消息 ID，内部找到前置用户消息重新发送） */
  retryFromError: (assistantMsgId: string, sessionId?: string) => Promise<void>;
  /**
   * B-C1: 真「继续生成」— 以指定 AI 消息为回复引用，自动发送"请继续"指令触发新一轮生成。
   * prompt 可选（UI 传本地化文案）；不传则用默认"请继续"。
   */
  continueGeneration: (
    assistantMsgId: string,
    sessionId?: string,
    prompt?: string,
  ) => Promise<void>;
  clearMessages: () => void;
  /**
   * R-A 修复：清空**当前会话**（前端 + 后端同步）。
   * /clear 命令与 Ctrl+L 原只清前端、后端消息保留，切回会话"消息复活"。
   * 通过 truncateMessages(首条消息 id) 删除后端全部消息后清空本地。
   */
  clearSessionMessages: () => Promise<void>;
  setMessages: (messages: Message[]) => void;
  /** 把按需回补的更早过程块合并进指定消息，并推进 blocksOffset。 */
  mergeEarlierMessageBlocks: (
    messageId: string,
    blocks: MessageBlock[],
    nextOffset: number,
  ) => void;
  /** KB-LONG-SESSION（2026-08-29）：设置"是否还有更早历史"标记（会话载入分页后） */
  setHasOlder: (hasOlder: boolean) => void;
  /** 设置分页游标（会话载入 / 加载更早之后更新；无更早历史时为 null） */
  setOldestSeq: (seq: number | null) => void;
  /** 设置服务端稳定 cursor 与 projectionRevision */
  setHistoryPaging: (
    nextCursor: string | null,
    projectionRevision: string | null,
  ) => void;
  /** KB-LONG-SESSION（2026-08-29）：加载更早历史消息（before=最早消息 lastEventSeq），拼接到头部 */
  loadOlderMessages: () => Promise<void>;
  setReplyMessage: (message: Message | null) => void;
  /** 设置待编辑消息 */
  setEditTarget: (message: Message | null) => void;
  /** 取消当前流式请求（#2840：返回可等待的 Promise，等待后端停止确认） */
  stopMessage: () => Promise<void>;
  /**
   * #2684：切换会话时解除本地流订阅（不视为用户停止）。
   * 后端经断连宽限继续；切回时自动 attach 追平。
   */
  detachStream: (sessionId?: string) => void;
  flushPendingSaves: () => Promise<void>;
  /** 删除单条消息（乐观更新） */
  deleteMessage: (messageId: string) => Promise<void>;
  /** 回退到指定消息之前 */
  rollbackToMessage: (messageId: string) => Promise<{
    messages: Array<Record<string, unknown>>;
    remainingRollbacks: number;
    undoResults?: Array<{ roundId: number; success: boolean; error?: string }>;
  }>;
  /** 回退前快照（用于撤销回退） */
  rollbackSnapshot: Message[] | null;
  /** 撤销最近一次回退（恢复快照中的消息） */
  restoreRollback: () => void;
  /** P2-6: 检查是否有可恢复的中止检查点 */
  checkAbortRecovery: (sessionId: string) => Promise<boolean>;
  /** P2-6: 关闭恢复提示并清理检查点 */
  dismissRecovery: () => void;
  /** P2-6: 用户确认恢复 — 关闭提示并继续之前被中止的会话 */
  resumeRecovery: (sessionId: string) => void;

  /** 运行态探测信号 +1（消费方见 `runtimeProbeNonce`） */
  nudgeRuntimeProbe: () => void;
  /**
   * 只读接入本会话正在后台运行的这一轮（2026-11-18，Spec `.trae/specs/stream-attach.md` §6）。
   * 只写状态类字段 + 结束后增量刷新消息；不另建渲染管线、不发送消息。
   */
  attachSessionStream: (sessionId: string) => Promise<void>;
  /** 阶段2: 标记会话流已挂起（消费者收到 paused chunk 时调用） */
  pauseStream: (sessionId: string) => void;
  /** 阶段2: 恢复挂起流（自动/手动），使其从检查点续传 */
  resumeStream: (sessionId: string) => void;
  /** 阶段2: 放弃挂起流（中止控制器 + 解除挂起等待 + 清理暂停状态） */
  abortPausedStream: (sessionId: string) => void;
}

/** 组合后的 Chat Store 状态（MessageSlice + FileSlice） */
export type ChatMessageState = MessageSlice & FileSlice;

/** Zustand set 简写类型（供拆分实现文件引用） */
export type MessageSet = (
  partial:
    | ChatMessageState
    | Partial<ChatMessageState>
    | ((
        state: ChatMessageState,
      ) => ChatMessageState | Partial<ChatMessageState>),
) => void;

/** Zustand get 简写类型（供拆分实现文件引用） */
export type MessageGet = () => ChatMessageState;
