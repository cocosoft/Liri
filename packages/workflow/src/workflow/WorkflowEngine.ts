// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * 工作流能力 seam（Service Definition + 注册表）
 *
 * 单一入口：各领域模块把自身编排能力实现为 `WorkflowProvider` 注册进来，
 * 调用方只依赖本 seam，不直接依赖具体实现（CS01 归一化 / R01 基础设施复用）。
 *
 * 依赖调度：**排序**与**成环检测**都复用 `core/systemgraph` 的图内核（投影成图后算拓扑序 /
 * 由成环错误判定），不依赖 app 的 `TaskDependencyService`（迁包时收口，语义不变）。
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { projectTaskGraph } from '@openliri/kernel';

import { WorkflowError } from './WorkflowError';
import { validateWorkflowOutputSchemaDefinition } from '@shared/utils/workflowOutputContract';
import { WorkflowStepLedger } from './WorkflowStepLedger';
import { startWorkflowRunTelemetry } from './WorkflowTelemetry';
import { runWorkflowScheduler } from './WorkflowScheduler';
import { attributeFailure } from './failureAttribution';
import type {
  WorkflowDefinition,
  WorkflowExecuteOptions,
  WorkflowRunEndInfo,
  WorkflowRunObserver,
  WorkflowRunResult,
  WorkflowRunStartInfo,
  WorkflowStepInvocationContext,
  WorkflowStepInvocationResult,
  WorkflowStepReporter,
  WorkflowStepSpec,
  WorkflowSummary,
} from './types';

const logger = getLogger('workflow:engine');

/** run id 序号（模块级单调计数，保证同 ms 内多次执行不撞 id） */
let runSeq = 0;

/**
 * 工作流 Provider：一个领域（如 doc）以自身实现满足 seam 契约
 */
export interface WorkflowProvider {
  /** Provider 唯一标识（重复注册将抛 fatal 错误） */
  readonly providerId: string;
  /** 声明本 Provider 承载的全部工作流定义 */
  listWorkflows(): WorkflowDefinition[];
  /**
   * 执行一个工作流定义。
   * @param definition 已通过静态校验、且步骤已按拓扑序排列的定义
   * @param params 运行时参数
   * @param signal 外部取消信号（P1-4）：Provider 应在**步骤边界**检查并在中止时返回 `cancelled`
   * @param stepReporter 步骤级上报（P1-3 待续）：Provider 在步骤边界上报起止；
   *   未上报（或不支持）时由 seam 账本兜底结算，配对不变式仍成立
   */
  execute(
    definition: WorkflowDefinition,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    stepReporter?: WorkflowStepReporter,
    stepContext?: unknown
  ): Promise<WorkflowRunResult>;
  /**
   * 可选**步骤级调用升级**（Phase 1 Task 1-2）：声明后由 seam 调度器接管
   * 并发/控制流/重试/超时/扇出；未声明时沿用 `execute()` 原路径（行为不变）。
   */
  invokeStep?(
    step: WorkflowStepSpec,
    context: WorkflowStepInvocationContext
  ): Promise<WorkflowStepInvocationResult>;
  /**
   * 可选评估器实现（#1620 统一 evaluator seam）：声明后 `loop.evaluator` / `evaluate`
   * 门可复用 Provider 侧评估器；未声明时回退到执行选项注入的 `evaluator` 或评估工具。
   */
  evaluateStep?(
    input: import('./types').WorkflowEvaluatorInput
  ):
    | Promise<import('./types').WorkflowStepEvaluationResult | unknown>
    | import('./types').WorkflowStepEvaluationResult
    | unknown;
  /**
   * 可选运行前闸门（Phase 1 Task 1-3）：声明 `invokeStep` 时由 seam 在调度前调用，
   * 用于权限预检/用量计数等（返回 `{ok:false,error}` 则整体拒绝，不发步骤事件）。
   */
  beginRun?(
    definition: WorkflowDefinition,
    params: Record<string, unknown>,
    stepContext?: unknown
  ): Promise<{ ok: true } | { ok: false; error: string }>;
}

/**
 * 工作流引擎（seam 实现）
 */
export class WorkflowEngine {
  private readonly providers = new Map<string, WorkflowProvider>();

  /**
   * 注册 Provider。
   *
   * 注册时即校验其全部工作流定义（fail loud，而非等到执行时才炸）；重复注册抛 fatal 错误。
   */
  registerProvider(provider: WorkflowProvider): void {
    if (this.providers.has(provider.providerId)) {
      throw new WorkflowError(
        `工作流 Provider 重复注册: ${provider.providerId}`,
        {
          code: 'WORKFLOW_PROVIDER_DUPLICATE',
          context: { providerId: provider.providerId },
        }
      );
    }

    const definitions = provider.listWorkflows();
    for (const definition of definitions) {
      this.validate(definition);
    }

    this.providers.set(provider.providerId, provider);
    logger.info('工作流 Provider 已注册', {
      providerId: provider.providerId,
      workflows: definitions.map((d) => d.name),
    });
  }

