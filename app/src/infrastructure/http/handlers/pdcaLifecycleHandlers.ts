/**
 * PDCA 生命周期/决策/清理 HTTP 处理器（P2 切片 53 / issue #1808 自 pdca-handlers.ts 抽出）
 */
import type http from 'http';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { sendError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { inboxManager } from '@openliri/service/runtime/InboxManager';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('pdca:handlers');

export interface PdcaAbortSettledInput {
  taskId: string;
  planId?: string;
  sessionId?: string;
  message: string;
}

type PdcaAbortSettledHook = (input: PdcaAbortSettledInput) => void;

export let _onAbortSettled: PdcaAbortSettledHook = () => {};

export function setPdcaAbortSettledHook(hook: PdcaAbortSettledHook): void {
  _onAbortSettled = hook;
}

/**
 * 步骤决策的合法取值（与 `tasks/PlanReview` 的 `ReviewDecision` 同源）。
 *
 * 2026-11-07（真机 `pdca_mw6f842k`）：`POST /v1/pdca/:id/step/:stepId/decide` 原先直接
 * 把请求体透传给编排器 —— 非法值（实测 `bogus`）被写进 `plan.steps[].decision` 且回
 * `200 {ok:true}`。HTTP 是**未受信边界**，这里必须显式校验。
 */
export const PDCA_STEP_DECISIONS = [
  'approved',
  'retry',
  'skip',
  'escalate',
  'suspend',
] as const;

/** 决策取值校验（HTTP 未受信边界的唯一判据） */
export function isPdcaStepDecision(
  value: string
): value is (typeof PDCA_STEP_DECISIONS)[number] {
  return (PDCA_STEP_DECISIONS as readonly string[]).includes(value);
}

/**
 * OBS（M3b-DB）：GET /v1/pdca/decisions?limit=N
 * 查询 task_audit_log 中 event_type='pdca_decision' 的决策轨迹（分流归因）。
 */
export async function handlePdcaDecisionLog(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsed = new URL(req.url ?? '', LOCAL_REQUEST_BASE_URL);
    const rawLimit = Number(parsed.searchParams.get('limit') ?? 100);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.floor(rawLimit), 1), 500)
      : 100;
    const rows = await (
      await getCoreAPI().getTaskOpsPort()
    ).listPdcaDecisionRows(limit);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        decisions: rows.map((r) => {
          let parsedDetail: unknown = null;
          try {
            parsedDetail = r.detail ? JSON.parse(r.detail) : null;
          } catch {
            parsedDetail = r.detail;
          }
          return {
            taskId: r.taskId,
            choice: r.newStatus,
            detail: parsedDetail,
            timestamp: r.timestamp,
          };
        }),
      })
    );
  } catch (e) {
    await handleError(e, {
      module: 'pdca:handlers',
      action: 'decisionLog',
    });
    sendError(res, new Error('查询决策轨迹失败'), 500);
  }
}

