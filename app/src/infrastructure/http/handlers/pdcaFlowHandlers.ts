/**
 * PDCA 启动/续跑/状态流转 HTTP 处理器（P2 切片 53 / issue #1808 自 pdca-handlers.ts 抽出）
 */
import type http from 'http';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  sendApiError,
  sendError,
  readRequestBody,
  broadcastEvent,
} from './handler-utils';
import { pickActiveProjectPdcaTask } from './pdcaProjectCleanup';
import { linkPdcaToProject } from './pdcaProjectLink';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { PdcaOrchestratorPort } from '@openliri/service/runtime/api/taskOpsPorts';
import { getLogger } from '@openliri/infra/monitoring';
import {
  _onAbortSettled,
  findExistingTask,
  buildAbortedCheckpoint,
  shouldEmitStartFailureReceipt,
  closeOutStartFailure,
  type WorkItemRecord,
} from './pdcaLifecycleHandlers';

const logger = getLogger('pdca:handlers');

export async function handlePdcaStart(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { description, sessionId, workspaceId, projectId } = JSON.parse(
      body
    ) as {
      description?: string;
      sessionId?: string;
      workspaceId?: string;
      projectId?: string;
    };

    if (!description || !sessionId) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '缺少 description 或 sessionId',
      });
      return;
    }

    // 幂等键检查：同一 sessionId 已有进行中任务 → 直接返回现有 taskId
    if (sessionId) {
      const existing = await findExistingTask(sessionId);
      if (existing) {
        const ck = await (
          await getCoreAPI().getTaskOpsPort()
        ).readPdcaCheckpoint(existing);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            taskId: existing,
            status: ck?.status || 'started',
            workItemId: ck?.workItemId,
            existing: true,
          })
        );
        return;
      }
    }

    // 2026-12-05（方案 §5.7 可选后续）：**项目级单活跃门禁** —— 跨标签页/快速双击时，
    // 前端门禁可能同时通过；第二请求在此直接复用已有编排，不再创建第二条。
    // 如实边界：检查与创建之间仍有极窄窗口（无项目级锁）；前端门禁 + session 幂等是主防线。
    if (projectId) {
      const taskOps = await getCoreAPI().getTaskOpsPort();
      const [index, statusSets] = await Promise.all([
        taskOps.getPdcaCheckpointIndex(),
        taskOps.getPdcaStatusSets(),
      ]);
      const active = pickActiveProjectPdcaTask(index, projectId, statusSets);
      if (active) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            taskId: active.taskId,
            status: active.status || 'started',
            workItemId: active.workItemId,
            existing: true,
            projectActive: true,
          })
        );
        return;
      }
    }

    const taskId = `pdca_${Date.now().toString(36)}`;
    const now = new Date().toISOString();
    const workItemId = `wi_${Date.now()}_${randomIdSuffix(6)}`;

    // 创建关联 WorkItem
    const workItem: WorkItemRecord = {
      id: workItemId,
      workspaceId: workspaceId || 'default',
      projectId: projectId,
      title: description.slice(0, 100),
      description: description,
      type: 'pdca',
      status: 'pending',
      sessionId,
      taskId,
      createdAt: now,
      updatedAt: now,
    };
    // 创建关联 WorkItem（GAI-3：WorkItem 迁入 app.db.workitems，经端口直通桥接层）
    await (
      await getCoreAPI().getTaskOpsPort()
    ).writePdcaWorkItem({ ...workItem });

    const orchestrator = await (
      await getCoreAPI().getTaskOpsPort()
    ).getOrCreatePdcaOrchestrator(taskId);

    // 异步执行 PDCA，不阻塞 HTTP 响应。
    // 2026-11-08：终态回执**不再**由本层写 —— 编排层在 completed / failed（含 escalate）/
    // 挂起三处统一发（`lro/terminalReceipt`），否则"审批后续跑"这条与 HTTP 启动无关的
    // 路径永远拿不到回执（真机 `pdca_mw6rx5kr`）。本层只处理执行异常。
    void orchestrator.runFullPdca(description, sessionId).catch(async (e) => {
      const { handleError } = await import('@openliri/infra/error');
      handleError(e, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'runFullPdca',
        context: { taskId, workItemId },
      });
      const status = orchestrator.getStatus();
      // 2026-11-08（真机 `pdca_mw7gf70g`）：启动期失败必须落终态（详见 `closeOutStartFailure`）。
      try {
        const port = await getCoreAPI().getTaskOpsPort();
        const { terminal } = await port.getPdcaStatusSets();
        await closeOutStartFailure(
          taskId,
          orchestrator,
          (id, patch) => port.writePdcaCheckpoint(id, patch),
          terminal
        );
      } catch (patchErr) {
        // @ignore-catch — 收口失败不改变"异常终止"的事实，回执照发
        logger.warn('启动失败收口写检查点失败（不影响异常回执）', {
          taskId,
          error: String(patchErr),
        });
      }
      // 编排器在终态前崩溃 ⇒ 没有终态回执，这里补一条事实（不编造步数）。
      // 写会话消息走 CoreAPI（与旧实现同路径，避免 infrastructure 直接依赖 tasks 域）
      if (!shouldEmitStartFailureReceipt(status)) return;
      try {
        const core = getCoreAPI();
        const reason = (e instanceof Error ? e.message : String(e)).slice(
          0,
          200
        );
        core.chatManager.addMessage(
          sessionId,
          core.chatManager
            .getMessageService()
            .createAssistantMessage(
              `⚠️ 长程任务异常终止：${reason}（taskId ${taskId}）`,
              {
                sessionId,
                metadata: { taskId, pdcaReceipt: true },
              }
            )
        );
      } catch {
        // @ignore-catch — 回执属附加信息，写入失败不影响任务结果
      }
    });

    // 持久化检查点（含归属信息）
    await (
      await getCoreAPI().getTaskOpsPort()
    ).writePdcaCheckpoint(taskId, {
      taskId,
      workItemId,
      status: 'started',
      description,
      sessionId,
      workspaceId: workspaceId || 'default',
      projectId,
    });

    // 关联到项目（归属打通）
    // P0-1（2026-12-05）：`pdcaIds` 统一经 ProjectStore 写入（唯一写入口 +
    // 同步读改写）；原实现直接读写 project.json，与 Store 形成两条写路径。
    // 失败只记 warn（`linkPdcaToProject` 内部），不阻塞编排启动。
    if (projectId) {
      await linkPdcaToProject(
        async () =>
          (await getCoreAPI().getWorkspaceOpsPort()).getProjectStore(),
        projectId,
        taskId
      );
    }

    // 立即返回 taskId，前端可轮询 GET /v1/pdca/:taskId 获取进度
    // 1-5 P1（2026-09-03）：响应含 phase 契约（初始 'plan'；真实 phase 以轮询 status 为准）
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        taskId,
        status: 'started',
        workItemId,
        phase: 'plan',
      })
    );
    broadcastEvent('pdca:started', { taskId, workItemId });
  } catch (err) {
    sendError(res, err);
  }
}

