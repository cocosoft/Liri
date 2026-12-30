// MIT License
// Copyright (c) 2026 190615273@qq.com
/**
 * `workflow:manage-template` 工具（Phase 1 Task 1-4，2026-12-26）
 *
 * 让模型能够**列出 / 查看 / 校验 / 创建 / 修改 / 删除**用户工作流模板（与
 * `workflow:run-template` 职责分离：本工具只做模板资产管理，不执行）。
 *
 * - 复用 Task 0-2 的同一校验器（`validateWorkflowTemplateSteps` / Controls）；
 * - 写动作风险 = write（经权限链审批）；读动作降为 read；
 * - 乐观并发：update 支持 `expectedUpdatedAt` CAS，失配显式失败（不覆盖）；
 * - 不可执行模板（缺 `tool`）仍允许保存，但返回 `executable:false`（如实标注）。
 */
import type { Tool, ToolUseContext } from '@modules/tools/types/Tool';
import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@modules/tools/types/ToolResult';
import {
  getToolRegistry,
  globalToolManager,
  registerRuntimeToolMeta,
} from '@modules/tools';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { getLogger } from '@openliri/infra/monitoring';
import {
  validateWorkflowTemplateControls,
  validateWorkflowTemplateSteps,
} from '@openliri/service/runtime/api/workflowTemplateValidation';
import { recordWorkflowTemplateAudit } from '@openliri/service/runtime/api/workflowTemplateAudit';

import type { WorkflowTemplate } from './types';
import { getWorkflowTemplateStore } from './WorkflowTemplateStore';
import { templateToDefinition } from './workflowTemplateAssembly';
import {
  WORKFLOW_TEMPLATE_MANAGE_GOVERNANCE,
  WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME,
} from './workflowTemplateToolGovernance';

const logger = getLogger('workspace:workflowTemplateManageTool');

/** #1617：模型可见出参结构（与执行期同源校验） */
export const WORKFLOW_TEMPLATE_MANAGE_OUTPUT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    template: { type: 'object' },
    templates: { type: 'array', items: { type: 'object' } },
    executable: { type: 'boolean' },
    id: { type: 'string' },
    error: { type: 'string' },
  },
};

export interface WorkflowTemplateManageDeps {
  list: () => Promise<WorkflowTemplate[]>;
  get: (id: string) => Promise<WorkflowTemplate | null>;
  upsert: (template: WorkflowTemplate) => Promise<WorkflowTemplate>;
  updateIfUnchanged: (
    template: WorkflowTemplate,
    expectedUpdatedAt: string
  ) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
}

/** 默认依赖：真实 store（按当前请求身份解析） */
export function defaultWorkflowTemplateManageDeps(): WorkflowTemplateManageDeps {
  return {
    list: () => getWorkflowTemplateStore().list(),
    get: (id) => getWorkflowTemplateStore().get(id),
    upsert: (template) => getWorkflowTemplateStore().upsert(template),
    updateIfUnchanged: (template, expected) =>
      getWorkflowTemplateStore().updateIfUnchanged(template, expected),
    remove: (id) => getWorkflowTemplateStore().remove(id),
  };
}

function executableOf(template: WorkflowTemplate): boolean {
  return templateToDefinition(template) !== null;
}

/** issue #2519：仅接受普通对象（拒绝数组/null/原始值） */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** issue #2495：模板顶层字段校验（validate/create/update 共用口径） */
function validateTemplateTopLevelFields(
  payload: Record<string, unknown>,
  mode: 'create' | 'update'
): string[] {
  const errors: string[] = [];
  if (
    mode === 'update' &&
    payload.name !== undefined &&
    (typeof payload.name !== 'string' || payload.name.trim() === '')
  ) {
    errors.push('template.name 必须是非空字符串');
  }
  for (const key of ['description', 'category', 'author'] as const) {
    if (payload[key] !== undefined && typeof payload[key] !== 'string') {
      errors.push(`template.${key} 必须是字符串`);
    }
  }
  if (payload.isPublic !== undefined && typeof payload.isPublic !== 'boolean') {
    errors.push('template.isPublic 必须是布尔值');
  }
  if (payload.tags !== undefined) {
    if (
      !Array.isArray(payload.tags) ||
      payload.tags.some((tag) => typeof tag !== 'string')
    ) {
      errors.push('template.tags 必须是字符串数组');
    }
  }
  return errors;
}

