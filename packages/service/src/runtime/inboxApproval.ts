/**
 * inboxApproval — Inbox 审批的**唯一解析实现**（2026-10-21 从 HTTP handler 抽出）
 *
 * 为什么抽出：审批的"批准/拒绝"不止一个入口 —— HTTP 回复（`POST /v1/inbox/:id/reply`）、
 * IM 文本审批（`channels/bridge/TextApprovalParser`）、以及企业审批流（`execApprovalBridge`）。
 * 三条入口若各写一遍"CAS 抢锁 → 落 reply → 写放行缓存 → 白名单持久化 → 触发续跑"，
 * 必然漂移（实证：IM 文本审批此前**直接** `inboxManager.reply()`，漏写放行缓存 ⇒
 * 用户回了"同意"但 AI 重发同一命令仍被拦）。故收敛为**本模块单一实现**，
 * HTTP 侧只保留解析/状态码/响应等传输层关注点。
 *
 * 并发安全：`pending → processing` 的 CAS 抢锁保证"同一审批只有一方能真正落地"，
 * 其余调用方得到 `concurrent_conflict`（企业审批与 Inbox 同时批准即走此分支）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
// P2-1（2026-11-24，R09-013）：CAS 抢锁 / 回滚也属真实转移 ⇒ 落 `state/transition` 审计
import { emitStateTransitionAudit } from '@openliri/infra/state/engine/stateTransitionAudit';
// 2026-11-21：命令级免审批的 `contentPattern` 生成下沉到 infra（解释器 ⇒ 精确匹配）
import {
  buildCommandContentPattern,
  escapeRegExp,
} from '@openliri/infra/permission/commandPatterns';
import {
  inboxManager,
  INBOX_STATUS_PENDING,
  INBOX_STATUS_PROCESSING,
  type InboxItem,
} from './InboxManager.js';
// P3（2026-11-17）：批量合并簿（批准时一次写多条放行缓存）
import { drainApprovalBatch } from './approvalBatch.js';
import {
  APPROVAL_REPLY_TO_DECISION,
  // P2-4（2026-11-07）：命令指纹档字面量（`'once'` 的真语义 = TTL 窗口内可复用）
  APPROVAL_SCOPE_COMMAND_TTL,
  getApprovedCommandRegistry,
  // P2（§3.3）：任务档审批 —— 活跃长程任务解析
  getActiveTaskId,
  // 2026-11-25：审批生成 allow 规则前复用的危险命令头判据（与 API 写入口同源）
  findDangerousCommandHead,
  resolveApprovalDecision,
  resolveRecordScope,
  // R3（2026-11-17）：「暂停全部持久化放行」—— 三个审批写入点共用同一开关
  // F2：按会话暂停同样生效（本函数已拿到 sessionId）
  isApprovalPauseActiveFor,
  type ApprovalScope,
  type ApprovalSnapshot,
} from '@openliri/infra/permission';

import {
  APPROVAL_RESUME_IDLE_POLL_MS,
  APPROVAL_RESUME_IDLE_WAIT_MS,
} from './defaults.js';
// 2026-11-21：审批过期收口需要写持久化会话状态（`requires_action` → `active`）
import { SessionStatus } from '../session/types/UnifiedSession.js';
// N-17（2026-11-07）：审批续跑的同会话在飞合并（消除多卡连批时的互斥超时）
import { createResumeCoalescer } from './resumeCoalescer.js';
import {
  clearApprovalResumePending,
  markApprovalResumePending,
} from './approvalResumeGate.js';
import {
  bindingFromInboxItem,
  clearResumeBindings,
  enqueueResumeBinding,
  takeResumeBinding,
  type ApprovalResumeBinding,
} from './approvalResumeBindings.js';
import {
  emitApprovalExpiryDenyAudit,
  shouldTriggerChatResumeAfterResolution,
} from './approvalResolutionHooks.js';
import { getRuntimeCoreApi } from './api/coreApiProvider.js';
import type { RuntimePdcaOrchestratorPort } from './api/coreApiProvider.js';
// 2026-11-07（隐藏缺陷 #3）：Inbox 与 CLI `/goal approve` 并发续跑时只跑一个循环
import { resumePdcaOnce } from './resumeSingleFlight.js';

const logger = getLogger('runtime:inboxApproval');

/** P2-1（2026-11-24，R09-013）：审批卡转移审计（`sessionId` 缺失 ⇒ 如实不落） */
function auditInboxTransition(
  item: InboxItem,
  from: string,
  to: string,
  reason: string
): void {
  emitStateTransitionAudit(item.sessionId, {
    machine: 'inboxApproval',
    from,
    to,
    reason,
    subjectId: item.id,
  });
}

/** 审批解析结局（HTTP 层据此映射状态码/响应体） */
// 2026-12-01（packages 独立化 P2）：结局类型下沉 `shared/types/inbox.ts`
// （channels 需要判读 `outcome.kind`）；本文件保留原出口。
import type { InboxApprovalOutcome } from '@shared/types/inbox';

export type { InboxApprovalOutcome };

/** 审批落定后的旁路监听器（企业审批流据此取消镜像请求，避免两侧同时待批） */
type ResolvedListener = (inboxId: string, reply: string) => void;
const resolvedListeners = new Set<ResolvedListener>();

/**
 * 订阅"某条 Inbox 审批已被解析"（返回取消订阅函数）
 *
 * 只在**真正落地成功**后触发（`kind:'ok'`），不含冲突/过期等空转分支。
 */
export function onInboxApprovalResolved(
  listener: ResolvedListener
): () => void {
  resolvedListeners.add(listener);
  return () => resolvedListeners.delete(listener);
}

/**
 * 批准类回复
 *
 * PR-2（2026-10-23）四档：
 * - `approve`          允许本次（短 TTL 放行缓存）
 * - `approve_session`  本会话都允许（放行缓存不过期，随会话结束清理）
 * - `allowlist_call`   始终允许（持久化「工具 + 参数指纹」规则）
 * - `allowlist_tool` / `allowlist_command`：命令类的工具级 / 命令前缀级白名单
 *
 * P5-1（2026-10-28）：集合改由 `@openliri/infra/permission` 的 `APPROVAL_REPLY_TO_DECISION`
 * **派生**（审批四段的决策词表同源）⇒ 新增一档只改一处，受理与审计不会漂移。
 */
const APPROVAL_REPLIES = new Set(Object.keys(APPROVAL_REPLY_TO_DECISION));

function isApprovalReply(reply: string, selectedOption?: string): boolean {
  return (
    APPROVAL_REPLIES.has(reply) ||
    (selectedOption !== undefined && APPROVAL_REPLIES.has(selectedOption))
  );
}

/** 拒绝类回复（与 `resolveApprovalDecision` 的 deny 档对齐） */
const REJECT_REPLIES = new Set(['deny', 'reject']);

/**
 * 2026-11-25：审批回复的**受理校验**（HTTP / IM / 企业审批流共用，CAS 抢锁前执行）。
 *
 * 两条硬约束（均以"放大授权范围"为反例）：
 *  1. 回复值必须落在文档化词表内 —— 未知值此前会被落定成 `replied`，但既不放行也不拒绝，
 *     卡片静默失效；
 *  2. **命令级放行必须有命令文本**：`allowlist_command` / `allowlist_workspace_command`
 *     缺少 `metadata.command` 时，`persistAllowlistRule` 取不到命令 ⇒ `contentPattern=undefined`
 *     ⇒ 写成无条件整工具 allow（真机：`file_write` 卡回 `allowlist_command` 即触发）。
 *     `allowlist_call` 同理要求 `metadata.approvalFingerprintHash`。
 *
 * @returns 不予受理的原因；`null` ⇒ 合法
 */
function validateApprovalReply(
  item: InboxItem,
  reply: string,
  selectedOption?: string
): string | null {
  if (item.type !== 'approval') return null;
  const values = [reply, selectedOption].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
  for (const value of values) {
    const known = APPROVAL_REPLIES.has(value) || REJECT_REPLIES.has(value);
    if (!known) {
      return `未知的审批回复「${value}」（受理值：${[...Object.keys(APPROVAL_REPLY_TO_DECISION), ...REJECT_REPLIES].join(' / ')}）`;
    }
    const hasCommand =
      typeof item.metadata?.command === 'string' &&
      item.metadata.command.trim().length > 0;
    if (
      (value === 'allowlist_command' ||
        value === 'allowlist_workspace_command') &&
      !hasCommand
    ) {
      return `「${value}」需要命令文本，本卡未提供；请改选 approve / allowlist_call`;
    }
    if (
      value === 'allowlist_call' &&
      typeof item.metadata?.approvalFingerprintHash !== 'string'
    ) {
      return '「allowlist_call」需要参数指纹，本卡未提供；请改选 approve';
    }
  }
  return null;
}

function isAllowlistReply(reply: string, selectedOption?: string): boolean {
  return (
    reply === 'allowlist_tool' ||
    selectedOption === 'allowlist_tool' ||
    reply === 'allowlist_command' ||
    selectedOption === 'allowlist_command'
  );
}

/** PR-2：「本会话都允许」——放行缓存记录不过期，随会话生命周期清除 */
function isSessionScopeReply(reply: string, selectedOption?: string): boolean {
  return reply === 'approve_session' || selectedOption === 'approve_session';
}

/** PR-2：「始终允许」——持久化为「工具 + 参数指纹」规则（重启后仍生效） */
function isFingerprintAllowReply(
  reply: string,
  selectedOption?: string
): boolean {
  return reply === 'allowlist_call' || selectedOption === 'allowlist_call';
}

/** G3：「本工作区永久信任」——精确命令 + 工作区作用域（仅命令类审批卡下发该档） */
function isWorkspaceCommandAllowReply(
  reply: string,
  selectedOption?: string
): boolean {
  return (
    reply === 'allowlist_workspace_command' ||
    selectedOption === 'allowlist_workspace_command'
  );
}

/**
 * 2026-11-24：「本会话内该工具都允许」——按**工具名**放行（内存，随会话清理）。
 *
 * 与 `approve_session` 的区别：后者按命令哈希放行（同一条命令不再重复问），
 * 本档位覆盖本会话内该工具的**所有**命令 —— 模型连续换写法探测时只批一次。
 * 不写持久化规则；硬拦截（危险命令 / 路径 / 沙箱）仍在执行层逐条生效。
 */
function isSessionToolAllowReply(
  reply: string,
  selectedOption?: string
): boolean {
  return (
    reply === 'allowlist_tool_session' ||
    selectedOption === 'allowlist_tool_session'
  );
}

/**
 * 2026-11-26（用户裁定）：**显式高风险档** —— 本会话内该工具的**全部**命令都放行
 * （含危险命令 / 内联代码；仅内存、随会话清理，不落持久化规则）。
 *
 * 与 `allowlist_tool_session`（只放行只读 + 同前缀命令）的区别就在这里：
 * 后者对 `python -c …` 这类命令不可兑现，故两者并存、文案区分「高风险」。
 */