/** 在飞续跑（按 taskId）—— 防止连续 POST 让同一任务并行跑两个循环 */
const inFlightResumeTasks = new Set<string>();

/**
 * POST /v1/pdca/:taskId/resume —— **续跑入口**（escalate 的 replan / 崩溃遗留恢复）。
 *
 * 2026-11-08（真机 `pdca_mw771zbt`）：⚠️ 终态回执已写「可 replan 续跑」，但 HTTP 侧此前
 * 没有任何入口（`handlePdcaResumeCheckpoint` 从未注册路由）⇒ 用户照做只会 404。
 *
 * 口径：
 * - 无检查点 ⇒ 404；
 * - **等待人工决策**（`plan_pending` / `stage_awaiting_approval`）⇒ 409（审批走卡片/`/goal`）；
 * - 终态且不可 replan（`completed` / `abort` / `failed` 且 `replanPending=false`）⇒ 409；
 * - 同任务已有续跑在飞 ⇒ 202 `already_resuming`（不并行起第二轮）；
 * - 复用内存编排器，否则按 taskId 新建（`resumeFromCheckpoint` 自带跨重启重建 Plan）；
 * - **异步执行**（与 `/start` 一致）：立即 202，进度靠 `GET /v1/pdca/:taskId` 轮询。
 */
