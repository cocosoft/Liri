/**
 * SessionLifecycleManager 私有会话操作辅助（P2 切片 37 / issue #1769 自 SessionLifecycleManager.ts 抽出）
 */
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCodes } from '@openliri/infra/error';
import { SimpleMutex } from '@openliri/kernel';
import { SessionGateway, clearStaleRecoveryMarkers } from '@modules/session';
import { SessionAccessFacade } from './SessionAccessFacade';
import { getSessionSuspensionRegistry } from './SessionSuspensionRegistry';
import { clearSessionTurnEndState } from '../turnEndRegistry';
import { forgetApprovalOrphanReaperSession } from '../manager/approvalOrphanReaper';
import { resolveChannelSourceOnce } from './channelSourceOnce.js';
import { resolveRequestWorkspaceUpdate } from './toolCwdScope.js';
import { resolveRequestChatModeUpdate } from '../chatModePolicy.js';
import { resolveRequestAutonomyUpdate } from '../autonomy.js';
import { resetDemandAskBudget } from '../interactionAutoApprove.js';
import { advanceSessionEpoch } from '../manager/sessionExecutionScope';
import { createSystemAbortReason } from '@modules/query';
import { mapSessionStatusToState } from './ChatHelper';
import type {
  ChatSession,
  CreateSessionParams,
} from '@modules/session/types/session.js';
import { DataSessionStatus } from '@openliri/kernel';
import type { Message } from '@modules/session/types/message.js';

const logger = getLogger('chat:sessionLifecycle');

export interface SessionLifecycleOpsHost {
  chatSessions: Map<string, ChatSession>;
  sessionGateway: SessionGateway;
  sessionAbortControllers: Map<string, AbortController>;
  sessionMutexes: Map<string, SimpleMutex>;
  sessionLeaveTimes: Map<string, number>;
  sessionAccess: SessionAccessFacade;
  reapOrphanApprovalCalls?: (sessionId: string) => Promise<unknown>;
  createSession: (params: CreateSessionParams) => Promise<ChatSession>;
}

/** 2026-12-15（P0-4 / B14）：会话加载 / 下一轮前触发孤儿收割；失败不阻断加载 */
export async function maybeReapOrphanApprovalCalls(
  host: SessionLifecycleOpsHost,
  sessionId: string
): Promise<void> {
  if (!host.reapOrphanApprovalCalls) return;
  try {
    await host.reapOrphanApprovalCalls(sessionId);
  } catch (err) {
    // @ignore-catch — 收割失败不影响会话加载（下次回合 / 启动会重试）
    logger.warn('会话加载：孤儿审批调用收割失败（不影响加载）', {
      sessionId,
      error: String(err),
    });
  }
}

/**
 * 确保会话已加载（内存缓存 → Gateway 降级 → 创建新会话）
 * @param createIfMissing 找不到会话时是否创建新会话（默认 true）。
 *   switchSession 传 false —— 指向已删除/过期 ID 的切换不允许"幽灵复活"。
 */
