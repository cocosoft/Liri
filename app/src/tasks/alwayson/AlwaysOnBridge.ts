/**
 * AlwaysOn 桥接器（U-02，2026-10-20 最小可用自主执行 v1 → v2）。
 *
 * 把「发一条内部消息 / 建一条专用会话 / 写报告 / 准备隔离区」这些**宿主能力**以函数形式注入
 * （由 entry 构造，遵守 R00-001：`tasks` 不直接依赖 `chat` / 文件系统入口），
 * 产出 `AlwaysOnRuntime` 需要的 4 阶段实现。
 *
 * v2（方案 §10.7 裁定，2026-10-20）：
 * - **执行前隔离**：git-worktree；脏仓/非 git ⇒ **跳过本轮并如实报告**（不直连项目目录）；
 * - **只留补丁**：隔离区改动导出 `.patch`，**不自动 apply**，由用户决定；
 * - **会话 cwd 按轮绑定**：执行前把 `metadata.workspacePath` 指向隔离区（复用同一会话）。
 *
 * 目标达成自评（2026-10-20 产品裁定启用）：执行收尾后由宿主注入的 `evaluateGoal`
 * 做一次**文本证据自评**（不看仓库 —— 本轮改动只在隔离区且未 apply），结果进报告；
 * 未注入 / 预算不足 / 解析失败 ⇒ `unverified`（不臆造达成）。
 *
 * 仍不做：并行；discovery 高风险或解析失败 ⇒ `null`（本次不执行）。
 */
import { cg3Log } from '../cg3Env';
import type {
  AlwaysOnRunTrigger,
  DiscoveryPlan,
  ExecutionResult,
} from './types';
import { parseAlwaysOnPlan } from './planParser';
import {
  formatGoalAchievementLine,
  unverifiedGoal,
  type AlwaysOnGoalEvaluation,
  type AlwaysOnGoalVerdict,
} from './goalEvaluator';
// P34：派工汇报状态与持久层的**同一套取值**（只引类型，不引入运行时依赖）
import type { ReportState } from '../ticketAssignmentStore';
// P1-1（2026-12-03）：AlwaysOn 每轮执行落 loop_runs（触发来源 = 系统调度）
import {
  getLoopRunStore,
  type LoopStopReason,
} from '@openliri/infra/system/loopRuns';

/** 用量汇总（只取桥接器关心的字段） */
export interface AlwaysOnUsage {
  totalTokens?: number;
  estimatedCostUsd?: number;
}

/** 发消息时的回调（由宿主转成 `SendMessageOptions.onToolCall/onUsage`） */
export interface AlwaysOnPromptHooks {
  onToolCall?: (phase: 'start' | 'end', toolName: string) => void;
  onUsage?: (usage: AlwaysOnUsage) => void;
}

/**
 * 隔离工作区句柄。
 *
 * 任务层**只透传、不解读** `ref`（worktree 路径/分支等宿主私有语义），
 * 以保证 `tasks` 不反向依赖 `workspaces` 实现细节。
 */
export interface AlwaysOnWorkspaceRef {
  /** 隔离区工作目录（本轮工具 cwd） */
  cwd: string;
  /** 策略标识（宿主给出，如 `git-worktree`） */
  strategy: string;
  /** 宿主私有句柄（至少含 `runId`），任务层原样回传 */
  ref: Record<string, unknown>;
}

/** `prepareWorkspace` 结果：`workspace` 与 `skippedReason` 必有其一 */
export interface AlwaysOnWorkspacePrepareResult {
  workspace?: AlwaysOnWorkspaceRef;
  /** 无法隔离的原因（如 `not_git_repo_or_dirty`）⇒ 本轮跳过，不做任何写操作 */
  skippedReason?: string;
}

/** `finishWorkspace` 结果 */
export interface AlwaysOnWorkspaceFinishResult {
  /** 改动导出为补丁后的落盘路径（无改动 / 导出失败 ⇒ undefined） */
  patchPath?: string;
  /** 补丁字符数（报告用；无改动 ⇒ 0） */
  diffBytes: number;
  /** 隔离区是否被保留（补丁导出失败/超长时为 true，避免成果丢失） */
  kept?: boolean;
  /** 收尾错误（不阻断报告） */
  error?: string;
}