export async function handlePdcaResumeTask(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const port = await getCoreAPI().getTaskOpsPort();
    const ck = await port.readPdcaCheckpoint(taskId);
    if (!ck) {
      sendError(res, new Error(`任务不存在：${taskId}`), 404);
      return;
    }
    const status = ck.status as string | undefined;
    const phase = ck.phase as string | undefined;
    const replanPending = Boolean(ck.replanPending);
    // 2026-11-08（真机 `pdca_mw78nolv`）：**待审批 ≠ 可续跑** —— 此时调续跑只会把步骤
    // 再跑一遍（命令仍被 ask 拦下、卡也不新增），白烧 token。审批走收件箱卡片 / `/goal`。
    if (phase === 'plan_pending' || phase === 'stage_awaiting_approval') {
      sendApiError(res, {
        status: 409,
        code: 'task_awaiting_approval',
        message: '任务正在等待人工决策，请先审批（收件箱卡片或 /goal）',
        details: { taskId, status, phase },
      });
      return;
    }
    // 重复调用幂等：同一任务已有续跑在飞 ⇒ 直接告知，不再并行起一轮
    if (inFlightResumeTasks.has(taskId)) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ taskId, status: 'already_resuming' }));
      return;
    }
    // 2026-11-08（真机 `pdca_mw7d3dq3`）：**崩溃遗留可续跑** —— 启动扫描为满足
    // `/goal list` 的 phase 过滤，把 `phase` 也落成 `abort`；若这里按终态拒绝，
    // 崩溃恢复入口（本端点 + `PDCA_AUTO_RESUME`）全部失效（真机 409）。
    // 仅放行扫描标记；用户主动中止（无标记）仍拒绝。
    const crashLeftover = ck.abortedBy === 'startup_scan';
    const notResumable =
      ((phase === 'completed' || phase === 'abort') && !crashLeftover) ||
      status === 'completed' ||
      (status === 'abort' && !crashLeftover) ||
      (status === 'failed' && !replanPending);
    if (notResumable) {
      sendApiError(res, {
        status: 409,
        code: 'task_not_resumable',
        message: '任务已终止且不可 replan',
        details: { taskId, status, phase, replanPending },
      });
      return;
    }
    // 2026-11-08（真机 `pdca_mw79lfjh` 复盘中发现）：**运行中的任务不得再被续跑**。
    // 在飞幂等只覆盖"经本端点发起的续跑"，覆盖不到"首次运行 / 自动 replan / 审批续跑"
    // 这条链路 —— 此时调续跑会让同一任务并行跑两个循环（白烧 token、步骤互相覆盖）。
    // 判据：内存编排器存活 **且** 检查点状态仍属活跃集；escalate 待 replan 时
    // `status='failed'` 不属活跃集 ⇒ 仍可续跑。
    // G5（2026-11-19，真机 `pdca_mwna1g2b`）：**待验收 ≠ 正在运行**。
    // `acceptance='pending'` 时编排循环已退出（步骤全终态、只差目标门结论），
    // 检查点 status 仍是活跃值 `running` ⇒ 原判据会给 `/resume` 回 409「任务正在运行，无需续跑」，
    // 与回执里「可 POST /resume 处理」自相矛盾（真机实测 409）。此处与 `crashLeftover`
    // 同型：仅对 `acceptance==='pending'` 放行（该值只有开关开时才会出现）。
    const pendingAcceptance = ck.acceptance === 'pending';
    const liveOrchestrator = await port.getPdcaOrchestrator(taskId);
    if (liveOrchestrator && !pendingAcceptance) {
      const { active } = await port.getPdcaStatusSets();
      if (status !== undefined && active.has(status)) {
        sendApiError(res, {
          status: 409,
          code: 'task_running',
          message: '任务正在运行，无需续跑',
          details: { taskId, status, phase },
        });
        return;
      }
    }
    const orchestrator =
      liveOrchestrator ?? (await port.getOrCreatePdcaOrchestrator(taskId));
    if (typeof orchestrator.resumeFromCheckpoint !== 'function') {
      sendError(res, new Error('编排器不支持续跑'), 501);
      return;
    }
    // 与 `/start` 同口径：异步执行，不阻塞 HTTP 响应（在飞期间重复调用走幂等分支）
    inFlightResumeTasks.add(taskId);
    void orchestrator
      .resumeFromCheckpoint(ck)
      .catch((e: unknown) => {
        void handleError(e, {
          module: 'pdca:handlers',
          action: 'resumeTask',
          context: { taskId },
        });
      })
      .finally(() => {
        inFlightResumeTasks.delete(taskId);
      });
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ taskId, status: 'resuming', replanPending }));
    broadcastEvent('pdca:resumed', { taskId });
  } catch (e) {
    sendError(res, e instanceof Error ? e : new Error(String(e)), 500);
  }
}

