import {
  inboxManager,
  INBOX_STATUS_DISMISSED,
  INBOX_STATUS_EXPIRED,
  INBOX_STATUS_REPLIED,
  resolveApprovalTtlMs,
} from '@openliri/service/runtime/InboxManager';
import { resolveApprovalDecision } from '@openliri/infra/permission';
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
 * 用户工作流模板 → workflow seam **Provider**（P1-19 ②，2026-10-08）
 *
 * 规格：`.trae/specs/workflow-template-execution-binding.md`（推荐形态 ①+②）。
 * 把**用户自定义模板**（`workflow_templates` 表）中**显式带 `tool`** 的条目装配为可执行
 * `WorkflowDefinition` 并交给 seam（`WorkflowEngine`）；内建 4 模板不含 `tool` ⇒ 不产出
 * 任何定义 ⇒ 行为与现状一致（spec §5.1）。
 *
 * **职责边界（CS01：不重写既有能力）**：
 * - 装配 = 复用纯函数 `templateToDefinition`（本模块不重复映射逻辑）；
 * - 拓扑序 / 依赖校验 / 成员级账本 / 取消宽限 = **seam 负责**（本 Provider 只逐步执行）；
 * - 工具执行 = **注入**（`WorkflowStepExecutor`）—— 复用既有工具执行门
 *   （`globalToolManager.executeTool`），**不新建权限旁路**。
 *
 * **③ 权限边界（S24 ③，2026-10-08 已裁定）**：本 Provider 在**执行前**做权限预检 ——
 * **仅允许非破坏性工具**（`sideEffect === 'none'`；**未声明 ⇒ 拒绝**，fail-closed）。
 * 事实源 = `tools/toolEffects.ts` 的 `TOOL_EFFECTS`（编译期强制的唯一声明表），经
 * `ToolSideEffectResolver` **注入**（不在本类硬编码工具名表 —— 违 model-usage 规则精神）。
 * 越界 ⇒ **显式拒绝**（`stopReason:'error'`、`completedSteps` 为空），**不静默跳过越界步骤**。
 */
import { getLogger } from '@openliri/infra/monitoring';
import {
  WorkflowEngine,
  type WorkflowDefinition,
  type WorkflowProvider,
  WorkflowRunResult,
  WorkflowSideEffectLevel,
  WorkflowStepInvocationContext,
  WorkflowStepInvocationResult,
  WorkflowStepUsage,
  WorkflowStepReporter,
  WorkflowStepSpec,
} from '@openliri/workflow';
// 类型位镜像（③ 权限策略的取值域来自工具效果声明表；type-only ⇒ 无运行时依赖）
import type { ToolSideEffect } from '@modules/tools';

import type { WorkflowTemplate } from './types';
import {
  TEMPLATE_WORKFLOW_PREFIX,
  templateToDefinition,
} from './workflowTemplateAssembly';
import { resolveTemplateStepParams } from '@openliri/workflow';

const logger = getLogger('workspace:workflowTemplateProvider');

/** Provider 标识（seam 注册表键；重复注册 seam 会 fail loud） */
export const WORKFLOW_TEMPLATE_PROVIDER_ID = 'workspace:workflow-templates';

/** 模板来源（**同步** —— seam 的 `listWorkflows()` 是同步契约，故由 store 的同步快照供给） */
export type WorkflowTemplateSource = () => WorkflowTemplate[];

/** 单步工具执行器（注入；生产实现 = `globalToolManager.executeTool`） */
export type WorkflowStepExecutor = (
  tool: string,
  params: Record<string, unknown>,
  stepContext?: unknown
) => Promise<unknown>;

/**
 * 工具**副作用**解析器（注入；生产实现 = `resolveToolEffect`）。
 *
 * 注入而非直接 import：① 保持本 Provider 零业务依赖、可单测；② 策略事实源外置
 * （`tools/toolEffects.ts` 的 `TOOL_EFFECTS` 是编译期强制的**唯一声明表**）。
 *
 * 返回 `undefined` = **未声明**（MCP / 插件工具）⇒ 调用方按 **fail-closed** 处理。
 */
