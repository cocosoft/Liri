/**
 * approvalAuditSink — 审批四段事件的**落盘出口**（P5-1，2026-10-28）
 *
 * 为什么单独一个文件：`permission`（infra）不能静态依赖 `chat`（service，R00-001 上行依赖）。
 * 故由入口（`entrypoints/init.ts`）把本模块的 sink 注入给
 * `@openliri/infra/permission/approvalAudit`（与 2026-09-30 D-126 的 `PermissionRuntimeDeps`
 * 同一手法）。
 *
 * 落盘口径：写**会话事件日志**（`appendStreamEvent`，`seq: 0` ⇒ 由存储层原子分配），
 * 与 `session/title` / `agent/recovery` 同一条通道、同为 log-only（不进消息 surface）。
 *
 * 串行化：同一会话的四段必须**按序**落盘，故按 `sessionId` 串一条 Promise 链
 * （`appendStreamEvent` 内部虽有 mutex，但两次并发调用的先后由调用顺序决定，
 * 不保证与 emit 顺序一致）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import type {
  ApprovalAuditEvent,
  ApprovalAuditSink,
} from '@openliri/infra/permission';
import { getRuntimeCoreApi } from './coreApiProvider.js';
import {
  appendApprovalAuditLine,
  buildApprovalAuditLine,
} from './approvalAuditFileSink.js';

const logger = getLogger('runtime:approvalAuditSink');

/** 每会话一条串行链（值 = 链尾 Promise；失败已就地吞掉，不会污染后续） */
const sessionQueues = new Map<string, Promise<void>>();

/** 审批段事件 → 会话事件（payload 逐字段镜像 `eventPayloads.ts` 的 `approval/*`） */
export function toSessionEvent(
  sessionId: string,
  event: ApprovalAuditEvent
): LiriEvent {
  const base = {
    seq: 0,
    time: Date.now(),
    sessionId,
    schemaVersion: 1 as const,
  };
  switch (event.stage) {
    case 'requested':
      return {
        ...base,
        type: 'approval/requested',
        data: {
          approvalId: event.approvalId,
          toolName: event.toolName,
          risk: event.risk,
          ...(event.inputPreview !== undefined
            ? { inputPreview: event.inputPreview }
            : {}),
          ...(event.executionId !== undefined
            ? { executionId: event.executionId }
            : {}),
        },
      };
    case 'presented':
      return {
        ...base,
        type: 'approval/presented',
        data: {
          approvalId: event.approvalId,
          toolName: event.toolName,
          risk: event.risk,
          options: event.options,
          ...(event.fingerprintHash !== undefined
            ? { fingerprintHash: event.fingerprintHash }
            : {}),
          ...(event.inboxItemId !== undefined
            ? { inboxItemId: event.inboxItemId }
            : {}),
        },
      };
    case 'decided':
      return {
        ...base,
        type: 'approval/decided',
        data: {
          approvalId: event.approvalId,
          decision: event.decision,
          by: event.by,
          ...(event.reply !== undefined ? { reply: event.reply } : {}),
        },
      };
    case 'recorded':
      return {
        ...base,
        type: 'approval/recorded',
        data: {
          approvalId: event.approvalId,
          decision: event.decision,
          ...(event.commandHash !== undefined
            ? { commandHash: event.commandHash }
            : {}),
          scopeKind: event.scopeKind,
        },
      };
  }
}

/** 权限自动放行审计输入（入口 `auditAutoAllow` 透传；与 `security-audit.log` 同源） */
export interface PermissionAutoAllowedAuditEvent {
  toolName: string;
  risk: string;
  rule: 'approval:auto' | 'approval:sandbox' | 'approval:eval-domain';
  detail?: string;
}

/** 权限自动放行 → 会话事件（log-only；不落明文参数） */
export function toPermissionAutoAllowedSessionEvent(
  sessionId: string,
  event: PermissionAutoAllowedAuditEvent
): LiriEvent {
  return {
    seq: 0,
    time: Date.now(),
    sessionId,
    schemaVersion: 1,
    type: 'permission/auto_allowed',
    data: {
      toolName: event.toolName,
      risk: event.risk,
      rule: event.rule,
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
    },
  };
}

