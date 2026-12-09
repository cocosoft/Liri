// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * planPhase —— LRTO 的 PLAN 阶段（LRO 拆分批 U-22/S1）
 *
 * **来源**：从 `LongRunningTaskOrchestrator.ts` 外移 `executePlanPhase`（175 行）。
 *
 * **职责（单一：把任务描述变成 Plan）**：
 *   ① 增量 replan 提示（有上次缺陷时只修订受影响部分）
 *   ② Planner 调用 → 结构化解析（失败 ⇒ 一次修复重问 ⇒ 仍失败则整体失败）
 *   ③ 验收标准可证性机械校验（命中 ⇒ 一次纠正重问；**绝不静默丢弃**）
 *   ④ 创建 Plan（工作区隔离）+ 生命周期/OTel 收口
 *
 * **行为等价**：提示词文案、日志字段、异常类型与 OTel 语义**逐字未变**。
 */

import { SpanStatusCode } from '@opentelemetry/api';

import {
  findFormOnlyCriteria,
  findUnprovableCriteria,
} from '@modules/tasks/successCriteria';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { throwIfAborted } from '@modules/agent';

import {
  draftFromSubmitPlanToolCalls,
  parsePlanDraft,
  SUBMIT_PLAN_TOOL_NAME,
} from '../planOutputParser';
import type { Plan } from '../TaskOrchestrator';
import { STEP_STATUS_COMPLETED } from '../TaskOrchestrator';
import { TaskStatus } from '../types';
// N-3（2026-11-06）：规划阶段失败 ⇒ 终态 PDCA 事件（否则前端「编排进行中」永不收敛）
import { emitPdcaLiveEvent } from '../PdcaLiveEvents';
import {
  normalizeExecutorResult,
  PLANNER_ROLE,
  type ExecutorFn,
} from './contracts.js';
import {
  repairAcceptanceCriteria,
  repairPlanJson,
  resolvePlannerMaxOutputTokens,
  roleToolNames,
  workspacePathConstraint,
} from './plannerSupport.js';
// P0-C（2026-12-06）：计划产物只能引用当前需求，禁止复用 docs/ 下其他需求的 PRD
import {
  assertPlanRequirementScope,
  buildRequirementScopeSection,
} from './planScope.js';
// P1（2026-11-10）：demand 计划剔除纯校验步骤（纯函数，含依赖重映射）
import { dropVerificationOnlySteps } from './stepPlanFilter.js';

const logger = getLogger('tasks:longRunning');

/**
 * C9（2026-11-05）：Planner 的**结构化输出**工具（合成定义）。
 *
 * 只用于出站函数定义（`extraTools`），**不注册、不执行**——调用方直接读 `toolCalls`。
 * 与文本 JSON 解析共用同一套字段校验（`parsePlanDraft`），不产生第二份契约。
 */
const SUBMIT_PLAN_TOOL = {
  name: SUBMIT_PLAN_TOOL_NAME,
  description: '提交执行计划。必须通过本工具提交；不要只输出自然语言或代码块。',
  input_schema: {
    type: 'object',
    properties: {
      steps: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        description: '按执行顺序排列的步骤描述',
      },
      acceptanceCriteria: {
        type: 'array',
        items: { type: 'string' },
        description: '与 steps 等长的可证验收标准',
      },
      dependsOn: {
        type: 'array',
        description:
          '可选：第 i 步依赖的前置步骤下标（0-based，不允许自依赖/依赖后续）',
        items: { type: 'array', items: { type: 'integer', minimum: 0 } },
      },
      expectedArtifacts: {
        type: 'array',
        description:
          '与 steps 等长：每步执行后**必须存在**的产物（工作区相对路径）；该步不产出文件时填空数组 []',
        items: { type: 'array', items: { type: 'string' } },
      },
    },
    required: ['steps'],
  },
} as const;

/** 上次执行遗留的缺陷（增量 replan 的输入） */
export interface PlanEscalation {
  stepDescription: string;
  defects: string[];
}