export function createWorkflowTemplateManageTool(
  deps: WorkflowTemplateManageDeps = defaultWorkflowTemplateManageDeps()
): Tool {
  return {
    name: WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME,
    outputJsonSchema: WORKFLOW_TEMPLATE_MANAGE_OUTPUT_JSON_SCHEMA,
    description:
      'Manage user workflow templates stored in the workspace: list/get/validate/create/update/delete. ' +
      'Steps follow the same schema as workflow templates (id, name, optional tool/params/dependsOn/' +
      'timeoutMs/retry/when/else/outputSchema/gate/criteria/evaluate/evaluator/loop/forEach/onError; else is {tool, kind?, params?, timeoutMs?, retry?, outputSchema?} ' +
      'and cannot combine with loop/forEach; loop is {maxIterations, maxDurationMs?, maxTokens?, until?, criteria?, evaluator?/evaluate?} ' +
      'and cannot combine with forEach; evaluate/evaluator is a string tool name or {tool?, kind?, params?, criteria?}; ' +
      'forEach.aggregate is {mode:all|any|threshold, threshold?}). ' +
      'Read actions (list/get/validate) are read-only; ' +
      'create/update/delete require write approval. Templates without explicit step tool are saved but ' +
      'reported executable=false.',
    params: [
      {
        name: 'action',
        type: 'string',
        description: '动作：list | get | validate | create | update | delete',
        required: true,
        enum: ['list', 'get', 'validate', 'create', 'update', 'delete'],
      },
      {
        name: 'id',
        type: 'string',
        description: '模板 id（get/update/delete 必填）',
        required: false,
      },
      {
        name: 'template',
        type: 'object',
        description:
          'create/update 的模板载荷（name/description/category/steps/tags/policy/maxConcurrency）',
        required: false,
      },
      {
        name: 'steps',
        type: 'array',
        description:
          'validate 动作的步骤数组（create/update 也可放在 template 内）',
        required: false,
      },
      {
        name: 'expectedUpdatedAt',
        type: 'string',
        description: 'update 动作的乐观并发版本（失配即失败）',
        required: false,
      },
    ],
    aliases: ['manage_workflow_template'],
    searchTips: ['workflow', 'template', 'manage'],
    isEnabled: () => true,
    isReadOnly: (input?: Record<string, unknown>) =>
      input?.action === 'list' ||
      input?.action === 'get' ||
      input?.action === 'validate',
    riskClassFor: (input: Record<string, unknown>): ToolRiskClass =>
      input.action === 'list' ||
      input.action === 'get' ||
      input.action === 'validate'
        ? 'read'
        : 'write',
    isDestructive: (input?: Record<string, unknown>) =>
      input?.action === 'delete',
    isConcurrencySafe: () => false,

    async execute(input: Record<string, unknown>, context?: ToolUseContext) {
      const executionId = `workflow_manage_${Date.now()}`;
      const actor =
        context?.policyContext?.userId ?? context?.sessionId ?? 'agent';
      const fail = (
        message: string,
        failureKind: 'not_found' | 'tool_error' = 'tool_error',
        metadata?: Record<string, unknown>
      ) => ({
        status: ToolExecutionStatus.FAILURE,
        success: false,
        failureKind,
        data: { success: false, error: message },
        output: message,
        errorOutput: message,
        error: message,
        executionTime: 0,
        executionId,
        toolName: WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME,
        timestamp: Date.now(),
        ...(metadata ? { metadata } : {}),
      });
      const ok = (data: unknown, output: string) => ({
        status: ToolExecutionStatus.SUCCESS,
        success: true,
        data,
        output,
        errorOutput: '',
        executionTime: 0,
        executionId,
        toolName: WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME,
        timestamp: Date.now(),
      });

      const action = typeof input.action === 'string' ? input.action : '';

      if (action === 'list') {
        const templates = await deps.list();
        const items = templates.map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          executable: executableOf(t),
          usageCount: t.usageCount,
          updatedAt: t.updatedAt,
        }));
        const summary =
          items.length === 0
            ? '当前没有用户工作流模板'
            : items
                .map(
                  (t) =>
                    `${t.id} — ${t.name}${t.executable ? '' : '（不可执行：缺 tool）'}`
                )
                .join('\n');
        return ok({ success: true, templates: items }, summary);
      }

      if (action === 'get') {
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        if (!id) return fail('action=get 时 id 必填', 'tool_error');
        const template = await deps.get(id);
        if (!template) return fail(`模板不存在: ${id}`, 'not_found');
        return ok(
          {
            success: true,
            template: { ...template, executable: executableOf(template) },
          },
          `模板 ${template.id} — ${template.name}`
        );
      }

      if (action === 'validate') {
        if (input.template !== undefined && !isPlainRecord(input.template)) {
          return fail('template 必须是 JSON 对象', 'tool_error');
        }
        // #1895：统一接受顶层字段或嵌套 template 载荷
        const nested = isPlainRecord(input.template) ? input.template : {};
        const validatePayload: Record<string, unknown> = {
          ...nested,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
          ...(input.author !== undefined ? { author: input.author } : {}),
          ...(input.isPublic !== undefined ? { isPublic: input.isPublic } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
        };
        const stepsInput =
          input.steps !== undefined ? input.steps : nested.steps;
        const stepsValidation = validateWorkflowTemplateSteps(stepsInput);
        const controls = validateWorkflowTemplateControls({
          ...(input.policy !== undefined
            ? { policy: input.policy }
            : nested.policy !== undefined
              ? { policy: nested.policy }
              : {}),
          ...(input.maxConcurrency !== undefined
            ? { maxConcurrency: input.maxConcurrency }
            : nested.maxConcurrency !== undefined
              ? { maxConcurrency: nested.maxConcurrency }
              : {}),
        });
        const errors = [
          ...validateTemplateTopLevelFields(validatePayload, 'update'),
          ...stepsValidation.errors,
          ...controls.errors,
        ];
        const valid = errors.length === 0;
        return ok(
          { success: true, valid, errors },
          valid ? '校验通过' : errors.join('; ')
        );
      }

      if (input.template !== undefined && !isPlainRecord(input.template)) {
        return fail('template 必须是 JSON 对象', 'tool_error');
      }
      const payload = isPlainRecord(input.template) ? input.template : {};

      const validateTemplatePayload = (): string[] => {
        const errors: string[] = [];
        const stepsValidation = validateWorkflowTemplateSteps(payload.steps);
        if (!stepsValidation.ok) errors.push(...stepsValidation.errors);
        const controls = validateWorkflowTemplateControls({
          ...(payload.policy !== undefined ? { policy: payload.policy } : {}),
          ...(payload.maxConcurrency !== undefined
            ? { maxConcurrency: payload.maxConcurrency }
            : {}),
        });
        if (!controls.ok) errors.push(...controls.errors);
        return errors;
      };

      if (action === 'create') {
        if (typeof payload.name !== 'string' || payload.name.trim() === '') {
          return fail('create 需要 template.name（非空字符串）', 'tool_error');
        }
        const fieldErrors = validateTemplateTopLevelFields(payload, 'create');
        if (fieldErrors.length > 0) {
          return fail(
            `模板字段校验失败: ${fieldErrors.join('; ')}`,
            'tool_error',
            {
              details: fieldErrors,
            }
          );
        }
        const errors = validateTemplatePayload();
        if (errors.length > 0) {
          return fail(`模板校验失败: ${errors.join('; ')}`, 'tool_error', {
            details: errors,
          });
        }
        const now = new Date().toISOString();
        const template: WorkflowTemplate = {
          id: `user_${Date.now()}_${randomIdSuffix(6)}`,
          name: payload.name,
          description:
            typeof payload.description === 'string' ? payload.description : '',
          category:
            typeof payload.category === 'string' ? payload.category : 'custom',
          steps: payload.steps as WorkflowTemplate['steps'],
          author: typeof payload.author === 'string' ? payload.author : 'user',
          isPublic: payload.isPublic === true,
          usageCount: 0,
          createdAt: now,
          updatedAt: now,
          ...(Array.isArray(payload.tags)
            ? {
                tags: payload.tags.filter(
                  (t): t is string => typeof t === 'string'
                ),
              }
            : {}),
          ...(payload.policy !== undefined
            ? { policy: payload.policy as WorkflowTemplate['policy'] }
            : {}),
          ...(typeof payload.maxConcurrency === 'number'
            ? { maxConcurrency: payload.maxConcurrency }
            : {}),
        };
        const saved = await deps.upsert(template);
        logger.info('模型创建了工作流模板', {
          templateId: saved.id,
          executable: executableOf(saved),
        });
        recordWorkflowTemplateAudit({
          action: 'create',
          templateId: saved.id,
          actor,
          after: saved,
        });
        return ok(
          {
            success: true,
            template: saved,
            executable: executableOf(saved),
          },
          `模板已创建: ${saved.id}（executable=${executableOf(saved)}）`
        );
      }

      if (action === 'update') {
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        if (!id) return fail('action=update 时 id 必填', 'tool_error');
        if (id.startsWith('builtin:')) {
          return fail('内建模板不可修改', 'tool_error');
        }
        const existing = await deps.get(id);
        if (!existing) return fail(`模板不存在: ${id}`, 'not_found');

        const fieldErrors = validateTemplateTopLevelFields(payload, 'update');
        if (fieldErrors.length > 0) {
          return fail(
            `模板字段校验失败: ${fieldErrors.join('; ')}`,
            'tool_error',
            {
              details: fieldErrors,
            }
          );
        }
        const stepsChanged = payload.steps !== undefined;
        const errors = stepsChanged
          ? validateTemplatePayload()
          : validateWorkflowTemplateControls({
              ...(payload.policy !== undefined
                ? { policy: payload.policy }
                : {}),
              ...(payload.maxConcurrency !== undefined
                ? { maxConcurrency: payload.maxConcurrency }
                : {}),
            }).errors;
        if (errors.length > 0) {
          return fail(`模板校验失败: ${errors.join('; ')}`, 'tool_error', {
            details: errors,
          });
        }

        if (
          input.expectedUpdatedAt !== undefined &&
          typeof input.expectedUpdatedAt !== 'string'
        ) {
          return fail('expectedUpdatedAt 必须是字符串', 'tool_error', {
            conflict: true,
          });
        }
        const expectedUpdatedAt =
          input.expectedUpdatedAt !== undefined
            ? input.expectedUpdatedAt
            : existing.updatedAt;
        if (expectedUpdatedAt !== existing.updatedAt) {
          return fail(
            '模板已被其他请求修改（expectedUpdatedAt 失配）；请先 get 再重试',
            'tool_error',
            { conflict: true }
          );
        }
        const now = new Date().toISOString();
        const updated: WorkflowTemplate = {
          ...existing,
          name:
            typeof payload.name === 'string' && payload.name.trim() !== ''
              ? payload.name
              : existing.name,
          description:
            typeof payload.description === 'string'
              ? payload.description
              : existing.description,
          category:
            typeof payload.category === 'string'
              ? payload.category
              : existing.category,
          steps: stepsChanged
            ? (payload.steps as WorkflowTemplate['steps'])
            : existing.steps,
          isPublic:
            payload.isPublic !== undefined
              ? payload.isPublic === true
              : existing.isPublic,
          ...(Array.isArray(payload.tags)
            ? {
                tags: payload.tags.filter(
                  (t): t is string => typeof t === 'string'
                ),
              }
            : {}),
          ...(payload.policy !== undefined
            ? { policy: payload.policy as WorkflowTemplate['policy'] }
            : {}),
          ...(typeof payload.maxConcurrency === 'number'
            ? { maxConcurrency: payload.maxConcurrency }
            : {}),
          updatedAt:
            now === existing.updatedAt
              ? new Date(Date.now() + 1).toISOString()
              : now,
        };
        const applied = await deps.updateIfUnchanged(
          updated,
          existing.updatedAt
        );
        if (!applied) {
          return fail(
            '模板已被其他请求修改（CAS 失配）；请先 get 再重试',
            'tool_error',
            { conflict: true }
          );
        }
        recordWorkflowTemplateAudit({
          action: 'update',
          templateId: updated.id,
          actor,
          before: existing,
          after: updated,
        });
        return ok(
          {
            success: true,
            template: { ...updated, executable: executableOf(updated) },
            executable: executableOf(updated),
          },
          `模板已更新: ${updated.id}（executable=${executableOf(updated)}）`
        );
      }

      if (action === 'delete') {
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        if (!id) return fail('action=delete 时 id 必填', 'tool_error');
        if (id.startsWith('builtin:')) {
          return fail('内建模板不可删除', 'tool_error');
        }
        const existing = await deps.get(id);
        if (!existing) return fail(`模板不存在: ${id}`, 'not_found');
        const removed = await deps.remove(id);
        if (!removed) return fail(`模板不存在: ${id}`, 'not_found');
        recordWorkflowTemplateAudit({
          action: 'delete',
          templateId: id,
          actor,
          before: existing,
        });
        return ok({ success: true, id }, `模板已删除: ${id}`);
      }

      return fail(
        `action 非法：${String(input.action)}（可选 list | get | validate | create | update | delete）`,
        'tool_error'
      );
    },

    getInfo() {
      return {
        name: WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME,
        description: this.description,
        params: this.params,
        aliases: this.aliases,
        searchTips: this.searchTips,
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: WORKFLOW_TEMPLATE_MANAGE_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}

/** 注册模板管理工具（幂等；由 `registerWorkflowTemplateTool` 统一调用） */
export function registerWorkflowTemplateManageTool(): boolean {
  registerRuntimeToolMeta(WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME, {
    category: 'assist',
    pack: WORKFLOW_TEMPLATE_MANAGE_GOVERNANCE.pack ?? 'workspace',
    riskClass: WORKFLOW_TEMPLATE_MANAGE_GOVERNANCE.riskClass,
    riskPerAction: WORKFLOW_TEMPLATE_MANAGE_GOVERNANCE.riskPerAction,
    readOnly: WORKFLOW_TEMPLATE_MANAGE_GOVERNANCE.readOnly,
  });
  if (getToolRegistry().getTool(WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME)) {
    return false;
  }
  globalToolManager.registerTool(createWorkflowTemplateManageTool());
  logger.info('工作流模板管理工具已注册', {
    tool: WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME,
  });
  return true;
}