export type ToolSideEffectResolver = (
  tool: string
) => ToolSideEffect | undefined;

/** 模板执行 **③ 权限策略**（S24 ③，2026-10-08）：**仅允许非破坏性工具** */
export const PERMISSION_POLICY_NOTE =
  '模板默认仅允许调用**非破坏性**工具（policy.allowSideEffects 缺省 "none"；未声明工具同样拒绝）';

/**
 * 内层步骤不得继承外层调用的「已授权」标记。
 *
 * 外层 `workflow:run-template` 经 CoreAPI/chat 执行时，ToolUseContext 可能带
 * `policyContext.permissionAuthorized=true`（表示外层工具已判定过）；若原样传给
 * `globalToolManager.executeTool`，内层步骤会跳过 `authorizeToolCall` ⇒ 越过模板写步骤
 * 权限链（`allowSideEffects` 之外的第二道门）。这里仅剥离授权标记，保留 sessionId /
 * abortController / sandbox 等执行上下文。
 */
/**
 * #1620：从工具结果提取 token 用量（AgentTool 等返回 tokenUsage/usage；支持 data/metadata 嵌套
 * 与 provider 原始 prompt_tokens/completion_tokens 字段）。无可计量字段 ⇒ undefined（不编造）。
 */
export function extractWorkflowStepUsage(
  output: unknown
): WorkflowStepUsage | undefined {
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : undefined;
  const root = asRecord(output);
  if (!root) return undefined;
  const metadata = asRecord(root.metadata);
  const data = asRecord(root.data);
  const nested = [
    root.tokenUsage,
    root.usage,
    metadata?.tokenUsage,
    metadata?.usage,
    data?.tokenUsage,
    data?.usage,
  ]
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== undefined);
  if (nested.length === 0) return undefined;
  const readNumber = (
    record: Record<string, unknown>,
    keys: readonly string[]
  ): number | undefined => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return value;
      }
    }
    return undefined;
  };
  for (const raw of nested) {
    const inputTokens = readNumber(raw, [
      'promptTokens',
      'prompt_tokens',
      'inputTokens',
      'input_tokens',
    ]);
    const outputTokens = readNumber(raw, [
      'completionTokens',
      'completion_tokens',
      'outputTokens',
      'output_tokens',
    ]);
    const rawTotal = readNumber(raw, ['totalTokens', 'total_tokens']);
    const summed =
      (inputTokens ?? 0) + (outputTokens ?? 0) > 0
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined;
    // issue #2515：正数 total 优先；total=0 时回退 input+output 明细
    const totalTokens =
      rawTotal !== undefined && rawTotal > 0
        ? rawTotal
        : summed !== undefined
          ? summed
          : rawTotal;
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      totalTokens === undefined
    ) {
      continue;
    }
    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    };
  }
  return undefined;
}

function withInPlaceApproval(stepContext: unknown): unknown {
  const base =
    stepContext &&
    typeof stepContext === 'object' &&
    !Array.isArray(stepContext)
      ? (stepContext as Record<string, unknown>)
      : {};
  const existing =
    base.metadata &&
    typeof base.metadata === 'object' &&
    !Array.isArray(base.metadata)
      ? (base.metadata as Record<string, unknown>)
      : {};
  return { ...base, metadata: { ...existing, ptcSubcall: true } };
}

export function stripOuterAuthorization(stepContext: unknown): unknown {
  if (
    !stepContext ||
    typeof stepContext !== 'object' ||
    Array.isArray(stepContext)
  ) {
    return stepContext;
  }
  const ctx = stepContext as Record<string, unknown>;
  const policy = ctx.policyContext;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    return stepContext;
  }
  const {
    permissionAuthorized: _permissionAuthorized,
    autoApproved: _autoApproved,
    ...restPolicy
  } = policy as Record<string, unknown>;
  const { policyContext: _policyContext, ...restCtx } = ctx;
  return {
    ...restCtx,
    ...(Object.keys(restPolicy).length > 0
      ? { policyContext: restPolicy }
      : {}),
  };
}