function isSessionToolAllowAllReply(
  reply: string,
  selectedOption?: string
): boolean {
  return (
    reply === 'allowlist_tool_session_all' ||
    selectedOption === 'allowlist_tool_session_all'
  );
}

/**
 * PR-2：按回复值解析放行缓存档位（`approve_session` ⇒ 不过期；`approve_task` ⇒ 仅本任务）。
 *
 * P2-4（2026-11-07）：缺省档返回 `APPROVAL_SCOPE_COMMAND_TTL`（字面量 `'once'`）——
 * 其真语义是**同一命令指纹在 TTL 窗口（默认 5 分钟）内可复用**，不是"批准一次即失效"。
 */
export function resolveApprovalScopeKind(
  reply: string,
  selectedOption?: string
): typeof APPROVAL_SCOPE_COMMAND_TTL | 'session' | 'task' {
  if (isSessionScopeReply(reply, selectedOption)) return 'session';
  // P2（2026-11-04，§3.3）：「本任务都允许」—— 绑定当前活跃长程任务，任务结束即失效
  if (reply === 'approve_task' || selectedOption === 'approve_task') {
    return 'task';
  }
  return APPROVAL_SCOPE_COMMAND_TTL;
}

/**
 * PR-2：从 Inbox 元数据解析「始终允许」落点（纯函数，供持久化与测试复用）。
 *
 * 缺失工具名或指纹摘要 ⇒ 返回 `null`（**不**降级为工具级全放行）。
 */
export function parseFingerprintAllowTarget(
  metadata?: Record<string, unknown>
): { toolName: string; inputFingerprint: string } | null {
  const toolName = metadata?.toolName as string | undefined;
  const inputFingerprint = metadata?.approvalFingerprintHash as
    | string
    | undefined;
  if (!toolName || !inputFingerprint) return null;
  return { toolName, inputFingerprint };
}

/**
 * 解析一条 Inbox 审批（HTTP / IM / 企业审批流共用）
 *
 * @param id             Inbox 项 id
 * @param reply          回复值（`approve` / `reject` / `allowlist_tool` / `allowlist_command` …）
 * @param selectedOption 选项式回复（与 reply 同义，二者取或）
 */
export async function resolveInboxApproval(
  id: string,
  reply: string,
  selectedOption?: string,
  /**
   * P1-1（2026-11-06）：**延后续跑**。批量入口逐项落地时置真，最后由批量函数统一触发
   * 一次 `resumeStream`（否则 N 张卡会各触发一次续跑争同一把会话互斥）。
   */
  options?: { deferResume?: boolean; autoBy?: 'timeout_ai' }
): Promise<InboxApprovalOutcome> {
  const current = await inboxManager.get(id);
  if (!current) return { kind: 'not_found' };
  if (current.status !== INBOX_STATUS_PENDING) {
    return current.status === 'expired'
      ? { kind: 'expired' }
      : { kind: 'already_processed', previousReply: current.reply };
  }
  // 2026-11-25：越界/缺前置数据的回复在**抢锁之前**拒绝 ⇒ 卡片保持 pending，可改选合法档位。
  const invalidReason = validateApprovalReply(current, reply, selectedOption);
  if (invalidReason) {
    logger.warn('审批回复不予受理（未落定，卡片保持 pending）', {
      id,
      reply,
      selectedOption,
      sessionId: current.sessionId,
      reason: invalidReason,
    });
    return { kind: 'invalid_reply', reason: invalidReason };
  }

  // 幂等保护：CAS 抢锁（同一审批只允许一方落地）
  const locked = await inboxManager.tryUpdateStatus(
    id,
    INBOX_STATUS_PENDING,
    INBOX_STATUS_PROCESSING
  );
  if (!locked) return { kind: 'concurrent_conflict' };
  auditInboxTransition(
    current,
    INBOX_STATUS_PENDING,
    INBOX_STATUS_PROCESSING,
    'inbox_cas_lock'
  );

  const updated = await inboxManager.reply(id, reply, selectedOption);
  if (!updated) {
    // 2026-11-24（批次 1 / A1）：CAS 已把卡锁到 `processing`，但落地失败（如并发删除）。
    // 若不回滚，卡会永久停在 `processing` —— 既不可回复，也不在原过期扫描（仅 pending）内。
    // best-effort 回滚；**回滚失败必须留痕**（不吞），由 processing 超时扫描兜底。
    try {
      const rolledBack = await inboxManager.tryUpdateStatus(
        id,
        INBOX_STATUS_PROCESSING,
        INBOX_STATUS_PENDING
      );
      if (!rolledBack) {
        logger.error('审批落地失败且回滚 processing→pending 未生效', {
          id,
          reply,
        });
      } else {
        auditInboxTransition(
          current,
          INBOX_STATUS_PROCESSING,
          INBOX_STATUS_PENDING,
          'inbox_rollback_after_failure'
        );
      }
    } catch (rollbackErr) {
      await handleError(rollbackErr, {
        module: 'runtime:inboxApproval',
        action: 'rollbackProcessingAfterReplyFailed',
        context: { id, reply },
      });
    }
    return { kind: 'update_failed' };
  }

  // 2026-12-21（竞态修复）：续跑必须发生在**放行缓存 / 审计 / 会话状态收回**全部完成之后。
  // 原本各副作用内部 fire-and-forget 触发续跑 ⇒ 续跑可能读到尚未写入的放行缓存
  // （工具重放再次命中审批），审计事件也可能晚于续跑结果。这里统一延后到落定后触发。
  const sideEffectOptions = { ...options, deferResume: true };
  await applyApprovalSideEffects(
    current,
    reply,
    selectedOption,
    sideEffectOptions
  );
  await applyRejectionSideEffects(
    current,
    reply,
    selectedOption,
    sideEffectOptions
  );
  await recordApprovalDecision(current, reply, selectedOption, options);
  await resumePdcaIfApplicable(current, reply, selectedOption);
  // 2026-11-24（真机 `session_mwrf18pu00456e0f2b`）：审批已落定 ⇒ 会话不再"等用户操作"。
  // 不能只靠续跑去复位状态：续跑可能被在飞守卫延后（有界 120s）甚至不启动。
  await releaseSessionAfterApproval(current);
  if (
    !options?.deferResume &&
    shouldTriggerChatResumeAfterResolution(current, reply, selectedOption)
  ) {
    void triggerResumeWithBinding(
      current.sessionId,
      bindingFromInboxItem(current)
    ).catch((resumeErr: unknown) => {
      logger.warn('审批后自动续跑失败（前端可兜底续跑）', {
        sessionId: current.sessionId,
        error: String(resumeErr),
      });
    });
  }

  // 通知旁路（企业审批镜像据此取消自身请求）
  for (const listener of resolvedListeners) {
    try {
      listener(id, reply);
    } catch (error) {
      void handleError(error, {
        module: 'runtime:inboxApproval',
        action: 'notifyResolved',
        context: { id },
      });
    }
  }

  return { kind: 'ok', item: updated };
}

/** 批量审批结果（P1-1） */
export interface BatchApprovalOutcome {
  sessionId: string;
  /** 成功落地的 Inbox 项 id */
  resolved: string[];
  /** 未落地项及原因（`expired` / `already_processed` / `concurrent_conflict` …） */
  skipped: Array<{ id: string; kind: string }>;
  /** 是否触发了会话续跑（至少一项落地，且不是纯 PDCA 步骤卡） */
  resumed: boolean;
}

/**
 * P1-1（2026-11-06）：批量审批的**候选判定**（纯函数）。
 *
 * 口径：`status='pending'` + `type='approval'` + （可选）同工具名 + （可选）指定 id 集合。
 * 抽成纯函数是为了在不触库的前提下锁定筛选契约（顺序保持入参顺序）。
 *
 * B8（2026-11-18）：`ids` 为前端「逐条勾选」的选中集合 —— 提供且非空时**只处理集合内的项**
 * （集合外的卡保持 pending，不会被顺带放行）。
 */
export function selectBatchApprovalTargets<
  T extends {
    id?: string;
    status?: string;
    type?: string;
    metadata?: Record<string, unknown>;
  },
>(items: readonly T[], toolName?: string, ids?: readonly string[]): T[] {
  const selected =
    ids && ids.length > 0 ? new Set(ids.filter((id) => !!id)) : undefined;
  return items.filter(
    (item) =>
      item.status === INBOX_STATUS_PENDING &&
      item.type === 'approval' &&
      (!toolName || item.metadata?.toolName === toolName) &&
      (!selected || (typeof item.id === 'string' && selected.has(item.id)))
  );
}

/**
 * P1-1（2026-11-06）：一次批准同一会话的**全部待审批卡**。
 *
 * **为什么必须在服务端做**：每张卡的 `resolveInboxApproval` 都会 fire-and-forget 触发
 * 一次 `resumeStream`；N 张卡 ⇒ N 次续跑争同一把会话互斥（后到的只会在
 * 「所有工具已完成」上空转，日志刷屏且时序不可控）。批量入口逐项落地时置
 * `deferResume`，**最后只触发一次**。
 *
 * 只处理 `type='approval'` 的 pending 项；`toolName` 可选（只批同一工具，用于"同工具同风险"收窄）；
 * `ids` 可选（B8：前端逐条勾选的集合 —— 只落地选中项，未选中的卡保持 pending）。
 */