/** 宿主注入依赖 */
export interface AlwaysOnBridgeDeps {
  projectId: string;
  projectName: string;
  projectPath: string;
  /**
   * P34（2026-11-02）：项目级**工作项 id**（同一项目的多轮运行共享一个 Ticket）。
   *
   * 缺省 ⇒ 回退 `plan.id`（保持既有测试/嵌入方的行为）；接入方传稳定 id 后，
   * 多轮运行成为同一 Ticket 下的多次 Assignment，驾驶舱可把它们聚合为一条。
   */
  workItemId?: string;
  /** 预算上限（来自 `AlwaysOnConfig.execution`） */
  limits: { maxToolCalls: number; timeoutMinutes: number };
  /** 建一条专用会话（幂等由宿主保证） */
  createSession: (project: { id: string; name: string }) => Promise<string>;
  /** 读取该项目上次使用的会话（跨重启复用；无记录 ⇒ undefined） */
  loadSession: (projectId: string) => Promise<string | undefined>;
  /** 记住该项目使用的会话（供下次启动复用） */
  saveSession: (projectId: string, sessionId: string) => Promise<void>;
  /**
   * 准备**本轮**隔离工作区（v2 P2）。
   *
   * 宿主实现：git-worktree 且工作区干净 ⇒ 返回 `workspace`；否则返回 `skippedReason`
   * （**不臆造隔离**，也不退回直连项目目录 —— 方案 §10.7 裁定 B）。
   */
  prepareWorkspace: (input: {
    projectPath: string;
    runId: string;
  }) => Promise<AlwaysOnWorkspacePrepareResult>;
  /**
   * 收尾：把隔离区改动**导出为补丁**（不自动 apply），再清理隔离区。
   * 导出失败/超长 ⇒ 宿主应保留隔离区并在结果里 `kept: true`（避免成果丢失）。
   */
  finishWorkspace: (
    workspace: AlwaysOnWorkspaceRef
  ) => Promise<AlwaysOnWorkspaceFinishResult>;
  /**
   * 把会话的工具 cwd 指向指定目录（写 `metadata.workspacePath` 并持久化）。
   *
   * 工具执行侧读的就是该字段（`ToolExecutionService` → `getSessionWorkspacePath`）。
   */
  setSessionWorkspace: (sessionId: string, cwd: string) => Promise<void>;
  /**
   * 发一条内部消息并返回助手最终文本。
   *
   * @param options.taskType 工具面收窄（经编排器 `metadata.taskType` 生效）：
   *   discovery 用 `'alwayson_discovery'`（只读面），execution 用 `'coding'`（可写面）
   * @param options.abortSignal 超时中止（宿主应映射到 `streamMessage` 的 `signal`）
   */
  sendPrompt: (
    sessionId: string,
    prompt: string,
    hooks: AlwaysOnPromptHooks,
    options?: { taskType?: string; abortSignal?: AbortSignal }
  ) => Promise<string>;
  /** 写报告并返回落盘路径 */
  writeReport: (planId: string, markdown: string) => Promise<string>;
  /**
   * 目标达成自评（可选；宿主实现负责**调模型**与预算门控）。
   *
   * 未注入 ⇒ 报告保持 `unverified（未做模型自评）`；注入后抛错/超时 ⇒ 同样
   * `unverified`（不阻断本轮报告，也**不**把异常当成"未达成"）。
   */
  evaluateGoal?: (input: {
    sessionId: string;
    goalSummary: string;
    planJson: string;
    success: boolean;
    toolCalls: number;
    errors: readonly string[];
    output: string;
    diffBytes?: number;
  }) => Promise<AlwaysOnGoalEvaluation>;
  /** 报告投递（主动通知；队列未启用/被门禁丢弃 ⇒ false） */
  notifyReport: (input: {
    /** 归属项目（稳定去重身份的一部分，避免不同项目互相吞消息） */
    projectId: string;
    planId: string;
    /** 需人介入的条件（成功 ⇒ 不调用本函数） */
    condition: AlwaysOnAttentionCondition;
    title: string;
    body: string;
    success: boolean;
  }) => Promise<boolean>;
  /**
   * P34（2026-11-02）：**派工（Assignment）生命周期记录**。
   *
   * 与 `notifyReport` 同层：任务层只产出事实，落库由宿主决定（未注入 ⇒ 不记录，
   * 既有部署零影响）。语义见参考实现 `docs/001-domain.md:36`：Assignment 独立于
   * 工作项生命周期，一个工作项先后可有多次派工。
   */
  recordAssignment?: (record: AlwaysOnAssignmentRecord) => Promise<boolean | void>;
}