export class WorkflowTemplateProvider implements WorkflowProvider {
  readonly providerId = WORKFLOW_TEMPLATE_PROVIDER_ID;

  constructor(
    private readonly listTemplates: WorkflowTemplateSource,
    private readonly execTool: WorkflowStepExecutor,
    /**
     * ③ 权限策略的事实源（**必填**：无隐式默认 ⇒ 策略不会因漏注入而静默失效）。
     */
    private readonly resolveSideEffect: ToolSideEffectResolver,
    /**
     * 模板发起执行后的用量计数回调（2026-12-26 Task 0-2；生产 = store `incrementUsage`）。
     * 可选：测试/嵌入可省略；生产注册点必须传（见 `registerWorkflowTemplateProvider`）。
     */
    private readonly recordTemplateRun?: (
      templateId: string
    ) => Promise<void> | void,
    /** 同 run 审批等待（生产注入 Inbox 轮询；省略 ⇒ 保持旧行为：失败并提示重跑） */
    private readonly approvalWait?: WorkflowApprovalWaiter
  ) {}

  /**
   * 声明本 Provider 承载的定义。
   *
   * **同步**：只读调用方给的模板快照（store 的派生缓存），只为**可执行**模板产出定义
   * （`templateToDefinition` 返回 `null` 者跳过 —— 缺 `tool` 的模板显式不可执行）。
   */
  listWorkflows(): WorkflowDefinition[] {
    const definitions: WorkflowDefinition[] = [];
    // issue #2545：单条非法模板不得拖垮整个 Provider，逐条校验并跳过非法项
    const validator = new WorkflowEngine();
    for (const template of this.listTemplates()) {
      try {
        const definition = templateToDefinition(template);
        if (!definition) continue;
        validator.validate(definition);
        definitions.push(definition);
      } catch (err) {
        logger.warn('跳过非法工作流模板', {
          templateId: template?.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return definitions;
  }

  /**
   * ③ 权限预检（S24 ③）：列出**越界**工具（非 `none` 副作用，或未声明 ⇒ fail-closed）。
   *
   * 纯函数、无副作用；返回空数组 = 全部合规。
   */
  private unsafeTools(definition: WorkflowDefinition): string[] {
    const allowed: WorkflowSideEffectLevel =
      definition.policy?.allowSideEffects ?? 'none';
    const rank: Record<WorkflowSideEffectLevel, number> = {
      none: 0,
      local: 1,
      external: 2,
    };
    const unsafe = new Set<string>();
    const checkTool = (tool: string): void => {
      const effect = this.resolveSideEffect(tool);
      if (effect === undefined || rank[effect] > rank[allowed]) {
        unsafe.add(tool);
      }
    };
    for (const step of definition.steps) {
      checkTool(this.effectiveStepTool(step));
      if (step.else) {
        checkTool(
          this.resolveEffectiveTool(step.else.tool, step.else.kind ?? step.kind)
        );
      }
      for (const rawEvaluator of [
        step.evaluate,
        step.evaluator,
        step.loop?.evaluator,
        step.loop?.evaluate,
      ]) {
        const evaluator =
          typeof rawEvaluator === 'string'
            ? { tool: rawEvaluator }
            : rawEvaluator;
        if (evaluator?.tool) {
          checkTool(this.resolveEffectiveTool(evaluator.tool, evaluator.kind));
        }
      }
    }
    return [...unsafe];
  }

  /** 步骤实际工具名：agent / team_task 固定映射到公开工具（Phase 2 Task 2-3） */
  private effectiveStepTool(step: WorkflowStepSpec): string {
    return this.resolveEffectiveTool(step.tool, step.kind);
  }

  /** 将声明工具名与步骤类型归一为实际调用的工具名 */
  private resolveEffectiveTool(
    tool: string | undefined,
    kind: WorkflowStepSpec['kind'] | undefined
  ): string {
    if (kind === 'agent') return 'agent';
    if (kind === 'team_task') return 'kanban';
    return tool ?? '';
  }

  /**
   * 步骤级调用（Phase 1）：由 seam 调度器驱动；只负责参数解析 + 工具执行。
   * 控制流/并发/重试/超时由调度器统一处理，避免两处策略漂移。
   */
  async invokeStep(
    step: WorkflowStepSpec,
    context: WorkflowStepInvocationContext
  ): Promise<WorkflowStepInvocationResult> {
    const merged = { ...(step.params ?? {}), ...context.params };
    let resolved: Record<string, unknown>;
    try {
      resolved = resolveTemplateStepParams(
        merged,
        context.outputs,
        context.vars
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`参数解析失败: ${message}`);
    }
    const effectiveTool = this.effectiveStepTool(step);
    let toolParams = resolved;
    if (step.kind === 'agent') {
      // 经公开 agent 工具执行（继承父会话权限/预算/深度上限）；描述缺省回退步骤描述
      toolParams = {
        description: step.description,
        ...resolved,
      };
    } else if (step.kind === 'team_task') {
      // 复用 Task 2-1 任务板公开 kanban 工具；缺省 create
      toolParams = {
        ...resolved,
        action: resolved.action === undefined ? 'create' : resolved.action,
      };
    }
    const stripped = stripOuterAuthorization(context.stepContext);
    const innerStepContext = this.approvalWait
      ? withInPlaceApproval(stripped)
      : stripped;
    const output = await this.execTool(
      effectiveTool,
      toolParams,
      innerStepContext
    );
    type StepFailure = {
      message: string;
      reason: string;
      pendingApproval: boolean;
      inboxId?: string;
      rawReason?: string;
      failureKind?: string;
    };
    const readFailure = (value: unknown): StepFailure | null => {
      if (value === null || typeof value !== 'object') return null;
      const raw = value as {
        success?: unknown;
        status?: unknown;
        error?: unknown;
        errorOutput?: unknown;
        metadata?: {
          error?: unknown;
          reason?: unknown;
          pendingApproval?: unknown;
          inboxId?: unknown;
        };
        failureKind?: unknown;
      };
      // issue #2579：success:true 不再提前放行；仍识别 status:FAILURE/error/metadata.error
      // #1902/#1906：对齐统一失败判定，识别 success:false / status:FAILURE / error / metadata.error
      const metaError =
        typeof raw.metadata?.error === 'string' &&
        raw.metadata.error.trim().length > 0
          ? raw.metadata.error
          : undefined;
      const hasError =
        (typeof raw.error === 'string' && raw.error.trim().length > 0) ||
        (typeof raw.errorOutput === 'string' &&
          raw.errorOutput.trim().length > 0) ||
        metaError !== undefined;
      const isFailure =
        raw.success === false ||
        String(raw.status ?? '').toUpperCase() === 'FAILURE' ||
        hasError;
      if (!isFailure) return null;
      const failed = raw;
      const message =
        (typeof failed.error === 'string' && failed.error) ||
        metaError ||
        (typeof failed.errorOutput === 'string' && failed.errorOutput) ||
        '工具返回失败结果';
      const rawReason =
        typeof failed.metadata?.reason === 'string'
          ? failed.metadata.reason
          : undefined;
      return {
        message,
        reason: rawReason ? `（${rawReason}）` : '',
        pendingApproval: failed.metadata?.pendingApproval === true,
        inboxId:
          typeof failed.metadata?.inboxId === 'string'
            ? failed.metadata.inboxId
            : undefined,
        ...(rawReason ? { rawReason } : {}),
        ...(typeof failed.failureKind === 'string'
          ? { failureKind: failed.failureKind }
          : {}),
      };
    };
    // #1895：审批拒绝/过期、权限/确定性失败标记 nonRetryable，调度器不再重复调用
    const nonRetryableError = (message: string): Error => {
      const err = new Error(message) as Error & { nonRetryable?: boolean };
      err.nonRetryable = true;
      return err;
    };
    let failure = readFailure(output);
    if (failure?.pendingApproval && failure.inboxId && this.approvalWait) {
      const resolution = await this.approvalWait.waitForResolution(
        failure.inboxId,
        context.signal
      );
      if (resolution === 'approved') {
        const retried = await this.execTool(
          effectiveTool,
          toolParams,
          innerStepContext
        );
        const retryFailure = readFailure(retried);
        if (!retryFailure) {
          const usage = extractWorkflowStepUsage(retried);
          return { output: retried, ...(usage ? { usage } : {}) };
        }
        // issue #2568：审批通过后重试失败不得被调度器重复调用工具/重复等待审批
        throw nonRetryableError(
          `工具 ${effectiveTool} 审批已通过但重试仍失败: ${retryFailure.message}${retryFailure.reason}`
        );
      }
      const label =
        resolution === 'denied'
          ? '审批被拒绝'
          : resolution === 'cancelled'
            ? '等待审批被取消'
            : '审批已过期或审批卡不存在';
      throw nonRetryableError(
        `工具 ${effectiveTool} 执行失败: ${label}（inboxId=${failure.inboxId}）`
      );
    }
    // 工具结果契约（ToolResult.success === false）：权限 ask/拒绝、缺参、工具失败等
    // 都不是步骤成功 —— 必须抛错让调度器按失败处理，禁止当作 output 收集。
    if (failure) {
      const approvalHint = failure.pendingApproval
        ? `已提交审批卡${
            failure.inboxId ? `（inboxId=${failure.inboxId}）` : ''
          }；请在收件箱批准后重新运行该工作流（当前不支持同一 run 自动续跑）`
        : failure.rawReason === 'permission_ask'
          ? '当前运行未创建审批卡（缺少会话上下文或审批通道不可用）；请从会话入口运行或在收件箱批准后重试'
          : '';
      const message = `工具 ${effectiveTool} 执行失败: ${failure.message}${failure.reason}${
        approvalHint ? `。${approvalHint}` : ''
      }`;
      // issue #2567：仅确定性/权限/审批失败标记 nonRetryable；普通 tool_error 按步骤 retry 重试
      const deterministicReasons = new Set([
        'permission_ask',
        'permission_denied',
        'approval_denied',
        'approval_expired',
        'approval_cancelled',
        'validation',
        'invalid_input',
        'security_blocked',
        'safety_blocked',
        'sandbox_blocked',
      ]);
      const deterministicKinds = new Set([
        'permission_denied',
        'approval_denied',
        'validation',
        'security_blocked',
        'safety_blocked',
      ]);
      const nonRetryable =
        failure.pendingApproval ||
        (failure.rawReason !== undefined &&
          deterministicReasons.has(failure.rawReason)) ||
        (failure.failureKind !== undefined &&
          deterministicKinds.has(failure.failureKind));
      throw nonRetryable ? nonRetryableError(message) : new Error(message);
    }
    const usage = extractWorkflowStepUsage(output);
    return { output, ...(usage ? { usage } : {}) };
  }

  /**
   * 运行前闸门（Phase 1 Task 1-3）：权限预检 + 单点用量计数。
   * - 越界工具 ⇒ `{ ok:false, error }`（显式拒绝，不静默跳过）
   * - 通过后计一次 `usageCount`（tool 与 HTTP 入口同源）
   */
  async beginRun(
    definition: WorkflowDefinition,
    _params: Record<string, unknown>,
    _stepContext?: unknown
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const unsafe = this.unsafeTools(definition);
    if (unsafe.length > 0) {
      const allowed = definition.policy?.allowSideEffects ?? 'none';
      logger.warn('模板执行被权限策略拒绝', {
        workflow: definition.name,
        allowedSideEffects: allowed,
        unsafeTools: unsafe,
      });
      return {
        ok: false,
        error:
          `权限策略拒绝：当前 allowSideEffects=${allowed}（${PERMISSION_POLICY_NOTE}）；` +
          `越界工具: ${unsafe.join(', ')}。如需写操作，请在模板 policy.allowSideEffects 显式声明 local/external。`,
      };
    }

    if (
      this.recordTemplateRun &&
      definition.name.startsWith(TEMPLATE_WORKFLOW_PREFIX)
    ) {
      const templateId = definition.name.slice(TEMPLATE_WORKFLOW_PREFIX.length);
      try {
        await this.recordTemplateRun(templateId);
      } catch (error) {
        logger.warn('工作流模板用量计数失败（已忽略）', {
          workflow: definition.name,
          templateId,
          error: String(error),
        });
      }
    }
    return { ok: true };
  }

  /**
   * 逐步执行（定义已由 seam 通过静态校验并按拓扑序排列）。
   *
   * 语义（对齐既有 doc Provider）：
   * - **执行前**先过 ③ 权限预检（越界 ⇒ `error` 且 `completedSteps` 为空，**不做任何步骤**）；
   * - 每步参数 = `{ ...step.params, ...params }`（**运行时参数覆盖步骤参数**），随后解析其中
   *   的 `$ref`（引用已完成步骤输出；解析失败＝该步失败，不静默降级）；
   * - 每步返回值按 `step.id` 收集到 `value.outputs`，供后续步骤 `$ref` 引用；
   * - 首个失败步骤即终止，`completedSteps` 只含**此前成功**的步骤；
   * - **步骤边界**检查 `signal` ⇒ 中止时返回 `cancelled`（seam 契约）；
   * - 步骤起止经 `stepReporter` 上报（未实现上报时由 seam 账本兜底合成）。
   */
  async execute(
    definition: WorkflowDefinition,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    stepReporter?: WorkflowStepReporter,
    stepContext?: unknown
  ): Promise<WorkflowRunResult> {
    const gate = await this.beginRun(definition, params, stepContext);
    if (!gate.ok) {
      return { stopReason: 'error', completedSteps: [], error: gate.error };
    }

    const completedSteps: string[] = [];
    const outputs: Record<string, unknown> = {};
    /** 步骤边界取消判定（seam 契约：Provider 在步骤边界返回 cancelled） */
    const cancelledResult = (): WorkflowRunResult | undefined =>
      signal?.aborted
        ? {
            stopReason: 'cancelled',
            completedSteps: [...completedSteps],
            error: '运行在步骤边界被取消',
          }
        : undefined;

    for (const step of definition.steps) {
      const cancelled = cancelledResult();
      if (cancelled) return cancelled;

      stepReporter?.onStepStart?.({
        stepId: step.id,
        tool: step.tool,
        description: step.description,
        startedAt: Date.now(),
      });

      try {
        const { output } = await this.invokeStep(step, {
          runId: '',
          params,
          outputs,
          ...(stepContext !== undefined ? { stepContext } : {}),
          ...(signal ? { signal } : {}),
        });
        outputs[step.id] = output;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stepReporter?.onStepEnd?.({
          stepId: step.id,
          outcome: 'failed',
          error: message,
        });
        logger.warn('模板工作流步骤失败', {
          workflow: definition.name,
          stepId: step.id,
          tool: step.tool,
          completedSteps: completedSteps.length,
          error: message,
        });
        return {
          stopReason: 'error',
          completedSteps: [...completedSteps],
          error: `步骤 ${step.id}(${step.tool}) 失败: ${message}`,
        };
      }

      completedSteps.push(step.id);
      stepReporter?.onStepEnd?.({ stepId: step.id, outcome: 'completed' });
    }

    return {
      stopReason: 'completed',
      completedSteps,
      value: { steps: completedSteps, outputs },
    };
  }
}

/**
 * 注册到 workflow seam（**幂等**：已注册则跳过 —— seam 重复注册会抛 fatal）。
 *
 * 生产接线点 = `entrypoints/init.ts`（经 `registerWorkflowTemplateDomain`；所有启动入口共用）。
 * Phase 5（benchmark 启动管道）走同一入口。工具执行器与**副作用解析器**在此**动态**取
 * `@modules/tools`，避免把 tools 域拖进 workspace 的模块顶层依赖。
 *
 * 租户边界（2026-11-29）：模板源按**调用时身份**解析 store（`getWorkflowTemplateStore()`
 * 是身份派生的）—— 注册时只预热**当前身份**的同步快照；其它身份的桶由各自
 * `list()` / CRUD 预热（未预热 ⇒ 同步快照为空，不臆造模板）。
 */
export async function registerWorkflowTemplateProvider(
  engine: WorkflowEngine
): Promise<boolean> {
  if (engine.hasProvider(WORKFLOW_TEMPLATE_PROVIDER_ID)) {
    logger.info('工作流模板 Provider 已注册，跳过', {
      providerId: WORKFLOW_TEMPLATE_PROVIDER_ID,
    });
    return false;
  }

  const [
    { getWorkflowTemplateStore },
    { globalToolManager, resolveToolEffect },
  ] = await Promise.all([
    import('./WorkflowTemplateStore'),
    import('@modules/tools'),
  ]);

  // 预热当前身份的同步快照（seam 的 `listWorkflows()` 是同步契约，而 sqlite 是回调式异步）
  await getWorkflowTemplateStore().list();

  const provider = new WorkflowTemplateProvider(
    // 每次取按当前请求身份解析的 store（租户级实例隔离），不用注册瞬间的实例
    () => getWorkflowTemplateStore().listSync(),
    (tool, params, stepContext) =>
      globalToolManager.executeTool(
        tool,
        params,
        stepContext !== undefined
          ? (stepContext as Parameters<typeof globalToolManager.executeTool>[2])
          : {}
      ),
    // ③ 权限策略事实源（编译期强制的唯一声明表）；未声明工具 ⇒ undefined ⇒ 拒绝
    (tool) => resolveToolEffect(tool)?.sideEffect,
    // 用量计数（单点）：按执行时的请求身份更新对应用户模板的 usage_count
    async (templateId) => {
      await getWorkflowTemplateStore().incrementUsage(templateId);
    },
    createWorkflowApprovalWaiter()
  );
  const definitions = provider.listWorkflows();
  engine.registerProvider(provider);
  logger.info('工作流模板 Provider 已注册到 seam', {
    providerId: WORKFLOW_TEMPLATE_PROVIDER_ID,
    executableTemplates: definitions.length,
  });
  return true;
}

/**
 * 工作流步骤「同 run 审批等待」：步骤命中权限 ask 且审批卡已提交时，轮询卡状态直到
 * 批准/拒绝/过期/取消；批准后由 Provider 重试同一步工具（依赖权限层放行缓存命中）。
 *
 * 卡片由权限层按 stepContext.metadata.ptcSubcall=true 标记为「就地等待」，
 * 审批落定不会触发会话续跑（与 PTC 子调用等待同一抑制口径）。
 */

export type WorkflowApprovalResolution =
  | 'approved'
  | 'denied'
  | 'expired'
  | 'cancelled';

export interface WorkflowApprovalWaiter {
  waitForResolution(
    inboxId: string,
    signal?: AbortSignal
  ): Promise<WorkflowApprovalResolution>;
}

const approvalPollMs = 100;

async function expireCard(inboxId: string): Promise<void> {
  try {
    await inboxManager.expireByIds([inboxId]);
  } catch {
    // @ignore-catch — 过期清理失败不影响主流程（卡片随后按 TTL 过期）
  }
}

/** #1920：审批回复 → 等待器裁决（复用统一映射，未知/原型键 fail-closed 为 denied） */
export function resolveWorkflowApprovalReply(
  reply?: string | null
): 'approved' | 'denied' {
  if (!reply) return 'denied';
  return resolveApprovalDecision(reply) !== 'deny' ? 'approved' : 'denied';
}

export function createWorkflowApprovalWaiter(): WorkflowApprovalWaiter {
  return {
    async waitForResolution(inboxId, signal) {
      const deadline = Date.now() + resolveApprovalTtlMs();
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          await expireCard(inboxId);
          return 'cancelled';
        }
        const item = await inboxManager.get(inboxId);
        if (!item) return 'expired';
        if (item.status === INBOX_STATUS_REPLIED) {
          return resolveWorkflowApprovalReply(item.reply);
        }
        if (
          item.status === INBOX_STATUS_EXPIRED ||
          item.status === INBOX_STATUS_DISMISSED
        ) {
          return 'expired';
        }
        await new Promise<void>((resolve) =>
          setTimeout(resolve, approvalPollMs)
        );
      }
      await expireCard(inboxId);
      return 'expired';
    },
  };
}
