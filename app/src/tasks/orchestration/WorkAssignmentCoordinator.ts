// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * WorkAssignmentCoordinator — 工作项派工所有权协调器（O1-2 / EC-5 C5）
 *
 * 复用既有 `ticket_assignments` 存储 + 最小 `WorkerSlotManager`，实现：
 * - **唯一 active Assignment**：同一 workItem 同一时刻只允许一个 pending/running 派工
 *   （`claimActiveTicketAssignment` 串行化检查+写入）；
 * - **幂等派工**：同 `idempotencyKey` 重复触发返回既有 Assignment，不重复启动；
 * - **worker slot / 人类优先**：启动前预留槽位；常规占满时人类唤醒可用额外 1 槽；
 *   无槽位时派工保持 pending 并排队，release 后按 human→FIFO 唤醒；
 * - **workspace + 重启恢复**：派工记录持久化 `workspacePath`；重启恢复把遗留 running 收尾为
 *   ended/dropped 并附 recovery note（提示先检查 workspace/git/外部状态再继续）；遗留 pending
 *   先交给按 executor 注册的恢复器（或调用方注入的 `resumePending`），被接管则保持 pending
 *   由恢复器执行/结算；未接管才收尾为 ended/blocked 并保留记录，避免陈旧 active 永久阻塞重试。
 */

import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  ASSIGNMENT_REPORT_BLOCKED,
  ASSIGNMENT_STATE_ENDED,
  ASSIGNMENT_STATE_PENDING,
  ASSIGNMENT_STATE_RUNNING,
  claimActiveTicketAssignment,
  getTicketAssignment,
  updateTicketAssignment,
  recoverOrphanRunningAssignments,
  type TicketAssignmentRecord,
} from '../ticketAssignmentStore';
import {
  recoverOrphanPendingAssignments,
  type PendingAssignmentResumer,
} from '../ticketAssignmentRecovery';
import {
  WorkerSlotManager,
  type WorkerSlotConfig,
  type WorkerSlotLease,
} from './WorkerSlotManager';

export interface BeginWorkAssignmentInput {
  workItemId: string;
  assignmentId?: string;
  executor: string;
  sessionId?: string;
  projectId?: string;
  origin?: string;
  idempotencyKey?: string;
  workspacePath?: string;
  attention?: string;
  priority?: 'human' | 'worker';
  startedAt?: number;
  /**
   * 无可用槽位时是否入队等待（默认 true）。
   * 对「本轮必须得到执行器」的调用方（AlwaysOn bridge）设 false：无槽 ⇒ 直接 denied，
   * 不留下 pending/队列项（否则本轮被拒后队列仍可能 promote 成无执行器的 running）。
   */
  queueIfBusy?: boolean;
}

export type BeginWorkAssignmentResult =
  | { status: 'started'; assignment: TicketAssignmentRecord; lease: WorkerSlotLease }
  | { status: 'existing'; assignment: TicketAssignmentRecord }
  | {
      status: 'duplicate_active';
      activeAssignmentId: string;
      active: TicketAssignmentRecord;
    }
  | {
      status: 'queued';
      assignment: TicketAssignmentRecord;
      queuePosition: number;
    }
  | {
      status: 'denied';
      reason: 'no_slot';
      assignment: TicketAssignmentRecord;
    };

export interface FinishWorkAssignmentOptions {
  reportState?: TicketAssignmentRecord['reportState'];
  reportText?: string;
  attention?: string;
  recoveryNote?: string;
  endedAt?: number;
}

export interface FinishWorkAssignmentResult {
  assignment: TicketAssignmentRecord | undefined;
  /** 本次释放槽位后从队列唤醒并推进为 running 的派工 */
  promoted: TicketAssignmentRecord[];
}

export class WorkAssignmentCoordinator {
  readonly slots: WorkerSlotManager;
  /** 队列中 pending 派工记录（进程内；重启后 pending 仍保留在库中不丢失） */
  private readonly pendingByLease = new Map<string, TicketAssignmentRecord>();