/**
 * 派工记录载荷（`assignmentId` = 本轮计划 id，天然唯一）
 *
 * 词汇说明（`lint:state-ratchet`）：`pending/running/blocked/failed` 复用已登记词汇
 * （`task` 状态机），与 `ticketAssignmentStore` 的 `state`/`reportState` 同源；
 * 出现点按门禁提示 `--update` 收编基线。
 */
export interface AlwaysOnAssignmentRecord {
  assignmentId: string;
  workItemId: string;
  executor: 'alwayson';
  state: 'pending' | 'running' | 'ended';
  reportState?: ReportState;
  reportText?: string;
  /** 本轮实际使用的会话 id（供"工作项 → 会话 → 产物"反查） */
  sessionId?: string;
  /** O1-2：本轮隔离工作区目录（重启恢复时据此检查现场，避免重复外部动作） */
  workspacePath?: string;
  /** O1-2：本轮触发来源（system=后台调度，human=人类显式触发） */
  trigger?: AlwaysOnRunTrigger;
  startedAt: number;
  endedAt?: number;
}

/** O1-2：派工状态字面量单一事实源（供 entry/桥接侧引用，避免裸写状态词） */
export const ALWAYSON_ASSIGNMENT_STATE_PENDING: AlwaysOnAssignmentRecord['state'] =
  'pending';
export const ALWAYSON_ASSIGNMENT_STATE_RUNNING: AlwaysOnAssignmentRecord['state'] =
  'running';
export const ALWAYSON_ASSIGNMENT_STATE_ENDED: AlwaysOnAssignmentRecord['state'] =
  'ended';

/**
 * AlwaysOn 需要**人介入**的条件（2026-10-31 根因修复）。
 *
 * 背景：此前每次运行（成功也）都发一条「执行完成」通知，5 分钟一拍 × 25 个项目 ⇒
 * 671 条播报占满通知中心（95%）。运行记录本身已由 `reports/<planId>.md` 与
 * `run-logs/*.jsonl` 承载，通知只应承载"需要用户处理/知道的状态变化"。
 *
 * 取值刻意避开状态机词汇（`failed`/`blocked` 等，见 `stateMachineCatalog.ts`，
 * lint:state-ratchet）：这里是**通知条件**，不是会话/任务状态。
 */
export type AlwaysOnAttentionCondition =
  | 'exec-failed'
  | 'not-run'
  | 'goal-unmet';

/** 条件 → 通知标题后缀（极简、可预期） */
export const ATTENTION_LABEL: Readonly<
  Record<AlwaysOnAttentionCondition, string>
> = {
  'exec-failed': '需要关注（执行失败）',
  'not-run': '需要关注（本轮未执行）',
  'goal-unmet': '需要关注（目标未达成）',
};

/**
 * 判定本轮是否需要通知用户（**纯函数**）。
 *
 * 顺序：执行失败 → 被跳过（跳过原因，如 `not_git_repo_or_dirty`）→ 自评未达成。
 * 成功且目标达成 ⇒ `null`（不通知，报告已落盘）。
 */
export function resolveAttentionCondition(input: {
  success: boolean;
  skippedReason?: string;
  goalVerdict?: AlwaysOnGoalVerdict;
}): AlwaysOnAttentionCondition | null {
  if (!input.success) return 'exec-failed';
  if (input.skippedReason) return 'not-run';
  if (input.goalVerdict && input.goalVerdict !== 'achieved') {
    return 'goal-unmet';
  }
  return null;
}

/** 4 阶段实现（注入 `AlwaysOnRuntime`） */
export interface AlwaysOnBridge {
  discovery: () => Promise<DiscoveryPlan | null>;
  workspace: (plan: DiscoveryPlan) => Promise<string>;
  execution: (
    workspacePath: string,
    trigger?: AlwaysOnRunTrigger
  ) => Promise<ExecutionResult>;
  report: (result: ExecutionResult) => Promise<string>;
}