/**
 * 1-5 P2（2026-09-04）：由 checkpoint steps 快照推导 progress 读模型。
 * 仅统计已知状态（completed/running/failed/cancelled），其余归入 pending；
 * 非数组/空数组返回 undefined（调用方据此省略 progress，不编造进度）。
 */
export function deriveCheckpointProgress(
  steps: Array<Record<string, unknown>>
):
  | {
      total: number;
      pending: number;
      running: number;
      completed: number;
      failed: number;
      cancelled: number;
      percent: number;
      artifacts: number;
      artifactGated: boolean;
    }
  | undefined {
  const total = steps.length;
  if (total === 0) return undefined;
  let completed = 0;
  let running = 0;
  let failed = 0;
  let cancelled = 0;
  for (const s of steps) {
    const st = s.status;
    if (st === 'completed') completed++;
    else if (st === 'running') running++;
    else if (st === 'failed') failed++;
    else if (st === 'cancelled') cancelled++;
  }
  // LRO-12（2026-10-26）：与 `TaskOrchestrator.getPlanProgress` **同一口径** ——
  // 进度只由产物存在性推进：已采集台账（数组）但为空的完成步不计数；
  // 未采集（undefined，旧存档/快速路径）沿旧口径。两份公式不一致会导致
  // "内存态 0% / checkpoint 态 100%"的诡异切换。
  const artifactPaths = new Set<string>();
  let artifactBackedCompleted = 0;
  for (const s of steps) {
    const arts = Array.isArray(s.artifacts)
      ? (s.artifacts as string[])
      : undefined;
    if (arts) for (const p of arts) artifactPaths.add(p);
    if (s.status !== 'completed') continue;
    // 2026-11-08：与 `TaskOrchestrator.getPlanProgress` 同口径 —— 空台账但有**成功工具
    // 证据**的完成步同样计数（只读/校验步天然无产物，不能被产物门永久压住）。
    const outcomes = s.toolOutcomes as { successCount?: number } | undefined;
    if (
      arts === undefined ||
      arts.length > 0 ||
      (outcomes?.successCount ?? 0) > 0 ||
      // 2026-12-05：与 `TaskOrchestrator.getPlanProgress` 同口径 —— 文本交付完成步计数
      s.textDeliverable === true
    ) {
      artifactBackedCompleted++;
    }
  }
  return {
    total,
    pending: total - completed - running - failed - cancelled,
    running,
    completed,
    failed,
    cancelled,
    percent: Math.round((artifactBackedCompleted / total) * 100),
    artifacts: artifactPaths.size,
    // 与 TaskOrchestrator 同口径：有完成步因零产物未计入 ⇒ 被门压住
    artifactGated: artifactBackedCompleted < completed,
  };
}