  constructor(config: WorkerSlotConfig & { slots?: WorkerSlotManager } = { maxWorkers: 5 }) {
    this.slots =
      config.slots ??
      new WorkerSlotManager({
        maxWorkers: config.maxWorkers,
        ...(config.projectMaxWorkers !== undefined
          ? { projectMaxWorkers: config.projectMaxWorkers }
          : {}),
      });
  }

  async beginAssignment(
    input: BeginWorkAssignmentInput
  ): Promise<BeginWorkAssignmentResult> {
    const now = input.startedAt ?? Date.now();
    const assignmentId =
      input.assignmentId ?? `asg-${now.toString(36)}-${randomIdSuffix(6)}`;
    const record: TicketAssignmentRecord = {
      assignmentId,
      workItemId: input.workItemId,
      executor: input.executor,
      state: ASSIGNMENT_STATE_PENDING,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
      ...(input.attention ? { attention: input.attention } : {}),
      startedAt: now,
      updatedAt: now,
    };

    const claim = await claimActiveTicketAssignment(record);
    if (claim.status === 'existing') {
      return { status: 'existing', assignment: claim.assignment };
    }
    if (claim.status === 'conflict') {
      return {
        status: 'duplicate_active',
        activeAssignmentId: claim.activeAssignmentId,
        active: claim.active,
      };
    }

    const slotReq = {
      leaseId: assignmentId,
      workItemId: input.workItemId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      priority: input.priority ?? 'worker',
    };
    if (input.queueIfBusy === false) {
      const lease = this.slots.tryAcquire(slotReq);
      if (!lease) {
        const denied =
          (await updateTicketAssignment(assignmentId, {
            state: ASSIGNMENT_STATE_ENDED,
            reportState: ASSIGNMENT_REPORT_BLOCKED,
            reportText: '无可用 worker 槽位（本次不排队，执行跳过）',
            endedAt: now,
            updatedAt: now,
          })) ?? claim.assignment;
        return { status: 'denied', reason: 'no_slot', assignment: denied };
      }
      const running =
        (await updateTicketAssignment(assignmentId, {
          state: ASSIGNMENT_STATE_RUNNING,
          updatedAt: now,
        })) ?? claim.assignment;
      return { status: 'started', assignment: running, lease };
    }

    const slot = this.slots.request(slotReq);
    if (!slot.granted) {
      this.pendingByLease.set(assignmentId, claim.assignment);
      return {
        status: 'queued',
        assignment: claim.assignment,
        queuePosition: slot.position,
      };
    }

    const running =
      (await updateTicketAssignment(assignmentId, {
        state: ASSIGNMENT_STATE_RUNNING,
        updatedAt: now,
      })) ?? claim.assignment;
    return { status: 'started', assignment: running, lease: slot.lease };
  }

