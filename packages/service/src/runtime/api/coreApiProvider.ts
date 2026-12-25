/**
 * P37（2026-11-06）：`runtime` 包内对 **app 组合根**（`CoreAPIImpl`）的注入端口。
 *
 * **为什么需要**：`inboxApproval` / `approvalAuditSink` 过去用
 * `await import('@modules/runtime/api/CoreAPIImpl.js')` 惰性取 `getCoreAPI()`。
 * 迁包后这条边会让 `packages/service` 的类型面反向拉入整个 app 图
 * （实测：`CoreAPIImpl → domainSnapshotOps` 等 117 个 app 模块，包程序 1317 → 3584 文件）。
 *
 * **注入方式**：实现由 entry 层在启动期推送注册
 * （`app/src/entrypoints/spiWiring.ts#registerAllSpis`，同 D-128 的推送模型）。
 * 未注册时返回 `undefined`，消费方按「组合根不可用」降级（只留日志，不抛错）。
 */

import type { SessionStatus } from '../../session/types/UnifiedSession.js';
import type { AutoCompactServiceRefPort } from './compactPorts';
import type { EmbeddingRefPort } from './embeddingPorts';
import type { SessionCheckpointRefPort } from './sessionCheckpointPorts';

/** 会话的最小结构（组合根侧的真实类型 `UnifiedSession` 可结构赋值过来） */
export interface RuntimeSessionLike {
  id?: string;
  /** 2026-11-21：审批过期收口需要把持久化状态 `requires_action` 收回 `active` */
  status?: SessionStatus;
  metadata?: object;
}

/** 会话网关的最小结构（`SessionGateway` 可结构赋值） */
export interface RuntimeSessionGatewayPort {
  getSession(id: string): Promise<RuntimeSessionLike | null | undefined>;
  /**
   * @param options.touch 默认 `true`（视为用户活动并刷新 `updatedAt`）；
   *   维护类写入（审批过期收敛 / 启动对账）传 `false`，避免污染会话列表时间。
   */
  updateSession(
    session: RuntimeSessionLike,
    options?: { touch?: boolean }
  ): Promise<void>;
  /** 2026-11-21：启动期对账「卡已过期但状态仍 requires_action」的历史会话 */
  listSessions?(): Promise<RuntimeSessionLike[]>;
}

/** PDCA 编排器的最小结构（恢复链只用 `resumeAfterApproval` / 拒绝时 `abort`） */
export interface RuntimePdcaOrchestratorPort {
  resumeAfterApproval(sessionId: string): Promise<{ phase: string }>;
  /** 2026-11-07：Inbox 拒绝 ⇒ 终止任务（否则永久挂起并锁死会话幂等键） */
  abort?(): Promise<void>;
  /**
   * 2026-11-08：审批通过 ⇒ 解除该命令的「不可执行」台账结论（否则续跑仍
   * `[BLOCKED_REPLAY]` 短路，批准不生效）。可选：替身无此方法时跳过。
   */
  clearBlockedCommand?(command: string): number;
}

/** 任务端口的最小结构 */
export interface RuntimeTaskOpsPort {
  getOrCreatePdcaOrchestrator(
    taskId: string
  ): Promise<RuntimePdcaOrchestratorPort | null | undefined>;
}

/** `CoreAPIImpl.chatManager` 的最小结构（审批续跑 / 工作区根追加 / 审计落盘） */
export interface RuntimeChatManagerPort {
  loadSession?(id: string): Promise<RuntimeSessionLike | undefined>;
  saveSession?(session: RuntimeSessionLike): Promise<void>;
  persistSessionMetadata?(session: RuntimeSessionLike): Promise<void>;
  getSessionGateway?(): RuntimeSessionGatewayPort | undefined;
  isSessionStreaming?(sessionId: string): boolean;
  resumeStream?(
    sessionId: string,
    checkpointId: string,
    binding?: { inboxId?: string; toolCallId?: string; turn?: number }
  ): AsyncIterable<unknown>;
  appendStreamEvent?(
    sessionId: string,
    event: unknown
  ): Promise<{ ok?: boolean; reason?: string } | undefined>;
  /**
   * 2026-12-15（P0-6）：审批卡 TTL 过期 ⇒ 收口挂起轮与未决调用（事件日志收尾）。
   * 由 app 侧 `ChatManagerImpl` 实现；纯单测/未装配时缺省（调用方降级并自行落状态迁移审计）。
   */
  closeOutApprovalExpiredTurn?(
    sessionId: string,
    opts: { toolCallId?: string; inboxId: string }
  ): Promise<
    | {
        closedTurn?: number;
        finalizedCalls: number;
        sessionStateTransitioned?: boolean;
      }
    | void
  >;
}

export interface RuntimeDeliverSessionMessageInput {
  content: string;
  source: string;
  sourceSessionId?: string;
  inputId: string;
  idempotencyKey?: string;
}

export interface RuntimeDeliverSessionMessageResult {
  ok: boolean;
  delivery: 'queued' | 'started';
  inputId?: string;
  reason?: string;
}

export interface RuntimeCoreApiPort {
  chatManager?: RuntimeChatManagerPort;
  /** 2026-12-25：跨会话 Agent 消息投递（运行中入持久队列 / 空闲唤醒） */
  deliverSessionMessage?(
    sessionId: string,
    input: RuntimeDeliverSessionMessageInput
  ): Promise<RuntimeDeliverSessionMessageResult>;
  /**
   * P1-6（2026-12-05）：会话工作目录**生效值**（审批「本工作区永久信任」的落点）。
   *
   * 审批写入规则时必须用**会话实际 cwd**，不得用进程 cwd（编译版 = 安装目录）。
   * 未注册 / 会话不存在 ⇒ `undefined`（调用方退化为 metadata 根 / process.cwd）。
   */
  getSessionWorkspaceInfo?(sessionId: string): Promise<
    | {
        effectiveCwd?: string;
        roots?: string[];
      }
    | undefined
  >;
  getTaskOpsPort?(): Promise<RuntimeTaskOpsPort>;
  /**
   * 2026-12-10（P0 止血）：会话删除（`sessions` 工具的 delete 动作）。
   * 原实现动态 import `@modules/runtime/api/CoreAPIImpl` —— 包内反向依赖 app 组合根。
   */
  deleteSession?(sessionId: string): Promise<void>;
  /**
   * P1（2026-11-13，session 并入 service）：`session/bootstrap/SessionSystemBootstrap`
   * 的同步门面（原 `getCoreAPI().getGlobalEmbeddingManager()`）。
   */
  getGlobalEmbeddingManager?(): EmbeddingRefPort;
  /** `session/compaction/ServiceAdapters` 的同步门面（原 `getCoreAPI().createAutoCompactService()`） */
  createAutoCompactService?(): AutoCompactServiceRefPort;
  /** `session/compaction/ServiceAdapters` 的同步门面（原 `getCoreAPI().getSessionCheckpointRef()`） */
  getSessionCheckpointRef?(): SessionCheckpointRefPort;
}

type RuntimeCoreApiProvider = () => RuntimeCoreApiPort | undefined;

let provider: RuntimeCoreApiProvider | undefined;

/** 组合根注册（app 启动期一次性调用；传 `undefined` 可清除，供测试） */
export function registerRuntimeCoreApiProvider(
  next: RuntimeCoreApiProvider | undefined
): void {
  provider = next;
}

/** 取组合根端口；未注册 ⇒ `undefined`（消费方必须自行降级） */
export function getRuntimeCoreApi(): RuntimeCoreApiPort | undefined {
  return provider?.();
}
