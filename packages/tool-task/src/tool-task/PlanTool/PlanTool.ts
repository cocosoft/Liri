import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * 计划模式工具
 * 参考CC源码 cc_code/backend/utils/planModeV2.ts 实现
 * 提供计划生成、管理和执行功能
 */

import { BaseTool } from '@openliri/tool-base';
import { resolveEffectiveWorkMode } from '@openliri/infra/utils/contracts/workMode';
import {
  getPlanReviewHandler,
  validatePlanArtifactMarkdown,
  type PlanArtifact,
} from '@openliri/infra/utils/contracts/planArtifact';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
  ToolCallProgress,
  ToolProgressData,
  ToolValidationResult,
} from '@openliri/infra/utils/toolContract';
import type {
  Tool,
  ToolRiskClass,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { PlanToolOutputSchema, PlanToolOutputJsonSchema } from './schemas';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
// P0-1（2026-11-11）：计划步骤内的工具**逐次授权**（外层只授权了 `plan` 这个名字）
import {
  authorizeToolCall,
  getEffectivePermissionRoles,
  PermissionManager,
} from '@openliri/infra/permission';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:PlanTool:PlanTool');

/**
 * 计划工具输入类型
 */
export interface PlanToolInput {
  /** 操作类型 */
  action:
    | 'create'
    | 'list'
    | 'get'
    | 'update'
    | 'delete'
    | 'execute'
    | 'submit';
  /** 计划ID */
  plan_id?: string;
  /** 计划名称 */
  name?: string;
  /** 计划描述 */
  description?: string;
  /** 计划步骤 */
  steps?: PlanStep[];
  /** #1618：Plan 模式提交审阅的完整 Markdown 计划（需以 `#` 标题开头） */
  plan?: string;
  /** 计划状态 */
  status?: 'draft' | 'active' | 'completed' | 'cancelled';
  /** 执行参数 */
  execution_params?: Record<string, unknown>;
}

/**
 * 计划步骤接口
 */
export interface PlanStep {
  /** 步骤ID */
  id: string;
  /** 步骤名称 */
  name: string;
  /** 步骤描述 */
  description: string;
  /** 步骤类型（仅支持可执行类型；condition/loop 未实现，已从声明移除） */
  type: 'tool' | 'command';
  /** 步骤参数 */
  params: Record<string, unknown>;
  /** 依赖步骤 */
  dependencies?: string[];
}

/**
 * 计划工具输出类型
 */
export interface PlanToolOutput {
  /** 操作结果 */
  success: boolean;
  /** 消息 */
  message: string;
  /** 计划数据 */
  plan?: PlanData;
  /** 计划列表 */
  plans?: PlanData[];
  /** 执行结果 */
  execution_result?: unknown;
  /** #1618：计划审阅产物（submit 操作返回） */
  plan_artifact?: PlanArtifact;
}

/**
 * 计划数据接口
 */
export interface PlanData {
  /** 计划ID */
  id: string;
  /** 计划名称 */
  name: string;
  /** 计划描述 */
  description: string;
  /** 计划步骤 */
  steps: PlanStep[];
  /** 计划状态 */
  status: 'draft' | 'active' | 'completed' | 'cancelled';
  /** 创建时间 */
  created_at: string;
  /** 更新时间 */
  updated_at: string;
}

/**
 * 计划模式工具
 */
export class PlanTool extends BaseTool<
  PlanToolInput,
  PlanToolOutput,
  ToolProgressData
> {
  name = TOOL_NAME_CONSTANTS.plan;

  /**
   * 出参契约（P1-3 A 档；2026-09-29 **T6 批次 2 接线**）。
   *
   * 该 schema **早已存在却零消费者**。实测出口为 `let result: PlanToolOutput` 累积后的
   * `createToolResult(result, { success, output })`，而其**本文件内的** `PlanToolOutput`
   * / `PlanData` / `PlanStep` 三接口与 `schemas.ts` 的 `PlanToolOutputSchema` /
   * `PlanDataSchema` / `PlanStepSchema` **逐字段同构**（含 `PlanStep.type` 二值枚举、
   * `params` 必填、`PlanData.created_at/updated_at` 必填）⇒ **TS 赋值已强制**符合 ⇒ 接线。
   *
   * ⚠️ **遗留（未做，归一化建议）**：本地 3 接口与 3 schema 是**双份事实源**（同名同形）。
   * 彻底归一应改成 `z.infer<typeof PlanToolOutputSchema>` 派生 —— 属独立重构，不在本批。
   */
  outputSchema = PlanToolOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构（含 plan/plans 嵌套结构） */
  override outputJsonSchema = PlanToolOutputJsonSchema;
  description =
    '创建、管理和执行计划；在 Plan 模式提交计划审阅请用 action="submit" 并提供以 # 标题开头的决策完备 plan Markdown（需含目标、范围、关键决策与假设、接口或数据变化、测试与验收、风险章节）';

  override tags = [ToolTag.SYSTEM];

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      description:
        '要执行的操作：create、list、get、update、delete、execute、submit',
      required: true,
      enum: [
        'create',
        'list',
        'get',
        'update',
        'delete',
        'execute',
        'submit',
      ],
    },
    {
      name: 'plan_id',
      type: 'string',
      description: '用于 get、update、delete 或 execute 操作的计划 ID',
      required: false,
    },
    {
      name: 'name',
      type: 'string',
      description: '用于 create 或 update 操作的计划名称',
      required: false,
    },
    {
      name: 'description',
      type: 'string',
      description: '用于 create 或 update 操作的计划描述',
      required: false,
    },
    {
      name: 'steps',
      type: 'array',
      description:
        '用于 create 或 update 操作的计划步骤（type 仅支持 tool | command）',
      required: false,
      items: {
        type: 'object',
        description: '计划步骤',
        required: ['id', 'name', 'description', 'type', 'params'],
        properties: {
          id: {
            name: 'id',
            type: 'string',
            description: '步骤唯一标识',
            required: true,
          },
          name: {
            name: 'name',
            type: 'string',
            description: '步骤名称',
            required: true,
          },
          description: {
            name: 'description',
            type: 'string',
            description: '步骤描述',
            required: true,
          },
          type: {
            name: 'type',
            type: 'string',
            description: '步骤类型：tool 工具调用 / command 命令执行',
            required: true,
            enum: ['tool', 'command'],
          },
          params: {
            name: 'params',
            type: 'object',
            description: '步骤参数',
            required: true,
          },
          dependencies: {
            name: 'dependencies',
            type: 'array',
            description: '依赖的其他步骤 ID 列表',
            required: false,
            items: { type: 'string' },
          },
        },
      },
    },
    {
      name: 'plan',
      type: 'string',
      description:
        '用于 submit 操作的完整 Markdown 计划正文（需以 # 标题开头）；仅 Plan 模式可用，批准后切 do 模式执行',
      required: false,
    },
    {
      name: 'status',
      type: 'string',
      description: '用于 update 操作的计划状态',
      required: false,
      enum: ['draft', 'active', 'completed', 'cancelled'],
    },
    {
      name: 'execution_params',
      type: 'object',
      description: '用于 execute 操作的执行参数',
      required: false,
    },
  ];

  // 2026-11-23（P1-b）：`schedule` 已归 `cron`（cron_create 的旧名）；别名必须全局唯一。
  override aliases = ['planning', 'project'];
  override searchHint = 'Create, manage, and execute plans';
  override maxResultSizeChars = 100000;

  private plans: Map<string, PlanData> = new Map();

  override isReadOnly(input?: Record<string, unknown>): boolean {
    const action = (input?.action as string) || '';
    // #1618：submit 只写会话控制面计划产物（交互/审阅），不修改工作区文件，
    // 允许在 Plan 只读边界内调用（与 ask_user_question 同属 discuss/交互面）。
    return action === 'list' || action === 'get' || action === 'submit';
  }

  /**
   * 2026-12-02（只读动作声明审计）：`list` / `get` / `submit` 是只读动作，风险必须与
   * `isReadOnly` 一致（否则会被 `TOOL_EFFECTS=LOCAL` 派生为 `write`）。
   */
  override riskClassFor(input: Record<string, unknown>): ToolRiskClass {
    return this.isReadOnly(input) ? 'read' : 'write';
  }

  override isConcurrencySafe(): boolean {
    return false;
  }

  override validateInput(input: PlanToolInput): ToolValidationResult {
    const validActions = [
      'create',
      'list',
      'get',
      'update',
      'delete',
      'execute',
      'submit',
    ];

    if (!input.action || !validActions.includes(input.action)) {
      return {
        result: false,
        message: `Invalid action. Must be one of: ${validActions.join(', ')}`,
        errorCode: 1,
      };
    }

    if (
      ['get', 'update', 'delete', 'execute'].includes(input.action) &&
      !input.plan_id
    ) {
      return {
        result: false,
        message:
          'plan_id is required for get, update, delete, or execute action',
        errorCode: 2,
      };
    }

    if (['create', 'update'].includes(input.action) && !input.name) {
      return {
        result: false,
        message: 'name is required for create or update action',
        errorCode: 3,
      };
    }

    if (input.action === 'create' && !input.steps) {
      return {
        result: false,
        message: 'steps is required for create action',
        errorCode: 4,
      };
    }

    if (
      (input.action === 'create' || input.action === 'update') &&
      input.steps !== undefined
    ) {
      for (const candidate of input.steps as Array<{ type?: unknown }>) {
        if (!candidate || typeof candidate !== 'object') {
          return {
            result: false,
            message: 'Invalid step: each step must be an object',
            errorCode: 7,
          };
        }
        if (candidate.type !== 'tool' && candidate.type !== 'command') {
          return {
            result: false,
            message: `Invalid step type: ${String(candidate.type)} (supported: tool | command)`,
            errorCode: 7,
          };
        }
      }
    }

    if (input.action === 'submit') {
      if (!input.plan || input.plan.trim().length === 0) {
        return {
          result: false,
          message: 'plan is required for submit action',
          errorCode: 5,
        };
      }
      const artifactValidation = validatePlanArtifactMarkdown(input.plan);
      if (!artifactValidation.ok) {
        return {
          result: false,
          message: artifactValidation.message,
          errorCode: 6,
        };
      }
    }

    return { result: true };
  }

  override userFacingName(input?: Partial<PlanToolInput>): string {
    const action = input?.action || '';
    switch (action) {
      case 'create':
        return 'Plan: Create';
      case 'list':
        return 'Plan: List';
      case 'get':
        return 'Plan: Get';
      case 'update':
        return 'Plan: Update';
      case 'delete':
        return 'Plan: Delete';
      case 'execute':
        return 'Plan: Execute';
      case 'submit':
        return 'Plan: Submit for Review';
      default:
        return this.name;
    }
  }

  override getToolUseSummary(input?: Partial<PlanToolInput>): string | null {
    const action = input?.action || '';
    switch (action) {
      case 'create':
        return `Create plan: ${input?.name || ''}`;
      case 'list':
        return 'List all plans';
      case 'get':
        return `Get plan: ${input?.plan_id || ''}`;
      case 'update':
        return `Update plan: ${input?.plan_id || ''}`;
      case 'delete':
        return `Delete plan: ${input?.plan_id || ''}`;
      case 'execute':
        return `Execute plan: ${input?.plan_id || ''}`;
      case 'submit':
        return 'Submit plan for review';
      default:
        return null;
    }
  }

  override getActivityDescription(
    input?: Partial<PlanToolInput>
  ): string | null {
    const action = input?.action || '';
    switch (action) {
      case 'create':
        return `Creating plan: ${input?.name || ''}`;
      case 'list':
        return 'Listing all plans';
      case 'get':
        return `Getting plan: ${input?.plan_id || ''}`;
      case 'update':
        return `Updating plan: ${input?.plan_id || ''}`;
      case 'delete':
        return `Deleting plan: ${input?.plan_id || ''}`;
      case 'execute':
        return `Executing plan: ${input?.plan_id || ''}`;
      case 'submit':
        return 'Submitting plan for review';
      default:
        return null;
    }
  }

  /**
   * 拓扑排序 - 按依赖关系排序步骤
   */
  private topologicalSort(steps: PlanStep[]): PlanStep[] {
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const sorted: PlanStep[] = [];
    const stepMap = new Map(steps.map((s) => [s.id, s]));

    const visit = (stepId: string) => {
      if (visited.has(stepId)) return;
      if (visiting.has(stepId)) return;
      visiting.add(stepId);
      const step = stepMap.get(stepId);
      if (step?.dependencies) {
        for (const depId of step.dependencies) {
          visit(depId);
        }
      }
      visiting.delete(stepId);
      visited.add(stepId);
      if (step) sorted.push(step);
    };

    for (const step of steps) {
      visit(step.id);
    }

    return sorted;
  }

  override toAutoClassifierInput(input: PlanToolInput): unknown {
    return `${input.action} ${input.plan_id || input.name || ''}`;
  }

  /**
   * 执行工具
   */
  override async execute(
    input: PlanToolInput,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<ToolProgressData>
  ): Promise<ToolResult<PlanToolOutput>> {
    const validation = this.validateInput(input);
    if (!validation.result) {
      return createToolResult(
        {
          success: false,
          message: validation.message || 'Validation failed',
        },
        {
          failureKind: 'tool_error',
          success: false,
          error: validation.message,
        }
      );
    }

    if (input.action === 'submit') {
      if (resolveEffectiveWorkMode(context) !== 'plan') {
        const message =
          'submit 操作仅在 Plan 模式（只读规划）可用；请先将会话 work_mode 设为 plan';
        return createToolResult(
          { success: false, message },
          {
            failureKind: 'tool_error',
            success: false,
            error: message,
            metadata: { errorCode: 'PLAN_MODE_REQUIRED' },
          }
        );
      }
      const sessionId = context.sessionId;
      if (!sessionId) {
        const message = 'submit 操作需要会话上下文（sessionId 缺失）';
        return createToolResult(
          { success: false, message },
          {
            failureKind: 'tool_error',
            success: false,
            error: message,
            metadata: { errorCode: 'PLAN_SESSION_REQUIRED' },
          }
        );
      }
      const handler = getPlanReviewHandler();
      if (!handler) {
        const message = '计划审阅处理器未接线，无法提交计划审阅';
        return createToolResult(
          { success: false, message },
          {
            failureKind: 'tool_error',
            success: false,
            error: message,
            metadata: { errorCode: 'PLAN_REVIEW_UNAVAILABLE' },
          }
        );
      }
      try {
        const artifact = await handler.submitPlan({
          sessionId,
          markdown: input.plan!.trim(),
          ...(input.name ? { title: input.name } : {}),
        });
        const submitted: PlanToolOutput = {
          success: true,
          message:
            `Plan submitted for review (revision ${artifact.revision}); ` +
            'awaiting user approval by switching workMode to do',
          plan_artifact: artifact,
        };
        return createToolResult(submitted, {
          success: true,
          output: submitted.message,
        });
      } catch (error: unknown) {
        const message = `Plan submit failed: ${(error as Error).message}`;
        return createToolResult(
          { success: false, message },
          {
            failureKind: 'tool_error',
            success: false,
            error: message,
            metadata: { errorCode: 'PLAN_SUBMIT_FAILED' },
          }
        );
      }
    }

    try {
      let result: PlanToolOutput;

      switch (input.action) {
        case 'create': {
          const planId = `plan_${Date.now()}`;
          const plan: PlanData = {
            id: planId,
            name: input.name!,
            description: input.description || '',
            steps: input.steps!,
            status: 'draft',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          this.plans.set(planId, plan);
          result = {
            success: true,
            message: `Plan created successfully: ${planId}`,
            plan,
          };
          break;
        }

        case 'list': {
          const plans = Array.from(this.plans.values());
          result = {
            success: true,
            message: `Retrieved ${plans.length} plans`,
            plans,
          };
          break;
        }

        case 'get': {
          const plan = this.plans.get(input.plan_id!);
          if (!plan) {
            // @tool-failure-exempt PlanToolOutput 是 data 载荷；ToolResult 信封由 createToolResult 组装
            result = {
              success: false,
              message: `Plan not found: ${input.plan_id!}`,
            };
          } else {
            result = {
              success: true,
              message: `Retrieved plan: ${input.plan_id!}`,
              plan,
            };
          }
          break;
        }

        case 'update': {
          const plan = this.plans.get(input.plan_id!);
          if (!plan) {
            // @tool-failure-exempt PlanToolOutput 是 data 载荷；ToolResult 信封由 createToolResult 组装
            result = {
              success: false,
              message: `Plan not found: ${input.plan_id!}`,
            };
          } else {
            const updatedPlan: PlanData = {
              ...plan,
              name: input.name || plan.name,
              description: input.description || plan.description,
              steps: input.steps || plan.steps,
              status: input.status || plan.status,
              updated_at: new Date().toISOString(),
            };
            this.plans.set(input.plan_id!, updatedPlan);
            result = {
              success: true,
              message: `Plan updated successfully: ${input.plan_id!}`,
              plan: updatedPlan,
            };
          }
          break;
        }

        case 'delete': {
          if (!this.plans.has(input.plan_id!)) {
            // @tool-failure-exempt PlanToolOutput 是 data 载荷；ToolResult 信封由 createToolResult 组装
            result = {
              success: false,
              message: `Plan not found: ${input.plan_id!}`,
            };
          } else {
            this.plans.delete(input.plan_id!);
            result = {
              success: true,
              message: `Plan deleted successfully: ${input.plan_id!}`,
            };
          }
          break;
        }

        case 'execute': {
          result = await this._executePlan(input, context, onProgress);
          break;
        }

        default:
          // @tool-failure-exempt PlanToolOutput 是 data 载荷；ToolResult 信封由 createToolResult 组装
          result = {
            success: false,
            message: `Unknown action: ${input.action}`,
          };
      }

      return createToolResult(result, {
        success: result.success,
        output: result.message,
      });
    } catch (error: unknown) {
      return createToolResult(
        {
          success: false,
          message: `Plan operation failed: ${(error as Error).message}`,
        },
        {
          failureKind: 'tool_error',
          success: false,
          error: `Plan operation failed: ${(error as Error).message}`,
        }
      );
    }
  }

  /**
   * execute 分支（从 `execute` 原样外移）：按依赖拓扑逐步执行并汇总结果。
   */
  private async _executePlan(
    input: PlanToolInput,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<ToolProgressData>
  ): Promise<PlanToolOutput> {
    const plan = this.plans.get(input.plan_id!);
    if (!plan) {
      // @tool-failure-exempt PlanToolOutput 是 data 载荷（_executePlan 的返回被 execute 再包一层）
      return {
        success: false,
        message: `Plan not found: ${input.plan_id!}`,
      };
    }

    const executionResults: unknown[] = [];
    const errors: string[] = [];
    const tools: readonly Tool[] = context?.options?.tools || [];

    const sortedSteps = this.topologicalSort(plan.steps);

    for (const step of sortedSteps) {
      if (onProgress) {
        onProgress({
          toolUseID: input.plan_id!,
          data: {
            type: 'text',
            value: `执行步骤: ${step.name}`,
          } as unknown as ToolProgressData,
        });
      }

      let stepResult: unknown;

      try {
        stepResult = await this._executeStep(step, tools, context);

        executionResults.push({
          step_id: step.id,
          step_name: step.name,
          status: 'completed',
          result: stepResult,
          timestamp: new Date().toISOString(),
        });
      } catch (error: unknown) {
        executionResults.push({
          step_id: step.id,
          step_name: step.name,
          status: 'failed',
          error: (error as Error).message,
          timestamp: new Date().toISOString(),
        });
        errors.push((error as Error).message);
        break;
      }
    }

    const hasErrors = errors.length > 0;
    const updatedPlan: PlanData = {
      ...plan,
      status: hasErrors ? 'active' : 'completed',
      updated_at: new Date().toISOString(),
    };
    this.plans.set(input.plan_id!, updatedPlan);

    return {
      success: !hasErrors,
      message: hasErrors
        ? `计划执行部分完成，${errors.length} 个步骤失败: ${errors.join('; ')}`
        : `计划执行成功: ${input.plan_id!}`,
      execution_result: {
        plan_id: input.plan_id!,
        steps: executionResults,
        completed_at: new Date().toISOString(),
        has_errors: hasErrors,
      },
    };
  }

  /**
   * 单步执行分派（从 `execute` 原样外移）：tool 步骤走逐次授权，command 步骤走 bash；
   * 其余类型**未实现 ⇒ fail-loud**（不再返回「已跳过 = success:true」的假成功）。
   */
  private async _executeStep(
    step: PlanStep,
    tools: readonly Tool[],
    context: ToolUseContext
  ): Promise<unknown> {
    const workMode = resolveEffectiveWorkMode(context);
    if (step.type === 'tool') {
      const toolName = (step.params?.tool_name as string) || step.name;
      const toolArgs = step.params?.tool_args || {};
      const tool = tools.find((t) => {
        const toolObj = t as unknown as Record<string, unknown>;
        const tName = (toolObj.name as string)?.toLowerCase();
        const tAliases: string[] =
          (toolObj.aliases as string[])?.map((a: string) => a.toLowerCase()) ||
          [];
        const searchName = toolName.toLowerCase();
        return tName === searchName || tAliases.includes(searchName);
      });

      if (!tool) {
        throw new AppError(
          `工具未找到: ${toolName}`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }

      const auth = await authorizeToolCall(PermissionManager.getInstance(), {
        toolName: tool.name,
        args: toolArgs as Record<string, unknown>,
        context: {
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          ...(workMode ? { workMode } : {}),
          // F18（2026-11-22）：带上工具对象 ⇒ 风险按声明式派生（此前走名字启发式）
          tool,
          userId: getRequestPrincipal().userId,
          userRoles: getEffectivePermissionRoles(),
        },
      });
      if (!auth.allowed) {
        if (auth.kind === 'ask') {
          return createToolResult(null, {
            failureKind: 'tool_error',
            success: false,
            error: `工具 ${tool.name} 需要人工审批：${auth.reason ?? '等待批准'}`,
            // F28（2026-11-22）：机器可读拦截码
            metadata: { reason: 'permission_ask' },
          });
        }
        return createToolResult(null, {
          failureKind: 'permission_denied',
          success: false,
          error: `工具 ${tool.name} 被权限拒绝：${auth.reason ?? '不在允许范围内'}`,
          metadata: {
            reason: 'permission_denied',
            ...(auth.denyInfo ? { permissionDeny: auth.denyInfo } : {}),
          },
        });
      }
      return await tool.execute(toolArgs, context);
    }

    if (step.type === 'command') {
      const command = step.params?.command || '';
      if (!command) {
        throw new AppError(
          '命令步骤缺少 command 参数',
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }
      const bashTool = tools.find((t) => {
        const name = (
          (t as unknown as Record<string, unknown>).name as string
        )?.toLowerCase();
        return name === 'bash';
      });
      if (!bashTool) {
        throw new AppError(
          'Bash 工具未找到，无法执行命令',
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }
      // G6（2026-11-22 取证）：命令分支此前**直接** `bashTool.execute`，绕过授权 ⇒
      // 计划内的 bash 步骤不受权限模式 / deny 规则约束（tool 分支已授权，二者口径不一致）。
      // 现与 tool 分支同源：`authorizeToolCall` 先行，ask/deny 一律不执行。
      const bashArgs = {
        command,
        description: step.description || step.name,
      };
      const auth = await authorizeToolCall(PermissionManager.getInstance(), {
        toolName: bashTool.name,
        args: bashArgs,
        context: {
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          ...(workMode ? { workMode } : {}),
          tool: bashTool,
          userId: getRequestPrincipal().userId,
          userRoles: getEffectivePermissionRoles(),
        },
      });
      if (!auth.allowed) {
        if (auth.kind === 'ask') {
          return createToolResult(null, {
            failureKind: 'tool_error',
            success: false,
            error: `命令需要人工审批：${auth.reason ?? '等待批准'}`,
            metadata: { reason: 'permission_ask' },
          });
        }
        return createToolResult(null, {
          failureKind: 'permission_denied',
          success: false,
          error: `命令被权限拒绝：${auth.reason ?? '不在允许范围内'}`,
          metadata: {
            reason: 'permission_denied',
            ...(auth.denyInfo ? { permissionDeny: auth.denyInfo } : {}),
          },
        });
      }
      return await bashTool.execute(bashArgs, context);
    }

    throw new AppError(
      `不支持的步骤类型: ${step.type}（${step.name}）；当前仅支持 tool | command`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'PLAN_STEP_TYPE_UNSUPPORTED'
    );
  }
}

export default PlanTool;