export async function resolveInboxApprovalsBatch(params: {
  sessionId: string;
  reply: string;
  selectedOption?: string;
  toolName?: string;
  /** B8：前端「逐条勾选」的选中集合；提供且非空 ⇒ 只落地这些项 */
  ids?: readonly string[];
  limit?: number;
}): Promise<BatchApprovalOutcome> {
  const { sessionId, reply, selectedOption, toolName, ids } = params;
  const outcome: BatchApprovalOutcome = {
    sessionId,
    resolved: [],
    skipped: [],
    resumed: false,
  };
  if (!sessionId) return outcome;

  const listed = await inboxManager.list({
    sessionId,
    status: INBOX_STATUS_PENDING,
    type: 'approval',
    limit: params.limit ?? 50,
    offset: 0,
  });
  const targets = selectBatchApprovalTargets(listed.items, toolName, ids);

  let hasChatResumeTarget = false;
  // P0-4 / B16：批量审批触发的续跑携带本批全部聊天审批卡绑定（按会话队列合并，不丢后到项）
  const chatResumeBindings: ApprovalResumeBinding[] = [];
  // 2026-11-07（真机）：PDCA 步骤卡的续跑由 `resumePdcaIfApplicable` 触发（fire-and-forget），
  // 原实现只统计聊天续跑 ⇒ 纯 PDCA 批量审批返回 `resumed:false`（真机 `pdca_mw6e0e94`
  // 明明已从 stage_awaiting_approval 续跑）。此处一并统计，字段语义为"已触发续跑"。
  let hasPdcaResumeTarget = false;
  for (const item of targets) {
    const result = await resolveInboxApproval(item.id, reply, selectedOption, {
      deferResume: true,
    });
    if (result.kind !== 'ok') {
      outcome.skipped.push({ id: item.id, kind: result.kind });
      continue;
    }
    outcome.resolved.push(item.id);
    // PDCA 步骤卡由 `resumePdcaIfApplicable` 各自续跑 ⇒ 不再叠加聊天续跑
    if (typeof item.metadata?.pdcaTaskId === 'string') {
      hasPdcaResumeTarget = true;
    } else if (item.metadata?.ptcSubcall === true) {
      // PTC 子调用卡由子调用轮询继续，不触发聊天续跑
    } else {
      hasChatResumeTarget = true;
      const binding = bindingFromInboxItem(item);
      if (binding) chatResumeBindings.push(binding);
    }
  }

  // 2026-11-12：**拒绝**也要续跑一次 —— 被拒调用已由 `applyRejectionSideEffects` 标记
  // （`markToolCallDenied`），续跑会把它重放成"用户拒绝"的终态结果交给模型改道；
  // PDCA 步骤卡的拒绝仍由 `resumePdcaIfApplicable` 走 abort ⇒ 不进本条件。
  const isDenyReply = reply === 'deny' || selectedOption === 'deny';
  const chatResumeNeeded =
    hasChatResumeTarget &&
    (isApprovalReply(reply, selectedOption) || isDenyReply);
  const pdcaResumeNeeded =
    hasPdcaResumeTarget && isApprovalReply(reply, selectedOption);
  if (chatResumeNeeded || pdcaResumeNeeded) {
    outcome.resumed = true;
    if (hasChatResumeTarget) {
      void triggerResumeWithBindings(sessionId, chatResumeBindings).catch(
        (resumeErr: unknown) => {
          logger.warn('批量审批后自动续跑失败（前端可兜底续跑）', {
            sessionId,
            error: String(resumeErr),
          });
        }
      );
    }
  }

  logger.info('批量审批完成', {
    sessionId,
    reply,
    ...(toolName ? { toolName } : {}),
    candidateCount: targets.length,
    resolvedCount: outcome.resolved.length,
    skippedCount: outcome.skipped.length,
    resumed: outcome.resumed,
  });
  return outcome;
}

/**
 * P5-1（2026-10-28）：审批四段 —— ③ 决定 / ④ 留痕。
 *
 * 只在**能成链**时落：卡上必须带 `metadata.approvalId`（由提交侧写入）。
 * 卡片建于开关关闭期间 ⇒ 没有链起点 ⇒ 这里**不伪造** ③④（否则产生孤立事件）。
 *
 * ④ 的语义是"这次决定留下了什么"：批准 ⇒ 放行缓存键 + 范围；拒绝 ⇒ 无放行、范围记 `once`。
 * 事件落盘失败不影响审批结果（`emitApprovalAudit` 内部已降级）。
 */