  /**
   * 结束派工：写 ended（保留/回填报告与 attention）、释放槽位、唤醒排队中的派工。
   */
  async finishAssignment(
    assignmentId: string,
    options: FinishWorkAssignmentOptions = {}
  ): Promise<FinishWorkAssignmentResult> {
    const endedAt = options.endedAt ?? Date.now();
    const current = await getTicketAssignment(assignmentId);
    if (!current) {
      this.pendingByLease.delete(assignmentId);
      this.slots.cancelQueued(assignmentId);
      const granted = this.slots.release(assignmentId);
      return {
        assignment: undefined,
        promoted: await this.promoteLeases(granted, endedAt),
      };
    }
    if (current.state === ASSIGNMENT_STATE_ENDED) {
      // 幂等：已结束不重复改库，但仍必须释放可能残留的槽位/队列项（如启动期收尾把
      // 本进程 running 行提前置 ended 时，租约仍需回收，不能泄漏）
      this.pendingByLease.delete(assignmentId);
      this.slots.cancelQueued(assignmentId);
      const granted = this.slots.release(assignmentId);
      return {
        assignment: current,
        promoted: await this.promoteLeases(granted, endedAt),
      };
    }
    const ended = await updateTicketAssignment(assignmentId, {
      state: ASSIGNMENT_STATE_ENDED,
      ...(options.reportState ? { reportState: options.reportState } : {}),
      ...(options.reportText !== undefined
        ? { reportText: options.reportText }
        : {}),
      ...(options.attention ? { attention: options.attention } : {}),
      ...(options.recoveryNote
        ? { recoveryNote: options.recoveryNote }
        : {}),
      endedAt,
      updatedAt: endedAt,
    });
    this.pendingByLease.delete(assignmentId);
    // 排队中（pending）的派工被取消：必须同时移除队列项，否则 release 时会把它复活为 running
    this.slots.cancelQueued(assignmentId);
    const granted = this.slots.release(assignmentId);
    const promoted = await this.promoteLeases(granted, endedAt);
    return { assignment: ended, promoted };
  }

  private async promoteLeases(
    leases: readonly WorkerSlotLease[],
    now: number
  ): Promise<TicketAssignmentRecord[]> {
    const promoted: TicketAssignmentRecord[] = [];
    const queue = [...leases];
    while (queue.length > 0) {
      const lease = queue.shift()!;
      // 以 DB 持久状态为准（启动期 sweep 可能已把行置 ended；内存 pendingByLease 可能陈旧）
      const persisted = await getTicketAssignment(lease.leaseId);
      const pending = persisted ?? this.pendingByLease.get(lease.leaseId);
      if (!pending || pending.state === ASSIGNMENT_STATE_ENDED) {
        // 防御：已结束/不存在的排队项不得被复活；释放该租约并推进后续队列
        this.pendingByLease.delete(lease.leaseId);
        queue.push(...this.slots.release(lease.leaseId));
        continue;
      }
      this.pendingByLease.delete(lease.leaseId);
      const updated = await updateTicketAssignment(lease.leaseId, {
        state: ASSIGNMENT_STATE_RUNNING,
        updatedAt: now,
      });
      if (updated) promoted.push(updated);
    }
    return promoted;
  }

  /**
   * 重启恢复：遗留 running ⇒ ended/dropped + recovery note；遗留 pending（排队未执行）
   * ⇒ ended/blocked + recovery note（否则陈旧 active 会永久阻塞同工作项重试）。
   * 内存槽位复位（新进程无在飞任务）。
   */
  async recoverAfterRestart(
    now: number = Date.now(),
    options: {
      /**
       * O1-2：可注入 pending 恢复器；返回 true ⇒ 该行保持 pending 交由恢复器接管执行/结算；
       * 缺省按 executor 查 `registerPendingAssignmentResumer` 注册表；未命中仍取消 blocked。
       */
      resumePending?: PendingAssignmentResumer;
    } = {}
  ): Promise<{
    recovered: TicketAssignmentRecord[];
    resumedPending: TicketAssignmentRecord[];
    cancelledPending: TicketAssignmentRecord[];
    note: string;
  }> {
    this.slots.reset();
    this.pendingByLease.clear();
    const note =
      '进程重启恢复：上一进程的 running 派工已收尾为 dropped；pending 排队项由已注册恢复器接管，' +
      '未接管的取消为 blocked；请先检查 workspace/git/外部状态（避免重复外部动作）后再继续同一工作项。';
    const recovered = await recoverOrphanRunningAssignments(now, note);
    const { resumed, cancelled } = await recoverOrphanPendingAssignments({
      now,
      recoveryNote: note,
      ...(options.resumePending ? { resumer: options.resumePending } : {}),
    });
    return {
      recovered,
      resumedPending: resumed,
      cancelledPending: cancelled,
      note,
    };
  }
}
