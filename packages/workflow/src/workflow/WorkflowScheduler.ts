/**
 * 步骤调度器（Phase 1 Task 1-1/1-2，2026-12-26）
 *
 * 当 Provider 声明 `invokeStep` 时由 `WorkflowEngine` 接管步骤级调度：
 * - 依赖拓扑分层 + 有界并发（`maxConcurrency`，默认 1 保持串行）
 * - 步骤级控制流：`when`（skipped）/ `timeoutMs` / `retry` / `onError:'continue'` / `forEach`
 * - 取消：外部 signal / 硬失败（onError='fail'）均中止后续启动并传递信号
 * - 事件配对：仍经 `WorkflowStepReporter` 上报，配对不变式由 seam 账本兜底
 *
 * 不做隐式重试（默认 1 次）；跳过（skipped）不算成功（不进 completedSteps）。
 */

import { resolveStepOutputRef } from './dataflow';
import { validateWorkflowOutputValue } from '@shared/utils/workflowOutputContract';
import {
  normalizeEvaluationCriteria,
  normalizeWorkflowEvaluationResult,
} from './evaluator';
import type {
  WorkflowDefinition,
  WorkflowEvaluationHistoryEntry,
  WorkflowEvaluator,
  WorkflowEvaluatorInput,
  WorkflowLoopStopReason,
  WorkflowRunResult,
  WorkflowStepCondition,
  WorkflowStepEvaluationResult,
  WorkflowStepEvaluatorSpec,
  WorkflowStepInvocationContext,
  WorkflowStepOutcome,
  WorkflowStepReporter,
  WorkflowStepIterationInfo,
  WorkflowStepSpec,
  WorkflowStepUsage,
} from './types';

/** 具备步骤调度能力的 Provider 最小面（避免循环依赖 WorkflowEngine 运行时） */
export interface StepInvocableProvider {
  readonly providerId: string;
  invokeStep(
    step: WorkflowStepSpec,
    context: WorkflowStepInvocationContext
  ): Promise<{ output?: unknown; usage?: WorkflowStepUsage }>;
  /** 可选评估器实现（#1620 统一 evaluator seam） */
  evaluateStep?(
    input: WorkflowEvaluatorInput
  ):
    | Promise<WorkflowStepEvaluationResult | unknown>
    | WorkflowStepEvaluationResult
    | unknown;
}

function resolveEvaluatorSpec(
  value: WorkflowStepEvaluatorSpec | string | undefined
): WorkflowStepEvaluatorSpec | undefined {
  if (typeof value === 'string') return { tool: value };
  return value;
}

function mergeCriteria(
  ...values: Array<string | string[] | undefined>
): string[] {
  const out: string[] = [];
  for (const value of values) {
    for (const item of normalizeEvaluationCriteria(value) ?? []) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

function tokenUsageCount(usage: WorkflowStepUsage | undefined): number {
  if (!usage) return 0;
  if (
    typeof usage.totalTokens === 'number' &&
    Number.isFinite(usage.totalTokens)
  ) {
    return Math.max(0, usage.totalTokens);
  }
  const input =
    typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)
      ? usage.inputTokens
      : 0;
  const output =
    typeof usage.outputTokens === 'number' &&
    Number.isFinite(usage.outputTokens)
      ? usage.outputTokens
      : 0;
  return Math.max(0, input + output);
}

export interface WorkflowSchedulerInput {
  definition: WorkflowDefinition;
  params: Record<string, unknown>;
  provider: StepInvocableProvider;
  runId: string;
  signal?: AbortSignal;
  maxConcurrency: number;
  stepReporter?: WorkflowStepReporter;
  stepContext?: unknown;
  evaluator?: WorkflowEvaluator;
}

class StepAbortedError extends Error {}

function isDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => isDeepEqual(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ra = a as Record<string, unknown>;
    const rb = b as Record<string, unknown>;
    const ka = Object.keys(ra);
    const kb = Object.keys(rb);
    return (
      ka.length === kb.length &&
      ka.every(
        (k) =>
          Object.prototype.hasOwnProperty.call(rb, k) &&
          isDeepEqual(ra[k], rb[k])
      )
    );
  }
  return false;
}