  /** 注销 Provider（按 LIFO 语义由调用方保证顺序） */
  unregisterProvider(providerId: string): boolean {
    const removed = this.providers.delete(providerId);
    if (removed) {
      logger.info('工作流 Provider 已注销', { providerId });
    }
    return removed;
  }

  /** 是否已注册指定 Provider */
  hasProvider(providerId: string): boolean {
    return this.providers.has(providerId);
  }

  /** 跨 Provider 汇总全部工作流 */
  listWorkflows(): WorkflowSummary[] {
    const summaries: WorkflowSummary[] = [];
    for (const provider of this.providers.values()) {
      for (const definition of provider.listWorkflows()) {
        summaries.push({
          name: definition.name,
          description: definition.description,
          providerId: provider.providerId,
        });
      }
    }
    return summaries;
  }

  /**
   * 静态校验工作流定义：步骤 id 唯一、`dependsOn` 引用存在、依赖无环。
   * @throws WorkflowError fatal=true
   */
  validate(definition: WorkflowDefinition): void {
    const ids = new Set<string>();
    for (const step of definition.steps) {
      if (ids.has(step.id)) {
        throw new WorkflowError(
          `工作流 ${definition.name} 步骤 id 重复: ${step.id}`,
          {
            code: 'WORKFLOW_STEP_ID_DUPLICATE',
            context: { workflow: definition.name, stepId: step.id },
          }
        );
      }
      ids.add(step.id);
    }

    for (const step of definition.steps) {
      for (const dependency of step.dependsOn ?? []) {
        if (!ids.has(dependency)) {
          throw new WorkflowError(
            `工作流 ${definition.name} 步骤 ${step.id} 依赖了不存在的步骤: ${dependency}`,
            {
              code: 'WORKFLOW_DEPENDENCY_MISSING',
              context: {
                workflow: definition.name,
                stepId: step.id,
                dependency,
              },
            }
          );
        }
      }
    }

    for (const step of definition.steps) {
      if (
        typeof step.id !== 'string' ||
        step.id.trim() === '' ||
        step.id !== step.id.trim() ||
        /[\s.]/.test(step.id)
      ) {
        throw new WorkflowError(
          `工作流 ${definition.name} 步骤 id 非法（不能为空、含点号或空白）: ${String(step.id)}`,
          {
            code: 'WORKFLOW_STEP_CONTROL_INVALID',
            context: { workflow: definition.name },
          }
        );
      }
      this.validateStepControls(definition.name, step);
    }
    if (definition.maxConcurrency !== undefined) {
      if (
        !Number.isInteger(definition.maxConcurrency) ||
        definition.maxConcurrency < 1
      ) {
        throw new WorkflowError(
          `工作流 ${definition.name} maxConcurrency 必须是 >=1 的整数`,
          {
            code: 'WORKFLOW_STEP_CONTROL_INVALID',
            context: {
              workflow: definition.name,
              maxConcurrency: definition.maxConcurrency,
            },
          }
        );
      }
    }
    if (
      definition.policy?.allowSideEffects !== undefined &&
      !['none', 'local', 'external'].includes(
        definition.policy.allowSideEffects
      )
    ) {
      throw new WorkflowError(
        `工作流 ${definition.name} policy.allowSideEffects 非法: ${String(definition.policy.allowSideEffects)}`,
        {
          code: 'WORKFLOW_POLICY_INVALID',
          context: { workflow: definition.name },
        }
      );
    }

    if (this.hasDependencyCycle(definition)) {
      throw new WorkflowError(`工作流 ${definition.name} 的步骤依赖成环`, {
        code: 'WORKFLOW_DEPENDENCY_CYCLE',
        context: { workflow: definition.name },
      });
    }
  }

