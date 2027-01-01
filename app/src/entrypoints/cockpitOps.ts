/**
 * 驾驶舱端口实现（P39-b-2，2026-11-02）
 *
 * 为什么单列：`domainSnapshotOps.ts` 已 1983 行（R04-001 上限 2000）⇒ 新端口实现独立成文件，
 * 由 `getTaskOpsPort()` 以对象展开合并。
 *
 * 分层（R00-001）：2026-12-27（P1-2 切片 16）迁至入口层 `entrypoints/`，
 */
import type {
  CockpitHistoryDto,
  CockpitSnapshotDto,
  CockpitTakeoverCandidateDto,
  PdcaDecisionRowDto,
} from '@openliri/service/runtime/api/taskOpsPorts';
import { getExecutionStore } from '@openliri/service/execution';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:cockpit');

/** 驾驶舱端口（并入 `TaskOpsPort`） */
export interface CockpitOpsPort {
  getCockpitSnapshot(): Promise<CockpitSnapshotDto>;
  getCockpitHistory(workItemId: string): Promise<CockpitHistoryDto | null>;
  getCockpitTakeoverCandidate(
    workItemId: string
  ): Promise<CockpitTakeoverCandidateDto>;
}

export interface CockpitOpsDeps {
  /** 审计链：读取 pdca_decision 审计行（缺省 ⇒ 历史中 decisions 为空数组） */
  listDecisionRows?: (limit: number) => Promise<PdcaDecisionRowDto[]>;
}