/**
 * P34（2026-11-02）：把"本轮结果"映射为派工**汇报状态**（纯函数）。
 *
 * 与 `resolveAttentionCondition` 同源的判据顺序：
 * 执行失败 → `failed`；未执行（工作区不可用/脏仓）→ `blocked`（等人处理环境）；
 * 自评未达成 → `blocked`；其余（成功且达成/未自评）→ `ready`。
 *
 * ⚠️ 不映射为 `waiting`：AlwaysOn 一轮结束即释放，不存在"等下一个 Trigger"的常驻态；
 * 该语义留给后续 Source 层（P35）。
 */
export function resolveAssignmentReportState(input: {
  success: boolean;
  skippedReason?: string;
  goalVerdict?: AlwaysOnGoalVerdict;
}): ReportState {
  if (!input.success) return 'failed';
  if (input.skippedReason) return 'blocked';
  if (input.goalVerdict === 'not_achieved') return 'blocked';
  return 'ready';
}

/** discovery 阶段的只读探针 prompt */
export function buildDiscoveryPrompt(
  projectName: string,
  projectPath: string
): string {
  return [
    '你是 AlwaysOn 自主执行器的「发现阶段」。',
    `项目：${projectName}（${projectPath}）。`,
    '**只读分析**，不要修改任何文件；输出**仅一段 JSON**，不要额外说明：',
    '{"summary":"一句话结论","actions":[{"type":"inspect|test|fix","description":"要做的事"}],"riskLevel":"low|medium|high"}',
    '约束：actions 1-5 条；把握不足或需要破坏性操作时 riskLevel 填 high。',
  ].join('\n');
}

/** execution 阶段 prompt（携带计划与预算） */
export function buildExecutionPrompt(
  projectPath: string,
  plan: DiscoveryPlan,
  limits: { maxToolCalls: number; timeoutMinutes: number }
): string {
  return [
    `按以下计划在项目 ${projectPath} 内执行。`,
    `预算：最多 ${limits.maxToolCalls} 次工具调用、${limits.timeoutMinutes} 分钟。`,
    `计划：${JSON.stringify(plan)}`,
    '要求：只做计划中的事；不得执行 git push / 发布 / 删除用户数据；',
    '结束后用一句话给出结果摘要。',
  ].join('\n');
}

/** 报告里的工作区口径（由桥接器从 prepare/finish 结果汇总） */
export interface AlwaysOnReportWorkspace {
  strategy?: string;
  cwd?: string;
  /** 本轮被跳过（未隔离）时的原因 */
  skippedReason?: string;
  /** 改动导出的补丁路径（**未自动应用**） */
  patchPath?: string;
  diffBytes?: number;
  /** 隔离区被保留（补丁导出失败） */
  kept?: boolean;
}

/** 生成报告 Markdown（与 `DiscoveryFire.report()` 的结构保持同族） */
export function buildReportMarkdown(
  projectName: string,
  plan: DiscoveryPlan,
  result: ExecutionResult,
  usage: AlwaysOnUsage,
  workspace?: AlwaysOnReportWorkspace,
  goal?: AlwaysOnGoalEvaluation
): string {
  const lines = [
    `# AlwaysOn Execution Report · ${projectName}`,
    '',
    `- **Plan**: ${plan.summary}`,
    `- **Actions**: ${plan.actions.length}`,
    `- **Success**: ${result.success}`,
    `- **Tool Calls**: ${result.toolCalls}`,
    `- **Duration**: ${result.durationMs}ms`,
    `- **Tokens**: ${usage.totalTokens ?? 0}${
      usage.estimatedCostUsd !== undefined
        ? `（≈$${usage.estimatedCostUsd.toFixed(4)}）`
        : ''
    }`,
    // 达成判定与"流程成功"分离：未自评 / 证据不足一律 `unverified`，避免把"没报错"读成"已达成"。
    formatGoalAchievementLine(goal),
  ];
  if (workspace) {
    if (workspace.skippedReason) {
      lines.push(
        `- **Workspace**: 未隔离（${workspace.skippedReason}）⇒ 本轮未执行写操作`
      );
    } else {
      const isSnapshot = workspace.strategy === 'snapshot-copy';
      lines.push(
        `- **Workspace**: ${workspace.strategy ?? 'isolated'}（${workspace.cwd ?? ''}）`
      );
      lines.push(
        workspace.patchPath
          ? `- **${isSnapshot ? 'Diff' : 'Patch'}**: ${workspace.patchPath}（${
              workspace.diffBytes ?? 0
            } bytes，**未自动应用**）`
          : `- **${isSnapshot ? 'Diff' : 'Patch'}**: 无改动`
      );
      if (workspace.kept) {
        lines.push(
          `- **${isSnapshot ? 'Snapshot Kept' : 'Worktree Kept'}**: ${
            workspace.cwd ?? ''
          }（${
            isSnapshot
              ? 'snapshot 模式不自动回灌，请到该目录取改动'
              : '补丁未导出，已保留待人工处理'
          }）`
        );
      }
    }
  }
  if (result.errors.length > 0) {
    lines.push('', '## Errors');
    for (const error of result.errors) lines.push(`- ${error}`);
  }
  if (result.output) lines.push('', '## Output', '', result.output);
  return lines.join('\n');
}