  /** 校验步骤级控制字段（Phase 1 Task 1-1/1-2） */
  private validateStepControls(workflow: string, step: WorkflowStepSpec): void {
    const fail = (message: string): never => {
      throw new WorkflowError(message, {
        code: 'WORKFLOW_STEP_CONTROL_INVALID',
        context: { workflow, stepId: step.id },
      });
    };
    // #2476：空值安全与 kind/params/未知字段形状校验，非法输入抛 WorkflowError
    const rawStep = step as unknown as Record<string, unknown>;
    const allowedStepFields = new Set([
      'id',
      'description',
      'tool',
      'kind',
      'params',
      'dependsOn',
      'timeoutMs',
      'retry',
      'when',
      'else',
      'outputSchema',
      'gate',
      'criteria',
      'evaluate',
      'evaluator',
      'loop',
      'forEach',
      'onError',
    ]);
    for (const key of Object.keys(rawStep)) {
      if (!allowedStepFields.has(key)) {
        fail(`步骤 ${step.id} 含未知字段: ${key}`);
      }
    }
    if (step.kind !== undefined) {
      if (
        typeof step.kind !== 'string' ||
        !['tool', 'agent', 'team_task'].includes(step.kind)
      ) {
        fail(`步骤 ${step.id} kind 非法`);
      }
    }
    if (
      step.params !== undefined &&
      (!step.params ||
        typeof step.params !== 'object' ||
        Array.isArray(step.params))
    ) {
      fail(`步骤 ${step.id} params 必须是对象`);
    }
    for (const field of [
      'retry',
      'when',
      'gate',
      'loop',
      'forEach',
      'else',
    ] as const) {
      const value = rawStep[field];
      if (
        value !== undefined &&
        (!value || typeof value !== 'object' || Array.isArray(value))
      ) {
        fail(`步骤 ${step.id} ${field} 必须是对象`);
      }
    }
    if (
      step.timeoutMs !== undefined &&
      (!Number.isFinite(step.timeoutMs) || step.timeoutMs <= 0)
    ) {
      fail(`步骤 ${step.id} timeoutMs 必须是正数`);
    }
    if (step.retry !== undefined) {
      if (
        !Number.isInteger(step.retry.maxAttempts) ||
        step.retry.maxAttempts < 1
      ) {
        fail(`步骤 ${step.id} retry.maxAttempts 必须是 >=1 的整数`);
      }
      if (
        step.retry.backoffMs !== undefined &&
        (!Number.isFinite(step.retry.backoffMs) || step.retry.backoffMs < 0)
      ) {
        fail(`步骤 ${step.id} retry.backoffMs 必须是非负数`);
      }
    }
    if (step.when !== undefined) {
      if (typeof step.when.ref !== 'string' || step.when.ref.trim() === '') {
        fail(`步骤 ${step.id} when.ref 必须是非空字符串`);
      }
      if (!['exists', 'truthy', 'equals', 'notEquals'].includes(step.when.op)) {
        fail(`步骤 ${step.id} when.op 非法`);
      }
    }
    if (step.outputSchema !== undefined) {
      const errors = validateWorkflowOutputSchemaDefinition(
        step.outputSchema,
        `步骤 ${step.id} outputSchema`
      );
      if (errors.length > 0) fail(errors[0] as string);
    }
    if (step.gate !== undefined) {
      if (typeof step.gate.ref !== 'string' || step.gate.ref.trim() === '') {
        fail(`步骤 ${step.id} gate.ref 必须是非空字符串`);
      }
      if (!['exists', 'truthy', 'equals', 'notEquals'].includes(step.gate.op)) {
        fail(`步骤 ${step.id} gate.op 非法`);
      }
    }
    const validateCriteriaField = (path: string, value: unknown): void => {
      if (typeof value === 'string') {
        if (value.trim() === '') {
          fail(`${path} 必须是非空字符串或非空字符串数组`);
        }
        return;
      }
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        value.some((item) => typeof item !== 'string' || item.trim() === '')
      ) {
        fail(`${path} 必须是非空字符串或非空字符串数组`);
      }
    };
    const validateEvaluatorField = (path: string, value: unknown): void => {
      if (typeof value === 'string') {
        if (value.trim() === '') fail(`${path} 必须是非空字符串`);
        return;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(`${path} 必须是字符串或对象`);
      }
      const rec = value as Record<string, unknown>;
      if (
        rec.tool !== undefined &&
        (typeof rec.tool !== 'string' || rec.tool.trim() === '')
      ) {
        fail(`${path}.tool 必须是非空字符串`);
      }
      if (
        rec.kind !== undefined &&
        !['tool', 'agent', 'team_task'].includes(rec.kind as string)
      ) {
        fail(`${path}.kind 非法`);
      }
      if (
        rec.params !== undefined &&
        (!rec.params ||
          typeof rec.params !== 'object' ||
          Array.isArray(rec.params))
      ) {
        fail(`${path}.params 必须是对象`);
      }
      if (rec.criteria !== undefined) {
        validateCriteriaField(`${path}.criteria`, rec.criteria);
      }
      for (const key of Object.keys(rec)) {
        if (
          key !== 'tool' &&
          key !== 'kind' &&
          key !== 'params' &&
          key !== 'criteria'
        ) {
          fail(`${path} 含未知字段: ${key}`);
        }
      }
    };
    if (step.criteria !== undefined) {
      validateCriteriaField(`步骤 ${step.id} criteria`, step.criteria);
    }
    if (step.evaluate !== undefined) {
      validateEvaluatorField(`步骤 ${step.id} evaluate`, step.evaluate);
    }
    if (step.evaluator !== undefined) {
      validateEvaluatorField(`步骤 ${step.id} evaluator`, step.evaluator);
    }
    if (step.evaluate !== undefined && step.evaluator !== undefined) {
      fail(`步骤 ${step.id} 不能同时声明 evaluate 与 evaluator`);
    }
    if (
      step.forEach !== undefined &&
      (step.evaluate !== undefined || step.evaluator !== undefined)
    ) {
      fail(`步骤 ${step.id} forEach 不能与 evaluate/evaluator 同时声明`);
    }
    if (
      step.criteria !== undefined &&
      step.evaluate === undefined &&
      step.evaluator === undefined &&
      step.loop === undefined
    ) {
      fail(
        `步骤 ${step.id} criteria 必须与 evaluate/evaluator 或 loop 同时声明`
      );
    }
    if (step.else !== undefined) {
      if (step.forEach !== undefined) {
        fail(`步骤 ${step.id} else 不能与 forEach 同时使用`);
      }
      if (step.loop !== undefined) {
        fail(`步骤 ${step.id} else 不能与 loop 同时使用`);
      }
      const branch = step.else as unknown;
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) {
        fail(`步骤 ${step.id} else 必须是对象`);
      } else {
        const b = branch as {
          tool?: unknown;
          kind?: unknown;
          params?: unknown;
          timeoutMs?: unknown;
          retry?: { maxAttempts?: unknown; backoffMs?: unknown };
          outputSchema?: unknown;
        };
        if (
          b.kind !== undefined &&
          !['tool', 'agent', 'team_task'].includes(b.kind as string)
        ) {
          fail(`步骤 ${step.id} else.kind 非法`);
        }
        if (b.tool !== undefined) {
          if (typeof b.tool !== 'string' || b.tool.trim() === '') {
            fail(`步骤 ${step.id} else.tool 必须是非空字符串`);
          }
        } else if (b.kind === undefined || b.kind === 'tool') {
          // #1917：agent / team_task 分支无需显式 tool；tool 分支仍必填
          fail(`步骤 ${step.id} else.tool 必须是非空字符串`);
        }
        if (
          b.params !== undefined &&
          (!b.params || typeof b.params !== 'object' || Array.isArray(b.params))
        ) {
          fail(`步骤 ${step.id} else.params 必须是对象`);
        }
        if (
          b.timeoutMs !== undefined &&
          (typeof b.timeoutMs !== 'number' ||
            !Number.isFinite(b.timeoutMs) ||
            b.timeoutMs <= 0)
        ) {
          fail(`步骤 ${step.id} else.timeoutMs 必须是正数`);
        }
        if (b.retry !== undefined) {
          if (
            !Number.isInteger(b.retry.maxAttempts) ||
            (b.retry.maxAttempts as number) < 1
          ) {
            fail(`步骤 ${step.id} else.retry.maxAttempts 必须是 >=1 的整数`);
          }
          if (
            b.retry.backoffMs !== undefined &&
            (typeof b.retry.backoffMs !== 'number' ||
              !Number.isFinite(b.retry.backoffMs) ||
              b.retry.backoffMs < 0)
          ) {
            fail(`步骤 ${step.id} else.retry.backoffMs 必须是非负数`);
          }
        }
        if (b.outputSchema !== undefined) {
          const errors = validateWorkflowOutputSchemaDefinition(
            b.outputSchema,
            `步骤 ${step.id} else.outputSchema`
          );
          if (errors.length > 0) fail(errors[0] as string);
        }
        if (step.when === undefined) {
          fail(`步骤 ${step.id} else 必须与 when 同时声明`);
        }
      }
    }
    if (step.loop !== undefined) {
      if (step.forEach !== undefined) {
        fail(`步骤 ${step.id} loop 不能与 forEach 同时使用`);
      }
      if (
        !Number.isInteger(step.loop.maxIterations) ||
        step.loop.maxIterations < 1
      ) {
        fail(`步骤 ${step.id} loop.maxIterations 必须是 >=1 的整数`);
      }
      if (
        step.loop.maxDurationMs !== undefined &&
        (typeof step.loop.maxDurationMs !== 'number' ||
          !Number.isFinite(step.loop.maxDurationMs) ||
          step.loop.maxDurationMs <= 0)
      ) {
        fail(`步骤 ${step.id} loop.maxDurationMs 必须是正数`);
      }
      if (
        step.loop.maxTokens !== undefined &&
        (!Number.isInteger(step.loop.maxTokens) || step.loop.maxTokens < 1)
      ) {
        fail(`步骤 ${step.id} loop.maxTokens 必须是 >=1 的整数`);
      }
      if (step.loop.criteria !== undefined) {
        validateCriteriaField(
          `步骤 ${step.id} loop.criteria`,
          step.loop.criteria
        );
      }
      if (step.loop.evaluator !== undefined) {
        validateEvaluatorField(
          `步骤 ${step.id} loop.evaluator`,
          step.loop.evaluator
        );
      }
      if (step.loop.evaluate !== undefined) {
        validateEvaluatorField(
          `步骤 ${step.id} loop.evaluate`,
          step.loop.evaluate
        );
      }
      if (
        step.loop.evaluator !== undefined &&
        step.loop.evaluate !== undefined
      ) {
        fail(`步骤 ${step.id} loop 不能同时声明 evaluator 与 evaluate`);
      }
      const hasLoopExit =
        step.loop.until !== undefined ||
        step.loop.evaluator !== undefined ||
        step.loop.evaluate !== undefined ||
        step.loop.criteria !== undefined;
      if (!hasLoopExit) {
        fail(
          `步骤 ${step.id} loop.until 必须存在（或声明 evaluator/criteria）`
        );
      }
      const until = step.loop.until;
      if (until !== undefined) {
        if (typeof until.ref !== 'string' || until.ref.trim() === '') {
          fail(`步骤 ${step.id} loop.until.ref 必须是非空字符串`);
        }
        if (!['exists', 'truthy', 'equals', 'notEquals'].includes(until.op)) {
          fail(`步骤 ${step.id} loop.until.op 非法`);
        }
      }
    }
    if (step.forEach !== undefined) {
      if (
        typeof step.forEach.ref !== 'string' ||
        step.forEach.ref.trim() === ''
      ) {
        fail(`步骤 ${step.id} forEach.ref 必须是非空字符串`);
      }
      if (
        step.forEach.concurrency !== undefined &&
        (!Number.isInteger(step.forEach.concurrency) ||
          step.forEach.concurrency < 1)
      ) {
        fail(`步骤 ${step.id} forEach.concurrency 必须是 >=1 的整数`);
      }
      if (step.forEach.aggregate !== undefined) {
        const agg = step.forEach.aggregate as unknown;
        if (!agg || typeof agg !== 'object' || Array.isArray(agg)) {
          fail(`步骤 ${step.id} forEach.aggregate 必须是对象`);
        } else {
          const rec = agg as { mode?: unknown; threshold?: unknown };
          if (
            rec.mode !== 'all' &&
            rec.mode !== 'any' &&
            rec.mode !== 'threshold'
          ) {
            fail(
              `步骤 ${step.id} forEach.aggregate.mode 必须是 all | any | threshold`
            );
          }
          if (
            rec.mode === 'threshold' &&
            (!Number.isInteger(rec.threshold) || (rec.threshold as number) < 1)
          ) {
            fail(
              `步骤 ${step.id} forEach.aggregate.threshold 必须是 >=1 的整数`
            );
          }
        }
      }
    }
    if (
      step.onError !== undefined &&
      step.onError !== 'fail' &&
      step.onError !== 'continue'
    ) {
      fail(`步骤 ${step.id} onError 非法: ${String(step.onError)}`);
    }
  }

  /**
   * 按依赖拓扑序排列步骤（P0-1 接线期①：**投影为系统图后由图内核算序**）。
   *
   * 语义与既有实现保持一致（不改变任何执行序）：
   * - 无依赖声明 ⇒ 保持原顺序（图内核以**插入序**打破并列，投影即声明序）
   * - 图不可用（成环 / 依赖缺失 / 序不覆盖全部步骤）⇒ **回退原顺序**并告警
   *   （`validate()` 已在入口拦截成环，此处仅为"排序失败不中断执行"的既有兜底，但留痕）
   */
  orderSteps(definition: WorkflowDefinition): WorkflowStepSpec[] {
    try {
      const ordered = projectTaskGraph(definition.steps).topologicalOrder(
        'task'
      );
      const byId = new Map(definition.steps.map((step) => [step.id, step]));
      const steps: WorkflowStepSpec[] = [];
      for (const node of ordered) {
        const step = byId.get(node.id);
        if (step) steps.push(step);
      }
      // 拓扑序必须覆盖全部步骤；无法覆盖说明图不完整，回退原顺序（校验已拦截成环）
      return steps.length === definition.steps.length
        ? steps
        : [...definition.steps];
    } catch (error) {
      logger.warn('步骤拓扑排序失败，回退声明顺序', {
        workflow: definition.name,
        code: (error as { code?: string }).code,
        error: String(error),
      });
      return [...definition.steps];
    }
  }

  /** 取消宽限期默认值（ms）：中止后超过该时长仍未结算 → 强制结算（P2-2） */
  private static readonly DEFAULT_CANCEL_GRACE_MS = 5000;

  /**
   * 执行工作流。
   *
   * 查找失败（未知工作流 / 未注册任何 Provider）返回 `stopReason='error'`；
   * 约定义非法则抛 fatal 错误（编程错误不降级为运行期结果）。
   *
   * @param options 可选执行选项：`observer`（run 级观察，P1-3）、`signal`（外部取消，P1-4）、
   *   `gracePeriodMs`（取消宽限期，P2-2）。均未提供时行为与 P1-1 完全一致（D6）。
   */
  async execute(
    workflowName: string,
    params: Record<string, unknown>,
    options?: WorkflowExecuteOptions
  ): Promise<WorkflowRunResult> {
    const observer = options?.observer;
    const signal = options?.signal;
    // P2-2：取消宽限期——中止后超过该时长仍未结算，则强制结算（不等待在跑步骤）
    const gracePeriodMs =
      options?.gracePeriodMs ?? WorkflowEngine.DEFAULT_CANCEL_GRACE_MS;

    if (this.providers.size === 0) {
      logger.warn('无可用的工作流 Provider，拒绝执行', {
        workflow: workflowName,
      });
      return {
        stopReason: 'error',
        completedSteps: [],
        error: '未注册任何工作流 Provider，无法执行工作流',
      };
    }

    const found = this.find(workflowName);
    if (!found) {
      logger.warn('工作流不存在，拒绝执行', {
        workflow: workflowName,
        available: this.listWorkflows().map((w) => w.name),
      });
      return {
        stopReason: 'error',
        completedSteps: [],
        error: `未知工作流: ${workflowName}`,
      };
    }

    this.validate(found.definition);

    const ordered: WorkflowDefinition = {
      ...found.definition,
      steps: this.orderSteps(found.definition),
    };

    const providerId = found.provider.providerId;
    const startedAt = Date.now();
    const runId = `wf_${startedAt}_${++runSeq}`;
    const stepIds = ordered.steps.map((step) => step.id);
    // P1-3 待续：成员级账本（配对不变式的唯一执行者）。
    // Phase 3 Task 3-2：始终创建以统一记录步骤级指标/span；旧 Provider 在未注入
    // 观察者时仍收到 undefined 的 reporter（保持既有契约不变）。
    const stepLedger = new WorkflowStepLedger(
      runId,
      observer,
      stepIds,
      workflowName
    );
    const providerStepReporter = observer ? stepLedger : undefined;
    const runTelemetry = startWorkflowRunTelemetry({
      workflow: workflowName,
      providerId,
      runId,
    });

    this.notifyRunStart(observer, {
      runId,
      workflow: workflowName,
      providerId,
      steps: stepIds,
      startedAt,
    });

    // P1-4：调用前已被取消 → 不进入 Provider；仍发 start/end，保证 run 记录成对
    if (signal?.aborted) {
      const durationMs = Date.now() - startedAt;
      const cancelError = '运行在开始前已被取消';
      logger.warn('工作流在开始前已被取消', {
        workflow: workflowName,
        providerId,
        runId,
      });
      // 先结算成员级账本（此刻无 live 步骤，仅置封闭标记），再通知 run 结束
      stepLedger.close('cancelled');
      runTelemetry.finish({
        stopReason: 'cancelled',
        durationMs,
        completedSteps: 0,
        error: cancelError,
      });
      this.notifyRunEnd(observer, {
        runId,
        workflow: workflowName,
        providerId,
        stopReason: 'cancelled',
        completedSteps: [],
        error: cancelError,
        durationMs,
      });
      return {
        stopReason: 'cancelled',
        completedSteps: [],
        error: cancelError,
      };
    }

    logger.info('工作流执行开始', {
      workflow: workflowName,
      providerId,
      runId,
      stepCount: ordered.steps.length,
      steps: stepIds,
      paramsKeys: Object.keys(params),
    });

    // P2-2：有界结算——中止后不再等待"正在执行中"的步骤，宽限期到即强制结算。
    // 被放弃的 provider promise 必须挂 catch：否则其最终失败会成为 unhandled rejection。
    const provider = found.provider;
    // #1892：options.maxConcurrency 非法值快速失败，防止 NaN 0 worker/Infinity 无界并发
    if (
      options?.maxConcurrency !== undefined &&
      (!Number.isInteger(options.maxConcurrency) || options.maxConcurrency < 1)
    ) {
      throw new WorkflowError(
        `工作流 ${ordered.name} maxConcurrency 必须是 >=1 的整数`,
        {
          code: 'WORKFLOW_STEP_CONTROL_INVALID',
          context: {
            workflow: ordered.name,
            maxConcurrency: options.maxConcurrency,
          },
        }
      );
    }
    const maxConcurrency =
      options?.maxConcurrency ?? ordered.maxConcurrency ?? 1;
    const providerPromise =
      provider.invokeStep !== undefined
        ? (async (): Promise<WorkflowRunResult> => {
            if (provider.beginRun) {
              const gate = await provider.beginRun(
                ordered,
                params,
                options?.stepContext
              );
              if (!gate.ok) {
                return {
                  stopReason: 'error',
                  completedSteps: [],
                  failedSteps: [],
                  error: gate.error,
                };
              }
            }
            return runWorkflowScheduler({
              definition: ordered,
              params,
              provider: {
                providerId: provider.providerId,
                invokeStep: (step, context) =>
                  provider.invokeStep!(step, context),
                ...(provider.evaluateStep
                  ? {
                      evaluateStep: (input) => provider.evaluateStep!(input),
                    }
                  : {}),
              },
              runId,
              signal,
              maxConcurrency,
              stepReporter: stepLedger,
              stepContext: options?.stepContext,
              ...((options?.evaluator ?? options?.evaluate)
                ? { evaluator: options?.evaluator ?? options?.evaluate }
                : {}),
            });
          })()
        : provider.execute(
            ordered,
            params,
            signal,
            providerStepReporter,
            options?.stepContext
          );
    providerPromise.catch((error: unknown) => {
      logger.warn('被放弃的工作流执行最终失败（宽限期已强制结算）', {
        workflow: workflowName,
        providerId,
        runId,
        error: String(error),
      });
    });

    let result: WorkflowRunResult;
    try {
      const raced = await this.raceWithCancelGrace(
        providerPromise,
        signal,
        gracePeriodMs
      );
      if (raced === null) {
        // 宽限期到期 → 强制结算；正在执行的步骤仍在后台跑完，其结果被丢弃
        const graceDurationMs = Date.now() - startedAt;
        const graceError = `运行已取消：等待 ${gracePeriodMs}ms 宽限期后强制结算（正在执行的步骤将在后台跑完，其结果被丢弃）`;
        logger.warn('工作流取消宽限期到期，强制结算', {
          workflow: workflowName,
          providerId,
          runId,
          gracePeriodMs,
          durationMs: graceDurationMs,
        });
        // 结算成员级账本：为仍在执行的步骤合成结束事件，并**封闭**账本——
        // 被放弃的 Provider 之后即使继续上报也会被丢弃，不会出现在 run_end 之后
        stepLedger.close('cancelled');
        runTelemetry.finish({
          stopReason: 'cancelled',
          durationMs: graceDurationMs,
          completedSteps: 0,
          error: graceError,
        });
        this.notifyRunEnd(observer, {
          runId,
          workflow: workflowName,
          providerId,
          stopReason: 'cancelled',
          completedSteps: [],
          error: graceError,
          durationMs: graceDurationMs,
        });
        return {
          stopReason: 'cancelled',
          completedSteps: [],
          error: graceError,
        };
      }
      result = raced;
    } catch (error) {
      // Provider 抛出（fatal 或运行期异常）：先记录 run 结束再向上抛，不吞错
      const durationMs = Date.now() - startedAt;
      logger.warn('工作流执行抛出异常', {
        workflow: workflowName,
        providerId,
        runId,
        durationMs,
        error: String(error),
      });
      stepLedger.close('error');
      runTelemetry.finish({
        stopReason: 'error',
        durationMs,
        completedSteps: 0,
        error: String(error),
      });
      this.notifyRunEnd(observer, {
        runId,
        workflow: workflowName,
        providerId,
        stopReason: 'error',
        completedSteps: [],
        error: String(error),
        durationMs,
      });
      throw error;
    }

    const durationMs = Date.now() - startedAt;
    // 首个未完成的步骤 id（按执行序）——仅在运行期错误时给出
    const skipped = new Set(result.skippedSteps ?? []);
    // issue #1924：legacy Provider（无 invokeStep）未执行任何步骤即报错时不得误归因首步
    const failedStep =
      result.stopReason === 'error'
        ? result.failedSteps !== undefined
          ? result.failedSteps[0]
          : provider.invokeStep
            ? ordered.steps.find(
                (step) =>
                  !result.completedSteps.includes(step.id) &&
                  !skipped.has(step.id)
              )?.id
            : result.completedSteps.length > 0
              ? ordered.steps.find(
                  (step) =>
                    !result.completedSteps.includes(step.id) &&
                    !skipped.has(step.id)
                )?.id
              : undefined
        : undefined;

    logger.info('工作流执行结束', {
      workflow: workflowName,
      providerId,
      runId,
      stopReason: result.stopReason,
      completedSteps: result.completedSteps,
      durationMs,
    });

    // 先结算成员级账本（补齐未上报结束的步骤），再通知 run 结束——
    // 保证事件流中 run_end 恒为该 run 的最后一条
    stepLedger.close(result.stopReason);
    runTelemetry.finish({
      stopReason: result.stopReason,
      durationMs,
      completedSteps: result.completedSteps.length,
      ...(failedStep ? { failedStep } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    // P0-2（接线期②）：失败时做一次上游回溯，给出根因候选（成功路径不做任何额外计算）
    const attribution = failedStep
      ? attributeFailure({ runId, steps: ordered.steps, failedStep })
      : undefined;
    if (attribution) {
      logger.info('失败归因完成', {
        runId,
        workflow: workflowName,
        failedStep: attribution.failedStep,
        candidateCount: attribution.candidates.length,
        topCandidate: attribution.candidates[0]?.nodeId,
      });
    }
    this.notifyRunEnd(observer, {
      runId,
      workflow: workflowName,
      providerId,
      stopReason: result.stopReason,
      completedSteps: [...result.completedSteps],
      ...(failedStep ? { failedStep } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(attribution ? { rootCauseCandidates: attribution.candidates } : {}),
      durationMs,
    });

    return result;
  }

  /** 通知 run 开始：观察者异常只记日志，不影响工作流执行（监听器包含语义） */
  private notifyRunStart(
    observer: WorkflowRunObserver | undefined,
    info: WorkflowRunStartInfo
  ): void {
    if (!observer?.onRunStart) return;
    try {
      observer.onRunStart(info);
    } catch (error) {
      logger.warn('工作流观察者 onRunStart 失败（已忽略）', {
        runId: info.runId,
        error: String(error),
      });
    }
  }

  /**
   * 等待 Provider 结果，但支持有界取消（P2-2）。
   *
   * - 未提供 signal → 直接透传 provider promise（行为与 P1-1 / P1-4 一致）
   * - signal 中止 → 起宽限计时（`0` 立即）；到期 resolve `null` 表示"强制结算"
   * - 宽限内 Provider 先结算 → 返回其结果（错误原样 reject，交调用方处理）
   *
   * @returns Provider 结果；`null` 表示宽限期到期（调用方据此强制结算为 cancelled）
   */
  private raceWithCancelGrace(
    providerPromise: Promise<WorkflowRunResult>,
    signal: AbortSignal | undefined,
    gracePeriodMs: number
  ): Promise<WorkflowRunResult | null> {
    if (!signal) return providerPromise;

    return new Promise<WorkflowRunResult | null>((resolve, reject) => {
      let settled = false;
      let graceTimer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        signal.removeEventListener('abort', onAbort);
      };

      const settleAsCancelled = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      };

      const onAbort = (): void => {
        if (settled) return;
        if (gracePeriodMs <= 0) {
          settleAsCancelled();
          return;
        }
        graceTimer ??= setTimeout(settleAsCancelled, gracePeriodMs);
      };

      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();

      void providerPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }
      );
    });
  }

  /** 通知 run 结束：同上，观察者异常不得污染执行结果 */
  private notifyRunEnd(
    observer: WorkflowRunObserver | undefined,
    info: WorkflowRunEndInfo
  ): void {
    if (!observer?.onRunEnd) return;
    try {
      observer.onRunEnd(info);
    } catch (error) {
      logger.warn('工作流观察者 onRunEnd 失败（已忽略）', {
        runId: info.runId,
        error: String(error),
      });
    }
  }

  /** 按名称查找工作流定义及其 Provider */
  private find(
    workflowName: string
  ):
    | { provider: WorkflowProvider; definition: WorkflowDefinition }
    | undefined {
    for (const provider of this.providers.values()) {
      const definition = provider
        .listWorkflows()
        .find((item) => item.name === workflowName);
      if (definition) {
        return { provider, definition };
      }
    }
    return undefined;
  }

  /**
   * 成环检测：投影为任务子图后由图内核判定（与 `orderSteps()` 共用同一把尺子）。
   *
   * 与既往 `TaskDependencyService.hasCycle()` 语义一致：依赖缺失已在 `validate()` 前段拦截，
   * 故此处只需把「环 / 自环」映射为 `WORKFLOW_DEPENDENCY_CYCLE`；其它投影错误不吞。
   */
  private hasDependencyCycle(definition: WorkflowDefinition): boolean {
    try {
      projectTaskGraph(definition.steps).topologicalOrder('task');
      return false;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'SYSTEM_GRAPH_CYCLE' || code === 'SYSTEM_GRAPH_SELF_LOOP') {
        return true;
      }
      throw error;
    }
  }
}
