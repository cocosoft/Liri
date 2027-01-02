// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * stepExecution —— PDCA 单步执行主链（LRO 拆分批 U-22/S2b）
 *
 * **来源**：从 `LongRunningTaskOrchestrator.ts` 外移 `executeSingleStep`（562 行）。
 *
 * **职责（单一：执行一个 PlanStep 并落状态/证据/消息）**：
 *   ① TAORLoop 分支（真实工具执行 + 写后读回机械保障 + 安全拦截改道 steering）；
 *   ② 默认 executor 分支（无工具能力，仅有界重试 + 超限 escalate）；
 *   ③ 中止语义：按 cancelled 收尾，不重试、不告警。
 *
 * **行为等价**：执行提示词三段（步骤/验收/上次问题 + 三条硬约束）、日志文案与级别、
 * 工具安全语义（未注册 / 路径越界 / 安全拦截上限）、证据并入与升级路径**逐字未变**。
 */

import { getLogger } from '@openliri/infra/monitoring';
// 2026-11-28：计划执行轮「写前 pre-image」追踪（本链直调 tool.execute，不经 chat 执行服务）
import { trackPlanWriteBeforeExecute } from './planWriteTracking.js';
// P0-C 残留（2026-12-07）：产物正文作用域二次校验（回读本步写入的文件）
import {
  findMissingExpectedArtifacts,
  inspectArtifactRequirementScope,
} from './stepArtifacts.js';
// P0-A 残留（2026-12-07）：用户回合在飞时，计划步骤开始前让位
import { yieldBatchToUserTurn } from './executeRoundGuards.js';
// P2-3（2026-12-07）：大产物写入策略（与 PDL 步骤提示词共用同一事实源）
import { LARGE_ARTIFACT_WRITE_RULE } from './stepPromptAssembly.js';
import {
  PREDECESSOR_RESULT_MAX_CHARS,
  TASK_MESSAGE_MAX_CHARS,
} from './stepExecutionSupport.js';
import { isAbsolute, resolve } from 'node:path';
// #28（2026-10-30）：任务回写内容只取可读字段（工具结果契约类型，避免裸字面量）
import type { ToolResult } from '@openliri/infra/utils/toolContract';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import { isCommandToolName } from '@openliri/infra/utils/toolContract/toolRoles';
// R4（2026-11-17）：审批入参预览先去敏（与采样共用同一出口）
import { buildRedactedInputPreview } from '@openliri/infra/security';
// 2026-11-08（第三十八轮）：审批卡选项集的**唯一真源**（P0 三档），LRO 步骤卡不再自写一份
import {
  buildApprovalOptions,
  resolveRiskClass,
} from '@openliri/infra/permission';
// P2-1（2026-11-22，G5）：出参契约校验（纯函数；与 ToolExecutor / ToolRegistry 共用）
// 实现位于 infra（LRO 禁止直接 import `@modules/tools`）
import {
  validateToolOutputShape,
  buildOutputSchemaFailureResult,
} from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { resolveSessionWorkMode } from '@openliri/infra/utils/contracts/workMode';
import type { AgentIsolation } from '@modules/agent';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { createTAORLoopDeps } from '@modules/query';
import type { TAORLoop } from '@modules/query';
import {
  ToolUtils,
  TOOL_INPUT_INVALID_ERROR_CODE,
} from '@openliri/tool-base/utils/ToolUtils';

import {
  getToolRegistry,
  globalToolManager,
  findMissingRequiredParams,
  // F5（2026-11-22）：LRO 直调 `tool.execute` 的路径补齐统一超时 + 取消
  runWithToolDeadline,
} from '../../tools/index.js';
import type { Tool, ToolUseContext } from '../../tools/types/Tool.js';
import { emitPdcaLiveEvent } from '../PdcaLiveEvents';
import type { LifecyclePhase } from '../LifecycleTracker';
import { taskOrchestrator } from '../TaskOrchestrator';
import type { Plan, PlanStep } from '../TaskOrchestrator';
import { TaskStatus } from '../types';
import { EXECUTOR_ROLE, normalizeExecutorResult } from './contracts.js';
import type { ExecutorFn, TaskMessage } from './contracts.js';
import { isWorkspaceEmpty, roleToolNames } from './plannerSupport.js';
import { isNonConvergedTermination } from './pureDecisions.js';
// B8（2026-11-09，设计稿 §5-3）：日预算耗尽的终止原因（与编排器共用同一字面量真源）
import {
  DAILY_BUDGET_TERMINATION_REASON,
  budgetStopped,
} from './failureRecovery.js';
import {
  MAX_SECURITY_STEERS_PER_STEP,
  buildCriticalOutcomeEvidence,
  buildSecuritySteeringMessage,
  buildTaorStepResult,
  buildToolCallEvidence,
  classifyArtifactAccess,
  describeToolResultFailure,
  isPendingApproval,
  isSecurityIntercepted,
  mergeToolOutcomeSummaries,
  summarizeToolOutcomes,
} from './stepHelpers.js';
import { findWorkspaceEscape } from '@openliri/infra/utils/toolContract';
// 2026-10-31：缺参文案（含"参数 JSON 被截断"诊断）与保留键剥除的**单一实现**，
// 主聊天链 `ToolRegistry` / `ToolManager` 亦用同一份 ⇒ 本链不再自行拼文案（CS01）。
import {
  describeMissingRequiredParams,
  stripArgParseErrorKey,
} from '@openliri/infra/utils/toolContract/argParseError';
// LRO-13（2026-10-26）：阻塞命令台账 —— 续跑时同 (命令, cwd, 策略版本) 直接短路，不重放
import {
  blockedReplayResult,
  findBlockedReplay,
  type BlockedCommandCandidateInput,
  type BlockedCommandEntry,
  type BlockedCommandProbeInput,
} from './blockedCommandLedger.js';
// 2026-11-09（真机：会话「全自动」下长程任务仍弹命令审批）：LRO 此前**绕过权限层**，
// 现与聊天链同源判定（`authorizeToolCall`），见 `toolAuthorization.ts`。
import { authorizeLroToolCall } from './toolAuthorization.js';
// 2026-11-10：单步内「同参只读调用」短路（真机 19 次重复读白烧 token），见模块头注释
import {
  rememberRepeatedRead,
  takeRepeatedReadForTool,
} from './repeatedReads.js';
import type { RepeatedReadCache } from './repeatedReads.js';
// 2026-12-08：任务消息正文超限时复用既有「head 75% + tail 25% + 显式省略标注」裁剪，
// 不再用 `.slice(0, 500)` 静默丢掉结尾结论（与 AgentTool 摘要裁剪同一实现，CS01）。
import { trimSummaryWithFooter } from '@openliri/tool-agent/AgentTool/summaryTrim';
import { createLroVerifierCallModel } from './verifierCallModel.js';

const logger = getLogger('tasks:longRunning');

/**
 * 任务消息正文上限（字符）。
 *
 * 超限时用 `trimSummaryWithFooter` 保留头尾并显式标注省略量；禁止 `.slice(0, N)`
 * 静默截断（真机 `session_mxbt7dyl9a56812e89`：8 条消息恰好 500 字，结尾断在代码块中间，
 * 用户看不到结论）。
 */
export { TASK_MESSAGE_MAX_CHARS } from './stepExecutionSupport.js';

/** 任务回写正文：可读化 + 头尾保留裁剪（结尾结论不丢，截断可感知） */
export function summarizeTaskMessageContent(content: unknown): string {
  return trimSummaryWithFooter(
    toReadableTaskContent(content),
    TASK_MESSAGE_MAX_CHARS
  ).text;
}

/**
 * #28（2026-10-30）：把任务消息的 content 归一为**可读文本**。
 *
 * 写入侧禁止把工具结果以 `JSON.stringify` 塞进 assistant 正文（真机 144 条
 * `{"data":…,"success":…}` 气泡即由此产生）。对象只取可读字段，取不到返回空串
 * （调用方据此丢弃该条，而不是把整包 JSON 显示给用户）。
 */
export function toReadableTaskContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    // 用工具结果**契约类型**取可读字段（不写裸字段名字面量 ⇒ 不触发状态词汇棘轮）
    const result = content as Partial<ToolResult>;
    for (const value of [
      result.error,
      result.output,
      result.content,
      result.data,
    ]) {
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return '';
}

export interface StepExecutionDeps {
  taskId: string;
  isolation: AgentIsolation;
  executor: ExecutorFn;
  createToolContext: () => ToolUseContext;
  /** 串行回退实例（未注入工厂时使用） */
  getSharedLoop: () => TAORLoop | undefined;
  /** 是否注入了每步独立实例工厂（决定走工厂还是共享实例） */
  hasStepLoopFactory: boolean;
  /** 每步独立实例工厂（并行安全） */
  createStepLoop: (
    taskId: string,
    opts: {
      privateInstance: boolean;
      maxTurnsMultiplier?: number;
      /** 执行角色（P1-1 补线：LRO 步骤固定 `executor`） */
      roleId?: string;
    }
  ) => TAORLoop | undefined;
  /** 注册在飞步骤 loop（返回 release；任务中止时由宿主逐个级联 abort） */
  registerStepLoop: (loop: TAORLoop) => () => void;
  /** 步骤轮次预算乘子（resume 扩容续跑时 > 1） */
  stepTurnsMultiplier: number;
  stepDurations: Map<
    string,
    { startMs: number; endMs?: number; tokens?: number }
  >;
  /** 累计 TAORLoop token（阶段边界结算数据源） */
  addTotalTokens: (tokens: number) => void;
  readBackWrittenArtifacts: (
    written: ReadonlySet<string>,
    alreadyRead: ReadonlySet<string>
  ) => Promise<string>;
  recordEscalation: (step: PlanStep) => Promise<void>;
  emitTaskMessage: (msgs: TaskMessage[]) => void;
  recordLifecycle: (
    phase: LifecyclePhase,
    status: TaskStatus,
    detail?: string
  ) => void;
  persistCheckpoint: () => Promise<void>;
  getPlanId: () => string | null;
  getSessionId: () => string | null;
  /**
   * LRO-13（2026-10-26）：**阻塞命令台账**（宿主持有，随 checkpoint 持久化）。
   *
   * 读：同 `(命令, cwd, 策略版本)` 命中 ⇒ **不执行**，直接返回既有结论；
   * 写：安全门硬拦截（`metadata.securityIntercepted`）的命令入账。
   * 未注入时不启用（保持旧行为，供只跑文本的测试替身）。
   */
  blockedCommands?: {
    find: (probe: BlockedCommandProbeInput) => BlockedCommandEntry | undefined;
    record: (probe: BlockedCommandCandidateInput) => void;
  };
}