export async function ensureSessionLoaded(
  host: SessionLifecycleOpsHost,
  sessionId: string,
  createIfMissing = true
): Promise<ChatSession> {
  // Step 1: 内存缓存命中
  const cached = host.chatSessions.get(sessionId);
  if (cached) {
    return cached;
  }

  // Step 2: 尝试从 Gateway（持久化存储）加载
  try {
    const storedSession = await host.sessionGateway.getSession(sessionId);
    if (storedSession) {
      const storedMessages = await host.sessionGateway.getMessages(sessionId);
      const messages: Message[] = (storedMessages || []).map((m) => {
        let content: string;
        if (typeof m.content === 'string') {
          content = m.content;
        } else if (Array.isArray(m.content)) {
          const textBlocks = m.content.filter((b) => b.type === 'text');
          content =
            textBlocks.length > 0
              ? textBlocks
                  .map((b) => (b as { type: 'text'; text: string }).text)
                  .join('')
              : '';
        } else {
          content = '';
        }
        return {
          id: m.id,
          role: m.role,
          content,
          createdAt: new Date(m.timestamp),
          updatedAt: new Date(m.timestamp),
          sessionId: storedSession.id,
          toolCallId: m.metadata?.toolCallId,
          metadata: m.metadata as Record<string, unknown> | undefined,
          blocks: m.blocks as unknown as Record<string, unknown>[] | undefined,
          tool_calls: m.metadata?.tool_calls,
        } as Message;
      });
      const chatSession: ChatSession = {
        id: storedSession.id,
        title: storedSession.title,
        state: mapSessionStatusToState(storedSession.status),
        metadata: {
          ...storedSession.metadata,
          title:
            storedSession.title ||
            (typeof storedSession.metadata?.title === 'string'
              ? storedSession.metadata.title
              : '') ||
            '',
          totalMessages: messages.length,
          lastActivityAt: new Date(storedSession.lastActivityAt),
        },
        messages,
        createdAt: new Date(storedSession.createdAt),
        updatedAt: new Date(storedSession.updatedAt),
      };
      host.chatSessions.set(storedSession.id, chatSession);
      logger.info('从 Gateway 降级加载会话成功', { sessionId });
      return chatSession;
    }
  } catch (e) {
    logger.warn('Gateway 降级加载失败，将创建新会话', {
      sessionId,
      error: String(e),
    });
  }

  // Step 3: Gateway 也未找到
  // P2-3 修复：createIfMissing=false（switchSession 场景）时拒绝"幽灵复活"——
  // 指向已删除/过期 ID 的切换（localStorage 持久化的旧 currentSessionId、
  // 跨端删除、历史"清空所有"误删等）若静默重建空会话，前端拿到空壳会话
  // 表现为"复活成空会话"。抛 404 由前端处理（跳转/清空）。
  if (!createIfMissing) {
    logger.warn('会话不存在，拒绝切换', { sessionId });
    const notFound = AppError.fromCode(ErrorCodes.ENTITY_NOT_FOUND, {
      context: { sessionId },
    });
    (notFound as unknown as Record<string, unknown>).statusCode = 404;
    throw notFound;
  }
  logger.warn('会话未找到，创建新会话', { sessionId });
  return await host.createSession({
    title: 'New Session',
    id: sessionId,
  });
}

/**
 * M4-T4.1（2026-08-31）：会话来源 set_once——通道会话首次带 channel 元数据的
 * 请求到达时，把来源补写到会话 metadata（仅首次，不覆盖既有来源）。
 *
 * 根因：getOrLoadSession 的 metadata 参数只在新会话创建时生效，已存在会话
 * （通道复用场景）从不写入 → _resolveSessionSource 只能靠 session ID 前缀推断
 * （仅 QQ 的 c2c:/group: 有效），telegram/webhook 等渠道错误 fallback 为 'web'。
 *
 * @param session 会话对象（内存，可能已缓存或刚从 gateway 加载）
 * @param metadata 本次请求传入的元数据（含 channel）
 */
