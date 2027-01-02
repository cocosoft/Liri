// MIT License
// Copyright (c) 2026 190615273@qq.com

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getOTelTracing } from '@openliri/infra/monitoring/otel';
import { resolveDataDir } from '@openliri/infra/environment';
import { configManager } from '@openliri/infra/config';
import { PlanDrivenLoop } from '@modules/tasks';
// P0-1（2026-11-10，demand 准入门）：PDL 快路径的交付留存（与 LRO 同一实现）
import { persistDemandDeliveryText } from '@modules/tasks';
import type {
  PlanDrivenLoopResult,
  PlanDrivenLoopConfig,
  // P3-2（2026-11-17）：进度回写外移后需要步骤进度类型
  PlanProgress,
  // P2（2026-11-04，方案 §3.3）：阶段链继承的任务策略快照类型
  TaskPolicySnapshot,
} from '@modules/tasks';
import type { AIProvider, ChatMessage, ToolDefinition } from '@modules/ai';
import { registerPlanLoop, unregisterPlanLoop } from '../planAbortRegistry.js';
import { createChatManagerTAORDeps } from '@modules/query';
// P2-2（2026-11-06）：计划源合成（短指令 + 助手计划正文）
import { buildPdcaPlanSource } from './planSource';
// S2（2026-12-11）：接管轮的回合边界复用 `chat/services/turnRuntime`（唯一实现，不手写 turn 事件）
import {
  TURN_FINISH_REASONS,
  // P1-C1（2026-12-11）：收尾判定改走唯一判定点，不再自建映射
  decideTurnEnd,
  type TurnEndInfo,
  type TurnHandle,
} from '../services/turnRuntime';
// `awaiting_approval` 的唯一事实源（状态词汇棘轮：禁止裸字面量）
import { TRANSIENT_AWAITING_APPROVAL } from '../services/ToolExecutionService';
import { pitfallRegistry } from '@modules/tasks';
// A7（2026-10-01）：研究编排改经 query 侧唯一装配点（不再直接构造编排器实例）
import { runResearchOrchestration } from '@modules/query';
import type { ResearchCallModel } from '@modules/query';
import type { TAORLoop } from '@modules/query';
import type { ChatSession } from '@modules/session/types/session.js';
import { MessageService } from '../services/MessageService.js';
import { WorkItemStore } from '../../workspace/WorkItemStore.js';
import { createProjectStore } from '../../workspace/ProjectStore.js';
// T2-8 / `✅-17`（2026-10-13）：编排域只读投影（形态 A）
import { publishOrchestrationProjection } from '@openliri/infra/state/engine/orchestrationProjection';
// P1-1 补线（2026-12-04）：PDL 快速路径的循环台账
import {
  getLoopRunStore,
  type LoopStopReason,
} from '@openliri/infra/system/loopRuns';
// 2026-12-06：任务完成总结（把步骤/阶段产出压成用户可读要点）
import { buildCompletionSummary, summarizeTaskOutput } from '@modules/tasks';

const logger = getLogger('chat:pdcaLauncher');

import {
  looksLikeSerializedJson,
  type PdcaTerminalSnapshot,
  buildPdcaTerminalSnapshot,
  buildPdcaTurnEndInfo,
  type PdcaLauncherDeps,
  formatPdcaModeHint,
  formatPdcaTerminalNotice,
  planTerminalReason,
  recordPlanLoopRun,
  mapPlanLoopStopReason,
  buildPlanLoopTerminalPatch,
  buildPlanLoopTerminalNotice,
} from './pdcaLauncherHelpers';
import { PdcaLauncherLaunchBase } from './pdcaLauncherLaunchBase';
import { resolveSessionModel } from '../services/sessionModelResolution';
export {
  looksLikeSerializedJson,
  buildPdcaTerminalSnapshot,
  buildPdcaTurnEndInfo,
  formatPdcaModeHint,
  formatPdcaTerminalNotice,
  planTerminalReason,
} from './pdcaLauncherHelpers';
export type {
  PdcaTerminalSnapshot,
  PdcaLauncherDeps,
} from './pdcaLauncherHelpers';
/**
 * PDCA 启动器
 * 提取自 ChatManager._launchImplicitPdca（L2964-L3079，115 行）
 *
 * 职责：在项目上下文中，自动启动 PlanDrivenLoop 或 PDCA 编排器
 */