/**
 * 创建桥接器。`lastPlan` 由 discovery 写入、execution 读取 ——
 * 这是 `AlwaysOnRuntime.setExecutionFn(fn: (workspace) => …)` 签名所限（不传 plan），
 * 桥接器负责把两阶段粘起来；每项目一个桥接器实例，故不会串项目。
 */
export function createAlwaysOnBridge(deps: AlwaysOnBridgeDeps): AlwaysOnBridge {
  let sessionId: string | undefined;
  let lastPlan: DiscoveryPlan | null = null;
  let lastUsage: AlwaysOnUsage = {};
  /** 本轮隔离区（workspace 阶段写入，execution 收尾后清空） */
  let workspaceState: AlwaysOnWorkspaceRef | null = null;
  /** O1-2：当前轮触发来源（execution 入参，recordAssignment 写入 assignment.trigger） */
  let currentTrigger: AlwaysOnRunTrigger = 'system';
  /** 本轮未隔离的原因（跳过执行，仅报告） */
  let workspaceSkipReason: string | undefined;
  /** 本轮收尾结果（补丁导出 / 清理） */
  let finishState: AlwaysOnWorkspaceFinishResult | undefined;
  /** 报告用的工作区快照（收尾后 `workspaceState` 已清空，故单独留存） */
  let reportWorkspace: AlwaysOnReportWorkspace | undefined;
  /** 本轮目标达成自评（未评估 ⇒ undefined，报告按 `unverified` 陈述） */
  let lastGoal: AlwaysOnGoalEvaluation | undefined;
  /** P34：本轮派工开始时刻（`0` = 尚未开始；供 ended 记录复用） */
  let assignmentStartedAt = 0;
  /** P34：本轮实际使用的会话（execution 写入，report 读；每轮计划重置） */
  let turnSessionId: string | undefined;

  /**
   * P34：写一条派工记录（**未注入 ⇒ 静默跳过**；失败只告警，不影响编排）。
   *
   * 只记录事实，不做状态推导 —— stage 派生由 `ticketStage.ts` 在读侧计算。
   */
  const recordAssignment = async (
    state: 'pending' | 'running' | 'ended',
    extra: {
      reportState?: ReportState;
      reportText?: string;
      sessionId?: string;
      workspacePath?: string;
      endedAt?: number;
    } = {}
  ): Promise<boolean> => {
    const sink = deps.recordAssignment;
    const plan = lastPlan;
    if (!sink || !plan) return true;
    try {
      const admitted = await sink({
        assignmentId: plan.id,
        workItemId: deps.workItemId ?? plan.id,
        executor: 'alwayson',
        state,
        trigger: currentTrigger,
        startedAt: assignmentStartedAt || Date.now(),
        ...extra,
      });
      // O1-2：running 准入被拒（唯一 active Assignment / 槽位满）⇒ 调用方跳过本轮执行
      return admitted !== false;
    } catch (error) {
      // @ignore-catch — 派工记录失败：running 准入 fail-closed（不得绕过准入/槽位执行），
      // ended 等收尾记录失败不阻断报告流程。
      cg3Log('tasks:alwayson:bridge', 'warn', 'assignment:record-failed', {
        projectId: deps.projectId,
        planId: plan.id,
        state,
        error: error instanceof Error ? error.message : String(error),
      });
      return state !== ALWAYSON_ASSIGNMENT_STATE_RUNNING;
    }
  };

  const ensureSession = async (): Promise<string> => {
    if (sessionId) return sessionId;
    // v1.1：跨重启复用（映射由宿主持久化；无记录 ⇒ 新建并记住）
    const saved = await deps.loadSession(deps.projectId);
    if (saved) {
      sessionId = saved;
      return saved;
    }
    sessionId = await deps.createSession({
      id: deps.projectId,
      name: deps.projectName,
    });
    await deps.saveSession(deps.projectId, sessionId);
    return sessionId;
  };

  const discovery = async (): Promise<DiscoveryPlan | null> => {
    const sid = await ensureSession();
    // v2 P1：discovery 的读基准必须指向目标项目 —— 上轮执行可能把会话 cwd
    // 留在已被清理的 worktree 上，这里每轮复位到项目根（只读面，无副作用）。
    await deps.setSessionWorkspace(sid, deps.projectPath);
    const text = await deps.sendPrompt(
      sid,
      buildDiscoveryPrompt(deps.projectName, deps.projectPath),
      {},
      // 只读面：专用任务类 `alwayson_discovery`（仅 file_read + search 两类；
      // 不含 shell/file 写/session/channel/network）—— 见 `tools/toolCategories.ts`
      { taskType: 'alwayson_discovery' }
    );
    const planId = `alwayson-${deps.projectId}-${Date.now()}`;
    const plan = parseAlwaysOnPlan(text, planId);
    if (!plan) {
      cg3Log('tasks:alwayson:bridge', 'info', 'discovery:no-plan', {
        projectId: deps.projectId,
      });
      return null;
    }
    lastPlan = plan;
    // P34：新一轮计划 ⇒ 重置派工计时与会话（同一 plan 的重试不重置）
    assignmentStartedAt = 0;
    turnSessionId = undefined;
    cg3Log('tasks:alwayson:bridge', 'info', 'discovery:plan-ready', {
      projectId: deps.projectId,
      actions: plan.actions.length,
      riskLevel: plan.riskLevel,
    });
    return plan;
  };

  const workspace = async (plan: DiscoveryPlan): Promise<string> => {
    lastPlan = plan;
    workspaceState = null;
    workspaceSkipReason = undefined;
    finishState = undefined;
    reportWorkspace = undefined;

    // v2（方案 §10.7 裁定 B）：先隔离、后执行；脏仓/非 git ⇒ 跳过本轮，不直连项目目录。
    const prepared = await deps.prepareWorkspace({
      projectPath: deps.projectPath,
      runId: plan.id,
    });
    if (!prepared.workspace) {
      workspaceSkipReason = prepared.skippedReason ?? 'workspace_unavailable';
      reportWorkspace = { skippedReason: workspaceSkipReason };
      cg3Log('tasks:alwayson:bridge', 'info', 'workspace:skipped', {
        projectId: deps.projectId,
        reason: workspaceSkipReason,
      });
      return '';
    }

    workspaceState = prepared.workspace;
    reportWorkspace = {
      strategy: prepared.workspace.strategy,
      cwd: prepared.workspace.cwd,
    };
    cg3Log('tasks:alwayson:bridge', 'info', 'workspace:ready', {
      projectId: deps.projectId,
      strategy: prepared.workspace.strategy,
      cwd: prepared.workspace.cwd,
    });
    return prepared.workspace.cwd;
  };

  const execution = async (
    workspacePath: string,
    trigger: AlwaysOnRunTrigger = 'system'
  ): Promise<ExecutionResult> => {
    currentTrigger = trigger;
    const start = Date.now();

    /** P1-1：本轮执行收尾统一落 loop_runs（含提前返回的跳过分支） */
    const finish = (
      result: ExecutionResult,
      stopReason: LoopStopReason
    ): ExecutionResult => {
      void getLoopRunStore().record({
        loopType: 'alwayson',
        loopKey: deps.projectId,
        ...(turnSessionId ? { sessionId: turnSessionId } : {}),
        stopReason,
        triggerKind: 'system',
        startedAt: start,
        endedAt: Date.now(),
        metadata: {
          success: result.success,
          toolCalls: result.toolCalls,
          errors: result.errors.slice(0, 5),
        },
      });
      return result;
    };

    const plan = lastPlan;
    if (!plan) {
      return finish(
        {
          success: false,
          output: '',
          errors: ['missing-plan'],
          toolCalls: 0,
          durationMs: 0,
        },
        'loop_error'
      );
    }

    const ws = workspaceState;
    if (!workspacePath || !ws) {
      // 未隔离 ⇒ **不做任何写操作**（方案 §10.7 裁定 B），如实登记后进报告
      const reason = workspaceSkipReason ?? 'workspace_unavailable';
      lastGoal = unverifiedGoal('skipped:workspace', `本轮未执行（${reason}）`);
      cg3Log('tasks:alwayson:bridge', 'info', 'execution:skipped', {
        projectId: deps.projectId,
        reason,
      });
      return finish(
        {
          success: false,
          output: '',
          errors: [`workspace-skipped: ${reason}`],
          toolCalls: 0,
          durationMs: Date.now() - start,
        },
        'loop_blocked'
      );
    }

    let toolCalls = 0;
    let success = true;
    let output = '';
    lastUsage = {};
    lastGoal = undefined;
    const errors: string[] = [];

    // P34：派工进入执行态（记录 startedAt 供 ended 复用；未注入 ⇒ 不记录）
    assignmentStartedAt = assignmentStartedAt || start;

    const hooks: AlwaysOnPromptHooks = {
      onToolCall: (phase) => {
        if (phase === 'start') toolCalls += 1;
      },
      onUsage: (usage) => {
        lastUsage = {
          totalTokens: (lastUsage.totalTokens ?? 0) + (usage.totalTokens ?? 0),
          estimatedCostUsd:
            (lastUsage.estimatedCostUsd ?? 0) + (usage.estimatedCostUsd ?? 0),
        };
      },
    };

    const timeoutMs = deps.limits.timeoutMinutes * 60_000;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const sid = await ensureSession();
      turnSessionId = sid;
      // P34：会话确定后再记 running（记录里带上 sessionId，供产物归属反查）
      // O1-2：同时持久化 per-work workspacePath，重启恢复时据此检查现场；
      // 准入被拒（同一工作项已有 active 派工 / 槽位已满）⇒ 本轮不执行。
      const admitted = await recordAssignment('running', {
        sessionId: sid,
        ...(ws?.cwd ? { workspacePath: ws.cwd } : {}),
      });
      if (!admitted) {
        throw new Error(
          'admission-denied: 同一工作项已有活动派工或 worker 槽位已满，本轮跳过执行'
        );
      }
      // v2 P1：本轮工具 cwd = 隔离区（工具执行侧读 `metadata.workspacePath`）。
      await deps.setSessionWorkspace(sid, ws.cwd);
      output = await deps.sendPrompt(
        sid,
        buildExecutionPrompt(ws.cwd, plan, deps.limits),
        hooks,
        // 可写面：`coding` 任务白名单含 file/shell/code/search/network/…
        { taskType: 'coding', abortSignal: controller.signal }
      );
    } catch (error) {
      success = false;
      errors.push(
        timedOut
          ? `timeout: ${deps.limits.timeoutMinutes}min`
          : error instanceof Error
            ? error.message
            : String(error)
      );
    } finally {
      clearTimeout(timer);
    }

    if (toolCalls > deps.limits.maxToolCalls) {
      success = false;
      errors.push(`maxToolCalls exceeded: ${toolCalls}`);
    }

    // 收尾：导出补丁 + 清理隔离区（无论成败都导出，避免成果丢失）
    try {
      finishState = await deps.finishWorkspace(ws);
      reportWorkspace = {
        strategy: ws.strategy,
        cwd: ws.cwd,
        patchPath: finishState.patchPath,
        diffBytes: finishState.diffBytes,
        kept: finishState.kept,
      };
      if (finishState.error) {
        success = false;
        errors.push(`workspace-finish: ${finishState.error}`);
      }
      cg3Log('tasks:alwayson:bridge', 'info', 'workspace:finished', {
        projectId: deps.projectId,
        patchPath: finishState.patchPath,
        diffBytes: finishState.diffBytes,
        kept: finishState.kept === true,
      });
    } catch (error) {
      success = false;
      errors.push(
        `workspace-finish: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      workspaceState = null;
    }

    // 自评前置：会话 cwd 复位到**项目根**（隔离区已清理，原路径已不存在）。
    if (turnSessionId) {
      try {
        await deps.setSessionWorkspace(turnSessionId, deps.projectPath);
      } catch (error) {
        cg3Log('tasks:alwayson:bridge', 'warn', 'workspace:reset-cwd-failed', {
          projectId: deps.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 目标达成自评（宿主未注入 ⇒ 不评估，报告按 `unverified` 陈述）。
    // 失败/超时**不**阻断报告，也**不**把异常当成"未达成"。
    if (turnSessionId && deps.evaluateGoal) {
      try {
        lastGoal = await deps.evaluateGoal({
          sessionId: turnSessionId,
          goalSummary: plan.summary,
          planJson: JSON.stringify(plan),
          success,
          toolCalls,
          errors,
          output,
          ...(finishState?.diffBytes !== undefined
            ? { diffBytes: finishState.diffBytes }
            : {}),
        });
      } catch (error) {
        lastGoal = unverifiedGoal(
          'error:evaluate-failed',
          error instanceof Error ? error.message : String(error)
        );
      }
      cg3Log('tasks:alwayson:bridge', 'info', 'goal:evaluated', {
        projectId: deps.projectId,
        verdict: lastGoal.verdict,
        source: lastGoal.source ?? '',
      });
    }

    const result: ExecutionResult = {
      success,
      output,
      errors,
      toolCalls,
      durationMs: Date.now() - start,
    };
    cg3Log('tasks:alwayson:bridge', 'info', 'execution:done', {
      projectId: deps.projectId,
      success,
      toolCalls,
      durationMs: result.durationMs,
    });
    return finish(
      result,
      timedOut ? 'loop_timeout' : success ? 'loop_completed' : 'loop_error'
    );
  };

  const report = async (result: ExecutionResult): Promise<string> => {
    const plan = lastPlan;
    if (!plan) return '';
    const markdown = buildReportMarkdown(
      deps.projectName,
      plan,
      result,
      lastUsage,
      reportWorkspace,
      lastGoal
    );
    const path = await deps.writeReport(plan.id, markdown);
    cg3Log('tasks:alwayson:bridge', 'info', 'report:written', {
      projectId: deps.projectId,
      path,
    });
    // 主动通知（2026-10-31 根因修复）：**只在需要人介入时**通知；
    // 执行成功且目标达成 ⇒ 静默（报告已落盘，run-logs 也有记录）。
    const condition = resolveAttentionCondition({
      success: result.success,
      ...(reportWorkspace?.skippedReason
        ? { skippedReason: reportWorkspace.skippedReason }
        : {}),
      ...(lastGoal ? { goalVerdict: lastGoal.verdict } : {}),
    });
    // P34：派工结束（覆盖"工作区未隔离而未执行"的路径）；汇报状态与通知判据同源
    await recordAssignment('ended', {
      reportState: resolveAssignmentReportState({
        success: result.success,
        ...(reportWorkspace?.skippedReason
          ? { skippedReason: reportWorkspace.skippedReason }
          : {}),
        ...(lastGoal ? { goalVerdict: lastGoal.verdict } : {}),
      }),
      reportText: path,
      ...(turnSessionId ? { sessionId: turnSessionId } : {}),
      endedAt: Date.now(),
    });
    if (!condition) return markdown;
    try {
      await deps.notifyReport({
        projectId: deps.projectId,
        planId: plan.id,
        condition,
        title: `AlwaysOn · ${deps.projectName} ${ATTENTION_LABEL[condition]}`,
        body: [
          `计划：${plan.summary}`,
          `结果：${result.success ? '成功' : '失败'}`,
          `目标达成：${lastGoal ? lastGoal.verdict : 'unverified（未自评）'}${
            lastGoal?.reason ? `（${lastGoal.reason}）` : ''
          }`,
          ...(reportWorkspace?.skippedReason
            ? [`已跳过：${reportWorkspace.skippedReason}`]
            : []),
          `报告：${path}`,
        ].join('\n'),
        success: result.success,
      });
    } catch (error) {
      cg3Log('tasks:alwayson:bridge', 'warn', 'report:notify-failed', {
        projectId: deps.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return markdown;
  };

  return { discovery, workspace, execution, report };
}