export interface WorkItemRecord {
  id: string;
  workspaceId: string;
  projectId?: string;
  title: string;
  description: string;
  type: string;
  status: string;
  sessionId?: string;
  taskId: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

/**
 * 检查点是否**仍在生命周期内**（非终态）—— 幂等键与启动扫描的**唯一判据**。
 *
 * 2026-11-08（僵尸任务取证，真机 95 条 / 63 个会话）：
 * 此前两个入口对**同一批行**的解读相反 ——
 * - `findExistingTask`：`status ∉ 终态` ⇒ 视为进行中 ⇒ `status IS NULL` 的老行**永久锁会话**；
 * - `scanAndAbortStalePdcaTasks`：`status` 必须 ∈ 活跃集 ⇒ `status IS NULL` 直接 `continue`
 *   ⇒ 同一批行**永不清理**。
 *
 * 现统一口径（与留存清理同源，GR02）：检查点**两个字段并用**，
 * `phase` 或 `status` **任一**为终态即算终态；两者都缺省则按非终态处理
 * （宁可多留一轮，也不把可能在跑的任务判死）。
 */
export function isCheckpointLive(
  ck: Record<string, unknown>,
  sets: { terminal: ReadonlySet<string>; terminalPhases: ReadonlySet<string> }
): boolean {
  const status = ck.status as string | undefined;
  const phase = ck.phase as string | undefined;
  if (status !== undefined && sets.terminal.has(status)) return false;
  if (phase !== undefined && sets.terminalPhases.has(phase)) return false;
  return true;
}

/** 幂等键检查：相同 sessionId 的进行中 PDCA 任务 */
export async function findExistingTask(
  sessionId: string
): Promise<string | null> {
  // 2026-09-29（台账「另案 ⑥」）：改用桥接层**带记忆的索引**（原实现每请求全量 read+parse）；
  // "非活跃"判据收敛到**终态集**（与留存清理同源，GR02 实现唯一性）
  const taskOps = await getCoreAPI().getTaskOpsPort();
  const [checkpoints, statusSets] = await Promise.all([
    taskOps.getPdcaCheckpointIndex(),
    taskOps.getPdcaStatusSets(),
  ]);
  for (const ck of checkpoints.values()) {
    if (ck.sessionId === sessionId && isCheckpointLive(ck, statusSets)) {
      return ck.taskId as string;
    }
  }
  return null;
}

/**
 * 构造「已终止」检查点补丁（启动扫描 / 孤儿收口共用）。
 *
 * - **phase 也要落 abort**（2026-11-08 真机 `pdca_mw6x79jd`）：只写 status 时读模型
 *   仍是 `phase=execute`，而 `/goal list` 等入口按 phase 过滤终态 ⇒ 被回收的任务仍显示"执行中"；
 * - `abortedBy` 显式标来源（2026-11-08 真机 `pdca_mw7d3dq3`）：phase 落 abort 后
 *   `/resume` 的终态判据会一律拒绝，`PDCA_AUTO_RESUME` 也失效 —— 标来源供续跑入口区分
 *   「用户中止」/「进程重启中断」/「孤儿收口」。
 */
export function buildAbortedCheckpoint(
  ck: Record<string, unknown>,
  abortedBy: 'startup_scan' | 'orphan_scan' | 'approval_expired' | 'user_abort'
): Record<string, unknown> {
  return {
    ...ck,
    phase: 'abort',
    status: 'abort',
    abortedBy,
    abortedAt: new Date().toISOString(),
  };
}

/**
 * 该检查点是否**建过**阶段审批卡（`stages[].approvalInboxId`）。
 *
 * 用于孤儿收口的归因：有卡却不在 pending ⇒ 卡已过期（`approval_expired`）；
 * 从未建卡（旧任务 / 纯工具审批）⇒ 泛化孤儿（`orphan_scan`）。
 */
export function hasStageApprovalCard(ck: Record<string, unknown>): boolean {
  const stages = ck.stages;
  if (!Array.isArray(stages)) return false;
  return stages.some(
    (s) =>
      typeof (s as { approvalInboxId?: unknown }).approvalInboxId === 'string'
  );
}

/**
 * 收件箱里**仍可审批**的 PDCA taskId 集合。
 *
 * 2026-11-08（存量收口）：`stage_awaiting_approval` 的含义是"等人点卡"，
 * 因此真正的判据是**收件箱里确有 pending 卡**。卡过期/被驳回后任务就再无入口
 * （`/resume` 对 awaiting 一律 409，审批只能走卡片或 `/goal`）⇒ 无 pending 卡即孤儿。
 *
 * id 解析与 `abortPdcaAfterExpiry` 同源：`source==='pdca'` 取 `metadata.taskId`，
 * 其余取 `metadata.pdcaTaskId`。
 */
export async function collectPendingPdcaTaskIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  const pageSize = 200;
  for (let offset = 0; ; offset += pageSize) {
    const { items, total } = await inboxManager.list({
      status: 'pending',
      limit: pageSize,
      offset,
    });
    for (const item of items) {
      const meta = (item.metadata ?? {}) as Record<string, unknown>;
      const taskId =
        item.source === 'pdca'
          ? (meta['taskId'] as string | undefined)
          : (meta['pdcaTaskId'] as string | undefined);
      if (typeof taskId === 'string' && taskId.length > 0) ids.add(taskId);
    }
    if (offset + pageSize >= total) break;
  }
  return ids;
}