export class PdcaLauncher extends PdcaLauncherLaunchBase {
  constructor(deps: PdcaLauncherDeps) {
    super(deps);
  }

  /**
   * P0-3（2026-09-06，Teamwork）：研究模式——候选生成 + 对抗批评编排。
   *
   * 触发：ChatManager 分流（研究型意图 hasResearchIntent && feature COMPETITIVE_STRATEGY），
   * 复用本 launcher 的 TAOR deps 组装 callModel，组合既有模块不引新运行时：
   * 候选生成（ParallelAgentScheduler 多视角并行）→ 对抗批评（VerifierAgent 逐一）→
   * BEST_SELECTION 收敛；被驳候选 objection 保留并随结果回写（失败路线不丢弃）。
   * 结果以 assistant 消息回写会话（taskType 'research'），不占用 PDCA 阶段链。
   */
  async launchResearch(
    projectId: string,
    description: string,
    sessionId: string,
    userMessage?: string
  ): Promise<void> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('chat:researchLaunch', {
      'session.id': sessionId,
      'project.id': projectId,
    });
    const taskId = `research_${Date.now().toString(36)}`;
    const report = (text: string) => {
      this.deps.persistMessage(
        sessionId,
        this.deps.messageService.createAssistantMessage(text, {
          sessionId,
          metadata: { taskId, isTaskMessage: true, taskType: 'research' },
        })
      );
    };
    try {
      report(
        '🔬 研究模式已启动：生成多视角候选方案并逐一对抗评审，被驳路线 objection 会保留。完成后结论将呈现于此。'
      );
      const sessionModel = await resolveSessionModel(
        this.deps.sessionMap.get(sessionId)
      );
      const taorContext = this.deps.buildTAORContext(
        sessionId,
        [],
        sessionModel ? { model: sessionModel } : undefined
      );
      const taorDeps = createChatManagerTAORDeps(taorContext);
      // 研究编排的轻量 callModel：剥掉 TAOR deps 的 type 字段，只透传 content
      const callModel: ResearchCallModel = async function* (messages, signal) {
        for await (const chunk of taorDeps.callModel(
          messages as ChatMessage[],
          signal
        )) {
          if (chunk.content) yield { content: chunk.content };
        }
      };

      // A7（2026-10-01）：装配点收敛 —— 构造/默认值（perspectiveCount=2 成本护栏）
      // 归 `runResearchOrchestration`，本处只供上下文相关件（callModel + pitfall 落点）
      const result = await runResearchOrchestration(
        userMessage || description,
        new AbortController().signal,
        {
          callModel,
          // Teamwork P2b：REJECT 批评 → pitfall 注册表（P1-2 写点）
          recordPitfall: (rec) =>
            pitfallRegistry.record({
              description: rec.description,
              error: rec.error,
              source: 'verifier',
              contextSig: rec.contextSig ?? taskId,
            }),
        }
      );

      const objectionBlock = (label: string) =>
        result.rejected
          .map(
            (r) => `- 【${r.perspective}】${label}：${r.objections.join('；')}`
          )
          .join('\n');

      if (result.success && result.content.trim()) {
        report(result.content);
        if (result.rejected.length > 0) {
          report(
            `（对抗评审备注：${result.approved.length} 份候选通过，${result.rejected.length} 份被驳）\n被驳路线 objection 保留：\n${objectionBlock('被驳原因')}`
          );
        }
      } else if (result.rejected.length > 0) {
        report(
          `候选方案均未通过对抗评审。被驳路线 objection：\n${objectionBlock('被驳原因')}\n\n可调整任务表述后重试，或改用普通提问模式。`
        );
      } else {
        report(
          '候选生成失败（模型未返回有效候选），未进入对抗评审。可重试或改用普通提问模式。'
        );
      }
      logger.info('研究模式完成', {
        taskId,
        sessionId,
        candidateCount: result.stats.candidateCount,
        approvedCount: result.stats.approvedCount,
        rejectedCount: result.stats.rejectedCount,
      });
    } catch (err) {
      await handleError(err, {
        module: 'chat:pdcaLauncher',
        action: 'launchResearch',
        context: { taskId, projectId, sessionId },
      });
      report(
        `研究模式执行失败（${String(err).slice(0, 200)}）。已保留错误上下文，可重试。`
      );
    } finally {
      try {
        otel.endSpanSafe(span);
      } catch {
        /* span 可能已结束 */
      }
    }
  }
}