async function appendEvent(
  sessionId: string,
  event: LiriEvent,
  onRejected: (reason: unknown) => void
): Promise<void> {
  const chatManager = getRuntimeCoreApi()?.chatManager;
  if (!chatManager || typeof chatManager.appendStreamEvent !== 'function') {
    return;
  }
  const result = await chatManager.appendStreamEvent(sessionId, event);
  if (!result?.ok) {
    onRejected(result?.reason);
  }
}

/** 按会话串行入队（不抛错；失败只留痕） */
function enqueueTask(
  sessionId: string,
  task: () => Promise<void>,
  onError: (error: unknown) => void
): void {
  const prev = sessionQueues.get(sessionId) ?? Promise.resolve();
  const next = prev
    .then(task)
    .catch(onError)
    .finally(() => {
      // 链尾回收：避免会话结束后 Map 持有已 settled 的 Promise
      if (sessionQueues.get(sessionId) === next) {
        sessionQueues.delete(sessionId);
      }
    });
  sessionQueues.set(sessionId, next);
}

/** 按会话串行入队（审批四段事件） */
function enqueue(sessionId: string, event: ApprovalAuditEvent): void {
  enqueueTask(
    sessionId,
    () =>
      appendEvent(sessionId, toSessionEvent(sessionId, event), (reason) => {
        logger.warn('审批四段事件落盘被拒（不影响审批主流程）', {
          sessionId,
          stage: event.stage,
          approvalId: event.approvalId,
          reason,
        });
      }),
    (e) => {
      logger.warn('审批四段事件写入异常（不影响审批主流程）', {
        sessionId,
        stage: event.stage,
        approvalId: event.approvalId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  );
}

/**
 * 记录 `approval:auto` 自动放行到会话事件流（P0 L52，2026-12-20）。
 *
 * 由入口 `auditAutoAllow` 在 `rule === 'approval:auto'` 时调用；写失败只告警
 * （观测面不得影响放行主流程，与审批四段 sink 同口径）。
 */
export function emitPermissionAutoAllowed(
  sessionId: string,
  event: PermissionAutoAllowedAuditEvent
): void {
  if (!sessionId) return;
  enqueueTask(
    sessionId,
    () =>
      appendEvent(
        sessionId,
        toPermissionAutoAllowedSessionEvent(sessionId, event),
        (reason) => {
          logger.warn('权限自动放行事件落盘被拒（不影响放行主流程）', {
            sessionId,
            toolName: event.toolName,
            rule: event.rule,
            reason,
          });
        }
      ),
    (e) => {
      logger.warn('权限自动放行事件写入异常（不影响放行主流程）', {
        sessionId,
        toolName: event.toolName,
        rule: event.rule,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  );
}

/**
 * 文件落盘队列（G4 围栏 M0-④，2026-11-12）。
 *
 * 单文件 append-only ⇒ 用**进程级**串行链（不是按会话）：避免并发写让四段在文件里乱序。
 * 失败只告警（观测面不得影响审批主流程）。
 */
let fileQueue: Promise<void> = Promise.resolve();

function enqueueFileWrite(sessionId: string, event: ApprovalAuditEvent): void {
  const line = buildApprovalAuditLine(sessionId, event);
  fileQueue = fileQueue
    .then(() => appendApprovalAuditLine(line))
    .catch((e) => {
      logger.warn('审批四段事件文件落盘失败（不影响审批主流程）', {
        sessionId,
        stage: event.stage,
        approvalId: event.approvalId,
        error: e instanceof Error ? e.message : String(e),
      });
    });
}

/**
 * 安装 sink（幂等；入口启动时调用一次）。
 *
 * 返回 Promise 仅为与入口其余异步注入保持一致的调用形态（内部装配本身是同步的）。
 */
export async function installApprovalAuditSink(): Promise<void> {
  const { setApprovalAuditSink } = await import('@openliri/infra/permission');
  const sink: ApprovalAuditSink = (sessionId, event) => {
    enqueue(sessionId, event);
    // M0-④：同一事件再落一份 JSONL 文件（跨进程可读）；开关关闭时 sink 根本不会被调用
    enqueueFileWrite(sessionId, event);
  };
  setApprovalAuditSink(sink);
}