/** 构造端口实现（无状态；app 侧单例由 `@modules/tasks` 自身持有） */
export function createCockpitOps(deps: CockpitOpsDeps = {}): CockpitOpsPort {
  const tasksModule = async () => import('@modules/tasks');

  const findWorkItem = async (
    workItemId: string
  ): Promise<Record<string, unknown> | null> => {
    const tasks = await tasksModule();
    const rows = await tasks.listPdcaWorkItems();
    return rows.find((row) => String(row.id ?? '') === workItemId) ?? null;
  };

  return {
    async getCockpitSnapshot(): Promise<CockpitSnapshotDto> {
      const tasks = await tasksModule();
      const items = await tasks.loadCockpitItems({
        listWorkItems: () => tasks.listPdcaWorkItems(),
        listAssignments: (id) => tasks.listTicketAssignments(id),
        isEndedStatus: (status) => tasks.PDCA_TERMINAL_STATUSES.has(status),
      });

      // P37（2026-11-02）：面板四条件 —— 只有「未解决 + 仍是最新 + 未 dismiss +
      // Thread 不在排队/评估中」的工作项才进入 `person:answer`。
      // busy = 最新派工处于 pending/running（排队或执行中，不打断人）。
      const busyTicketIds = items
        .filter((item) => {
          const state = item.facts.latestAssignment?.state;
          return state ? tasks.isActiveAssignmentState(state) : false;
        })
        .map((item) => item.id);
      let actionable = new Set<string>();
      try {
        const { inboxManager } =
          await import('@openliri/service/runtime/InboxManager');
        actionable = new Set(
          await inboxManager.listActionableTicketIds(busyTicketIds)
        );
      } catch (error) {
        // 观测面失败 ⇒ 按"无待答提示"降级，不影响其余分组
        logger.warn('驾驶舱读取 Inbox attention 失败（按无提示处理）', {
          error: String(error),
        });
      }

      const snapshot = tasks.buildCockpitSnapshot(
        tasks.markActionableAttention(items, actionable),
        Date.now()
      );
      const effects = tasks.toEffectCountsSummary(
        await tasks.getEffectCounts()
      );
      // O1-3：失败终态 effects + 主动通知 dropped 健康问题摘要（任一面读不到 ⇒ null，不伪造 0）
      const effectProblems = await tasks.getEffectProblems();
      let noticeProblems: typeof effectProblems = [];
      try {
        const { getActiveProactiveQueueProblems } =
          await import('@modules/proactive/ProactiveRuntime');
        noticeProblems = await getActiveProactiveQueueProblems();
      } catch (error) {
        logger.warn('驾驶舱读取 proactive 健康问题失败（按不可读处理）', {
          error: String(error),
        });
        noticeProblems = null;
      }
      const effectProblemSummary =
        effectProblems === null || noticeProblems === null
          ? null
          : [...effectProblems, ...noticeProblems].slice(0, 20);
      let inboxPending: Array<{
        id: string;
        type: string;
        title: string;
        message?: string;
        sessionId: string;
        createdAt: number;
        metadata?: Record<string, unknown>;
      }> = [];
      try {
        const { inboxManager, INBOX_STATUS_PENDING } = await import(
          '@openliri/service/runtime/InboxManager'
        );
        const listed = await inboxManager.list({
          status: INBOX_STATUS_PENDING,
          limit: 50,
          offset: 0,
        });
        inboxPending = listed.items.map((item) => ({
          id: item.id,
          type: item.type,
          title: item.title,
          ...(typeof item.message === 'string' && item.message
            ? { message: item.message }
            : {}),
          sessionId: item.sessionId,
          createdAt: item.createdAt,
          ...(item.metadata ? { metadata: item.metadata } : {}),
        }));
      } catch (error) {
        logger.warn('驾驶舱读取 Inbox 注意力项失败（按无待办处理）', {
          error: String(error),
        });
      }
      const workItemTaskIds = new Map<string, string>();
      try {
        const checkpoints = await tasks.getPdcaCheckpointIndex();
        for (const ck of checkpoints.values()) {
          if (
            typeof ck.workItemId === 'string' &&
            typeof ck.taskId === 'string' &&
            ck.workItemId &&
            ck.taskId
          ) {
            workItemTaskIds.set(ck.workItemId, ck.taskId);
          }
        }
      } catch (error) {
        logger.warn('驾驶舱读取 PDCA checkpoint 索引失败（动作按钮不可用）', {
          error: String(error),
        });
      }
      const attention = tasks.buildCockpitAttention({
        groups: snapshot.groups,
        inboxItems: inboxPending,
        ...(effectProblemSummary
          ? {
              systemProblems: effectProblemSummary.map((p) => ({
                kind: p.kind,
                key: p.key,
                attempts: p.attempts,
                ...(p.lastError ? { lastError: p.lastError } : {}),
                updatedAt: p.updatedAt,
              })),
            }
          : {}),
        workItemTaskIds,
      });
      return {
        generatedAt: snapshot.generatedAt,
        groups: snapshot.groups.map((group) => ({
          key: group.key,
          label: group.label,
          items: group.items.map((item) => ({ ...item })),
        })),
        metrics: { ...snapshot.metrics },
        effects,
        effectProblems: effectProblemSummary,
        attention: attention.map((item) => ({ ...item })),
      };
    },

    async getCockpitHistory(
      workItemId: string
    ): Promise<CockpitHistoryDto | null> {
      const row = await findWorkItem(workItemId);
      if (!row) return null;

      const tasks = await tasksModule();
      const [assignments, executions] = await Promise.all([
        tasks.listTicketAssignments(workItemId),
        getExecutionStore().listByWorkItem(workItemId),
      ]);

      const workItem = {
        id: workItemId,
        ...(typeof row.title === 'string' ? { title: row.title } : {}),
        ...(typeof row.description === 'string' && row.description
          ? { description: row.description }
          : {}),
        status: String(row.status ?? ''),
        ...(typeof row.updatedAt === 'number'
          ? { updatedAt: row.updatedAt }
          : {}),
        ...(typeof row.workspaceDir === 'string'
          ? { workspaceDir: row.workspaceDir }
          : {}),
        ...(typeof row.sessionId === 'string'
          ? { sessionId: row.sessionId }
          : {}),
      };

      const history = tasks.buildCockpitHistory({
        workItem,
        assignments,
        executions: executions.map((execution) => ({
          executionId: String(execution.executionId),
          status: String(execution.status),
          startedAt: execution.startedAt,
          ...(execution.updatedAt ? { updatedAt: execution.updatedAt } : {}),
          ...(execution.sessionId ? { sessionId: execution.sessionId } : {}),
          ...(execution.workspaceDir
            ? { workspaceDir: execution.workspaceDir }
            : {}),
        })),
      });

      let decisions: CockpitHistoryDto['decisions'] = [];
      try {
        if (deps.listDecisionRows) {
          const rows = await deps.listDecisionRows(200);
          const checkpoints = await tasks.getPdcaCheckpointIndex();
          let taskId: string | undefined;
          for (const ck of checkpoints.values()) {
            if (
              typeof ck.workItemId === 'string' &&
              ck.workItemId === workItemId &&
              typeof ck.taskId === 'string'
            ) {
              taskId = ck.taskId;
              break;
            }
          }
          decisions = tasks
            .selectWorkItemDecisions(rows, {
              ...(typeof row.sessionId === 'string'
                ? { sessionId: row.sessionId }
                : {}),
              ...(taskId ? { taskId } : {}),
            })
            .map((d) => ({ ...d }));
        }
      } catch (error) {
        logger.warn('驾驶舱读取决策审计轨迹失败（按空轨迹处理）', {
          workItemId,
          error: String(error),
        });
      }

      return {
        workItem: { ...history.workItem },
        assignments: history.assignments.map((a) => ({ ...a })),
        executions: history.executions.map((e) => ({ ...e })),
        decisions,
      };
    },

    async getCockpitTakeoverCandidate(
      workItemId: string
    ): Promise<CockpitTakeoverCandidateDto> {
      const row = await findWorkItem(workItemId);
      if (!row) return { itemFound: false };

      const tasks = await tasksModule();
      const assignments = await tasks.listTicketAssignments(workItemId);
      const sessionId = tasks.pickTakeoverSessionId({
        latestAssignmentSessionId: assignments.at(-1)?.sessionId,
        workItemSessionId:
          typeof row.sessionId === 'string' ? row.sessionId : undefined,
      });

      return {
        itemFound: true,
        ...(sessionId ? { sessionId } : {}),
      };
    },
  };
}