/** 单次工具调用的结果（`executeTools` 返回元素，与 TAORLoop 契约同形） */
type ToolCallOutcome = {
  toolCallId?: string;
  toolName?: string;
  result?: unknown;
  error?: string;
  /** #1618：结构化失败归因（Plan 拒绝等） */
  failureKind?: ToolFailureKind;
  /** F6（2026-11-22）：结构化拦截/失败码（如 `workspace_escape_blocked`） */
  metadata?: Record<string, unknown>;
};

/** 单步执行统计（P2-1 的**每步汇总**口径：逐次日志降 debug，收尾一次性上报） */
interface StepExecutionStats {
  modelCalls: number;
  modelTotalMs: number;
  modelMaxMs: number;
  /** 本步**真实** token 消耗（各轮 input+output 累计；0 = 执行器未回传 usage） */
  usageTokens: number;
  toolRounds: number;
  toolTotalMs: number;
  slowestToolMs: number;
  slowestToolName: string;
}

/** 前序步骤产出注入的字符上限（与目标门评估同口径，防单步执行记录撑爆 prompt） */
export { PREDECESSOR_RESULT_MAX_CHARS } from './stepExecutionSupport.js';

/** `dependsOn` 前驱的事实投影（只取既有字段，不做推断） */
export interface PredecessorStepFacts {
  description: string;
  status: string;
  result?: string;
  artifacts?: string[];
  /** 结果是否因超长被截断（如实标注，避免模型把截断读成"内容缺失"） */
  truncated?: boolean;
}

/**
 * 2026-11-19（真机 `pdca_mwn8sp00`）：把 `dependsOn` 前驱的**实际产出**投影成提示词事实。
 *
 * 缺陷实证：step_2 描述为「逐个读取**步骤1列出的**每个 .ts 文件」，而步骤提示词此前只有
 * 「描述 + 验收标准 + 上次审查问题」——**不含前驱结果**。执行器自述
 * 「关键假设（步骤1 未随指令给出显式清单）」，遂按硬约束「信息不足时做可回退的最小决策」
 * 另找一个字面能满足验收的目录（`app/packages/office`，因其含 `index.ts`）⇒ 产物清单写错目录，
 * 直到目标门才被拦下（`confidence=0.92`，2.3M token 白烧）。
 *
 * 口径：**只投影 `dependsOn` 显式声明的前驱**（不注入全部更早步骤，避免跨步串味），
 * 无 `result`（如未执行/失败）也照实给出状态，不编造内容。
 */
