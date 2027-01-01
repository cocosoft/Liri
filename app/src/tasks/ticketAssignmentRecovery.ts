/**
 * 启动期收尾（P36-b，2026-11-02）
 *
 * 方案：`dev_docs/20261102/消息归属与交还方案-20261102.md` §7「重启恢复」。
 *
 * 要治的病：进程崩溃时 `AlwaysOnBridge.report` 不会执行 ⇒ `ticket_assignments` 里留下
 * `state='running'` 的派工；而 ownership 读侧（`resolveSessionOwner`）以"最新 running 派工"
 * 判定持有者 ⇒ 重启后该会话被**永久**判为自主持有（`MESSAGE_OWNERSHIP` 开启时消息只会排队、
 * 30s 后 `SESSION_BUSY`，永远拿不到所有权）。
 *
 * 为什么放在宿主装配期（而不是读侧兜底）：单进程 + SQLite 是既有上限（方案 §9.1）⇒ 装配瞬间
 * 不可能有本进程的执行在跑，所有 `running` 行必属上一进程；读侧隐式改写会让"谁持有什么时候变"
 * 变得不可预测（CS03：不做没有真实场景的兜底）。
 *
 * 调用点：`chat/manager/hostWiring.ts` 注入持有者读取端口之后（同一次装配，先清理再读）。
 * 失败只留痕、不阻断启动（最坏情况与修复前相同：读侧继续误判，由下一轮 report 兜底）。
 */
import { getLogger } from '@openliri/infra/monitoring';

import {
  ASSIGNMENT_REPORT_BLOCKED,
  ASSIGNMENT_REPORT_DROPPED,
  cancelPendingAssignmentById,
  listPendingAssignments,
  recoverOrphanRunningAssignments,
  type TicketAssignmentRecord,
} from './ticketAssignmentStore';

const logger = getLogger('tasks:ticket-assignment-recovery');

/**
 * O1-2：pending 派工恢复器（按 `executor` 注册）。
 *
 * 契约：启动恢复把遗留 pending 行交给匹配的恢复器；返回 `true` 表示恢复器已接管
 * （负责真正执行并最终结算该行；行保持 pending 直到恢复器更新/结束它）；返回
 * `false`/抛错/未注册 ⇒ 维持现状，取消为 ended/blocked + recovery note。
 */
export type PendingAssignmentResumer = (
  assignment: TicketAssignmentRecord
) => boolean | Promise<boolean>;

const pendingResumers = new Map<string, PendingAssignmentResumer>();

/** 注册某 executor 的 pending 恢复器；返回注销函数（重复注册后者覆盖） */
export function registerPendingAssignmentResumer(
  executor: string,
  resumer: PendingAssignmentResumer
): () => void {
  pendingResumers.set(executor, resumer);
  return () => {
    if (pendingResumers.get(executor) === resumer) {
      pendingResumers.delete(executor);
    }
  };
}

/** 测试用：清空恢复器注册表 */
export function resetPendingAssignmentResumersForTest(): void {
  pendingResumers.clear();
}

/**
 * O1-2：逐个处理上一进程遗留 pending 派工（通用恢复协议）。
 *
 * - 有匹配恢复器且返回 true ⇒ `resumed`（行保持 pending，由恢复器接管执行/结算）；
 * - 无恢复器 / 返回 false / 抛错 ⇒ `cancelled`（ended/blocked + recovery note）。
 */
export async function recoverOrphanPendingAssignments(params: {
  now: number;
  recoveryNote: string;
  /** 覆盖按 executor 查注册表（协调器测试/调用方可直接注入） */
  resumer?: PendingAssignmentResumer;
}): Promise<{
  resumed: TicketAssignmentRecord[];
  cancelled: TicketAssignmentRecord[];
}> {
  const pending = await listPendingAssignments();
  const resumed: TicketAssignmentRecord[] = [];
  const cancelled: TicketAssignmentRecord[] = [];
  for (const row of pending) {
    const resumer = params.resumer ?? pendingResumers.get(row.executor);
    let accepted = false;
    if (resumer) {
      try {
        accepted = (await resumer(row)) === true;
      } catch (error) {
        // @ignore-catch — 恢复器失败回落到取消，不阻断启动；原因留痕
        logger.warn('pending 派工恢复器失败（回落为取消）', {
          assignmentId: row.assignmentId,
          workItemId: row.workItemId,
          executor: row.executor,
          error: String(error),
        });
      }
    }
    if (accepted) {
      resumed.push(row);
      continue;
    }
    const closed = await cancelPendingAssignmentById(
      row.assignmentId,
      params.now,
      params.recoveryNote
    );
    if (closed) cancelled.push(closed);
  }
  return { resumed, cancelled };
}

/**
 * 一次进程生命周期只允许收尾一次（hostWiring 在每次构造 ChatManager 时都会被调用；
 * `/session` 等命令会新建 manager ⇒ 若重复 sweep 会把**本进程正在运行**的派工误收尾，
 * 造成槽位泄漏/幽灵 running）。
 */
let sweepCompleted = false;
let sweepInFlight: Promise<number> | null = null;

/**
 * 收尾上一进程遗留的 `running`/`pending` 派工（幂等；正常关机的常态是 0 行）。
 * 进程内首次调用执行；后续调用直接返回 0（不再触碰本进程新建的派工行）。
 *
 * @returns 本次收尾的行数
 */
export function sweepOrphanAssignments(): Promise<number> {
  if (sweepCompleted) return Promise.resolve(0);
  sweepInFlight ??= runSweepOrphanAssignments().finally(() => {
    sweepCompleted = true;
  });
  return sweepInFlight;
}

/** 测试用：复位一次性守卫（生产不调用） */
export function resetOrphanAssignmentSweepForTest(): void {
  sweepCompleted = false;
  sweepInFlight = null;
}

async function runSweepOrphanAssignments(): Promise<number> {
  try {
    const note =
      '进程重启恢复：上一进程的 running 派工已收尾为 dropped、pending 排队项已取消；' +
      '请先检查 workspace/git/外部状态（避免重复外部动作）后再继续同一工作项。';
    const now = Date.now();
    const recovered = await recoverOrphanRunningAssignments(now, note);
    const { resumed, cancelled: cancelledPending } =
      await recoverOrphanPendingAssignments({ now, recoveryNote: note });
    const closed = recovered.length + cancelledPending.length;
    if (closed > 0 || resumed.length > 0) {
      logger.warn('启动期收尾遗留派工（上次进程未交还）', {
        closed,
        runningClosed: recovered.length,
        pendingCancelled: cancelledPending.length,
        pendingResumed: resumed.length,
        runningReportState: ASSIGNMENT_REPORT_DROPPED,
        pendingReportState: ASSIGNMENT_REPORT_BLOCKED,
        recoveryNote: note,
        workItems: [...recovered, ...cancelledPending, ...resumed].map(
          (row) => ({
            assignmentId: row.assignmentId,
            workItemId: row.workItemId,
            ...(row.workspacePath ? { workspacePath: row.workspacePath } : {}),
            ...(row.sessionId ? { sessionId: row.sessionId } : {}),
          })
        ),
      });
    }
    return closed;
  } catch (error) {
    // @ignore-catch — 收尾失败不阻断启动（与修复前行为一致，不把观测面失败升级为启动失败）
    logger.warn('启动期派工收尾失败（不阻断启动）', {
      error: String(error),
    });
    return 0;
  }
}