export interface PlanPhaseDeps {
  taskId: string;
  isolation: Parameters<ExecutorFn>[0]['isolation'];
  setPhase: (phase: 'plan') => Promise<void>;
  recordLifecycle: (phase: string, status: TaskStatus, detail?: string) => void;
  lastEscalations: ReadonlyArray<PlanEscalation>;
  executor: ExecutorFn;
  resolveWorkspaceId: (sessionId: string) => Promise<string | undefined>;
  createPlan: (
    description: string,
    steps: string[],
    sessionId: string,
    existingTaskIds: string[] | undefined,
    acceptanceCriteria: string[],
    workspaceId: string | undefined,
    dependsOn: number[][] | undefined,
    expectedArtifacts?: string[][]
  ) => Plan;
  setPlanId: (planId: string) => void;
  /**
   * B2（2026-11-09）：会话处于 demand（许愿式）自主度 ⇒ **验收标准前置**校验。
   * 缺失时先纠正一次，仍缺失则抛出 `PLAN_CRITERIA_MISSING`（fail-closed）。
   */
  demand?: boolean;
  /**
   * 2026-11-10（真机 `pdca_mwa9kw4i`）：上一轮计划的步骤快照（含状态）。
   *
   * 增量 replan 时把**已完成步骤的原始描述**显式喂给 planner —— 此前提示词只列了失败步，
   * planner 需从零重写其余步骤，实测会改写描述 ⇒ 编排器按描述复用产物时匹配不到（复用落地 0）。
   */
  previousSteps?: ReadonlyArray<{ description: string; status: string }>;
}

/**
 * 增量 replan 的「上一轮步骤」上下文（2026-11-10）。
 *
 * 为什么不走 `PlanPhaseDeps`：宿主的编排器已顶到 R04-001 的 2000 行上限，加字段/传参
 * 会直接触发门禁。此处按 **taskId** 暂存、读取即删（一次规划一份），并发任务互不影响。
 */
const replanStepContext = new Map<
  string,
  Array<{ description: string; status: string }>
>();

/** 由 `resumeFromCheckpoint` 在 replan 分支写入（同一任务下一次规划读取后即清） */
export function setReplanSteps(
  taskId: string,
  steps: Array<{ description: string; status: string }>
): void {
  replanStepContext.set(taskId, steps);
}

function takeReplanSteps(
  taskId: string
): Array<{ description: string; status: string }> | undefined {
  const steps = replanStepContext.get(taskId);
  replanStepContext.delete(taskId);
  return steps;
}

/** 增量 replan 提示词里"已完成步骤"的展示上限（防提示词膨胀） */
const MAX_LISTED_COMPLETED_STEPS = 10;
/** 单条已完成步骤描述的展示上限 */
const COMPLETED_STEP_DESC_CHARS = 160;

/**
 * 渲染「上一轮已完成步骤」段落（2026-11-10）。
 *
 * 目的：让 planner **看得见**必须逐字保留的描述。此前提示词只有"逐字一致"这条抽象约束，
 * 却没有任何原文可对照 ⇒ 实测被改写、复用落地 0（真机 `pdca_mwa9kw4i`）。
 * 只列 `completed` 步（`pending`/`failed` 本来就要重规划），并按条数/长度截断。
 */
function renderCompletedStepsSection(
  steps: ReadonlyArray<{ description: string; status: string }> | undefined
): string {
  const completed = (steps ?? [])
    .filter((s) => s.status === STEP_STATUS_COMPLETED)
    .slice(0, MAX_LISTED_COMPLETED_STEPS);
  if (completed.length === 0) return '';
  const lines = completed.map((s) => {
    const desc =
      s.description.length > COMPLETED_STEP_DESC_CHARS
        ? `${s.description.slice(0, COMPLETED_STEP_DESC_CHARS)}…`
        : s.description;
    return `- "${desc}"`;
  });
  return `\n上次计划中**已完成**的步骤（这些描述必须原样出现在新计划里，不得改写、合并或删除）：\n${lines.join('\n')}`;
}