/**
 * 启动扫描：检查所有检查点，标记无活跃 orchestrator 的 running 任务为 abort
 *
 * ⚠️ C1（D-103）：原为**同步**函数，因端口 API 异步化 ⇒ 改为 `async`；
 * 唯一调用方 `main.ts` 已同步改为 `await`（**保持**"扫描先于留存清理"的既有次序约束）。
 *
 * U-02（2026-10-19）：返回**被 abort 的检查点快照**与**可续跑清单**，供入口层
 * （`PDCA_AUTO_RESUME`，默认关）自动恢复。本层（infrastructure）**不**直接触发续跑
 * ——跨层调用交由 entry（`main.ts`）完成（R00-001）。
 */
export async function scanAndAbortStalePdcaTasks(): Promise<{
  aborted: number;
  /** 被标记 abort 的检查点快照（含非终态 phase，可用于 resume） */
  abortedCheckpoints: Array<Record<string, unknown>>;
  /** 等待审批阶段的任务（未被 abort，供入口提示/恢复） */
  resumable: Array<{ taskId: string; phase?: string }>;
}> {
  // 2026-09-29（台账「另案 ⑥」）：同批改用带记忆索引 —— 本函数虽只在启动时跑一次，
  // 但目录达 3394 文件时原实现同样要 ≈1s 全量 read+parse。
  let aborted = 0;
  const abortedCheckpoints: Array<Record<string, unknown>> = [];
  // M2（2026-10-09）：**可续跑**（等待审批阶段）任务清单 —— 启动扫描**不** abort 它们，
  // 但此前**静默跳过**（仅 continue）⇒ 用户不知道"重启后有任务可恢复"。本清单使其**可发现**
  // （恢复入口：`/goal` 审批 或 `POST /v1/pdca/:taskId/resume`）。
  // 2026-11-08（存量收口）：**可续跑 = 收件箱仍有 pending 卡**；无卡的不再计入，
  // 而是按孤儿收口（`abortedBy='orphan_scan'`）—— 详见循环内注释。
  const resumable: Array<{ taskId: string; phase?: string }> = [];
  /** 收件箱 pending 卡对应的 taskId（惰性求值：只有出现待审批检查点时才查收件箱） */
  let pendingTaskIds: Set<string> | null = null;
  const taskOps = await getCoreAPI().getTaskOpsPort();
  const [checkpoints, statusSets] = await Promise.all([
    taskOps.getPdcaCheckpointIndex(),
    taskOps.getPdcaStatusSets(),
  ]);

  for (const ck of checkpoints.values()) {
    // 判据与 `findExistingTask` **同一函数**（2026-11-08 根因修复）：此前本处要求
    // `status ∈ 活跃集`，`status IS NULL` 的老检查点直接 `continue` ⇒ 既不清也不 abort，
    // 而幂等键那边却把它们当"进行中"锁死会话。现在两边都走 `isCheckpointLive`。
    if (!isCheckpointLive(ck, statusSets)) continue;
    const taskId = ck.taskId as string;
    // Gap D（1-0c，2026-09-03）：等待审批的任务（plan_pending/stage_awaiting_approval）
    // 不是崩溃遗留——重启后应保留供 /goal 审批/恢复，不得被启动扫描误 abort。
    // （1-0b 后 plan_pending 的 status 演进为 'started'，故此处需按 phase 二次排除。）
    //
    // 2026-11-08（存量收口）：**保留的前提是"还有人能点"** —— 收件箱里必须有指向该任务
    // 的 pending 卡。卡过期/被驳回后任务再无入口（`/resume` 对 awaiting 一律 409，
    // 审批只能走卡片或 `/goal`）⇒ 无 pending 卡即孤儿，直接收口，否则会永久占住会话
    // 幂等键（真机：95 条 `started` + 151 条 NULL 共锁 46 个会话，每次启动重扫一遍）。
    const phase = ck.phase as string | undefined;
    if (phase !== undefined && statusSets.awaitingApprovalPhases.has(phase)) {
      pendingTaskIds ??= await collectPendingPdcaTaskIds();
      if (pendingTaskIds.has(taskId)) {
        resumable.push({ taskId, phase });
        continue;
      }
      const orphanCk = buildAbortedCheckpoint(
        ck,
        // P2（2026-11-24）：阶段审批卡确实建过（`stages[].approvalInboxId`）却已不在 pending
        // ⇒ 真实原因是"审批卡已过期未处理"，而不是泛化的孤儿/崩溃。归因如实写 approval_expired，
        // 回执文案随之变成「审批卡已过期未处理」。
        hasStageApprovalCard(ck) ? 'approval_expired' : 'orphan_scan'
      );
      await taskOps.writePdcaCheckpoint(taskId, orphanCk);
      abortedCheckpoints.push(orphanCk);
      if (ck.workItemId) {
        await taskOps.syncPdcaWorkItemStatus(taskId, 'abort');
      }
      aborted++;
      logger.info('PDCA 孤儿任务已收口（待审批阶段但收件箱无 pending 卡）', {
        taskId,
        phase,
        status: ck.status,
      });
      continue;
    }

    // G5-D3（2026-11-18）：**已执行待验收**（`acceptance='pending'`）不是崩溃遗留 ——
    // 计划仍是 running、步骤全终态，只差目标门结论 ⇒ 保留供 `/resume` 收口。
    // 不加此白名单，`running + decide` 的检查点会在下次启动被误标 abort（设计 §4-⑦）。
    if (ck.acceptance === 'pending') {
      logger.info('PDCA 待验收任务已保留（不按崩溃遗留 abort）', {
        taskId,
        phase: ck.phase as string | undefined,
      });
      continue;
    }

    // 2026-11-08（真机 `pdca_mw6umn2e`）：本函数文档写的是"标记**无活跃 orchestrator** 的
    // running 任务为 abort"，但实现一直没查这一条 —— 真机撞到竞态：daemon 启动的同时
    // （HTTP 已可接受请求）用户就发起了任务，`runFullPdca` 正在内存里跑，紧随其后的启动扫描
    // 却把它的检查点改成 abort ⇒ 任务卡死在 `plan` 阶段（日志：应用启动 20:21:30.571Z，
    // 2.2 秒后同一 taskId 被"旧任务"标记 abort）。
    // 内存里有活跃编排器 ⇒ 它显然不是崩溃遗留，必须跳过。
    const live = await taskOps.getPdcaOrchestrator(taskId);
    if (live) continue;

    const abortedCk = buildAbortedCheckpoint(ck, 'startup_scan');
    await taskOps.writePdcaCheckpoint(taskId, abortedCk);
    // U-02：保留快照供入口层按需自动恢复（`PDCA_AUTO_RESUME`，默认关）
    abortedCheckpoints.push(abortedCk);

    if (ck.workItemId) {
      await taskOps.syncPdcaWorkItemStatus(taskId, 'abort');
    }
    aborted++;
    logger.info('PDCA 旧任务已标记 abort', { taskId });
  }

  if (aborted > 0) {
    logger.info(`启动扫描完成：已标记 ${aborted} 个旧 PDCA 任务为 abort`);
  }
  if (resumable.length > 0) {
    // M2：显式暴露"可续跑"清单（此前静默跳过 ⇒ 不可发现）
    logger.info('启动扫描：发现可续跑任务（等待审批，未 abort）', {
      count: resumable.length,
      tasks: resumable.slice(0, 20),
      // 2026-11-08：原注释写的 `POST /v1/pdca/checkpoint/resume` 并不存在（`handlePdcaResumeCheckpoint`
      // 导出但无路由）。实际入口：CLI `/goal`；HTTP 走 `POST /v1/pdca/:taskId/resume`
      // （本轮新增）或收件箱审批卡（仅挂起步骤）。
      resumeEntry:
        '/goal（CLI）或 POST /v1/pdca/:taskId/resume；挂起步骤亦可经审批卡续跑',
    });
  }
  return { aborted, abortedCheckpoints, resumable };
}