/**
 * 中止正在运行的长程任务（2026-11-08，真机 `pdca_mw7qg094`）。
 *
 * 此前**没有**任何 HTTP 入口能停掉在飞的 PDCA：`POST /v1/plans/:id/abort` 只作用于
 * `TaskOrchestrator` 的独立计划，动不了 LRO 编排器里的循环（真机：任务在
 * execute/review 之间反复 replan、进度从 2/2 掉回 0/2，只能等 maxIteration 自然耗尽）。
 *
 * 语义：
 * - 无检查点 ⇒ 404；
 * - 已终态 ⇒ 409 `already_terminal`（不重复中止）；
 * - 内存里没有在飞编排器（进程重启后）⇒ **就地落终态**并广播（P2-E，见下）；
 * - 成功 ⇒ 调用 `orchestrator.abort()` 并落 `phase/status=abort, abortedBy=user_abort`。
 */
export async function handlePdcaAbortTask(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    const port = await getCoreAPI().getTaskOpsPort();
    const ck = await port.readPdcaCheckpoint(taskId);
    if (!ck) {
      sendApiError(res, {
        status: 404,
        code: 'task_not_found',
        message: '任务不存在',
        details: { taskId },
      });
      return;
    }
    const statusSets = await port.getPdcaStatusSets();
    const status = ck.status as string | undefined;
    const phase = ck.phase as string | undefined;
    const terminal =
      (status !== undefined && statusSets.terminal.has(status)) ||
      (phase !== undefined && statusSets.terminalPhases.has(phase));
    if (terminal) {
      sendApiError(res, {
        status: 409,
        code: 'task_already_terminal',
        message: '任务已终止，不可重复中止',
        details: { taskId, status, phase },
      });
      return;
    }

    const orchestrator = await port.getPdcaOrchestrator(taskId);
    if (!orchestrator?.abort) {
      /**
       * P2-E（2026-11-24，真机 `pdca_mwupjxor`）：内存里没有在飞编排器 **不等于** 可以把
       * 任务晾在"运行中"。原实现直接回 409 `not_running`，而 checkpoint 仍是
       * `phase=running/status=started` ⇒ 用户点中止后任务一直显示运行中，直到下次启动
       * 扫描按 `startup_scan` 收口（与"用户主动中止"的真实原因也不一致）。
       *
       * 现口径：无循环可停 ⇒ **就地落终态**（`abortedBy=user_abort`）+ 同步 workitem +
       * 广播 `pdca:stage:complete(cancelled)`（前端徽标/抽屉据此进入终态），响应标注
       * `checkpointOnly`。
       * 不发会话回执：无编排器即无 `onTaskMessage` 通道；且 `emitPdcaInterruptedReceipts`
       * 对 `user_abort` 的文案是「用户拒绝」（阶段审批语境），此处是主动中止，语义不符。
       */
      const abortedCk = buildAbortedCheckpoint(ck, 'user_abort');
      await port.writePdcaCheckpoint(taskId, abortedCk);
      if (ck.workItemId) {
        await port.syncPdcaWorkItemStatus(taskId, 'abort');
      }
      _onAbortSettled({
        taskId,
        planId: typeof ck.planId === 'string' ? ck.planId : undefined,
        sessionId: typeof ck.sessionId === 'string' ? ck.sessionId : undefined,
        message: '用户中止',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          taskId,
          phase: 'abort',
          checkpointOnly: true,
        })
      );
      broadcastEvent('pdca:aborted', { taskId });
      return;
    }

    await orchestrator.abort();
    const abortedCk = buildAbortedCheckpoint(ck, 'user_abort');
    await port.writePdcaCheckpoint(taskId, abortedCk);
    if (ck.workItemId) {
      await port.syncPdcaWorkItemStatus(taskId, 'abort');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, taskId, phase: 'abort' }));
    broadcastEvent('pdca:aborted', { taskId });
  } catch (err) {
    sendError(res, err);
  }
}