/** Phase 1: PLAN —— 生成（或修订）执行计划。 */
export async function runPlanPhase(
  description: string,
  sessionId: string,
  deps: PlanPhaseDeps
): Promise<Plan> {
  throwIfAborted(deps.isolation);
  await deps.setPhase('plan');
  deps.recordLifecycle('started', TaskStatus.RUNNING, 'Plan phase started');

  const otel = getOTelTracing();
  const span = otel.startSpanSafe('pdca.plan', {
    'task.id': deps.taskId,
    'session.id': sessionId,
  });

  const repairDeps = {
    taskId: deps.taskId,
    executor: deps.executor,
    isolation: deps.isolation,
  };

  try {
    // D5（M6，2026-08-13）：阶段回退增量 replan —— 仅重生成受缺陷影响部分，不全盘重来
    const replanSection =
      deps.lastEscalations.length > 0
        ? `\n\n【增量修订要求】（上次执行存在缺陷，仅修订受影响部分，未变部分沿用原计划）
上次失败步骤: ${deps.lastEscalations.map((e) => `"${e.stepDescription}"`).join('、')}
缺陷清单:
${
  deps.lastEscalations
    .flatMap((e) => e.defects)
    .map((d) => `- ${d}`)
    .join('\n') || '- （无明细，按失败步骤范围修订）'
}
修订范围: 仅针对上述缺陷重规划受影响步骤；与缺陷无关的已有步骤保持原样。
复用要求（硬约束）：与缺陷无关的步骤，其 step 描述必须与上次计划**逐字一致**（供编排器按描述复用已完成产物）。${renderCompletedStepsSection(deps.previousSteps ?? takeReplanSteps(deps.taskId))}`
        : '';

    // 让 Planner 分析并输出步骤
    const planPrompt = `请分析以下任务并输出 JSON 格式的执行计划：
任务描述: ${description}
${workspacePathConstraint(deps.isolation.workspace)}
${buildRequirementScopeSection(description)}
${replanSection}

输出格式：
{
  "steps": ["步骤1描述", "步骤2描述"],
  "acceptanceCriteria": ["步骤1的验收标准", "步骤2的验收标准"],
  "expectedArtifacts": [["output/a.md"], []],
  "dependsOn": [[], [0], [0, 1]]
}
说明：dependsOn 为可选字段，长度与 steps 对齐；
第 i 步依赖 steps 中哪些前置步骤，填这些步骤的下标（0-based）；无依赖填 []；
不允许依赖自身或后续步骤（依赖错误时执行器会按无依赖/串行安全兜底）。
expectedArtifacts 与 steps 等长：每步**承诺产出**的文件（工作区相对路径），
执行器会在该步结束时逐个校验存在性，缺失即判该步失败；不产出文件的步骤填 []。

输出要求（C9）：**必须调用 \`${SUBMIT_PLAN_TOOL_NAME}\` 工具**提交计划
（steps / acceptanceCriteria / expectedArtifacts / dependsOn）；不要只输出自然语言或代码块。`;

    // 2026-11-08（真机 `pdca_mw7te6i5`）：预算读 DB 的 `max_output_tokens`（见解析函数注释）
    // P2-2：若 agent_roles 覆盖 planner 模型，预算按覆盖后的模型解析
    const plannerMaxTokens = await resolvePlannerMaxOutputTokens();
    const rawResult = await deps.executor({
      systemPrompt: PLANNER_ROLE.systemPrompt,
      userPrompt: planPrompt,
      tools: roleToolNames(PLANNER_ROLE),
      // C9：合成工具（仅出站；不进注册表、不被执行）——结构化输出的唯一入口
      extraTools: [SUBMIT_PLAN_TOOL],
      taskType: PLANNER_ROLE.taskType,
      // P2-2：Planner 的模型可由 agent_roles 覆盖
      roleId: PLANNER_ROLE.roleId,
      // 2026-11-08（真机 `pdca_mw7q12pb`）：给思考型模型留出输出预算，见常量注释
      maxTokens: plannerMaxTokens,
      isolation: deps.isolation,
    });
    const result = normalizeExecutorResult(rawResult);
    const planText = result.content;
    const finishReason =
      typeof rawResult === 'string' ? undefined : rawResult.finishReason;

    // 解析 Planner 输出（U-01，2026-10-17）：只接受结构化计划；
    // C9（2026-11-05）优先级：① `submit_plan` 工具调用 → ② 文本 JSON（兼容不支持 tools 的模型）
    // → ③ 一次修复重问；仍失败则整体失败 —— **禁止按行切分兜底**。
    let steps: string[] = [description];
    let acceptance: string[] = [];
    // 1-1a（2026-09-03）：可选依赖（按步骤 0-based 序号）。仅首轮规划解析——
    // 增量 replan（缺陷修订）时步骤编号与旧计划可能漂移，填充错误依赖风险大于收益，保持串行保守。
    let dependsOn: number[][] | undefined;
    // P0-1（2026-12-08）：每步声明的产物路径（与 steps 索引对齐；缺省 ⇒ 不校验）
    let expectedArtifacts: string[][] | undefined;

    const structured = draftFromSubmitPlanToolCalls(result.toolCalls);
    let draft = structured?.draft;
    let planSource: 'tool-call' | 'text' | 'repair' = 'tool-call';
    let parseReason = '';
    if (!draft) {
      const parsedPlan = parsePlanDraft(planText);
      draft = parsedPlan.ok ? parsedPlan.draft : undefined;
      planSource = 'text';
      if (!parsedPlan.ok) parseReason = parsedPlan.reason;
    }
    if (!draft) {
      // 2026-11-08（真机 `pdca_mw7q12pb`）：**预算耗尽 ⇒ 立刻失败，不再重问**。
      // 证据：`llm_call_records.output_tokens` 恰好等于上限、`finish_reason=max_tokens`、
      // content 为空且零 tool_call ⇒ 输出预算全被「思考」吃掉。用同一提示词重问只会
      // 再烧 60~70 s 并得到同样结果（实测连续两次）。
      //
      // 2026-11-08（真机 `pdca_mw7q8q3l`）：**输出被截断**同样不能重问 —— 该任务的重问
      // reason 是 `json-parse-error: SyntaxError: JSON Parse error: Unterminated string`
      // （字符串未闭合）⇒ 模型输出了 JSON 但被 `max_tokens` 截断；同一预算重问只会再截一次，
      // 白烧 69 s 后才报「已重问一次」这种含糊结论（首轮 reason 是 `empty-output`）。
      const cutOff =
        /^(max_tokens|length)$/i.test(finishReason ?? '') ||
        /Unterminated|Unexpected end/i.test(parseReason);
      if (cutOff) {
        const hadContent = planText.trim().length > 0;
        throw new AppError(
          (hadContent
            ? `规划模型输出被截断（${finishReason ? `finish_reason=${finishReason}` : parseReason}，上限 ${plannerMaxTokens}）`
            : '规划模型把输出预算全用于「思考」，未产出任何计划内容') +
            '。请把「模型管理 → 任务分工 → 规划」改为**非思考**模型，或调大该模型的输出上限。',
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          hadContent ? 'PLAN_OUTPUT_TRUNCATED' : 'PLAN_OUTPUT_BUDGET_EXHAUSTED',
          {
            taskId: deps.taskId,
            finishReason,
            maxTokens: plannerMaxTokens,
            outputLength: planText.length,
            parseReason,
          }
        );
      }
      logger.warn(
        '[orchestrator] Planner 未给出可解析的结构化计划（submit_plan / 文本均失败），发起一次修复重问',
        {
          taskId: deps.taskId,
          reason: parseReason || 'unknown',
          toolCalls: result.toolCalls.map((c) => c.name),
        }
      );
      draft = await repairPlanJson(
        repairDeps,
        description,
        planText,
        parseReason || 'unknown'
      );
      planSource = 'repair';
    }
    if (!draft) {
      throw new AppError(
        'Planner 输出无法解析为有效计划（已重问一次）',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'PLAN_PARSE_FAILED',
        {
          taskId: deps.taskId,
          outputPreview: planText.slice(0, 200),
          // 2026-11-08：把解析原因与预算带出 —— 否则只能看到「无法解析」，无从判断
          // 是格式错、被截断还是别的（真机 `pdca_mw7q8q3l` 排查时缺这两项）。
          parseReason: parseReason || 'unknown',
          maxTokens: plannerMaxTokens,
        }
      );
    }

    steps = draft.steps;
    acceptance = draft.acceptanceCriteria;
    // 长度与 steps 对齐（多出的忽略；缺失的步骤视为"未声明产物"）
    expectedArtifacts = draft.expectedArtifacts?.slice(0, draft.steps.length);
    logger.info('[orchestrator] Planner 计划解析成功', {
      taskId: deps.taskId,
      source: planSource,
      steps: draft.steps.length,
      hasDependsOn: Array.isArray(draft.dependsOn),
      declaredArtifactSteps:
        expectedArtifacts?.filter((paths) => paths.length > 0).length ?? 0,
    });
    if (deps.lastEscalations.length === 0 && Array.isArray(draft.dependsOn)) {
      dependsOn = draft.dependsOn.map((deps2) =>
        deps2.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0)
      );
    }

    // P1（2026-11-10，真机 `pdca_mw9g2qzz` / `pdca_mw9hyf0j`）：许愿式会话的规划期
    // **剔除纯校验步骤** —— 产物读回已由 `lro/stepArtifacts` 机械补做、验收由 `ReviewGate`
    // 统一判定，把"读取确认 / 校验七章 / grep 检查"当独立步骤只会重复读写同一产物、
    // 吃光轮次预算并触发 IO 循环守卫。非 demand 会话行为不变。
    if (deps.demand && steps.length > 1) {
      const filtered = dropVerificationOnlySteps({
        steps,
        acceptance,
        dependsOn,
      });
      if (filtered.droppedIndexes.length > 0) {
        logger.info('[orchestrator] demand 计划剔除纯校验步骤', {
          taskId: deps.taskId,
          dropped: filtered.droppedIndexes.map((index) => index + 1),
          kept: filtered.steps.length,
        });
        // 产物声明与步骤索引同源：被剔除的步骤，其声明一并移除（防错位）
        expectedArtifacts = expectedArtifacts?.filter(
          (_, index) => !filtered.droppedIndexes.includes(index)
        );
        steps = filtered.steps;
        acceptance = filtered.acceptance ?? acceptance;
        dependsOn = filtered.dependsOn ?? dependsOn;
      }
    }

    // 2026-10-08（方案1 全面修复）：验收标准**可证性**机械校验。
    // 提示词层已写明"必须可被工具输出直接证明"，但真机实测 planner 仍有波动（写出
    // "严格 6 字节/无 BOM"、"必须调用 glob"、"可写性须显式写入测试" 等**原理上不可证**的条件）⇒
    // 验证器骨架规定「无法判定 ⇒ passed:false」⇒ 该条恒 false ⇒ checkPassRate 偏低 ⇒ REJECT。
    // 处置：命中则**用一条纠正指令重问 planner 一次**（只重写验收标准，步骤不变）；
    // **绝不静默丢弃**条目——纠正后仍命中则原样保留并告警（可观测）。
    const unprovable = findUnprovableCriteria(acceptance);
    if (unprovable.length > 0) {
      logger.warn('[orchestrator] 验收标准含"工具无法证明"条目，发起一次纠正', {
        taskId: deps.taskId,
        offending: unprovable.slice(0, 5),
      });
      const repaired = await repairAcceptanceCriteria(
        repairDeps,
        description,
        steps,
        unprovable
      );
      if (repaired) acceptance = repaired;
      const stillUnprovable = findUnprovableCriteria(acceptance);
      if (stillUnprovable.length > 0) {
        logger.warn(
          '[orchestrator] 验收标准经一次纠正后仍含不可证条目（原样保留，不丢弃）',
          { taskId: deps.taskId, offending: stillUnprovable.slice(0, 5) }
        );
      } else {
        logger.info('[orchestrator] 验收标准纠正成功（全部落在可证面内）', {
          taskId: deps.taskId,
          count: acceptance.length,
        });
      }
    }

    // PR-5（2026-10-23）：验收标准**仅形式命中**（如只写「grep 命中 ≥1 行」）⇒ 同样纠正一次。
    // 方案 §3.10.5 R5：骨架稿也能满足形式条件 ⇒ 单步"假通过"。仍**不静默丢弃**（纠正失败原样保留）。
    const formOnly = findFormOnlyCriteria(acceptance);
    if (formOnly.length > 0) {
      logger.warn('[orchestrator] 验收标准仅形式命中，发起一次内容化纠正', {
        taskId: deps.taskId,
        offending: formOnly.slice(0, 5),
      });
      const repaired = await repairAcceptanceCriteria(
        repairDeps,
        description,
        steps,
        formOnly,
        'form-only'
      );
      if (repaired) acceptance = repaired;
      const stillFormOnly = findFormOnlyCriteria(acceptance);
      if (stillFormOnly.length > 0) {
        logger.warn(
          '[orchestrator] 验收标准经一次纠正后仍过于形式化（原样保留，不丢弃）',
          { taskId: deps.taskId, offending: stillFormOnly.slice(0, 5) }
        );
      }
    }

    // B2（2026-11-09）：demand（许愿式）会话 —— **验收标准前置**（fail-closed）。
    // 许愿式没有人在环上兜底：某步若无可判定验收标准，REVIEW 阶段就失去判定锚点
    // ⇒ 不允许"先干再说"。缺失 ⇒ 复用同一纠正通道重问一次（只重写验收标准）；
    // 仍缺失 ⇒ 抛出终止（启动器落失败回执，用户可见）。
    if (deps.demand) {
      const missingSteps = steps
        .map((_, i) => i)
        .filter((i) => !(acceptance[i] ?? '').trim());
      if (missingSteps.length > 0) {
        logger.warn('[orchestrator] demand 计划缺少验收标准，发起一次纠正', {
          taskId: deps.taskId,
          missing: missingSteps.map((i) => i + 1),
        });
        const repaired = await repairAcceptanceCriteria(
          repairDeps,
          description,
          steps,
          missingSteps.map((i) => `第${i + 1}步：${steps[i]}（验收标准缺失）`),
          'missing'
        );
        if (repaired) acceptance = repaired;
        const stillMissing = steps
          .map((_, i) => i)
          .filter((i) => !(acceptance[i] ?? '').trim());
        if (stillMissing.length > 0) {
          throw new AppError(
            'demand 计划缺少可判定的验收标准（已重问一次）',
            ErrorCategory.VALIDATION,
            ErrorSeverity.HIGH,
            'PLAN_CRITERIA_MISSING',
            {
              taskId: deps.taskId,
              missingSteps: stillMissing.map((i) => i + 1),
            }
          );
        }
        logger.info('[orchestrator] demand 验收标准纠正成功', {
          taskId: deps.taskId,
          count: missingSteps.length,
        });
      }
    }

    // P0-C（2026-12-06，会话 `session_mxbt7dyl9a56812e89`）：计划只能引用当前需求。
    // 真机规划器把其他需求的 docs/req-brief-req_3afc25b4c355.md 当模板 ⇒ PRD 需求链指错。
    // 发现越界即 fail-closed（不带着无关需求开工）；纠正后的验收标准也在此一并复核。
    assertPlanRequirementScope({
      taskId: deps.taskId,
      description,
      steps,
      acceptanceCriteria: acceptance,
    });

    // 创建 Plan（workspaceId 从会话解析，用于项目编排面板隔离）
    const workspaceId = await deps.resolveWorkspaceId(sessionId);
    const plan = deps.createPlan(
      description,
      steps,
      sessionId,
      undefined,
      acceptance,
      workspaceId,
      dependsOn,
      expectedArtifacts
    );

    deps.setPlanId(plan.id);
    deps.recordLifecycle(
      'progress',
      TaskStatus.RUNNING,
      `Plan created with ${steps.length} steps`
    );

    span?.setAttribute('plan.id', plan.id);
    span?.setAttribute('plan.steps', steps.length);
    otel.endSpanSafe(span, SpanStatusCode.OK);
    return plan;
  } catch (e) {
    await handleError(e, {
      module: 'tasks:longRunning',
      action: 'executePlanPhase',
      context: { taskId: deps.taskId },
    });
    // N-3（2026-11-06 真机）：规划阶段失败 = 本轮编排**已结束**，必须发终态事件。
    // 此前 `PLAN_PARSE_FAILED` 直接抛给调用方（只落可见回执 + handleError），前端
    // orchestrationStore 的最新事件停在 `pdca:auto_launched` ⇒ 浮动栏永久显示
    // 「PDCA 编排进行中」。放在本文件的统一 catch 里，覆盖规划阶段的全部失败出口。
    void emitPdcaLiveEvent(
      'pdca:stage:fail',
      { taskId: deps.taskId, sessionId },
      {
        stage: 'plan',
        // 状态取值走枚举（状态字面量棘轮：`'failed'` 不得裸写）
        status: TaskStatus.FAILED,
        message: `PDCA 规划失败：${
          e instanceof Error ? e.message : String(e)
        }`.slice(0, 200),
      }
    );
    otel.recordError(span, e instanceof Error ? e : new Error(String(e)));
    otel.endSpanSafe(span, SpanStatusCode.ERROR, String(e));
    throw e;
  }
}
