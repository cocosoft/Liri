/**
 * PDCA 启动预热步骤（S0 搬运，2026-11-29）
 *
 * 原文位置：`main.ts` T1 尾（PDCA 检查点迁移 / 启动扫描 / 审批过期收口 / 留存清理）。
 *
 * ⚠️ 位置语义（原注释保留）：必须放在**模式分发之前** —— DAEMON 在 `launchDaemon()` 末尾永久
 * 挂起，`launch()` 尾部在 DAEMON 下永不执行。调用方（`main.ts`）保持该顺序。
 *
 * 整段是 **fire-and-forget**（`void (async () => …)()`），失败不阻断启动 —— 这里保持同样形态。
 */
import { configManager } from '@openliri/infra/config';

import type { BootStepDeps } from './bootStepTypes';

/** 启动 PDCA 预热（不阻塞启动；调用方不得 await） */
export function startPdcaPreheat(deps: BootStepDeps): void {
  const { logger } = deps;

  // 背景（台账「另案 ⑥」）：真实目录 3394 个 json，全量 `readFileSync`+`JSON.parse`
  // 首次 ≈1.1s（而每个 HTTP 请求都触发它）。GAI-3（2026-10-05）：检查点 / WorkItem 已迁入
  // `app.db`（SQLite）⇒ 启动时一次性**幂等迁移**历史 JSON（不删原文件、失败不阻断），
  // 迁移后再执行启动扫描（读 DB，不再逐文件解析）。整体不阻塞启动，失败也不影响主流程。
  void (async () => {
    try {
      const bridge = await import('../tasks/PdcaWorkItemBridge.js');
      // 1) 一次性幂等迁移：<pdca>/*.json → app.db（已存在则跳过）
      await bridge.migratePdcaCheckpointsFromJson();
      // 2) 启动扫描：把崩溃遗留的 started/running 标为 abort
      const { scanAndAbortStalePdcaTasks } =
        await import('../infrastructure/http/handlers/pdca-handlers.js');
      // C1（2026-09-30 D-103）：该扫描已改 `async`（端口 API 异步化）⇒ **必须 await**，
      // 以保持下方"留存清理在其之后"的既有次序约束（见紧邻注释）。
      const scanResult = await scanAndAbortStalePdcaTasks();
      // 2026-11-08（真机 `pdca_mw7d3dq3`）：崩溃遗留被标 abort ⇒ 必须留回执，
      // 否则会话停在半截且无任何结论（回执同时告知可续跑入口）。
      if (scanResult.abortedCheckpoints.length > 0) {
        const { emitPdcaInterruptedReceipts } = await import('@modules/tasks');
        emitPdcaInterruptedReceipts(scanResult.abortedCheckpoints);
      }
      // 2c) 2026-11-07（隐藏缺陷 #1）：审批卡过期 ⇒ 收口对应 PDCA 任务。
      // 卡已不可回复；若不收口，任务永久停在 stage_awaiting_approval，且
      // findExistingTask 会把该会话的幂等键永久锁死（同会话新任务恒返回旧 taskId）。
      const { onInboxItemsExpired } =
        await import('@openliri/service/runtime/InboxManager');
      const {
        abortPdcaAfterExpiry,
        convergeSessionAfterApprovalExpiry,
        reconcileStuckApprovalSessions,
        setStageApprovalHandler,
      } = await import('@openliri/service/runtime/inboxApproval');
      // P0（2026-11-24）：阶段审批卡（父链）落定 ⇒ app 侧阶段链续跑/中止。
      // 服务层不依赖 tasks 域（R00-001），处理器在入口装配。
      setStageApprovalHandler(async (input) => {
        const { settleStageApproval } =
          await import('../tasks/lro/stageApproval.js');
        await settleStageApproval(input);
      });
      // 2026-11-27：阶段链续跑实现经**端口**注册（`stageApproval` 不再直接 import
      // `StageOrchestrator` —— 那会与它静态 import 形成 2 节点环，CI `check:circular` 长期红）。
      const { setStageOrchestratorFactory } =
        await import('../tasks/lro/stageOrchestratorPort.js');
      const { StageOrchestrator, createDefaultStageRunner } =
        await import('../tasks/StageOrchestrator.js');
      setStageOrchestratorFactory((taskId) =>
        StageOrchestrator.fromCheckpoint(taskId, {
          runStage: createDefaultStageRunner(),
        })
      );
      // P2-E（2026-11-24）：abort 在「无在飞编排器」时就地落终态后，广播终态事件
      // （服务层不依赖 tasks 域 ⇒ 事件名/状态词由 tasks 侧封装，入口只做装配）。
      const { setPdcaAbortSettledHook } =
        await import('../infrastructure/http/handlers/pdca-handlers.js');
      const { notifyPdcaAbortSettled } =
        await import('../tasks/PdcaLiveEvents.js');
      setPdcaAbortSettledHook(notifyPdcaAbortSettled);
      onInboxItemsExpired((item) => {
        // 批次 5（2026-11-24）：子阶段被中止后，**当场**收口阶段链父检查点
        // （旧实现只 abort 子任务 ⇒ 父链停在 stage_awaiting_approval，等到下次重启
        //  才被孤儿扫描收口，并把归因误报为"进程重启"）。
        void (async () => {
          const abortedTaskId = await abortPdcaAfterExpiry(item);
          if (!abortedTaskId) return;
          const { closeOutStageChainAfterApprovalExpiry } =
            await import('../tasks/lro/stageChainExpiry.js');
          await closeOutStageChainAfterApprovalExpiry(abortedTaskId);
        })();
        // 2026-11-21：普通聊天会话的审批过期 ⇒ 收口到 idle（否则侧栏永久「待审批」）
        void convergeSessionAfterApprovalExpiry(item);
        // Q3（2026-11-30，真机 `session_mx1oo7p87e3cdfc741` / 计划 `plan_mx1p0xma_d0be`）：
        // 普通聊天审批过期 ⇒ 收口该会话「等待审批」的**计划**终态。否则计划停在
        // `running + paused`，下次启动又被 `plan-startup` 续跑，形成
        // 「唤醒 → 再等审批 → 过期 → 再唤醒」循环。
        // 判据与 `convergeSessionAfterApprovalExpiry` 一致：同会话仍有 pending 卡 ⇒ 先不动。
        void (async () => {
          if (item.type !== 'approval') return;
          if (
            item.source === 'pdca' ||
            typeof item.metadata?.pdcaTaskId === 'string' ||
            item.metadata?.approvalKind === 'stage'
          ) {
            return;
          }
          const { inboxManager, INBOX_STATUS_PENDING } =
            await import('@openliri/service/runtime/InboxManager');
          const remaining = await inboxManager.list({
            sessionId: item.sessionId,
            status: INBOX_STATUS_PENDING,
            limit: 1,
          });
          if (remaining.total > 0) return;
          const { taskOrchestrator } =
            await import('../tasks/TaskOrchestrator.js');
          const settled = taskOrchestrator.settlePlansAwaitingApproval(
            item.sessionId
          );
          if (settled > 0) {
            logger.info('审批卡过期 ⇒ 计划收口（等待审批终止）', {
              sessionId: item.sessionId,
              inboxId: item.id,
              settled,
            });
          }
        })().catch((err: unknown) => {
          logger.warn('审批卡过期收口计划失败（不影响会话收口）', {
            sessionId: item.sessionId,
            inboxId: item.id,
            error: String(err),
          });
        });
      });
      // 2026-11-21（真机复验）：历史遗留「卡已过期但状态仍 requires_action」一次性对账 ——
      // 收敛逻辑上线前过期的卡不会再触发上面的回调，徽标会永久挂住。
      void reconcileStuckApprovalSessions();
      // 2b) U-02（2026-10-19）：重启自动续跑（**默认关**，`PDCA_AUTO_RESUME=true` 开启）。
      // 仅恢复扫描刚标记 abort 的崩溃遗留任务（phase 非终态），数量受
      // `PDCA_AUTO_RESUME_LIMIT`（默认 3）约束；失败保留 `/goal resume` 人工入口。
      // 跨层调用放在 entry（R00-001）：infrastructure 扫描层只回传快照。
      if (
        configManager.env('PDCA_AUTO_RESUME') === 'true' &&
        scanResult.abortedCheckpoints.length > 0
      ) {
        const limitRaw = Number(configManager.env('PDCA_AUTO_RESUME_LIMIT'));
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 3;
        const { getOrCreateOrchestrator } = await import('@modules/tasks');
        const candidates = scanResult.abortedCheckpoints.slice(0, limit);
        logger.info('启动自动续跑：发现崩溃遗留任务', {
          total: scanResult.abortedCheckpoints.length,
          resuming: candidates.length,
          limit,
        });
        void (async () => {
          for (const ck of candidates) {
            const taskId = String(ck.taskId ?? '');
            if (!taskId) continue;
            try {
              await getOrCreateOrchestrator(taskId).resumeFromCheckpoint(ck);
              logger.info('启动自动续跑完成', { taskId });
            } catch (err) {
              logger.warn('启动自动续跑失败（保留 /goal resume 入口）', {
                taskId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        })();
      }
      // 3) 留存清理（仅"终态 + 超期 30 天"，非终态一律保留）
      //    ⚠️ **必须在启动扫描之后**：扫描刚给遗留任务刷新 `updatedAt` ⇒ 它们会因"新鲜"被保留，
      //    不会被"刚标完就删掉"。
      await bridge.prunePdcaCheckpoints();
    } catch {
      // @ignore-catch: 迁移/扫描/留存失败不影响主流程
    }
  })();
}