async function recordApprovalDecision(
  current: InboxItem,
  reply: string,
  selectedOption?: string,
  options?: { autoBy?: 'timeout_ai' }
): Promise<void> {
  if (current.type !== 'approval' || current.source !== 'permission') return;
  const approvalId = current.metadata?.approvalId as string | undefined;
  const sessionId = current.sessionId;
  if (!approvalId || !sessionId) return;

  try {
    const { emitApprovalAudit } = await import('@openliri/infra/permission');
    const decision = resolveApprovalDecision(reply, selectedOption);
    const commandHash = current.metadata?.commandHash as string | undefined;
    const by = options?.autoBy === 'timeout_ai' ? 'timeout_ai' : 'user';

    emitApprovalAudit(sessionId, {
      stage: 'decided',
      approvalId,
      decision,
      by,
      ...(by === 'user' ? { reply } : {}),
    });
    emitApprovalAudit(sessionId, {
      stage: 'recorded',
      approvalId,
      decision,
      ...(commandHash ? { commandHash } : {}),
      scopeKind: resolveRecordScope(decision),
    });
  } catch (e) {
    logger.warn('审批四段事件打点失败（不影响审批结果）', {
      sessionId,
      approvalId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * 2026-11-12（真机 `session_mwd6c9ui384f78c969`）：审批卡「拒绝」后的收尾。
 *
 * 拒绝是**该次调用**的终态：先记 `markToolCallDenied`（续跑重放时执行层据此返回
 * "用户拒绝"，不再执行、不再重提卡），再走**同一条续跑通道**把这条结果交给模型改道。
 * 原实现拒绝即静默停摆：卡片变「已处理」，但工具卡仍 ⏳、会话卡在"等待审批"
 * （`isApprovalReply` 为假 ⇒ 既不续跑、也不写终态结果）。
 *
 * PDCA 步骤卡不在此列 —— 拒绝由 `resumePdcaIfApplicable` 走 abort 终态。
 */
async function applyRejectionSideEffects(
  current: InboxItem,
  reply: string,
  selectedOption: string | undefined,
  options?: { deferResume?: boolean }
): Promise<void> {
  if (current.type !== 'approval' || current.source !== 'permission') return;
  if (isApprovalReply(reply, selectedOption)) return;
  if (reply !== 'deny' && selectedOption !== 'deny') return;
  if (typeof current.metadata?.pdcaTaskId === 'string') return;
  const sessionId = current.sessionId;
  const toolCallId =
    typeof current.metadata?.toolCallId === 'string'
      ? current.metadata.toolCallId
      : undefined;
  if (!sessionId || !toolCallId) {
    // 旧卡（本改动前创建）没有 toolCallId ⇒ 无法定位该次调用，如实记录并保持原状
    logger.info('审批被拒但缺少 sessionId / toolCallId，无法续跑', {
      sessionId,
      hasToolCallId: !!toolCallId,
    });
    return;
  }
  const { markToolCallDenied } = await import('@openliri/infra/permission');
  markToolCallDenied(sessionId, toolCallId);
  // PTC 子调用审批：拒绝由子调用轮询读取 markToolCallDenied；不触发会话续跑
  if (current.metadata?.ptcSubcall === true) return;
  if (options?.deferResume) return;
  void triggerResumeWithBinding(sessionId, bindingFromInboxItem(current)).catch(
    (resumeErr: unknown) => {
      logger.warn('审批被拒后续跑失败（前端可兜底续跑）', {
        sessionId,
        error: String(resumeErr),
      });
    }
  );
}

/**
 * 审批落定后的副作用（**批准语义的唯一实现**）
 *
 * 1. 写"已批准命令"放行缓存（工具重放时命中即跳过安全拦截）；
 * 2. 白名单类回复额外持久化 allow 规则；
 * 3. fire-and-forget 触发会话续跑（重放 pendingApproval 工具）。
 */
async function applyApprovalSideEffects(
  current: InboxItem,
  reply: string,
  selectedOption?: string,
  options?: { deferResume?: boolean }
): Promise<void> {
  if (current.type !== 'approval' || current.source !== 'permission') return;
  // B1（2026-10-30，issue #35）：工作区访问申请走独立副作用（加根 + 续跑），
  // 它**没有** commandHash（不写命令放行缓存），必须在放行缓存分支之前分流。
  if (current.metadata?.kind === 'workspace-scope') {
    await applyWorkspaceScopeApproval(current, reply, selectedOption, options);
    return;
  }
  if (!isApprovalReply(reply, selectedOption)) {
    // P3（2026-11-17）：拒绝/其它回复 ⇒ 丢弃合并簿（不会写放行缓存，调用保持 awaiting）
    drainApprovalBatch(current.id);
    return;
  }

  const commandHash = current.metadata?.commandHash as string | undefined;
  const command = current.metadata?.command as string | undefined;
  const approvalScope = current.metadata?.approvalScope as
    | ApprovalScope
    | undefined;
  const approvalSnapshot = current.metadata?.approvalSnapshot as
    | ApprovalSnapshot
    | undefined;
  if (!commandHash || !current.sessionId) return;

  // PR-2：按档写入 —— 「本会话都允许」不过期（随 clearSession / 进程退出失效）；
  // P2（§3.3）：「本任务都允许」绑定当前活跃长程任务（缺活跃任务 ⇒ approve() 内部降级 once）
  const scopeKind = resolveApprovalScopeKind(reply, selectedOption);
  const taskId =
    scopeKind === 'task'
      ? ((current.metadata?.taskId as string | undefined) ??
        getActiveTaskId(current.sessionId))
      : undefined;
  if (scopeKind === 'task' && !taskId) {
    logger.warn('「本任务都允许」缺少活跃任务，审批降级为 once', {
      sessionId: current.sessionId,
    });
  }
  getApprovedCommandRegistry().approve(
    current.sessionId,
    commandHash,
    command,
    approvalScope || approvalSnapshot || scopeKind !== 'once'
      ? { scope: approvalScope, snapshot: approvalSnapshot, scopeKind, taskId }
      : undefined
  );
  logger.info('工具审批已批准，写入命令放行缓存', {
    sessionId: current.sessionId,
    commandHash,
    scopeKind,
    hasCommand: !!command,
    scopeBound: !!approvalScope,
    hasSnapshot: !!approvalSnapshot,
  });

  // P3（2026-11-17）：批量合并的条目一并写入放行缓存（作用域档沿用主条目）。
  // 只写 registry；白名单类规则仍只对主条目生效（批量条目按"仅本次/同档"放行，避免一次点击扩散多条规则）。
  for (const entry of drainApprovalBatch(current.id)) {
    getApprovedCommandRegistry().approve(
      current.sessionId,
      entry.commandHash,
      entry.command,
      scopeKind !== 'once' ? { scopeKind, taskId } : undefined
    );
    logger.info('批量审批条目已写入放行缓存', {
      sessionId: current.sessionId,
      batchId: current.id,
      commandHash: entry.commandHash,
      scopeKind,
      fingerprintHash: entry.fingerprintHash,
    });
  }

  if (isAllowlistReply(reply, selectedOption)) {
    const commandLevel =
      reply === 'allowlist_command' || selectedOption === 'allowlist_command';
    await persistAllowlistRule(current, commandLevel);
  }
  // 2026-11-24：「本会话内，此工具都允许」——按工具名写内存放行（随会话清理）。
  // P4 收紧：同时带上**批准时的命令** ⇒ 只放行「同前缀命令 + 只读命令」。
  if (isSessionToolAllowReply(reply, selectedOption)) {
    const toolName =
      typeof current.metadata?.toolName === 'string'
        ? current.metadata.toolName
        : '';
    if (toolName) {
      getApprovedCommandRegistry().allowToolForSession(
        current.sessionId,
        toolName,
        typeof current.metadata?.command === 'string'
          ? current.metadata.command
          : undefined
      );
    } else {
      logger.warn('「本会话工具级放行」缺少工具名，已跳过', {
        sessionId: current.sessionId,
      });
    }
  }
  // 2026-11-26（用户裁定）：显式高风险档 —— 本会话内整个工具全部放行（含危险命令）。
  if (isSessionToolAllowAllReply(reply, selectedOption)) {
    const toolName =
      typeof current.metadata?.toolName === 'string'
        ? current.metadata.toolName
        : '';
    if (toolName) {
      getApprovedCommandRegistry().allowToolForSession(
        current.sessionId,
        toolName,
        undefined,
        { allCommands: true }
      );
    } else {
      logger.warn('「本会话整个工具放行」缺少工具名，已跳过', {
        sessionId: current.sessionId,
      });
    }
  }
  // G3（2026-11-14）：命令级「本工作区永久信任」—— 精确命令 + 工作区作用域
  if (isWorkspaceCommandAllowReply(reply, selectedOption)) {
    await persistWorkspaceCommandRule(current);
  }
  // PR-2：「始终允许」= 工具 + 参数指纹（只落摘要，不落明文参数）
  if (isFingerprintAllowReply(reply, selectedOption)) {
    await persistFingerprintRule(current);
  }

  // PR-5：PDCA 步骤级审批卡由 `resumePdcaIfApplicable` 负责续跑 ——
  // 此处**不再**触发聊天续跑，避免两条恢复路径同时开跑（同一次批准只应有一个赢家）。
  if (typeof current.metadata?.pdcaTaskId === 'string') {
    logger.info('PDCA 步骤审批已批准，续跑交由 PDCA 恢复处理', {
      taskId: current.metadata.pdcaTaskId,
      sessionId: current.sessionId,
    });
    return;
  }
  // PTC 子调用审批：批准由运行中的子调用轮询放行缓存继续；不触发会话续跑
  if (current.metadata?.ptcSubcall === true) {
    logger.info('PTC 子调用审批已批准，由子调用继续（不触发会话续跑）', {
      sessionId: current.sessionId,
    });
    return;
  }

  // P1-1：批量入口 `deferResume` ⇒ 由 `resolveInboxApprovalsBatch` 统一触发一次续跑
  if (options?.deferResume) return;
  void triggerResumeWithBinding(
    current.sessionId,
    bindingFromInboxItem(current)
  ).catch((resumeErr: unknown) => {
    logger.warn('审批后自动续跑失败（前端可兜底续跑）', {
      sessionId: current.sessionId,
      error: String(resumeErr),
    });
  });
}

/**
 * 把 `root` 并入既有的工作区根列表（**父子折叠**，2026-11-04 P0-1）。
 *
 * 规则：
 * - `root` 已被某个既有根覆盖（相同或位于其下）⇒ 不新增（`changed: false`）；
 * - `root` 覆盖了某些既有根（`root` 是它们的父）⇒ 用 `root` 替换掉那些子根，
 *   被替换的写进 `dropped` 供日志留痕。
 *
 * 比较口径：Windows 路径不区分大小写，结尾分隔符与 `/` `\` 差异忽略 —— 与
 * `ToolExecutionService._requestWorkspaceScopeApproval` 的在途去重键同一口径。
 */
export function mergeWorkspaceRoot(
  existing: readonly string[],
  root: string
): { roots: string[]; changed: boolean; dropped: string[] } {
  const trimmed = root.trim();
  if (!trimmed) return { roots: [...existing], changed: false, dropped: [] };
  const normalize = (p: string): string =>
    p
      .replace(/[\\/]+$/, '')
      .replace(/\//g, '\\')
      .toLowerCase();
  const covers = (parent: string, child: string): boolean => {
    const p = normalize(parent);
    const c = normalize(child);
    return c === p || c.startsWith(`${p}\\`);
  };

  if (existing.some((r) => covers(r, trimmed))) {
    return { roots: [...existing], changed: false, dropped: [] };
  }
  const dropped = existing.filter((r) => covers(trimmed, r));
  const kept = existing.filter((r) => !covers(trimmed, r));
  return { roots: [...kept, trimmed], changed: true, dropped };
}

/**
 * B1（2026-10-30，issue #35）：「允许本会话访问 `<root>`」申请获批 ⇒ 把该路径追加到
 * 会话 `metadata.workspaceRoots`，然后走既有"批准后续跑"（重放被拒的工具调用）。
 *
 * 只追加**这一条**被用户看到的路径（不扩大到父目录），避免批准一次等于放开整盘；
 * 但与已有根做父子折叠（见 `mergeWorkspaceRoot`），避免同一链路上逐层各批一次。
 * 存储侧与内存态都要更新（`loadSession` 只读内存 Map ⇒ 冷会话走 gateway）。
 */
async function applyWorkspaceScopeApproval(
  current: InboxItem,
  reply: string,
  selectedOption?: string,
  options?: { deferResume?: boolean }
): Promise<void> {
  const sessionId = current.sessionId;
  const root = current.metadata?.workspaceScopeRoot;
  if (!sessionId || typeof root !== 'string' || !root.trim()) return;
  if (!isApprovalReply(reply, selectedOption)) {
    logger.info('工作区访问申请被拒绝（保持原工作区根）', { sessionId, root });
    return;
  }

  type SessionLike = { metadata?: Record<string, unknown> };
  type ChatManagerLike = {
    loadSession?: (id: string) => Promise<SessionLike | undefined>;
    saveSession?: (session: SessionLike) => Promise<void>;
    persistSessionMetadata?: (session: SessionLike) => Promise<void>;
    getSessionGateway?: () =>
      | {
          getSession(id: string): Promise<SessionLike | undefined>;
          updateSession(session: SessionLike): Promise<void>;
        }
      | undefined;
  };

  /**
   * 把新根并入会话的 `workspaceRoots`（**父子折叠**，2026-11-04 P0-1）。
   *
   * 实测问题：同一会话里 `E:\PY\...\app`、`E:\PY\...\app\src\ai\router`、`E:\PY\...\app\src\tasks`
   * 各自弹卡、各批一次 —— 用户以为「批一次就够了」。收敛规则见 `mergeWorkspaceRoot`。
   */
  const mergeRoot = (session: SessionLike): void => {
    const metadata = session.metadata ?? {};
    const existing = Array.isArray(metadata['workspaceRoots'])
      ? (metadata['workspaceRoots'] as unknown[]).filter(
          (r): r is string => typeof r === 'string'
        )
      : [];
    const merged = mergeWorkspaceRoot(existing, root);
    if (!merged.changed) return;
    if (merged.dropped.length > 0) {
      logger.info('工作区根已父子折叠（新根覆盖既有子根）', {
        root,
        dropped: merged.dropped,
      });
    }
    session.metadata = { ...metadata, workspaceRoots: merged.roots };
  };

  try {
    const chatManager = getRuntimeCoreApi()?.chatManager as unknown as
      | ChatManagerLike
      | undefined;

    const cached = await chatManager?.loadSession?.(sessionId);
    if (cached && chatManager) {
      mergeRoot(cached);
      await chatManager.saveSession?.(cached);
      await chatManager.persistSessionMetadata?.(cached);
    } else {
      const gateway = chatManager?.getSessionGateway?.();
      const stored = await gateway?.getSession(sessionId);
      if (stored) {
        mergeRoot(stored);
        await gateway?.updateSession(stored);
      }
    }

    logger.info('工作区根已追加（越界申请获批）', { sessionId, root });
    // P0-3：续跑可能需等待原回合结束（有界 120s），不得拖住审批的 HTTP 响应 ⇒
    // 与工具审批路径同口径 fire-and-forget，完成后由 `session:continued` 广播驱动前端刷新。
    // P1-1：批量入口 `deferResume` ⇒ 统一由批量函数触发一次。
    if (options?.deferResume) return;
    void triggerResumeAfterApproval(sessionId).catch((resumeErr: unknown) => {
      logger.warn('工作区加根后自动续跑失败', {
        sessionId,
        error: String(resumeErr),
      });
    });
  } catch (error) {
    // 加根失败不应影响审批结果本身：如实记录，用户可重发（此时仍会被拒）
    logger.warn('工作区根追加失败（不影响审批结果）', {
      sessionId,
      root,
      error: String(error),
    });
  }
}

/**
 * 2026-11-07（真机 `pdca_mw6eclut`）：审批可能**早于**挂起落定 —— 卡片在步骤执行中提交，
 * 而编排器要到批次结束才进入 `stage_awaiting_approval`。此时 `resumeAfterApproval` 抛
 * `PDCA_NOT_PENDING`；原实现只记 warn ⇒ 任务随后挂起且**无人续跑**（卡已是 replied，永久卡死）。
 *
 * 处置：可恢复类失败按**有界退避**重试（≈1 分钟窗口），等编排器落定后再续跑；
 * 仍失败才记 warn（调用方早已返回，不阻塞 HTTP）。
 */
const PDCA_RESUME_RETRY_DELAYS_MS = [
  1000, 2000, 4000, 8000, 15000, 15000, 15000,
] as const;

/** 「编排器还没进入可恢复阶段」类错误（可重试）；其余错误直接放弃 */
function isResumeNotReady(err: unknown): boolean {
  const text = String(err);
  return (
    text.includes('PDCA_NOT_PENDING') ||
    text.includes('not in plan_pending') ||
    text.includes('not awaiting step approval')
  );
}

async function resumePdcaWithRetry(
  orchestrator: RuntimePdcaOrchestratorPort,
  sessionId: string,
  taskId: string
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await resumePdcaOnce(orchestrator, () =>
        orchestrator.resumeAfterApproval(sessionId)
      );
      logger.info('PDCA resumed after Inbox approval', {
        taskId,
        phase: result.phase,
        attempt: attempt + 1,
      });
      return;
    } catch (resumeErr) {
      const delay = PDCA_RESUME_RETRY_DELAYS_MS[attempt];
      if (!isResumeNotReady(resumeErr) || delay === undefined) {
        logger.warn('PDCA resume after Inbox approval failed', {
          taskId,
          attempt: attempt + 1,
          error: String(resumeErr),
        });
        return;
      }
      logger.info('PDCA 尚未落定到可恢复阶段，稍后重试续跑', {
        taskId,
        attempt: attempt + 1,
        retryInMs: delay,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** 在飞续跑（按 taskId 合并）：同一批里同任务的 N 张卡只应触发**一次** resume */
const inFlightPdcaResume = new Map<string, Promise<void>>();
/** 在飞期间新到的批准（按 taskId 合并）—— 结束后必须补跑一次，不能丢 */
const queuedPdcaResume = new Set<string>();

/**
 * 2026-11-08（真机 `pdca_mw6zdlu2`）：在飞期间的批准要**排队**，不能"跳过"。
 *
 * 事故窗口：审批卡在工具 ask 的那一刻就创建（步骤还要再跑几秒才真正挂起），用户此时点
 * 「批准」⇒ `resume` 发现上一轮续跑**仍在执行**（它正跑着这个步骤）⇒ 旧实现直接
 * `跳过重复触发`。而那一轮结束时正好挂起，再没人触发续跑 ⇒ 任务永久停在
 * `stage_awaiting_approval`、收件箱零 pending（用户已批，却看不到任何可点的东西）。
 *
 * 现口径：在飞期间记一个"待补跑"标记；在飞结束后若标记仍在 ⇒ 再续跑一次
 * （多次批准合并为一次）。
 */
function schedulePdcaResume(
  orchestrator: RuntimePdcaOrchestratorPort,
  sessionId: string,
  taskId: string
): void {
  if (inFlightPdcaResume.has(taskId)) {
    queuedPdcaResume.add(taskId);
    logger.info('PDCA 续跑已在进行中，已排队待其结束后补跑', { taskId });
    return;
  }
  const task = resumePdcaWithRetry(orchestrator, sessionId, taskId).finally(
    () => {
      inFlightPdcaResume.delete(taskId);
      if (queuedPdcaResume.delete(taskId)) {
        logger.info('PDCA 续跑排队项到期 ⇒ 补跑一次', { taskId });
        schedulePdcaResume(orchestrator, sessionId, taskId);
      }
    }
  );
  inFlightPdcaResume.set(taskId, task);
}

/**
 * 2026-11-07（隐藏缺陷 #4）：同一步骤的**其他待批卡**在续跑后置为过期。
 *
 * 同一步骤可能因"命令不同"挂多张卡；批准其一并续跑后，其余卡已无意义
 * （再批只会重复续跑、卡片堆积）。仅清理同 `(pdcaTaskId, stepId)` 的 pending 行。
 */
async function expireSiblingStepCards(item: InboxItem): Promise<void> {
  const taskId = item.metadata?.pdcaTaskId;
  const stepId = item.metadata?.stepId;
  if (typeof taskId !== 'string' || typeof stepId !== 'string') return;
  try {
    const listed = await inboxManager.list({
      sessionId: item.sessionId,
      status: INBOX_STATUS_PENDING,
      type: 'approval',
      limit: 50,
      offset: 0,
    });
    const ids = listed.items
      .filter(
        (i) =>
          i.id !== item.id &&
          i.metadata?.pdcaTaskId === taskId &&
          i.metadata?.stepId === stepId
      )
      .map((i) => i.id);
    if (ids.length === 0) return;
    const expired = await inboxManager.expireByIds(ids);
    logger.info('同一步骤的旧审批卡已置过期', { taskId, stepId, expired });
  } catch (err) {
    logger.warn('清理同一步骤旧审批卡失败', {
      taskId,
      stepId,
      error: String(err),
    });
  }
}

/**
 * 阶段审批落定的**继承接点**（P0，2026-11-24）。
 *
 * 为什么需要：`metadata.approvalKind='stage'` 的卡指向**阶段链父检查点**（`stages[]`），
 * 父链没有顶层步骤 ⇒ 不能按 LRO 编排器 `resumeAfterApproval` 续跑（会误建实例/空跑）。
 * 真正的续跑实现在 app 侧 `StageOrchestrator`；服务层只负责把"批准/拒绝"这一事实转交，
 * 由入口层（`main.ts`）注册处理器（跨层动作留在 entry，R00-001）。
 */
export type StageApprovalHandler = (input: {
  taskId: string;
  sessionId: string;
  /** `true` = 批准；`false` = 拒绝（app 侧写 abort 终态 + 回执） */
  approved: boolean;
}) => Promise<void>;

let stageApprovalHandler: StageApprovalHandler | undefined;

/** 注册阶段审批处理器（传 `undefined` 摘除；测试用） */
export function setStageApprovalHandler(
  handler: StageApprovalHandler | undefined
): void {
  stageApprovalHandler = handler;
}

/**
 * 2026-11-07（隐藏缺陷 #1）：审批卡**过期** ⇒ 终止其对应的 PDCA 任务。
 *
 * 卡已不可回复，任务却停在 `stage_awaiting_approval`（`pendingApproval>0`）⇒
 * `findExistingTask` 只按"非终态 status"判定 ⇒ **该会话的幂等键永久锁死**
 * （同会话新任务恒返回旧 taskId，与已修的 deny 死锁同型）。
 * 由入口层（`main.ts`）注册到 `onInboxItemsExpired`。
 *
 * 2026-11-24（批次 5）：返回被中止的 taskId —— 入口层据此继续收口**阶段链父检查点**
 * （本层不依赖 app 的 tasks 模块，跨层动作留在 entry，见 R00-001）。
 */
export async function abortPdcaAfterExpiry(
  item: InboxItem
): Promise<string | undefined> {
  const taskId =
    item.source === 'pdca'
      ? (item.metadata?.taskId as string | undefined)
      : typeof item.metadata?.pdcaTaskId === 'string'
        ? item.metadata.pdcaTaskId
        : undefined;
  if (!taskId) return undefined;
  // P0（2026-11-24）：**阶段审批卡**（`approvalKind='stage'`）指向阶段链父检查点，
  // 不能按 LRO 编排器 abort（会误建/误写父链的 LRO 实例）。交给入口层
  // `closeOutStageChainAfterApprovalExpiry` 写 `abortedBy='approval_expired'` 并当场发回执。
  if (item.metadata?.approvalKind === 'stage') {
    logger.warn('阶段审批卡过期 ⇒ 交由入口层收口阶段链', {
      taskId,
      inboxId: item.id,
    });
    return taskId;
  }
  try {
    const coreApi = getRuntimeCoreApi();
    const port = await coreApi?.getTaskOpsPort?.();
    const orchestrator = await port?.getOrCreatePdcaOrchestrator(taskId);
    logger.warn('审批卡过期 ⇒ 终止 PDCA 任务（释放会话幂等键）', {
      taskId,
      inboxId: item.id,
    });
    await orchestrator?.abort?.();
  } catch (err) {
    logger.warn('审批卡过期后终止 PDCA 失败', {
      taskId,
      inboxId: item.id,
      error: String(err),
    });
  }
  return taskId;
}

/**
 * 2026-11-24（真机 `session_mwrf18pu00456e0f2b`）：审批**已落定** ⇒ 会话立刻退出「等待审批」。
 *
 * 背景（用户原话：「命令审批不是已经提交了吗？为什么还处在待审批状态？该问题多次发生。」）：
 * `requires_action` 的语义是"**等用户操作**"，用户处理完最后一张卡后该状态即不成立。
 * 但原实现只在两处收回：
 *   ① `resumeStream` 的 `resumeSession`（可能先被在飞守卫延后 120s，或根本没启动）；
 *   ② 审批**过期**时的 `convergeSessionAfterApprovalExpiry`。
 * ⇒ 批准成功、放行缓存已写入，侧栏/状态栏仍可能长时间显示「待审批」。
 *
 * 口径与过期收口**完全一致**（同一 `pending` 判据）：
 * - 同会话仍有 pending 审批 ⇒ 不收回（还有其他卡可处理）；
 * - PDCA 步骤卡（`source='pdca'` / `metadata.pdcaTaskId`）⇒ 不在此处理（由编排器收口）；
 * - 只改持久化状态 + 广播 `session:meta_updated`（前端据此刷新徽标）；**不执行、不重放工具**。
 */
export async function releaseSessionAfterApproval(
  item: InboxItem
): Promise<void> {
  if (!item.sessionId || item.type !== 'approval') return;
  if (item.source === 'pdca' || typeof item.metadata?.pdcaTaskId === 'string') {
    return;
  }
  // PTC 子调用审批：回合仍在运行（由子调用轮询继续）⇒ 不改会话状态
  if (item.metadata?.ptcSubcall === true) return;

  try {
    const remaining = await inboxManager.list({
      sessionId: item.sessionId,
      status: INBOX_STATUS_PENDING,
      limit: 1,
    });
    if (remaining.total > 0) return;

    const gateway = getRuntimeCoreApi()?.chatManager?.getSessionGateway?.();
    if (!gateway) return;
    const stored = await gateway.getSession(item.sessionId);
    if (!stored || stored.status !== SessionStatus.REQUIRES_ACTION) return;

    stored.status = SessionStatus.ACTIVE;
    await gateway.updateSession(stored);
    logger.info('审批已落定：会话状态收回 active', {
      sessionId: item.sessionId,
      inboxId: item.id,
    });

    const { broadcastEvent } =
      await import('@openliri/infra/utils/eventBroadcast');
    broadcastEvent('session:meta_updated', { id: item.sessionId });
  } catch (err) {
    await handleError(err, {
      module: 'runtime:inboxApproval',
      action: 'releaseSessionAfterApproval',
      context: { sessionId: item.sessionId, inboxId: item.id },
    });
  }
}

/**
 * 2026-11-21：审批卡**过期**后，把普通聊天会话从「等待审批」收口。
 *
 * 背景：TTL 过期只更新 `inbox_items.status='expired'` 并广播 `inbox:update`，
 * 会话状态机仍停在 `requires_action`（侧栏「待审批/已暂停」），而卡片已不可回复
 * （真机 `session_mwpj4amge75a67ec4f`）。本函数只做三件事，**不执行、不重放工具**：
 * 1. 同会话仍有 pending 审批 ⇒ 不收口（还有其他卡可处理）；
 * 2. 记 `markToolCallDenied`（若用户之后手动继续，该调用按"拒绝"终止，不会被执行）；
 * 3. 发 `session:approval_expired` 生命周期事件（→ idle）并广播 SSE（前端刷新列表）。
 *
 * PDCA 步骤卡过期由 `abortPdcaAfterExpiry` 收口，本函数跳过，避免双重收口。
 */
export async function convergeSessionAfterApprovalExpiry(
  item: InboxItem
): Promise<void> {
  if (!item.sessionId || item.type !== 'approval') return;
  const metadata = item.metadata ?? {};
  if (item.source === 'pdca' || typeof metadata.pdcaTaskId === 'string') return;
  // 工作区访问申请没有 toolCallId，且语义是"能力授予"，不按单次调用收口
  if (metadata.kind === 'workspace-scope') return;
  // PTC 子调用审批：回合仍在运行（由子调用轮询收尾）⇒ 不做会话级过期收口
  if (metadata.ptcSubcall === true) return;

  // 2026-12-21：超时按既有 fail-closed 口径记「拒绝」（审批四段 ③ decided, by:'timeout'）。
  await emitApprovalExpiryDenyAudit(item);

  const remaining = await inboxManager.list({
    sessionId: item.sessionId,
    status: INBOX_STATUS_PENDING,
    limit: 1,
  });
  if (remaining.total > 0) return;

  const toolCallId =
    typeof metadata.toolCallId === 'string' ? metadata.toolCallId : undefined;
  if (toolCallId) {
    const { markToolCallDenied } = await import('@openliri/infra/permission');
    markToolCallDenied(item.sessionId, toolCallId);
  }

  // 2026-12-15（P0-6 / B13）：审批过期 ⇒ 事件级收口挂起轮与未决调用
  // （最终 tool/result + session/suspension{expired} + turn/end + sessionState 迁移）。
  // 只做日志收尾/登记清理，不执行、不重放被拦工具；纯单测缺端口 ⇒ 降级，由下方落状态审计。
  let sessionStateTransitioned = false;
  try {
    const chatManager = getRuntimeCoreApi()?.chatManager;
    if (chatManager?.closeOutApprovalExpiredTurn) {
      const result = await chatManager.closeOutApprovalExpiredTurn(
        item.sessionId,
        { toolCallId, inboxId: item.id }
      );
      sessionStateTransitioned = result?.sessionStateTransitioned === true;
    }
  } catch (err) {
    await handleError(err, {
      module: 'runtime:inboxApproval',
      action: 'closeOutApprovalExpiredTurn',
      context: { sessionId: item.sessionId, inboxId: item.id, toolCallId },
    });
  }

  const { getGlobalEventBus } =
    await import('../session/lifecycle/SessionLifecycleEventBus.js');
  const { createSessionLifecycleEvent } =
    await import('../session/lifecycle/SessionLifecycleEvent.js');
  getGlobalEventBus().emit(
    createSessionLifecycleEvent('session:approval_expired', item.sessionId, {
      reason: '审批已过期（未执行）',
      metadata: {
        inboxId: item.id,
        ...(toolCallId ? { toolCallId } : {}),
      },
    })
  );

  // 2026-11-21（真机复验）：会话列表读的是**持久化** `UnifiedSession.status`（回合收尾时写盘），
  // 上面的事件只驱动内存状态机 ⇒ 卡片过期后列表仍停在「待审批」。这里显式收回 `active`。
  // 组合根端口未注册（纯单测）⇒ 跳过；落盘失败只记日志，不影响过期收口本身。
  try {
    const gateway = getRuntimeCoreApi()?.chatManager?.getSessionGateway?.();
    if (gateway) {
      const stored = await gateway.getSession(item.sessionId);
      if (stored) {
        // 2026-11-21（产品决策）：持久化「最近一次审批已过期（未执行）」标记 ——
        // 状态本身收敛为 `active` 后，前端无从区分"正常可继续"与"上次卡过期没执行"。
        // CS02：用持久化时间戳，不靠任何文案/字符串匹配。用户重新发言时清除。
        // 幂等：同一张卡重复过期（含启动对账重入）不再落盘。
        const meta = (stored.metadata ?? {}) as {
          approvalExpiredAt?: number;
          approvalExpiredInboxId?: string;
        };
        stored.metadata = meta as typeof stored.metadata;
        const alreadyMarked = meta.approvalExpiredInboxId === item.id;
        const needsStatus = stored.status === SessionStatus.REQUIRES_ACTION;
        if (!alreadyMarked || needsStatus) {
          meta.approvalExpiredAt = Date.now();
          meta.approvalExpiredInboxId = item.id;
          if (needsStatus) {
            stored.status = SessionStatus.ACTIVE;
            // 2026-12-15（P0-6）：事件日志与持久化同源 —— 若 app 侧状态机未触发迁移
            // （端口未装配/替身），显式落 sessionState requires_action → idle 审计。
            if (!sessionStateTransitioned) {
              emitStateTransitionAudit(item.sessionId, {
                machine: 'sessionState',
                from: 'requires_action',
                to: 'idle',
                reason: 'approval_expired',
                subjectId: item.id,
              });
            }
          }
          // 维护类写入：只登记"上次审批已过期"，不刷新会话的最近活动时间
          await gateway.updateSession(stored, { touch: false });
          // 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：会话可能因崩溃恢复停在
          // `paused`，此时本函数只登记过期标记、**不改状态**（是否续跑需用户决定）⇒
          // 日志必须如实说明，不能一律写"已收回 active"。
          logger.info(
            needsStatus
              ? '审批过期：会话状态已收回 active 并登记过期标记'
              : '审批过期：会话状态非待审批，仅登记过期标记',
            {
              sessionId: item.sessionId,
              inboxId: item.id,
              status: stored.status,
            }
          );
        }
      }
    }
  } catch (err) {
    await handleError(err, {
      module: 'runtime:inboxApproval',
      action: 'convergeStoredSessionState',
    });
  }

  const { broadcastEvent } =
    await import('@openliri/infra/utils/eventBroadcast');
  broadcastEvent('session:approval_expired', {
    id: item.sessionId,
    sessionId: item.sessionId,
    inboxId: item.id,
    ...(toolCallId ? { toolCallId } : {}),
  });
}

/**
 * 启动期一次性对账（2026-11-21 真机复验）：
 * 持久化状态仍为 `requires_action`、但该会话**已无 pending 审批卡** ⇒ 收回 `active`。
 *
 * 覆盖的是**历史遗留**：过期收敛逻辑上线前就过期的卡不会再触发 `onInboxItemsExpired`，
 * 会话徽标便永久停在「待审批」（真机实测 7 个）。运行期新过期仍走上方逐条收敛。
 *
 * 判定只依赖两个事实（卡是否还可回复 / 状态是否待审批），不猜原因；已 `active` 的跳过（幂等）。
 * @returns 实际收回的会话数
 */
export async function reconcileStuckApprovalSessions(): Promise<number> {
  const gateway = getRuntimeCoreApi()?.chatManager?.getSessionGateway?.();
  if (!gateway?.listSessions) return 0;

  const sessions = await gateway.listSessions();
  let converged = 0;
  for (const session of sessions) {
    if (session.status !== SessionStatus.REQUIRES_ACTION || !session.id) {
      continue;
    }
    const pending = await inboxManager.list({
      sessionId: session.id,
      status: INBOX_STATUS_PENDING,
      limit: 1,
    });
    if (pending.total > 0) continue;
    try {
      session.status = SessionStatus.ACTIVE;
      // 启动对账属维护类写入：不得把历史会话的 updatedAt 改成"现在"
      await gateway.updateSession(session, { touch: false });
      converged += 1;
    } catch (err) {
      await handleError(err, {
        module: 'runtime:inboxApproval',
        action: 'reconcileStuckApprovalSession',
      });
    }
  }
  if (converged > 0) {
    logger.info('启动对账：历史遗留「待审批」会话已收回 active', { converged });
  }
  return converged;
}

/**
 * PDCA 审批恢复（原 `inbox-handlers` 内联逻辑，随解析实现一并下沉）
 *
 * - 批准 ⇒ `resumeAfterApproval(sessionId)` 让计划继续推进；
 * - 拒绝 ⇒ 仅记录（任务停在待处理，由用户决定下一步）；
 * - 失败**不阻塞** Inbox 回复。
 */
async function resumePdcaIfApplicable(
  item: InboxItem,
  reply: string,
  selectedOption?: string
): Promise<void> {
  if (!item.metadata) return;
  // PR-5（2026-10-23）：两类 PDCA 审批都走本恢复：
  // - 计划审批（`source='pdca'`，`metadata.taskId`）；
  // - **步骤级工具审批**（`source='permission'`，`metadata.pdcaTaskId`，由 LRO 提交）。
  const taskId =
    item.source === 'pdca'
      ? (item.metadata.taskId as string | undefined)
      : typeof item.metadata.pdcaTaskId === 'string'
        ? item.metadata.pdcaTaskId
        : undefined;
  const sessionId = item.sessionId;
  if (!taskId || !sessionId) return;

  // P0（2026-11-24）：阶段审批卡（父链）走 app 侧 `StageOrchestrator`；不能按 LRO 续跑。
  if (item.metadata?.approvalKind === 'stage') {
    if (!stageApprovalHandler) {
      logger.warn('阶段审批已落定但未注册阶段链处理器（无法续跑）', {
        taskId,
        inboxId: item.id,
      });
      return;
    }
    await stageApprovalHandler({
      taskId,
      sessionId,
      approved: isApprovalReply(reply, selectedOption),
    });
    return;
  }

  try {
    // 2026-11-07 真机：此前把方法**取出后再调用**（`const getTaskOpsPort = coreApi?.getTaskOpsPort;
    // getTaskOpsPort()`）⇒ `this` 丢失 ⇒ `TypeError: undefined is not an object
    // (evaluating 'this.domainSnapshotOps')` ⇒ 批准 PDCA 步骤后**续跑从未发生**（任务停在挂起）。
    // 现保留接收者调用（`coreApi.getTaskOpsPort()`）。
    const coreApi = getRuntimeCoreApi();
    if (!coreApi) return;
    const port = await coreApi.getTaskOpsPort?.();
    if (!port) return;
    const orchestrator = await port.getOrCreatePdcaOrchestrator(taskId);
    if (!orchestrator) return;
    // 批准类回复（本次 / 本会话 / 始终允许）都应续跑；拒绝只记录
    if (isApprovalReply(reply, selectedOption)) {
      // 2026-11-08（真机 `pdca_mw6m1mg8`）：**先解除该命令的「不可执行」台账结论**。
      // LRO-13 的阻塞台账在 `security_analyzer_ask` 时就已入账；只写放行缓存不清台账
      // ⇒ 续跑第一步仍被 `[BLOCKED_REPLAY]` 短路（实测批准后 step_1 连续 3 轮被短路、
      // 任务最终 failed）。批准的是这条命令本身 ⇒ 按命令文本移除对应条目。
      const approvedCommand = item.metadata?.command;
      if (typeof approvedCommand === 'string' && approvedCommand.trim()) {
        try {
          orchestrator.clearBlockedCommand?.(approvedCommand);
        } catch (clearErr) {
          logger.warn('审批通过后解除阻塞台账失败（续跑可能仍短路）', {
            taskId,
            error: String(clearErr),
          });
        }
      }
      // 2026-11-07：同一步骤的其余旧卡已无意义（续跑后统一清理，防重复续跑/堆积）
      void expireSiblingStepCards(item);
      schedulePdcaResume(orchestrator, sessionId, taskId);
    } else {
      // 2026-11-07（真机）：拒绝后既无续跑入口、也无 abort 入口 ⇒ 任务永久停在挂起，
      // 且 `findExistingTask` 把该会话的幂等键锁死（同会话新任务永远返回旧 taskId，
      // 真机 `pdca_mw6bpgs5`：deny 后 start 返回 `existing: true` 而任务永不推进）。
      // 拒绝即终止：写 abort 终态释放会话幂等键，用户可重新发起任务。
      logger.info('PDCA rejected via Inbox, aborting task', { taskId });
      void orchestrator.abort?.().catch((abortErr) => {
        logger.warn('PDCA abort after Inbox rejection failed', {
          taskId,
          error: String(abortErr),
        });
      });
    }
  } catch (pdcaErr) {
    logger.warn('PDCA resume after Inbox approval failed', {
      taskId,
      error: String(pdcaErr),
    });
  }
}

/**
 * P0-3（2026-11-05，`dev_docs/20261105/运行时问题清单`）：审批续跑的**在飞串行化**。
 *
 * 实证（旧 daemon 日志）：`13:20:50` 审批已批准 → `13:21:19` 原回合仍在写文件
 * （`reactToolLoop:file_write_loop_detected`）→ `13:21:20` 记录
 * 「审批后自动续跑失败」/ `SimpleMutex: acquire timeout after 30000ms`。
 * 原因是 `resumeStream` 直接 `mutex.acquire()`，与会话级互斥正面相撞：
 * 等满 30s 后只留一条 warn，用户侧表现为「批了但没继续」。
 *
 * 处置：起续跑流前先**等原回合结束**（有界轮询 `isSessionStreaming`）；超过上界则
 * 明确延后并记录原因（放行缓存已写入，后续回合/前端兜底可继续），
 * 不再把互斥超时伪装成「续跑失败」。
 *
 * 上界取 120s（≈4× 会话互斥的 30s）：实测事故里原回合在批准后约 29s 才结束，
 * 若与互斥同额（30s）仍会踩线；120s 覆盖常见长回合，超界则如实延后而非空等。
 *
 * 等待会话流结束（返回是否已空闲）；`isStreaming` 与 `now` 均可注入，便于回归。
 */
export async function waitForSessionIdle(
  isStreaming: (sessionId: string) => boolean,
  sessionId: string,
  waitMs: number = APPROVAL_RESUME_IDLE_WAIT_MS,
  now: () => number = Date.now
): Promise<boolean> {
  const deadline = now() + waitMs;
  while (isStreaming(sessionId)) {
    if (now() >= deadline) return false;
    await new Promise((resolve) =>
      setTimeout(resolve, APPROVAL_RESUME_IDLE_POLL_MS)
    );
  }
  return true;
}

/**
 * 批准后后端直接触发会话续跑（复用 checkpoint/resume 机制）
 *
 * 不依赖前端发消息触发 LLM 自发重发：`resumeStream` 会重放 pendingApproval 工具
 *（此时放行缓存已写入，直接执行），并继续 LLM 循环直至完成。
 * fire-and-forget：无可恢复检查点或恢复失败时静默返回，由前端 sendMessage 兜底。
 *
 * N-17（2026-11-07 真机）：同一会话**在飞合并**，实现见 `./resumeCoalescer`。
 */
// P0-4 / B16（2026-12-15）：审批—回合—调用绑定（随一次续跑传递，合并器按会话消费）
function triggerResumeWithBinding(
  sessionId: string,
  binding?: ApprovalResumeBinding
): Promise<void> {
  if (binding) enqueueResumeBinding(sessionId, binding);
  return triggerResumeAfterApproval(sessionId);
}

function triggerResumeWithBindings(
  sessionId: string,
  bindings: readonly ApprovalResumeBinding[]
): Promise<void> {
  for (const binding of bindings) enqueueResumeBinding(sessionId, binding);
  return triggerResumeAfterApproval(sessionId);
}

const triggerResumeAfterApproval = createResumeCoalescer((sid) =>
  runResumeOnce(sid)
);

/**
 * 默认 SSE 广播实现（动态取 app 层广播器 —— service 不得静态依赖 app，R00-001）。
 */
async function defaultResumeBroadcast(
  event: string,
  data?: Record<string, unknown>
): Promise<void> {
  const { broadcastEvent } =
    await import('@openliri/infra/utils/eventBroadcast');
  await broadcastEvent(event, data);
}

/**
 * 广播「审批触发的续跑**已启动**」（SSE `session:resumed`）。
 *
 * 2026-11-24（会话 `session_mwurduuh1b0b38db30`）：批准后后端自动续跑时，**客户端没有
 * SSE 连接**（批准前那条 chatStream 已在 `awaiting_approval` 收尾）⇒ 前端浮动栏无从得知
 * "会话又开始运行"，整段续跑（实测 62s）期间状态条消失。启动即广播；此时
 * `resumeStream` 已注册 abortController，`GET /v1/sessions/:id/streaming` 必为 true。
 *
 * 与 `session:continued`（**完成**后广播）配对：本条只表达"开始"，不刷新消息。
 * 导出便于单测注入 `broadcast`；广播失败只留痕，不影响续跑本身。
 */
export async function broadcastResumeStarted(
  sessionId: string,
  broadcast: (
    event: string,
    data?: Record<string, unknown>
  ) => void | Promise<void> = defaultResumeBroadcast
): Promise<void> {
  try {
    await broadcast('session:resumed', {
      id: sessionId,
      sessionId,
      reason: 'approval_resume',
    });
  } catch (e) {
    logger.warn('续跑启动 SSE 广播失败', {
      sessionId,
      error: (e as Error)?.message ?? String(e),
    });
  }
}

/** 单轮续跑（原有实现；合并由 `resumeCoalescer` 负责） */
async function runResumeOnce(sessionId: string): Promise<void> {
  let resumed = false;
  // 2026-12-21：从触发续跑起即登记，覆盖 waitForSessionIdle / resumeStream 入口前的窗口
  markApprovalResumePending(sessionId);
  try {
    const chatManager = getRuntimeCoreApi()?.chatManager;
    if (!chatManager || typeof chatManager.resumeStream !== 'function') {
      // SESS-19：不可用早退同样丢弃绑定，避免残留到后续无绑定续跑
      clearResumeBindings(sessionId);
      logger.warn('审批后自动续跑跳过：ChatManager 不可用', { sessionId });
      return;
    }

    // P0-3 在飞守卫：原回合仍在运行时先等它结束，避免与会话互斥正面相撞。
    const idle = await waitForSessionIdle(
      (sid) => chatManager.isSessionStreaming?.(sid) ?? false,
      sessionId
    );
    if (!idle) {
      // SESS-19（2026-12-20）：等待空闲超时 ⇒ 丢弃本次审批绑定。此前保留会被后续
      // 无绑定续跑误用（工具调用/回合对不上 ⇒ binding_mismatch 中止）。
      clearResumeBindings(sessionId);
      logger.info('审批后自动续跑延后：原回合仍在运行（放行缓存已生效）', {
        sessionId,
        waitedMs: APPROVAL_RESUME_IDLE_WAIT_MS,
      });
      return;
    }

    // checkpointId 由 resumeStream 内部取最新自动检查点（参数仅兼容保留）
    // P0-4 / B16：消费本次审批携带的绑定
    const resumeBinding = takeResumeBinding(sessionId);
    const gen = resumeBinding
      ? chatManager.resumeStream(sessionId, '', resumeBinding)
      : chatManager.resumeStream(sessionId, '');
    let resumeAnnounced = false;
    for await (const _chunk of gen) {
      if (!resumed) {
        resumed = true;
        logger.info('审批后自动续跑已启动', { sessionId });
      }
      // 用 `isSessionStreaming` 确认"controller 已注册"再广播：`resumeStream` 在首个
      // yield 之前完成注册；唯一的注册前 yield 是「无可用检查点」早退（controller 未建，
      // 此处查得 false）⇒ 不会把失败早退谎报成"已启动"（CS06）。
      if (
        !resumeAnnounced &&
        (chatManager.isSessionStreaming?.(sessionId) ?? false)
      ) {
        resumeAnnounced = true;
        await broadcastResumeStarted(sessionId);
      }
    }
    logger.info('审批后自动续跑完成', { sessionId, resumed });
  } finally {
    clearApprovalResumePending(sessionId);
    // U-06-4（2026-10-19）：续跑结束（成功/异常）广播 `session:continued`，
    // 前端据此刷新当前会话 —— 取代原先「固定 sleep 3s + 全量 getMessages」的时序猜测。
    try {
      const { broadcastEvent } =
        await import('@openliri/infra/utils/eventBroadcast');
      await broadcastEvent('session:continued', { id: sessionId, ok: resumed });
    } catch (e) {
      logger.warn('审批后续跑 SSE 广播失败', {
        sessionId,
        error: (e as Error)?.message ?? String(e),
      });
    }
  }
}

/**
 * F2：从会话元数据取「本次审批所属的工作区根」，供**按工作区暂停**判定写入点。
 *
 * 来源与 B1「允许本会话访问 `<root>`」追加的字段同源（`metadata.workspaceRoots`），
 * 并以 `metadata.workspacePath`（会话绑定的文件夹）兜底。
 *
 * 如实边界：读不到（无 provider / 无会话 / 读取失败）⇒ `undefined` —— 调用方退化为
 * **只按全局/会话级**判定，与判定口"无上下文只按 global"同一口径，不阻断审批写入。
 */
export async function readSessionWorkspaceRoots(
  sessionId?: string
): Promise<string[] | undefined> {
  if (!sessionId) return undefined;
  try {
    const chatManager = getRuntimeCoreApi()?.chatManager;
    if (!chatManager) return undefined;
    const session =
      (await chatManager.loadSession?.(sessionId)) ??
      (await chatManager.getSessionGateway?.()?.getSession(sessionId));
    const metadata = (session?.metadata ?? {}) as Record<string, unknown>;
    const roots = Array.isArray(metadata['workspaceRoots'])
      ? metadata['workspaceRoots'].filter(
          (value): value is string =>
            typeof value === 'string' && value.trim().length > 0
        )
      : [];
    const boundPath =
      typeof metadata['workspacePath'] === 'string' &&
      metadata['workspacePath'].trim().length > 0
        ? [metadata['workspacePath']]
        : [];
    const all = [...roots, ...boundPath];
    return all.length > 0 ? all : undefined;
  } catch (error) {
    logger.warn('读取会话工作区根失败（暂停判定退化为只按全局/会话）', {
      sessionId,
      error: String(error),
    });
    return undefined;
  }
}

/**
 * R3/F2：暂停持久化放行时跳过写入（全局 / 本会话 / **本工作区**任一命中）。
 *
 * 注意只跳过"新增规则"：已存在的审批规则由判定读取口过滤，
 * 列表里仍可见、可逐条撤销（不做破坏性删除）。
 */
async function shouldSkipApprovalRuleWrite(
  sessionId?: string
): Promise<boolean> {
  // 全局 / 会话级命中时无需读会话元数据（省一次 IO）；否则再按工作区根判定
  if (!isApprovalPauseActiveFor({ sessionId })) {
    const workspaceRoots = await readSessionWorkspaceRoots(sessionId);
    if (!workspaceRoots) return false;
    if (!isApprovalPauseActiveFor({ sessionId, workspaceRoots })) return false;
  }
  logger.info('「暂停持久化放行」已生效，跳过审批规则写入', { sessionId });
  return true;
}

/**
 * PR-2：「始终允许」—— 持久化「工具 + 参数指纹」allow 规则。
 *
 * 只写 `metadata.approvalFingerprintHash`（提交审批时算好的摘要），**不落明文参数**；
 * 匹配由 `isRuleMatch` 的 `inputFingerprint` 分支按摘要等值完成（键序/空白无关）。
 * 缺失摘要 ⇒ 跳过并告警（不降级为工具级全放行 —— 那会放大授权范围）。
 */
async function persistFingerprintRule(current: {
  metadata?: Record<string, unknown>;
  sessionId?: string;
}): Promise<void> {
  if (await shouldSkipApprovalRuleWrite(current.sessionId)) return;
  const target = parseFingerprintAllowTarget(current.metadata);
  if (!target) {
    logger.warn('「始终允许」持久化跳过：缺少工具名或参数指纹', {
      sessionId: current.sessionId,
      hasToolName: !!current.metadata?.toolName,
      hasFingerprint: !!current.metadata?.approvalFingerprintHash,
    });
    return;
  }
  const { toolName, inputFingerprint } = target;

  const { PermissionManager } =
    await import('@openliri/infra/permission/PermissionManager');
  // LRO-07（2026-10-26）：落盘来源标注为规则库（此前默认 userSettings ⇒ deny 文案指错地方）
  const { createPermissionRule, PermissionBehavior, PermissionRuleSource } =
    await import('@openliri/infra/permission/types/PermissionRule');

  const ruleManager = PermissionManager.getInstance().getRuleManager();
  ruleManager.addRule(
    createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName,
      inputFingerprint,
      source: PermissionRuleSource.RULE_STORE,
      // R3：来源侧 + 审批时间 + 放行缓存键（撤销时精确清缓存）
      origin: 'approval',
      approvedAt: new Date(),
      ...(typeof current.metadata?.commandHash === 'string'
        ? { approvalCommandHash: current.metadata.commandHash }
        : {}),
    })
  );
  logger.info('「始终允许」规则已持久化（工具 + 参数指纹）', {
    toolName,
    inputFingerprint,
    preview: current.metadata?.approvalFingerprintPreview,
    sessionId: current.sessionId,
  });
}

/**
 * 白名单写入的**落点解析**（纯函数，2026-11-25）。
 *
 * 反例（真机）：`file_write` 卡回 `allowlist_command`，该卡没有 `metadata.command`
 * ⇒ 旧实现把 `contentPattern` 置空，落成**无条件整工具 allow**（授权范围被放大）。
 * 规则：命令级档位必须有命令文本；缺失时若有参数指纹 ⇒ 降级为指纹；都没有 ⇒ 跳过（fail-closed）。
 */
export type AllowlistWriteTarget =
  | { kind: 'tool'; toolName: string }
  | { kind: 'command'; toolName: string; contentPattern: string }
  | { kind: 'fingerprint'; toolName: string; inputFingerprint: string }
  | {
      kind: 'skip';
      reason: 'missing_tool_name' | 'missing_command_and_fingerprint';
    };

export function resolveAllowlistWriteTarget(
  metadata: Record<string, unknown> | undefined,
  commandLevel: boolean
): AllowlistWriteTarget {
  const toolName =
    typeof metadata?.toolName === 'string' ? metadata.toolName.trim() : '';
  if (!toolName) return { kind: 'skip', reason: 'missing_tool_name' };
  // 工具级白名单（`allowlist_tool`）是用户显式选择 ⇒ 保持原语义
  if (!commandLevel) return { kind: 'tool', toolName };
  const command =
    typeof metadata?.command === 'string' ? metadata.command.trim() : '';
  if (command) {
    return {
      kind: 'command',
      toolName,
      contentPattern: buildCommandContentPattern(command),
    };
  }
  const inputFingerprint =
    typeof metadata?.approvalFingerprintHash === 'string'
      ? metadata.approvalFingerprintHash
      : '';
  if (inputFingerprint) {
    return { kind: 'fingerprint', toolName, inputFingerprint };
  }
  return { kind: 'skip', reason: 'missing_command_and_fingerprint' };
}

/**
 * P2-4: 持久化白名单规则到 tool_rules.json（behavior: allow）
 * - 工具级（commandLevel=false）：`{behavior: allow, toolName}` → 该工具整体免审批
 * - 命令前缀级（commandLevel=true）：`{behavior: allow, toolName, contentPattern}` → 仅匹配命令免审批
 *
 * 2026-11-25：命令级缺命令文本时**不得**降级为工具级（见 `resolveAllowlistWriteTarget`）。
 */
async function persistAllowlistRule(
  current: { metadata?: Record<string, unknown>; sessionId?: string },
  commandLevel: boolean
): Promise<void> {
  if (await shouldSkipApprovalRuleWrite(current.sessionId)) return;
  const target = resolveAllowlistWriteTarget(current.metadata, commandLevel);
  if (target.kind === 'skip') {
    logger.warn('白名单持久化跳过（不写整工具放行）', {
      reason: target.reason,
      commandLevel,
      sessionId: current.sessionId,
    });
    return;
  }
  if (target.kind === 'fingerprint') {
    logger.warn(
      '命令级白名单缺少命令文本，改按参数指纹放行（不写整工具放行）',
      {
        toolName: target.toolName,
        sessionId: current.sessionId,
      }
    );
    await persistFingerprintRule(current);
    return;
  }
  const { toolName } = target;
  const contentPattern =
    target.kind === 'command' ? target.contentPattern : undefined;

  // 2026-11-25：**危险命令头不得落「前缀」allow**（与 `/v1/permissions/rules` 的
  // `checkAllowGuards` 同一判据）。审批路径此前直接 `ruleManager.addRule`，绕过了该护栏：
  // `git push origin main` 会生成 `^git push.*` ⇒ `--force / --mirror` 全部免审批。
  // 只拦前缀形态（`^head.*`）：解释器/壳内建的精确规则（`^python -c "…"$`）不会放大，保持原行为。
  if (contentPattern?.endsWith('.*')) {
    const dangerous = findDangerousCommandHead(contentPattern);
    if (dangerous) {
      logger.warn(
        '审批生成的命令级规则命中危险命令头，跳过持久化（仅本次放行生效）',
        {
          toolName,
          dangerous,
          contentPattern,
          sessionId: current.sessionId,
        }
      );
      return;
    }
  }

  const { PermissionManager } =
    await import('@openliri/infra/permission/PermissionManager');
  // LRO-07（2026-10-26）：落盘来源标注为规则库（此前默认 userSettings ⇒ deny 文案指错地方）
  const { createPermissionRule, PermissionBehavior, PermissionRuleSource } =
    await import('@openliri/infra/permission/types/PermissionRule');

  const ruleManager = PermissionManager.getInstance().getRuleManager();
  ruleManager.addRule(
    createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName,
      contentPattern,
      source: PermissionRuleSource.RULE_STORE,
      // R3：白名单放行同样属审批生成（只读、可撤销；不计入用户 allow 预算）
      origin: 'approval',
      approvedAt: new Date(),
      ...(typeof current.metadata?.commandHash === 'string'
        ? { approvalCommandHash: current.metadata.commandHash }
        : {}),
    })
  );
  logger.info('白名单规则已持久化', {
    toolName,
    commandLevel,
    contentPattern,
    sessionId: current.sessionId,
  });
}

/**
 * P1-6（2026-12-05）：解析「本工作区永久信任」要写入的作用域根。
 *
 * 优先级：会话**生效 cwd**（与工具执行同源）→ 会话工作区根 → `process.cwd()` 兜底。
 * 修复前恒用 `process.cwd()` ⇒ 编译版把安装目录写成信任根，匹配用的会话根永远不命中。
 */
export function resolveWorkspaceTrustRoot(input: {
  effectiveCwd?: string;
  workspaceRoots?: readonly string[];
}): string {
  const primary = input.effectiveCwd?.trim();
  if (primary) return primary;
  const root = input.workspaceRoots?.find((r) => r.trim().length > 0)?.trim();
  return root || process.cwd();
}

/**
 * G3（2026-11-14）：持久化「本工作区永久信任」规则 —— **精确命令**（`^…$`）+ 工作区根。
 *
 * 与 `allowlist_command`（前 2 token 前缀、全局）的差异：
 * - 只放行**完全相同的命令文本**（多一个参数就不命中）；
 * - 只在写入时的工作区根下生效（换目录不命中）；
 * - 危险命令仍受硬拦截层与 `BASH_APPROVAL_STRICT` 的既有约束（本档只影响"是否重复弹 ask"）。
 */
async function persistWorkspaceCommandRule(current: {
  metadata?: Record<string, unknown>;
  sessionId?: string;
}): Promise<void> {
  if (await shouldSkipApprovalRuleWrite(current.sessionId)) return;
  const toolName = current.metadata?.toolName as string | undefined;
  const command =
    typeof current.metadata?.command === 'string'
      ? (current.metadata.command as string).trim()
      : '';
  if (!toolName || !command) {
    logger.warn('「本工作区永久信任」持久化跳过：缺少 toolName 或 command', {
      sessionId: current.sessionId,
    });
    return;
  }
  // P1-6：作用域根 = 会话实际 cwd（读不到才退化为 metadata 根 / 进程 cwd）
  const info = current.sessionId
    ? await getRuntimeCoreApi()?.getSessionWorkspaceInfo?.(current.sessionId)
    : undefined;
  const metadataRoots = info?.roots?.length
    ? info.roots
    : await readSessionWorkspaceRoots(current.sessionId);
  const workspaceRoot = resolveWorkspaceTrustRoot({
    effectiveCwd: info?.effectiveCwd,
    workspaceRoots: metadataRoots,
  });
  const { PermissionManager } =
    await import('@openliri/infra/permission/PermissionManager');
  const { createPermissionRule, PermissionBehavior, PermissionRuleSource } =
    await import('@openliri/infra/permission/types/PermissionRule');

  const ruleManager = PermissionManager.getInstance().getRuleManager();
  ruleManager.addRule(
    createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName,
      contentPattern: `^${escapeRegExp(command)}$`,
      workspaceRoot,
      source: PermissionRuleSource.RULE_STORE,
      // R3：来源侧 + 审批时间（撤销时同时清会话放行缓存）
      origin: 'approval',
      approvedAt: new Date(),
      ...(typeof current.metadata?.commandHash === 'string'
        ? { approvalCommandHash: current.metadata.commandHash }
        : {}),
    })
  );
  logger.info('「本工作区永久信任」规则已持久化', {
    toolName,
    workspaceRoot,
    sessionId: current.sessionId,
  });
}