// ========== PDCA Handlers ==========

/**
 * 启动路径（`runFullPdca` 异常）是否还要补发「异常终止」回执。
 *
 * 2026-11-08（真机 `pdca_mw7eb8lt`）：用户**拒绝审批**会让 `runFullPdca` 以中止异常退出，
 * 而编排层已发过 `⏹ 长程任务已中止`；此处再补一条「⚠️ 长程任务异常终止」会对同一任务给出
 * 两条互相矛盾的结论。按编排器**状态**（而非错误文案）判定：中止态 ⇒ 跳过。
 */
export function shouldEmitStartFailureReceipt(status: unknown): boolean {
  return (status as { phase?: string } | undefined)?.phase !== 'abort';
}

/**
 * 失败终态值（与 `tasks/phases.ts` 的 `PDCA_PHASE_FAILED` 同值）。
 *
 * infrastructure 属 service 层，**不得** import tasks（app 层）——终态**集合**改由端口
 * `getPdcaStatusSets()` 注入；单值没有端口导出，故在此显式声明同值常量并注明来源。
 */
export const PDCA_PHASE_FAILED_VALUE = 'failed';

/**
 * 启动期失败收口（导出供单测注入端口）。
 *
 * 2026-11-08（真机 `pdca_mw7gf70g`）：规划阶段抛 `PLAN_PARSE_FAILED` 时 `runFullPdca`
 * 直接上抛，检查点停在 `status=started / phase=plan` ⇒ ① `findExistingTask` 只排除终态
 * ⇒ 该会话的幂等键**永久锁死**（同会话再 start 恒返回旧 taskId、`existing:true`，新描述
 * 被丢弃）；② `/resume` 因内存实例存活被判"正在运行"；③ `/list` 一直显示该任务在 plan。
 *
 * 现口径：已终态（含用户中止）⇒ 不覆盖（返回 false）；否则落 `failed` 并摘掉死实例。
 *
 * @returns 是否新落了 failed 终态
 */
export async function closeOutStartFailure(
  taskId: string,
  orchestrator: { getStatus(): unknown; dispose?: () => void },
  writeCheckpoint: (
    taskId: string,
    patch: Record<string, unknown>
  ) => Promise<void>,
  terminalPhases: ReadonlySet<string>
): Promise<boolean> {
  const phase = (orchestrator.getStatus() as { phase?: string } | undefined)
    ?.phase;
  if (phase !== undefined && terminalPhases.has(phase)) return false;
  await writeCheckpoint(taskId, {
    taskId,
    phase: PDCA_PHASE_FAILED_VALUE,
    status: 'failed',
    replanPending: false,
  });
  orchestrator.dispose?.();
  return true;
}

/**
 * 启动 PDCA 循环
 *
 * 请求体: { description, sessionId, workspaceId?, projectId? }
 * 幂等键: sessionId（同一会话只能有一个进行中的 PDCA）
 * 返回: 202 { taskId, status, workItemId }
 */