export async function applyChannelSourceOnce(
  host: SessionLifecycleOpsHost,
  session: ChatSession,
  metadata?: Record<string, unknown>
): Promise<void> {
  const channel = resolveChannelSourceOnce(metadata, session.metadata?.channel);
  if (!channel) return;
  session.metadata = { ...session.metadata, channel };
  try {
    const stored = await host.sessionGateway.getSession(session.id);
    if (stored) {
      stored.metadata = { ...stored.metadata, channel };
      await host.sessionGateway.updateSession(stored);
    }
  } catch (e) {
    // @ignore-catch — 来源持久化失败不影响内存标记（下次请求再补）
    logger.warn('会话来源 set_once 持久化失败', {
      sessionId: session.id,
      channel,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * 2026-11-03 实时巡检：会话**真正被使用**时清除崩溃恢复遗留标记。
 *
 * 背景：启动期 `failed_stale` 会把会话置为 ERROR 并写 `crashRecovery/crashedAt`；
 * 后来该会话被 AlwaysOn 重新跑起来，但没人清除这些标记 ⇒ 前端一直显示"失败/崩溃"，
 * 而事件流仍在持续产出（实测同一时刻 status=error + 连续 `assistant/status`）。
 *
 * 只在**内存里已有标记**时落一次盘（无标记 ⇒ 零 IO）。
 * 失败不影响本轮对话（标记下次请求再清）。
 */
export async function clearStaleRecoveryMarkersForSession(
  host: SessionLifecycleOpsHost,
  session: ChatSession
): Promise<void> {
  const metadata = session.metadata as Record<string, unknown> | undefined;
  const marker = metadata?.crashRecovery;
  if (marker === undefined) return;
  try {
    await clearStaleRecoveryMarkers(
      host.sessionGateway.getStorage(),
      session.id
    );
    const next: Record<string, unknown> = { ...metadata };
    delete next.crashRecovery;
    delete next.crashedAt;
    delete next.lastActivityBeforeCrash;
    session.metadata = next as unknown as ChatSession['metadata'];
    // 仅复位"因恢复失败而置 ERROR"的会话；真实业务失败不动
    if (
      marker === 'failed_stale' &&
      session.state === DataSessionStatus.ERROR
    ) {
      session.state = DataSessionStatus.ACTIVE;
    }
  } catch (e) {
    logger.warn('清除崩溃恢复遗留标记失败（不影响本轮对话）', {
      sessionId: session.id,
      error: String(e),
    });
  }
}

/**
 * BUG-B（2026-10-27 真机长程任务）：把**请求体** `workspace_path` 落到会话 metadata。
 *
 * 背景：`getOrLoadSession` 的 metadata 参数只在新会话创建时生效（见上 `_applyChannelSourceOnce`
 * 同源根因）。聊天请求携带的 `workspace_path` 因此永远进不到既有会话 ⇒ 工具 cwd 回落
 * `resolveProjectRoot()`（代码仓根），实测产物直接写进仓库。
 *
 * 判定收敛在 `resolveRequestWorkspaceUpdate`（只认绝对路径、值相同不写库）；落盘失败
 * 不影响内存标记（下次请求再补）。
 */
export async function applyRequestWorkspacePath(
  host: SessionLifecycleOpsHost,
  session: ChatSession,
  metadata?: Record<string, unknown>
): Promise<void> {
  const next = resolveRequestWorkspaceUpdate({
    requestWorkspacePath: metadata?.workspacePath,
    sessionWorkspacePath: session.metadata?.workspacePath,
  });
  if (!next) return;
  session.metadata = { ...session.metadata, workspacePath: next };
  try {
    const stored = await host.sessionGateway.getSession(session.id);
    if (stored) {
      stored.metadata = { ...stored.metadata, workspacePath: next };
      await host.sessionGateway.updateSession(stored);
    }
  } catch (e) {
    // @ignore-catch — 工作区落盘失败不影响内存标记（下次请求再补）
    logger.warn('会话工作区落盘失败', {
      sessionId: session.id,
      workspacePath: next,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * P1（2026-11-04）：把**请求体** `chat_mode` 落到会话 `metadata.chatMode`。
 *
 * 与 `_applyRequestWorkspacePath` 同源同口径：`getOrLoadSession` 的 metadata 参数只在
 * 新建会话时生效，既有会话必须显式回写。落盘的是**归一值**（`deep`/`code`…），
 * 使下一轮（含断点续跑的 `streamResume`）读到同一档位。
 *
 * 缺失 / 脏值**不覆盖**（老客户端不传该字段 ⇒ 行为不变）；值相同不写库。
 */
export async function applyRequestChatMode(
  host: SessionLifecycleOpsHost,
  session: ChatSession,
  metadata?: Record<string, unknown>
): Promise<void> {
  const next = resolveRequestChatModeUpdate({
    requestChatMode: metadata?.chatMode,
    sessionChatMode: session.metadata?.chatMode,
  });
  if (!next) return;
  session.metadata = { ...session.metadata, chatMode: next };
  try {
    const stored = await host.sessionGateway.getSession(session.id);
    if (stored) {
      stored.metadata = { ...stored.metadata, chatMode: next };
      await host.sessionGateway.updateSession(stored);
    }
  } catch (e) {
    // @ignore-catch — 模式落盘失败不影响内存标记（下次请求再补）
    logger.warn('会话 chatMode 落盘失败', {
      sessionId: session.id,
      chatMode: next,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * B1（2026-11-09）：把**请求体** `autonomy` 落到会话 `metadata.autonomy`。
 *
 * 与 `_applyRequestChatMode` 同源同口径：新建会话由 `createSession` 的 `metadata` 直接带入；
 * 既有会话必须显式回写。缺失 / 脏值**不覆盖**（未设置 === `interactive`），值相同不写库。
 * 本批只落字段，不读行为（demand 执行链在 B2 接线）。
 */
export async function applyRequestAutonomy(
  host: SessionLifecycleOpsHost,
  session: ChatSession,
  metadata?: Record<string, unknown>
): Promise<void> {
  const next = resolveRequestAutonomyUpdate({
    requestAutonomy: metadata?.autonomy,
    sessionAutonomy: session.metadata?.autonomy,
  });
  if (!next) return;
  session.metadata = { ...session.metadata, autonomy: next };
  // B7（2026-11-09，设计稿 §5-4）：自主度**真实变更** ⇒ 重置问询预算（切回 demand 重新获得 1 次）
  resetDemandAskBudget(session);
  try {
    const stored = await host.sessionGateway.getSession(session.id);
    if (stored) {
      stored.metadata = { ...stored.metadata, autonomy: next };
      // 落盘侧同步清除（否则重启后仍被判为预算已用尽）
      delete stored.metadata.demandAskUsed;
      await host.sessionGateway.updateSession(stored);
    }
  } catch (e) {
    // @ignore-catch — 自主度落盘失败不影响内存标记（下次请求再补）
    logger.warn('会话 autonomy 落盘失败', {
      sessionId: session.id,
      autonomy: next,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * SESS-09：清理会话级进程内资源（中止活跃流 + 删除 abort controller / mutex / 离开时间 /
 * 挂起快照 / turn/end 登记等 per-session 条目，防止 ID 复用串状态）。
 */
export function cleanupSessionRuntime(
  host: SessionLifecycleOpsHost,
  sessionId: string
): void {
  // P1-3：删除/清空会话即推进 epoch，旧异步回调的后续提交按 STALE_EXECUTION_COMMIT 拒绝
  advanceSessionEpoch(sessionId);
  const pendingAbort = host.sessionAbortControllers.get(sessionId);
  if (pendingAbort) {
    // 二期 O2-1（2026-09-24）：会话删除触发的**清理性中止**属系统侧 —— 带 reason 声明来源，
    // 避免被记成"用户主动放弃"（Goal 落 `system_aborted`）
    // ② 加固（2026-09-25，`.trae/specs/system-abort-reason-hardening.md`）：工厂传
    // Error 形态 reason（带真实栈）⇒ 下游若外泄可定位遗漏的 catch；每次新实例。
    pendingAbort.abort(createSystemAbortReason());
  }
  host.sessionAbortControllers.delete(sessionId);
  host.sessionMutexes.delete(sessionId);
  host.sessionLeaveTimes.delete(sessionId);
  // 停止会话活跃度追踪
  host.sessionAccess.trackActivityEnd(sessionId);
  // SESS-09：清理挂起快照与 turn/end 登记（此前未随会话删除清理）
  getSessionSuspensionRegistry().clear(sessionId);
  clearSessionTurnEndState(sessionId);
  forgetApprovalOrphanReaperSession(sessionId);
}