export async function handlePdcaStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  taskId: string
): Promise<void> {
  try {
    let orchestrator: PdcaOrchestratorPort | null = null;
    try {
      orchestrator = await (
        await getCoreAPI().getTaskOpsPort()
      ).getPdcaOrchestrator(taskId);
    } catch (err) {
      // 模块加载失败或无 orchestrator

      handleError(err, {
        module: 'infrastructure:http:handlers:pdca-handlers',
        action: 'orchestratorModuleFailed',
      });
    }
    if (!orchestrator) {
      // 回退到检查点文件（1-5 P2，2026-09-04）：不再原样返回扁平 checkpoint，
      // 构造与 getStatus() 对齐的读模型——plan/progress 由快照 steps 推导（原样透传），
      // 无 steps 时省略 plan/progress（不编造），checkpoint 不存在时保持原空态。
      const ck = await (
        await getCoreAPI().getTaskOpsPort()
      ).readPdcaCheckpoint(taskId);
      if (!ck) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ taskId, phase: 'none', planId: '', lifecycle: [] })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          buildCheckpointStatusView(taskId, ck as Record<string, unknown>)
        )
      );
      return;
    }
    const status = orchestrator.getStatus() as unknown as Record<
      string,
      unknown
    >;
    // 2026-11-07（真机）：跨重启后的审批路径会用 `getOrCreatePdcaOrchestrator` 建一个
    // **空实例**（无 plan / planId，phase 默认 'plan'）。一旦它存在，本接口就不再回退
    // 检查点 ⇒ UI 从「真实阶段 + 步骤清单」退化为「plan + 空」（真机 `pdca_mw6bpgs5`
    // 拒绝后实测）。内存实例没装载计划 ⇒ 不携带比检查点更多的信息，按检查点读模型返回。
    if (!status.plan) {
      const ck = await (
        await getCoreAPI().getTaskOpsPort()
      ).readPdcaCheckpoint(taskId);
      if (ck) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            buildCheckpointStatusView(
              taskId,
              ck as Record<string, unknown>,
              typeof status.phase === 'string' ? status.phase : undefined
            )
          )
        );
        return;
      }
    }
    // 2026-11-08（真机 `pdca_mw6rx5kr`）：escalate 收尾只把 replan 事实写进检查点
    // （内存 phase 仍为 `execute`，属半自动 replan 的既有语义）⇒ 内存读模型这里补合并，
    // 否则"待重规划"的任务与"仍在执行"的任务在接口上完全同形。
    const ckForReplan = await (
      await getCoreAPI().getTaskOpsPort()
    ).readPdcaCheckpoint(taskId);
    if (ckForReplan) {
      if (typeof ckForReplan.replanPending === 'boolean') {
        status.replanPending = ckForReplan.replanPending;
      }
      if (typeof ckForReplan.replanFailCount === 'number') {
        status.replanFailCount = ckForReplan.replanFailCount;
      }
      // §60.4②（2026-11-10）：同一缺陷重复早停的事实（结论可查，不只靠会话回执）
      if (typeof ckForReplan.defectRepeatCount === 'number') {
        status.defectRepeatCount = ckForReplan.defectRepeatCount;
      }
      if (typeof ckForReplan.defectSummary === 'string') {
        status.defectSummary = ckForReplan.defectSummary;
      }
      if (typeof ckForReplan.stopReason === 'string') {
        status.stopReason = ckForReplan.stopReason;
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(withProgressIteration(status)));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 给 `progress` 补上 `iteration`（2026-11-08，真机 `pdca_mw7qg094`）。
 *
 * 现象：任务在 `execute → review → execute` 之间反复迭代，**每次迭代都会重新规划**，
 * 步骤计数随之重置 ⇒ 接口上的 `completed/total` 从 `2/2` 掉回 `0/2`，看起来像"进度倒退"。
 * 接口本身没有撒谎（新计划确实 0/2），缺的是"这是第几轮"这一维度。
 *
 * 处置：把 `iteration`（以及已有 `replanPending`/`replanFailCount`）并入 `progress`，
 * 前端可显示「第 N 轮 · x/y」而不是让用户以为进度回退。**零语义变更**，纯附加字段。
 */
export function withProgressIteration(
  status: Record<string, unknown>
): Record<string, unknown> {
  const progress = status.progress as Record<string, unknown> | undefined;
  if (!progress) return status;
  // 2026-11-10（§60.4① 核查）：`0` = 尚未进入执行循环（plan 阶段）⇒ 不显示"第 0 轮"，
  // 与检查点口径一致（`loopIteration` 只在 >0 时落盘）。
  const iteration =
    typeof status.loopIteration === 'number' && status.loopIteration > 0
      ? status.loopIteration
      : undefined;
  if (iteration === undefined) return status;
  return { ...status, progress: { ...progress, iteration } };
}

/**
 * 检查点 → 状态读模型（与 `getStatus()` 字段对齐；无步骤快照时省略 plan/progress）。
 *
 * 2026-11-07：`phase` 优先取检查点；检查点无该字段（刚启动、尚未进阶段）时用内存阶段兜底。
 */
export function buildCheckpointStatusView(
  taskId: string,
  rec: Record<string, unknown>,
  fallbackPhase?: string
): Record<string, unknown> {
  const rawSteps = rec.steps;
  const steps =
    Array.isArray(rawSteps) && rawSteps.length > 0
      ? (rawSteps as Array<Record<string, unknown>>)
      : undefined;
  const plan = steps
    ? {
        id: (rec.planId as string) || taskId,
        description: (rec.description as string) ?? '',
        steps,
        // G5-D2（2026-11-18）：验收子态随读模型透出（内存路径的 `plan` 自带该字段；
        // 缺省 ⇒ `undefined`，JSON 序列化时省略，旧数据行为不变）
        acceptance: rec.acceptance as string | undefined,
      }
    : undefined;
  const baseProgress = steps ? deriveCheckpointProgress(steps) : undefined;
  // 同上：迭代维度（新计划计数会重置，需标出"第几轮"）
  const progress =
    baseProgress && typeof rec.loopIteration === 'number'
      ? { ...baseProgress, iteration: rec.loopIteration }
      : baseProgress;
  /**
   * P2-F（2026-11-24，真机 `pdca_mwupjxor`）：阶段链（`StageOrchestrator`）把进度放在
   * 顶层 `stages[]`，本读模型此前只认 `steps` ⇒ 前端拿到"无步骤快照"空态，
   * 「唯一详情来源」对阶段链等于没有详情。这里**原样透出** `stages`/`currentStage`
   * （不改结构、不推导新字段）；无 stages 时省略（旧数据行为不变）。
   */
  const rawStages = rec.stages;
  const stages =
    Array.isArray(rawStages) && rawStages.length > 0
      ? (rawStages as Array<Record<string, unknown>>)
      : undefined;
  return {
    taskId,
    planId: (rec.planId as string) ?? '',
    phase: (rec.phase as string) ?? fallbackPhase ?? 'none',
    status: (rec.status as string) ?? 'unknown',
    description: (rec.description as string) ?? '',
    plan,
    progress,
    ...(stages
      ? { stages, currentStage: rec.currentStage as string | undefined }
      : {}),
    workItemId: rec.workItemId,
    workspaceId: rec.workspaceId,
    projectId: rec.projectId,
    sessionId: rec.sessionId,
    totalTokens: rec.totalTokens,
    // 2026-11-10（§60.4① 核查）：与内存投影对齐 —— 内存 `getStatus()` 同时给顶层
    // `loopIteration` 与 `progress.iteration`，检查点读模型原先只有后者（字段不一致）
    loopIteration: rec.loopIteration,
    // 2026-11-08（真机 `pdca_mw6rx5kr`）：escalate 终态会把 phase 保持 `execute`（半自动
    // replan 语义）⇒ 只靠 phase/progress 看，任务与"仍在跑"无法区分。把 replan 事实透出，
    // 调用方才能显示"待重规划 / 已转人工"。
    replanPending: rec.replanPending,
    replanFailCount: rec.replanFailCount,
    // §60.4②（2026-11-10）：缺陷重复闸门的结论（跨重启后同样可见）
    defectRepeatCount: rec.defectRepeatCount,
    defectSummary: rec.defectSummary,
    stopReason: rec.stopReason,
    source: 'checkpoint',
  };
}

/**
 * 获取 PDCA 审计报告
 */