function evaluateCondition(
  condition: WorkflowStepCondition,
  outputs: Record<string, unknown>,
  vars?: Record<string, unknown>
): boolean {
  const actual = resolveStepOutputRef(condition.ref, outputs, vars);
  switch (condition.op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'truthy':
      return Boolean(actual);
    case 'equals':
      return isDeepEqual(actual, condition.value);
    case 'notEquals':
      return !isDeepEqual(actual, condition.value);
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new StepAbortedError('已取消'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new StepAbortedError('已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 评估器兜底超时（#2494）：step.timeoutMs 未配置时也限制评估器挂起时长 */
const DEFAULT_EVALUATOR_TIMEOUT_MS = 120_000;

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  onTimeout?: () => void
): Promise<T> {
  if (timeoutMs === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout?.();
      reject(new Error(`步骤执行超时（${timeoutMs}ms）`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

interface AttemptResult {
  kind: 'ok' | 'failed' | 'cancelled';
  output?: unknown;
  usage?: WorkflowStepUsage;
  error?: string;
  attempts: number;
}

/** 以重试 + 超时策略调用一次步骤（或一个扇出项） */
async function invokeWithPolicy(
  provider: StepInvocableProvider,
  step: WorkflowStepSpec,
  base: Omit<WorkflowStepInvocationContext, 'signal'>,
  signal: AbortSignal
): Promise<AttemptResult> {
  const maxAttempts = Math.max(1, step.retry?.maxAttempts ?? 1);
  const backoffMs = Math.max(0, step.retry?.backoffMs ?? 0);
  let attempts = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted) {
      return { kind: 'cancelled', attempts, error: '运行已取消' };
    }
    attempts = attempt;
    // #1892：每次尝试独立 AbortController，超时/重试前中止旧尝试避免并发重叠
    const attemptController = new AbortController();
    const onExternalAbort = (): void => attemptController.abort(signal.reason);
    signal.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const result = await withTimeout(
        provider.invokeStep(step, {
          ...base,
          signal: attemptController.signal,
        }),
        step.timeoutMs,
        () => attemptController.abort(new Error('步骤执行超时'))
      );
      if (step.outputSchema) {
        const detail = validateWorkflowOutputValue(
          step.outputSchema,
          result.output
        );
        if (detail) {
          throw new Error(`WORKFLOW_OUTPUT_CONTRACT_INVALID: ${detail}`);
        }
      }
      return {
        kind: 'ok',
        output: result.output,
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
        attempts,
      };
    } catch (error) {
      // @ignore-catch — 失败原因写入 lastError 并显式返回 failed/cancelled
      lastError = error instanceof Error ? error.message : String(error);
      if (signal.aborted) {
        return { kind: 'cancelled', attempts, error: lastError };
      }
      attemptController.abort(
        error instanceof Error ? error : new Error(lastError)
      );
      // #1895：权限/审批拒绝等确定性失败不重试
      if ((error as { nonRetryable?: unknown } | null)?.nonRetryable === true) {
        return { kind: 'failed', attempts, error: lastError };
      }
      if (attempt < maxAttempts) {
        try {
          await abortableSleep(backoffMs, signal);
        } catch {
          // @ignore-catch — abortableSleep 在取消时抛错，已转换为 cancelled 返回值
          return { kind: 'cancelled', attempts, error: '运行已取消' };
        }
      }
    } finally {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
  return { kind: 'failed', attempts, error: lastError };
}

/** 有界并发执行数组项（保持结果索引） */
async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        results[index] = await worker(items[index] as T, index);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

/** 执行一个具备 `invokeStep` 能力的 Provider 定义 */
export async function runWorkflowScheduler(
  input: WorkflowSchedulerInput
): Promise<WorkflowRunResult> {
  const {
    definition,
    params,
    provider,
    runId,
    signal,
    stepReporter,
    stepContext,
    evaluator,
  } = input;
  const rawMaxConcurrency = Number(input.maxConcurrency);
  const maxConcurrency =
    Number.isFinite(rawMaxConcurrency) && rawMaxConcurrency >= 1
      ? Math.floor(rawMaxConcurrency)
      : 1;

  const ordered = definition.steps;
  const pending = new Set(ordered.map((step) => step.id));
  const status = new Map<string, WorkflowStepOutcome | 'running' | 'pending'>();
  for (const step of ordered) status.set(step.id, 'pending');

  const outputs: Record<string, unknown> = {};
  const completedSteps: string[] = [];
  const failedSteps: string[] = [];
  const skippedSteps: string[] = [];
  const failureMessages: string[] = [];

  const localAbort = new AbortController();
  let hardFailure = false;
  const onParentAbort = (): void => localAbort.abort();
  if (signal) {
    if (signal.aborted) localAbort.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const combinedSignal = localAbort.signal;

  const reportStart = (step: WorkflowStepSpec): number => {
    const startedAt = Date.now();
    stepReporter?.onStepStart?.({
      stepId: step.id,
      tool: step.tool,
      description: step.description,
      startedAt,
    });
    return startedAt;
  };
  const reportEnd = (
    step: WorkflowStepSpec,
    outcome: WorkflowStepOutcome,
    opts?: {
      error?: string;
      attempts?: number;
      iterations?: WorkflowStepIterationInfo[];
      stopReason?: WorkflowLoopStopReason;
    }
  ): void => {
    stepReporter?.onStepEnd?.({
      stepId: step.id,
      outcome,
      ...(opts?.error ? { error: opts.error } : {}),
      ...(opts?.attempts !== undefined ? { attempts: opts.attempts } : {}),
      ...(opts?.iterations && opts.iterations.length > 0
        ? { iterations: opts.iterations }
        : {}),
      ...(opts?.stopReason ? { stopReason: opts.stopReason } : {}),
    });
  };

  /** 调用统一评估器（注入回调 / Provider evaluateStep / 评估工具三选一） */
  const invokeEvaluator = async (args: {
    step: WorkflowStepSpec;
    spec: WorkflowStepEvaluatorSpec | undefined;
    iteration: number;
    output: unknown;
    criteria: string[];
    history: WorkflowEvaluationHistoryEntry[];
    feedback?: string;
    vars?: Record<string, unknown>;
    signal: AbortSignal;
  }): Promise<WorkflowStepEvaluationResult> => {
    const {
      step,
      spec,
      iteration,
      output,
      criteria,
      history,
      feedback,
      vars,
      signal: evalSignal,
    } = args;
    const input: WorkflowEvaluatorInput = {
      workflow: definition.name,
      runId,
      stepId: step.id,
      step,
      iteration,
      output,
      outputs,
      criteria,
      history: [...history],
      ...(feedback !== undefined ? { feedback } : {}),
      ...(vars !== undefined ? { vars } : {}),
      signal: evalSignal,
    };
    let raw: unknown;
    let usage: WorkflowStepUsage | undefined;
    // #2494：评估器调用必须受超时约束，否则评估器挂起会把工作流永久阻塞
    const evaluatorTimeoutMs = step.timeoutMs ?? DEFAULT_EVALUATOR_TIMEOUT_MS;
    const evaluatorController = new AbortController();
    const onEvaluatorAbort = (): void =>
      evaluatorController.abort(evalSignal.reason);
    evalSignal.addEventListener('abort', onEvaluatorAbort, { once: true });
    const evaluatorSignal = evaluatorController.signal;
    try {
      if (spec?.tool) {
        const evaluatorStep: WorkflowStepSpec = {
          id: `${step.id}__evaluate`,
          description: `evaluate ${step.id}`,
          tool: spec.tool,
          ...(spec.kind !== undefined ? { kind: spec.kind } : {}),
          params: {
            ...(spec.params ?? {}),
            // #1891：评估器保留字段不允许被 spec.params/运行时 params 覆盖
            criteria,
            output,
            iteration,
            ...(feedback !== undefined ? { feedback } : {}),
          },
        };
        const res = await withTimeout(
          provider.invokeStep(evaluatorStep, {
            runId,
            // #1891：评估器上下文参数优先，不透传工作流运行时 params 覆盖保留字段
            params: {},
            outputs,
            ...(vars !== undefined ? { vars } : {}),
            stepContext,
            signal: evaluatorSignal,
            iteration,
            criteria,
            ...(feedback !== undefined ? { feedback } : {}),
            evaluationHistory: [...history],
          }),
          evaluatorTimeoutMs,
          () => evaluatorController.abort(new Error('评估器执行超时'))
        );
        raw = res.output;
        usage = res.usage;
      } else if (evaluator) {
        raw = await withTimeout(
          Promise.resolve(evaluator({ ...input, signal: evaluatorSignal })),
          evaluatorTimeoutMs,
          () => evaluatorController.abort(new Error('评估器执行超时'))
        );
      } else if (provider.evaluateStep) {
        raw = await withTimeout(
          Promise.resolve(
            provider.evaluateStep({ ...input, signal: evaluatorSignal })
          ),
          evaluatorTimeoutMs,
          () => evaluatorController.abort(new Error('评估器执行超时'))
        );
      } else {
        // spec 存在（含 criteria）但没有任何评估器实现 ⇒ fail-closed
        throw new Error(
          '未提供评估器实现（evaluator/evaluateStep/评估工具均不可用）'
        );
      }
    } finally {
      evalSignal.removeEventListener('abort', onEvaluatorAbort);
    }
    const normalized = normalizeWorkflowEvaluationResult(raw);
    if (usage && !normalized.usage) normalized.usage = usage;
    return normalized;
  };

  const skipWithoutTool = (step: WorkflowStepSpec, reason: string): void => {
    status.set(step.id, 'skipped');
    skippedSteps.push(step.id);
    reportStart(step);
    reportEnd(step, 'skipped', { error: reason });
  };

  const runStep = async (rawStep: WorkflowStepSpec): Promise<void> => {
    let step = rawStep;
    status.set(step.id, 'running');

    // 1) 条件判定（失败 ⇒ failed，不静默当跳过；不满足 + else ⇒ 切替代分支）
    if (step.when) {
      let matched: boolean;
      try {
        matched = evaluateCondition(step.when, outputs);
      } catch (error) {
        // @ignore-catch — 条件解析失败已转为步骤 failed 并记入 failureMessages
        const message = error instanceof Error ? error.message : String(error);
        status.set(step.id, 'failed');
        failedSteps.push(step.id);
        const reason = `步骤 ${step.id}(${step.tool}) 条件解析失败: ${message}`;
        failureMessages.push(reason);
        reportStart(step);
        reportEnd(step, 'failed', { error: reason });
        if (step.onError !== 'continue') {
          hardFailure = true;
          localAbort.abort();
        }
        return;
      }
      if (!matched) {
        if (!step.else) {
          status.set(step.id, 'skipped');
          skippedSteps.push(step.id);
          reportStart(step);
          reportEnd(step, 'skipped');
          return;
        }
        const branch = step.else;
        const mergedParams =
          step.params !== undefined || branch.params !== undefined
            ? { ...(step.params ?? {}), ...(branch.params ?? {}) }
            : undefined;
        step = {
          ...step,
          tool: branch.tool ?? step.tool,
          kind: branch.kind ?? step.kind,
          params: mergedParams,
          timeoutMs: branch.timeoutMs ?? step.timeoutMs,
          retry: branch.retry ?? step.retry,
          outputSchema: branch.outputSchema ?? step.outputSchema,
          when: undefined,
          else: undefined,
        };
      }
    }
    reportStart(step);

    // 1.5) 程序化门（#1620）：不满足 ⇒ 步骤失败（区别于 when 的 skipped）
    if (step.gate) {
      let passed: boolean;
      try {
        passed = evaluateCondition(step.gate, outputs);
      } catch (error) {
        // @ignore-catch — 门禁引用解析失败已转为步骤 failed 并记入 failureMessages
        const message = error instanceof Error ? error.message : String(error);
        const reason = `步骤 ${step.id}(${step.tool}) 门禁解析失败: ${message}`;
        status.set(step.id, 'failed');
        failedSteps.push(step.id);
        failureMessages.push(reason);
        reportEnd(step, 'failed', { error: reason });
        if (step.onError !== 'continue') {
          hardFailure = true;
          localAbort.abort();
        }
        return;
      }
      if (!passed) {
        const reason = `步骤 ${step.id}(${step.tool}) 门禁未通过: ${step.gate.ref} ${step.gate.op}`;
        status.set(step.id, 'failed');
        failedSteps.push(step.id);
        failureMessages.push(reason);
        reportEnd(step, 'failed', { error: reason });
        if (step.onError !== 'continue') {
          hardFailure = true;
          localAbort.abort();
        }
        return;
      }
    }

    // 1.8) 有界循环（#1620）：until/评估器通过即完成；耗尽 ⇒ 失败（WORKFLOW_LOOP_EXHAUSTED）
    //      评估型循环（evaluator-optimizer）：每轮生成 → 评估 → 反馈回灌下一轮。
    if (step.loop) {
      const loopSpec = step.loop;
      const maxIterations = loopSpec.maxIterations;
      const evalSpec = resolveEvaluatorSpec(
        loopSpec.evaluator ??
          loopSpec.evaluate ??
          step.evaluator ??
          step.evaluate
      );
      const criteria = mergeCriteria(
        step.criteria,
        loopSpec.criteria,
        evalSpec?.criteria
      );
      const hasEvaluator = Boolean(
        evalSpec || evaluator || provider.evaluateStep || criteria.length > 0
      );
      const loopStartedAt = Date.now();
      let totalAttempts = 0;
      let totalTokens = 0;
      let lastFeedback: string | undefined;
      const history: WorkflowEvaluationHistoryEntry[] = [];
      const iterations: WorkflowStepIterationInfo[] = [];

      const failLoop = (
        reason: string,
        stopReason: WorkflowLoopStopReason
      ): void => {
        delete outputs[step.id];
        status.set(step.id, 'failed');
        failedSteps.push(step.id);
        failureMessages.push(reason);
        reportEnd(step, 'failed', {
          error: reason,
          attempts: totalAttempts,
          iterations,
          stopReason,
        });
        if (step.onError !== 'continue') {
          hardFailure = true;
          localAbort.abort();
        }
      };
      const cancelLoop = (error: string): void => {
        delete outputs[step.id];
        status.set(step.id, 'cancelled');
        reportEnd(step, 'cancelled', {
          error,
          attempts: totalAttempts,
          iterations,
          stopReason: 'cancelled',
        });
      };

      for (let iteration = 1; iteration <= maxIterations; iteration++) {
        const iterationStartedAt = Date.now();
        const loopVars = {
          iteration,
          feedback: lastFeedback,
        };
        const res = await invokeWithPolicy(
          provider,
          step,
          {
            runId,
            params,
            outputs,
            vars: loopVars,
            stepContext,
            iteration,
            ...(criteria.length > 0 ? { criteria } : {}),
            ...(lastFeedback !== undefined ? { feedback: lastFeedback } : {}),
            evaluationHistory: [...history],
          },
          combinedSignal
        );
        const iterationDurationMs = Date.now() - iterationStartedAt;
        const iterationTokens = tokenUsageCount(res.usage);
        totalAttempts += res.attempts;
        totalTokens += iterationTokens;
        const baseRecord: WorkflowStepIterationInfo = {
          iteration,
          ok: false,
          attempts: res.attempts,
          durationMs: iterationDurationMs,
          ...(iterationTokens > 0 ? { tokens: iterationTokens } : {}),
          ...(criteria.length > 0 ? { criteria } : {}),
        };
        if (res.kind === 'cancelled') {
          iterations.push({
            ...baseRecord,
            error: res.error ?? '已取消',
            stopReason: 'cancelled',
          });
          cancelLoop(res.error ?? '运行已取消');
          return;
        }
        if (res.kind === 'failed') {
          iterations.push({
            ...baseRecord,
            error: res.error ?? '未知错误',
            stopReason: 'error',
          });
          failLoop(
            `步骤 ${step.id}(${step.tool}) 循环迭代失败: ${res.error ?? '未知错误'}`,
            'error'
          );
          return;
        }

        // 暂存本轮输出：until/评估器可引用 steps.<id>.output，下一轮调用也可经 $ref 读取上一轮反馈
        outputs[step.id] = res.output;
        const record: WorkflowStepIterationInfo = {
          ...baseRecord,
          ok: true,
        };
        if (combinedSignal.aborted) {
          record.ok = false;
          record.error = '运行已取消';
          record.stopReason = 'cancelled';
          iterations.push(record);
          cancelLoop('运行已取消');
          return;
        }

        let evaluation: WorkflowStepEvaluationResult | undefined;
        if (hasEvaluator) {
          try {
            evaluation = await invokeEvaluator({
              step,
              spec: evalSpec,
              iteration,
              output: res.output,
              criteria,
              history,
              ...(lastFeedback !== undefined ? { feedback: lastFeedback } : {}),
              vars: loopVars,
              signal: combinedSignal,
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (combinedSignal.aborted) {
              record.ok = false;
              record.error = message || '运行已取消';
              record.stopReason = 'cancelled';
              iterations.push(record);
              cancelLoop(record.error);
              return;
            }
            record.ok = false;
            record.error = message;
            record.stopReason = 'error';
            iterations.push(record);
            failLoop(
              `步骤 ${step.id}(${step.tool}) 评估器失败(WORKFLOW_EVALUATOR_ERROR): ${message}`,
              'error'
            );
            return;
          }
          const evalTokens = tokenUsageCount(evaluation.usage);
          if (evalTokens > 0) {
            totalTokens += evalTokens;
            record.tokens = (record.tokens ?? 0) + evalTokens;
          }
          record.decision = evaluation.decision;
          if (evaluation.verdict !== undefined) {
            record.verdict = evaluation.verdict;
          }
          record.passed = evaluation.passed;
          if (evaluation.confidence !== undefined) {
            record.confidence = evaluation.confidence;
          }
          if (evaluation.checks !== undefined) {
            record.checks = evaluation.checks;
          }
          if (evaluation.feedback !== undefined) {
            record.feedback = evaluation.feedback;
          }
          if (evaluation.decision === 'unknown') {
            record.ok = false;
            record.error =
              evaluation.feedback ?? '评估器未返回有效判定（fail-closed）';
            record.stopReason = 'error';
            iterations.push(record);
            failLoop(
              `步骤 ${step.id}(${step.tool}) 评估器失败(WORKFLOW_EVALUATOR_ERROR): ${record.error}`,
              'error'
            );
            return;
          }
          if (combinedSignal.aborted) {
            record.ok = false;
            record.error = '运行已取消';
            record.stopReason = 'cancelled';
            iterations.push(record);
            cancelLoop('运行已取消');
            return;
          }
        }

        let untilSatisfied = true;
        if (loopSpec.until) {
          try {
            untilSatisfied = evaluateCondition(
              loopSpec.until,
              outputs,
              loopVars
            );
          } catch (error) {
            // @ignore-catch — 循环条件解析失败已转为步骤 failed 并记入 failureMessages
            const message =
              error instanceof Error ? error.message : String(error);
            record.ok = false;
            record.error = message;
            record.stopReason = 'error';
            iterations.push(record);
            failLoop(
              `步骤 ${step.id}(${step.tool}) 循环条件解析失败: ${message}`,
              'error'
            );
            return;
          }
        }
        const evaluatorPassed = evaluation ? evaluation.passed : true;
        const done = evaluatorPassed && untilSatisfied;
        if (evaluation) {
          history.push({
            iteration,
            output: res.output,
            passed: evaluation.passed,
            ...(evaluation.verdict !== undefined
              ? { verdict: evaluation.verdict }
              : {}),
            decision: evaluation.decision,
            ...(evaluation.confidence !== undefined
              ? { confidence: evaluation.confidence }
              : {}),
            ...(evaluation.feedback !== undefined
              ? { feedback: evaluation.feedback }
              : {}),
            ...(evaluation.checks !== undefined
              ? { checks: evaluation.checks }
              : {}),
            ...(criteria.length > 0 ? { criteria } : {}),
          });
        }
        if (done) {
          record.stopReason = 'passed';
          iterations.push(record);
          status.set(step.id, 'completed');
          completedSteps.push(step.id);
          reportEnd(step, 'completed', {
            attempts: totalAttempts,
            iterations,
            stopReason: 'passed',
          });
          return;
        }
        iterations.push(record);
        if (evaluation) {
          lastFeedback =
            evaluation.feedback ??
            `评估未通过（${evaluation.verdict ?? evaluation.decision}）`;
        }
        if (
          loopSpec.maxDurationMs !== undefined &&
          Date.now() - loopStartedAt >= loopSpec.maxDurationMs
        ) {
          const elapsed = Date.now() - loopStartedAt;
          record.stopReason = 'budget_exhausted';
          failLoop(
            `步骤 ${step.id}(${step.tool}) 循环预算耗尽(WORKFLOW_LOOP_BUDGET_EXHAUSTED): ` +
              `已耗时 ${elapsed}ms 达到 maxDurationMs=${loopSpec.maxDurationMs}ms`,
            'budget_exhausted'
          );
          return;
        }
        if (
          loopSpec.maxTokens !== undefined &&
          totalTokens > loopSpec.maxTokens
        ) {
          record.stopReason = 'budget_exhausted';
          failLoop(
            `步骤 ${step.id}(${step.tool}) 循环预算耗尽(WORKFLOW_LOOP_BUDGET_EXHAUSTED): ` +
              `已消耗 tokens ${totalTokens} 超过 maxTokens=${loopSpec.maxTokens}`,
            'budget_exhausted'
          );
          return;
        }
      }
      const lastRecord = iterations[iterations.length - 1];
      if (lastRecord) lastRecord.stopReason = 'max_iterations';
      failLoop(
        `步骤 ${step.id}(${step.tool}) 循环耗尽(WORKFLOW_LOOP_EXHAUSTED): ` +
          `达到最大迭代 ${maxIterations} 仍未满足 until 条件`,
        'max_iterations'
      );
      return;
    }

    // 2) 列表扇出
    if (step.forEach) {
      let items: unknown;
      try {
        items = resolveStepOutputRef(step.forEach.ref, outputs);
      } catch (error) {
        // @ignore-catch — 扇出引用解析失败已转为步骤 failed 并记入 failureMessages
        const message = error instanceof Error ? error.message : String(error);
        const reason = `步骤 ${step.id}(${step.tool}) 扇出引用解析失败: ${message}`;
        status.set(step.id, 'failed');
        failedSteps.push(step.id);
        failureMessages.push(reason);
        reportEnd(step, 'failed', { error: reason });
        if (step.onError !== 'continue') {
          hardFailure = true;
          localAbort.abort();
        }
        return;
      }
      if (!Array.isArray(items)) {
        const reason = `步骤 ${step.id}(${step.tool}) 扇出引用不是数组`;
        status.set(step.id, 'failed');
        failedSteps.push(step.id);
        failureMessages.push(reason);
        reportEnd(step, 'failed', { error: reason });
        if (step.onError !== 'continue') {
          hardFailure = true;
          localAbort.abort();
        }
        return;
      }
      if (items.length === 0) {
        const aggregate = step.forEach.aggregate ?? { mode: 'all' as const };
        if (aggregate.mode === 'any' || aggregate.mode === 'threshold') {
          const reason = `步骤 ${step.id}(${step.tool}) 扇出聚合失败(${aggregate.mode}): 空数组无成功项`;
          status.set(step.id, 'failed');
          failedSteps.push(step.id);
          failureMessages.push(reason);
          reportEnd(step, 'failed', { error: reason, attempts: 0 });
          if (step.onError !== 'continue') {
            hardFailure = true;
            localAbort.abort();
          }
          return;
        }
        outputs[step.id] = [];
        status.set(step.id, 'completed');
        completedSteps.push(step.id);
        reportEnd(step, 'completed', { attempts: 1 });
        return;
      }
      const aggregate = step.forEach.aggregate ?? { mode: 'all' as const };
      const rawForEachConcurrency = Number(
        step.forEach.concurrency ?? maxConcurrency
      );
      const concurrency =
        Number.isFinite(rawForEachConcurrency) && rawForEachConcurrency >= 1
          ? Math.floor(rawForEachConcurrency)
          : 1;
      let totalAttempts = 0;
      let successCount = 0;
      let firstError: string | undefined;
      let cancelled = false;
      const results = await runBounded(
        items,
        concurrency,
        async (item, index) => {
          const res = await invokeWithPolicy(
            provider,
            step,
            {
              runId,
              params,
              outputs,
              vars: { item, index },
              stepContext,
            },
            combinedSignal
          );
          totalAttempts += res.attempts;
          if (res.kind === 'cancelled') cancelled = true;
          if (res.kind === 'ok') {
            successCount += 1;
            return res.output;
          }
          if (firstError === undefined) {
            firstError =
              res.error ??
              (res.kind === 'cancelled' ? '扇出项已取消' : '扇出项执行失败');
          }
          // 保持索引对齐：被聚合策略容忍的失败项以 null 占位
          return null;
        }
      );
      if (cancelled && signal?.aborted) {
        status.set(step.id, 'cancelled');
        reportEnd(step, 'cancelled', {
          error: '运行在步骤边界被取消',
          attempts: totalAttempts,
        });
        return;
      }
      const satisfied =
        aggregate.mode === 'all'
          ? firstError === undefined
          : aggregate.mode === 'any'
            ? successCount >= 1
            : successCount >= aggregate.threshold;
      if (!satisfied) {
        status.set(step.id, 'failed');
        failedSteps.push(step.id);
        const reason =
          aggregate.mode === 'all'
            ? `步骤 ${step.id}(${step.tool}) 扇出失败: ${firstError ?? '扇出项执行失败'}`
            : `步骤 ${step.id}(${step.tool}) 扇出聚合失败(${aggregate.mode}): 成功 ${successCount}/${items.length}，首个错误: ${firstError ?? '无'}`;
        failureMessages.push(reason);
        reportEnd(step, 'failed', { error: reason, attempts: totalAttempts });
        if (step.onError !== 'continue') {
          hardFailure = true;
          localAbort.abort();
        }
        return;
      }
      outputs[step.id] = results;
      status.set(step.id, 'completed');
      completedSteps.push(step.id);
      reportEnd(step, 'completed', { attempts: totalAttempts });
      return;
    }

    // 3) 普通步骤（重试 + 超时）
    const result = await invokeWithPolicy(
      provider,
      step,
      { runId, params, outputs, stepContext },
      combinedSignal
    );
    if (result.kind === 'ok') {
      outputs[step.id] = result.output;
      // 3.5) 评估器门（#1620）：对步骤输出调用统一 evaluator，不通过 ⇒ 步骤失败（fail-closed）
      if (step.evaluate !== undefined || step.evaluator !== undefined) {
        const evalStartedAt = Date.now();
        const evalSpec = resolveEvaluatorSpec(step.evaluate ?? step.evaluator);
        const criteria = mergeCriteria(step.criteria, evalSpec?.criteria);
        const evalIterations: WorkflowStepIterationInfo[] = [];
        let evaluation: WorkflowStepEvaluationResult;
        try {
          evaluation = await invokeEvaluator({
            step,
            spec: evalSpec,
            iteration: 1,
            output: result.output,
            criteria,
            history: [],
            signal: combinedSignal,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (combinedSignal.aborted) {
            delete outputs[step.id];
            status.set(step.id, 'cancelled');
            reportEnd(step, 'cancelled', {
              error: message || '运行已取消',
              attempts: result.attempts,
            });
            return;
          }
          evalIterations.push({
            iteration: 1,
            ok: false,
            attempts: result.attempts,
            durationMs: Date.now() - evalStartedAt,
            ...(criteria.length > 0 ? { criteria } : {}),
            error: message,
            stopReason: 'error',
          });
          delete outputs[step.id];
          status.set(step.id, 'failed');
          failedSteps.push(step.id);
          const reason = `步骤 ${step.id}(${step.tool}) 评估器失败(WORKFLOW_EVALUATOR_ERROR): ${message}`;
          failureMessages.push(reason);
          reportEnd(step, 'failed', {
            error: reason,
            attempts: result.attempts,
            iterations: evalIterations,
            stopReason: 'error',
          });
          if (step.onError !== 'continue') {
            hardFailure = true;
            localAbort.abort();
          }
          return;
        }
        // issue #2365：普通步骤评估器 usage 同样记录到 iteration.tokens
        const evalTokens = tokenUsageCount(evaluation.usage);
        const record: WorkflowStepIterationInfo = {
          iteration: 1,
          ok: evaluation.decision !== 'unknown',
          attempts: result.attempts,
          durationMs: Date.now() - evalStartedAt,
          ...(criteria.length > 0 ? { criteria } : {}),
          ...(evalTokens > 0 ? { tokens: evalTokens } : {}),
          decision: evaluation.decision,
          ...(evaluation.verdict !== undefined
            ? { verdict: evaluation.verdict }
            : {}),
          passed: evaluation.passed,
          ...(evaluation.confidence !== undefined
            ? { confidence: evaluation.confidence }
            : {}),
          ...(evaluation.checks !== undefined
            ? { checks: evaluation.checks }
            : {}),
          ...(evaluation.feedback !== undefined
            ? { feedback: evaluation.feedback }
            : {}),
        };
        if (evaluation.decision === 'unknown' || !evaluation.passed) {
          const message =
            evaluation.feedback ??
            (evaluation.decision === 'unknown'
              ? '评估器未返回有效判定（fail-closed）'
              : '评估门未通过');
          record.error = message;
          // #1948：仅在确有值时写入 stopReason，避免迭代对象携带 undefined 键
          if (evaluation.decision === 'unknown') {
            record.stopReason = 'error';
          }
          evalIterations.push(record);
          delete outputs[step.id];
          status.set(step.id, 'failed');
          failedSteps.push(step.id);
          const reason =
            evaluation.decision === 'unknown'
              ? `步骤 ${step.id}(${step.tool}) 评估器失败(WORKFLOW_EVALUATOR_ERROR): ${message}`
              : `步骤 ${step.id}(${step.tool}) 评估门未通过(WORKFLOW_EVALUATOR_REJECTED): ${message}`;
          failureMessages.push(reason);
          reportEnd(step, 'failed', {
            error: reason,
            attempts: result.attempts,
            iterations: evalIterations,
            ...(evaluation.decision === 'unknown'
              ? { stopReason: 'error' }
              : {}),
          });
          if (step.onError !== 'continue') {
            hardFailure = true;
            localAbort.abort();
          }
          return;
        }
        record.stopReason = 'passed';
        evalIterations.push(record);
        status.set(step.id, 'completed');
        completedSteps.push(step.id);
        reportEnd(step, 'completed', {
          attempts: result.attempts,
          iterations: evalIterations,
          stopReason: 'passed',
        });
        return;
      }
      status.set(step.id, 'completed');
      completedSteps.push(step.id);
      reportEnd(step, 'completed', { attempts: result.attempts });
      return;
    }
    if (result.kind === 'cancelled') {
      status.set(step.id, 'cancelled');
      reportEnd(step, 'cancelled', {
        error: result.error,
        attempts: result.attempts,
      });
      return;
    }
    const reason = `步骤 ${step.id}(${step.tool}) 失败: ${result.error ?? '未知错误'}`;
    status.set(step.id, 'failed');
    failedSteps.push(step.id);
    failureMessages.push(reason);
    reportEnd(step, 'failed', {
      error: result.error,
      attempts: result.attempts,
    });
    if (step.onError !== 'continue') {
      hardFailure = true;
      localAbort.abort();
    }
  };

  const active = new Map<string, Promise<void>>();

  for (;;) {
    if (signal?.aborted) {
      localAbort.abort();
      break;
    }
    if (hardFailure) break;

    // 依赖已全部结算（completed/failed/skipped）且未启动的步骤 → 就绪
    const ready: WorkflowStepSpec[] = [];
    for (const step of ordered) {
      if (!pending.has(step.id)) continue;
      const deps = step.dependsOn ?? [];
      const depsResolved = deps.every((dep) => {
        const s = status.get(dep);
        return s !== 'pending' && s !== 'running' && s !== undefined;
      });
      if (depsResolved) ready.push(step);
    }

    // 上游未成功（failed/skipped）的依赖 ⇒ 该步骤 skipped（不调用工具）
    for (const step of ready) {
      if (active.size >= maxConcurrency) break;
      pending.delete(step.id);
      const blockedBy = (step.dependsOn ?? []).find((dep) => {
        const s = status.get(dep);
        return s === 'failed' || s === 'skipped';
      });
      if (blockedBy) {
        skipWithoutTool(step, `上游步骤未成功完成: ${blockedBy}`);
        continue;
      }
      const promise = runStep(step).finally(() => {
        active.delete(step.id);
      });
      active.set(step.id, promise);
    }

    if (active.size === 0) {
      // 剩余 pending 若依赖失败/跳过，在下一轮 ready 处理；避免死循环：无 ready 则退出
      const unresolved = ordered.filter(
        (step) => pending.has(step.id) && !status.has(step.id)
      );
      if (unresolved.length === pending.size && pending.size > 0) {
        for (const step of ordered) {
          if (pending.has(step.id)) {
            pending.delete(step.id);
            skipWithoutTool(step, '依赖无法解析（调度器无可执行步骤）');
          }
        }
      }
      if (pending.size === 0) break;
      continue;
    }

    await Promise.race([...active.values()]);
  }

  await Promise.allSettled([...active.values()]);
  // 取消/硬失败后未启动的步骤不再产生步骤事件（保持"未开始"语义）
  signal?.removeEventListener('abort', onParentAbort);

  if (signal?.aborted) {
    return {
      stopReason: 'cancelled',
      completedSteps,
      ...(failedSteps.length > 0 ? { failedSteps } : {}),
      ...(skippedSteps.length > 0 ? { skippedSteps } : {}),
      error: '运行在步骤边界被取消',
    };
  }

  if (failedSteps.length > 0) {
    return {
      stopReason: 'error',
      completedSteps,
      failedSteps,
      ...(skippedSteps.length > 0 ? { skippedSteps } : {}),
      error: failureMessages.join('; '),
    };
  }

  return {
    stopReason: 'completed',
    completedSteps,
    ...(skippedSteps.length > 0 ? { skippedSteps } : {}),
    value: { steps: completedSteps, outputs },
  };
}
