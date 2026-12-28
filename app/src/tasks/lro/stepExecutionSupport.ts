/**
 * stepExecution 顶层辅助/类型（P3-3 #1824/#1823 自 stepExecution.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import { LARGE_ARTIFACT_WRITE_RULE } from './stepPromptAssembly.js';
import type { ToolResult } from '@openliri/infra/utils/toolContract';
import type { AgentIsolation } from '@modules/agent';
import type { TAORLoop } from '@modules/query';
import {
  getToolRegistry,
  globalToolManager,
  findMissingRequiredParams,
  // F5（2026-11-22）：LRO 直调 `tool.execute` 的路径补齐统一超时 + 取消
  runWithToolDeadline,
} from '../../tools/index.js';
import type { Tool, ToolUseContext } from '../../tools/types/Tool.js';
import type { LifecyclePhase } from '../LifecycleTracker';
import type { Plan, PlanStep } from '../TaskOrchestrator';
import { TaskStatus } from '../types';
import type { ExecutorFn, TaskMessage } from './contracts.js';
import { isWorkspaceEmpty, roleToolNames } from './plannerSupport.js';
import {
  blockedReplayResult,
  findBlockedReplay,
  type BlockedCommandCandidateInput,
  type BlockedCommandEntry,
  type BlockedCommandProbeInput,
} from './blockedCommandLedger.js';
import { trimSummaryWithFooter } from '@openliri/tool-agent/AgentTool/summaryTrim';

const logger = getLogger('tasks:longRunning');

/**
 * 任务消息正文上限（字符）。
 *
 * 超限时用 `trimSummaryWithFooter` 保留头尾并显式标注省略量；禁止 `.slice(0, N)`
 * 静默截断（真机 `session_mxbt7dyl9a56812e89`：8 条消息恰好 500 字，结尾断在代码块中间，
 * 用户看不到结论）。
 */
export const TASK_MESSAGE_MAX_CHARS = 500;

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
export type ToolCallOutcome = {
  toolCallId?: string;
  toolName?: string;
  result?: unknown;
  error?: string;
  /** F6（2026-11-22）：结构化拦截/失败码（如 `workspace_escape_blocked`） */
  metadata?: Record<string, unknown>;
};

/** 单步执行统计（P2-1 的**每步汇总**口径：逐次日志降 debug，收尾一次性上报） */
export interface StepExecutionStats {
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
export const PREDECESSOR_RESULT_MAX_CHARS = 4000;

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
export function collectPredecessorFacts(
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
export function formatPredecessorFacts(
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
export function buildStepExecutionPrompt(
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