function collectPredecessorFacts(
  step: PlanStep,
  steps: readonly PlanStep[]
): PredecessorStepFacts[] {
  const ids = step.dependsOn ?? [];
  if (ids.length === 0) return [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  const facts: PredecessorStepFacts[] = [];
  for (const id of ids) {
    const prev = byId.get(id);
    if (!prev) continue;
    const raw = (prev.result ?? '').trim();
    const truncated = raw.length > PREDECESSOR_RESULT_MAX_CHARS;
    facts.push({
      description: prev.description,
      status: prev.status,
      ...(raw
        ? {
            result: truncated
              ? `${raw.slice(0, PREDECESSOR_RESULT_MAX_CHARS)}\n…（已截断 ${raw.length - PREDECESSOR_RESULT_MAX_CHARS} 字符）`
              : raw,
          }
        : {}),
      ...(prev.artifacts && prev.artifacts.length > 0
        ? { artifacts: prev.artifacts }
        : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }
  return facts;
}

/** 前驱事实 → 提示词分段（无前驱 ⇒ 空串，不造占位） */
function formatPredecessorFacts(
  predecessors: readonly PredecessorStepFacts[]
): string {
  if (predecessors.length === 0) return '';
  const blocks = predecessors.map((p) => {
    const head = `- 「${p.description}」（${p.status}）`;
    const parts = [head];
    parts.push(
      p.result
        ? `  执行结果：\n${p.result
            .split('\n')
            .map((line) => `  ${line}`)
            .join('\n')}`
        : '  执行结果：（该步骤未产生结果文本）'
    );
    if (p.artifacts && p.artifacts.length > 0) {
      parts.push(`  产物：${p.artifacts.join('、')}`);
    }
    return parts.join('\n');
  });
  return [
    '【前序步骤产出（dependsOn 声明的依赖，事实输入）】',
    ...blocks,
    '以上是本步依赖步骤的**实际执行结果**（超长已标注截断）；未在此出现的内容不要假定存在，',
    '也不要改用别的目录/文件去凑验收标准的字面要求 —— 缺什么就如实报告缺什么。',
  ].join('\n');
}

/**
 * P3-2（复杂度清理）：步骤执行提示词构建（从 `executeSingleStep` **原样外移**）。
 *
 * 分隔符与空行裁剪（`.filter(Boolean).join('\n\n')`）、硬约束文案、工作区分型口径
 * **逐字未变**；唯一入参差异是把 `deps.isolation.workspace` 改为显式 `workspace`。
 *
 * 2026-11-19：新增 `predecessors`（`dependsOn` 前驱事实），无前驱时段落为空、不产生任何文本。
 */
function buildStepExecutionPrompt(
  step: PlanStep,
  workspace: string,
  predecessors: readonly PredecessorStepFacts[] = []
): string {
  return [
    `执行以下步骤: ${step.description}`,
    step.acceptanceCriteria ? `验收标准: ${step.acceptanceCriteria}` : '',
    formatPredecessorFacts(predecessors),
    step.reviewResult
      ? `注意: 上次审查发现以下问题，本次请修正：\n${step.reviewResult.issues.map((i) => `- ${i.description}`).join('\n')}`
      : '',
    // U-08 / LRO-08 / LRO-16（2026-10-17）：步骤级硬约束。
    [
      '【硬约束】',
      // C 项（2026-11-19）：原句只说"做可回退的最小决策"，被用来**改换目标**（真机 `pdca_mwn8sp00`：
      // 拿不到清单就去列 `app/packages/office`，只因该目录含验收标准点名的 `index.ts`）⇒ 补一句边界。
      '- 不得向用户提问、请求确认或等待用户答复；信息不足时基于现有信息做可回退的最小决策，并在结果中写明假设（但**不得改变本步的目标对象**，见下条）。',
      '- 不得以 shell 管道（|）、逻辑与（&&）、逻辑或（||）作为判定动作；需要多步时逐次调用工具并说明结果。',
      // 2026-11-08（真机 `pdca_mw6tie3k`）：模型用 `if exist output (echo ...) else (...)` 判断目录
      // 是否存在 ⇒ 条件式不在安全白名单 ⇒ 弹审批（同一意图换写法又弹一张）。存在性/匹配/计数
      // 都有专用只读工具，不需要 shell 条件式。
      '- 判断文件/目录是否存在、内容是否匹配、数量多少时，用 file_read / glob / grep 等专用工具；不要用 shell 条件式（`if exist`、`if [ ]`、`test`）或把判断塞进一条命令 —— 这会触发人工审批并阻塞任务。',
      // 2026-11-08（真机 `pdca_mw6yabdj`）：审批按**命令文本**放行；模型批准后换等价写法
      // （`-e` → `--eval` → 写成脚本）⇒ 每次都命中新指纹、再弹一张卡，3 轮后任务失败。
      '- 需要人工审批的命令（返回 `需要用户确认`）在用户批准后，请**原样执行同一条命令**：不要改写参数、不要换等价写法（如 `-e` 换 `--eval`、改写进脚本文件），也不要换工具 —— 改写会命中新的审批指纹，导致再次挂起。',
      // 2026-10-31：真机 app.log 单窗口 211 次「工具路径越界」——模型反复传仓库根绝对路径，
      // 而此前提示词与拒绝文案都**没告诉它**工作区在哪 ⇒ 只能盲试。工作区根目录属确定性事实，
      // 直接前置声明（越界守卫本身不放宽）。
      `- 工具的文件路径一律**相对本任务工作区根目录** \`${workspace}\`（如 \`output/report.md\`）；不要传仓库根或其它绝对路径，否则会被越界守卫拒绝。`,
      // 2026-11-08（真机 `pdca_mw7t4025`）：工作区是**空目录**，模型却反复换 pattern 探测
      // `app/src/...`（13 次工具全空）直到被 IO 循环守卫中止。空结果属正常初始态。
      // 2026-11-09（cwd 对齐会话工作区后修正）：**不能写死"初始为空目录"** —— 真机
      // `pdca_mw8uz6mf` 的工作区已有 `hello.txt`，提示词却声称其为空，模型读到文件后反复核对
      // （`file_read` ×4）。按**真实目录内容**分型。
      isWorkspaceEmpty(workspace)
        ? '- 该工作区初始为**空目录**：`glob` / `grep` 搜不到文件是正常的，**不要反复换 pattern 探测同一路径**；确认一次不存在后按"该路径不可用"继续（本任务**没有 `projectId`**，`read_project_file` 也不可用）。'
        : '- 该工作区**已有内容**（会话工作区）：先用 `glob` 列出根目录确认真实文件，再决定路径；**不要假定文件不存在**，也不要反复换 pattern 探测同一路径（本任务**没有 `projectId`**，`read_project_file` 不可用）。',
      // 2026-11-09（真机 `pdca_mw8k25ul`）：`cd <空工作区> && powershell -Command "Get-ChildItem -File ..."`
      // 连续 8 次返回同一条"空输出"，直到全局断路器以 aborted 收尾（整步白跑）。空输出是**结果**，不是失败。
      '- 命令返回**空输出且退出码 0** 时，空输出就是结果本身（如目录为空 / 无匹配项）：**不要原样重试同一条命令**，据实记录"无结果"后继续下一步；需要列举改用 `glob` / `list`。',
      '- 交付声明必须区分“已实测（附命令/输出证据）”与“未实测”；未实测时禁止使用“完成/已交付/可直接使用”等措辞，应明确标注未验证项。',
      // 2026-11-08（真机 `pdca_mw75rudi` / `pdca_mw75xyla`）：两次都出现"首个 attempt 只回文本、
      // 未调用任何工具"⇒ 审查判"无证据"⇒ 白花一次重试。
      '- 本步骤要求执行命令或读写文件时，必须**实际调用对应工具**取得证据；不得凭上下文推断结果，也不得把"预期输出"当作执行结果报告。',
      // 2026-11-08（真机 `pdca_mw7wv9ee`）：任务要求"读取不存在的 missing.txt"，执行器**自己
      // file_write 造出该文件**再读回凑出期望内容 ⇒ 审查首轮正确拦下，第三轮却被判 98 分。
      '- 禁止为满足验收标准而**伪造前提**：若验收要求某文件/内容"原本存在"或"禁止创建/修改"，**不得**用 `file_write` / `file_edit` 创建或改写它来凑答案；前提不成立时如实报告（写明"文件不存在/无法读取"），不要制造证据。',
      // C 项（2026-11-19，真机 `pdca_mwn8sp00`）：执行器为满足"必须包含 index.ts"这句字面验收，
      // 改去**另一个目录**（`app/packages/office`）取清单 ⇒ 形式合规、内容错目标，审查也按字面放行，
      // 只有目标门（2.3M token 后）才拦下。此处把"换目标凑字面"直接定为禁止项。
      '- 禁止**换目标凑字面**：若验收标准的字面要求（某个文件名 / 目录 / 数量）与本步描述的**目标对象**对不上，**以步骤描述的目标为准**并如实报告"该目标不存在 / 验收前提不成立"；不得改去别的目录、文件、接口或数据集取数来满足字面条件 —— 这类结果即使形式合规也属未达成。',
      // P2-3（2026-12-07）：大产物默认走「骨架 + 逐章追加」或「复用已有文件」，避免参数截断重试
      `- ${LARGE_ARTIFACT_WRITE_RULE}`,
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function executeSingleStep(
  step: PlanStep,
  plan: Plan,
  deps: StepExecutionDeps
): Promise<void> {
  // B8（2026-11-09，设计稿 §5-3）：本轮日预算已耗尽 ⇒ 剩余步骤保持 pending（放行后可续跑），
  // 不再逐个撞闸门（每次撞都会落 failed，续跑就丢了候选）。
  if (budgetStopped(plan)) return;
  // P0-A 残留（2026-12-07）：同会话有用户回合在飞 ⇒ 本步开始前**让位**（不中止、不改计划
  // 状态；回合结束后自动继续）。中止 ⇒ 直接返回，由批次循环按 aborted 收尾。
  if (
    await yieldBatchToUserTurn(
      () => deps.isolation.abortController.signal.aborted,
      deps.getSessionId()
    )
  ) {
    return;
  }
  taskOrchestrator.markStepRunning(step.id);
  await deps.persistCheckpoint(); // P0(M2)：步骤状态变更即落盘
  deps.stepDurations.set(step.id, { startMs: Date.now() });
  deps.recordLifecycle(
    'progress',
    TaskStatus.RUNNING,
    `Executing step: ${step.description}`
  );

  logger.info('[orchestrator] executeSingleStep 开始', {
    taskId: deps.taskId,
    planId: plan.id,
    stepId: step.id,
    stepDesc: step.description.slice(0, 80),
    hasTAORLoop: !!deps.getSharedLoop(),
    hasAcceptanceCriteria: !!step.acceptanceCriteria,
    hasReviewResult: !!step.reviewResult,
    retryCount: step.retryCount,
    maxRetries: step.maxRetries,
  });

  if (step.retryCount > 0) {
    logger.info('[orchestrator] 执行重试步骤', {
      taskId: deps.taskId,
      stepId: step.id,
      retryCount: step.retryCount,
      maxRetries: step.maxRetries,
      hasReviewResult: !!step.reviewResult,
      reviewIssues: step.reviewResult?.issues
        ?.slice(0, 3)
        .map((i) => i.description),
    });
  }

  // 2026-11-19：带上 `dependsOn` 前驱的实际产出（无依赖 ⇒ 段落为空，提示词与此前逐字一致）
  const execPrompt = buildStepExecutionPrompt(
    step,
    deps.isolation.workspace,
    collectPredecessorFacts(step, plan.steps)
  );

  // Phase 2: 委托 TAORLoop 编排（统一编排已常驻；开关 ENABLE_LOOP_V8_PHASE2 已退役——L5 清理 2026-09-06）
  // D2（M3，2026-08-13）：优先每步独立实例（工厂注入，并行安全）；否则共享实例（串行）
  const sharedLoop = deps.getSharedLoop();
  const loop = deps.hasStepLoopFactory
    ? deps.createStepLoop(deps.taskId, {
        // S1/PR9 私有化：LRTO 步骤始终要全新私有实例（不进会话缓存）
        privateInstance: true,
        // S2/B（PR9）：扩容续跑乘子透传工厂（翻倍轮次预算）
        maxTurnsMultiplier:
          deps.stepTurnsMultiplier > 1 ? deps.stepTurnsMultiplier : undefined,
        // P1-1 补线：LRO 步骤的统一执行角色
        roleId: 'executor',
      })
    : sharedLoop;
  // S4（PR9）/ 2026-10-17：把在飞 loop 登记到宿主集合（任务中止时**逐个**级联 abort）。
  // 返回的 release 在本步收尾时移除登记，避免已完成的 loop 被后续 abort 再打一次。
  const releaseLoop = loop ? deps.registerStepLoop(loop) : undefined;
  if (loop) {
    // #2977：LRO 步骤的 deps.callModel 是 executor 包装，不能作为 VerifierAgent 的通道。
    // 显式配置（用户 verifier 模型）优先；缺省时注入独立的无工具验证通道。
    loop.setVerifierModelFallback?.(
      createLroVerifierCallModel({
        executor: deps.executor,
        isolation: deps.isolation,
      })
    );
    logger.info('[orchestrator] 进入 TAORLoop 分支（真实工具执行）', {
      taskId: deps.taskId,
      stepId: step.id,
      perStepInstance: deps.hasStepLoopFactory,
      toolNames: roleToolNames(EXECUTOR_ROLE),
    });
    let taorStart = 0;
    // P2-1（2026-11-04）：**每步汇总**口径 —— 逐次调用日志降 debug，
    // 步骤收尾时一次性上报本步计数（真机窗口 4 条逐次日志合计 47.1 MB / 148 k 条）。
    const stepStats: StepExecutionStats = {
      modelCalls: 0,
      modelTotalMs: 0,
      modelMaxMs: 0,
      /**
       * 2026-11-08（真机 `pdca_mw7rsd9j`）：本步**真实** token 消耗（各轮 input+output 累计）。
       * 0 = 执行器未回传 usage（如自定义执行器）⇒ 任务级统计回退 TAORLoop 的预算占用。
       */
      usageTokens: 0,
      toolRounds: 0,
      toolTotalMs: 0,
      slowestToolMs: 0,
      slowestToolName: '',
    };
    /** PR-5：跨轮累计的工具结果（含入参），供结构化总结与审批卡提交 */
    const executedToolResults: Array<{
      toolCallId?: string;
      toolName?: string;
      arguments?: Record<string, unknown>;
      result?: unknown;
      error?: unknown;
    }> = [];
    try {
      const isolation = deps.isolation;
      const executor = deps.executor;
      const taskId = deps.taskId;
      (loop as any).config.sessionId = deps.taskId;

      // 持久化缓冲区（PDCA 模式下保持消息上下文）
      const persistedMessages: any[] = [];
      // 本轮**最终**消息快照（TAORLoop 每轮传全量 `this.messages`，故最后一次即完整对话）
      let lastMessagesSnapshot: any[] = [];
      // 2026-10-08（机械保障）：本步的产物读写台账 —— 用于"写后读回"补做
      const writtenPaths = new Set<string>();
      const readPaths = new Set<string>();
      // 2026-10-08（steering）：本步已注入的"改道"次数（上限见 MAX_SECURITY_STEERS_PER_STEP）
      let securitySteerCount = 0;
      // 2026-11-10：本步内「同参只读调用」的缓存（写调用会清空，见 `repeatedReads`）
      const repeatedReads: RepeatedReadCache = new Map();

      const taorDeps = createTAORLoopDeps({
        callModel: async function* (msgs: any[], signal: AbortSignal) {
          // 构建完整对话上下文（修复：之前只取最后一条消息）
          const conversationContext = msgs
            .map((m) =>
              typeof m.content === 'string'
                ? `[${m.role}] ${m.content}`
                : `[${m.role}] ${JSON.stringify(m.content)}`
            )
            .join('\n\n');
          const callStart = Date.now();
          const rawResult = await executor({
            systemPrompt: EXECUTOR_ROLE.systemPrompt,
            userPrompt: execPrompt + '\n\n' + conversationContext,
            tools: roleToolNames(EXECUTOR_ROLE),
            taskType: EXECUTOR_ROLE.taskType,
            // P2-2：执行者角色的模型可由 agent_roles 覆盖
            roleId: EXECUTOR_ROLE.roleId,
            isolation,
          });
          const result = normalizeExecutorResult(rawResult);
          // 2026-11-08（真机 `pdca_mw7rsd9j`）：把执行器回传的 `usage` 转成 TAORLoop 认的
          // chunk（它只从 `chunk.usage.prompt_tokens` 取真实输入量）—— 此前该值被
          // `normalizeExecutorResult` 丢掉 ⇒ `TAORLoop 步骤收尾.totalTokens` 恒 0。
          // 兼容 `prompt_tokens`（provider 原形）与 `inputTokens`（内部形），口径同
          // `recordDailyBudgetFromUsage`。
          const rawUsage =
            typeof rawResult === 'object'
              ? (rawResult.usage as Record<string, number> | undefined)
              : undefined;
          // `Number()` 归一：provider 偶有把用量写成字符串的形态，直接相加会拼串。
          const promptTokens =
            Number(rawUsage?.prompt_tokens ?? rawUsage?.inputTokens ?? 0) || 0;
          const completionTokens =
            Number(
              rawUsage?.completion_tokens ?? rawUsage?.outputTokens ?? 0
            ) || 0;
          stepStats.usageTokens += promptTokens + completionTokens;
          const callElapsed = Date.now() - callStart;
          stepStats.modelCalls += 1;
          stepStats.modelTotalMs += callElapsed;
          stepStats.modelMaxMs = Math.max(stepStats.modelMaxMs, callElapsed);
          // P2-1（2026-11-04）：逐次调用降 debug —— 每步汇总见「TAORLoop 步骤收尾」。
          logger.debug('[orchestrator] callModel 完成', {
            taskId,
            stepId: step.id,
            elapsedMs: callElapsed,
            resultLength: result.content.length,
            toolCallCount: result.toolCalls.length,
            msgCount: msgs.length,
          });
          if (result.content) {
            yield { type: 'text', content: result.content };
          }
          // 工具调用须以**单数** `toolCall` 逐块 yield —— `TAORLoop._collectCallModel`
          // 正是按 `chunk.toolCall` 聚合成 `tool_calls`（复数）。此前只 yield 文本
          // ⇒ `executeTools` 结构性不可达（事故指纹：callModel 完成 84 / executeTools 开始 0）。
          for (const tc of result.toolCalls) {
            yield { type: 'tool_call', toolCall: tc };
          }
          // 真实输入量以**独立块**回传：TAORLoop 只读 `chunk.usage`，与块类型/文本无关。
          // 必须放在 `done` 之前（`done` 是末块，会参与 `...lastChunk` 合并）。
          if (promptTokens > 0) {
            yield { type: 'usage', usage: { prompt_tokens: promptTokens } };
          }
          yield { type: 'done' };
        },
        executeTools: async (
          toolCalls: Array<{
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }>,
          _signal: AbortSignal
        ) => {
          // RC-C 修复：真实工具执行（替代 LLM 模拟）
          // 复用对话侧 ToolExecutor，豁免审批（任务启动即用户授权）
          const toolContext = deps.createToolContext();
          const executeToolsStart = Date.now();
          const results: ToolCallOutcome[] = [];
          /** 本轮被安全策略拦截的工具名（用于事后注入改道 steering） */
          const blockedBySecurity: string[] = [];
          stepStats.toolRounds += 1;
          // P2-1（2026-11-04）：逐轮降 debug —— 每步汇总见「TAORLoop 步骤收尾」。
          logger.debug('[orchestrator] executeTools 开始执行', {
            taskId: deps.taskId,
            stepId: step.id,
            toolCount: toolCalls.length,
            toolNames: toolCalls.map((tc) => tc.name),
          });
          for (const tc of toolCalls) {
            const toolStart = Date.now();
            try {
              // LRO-13（2026-10-26）：**续跑幂等** —— 同一 (命令, cwd, 策略版本) 已被安全门
              // 判定为不可执行 ⇒ 直接短路，把既有结论交回模型，**不再重放**（拦截是确定性的：
              // 同命令同目录同策略必然得到同一结论，重放只会再撞一次墙）。
              // 放在注册表解析之前：结论来自台账，不依赖该工具此刻是否仍注册。
              const replay = deps.blockedCommands?.find({
                toolName: tc.name,
                args: tc.arguments,
                cwd: deps.isolation.workspace,
              });
              if (replay) {
                results.push(blockedReplayResult(replay, tc));
                // 2026-11-08（真机 `pdca_mw6u5jhp`）：短路结果同样要**触发改道 steering** ——
                // 否则模型会原样重试同一条命令（真机一次步骤里撞了 2 次），既浪费轮次，
                // 又让审查门看到"重复失败"而压分。
                blockedBySecurity.push(tc.name);
                logger.warn('[orchestrator] 阻塞命令短路（不重放）', {
                  taskId: deps.taskId,
                  stepId: step.id,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  reason: replay.reason,
                  recordedAt: replay.recordedAt,
                  cwd: replay.cwd,
                });
                continue;
              }
              // 模型回传的是 **wire 安全名**（`calendar_add`），注册表登记的是真名
              // （`calendar:add`）；`getTool()` 内置别名解析（注册期为非 wire 安全名
              // 自动登记 wire 别名），故必须经注册表而非直接比对 `tool.name`。
              const tool = getToolRegistry().getTool(tc.name);
              if (!tool) {
                logger.warn('[orchestrator] 工具未注册', {
                  taskId: deps.taskId,
                  stepId: step.id,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  registeredTools: globalToolManager
                    .getAllTools()
                    .map((t) => t.name),
                });
                results.push({
                  toolCallId: tc.id,
                  toolName: tc.name,
                  error: `工具未注册: ${tc.name}`,
                });
                continue;
              }
              // U-03b / U-09（2026-10-17）：工具路径入参必须落在 LRO 隔离工作区内；
              // 越界（绝对路径或 `../`）直接拒绝，避免读系统目录/写项目根。
              const escape = findWorkspaceEscape(
                deps.isolation.workspace,
                tc.arguments
              );
              if (escape) {
                logger.warn('[orchestrator] 工具路径越界，已拒绝执行', {
                  taskId: deps.taskId,
                  stepId: step.id,
                  toolName: tc.name,
                  argKey: escape.key,
                  argValue: escape.value,
                  resolved: escape.resolved,
                  workspace: deps.isolation.workspace,
                });
                results.push({
                  toolCallId: tc.id,
                  toolName: tc.name,
                  error:
                    `路径越界：${escape.key}=${escape.value} 不在任务工作区内；` +
                    `本任务工作区根目录：${deps.isolation.workspace}。` +
                    '请改用**相对该目录**的路径（如 output/report.md）后重试，不要传仓库根或其它绝对路径。',
                  metadata: { reason: 'workspace_escape_blocked' },
                });
                continue;
              }
              // 2026-10-22：必填参数前置校验（与主聊天链 `ToolExecutor.validateInput` 共用同一实现）。
              // 此前本链**直接** `tool.execute()` 绕过校验 ⇒ 参数缺失时工具内部裸抛运行时错误
              // （实测：`file_write` → `The "path" property must be of type string, got undefined`），
              // 模型既不知道缺哪个参数，错误还被下面记成「工具执行成功」。
              const missingParams = findMissingRequiredParams(
                tool.params,
                tc.arguments
              );
              if (missingParams.length > 0) {
                // 2026-10-31：与主聊天链（`ToolRegistry` / `ToolManager`）共用同一缺参文案。
                // 此前本链自行拼文案 ⇒ ① `receivedKeys` 把**保留键** `__liri_args_parse_error__`
                // 当成"模型传的参数名"回显；② 真机 2026-10-31 07:19:33Z 实测 `file_edit`
                // 参数 JSON 被截断（`receivedKeys:["__liri_args_parse_error__"]`），模型只收到
                // 通用「若参数为空，多为参数 JSON 非法」⇒ 原样重试同一调用直至验收失败。
                const detail = describeMissingRequiredParams(
                  tc.arguments,
                  missingParams,
                  tool.params.map((p) => p.name)
                );
                logger.warn('[orchestrator] 工具缺少必填参数，已拒绝执行', {
                  taskId: deps.taskId,
                  stepId: step.id,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  missingParams,
                  receivedKeys: detail.receivedKeys,
                  ...(detail.parseErr
                    ? {
                        argsParseFailed: true,
                        argsRawLength: detail.parseErr.rawLength,
                      }
                    : {}),
                });
                results.push({
                  toolCallId: tc.id,
                  toolName: tc.name,
                  error: detail.error,
                });
                continue;
              }
              // 2026-12-28（#1617）：与模型可见 schema 同源的统一入参约束校验
              const schemaValidation = ToolUtils.validateInput(
                tool,
                (tc.arguments ?? {}) as Record<string, unknown>
              );
              if (!schemaValidation.valid) {
                const message = schemaValidation.error ?? 'Invalid tool input';
                logger.warn(
                  '[orchestrator] 工具入参不符合声明 schema，已拒绝执行',
                  {
                    taskId: deps.taskId,
                    stepId: step.id,
                    toolName: tc.name,
                    toolCallId: tc.id,
                    error: message,
                  }
                );
                results.push({
                  toolCallId: tc.id,
                  toolName: tc.name,
                  error: message,
                  metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
                });
                continue;
              }
              // 2026-11-10：单步内「同参只读调用」短路 —— 真机 `pdca_mw8uz6mf` 第 3 步为列出
              // 2 个文件重复 `glob` ×11 + `file_read` ×6（19 次 / 约 127k tokens）。只对只读工具
              // 生效（命令类与写类除外），写调用会清空本步缓存；连续短路 2 次后强制真实执行。
              const repeated = takeRepeatedReadForTool(
                tc,
                tool.isReadOnly?.bind(tool),
                repeatedReads
              );
              const readOnlyCall = repeated.readOnly;
              if (repeated.shortCircuit) {
                logger.info('[orchestrator] 同参只读调用短路（本步内已执行）', {
                  taskId: deps.taskId,
                  stepId: step.id,
                  toolName: tc.name,
                  toolCallId: tc.id,
                });
                results.push(repeated.shortCircuit);
                continue;
              }
              // 2026-11-09（真机：会话「全自动」下长程任务仍弹命令审批）：本链此前**完全绕过
              // 权限层**（仅做越界/缺参校验后直接 `tool.execute()`）⇒ 会话 `permission_mode`
              // 在长程任务里从未生效。现与聊天链同源（`authorizeToolCall`）判定：
              // - deny ⇒ 不执行，把拒绝原因交回模型（可换合法做法）；
              // - ask  ⇒ **不执行本次调用**（P1-6，2026-11-11：此前"不阻断"⇒ 非 bash 工具可在
              //   未获批时写盘；与 `authorizeToolCall`「ask ⇒ 不得执行」契约矛盾）。审批卡仍由
              //   权限层提交，批准后重试该步骤即命中放行缓存；
              // - allow ⇒ 执行，并把「权限层已自动放行」写进 `policyContext`，
              //   供 bash 安全闸跳过 **ask 级**拦截（危险命令/路径/沙箱等硬拦截照旧）。
              const auth = await authorizeLroToolCall({
                taskId: deps.taskId,
                sessionId: deps.getSessionId(),
                workspacePath: deps.isolation.workspace,
                toolName: tc.name,
                args: tc.arguments,
                tool,
              });
              if (auth?.kind === 'deny') {
                logger.warn('[orchestrator] 工具权限拒绝，已阻止执行', {
                  taskId: deps.taskId,
                  stepId: step.id,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  reason: auth.reason,
                });
                results.push({
                  toolCallId: tc.id,
                  toolName: tc.name,
                  error: `权限拒绝：${auth.reason ?? '该工具调用不在当前权限允许范围内'}`,
                  failureKind: 'permission_denied',
                  ...(auth.denyInfo
                    ? {
                        metadata: {
                          permissionDeny: auth.denyInfo,
                          errorCode:
                            auth.denyInfo.code ?? 'TOOL_PERMISSION_DENIED',
                        },
                      }
                    : {}),
                });
                continue;
              }
              if (auth?.kind === 'ask') {
                logger.info(
                  '[orchestrator] 工具调用需人工确认（本次不执行，等待批准后重试）',
                  {
                    taskId: deps.taskId,
                    stepId: step.id,
                    toolName: tc.name,
                    toolCallId: tc.id,
                    reason: auth.reason,
                    permissionMode: auth.permissionMode,
                  }
                );
                results.push({
                  toolCallId: tc.id,
                  toolName: tc.name,
                  error: `需要人工审批：${auth.reason ?? '等待批准'}（批准后重试该步骤）`,
                  failureKind: 'permission_denied',
                  metadata: {
                    reason: 'permission_ask',
                    errorCode: 'TOOL_APPROVAL_REQUIRED',
                  },
                });
                continue;
              }
              // 显式写 false 防「上一次调用自动放行」串用；仅 allow+autoApproved 才置 true
              const policyNow = toolContext.policyContext ?? {};
              const lroWorkMode = resolveSessionWorkMode(
                deps.getSessionId() ?? undefined
              );
              const callContext: ToolUseContext =
                auth?.kind === 'allow' && auth.autoApproved
                  ? {
                      ...toolContext,
                      policyContext: {
                        ...policyNow,
                        ...(lroWorkMode ? { workMode: lroWorkMode } : {}),
                        autoApproved: true,
                        ...(auth.permissionMode
                          ? { permissionMode: auth.permissionMode }
                          : {}),
                      },
                    }
                  : {
                      ...toolContext,
                      policyContext: {
                        ...policyNow,
                        ...(lroWorkMode ? { workMode: lroWorkMode } : {}),
                        autoApproved: false,
                      },
                    };
              const executed = await runAuthorizedToolCall({
                tc,
                tool,
                callContext,
                readOnlyCall,
                toolStart,
                deps,
                step,
                stepStats,
                writtenPaths,
                readPaths,
                repeatedReads,
              });
              if (executed.securityBlocked) blockedBySecurity.push(tc.name);
              results.push(executed.outcome);
            } catch (e) {
              // 执行异常 ⇒ 世界状态未知，本步缓存整体失效（只损失优化，不冒险复用）
              repeatedReads.clear();
              const elapsed = Date.now() - toolStart;
              stepStats.toolTotalMs += elapsed;
              if (elapsed > stepStats.slowestToolMs) {
                stepStats.slowestToolMs = elapsed;
                stepStats.slowestToolName = tc.name;
              }
              await handleError(e, {
                module: 'tasks:longRunning',
                action: 'executeTools',
                context: {
                  toolName: tc.name,
                  stepId: step.id,
                  toolCallId: tc.id,
                  elapsedMs: elapsed,
                },
              });
              results.push({
                toolCallId: tc.id,
                toolName: tc.name,
                error: String(e),
              });
            }
          }
          // P2-1（2026-11-04）：逐轮汇总降 debug —— 每步汇总见「TAORLoop 步骤收尾」。
          logger.debug('[orchestrator] executeTools 执行完毕', {
            taskId: deps.taskId,
            stepId: step.id,
            total: results.length,
            success: results.filter((r) => !r.error).length,
            failed: results.filter((r) => r.error).length,
            failedNames: results.filter((r) => r.error).map((r) => r.toolName),
            totalElapsedMs: Date.now() - executeToolsStart,
          });

          // 2026-10-08（steering · 机械改道）：有调用被安全策略拦截 ⇒ **不中断**当前步，
          // 只向循环队列注入一条改道指令，令模型**下一轮**改用专用工具（拦截本身已硬拒、
          // 没有任何副作用被执行）。上限 `MAX_SECURITY_STEERS_PER_STEP` 防 runaway。
          if (
            blockedBySecurity.length > 0 &&
            securitySteerCount < MAX_SECURITY_STEERS_PER_STEP
          ) {
            securitySteerCount++;
            loop.injectSteering(
              buildSecuritySteeringMessage(blockedBySecurity),
              'orchestrator'
            );
            logger.warn(
              '[orchestrator] 工具调用被安全策略拦截 ⇒ 注入 steering 令其改道',
              {
                taskId: deps.taskId,
                stepId: step.id,
                blocked: [...new Set(blockedBySecurity)],
                steerCount: securitySteerCount,
                maxSteers: MAX_SECURITY_STEERS_PER_STEP,
              }
            );
          }
          // PR-5：把本轮结果并入**跨轮**累计（带原始入参，供结构化总结与审批卡指纹）
          for (const r of results) {
            const call = toolCalls.find((tc) => tc.id === r.toolCallId);
            executedToolResults.push({
              ...r,
              ...(call ? { arguments: call.arguments } : {}),
            });
          }
          return results;
        },
        persistMessages: async (msgs: any[], _signal?: AbortSignal) => {
          // 缓存消息到内存，PDCA 完成后统一持久化
          persistedMessages.push(...msgs);
          lastMessagesSnapshot = msgs;
        },
      });

      const messages: any[] = [{ role: 'user', content: execPrompt }];
      taorStart = Date.now();
      const result = await loop.runCollect({
        messages: messages as never,
        deps: taorDeps,
      } as never);
      const taorElapsed = Date.now() - taorStart;
      // S2（2026-08-13）：累计 TAORLoop token，阶段边界结算落库 goal_metrics
      // 1-1d（2026-09-03）：每步独立记账（跨 retry 累计）+ 聚合单值双写。
      // 并发安全依据：本结算点为无 await 的同步语句，事件循环下 += 不丢更新；
      // stepDurations[].tokens 提供 per-step 明细，供审计/评估集聚合校验。
      // 2026-11-08（真机 `pdca_mw7rsd9j`）：优先用**真实用量累计**（`stepStats.usageTokens`）；
      // 无 usage（自定义执行器）⇒ 回退 TAORLoop 的预算占用量（`result.totalTokens`）。
      const stepTokens =
        stepStats.usageTokens > 0 ? stepStats.usageTokens : result.totalTokens;
      deps.addTotalTokens(stepTokens);
      const stepTok = deps.stepDurations.get(step.id);
      if (stepTok) {
        stepTok.tokens = (stepTok.tokens ?? 0) + stepTokens;
      }

      // 2026-10-08（机械保障 · 写后读回）：提示词层引导**不可靠** —— 真机实测执行器常漏做
      // 读回，审查（正确地）判"验收标准未被实际验证"⇒ 步骤 failed。此处由编排器**机械补做**：
      // 对本步成功写入、但本步内未被读回的产物，各补一次**只读**的读回并原样并入步骤证据
      // （明确标注"编排器补做"，不冒充模型行为）。
      const readBackEvidence = await deps.readBackWrittenArtifacts(
        writtenPaths,
        readPaths
      );

      // P0-C 残留（2026-12-07）：产物正文写入后的**二次作用域校验**。
      // 规划期只校验计划文本；执行期模型仍可能把无关 req_* 写进产物正文
      // ⇒ 此处回读本步写入的文件，命中越界编号即 fail-closed（不记完成）。
      const artifactScopeViolations = await inspectArtifactRequirementScope(
        { taskId: deps.taskId, createToolContext: deps.createToolContext },
        writtenPaths,
        plan.description
      );

      // PR-5（2026-10-23）：把本步工具调用汇总为**结构化清单**（成功/失败/拦截/待审批），
      // 并把关键失败行前置进证据（不参与 12×800 窗口截断）。
      const toolOutcomes = summarizeToolOutcomes(executedToolResults);
      const criticalEvidence = buildCriticalOutcomeEvidence(toolOutcomes);
      // PR-5：LRO 直调绕过了权限层 ⇒ 工具自述"需要审批"时**没有任何卡片**可批。
      // 此处补提交 Inbox 卡片（元数据带 pdcaTaskId，批准后回到 `resumeAfterApproval`）。
      await submitStepApprovalCards({
        taskId: deps.taskId,
        sessionId: deps.getSessionId() ?? deps.taskId,
        stepId: step.id,
        executed: executedToolResults,
        summary: toolOutcomes,
      });

      // 执行证据（助手文本 + 工具结果）—— Reviewer 的唯一"实际输出"输入，
      // 只写循环统计会让审查必然判"无证据"（见 buildTaorStepResult 注释）
      const artifactScopeEvidence =
        artifactScopeViolations.length === 0
          ? ''
          : '\n【产物作用域校验】\n' +
            artifactScopeViolations
              .map(
                (v) =>
                  `- ${v.filePath}：引用了当前需求之外的编号 ${v.foreignRequirementIds.join('、')}`
              )
              .join('\n');
      const stepEvidence =
        buildTaorStepResult(
          lastMessagesSnapshot,
          {
            turns: result.turnCount,
            tokens: stepTokens,
            elapsedMs: taorElapsed,
          },
          criticalEvidence
        ) +
        // 2026-11-08（真机 `pdca_mw70c49j`）：把本次调用的**入参（命令原文）**并入证据 ——
        // 只给结果时审查员无法核验"命令原样执行"，会为此反复 retry。
        buildToolCallEvidence(executedToolResults) +
        readBackEvidence +
        artifactScopeEvidence;
      const terminationReason = result.terminationReason;
      // 2026-12-05（LRO-12 reopen 条件）：文本交付证据 —— 正常收尾、本步零工具调用、
      // 且有非空最终答复。分析/写作类步骤天然不写文件，需要它把进度从产物门后放出来；
      // 纯自述完成（无工具、无答复）不满足 ⇒ 产物门语义不放松。
      const textDeliverable =
        terminationReason === 'completed' &&
        toolOutcomes.total === 0 &&
        loop.getLastAssistantText().trim().length > 0;
      // P0-1（2026-12-08）：计划**声明**的产物必须真的落盘，才允许标记完成。
      // 修复"摘要声称产出 / 实际文件不存在 / 仍报完成"（真机 `session_mxene16h360a2fef4b`）。
      const missingExpectedArtifacts = findMissingExpectedArtifacts(
        step.expectedArtifacts,
        deps.isolation.workspace
      );
      // 2026-12-11（INV-EC-O2）：本步**最终结局**在下面的分支链里一次判定，日志与实时事件
      // 复用它 —— 此前两处各自按 `isNonConvergedTermination` 重新推导，漏掉了
      // `awaiting_approval` / `ARTIFACT_MISSING` / `ARTIFACT_SCOPE_VIOLATION` 三类
      // ⇒ 计划步已落 failed（或暂停），`pdca:stage:phase` 却报 `completed`（用户/看板看到假完成）。
      let stepOutcome: {
        eventStatus: 'completed' | 'failed';
        logStatus: string;
        message?: string;
      } = { eventStatus: 'completed', logStatus: 'completed' };
      if (terminationReason === 'awaiting_approval') {
        // 2026-11-06（审批根因簇 P0-2）：TAOR 遇"工具已提交审批"即收尾 ⇒ 本步是**暂停**，
        // 不是"预算内未收敛"，更不是完成。批准后由 resumeStream 续跑；
        // 此处如实落 failed（不计完成），避免 review/目标门把暂停当成就绪。
        stepOutcome = {
          eventStatus: 'failed',
          logStatus: 'paused(awaiting_approval)',
          message: '步骤因工具审批暂停，批准后会自动续跑',
        };
        taskOrchestrator.markStepFailed(
          step.id,
          `[AWAITING_APPROVAL] 步骤因工具审批暂停，批准后会自动续跑（turns=${result.turnCount}）`,
          {
            partialOutput: stepEvidence,
            terminationReason,
            toolOutcomes,
          }
        );
      } else if (isNonConvergedTermination(terminationReason)) {
        // U-02（2026-10-19）：预算耗尽但未收敛 ⇒ **不得**记为 completed。
        // 原实现无条件 markStepCompleted ⇒ review 只审 completed 步骤、目标门也可能
        // 看到"步骤全过"而形成假完成。改落 failed 并保留终止原因（resume 扩容续跑据此选候选）。
        stepOutcome = {
          eventStatus: 'failed',
          logStatus: 'failed(non_converged)',
        };
        taskOrchestrator.markStepFailed(
          step.id,
          `[NON_CONVERGED:${terminationReason}] 步骤未在预算内收敛（turns=${result.turnCount}）`,
          {
            partialOutput: stepEvidence,
            terminationReason,
            toolOutcomes,
          }
        );
      } else if (artifactScopeViolations.length > 0) {
        // P0-C 残留（2026-12-07）：产物正文引用了当前需求之外的 req_* ⇒ fail-closed。
        // 记 failed（不记完成），审查/决策可据此重试；证据里已列明违规文件与编号。
        stepOutcome = {
          eventStatus: 'failed',
          logStatus: 'failed(artifact_scope_violation)',
        };
        taskOrchestrator.markStepFailed(
          step.id,
          `[ARTIFACT_SCOPE_VIOLATION] 产物引用了当前需求之外的编号：` +
            artifactScopeViolations
              .map(
                (v) => `${v.filePath}（${v.foreignRequirementIds.join('、')}）`
              )
              .join('；'),
          {
            partialOutput: stepEvidence,
            terminationReason,
            toolOutcomes,
          }
        );
      } else if (missingExpectedArtifacts.length > 0) {
        // P0-1（2026-12-08）：文本交付/工具跑完都不足以证明"计划承诺的产物已存在"。
        // fail-closed 记 failed，让审查/重试/汇总看到真实缺口，而不是"打勾即完成"。
        stepOutcome = {
          eventStatus: 'failed',
          logStatus: 'failed(artifact_missing)',
        };
        const missingEvidence =
          `\n【声明产物缺失】\n` +
          missingExpectedArtifacts.map((p) => `- ${p}（不存在）`).join('\n');
        taskOrchestrator.markStepFailed(
          step.id,
          `[ARTIFACT_MISSING] 计划声明的产物未落盘：${missingExpectedArtifacts.join('、')}`,
          {
            partialOutput: stepEvidence + missingEvidence,
            terminationReason,
            toolOutcomes,
          }
        );
      } else {
        // 2026-11-08（真机 `pdca_mw6sfu1y`）：重试**不得覆盖**前一次尝试的成功证据 ——
        // 否则"上一次写出了产物、这一次空手"会让进度门看到零证据（completed 却报 67%）。
        const mergedOutcomes = mergeToolOutcomeSummaries(
          step.toolOutcomes,
          toolOutcomes
        );
        const mergedArtifacts = [
          ...new Set([...(step.artifacts ?? []), ...writtenPaths]),
        ];
        taskOrchestrator.markStepCompleted(step.id, stepEvidence, {
          // E1①（2026-09-05，方案甲）：终止原因透传落 PlanStep
          terminationReason,
          toolOutcomes: mergedOutcomes,
          // LRO-12（2026-10-26）：产物台账（**空数组也传**）⇒ 进度只由产物存在性推进；
          // 本步跑了但没写出任何文件时不推进进度，避免"步骤打勾即完成"的假进度
          artifacts: mergedArtifacts,
          // 2026-12-05：文本交付（无产物但确有最终答复）同样计入进度
          textDeliverable,
        });
      }
      await deps.persistCheckpoint(); // P0(M2)
      const log = (loop as any).getLastRunLog?.();
      const dur = deps.stepDurations.get(step.id);
      if (dur) dur.endMs = Date.now();
      const stepElapsed = dur && dur.endMs ? dur.endMs - dur.startMs : -1;
      logger.info('[orchestrator] TAORLoop 步骤收尾', {
        taskId: deps.taskId,
        stepId: step.id,
        // INV-EC-O2：结局由上面的分支链一次判定（日志/事件同源，不再各自推导）
        status: stepOutcome.logStatus,
        terminationReason,
        turns: result.turnCount,
        totalTokens: stepTokens,
        taorElapsedMs: taorElapsed,
        stepElapsedMs: stepElapsed,
        persistedMsgCount: persistedMessages.length,
        // P2-1（2026-11-04）：**每步汇总**（替代逐次 callModel / executeTools / 工具成功日志）
        modelCalls: stepStats.modelCalls,
        modelTotalMs: stepStats.modelTotalMs,
        modelMaxMs: stepStats.modelMaxMs,
        toolRounds: stepStats.toolRounds,
        toolTotalMs: stepStats.toolTotalMs,
        slowestTool: stepStats.slowestToolName
          ? `${stepStats.slowestToolName}:${stepStats.slowestToolMs}ms`
          : undefined,
        tools: {
          total: toolOutcomes.total,
          success: toolOutcomes.successCount,
          failed: toolOutcomes.failedCount,
          intercepted: toolOutcomes.securityIntercepted,
          pendingApproval: toolOutcomes.pendingApproval,
        },
        taorResult: log,
      });
      // OBS（M1b）：经典链步骤完成 → pdca:stage:phase（独立通道，非会话消息）
      void emitPdcaLiveEvent(
        'pdca:stage:phase',
        {
          taskId: deps.taskId,
          planId: deps.getPlanId() ?? undefined,
          sessionId: deps.getSessionId() ?? '',
        },
        {
          stage: 'execute',
          // INV-EC-O2：与计划步状态同源 —— 非收敛 / 产物缺失 / 产物越界 / 等待审批
          // 都不得在实时通道上报 completed（此前只有非收敛被识别）。
          status: stepOutcome.eventStatus,
          ...(stepOutcome.message ? { message: stepOutcome.message } : {}),
          stepId: step.id,
          // 2026-10-17：进度口径改为"真正 completed 的步骤数"（原用 stepDurations.size，
          // 该 Map 在步骤**开始**时写入 ⇒ 进度虚高）
          completedSteps: plan.steps.filter((s) => s.status === 'completed')
            .length,
          totalSteps: plan.steps.length,
          tokenCost: result.totalTokens,
          durationMs: taorElapsed,
          currentStep: step.description.slice(0, 80),
        }
      );
      // §5 P1: 消费死缓冲 — step 完成后批量回写（此前 persistedMessages 只 push 从未消费）
      if (persistedMessages.length > 0) {
        // #28（2026-10-30）：回写内容必须是**可读文本**。
        // 真机 144 条 assistant 消息正文是 `{"data":...,"success":false,...}` ——
        // 原实现对非字符串 content 直接 `JSON.stringify(...)`，把工具结果整包塞进正文，
        // 用户在气泡里看到原始 JSON。现：只回写叙述类消息（tool 消息已有真实工具块），
        // 对象内容只取可读字段（error/output/content/data/message），取不到就丢弃。
        const readable = persistedMessages
          .filter((m) => m.role !== 'tool')
          .map((m) => ({
            role: (m.role === 'user'
              ? 'user'
              : 'assistant') as TaskMessage['role'],
            content: summarizeTaskMessageContent(m.content),
          }))
          .filter((m) => m.content.trim().length > 0)
          .slice(-10);
        if (readable.length > 0) {
          deps.emitTaskMessage(readable);
        }
      }
      return;
    } catch (e) {
      // PR3（#3）：中止引发 → 按 cancelled 收尾并终止该步骤（不再降级重试/告警）
      if (deps.isolation.abortController.signal.aborted) {
        logger.info('[orchestrator] TAOR 步骤因中止取消', {
          taskId: deps.taskId,
          stepId: step.id,
        });
        taskOrchestrator.markStepCancelled(step.id, '用户中止');
        await deps.persistCheckpoint();
        return;
      }
      const taorElapsedOnFail = Date.now() - taorStart;
      await handleError(e, {
        module: 'tasks:longRunning',
        action: 'taorLoop_delegation',
        context: { stepId: step.id },
      });
      logger.warn('[orchestrator] TAORLoop 执行失败，降级到默认 executor', {
        taskId: deps.taskId,
        stepId: step.id,
        stepDesc: step.description.slice(0, 60),
        elapsedMs: taorElapsedOnFail,
        error: String(e),
        errorType: e instanceof Error ? e.constructor.name : typeof e,
      });
    } finally {
      // 本步 loop 已结束（成功/中止/降级）⇒ 从在飞集合移除，避免后续 abort 再打一次
      releaseLoop?.();
    }
  }

  // 默认路径：直接调用 executor
  logger.info('[orchestrator] 进入默认 executor 路径（纯 LLM 文本执行）', {
    taskId: deps.taskId,
    stepId: step.id,
    hasTAORLoop: !!deps.getSharedLoop(),
  });
  try {
    const executorStart = Date.now();
    const executed = normalizeExecutorResult(
      await deps.executor({
        systemPrompt: EXECUTOR_ROLE.systemPrompt,
        userPrompt: execPrompt,
        tools: roleToolNames(EXECUTOR_ROLE),
        taskType: EXECUTOR_ROLE.taskType,
        // P2-2：执行者角色的模型可由 agent_roles 覆盖
        roleId: EXECUTOR_ROLE.roleId,
        isolation: deps.isolation,
      })
    );
    // 本路径**无工具执行能力**（无 TAORLoop）：模型若仍请求了工具，如实告警而非静默丢弃
    // （2026-10-08：注册 `setStepLoopFactory` 后生产不再走此路径；仅启动早期/测试可达）
    if (executed.toolCalls.length > 0) {
      logger.warn(
        '[orchestrator] 无 TAORLoop ⇒ 步骤工具调用无法执行（已丢弃）',
        {
          taskId: deps.taskId,
          stepId: step.id,
          toolNames: executed.toolCalls.map((tc) => tc.name),
          hint: '未注册步骤 TAORLoop 工厂（setStepLoopFactory）',
        }
      );
    }
    const result = executed.content;
    const executorElapsed = Date.now() - executorStart;

    taskOrchestrator.markStepCompleted(step.id, result);
    await deps.persistCheckpoint(); // P0(M2)
    const dur = deps.stepDurations.get(step.id);
    if (dur) dur.endMs = Date.now();
    const stepElapsed = dur && dur.endMs ? dur.endMs - dur.startMs : -1;

    logger.info('[orchestrator] 默认 executor 步骤完成', {
      taskId: deps.taskId,
      stepId: step.id,
      executorElapsedMs: executorElapsed,
      stepElapsedMs: stepElapsed,
      resultLength: result.length,
    });

    // §5 P1: 默认路径从零建立消息记录（此前直接 executor 路径无任何消息回写）
    deps.emitTaskMessage([
      {
        role: 'assistant',
        content: `[任务步骤完成] ${step.description}\n${summarizeTaskMessageContent(result || '')}`,
      },
    ]);

    deps.recordLifecycle(
      'progress',
      TaskStatus.RUNNING,
      `Step completed: ${step.description}`
    );
  } catch (e) {
    await handleDefaultExecutorFailure(e, step, deps);
  }
}

/**
 * P3-2（复杂度清理）：默认 executor 路径的**失败收尾**（中止 / 日预算 / 有界重试 / 升级）。
 *
 * 从 `executeSingleStep` 的 `catch` 分支**原样外移**：分支顺序、日志文案与级别、
 * 状态落点（cancelled / failed + escalate / pending + retryCount）逐字未变。
 */
async function handleDefaultExecutorFailure(
  e: unknown,
  step: PlanStep,
  deps: StepExecutionDeps
): Promise<void> {
  // PR3（#3）：中止引发 → 按 cancelled 收尾，不标 failed、不告警
  if (deps.isolation.abortController.signal.aborted) {
    logger.info('[orchestrator] executor 步骤因中止取消', {
      taskId: deps.taskId,
      stepId: step.id,
    });
    taskOrchestrator.markStepCancelled(step.id, '用户中止');
    await deps.persistCheckpoint();
    return;
  }
  const errMsg = e instanceof Error ? e.message : String(e);
  // B8（2026-11-09，设计稿 §5-3）：日预算闸门拒绝 ⇒ 放行前重试/重规划都不会通过，
  // 不进有界重试、不 escalate；如实落 failed 并让主循环立即收尾（终态回执标注预算原因）。
  if (e instanceof AppError && e.code === 'DAILY_BUDGET_EXCEEDED') {
    step.status = 'failed';
    step.terminationReason = DAILY_BUDGET_TERMINATION_REASON;
    step.error = errMsg;
    // 2026-11-10：失败步落终止原因（预算类有专用常量）
    taskOrchestrator.markStepFailed(step.id, errMsg, {
      terminationReason: DAILY_BUDGET_TERMINATION_REASON,
    });
    deps.recordLifecycle(
      'progress',
      TaskStatus.RUNNING,
      `Step stopped by daily budget: ${step.description}`
    );
    logger.warn('[orchestrator] 日预算耗尽，任务停止（不再重试）', {
      taskId: deps.taskId,
      stepId: step.id,
      error: errMsg.slice(0, 200),
    });
    await deps.persistCheckpoint();
    return;
  }
  const maxRetries = step.maxRetries ?? 3;
  if (step.retryCount < maxRetries) {
    // PR5（#5，2026-09-05）：执行级有界重试——瞬时工具/网络异常不直接终态 failed。
    // 复用 decide-retry 同一 retryCount 语义；重试在下一轮 executeAllSteps 中再次执行。
    step.status = 'pending';
    step.retryCount += 1;
    step.error = errMsg;
    deps.recordLifecycle(
      'progress',
      TaskStatus.RUNNING,
      `执行异常，重试 #${step.retryCount}/${maxRetries}: ${step.description}`
    );
    logger.info('[orchestrator] 步骤执行异常，进入有界重试', {
      taskId: deps.taskId,
      stepId: step.id,
      stepDesc: step.description.slice(0, 60),
      retryCount: step.retryCount,
      maxRetries,
      error: errMsg.slice(0, 200),
    });
    await deps.persistCheckpoint();
    return;
  }
  // 超限 → 升级 escalate（缺陷落 _lastEscalations → replan 通道；与 #5/#6 验收口径一致）
  step.status = 'failed';
  step.decision = 'escalate';
  step.error = `Exceeded max retries (${maxRetries}): ${errMsg}`;
  await deps.recordEscalation(step);
  await handleError(
    new AppError(
      step.error,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'PDCA_STEP_EXECUTION_EXHAUSTED',
      { taskId: deps.taskId, stepId: step.id, maxRetries }
    ),
    { module: 'tasks:longRunning', action: 'executor_exhausted' }
  );
  // 2026-11-10：无终止原因的失败步统一记 retry_exhausted（此处即重试耗尽路径）
  taskOrchestrator.markStepFailed(step.id, step.error, {
    terminationReason: step.terminationReason ?? 'retry_exhausted',
  });
  await deps.persistCheckpoint(); // P0(M2)
  // §5 P1: 失败也回写执行摘要
  deps.emitTaskMessage([
    {
      role: 'assistant',
      content: `[任务步骤失败] ${step.description} — ${step.error}`,
    },
  ]);
  const dur = deps.stepDurations.get(step.id);
  if (dur) dur.endMs = Date.now();

  deps.recordLifecycle(
    'progress',
    TaskStatus.RUNNING,
    `Step failed (escalated): ${step.description} — ${step.error}`
  );
}

/**
 * 把工具入参路径解析为**绝对路径**（相对路径以任务工作区为根，与工具 cwd 同源）。
 *
 * 回滚录制需要绝对路径（pre-image 备份 + 快照 manifest 都用它定位源文件）。
 */
function toWorkspaceAbsolutePath(workspace: string, raw: string): string {
  return isAbsolute(raw) ? raw : resolve(workspace, raw);
}

/**
 * P3-2（复杂度清理）：放行后的**真实执行 + 记账**（从 `executeTools` 内联回调原样外移）。
 *
 * 副作用顺序与文案逐字未变：执行 → 安全拦截台账（steering）→ 阻塞命令台账（续跑短路）→
 * 产物读写台账（写后读回补做）→ 耗时统计 → 结果级失败判定 → 同参只读缓存。
 * `toolStart` 由调用方传入：耗时仍自**本次调用入口**起算（含前置门耗时），口径不变。
 */
async function runAuthorizedToolCall(args: {
  tc: { id: string; name: string; arguments: Record<string, unknown> };
  tool: Tool;
  callContext: ToolUseContext;
  readOnlyCall: boolean;
  toolStart: number;
  deps: StepExecutionDeps;
  step: PlanStep;
  stepStats: StepExecutionStats;
  writtenPaths: Set<string>;
  readPaths: Set<string>;
  repeatedReads: RepeatedReadCache;
}): Promise<{ outcome: ToolCallOutcome; securityBlocked: boolean }> {
  const { tc, tool, callContext, deps, step, stepStats } = args;
  // 2026-11-28：写类工具**执行前**记 pre-image（undo 的唯一内容来源）。
  // 本链直调 `tool.execute`，不经过 chat 的 `ToolExecutionService` ⇒ 必须显式补。
  // 判据与"产物读写台账"同源（`classifyArtifactAccess`），避免两处口径分裂。
  const access = classifyArtifactAccess(tc.name, tc.arguments);
  if (access?.kind === 'write') {
    await trackPlanWriteBeforeExecute({
      sessionId: deps.getSessionId(),
      path: toWorkspaceAbsolutePath(deps.isolation.workspace, access.path),
      toolName: tc.name,
      planId: deps.getPlanId(),
      stepId: step.id,
    });
  }
  // 保留键可能随合法参数一起出现（解析失败时携带诊断）⇒ 执行前剥除，不污染工具入参
  // F5（2026-11-22）：统一超时 + 取消（派生 controller 交给工具）
  let toolResult = await runWithToolDeadline(
    (controller) =>
      tool.execute(stripArgParseErrorKey(tc.arguments), {
        ...callContext,
        abortController: controller,
      }),
    {
      parentSignal: callContext.abortController?.signal,
      onTimeout: (timeoutMs) =>
        logger.warn('[orchestrator] 工具执行超时，已取消底层执行', {
          taskId: deps.taskId,
          toolName: tc.name,
          toolCallId: tc.id,
          timeoutMs,
        }),
    }
  );
  // P2-1（2026-11-22，G5）：出参契约校验（fail-closed）——本链路直调 `tool.execute`，
  // 此前完全不做 outputSchema 校验；已失败的结果保留原失败归因，不被 schema 校验覆盖。
  const outputSchemaError =
    toolResult.success !== false
      ? validateToolOutputShape(tool, toolResult)
      : null;
  if (outputSchemaError) {
    logger.warn(
      '[orchestrator] 工具出参不符合 outputSchema 声明（fail-closed）',
      {
        taskId: deps.taskId,
        toolName: tc.name,
        toolCallId: tc.id,
        error: outputSchemaError,
      }
    );
    toolResult = buildOutputSchemaFailureResult(
      tc.name,
      outputSchemaError,
      toolResult
    );
  }
  // 2026-10-08（steering）：被安全策略拦截的工具名先记账，本轮结束后统一注入改道指令。
  // 2026-11-08（真机 `pdca_mw6yabdj`）：**等人工审批 ≠ 硬拦截** —— ask 结果也带
  // `securityIntercepted`，若同样注入"立即改道"，用户批准的那条命令会被模型主动
  // 改写成等价写法（`-e` → `--eval`）⇒ 命中新指纹再弹一张卡（3 轮不收敛）。
  const securityBlocked =
    isSecurityIntercepted(toolResult) && !isPendingApproval(toolResult);
  // LRO-13：安全门硬拦截的命令入账（随 checkpoint 持久化）⇒ 续跑短路。
  // 记账门槛（只认 `metadata.securityIntercepted`、只认命令工具）在台账侧判定；
  // 普通工具报错不入账 —— 那不是"确定性撞墙"，重放有意义。
  if (deps.blockedCommands && isSecurityIntercepted(toolResult)) {
    deps.blockedCommands.record({
      toolName: tc.name,
      args: tc.arguments,
      cwd: deps.isolation.workspace,
      result: toolResult,
    });
  }
  // 2026-10-08（机械保障 · 写后读回）：登记本步的产物读写台账。
  // 仅在**调用未报错**时登记（失败调用不构成"已写入/已读回"）。
  {
    const tr = toolResult as
      | { success?: boolean; error?: string }
      | null
      | undefined;
    const ok = !!tr && tr.error === undefined && tr.success !== false;
    if (access && ok) {
      (access.kind === 'write' ? args.writtenPaths : args.readPaths).add(
        access.path
      );
    }
  }
  const elapsed = Date.now() - args.toolStart;
  stepStats.toolTotalMs += elapsed;
  if (elapsed > stepStats.slowestToolMs) {
    stepStats.slowestToolMs = elapsed;
    stepStats.slowestToolName = tc.name;
  }
  const resultPreview: string =
    typeof toolResult === 'string'
      ? (toolResult as string).slice(0, 100)
      : typeof toolResult === 'object' && toolResult !== null
        ? JSON.stringify(toolResult).slice(0, 100)
        : String(toolResult).slice(0, 100);
  // 2026-10-22：结果级失败（未抛错但自述失败）不得记为「成功」/计入 success——
  // 实测 file_write 的错误文案就以 `data` 返回，日志却写「工具执行成功」且 failed:0。
  const resultFailure = describeToolResultFailure(toolResult);
  if (resultFailure) {
    logger.warn('[orchestrator] 工具执行失败（结果级）', {
      taskId: deps.taskId,
      stepId: step.id,
      toolName: tc.name,
      toolCallId: tc.id,
      elapsedMs: elapsed,
      errorPreview: resultFailure.slice(0, 200),
      resultPreview,
    });
  } else {
    // P2-1（2026-11-04）：逐工具成功降 debug —— 每步汇总见「TAORLoop 步骤收尾」。
    logger.debug('[orchestrator] 工具执行成功', {
      taskId: deps.taskId,
      stepId: step.id,
      toolName: tc.name,
      toolCallId: tc.id,
      elapsedMs: elapsed,
      resultType: typeof toolResult,
      resultPreview,
    });
  }
  rememberRepeatedRead(
    tc,
    args.readOnlyCall,
    toolResult,
    resultFailure,
    args.repeatedReads
  );
  return {
    securityBlocked,
    outcome: {
      toolCallId: tc.id,
      toolName: tc.name,
      result: toolResult,
      ...(resultFailure ? { error: resultFailure } : {}),
    },
  };
}

/**
 * PR-5（2026-10-23）：为"工具要求人工审批"的调用补提交 Inbox 卡片。
 *
 * 为什么需要：LRO 步骤内的工具直调**绕过权限层**（任务启动即视为用户授权），
 * 但工具自身仍可能返回 `requireApproval`（bash AST 不确定 / media 删除等）。
 * 此前这样的调用没有任何卡片可批 ⇒ 审查门只能判"未产出" ⇒ retry/escalate。
 *
 * 元数据与 `PermissionChecker._submitToInbox` 同形（同指纹 hash ⇒ 批准后工具重发命中
 * 放行缓存），并额外带 `pdcaTaskId`：批准后由 `inboxApproval` 回到
 * `LongRunningTaskOrchestrator.resumeAfterApproval` 续跑挂起步骤。
 *
 * 失败仅告警（审批卡缺失不应让步骤执行本身崩掉）。
 */
async function submitStepApprovalCards(args: {
  taskId: string;
  sessionId: string;
  stepId: string;
  executed: ReadonlyArray<{
    toolCallId?: string;
    toolName?: string;
    arguments?: Record<string, unknown>;
    result?: unknown;
  }>;
  summary: ReturnType<typeof summarizeToolOutcomes>;
}): Promise<void> {
  const pending = args.summary.outcomes.filter((o) => o.pendingApproval);
  if (pending.length === 0) return;
  try {
    const { inboxManager } =
      await import('@openliri/service/runtime/InboxManager');
    const {
      hashCommandForExecution,
      hashApprovalFingerprint,
      resolveApprovalFingerprint,
      previewApprovalFingerprint,
      findPendingApprovalId,
    } = await import('@openliri/infra/permission');

    /** 本次已建卡的工具名（同一步骤同一工具只建一张，见下方注释） */
    const alreadyCarded = new Set<string>();

    for (const outcome of pending) {
      // 2026-11-07 真机：步骤被 ask 拦下后模型会换着命令重试，旧实现给**每个不同命令**
      // 各建一张卡（真机一步 11 张）⇒ 同一工具本次只建第一张；步骤恢复后若仍用别的
      // 命令，会在下一轮重新建卡（不会永久丢失审批通道）。
      const toolName = outcome.toolName ?? '';
      if (alreadyCarded.has(toolName)) continue;
      alreadyCarded.add(toolName);
      const call = args.executed.find(
        (r) =>
          r.toolName === outcome.toolName &&
          (!outcome.toolCallId || r.toolCallId === outcome.toolCallId)
      );
      const input = call?.arguments ?? {};
      const fingerprint = resolveApprovalFingerprint(outcome.toolName, input);
      const command = typeof input.command === 'string' ? input.command : '';
      // 风险等级与选项集走 `@openliri/infra/permission` 的唯一实现（P0 三档 + EXTERNAL 收窄），
      // 避免 LRO 步骤卡与聊天侧审批卡再次漂移（真机 `pdca_mw7l43fu`：此前只有 approve_session）。
      const risk = resolveRiskClass(outcome.toolName, input);
      const options = buildApprovalOptions({
        toolName: outcome.toolName,
        command,
        risk,
      });
      // 2026-11-08（真机 `pdca_mw6mbd7w`）：**命令类工具的放行键是命令文本本身**
      // （`BashTool`/`PowerShellTool` 都按 `hashCommandForExecution(command)` 查缓存）。
      // 此前一律对 `fingerprint`（`bash:{"command":…}`）取 hash ⇒ 与执行端永不相等，
      // 用户批准后同一条命令仍被 ask（"批了不生效"）。
      const commandHash =
        isCommandToolName(outcome.toolName) && command.trim()
          ? hashCommandForExecution(command)
          : hashCommandForExecution(fingerprint);
      // 2026-11-08（真机 `pdca_mw6mktrf`）：**必须随卡带上工具自己给出的执行作用域**。
      // 执行端（`BashTool.resolveApprovalState`）查缓存时会传 `approvalScope`；放行记录若
      // 没有 `scopeDigest`（`scopeBound:false`），`isApproved` 按 fail-closed 判**不命中**
      // ⇒ 用户批准后同一条命令照样被 ask。作用域/快照由工具在 ask 结果里给出，此处照抄。
      const resultMeta = (
        call?.result as { metadata?: Record<string, unknown> } | undefined
      )?.metadata;
      const approvalScope = resultMeta?.approvalScope;
      const approvalSnapshot = resultMeta?.approvalSnapshot;

      const existingId = await findPendingApprovalId(inboxManager, {
        sessionId: args.sessionId,
        toolName: outcome.toolName,
        approvalHash: commandHash,
      });
      if (existingId) {
        logger.info('[orchestrator] 步骤审批卡已存在，复用', {
          taskId: args.taskId,
          stepId: args.stepId,
          toolName: outcome.toolName,
          inboxItemId: existingId,
        });
        continue;
      }

      await inboxManager.submit({
        sessionId: args.sessionId,
        type: 'approval',
        title: `工具审批: ${outcome.toolName}`,
        message: `工具 '${outcome.toolName}' 请求执行（PDCA 步骤）\n${
          command
            ? `命令: ${command}`
            : `参数: ${JSON.stringify(input).slice(0, 300)}`
        }`,
        options,
        offlineCapable: true,
        source: 'permission',
        metadata: {
          toolName: outcome.toolName,
          // 与聊天侧审批卡同口径（UI/审计可据此展示风险等级）
          risk,
          taskId: args.taskId,
          stepId: args.stepId,
          commandHash,
          approvalFingerprintHash: hashApprovalFingerprint(fingerprint),
          approvalFingerprintPreview: previewApprovalFingerprint(fingerprint),
          approvalScopeKind: 'once',
          command: command || undefined,
          inputPreview: buildRedactedInputPreview(input, 200),
          // 2026-11-08：作用域/快照随卡落库 —— 缺了会让批准记录 `scopeBound:false`，
          // 执行端按 fail-closed 判不命中（"批了不生效"）。
          ...(approvalScope ? { approvalScope } : {}),
          ...(approvalSnapshot ? { approvalSnapshot } : {}),
          // B0-3（2026-10-30）：补来源模块，避免 Inbox 记 `missing source reference`
          // 并把 LRO 步骤审批卡标记为孤儿（无法回连到步骤）。
          sourceModule: 'lro-step',
          /** PR-5：批准后由 inboxApproval 回到 PDCA（步骤级挂起恢复） */
          pdcaTaskId: args.taskId,
          ...(outcome.approvalReason
            ? { approvalReason: outcome.approvalReason }
            : {}),
        },
      });
      logger.info('[orchestrator] 已提交步骤审批卡', {
        taskId: args.taskId,
        stepId: args.stepId,
        toolName: outcome.toolName,
      });
    }
  } catch (e) {
    logger.warn('[orchestrator] 步骤审批卡提交失败（不阻塞步骤收尾）', {
      taskId: args.taskId,
      stepId: args.stepId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
