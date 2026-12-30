/**
 * 工作流模板市场 API Handler
 *
 * 管理内建和用户自定义的工作流模板：
 * - GET    /v1/workflows/templates  — 列出所有模板
 * - GET    /v1/workflows/templates/:id  — 获取模板详情
 * - POST   /v1/workflows/templates  — 创建模板
 * - PUT    /v1/workflows/templates/:id  — 更新模板
 * - DELETE /v1/workflows/templates/:id  — 删除模板
 * - POST   /v1/workflows/templates/:id/run  — 执行模板（P0-2(a)，2026-10-08）
 */

import type http from 'http';
// C1（2026-10-09）：用户模板 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
// C1（2026-09-30 D-113，`workspace` 域 P1）：**类型位**改为服务层端口**逐字镜像**类型
// （原类型导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import type {
  WorkflowTemplateDto,
  WorkflowTemplateStorePort,
} from '@openliri/service/runtime/api/workspaceOpsPorts';
import {
  validateWorkflowTemplateControls,
  validateWorkflowTemplateSteps,
} from '@openliri/service/runtime/api/workflowTemplateValidation';
import { recordWorkflowTemplateAudit } from '@openliri/service/runtime/api/workflowTemplateAudit';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import {
  canAccessSession,
  type SessionOwner,
} from '@openliri/infra/security/identity';
// 台账 S24 ①（2026-10-08）：用户模板改经**持久化 store** 读写（此前为模块私有内存 Map ⇒ 进程重启即丢）；
// 规格：`.trae/specs/workflow-template-persistence.md`（D1–D4）。
// ⚠️ 依 D-113 端口模式：`workspace` 域 store 必须经 **service 侧端口** 取用 ——
// 静态导入该域会触发 R03-002 + R00-001 `service→app` 倒挂（同 `agent-role-handlers.ts`）。
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

const logger = getLogger('http:workflowTemplate');

/** #1972：请求体 JSON 对象解析（非法 JSON/非对象 → 400，不进业务逻辑） */
function parseWorkflowJsonObject(
  rawBody: string
):
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.trim() ? rawBody : '{}');
  } catch {
    return { ok: false, message: 'invalid JSON body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'JSON body must be an object' };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

function sendWorkflowBadBody(res: http.ServerResponse, message: string): void {
  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message } }));
}

/** #1895：HTTP 模板顶层字段类型校验，与 WorkflowTemplate 契约一致 */
function validateTemplateTopLevelFields(
  data: Record<string, unknown>,
  requireName: boolean
): string[] {
  const errors: string[] = [];
  if (requireName || data.name !== undefined) {
    if (typeof data.name !== 'string' || data.name.trim().length === 0) {
      errors.push('name 必须是非空字符串');
    }
  }
  for (const key of ['description', 'category', 'author']) {
    if (data[key] !== undefined && typeof data[key] !== 'string') {
      errors.push(`${key} 必须是字符串`);
    }
  }
  if (data.tags !== undefined) {
    if (
      !Array.isArray(data.tags) ||
      data.tags.some((tag) => typeof tag !== 'string')
    ) {
      errors.push('tags 必须是字符串数组');
    }
  }
  if (data.isPublic !== undefined && typeof data.isPublic !== 'boolean') {
    errors.push('isPublic 必须是布尔值');
  }
  return errors;
}

/** 工作流模板 store 句柄（经服务层端口；调用方无需感知 app 层实现） */
async function templateStore(): Promise<WorkflowTemplateStorePort> {
  return (await getCoreAPI().getWorkspaceOpsPort()).getWorkflowTemplateStore();
}

/** 内建工作流模板 */
const BUILTIN_TEMPLATES: WorkflowTemplateDto[] = [
  {
    id: 'builtin:bug-fix',
    name: 'Bug 修复',
    description: '标准的 Bug 修复工作流：复现 → 定位 → 修复 → 验证 → 回归',
    category: 'development',
    steps: [
      {
        id: 'reproduce',
        name: '复现问题',
        description: '复现 Bug 并确认环境',
        type: 'manual',
      },
      {
        id: 'locate',
        name: '定位根因',
        description: '分析代码定位根本原因',
        type: 'auto',
        dependsOn: ['reproduce'],
        suggestedAgentRole: 'researcher',
      },
      {
        id: 'fix',
        name: '编写修复',
        description: '编写修复代码',
        type: 'auto',
        dependsOn: ['locate'],
        suggestedAgentRole: 'coder',
      },
      {
        id: 'review',
        name: '代码审查',
        description: '审查修复代码',
        type: 'review',
        dependsOn: ['fix'],
        suggestedAgentRole: 'reviewer',
      },
      {
        id: 'verify',
        name: '验证修复',
        description: '运行测试验证修复',
        type: 'auto',
        dependsOn: ['review'],
        suggestedAgentRole: 'tester',
      },
      {
        id: 'regression',
        name: '回归测试',
        description: '确保不引入新问题',
        type: 'auto',
        dependsOn: ['verify'],
        suggestedAgentRole: 'tester',
      },
    ],
    author: 'system',
    isPublic: true,
    usageCount: 0,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    tags: ['bug', 'fix', 'standard'],
  },
  {
    id: 'builtin:feature',
    name: '新功能开发',
    description: '从需求分析到交付的新功能开发流程',
    category: 'development',
    steps: [
      {
        id: 'analysis',
        name: '需求分析',
        description: '分析需求，拆解任务',
        type: 'manual',
      },
      {
        id: 'design',
        name: '方案设计',
        description: '设计技术方案',
        type: 'auto',
        dependsOn: ['analysis'],
        suggestedAgentRole: 'planner',
      },
      {
        id: 'implement',
        name: '编码实现',
        description: '实现核心逻辑',
        type: 'auto',
        dependsOn: ['design'],
        suggestedAgentRole: 'coder',
      },
      {
        id: 'test',
        name: '编写测试',
        description: '编写单元测试和集成测试',
        type: 'auto',
        dependsOn: ['implement'],
        suggestedAgentRole: 'tester',
      },
      {
        id: 'review',
        name: '代码审查',
        description: '审查代码质量',
        type: 'review',
        dependsOn: ['test'],
        suggestedAgentRole: 'reviewer',
      },
      {
        id: 'docs',
        name: '更新文档',
        description: '更新相关文档',
        type: 'manual',
        dependsOn: ['review'],
      },
    ],
    author: 'system',
    isPublic: true,
    usageCount: 0,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    tags: ['feature', 'development', 'standard'],
  },
  {
    id: 'builtin:refactor',
    name: '代码重构',
    description: '安全的代码重构工作流：分析 → 设计 → 重构 → 测试 → 审查',
    category: 'maintenance',
    steps: [
      {
        id: 'analyze',
        name: '分析现有代码',
        description: '分析需要重构的代码结构和依赖',
        type: 'auto',
        suggestedAgentRole: 'researcher',
      },
      {
        id: 'design',
        name: '设计重构方案',
        description: '设计目标架构和迁移路径',
        type: 'auto',
        dependsOn: ['analyze'],
        suggestedAgentRole: 'planner',
      },
      {
        id: 'refactor',
        name: '执行重构',
        description: '逐步重构代码',
        type: 'auto',
        dependsOn: ['design'],
        suggestedAgentRole: 'coder',
      },
      {
        id: 'test',
        name: '验证测试',
        description: '确保所有测试通过',
        type: 'auto',
        dependsOn: ['refactor'],
        suggestedAgentRole: 'tester',
      },
      {
        id: 'review',
        name: '审查变更',
        description: '审查重构后的代码',
        type: 'review',
        dependsOn: ['test'],
        suggestedAgentRole: 'reviewer',
      },
    ],
    author: 'system',
    isPublic: true,
    usageCount: 0,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    tags: ['refactor', 'maintenance', 'standard'],
  },
  {
    id: 'builtin:db-migration',
    name: '数据库迁移',
    description: '安全的数据库迁移工作流：备份 → 编写脚本 → 评审 → 执行 → 验证',
    category: 'database',
    steps: [
      {
        id: 'backup',
        name: '备份数据库',
        description: '创建数据库备份',
        type: 'manual',
      },
      {
        id: 'script',
        name: '编写迁移脚本',
        description: '编写 SQL 迁移脚本',
        type: 'auto',
        dependsOn: ['backup'],
        suggestedAgentRole: 'coder',
      },
      {
        id: 'review',
        name: '评审迁移方案',
        description: '评审迁移脚本的安全性',
        type: 'review',
        dependsOn: ['script'],
        suggestedAgentRole: 'reviewer',
      },
      {
        id: 'migrate',
        name: '执行迁移',
        description: '执行数据库迁移',
        type: 'manual',
        dependsOn: ['review'],
      },
      {
        id: 'verify',
        name: '验证数据完整性',
        description: '验证迁移后的数据完整性',
        type: 'auto',
        dependsOn: ['migrate'],
        suggestedAgentRole: 'tester',
      },
      {
        id: 'rollback',
        name: '回滚预案',
        description: '准备回滚脚本',
        type: 'manual',
        dependsOn: ['script'],
      },
    ],
    author: 'system',
    isPublic: true,
    usageCount: 0,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    tags: ['database', 'migration', 'standard'],
  },
];

/**
 * 列出所有模板
 * GET /v1/workflows/templates
 */
export async function handleListWorkflowTemplates(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const store = await templateStore();
    const all = [...BUILTIN_TEMPLATES, ...(await store.list())];

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(all));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'list_workflow_templates',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list workflow templates',
      });
    }
  }
}

/**
 * 获取模板详情
 * GET /v1/workflows/templates/:id
 */
export async function handleGetWorkflowTemplate(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  templateId: string
): Promise<void> {
  try {
    const store = await templateStore();
    const template =
      BUILTIN_TEMPLATES.find((t) => t.id === templateId) ??
      (await store.get(templateId));

    if (!template) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Template not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(template));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'get_workflow_template',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get workflow template',
      });
    }
  }
}

/**
 * 创建模板
 * POST /v1/workflows/templates
 */
export async function handleCreateWorkflowTemplate(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const parsedBody = parseWorkflowJsonObject(body);
    if (!parsedBody.ok) {
      sendWorkflowBadBody(res, parsedBody.message);
      return;
    }
    const data = parsedBody.data as any;

    if (!data.name || !data.steps) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'name and steps are required' } })
      );
      return;
    }
    const topLevelErrors = validateTemplateTopLevelFields(data, true);
    if (topLevelErrors.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid template fields: ${topLevelErrors.join('; ')}`,
            details: topLevelErrors,
          },
        })
      );
      return;
    }

    const stepsValidation = validateWorkflowTemplateSteps(data.steps);
    if (!stepsValidation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid template steps: ${stepsValidation.errors.join('; ')}`,
            details: stepsValidation.errors,
          },
        })
      );
      return;
    }

    const controlsValidation = validateWorkflowTemplateControls({
      policy: data.policy,
      maxConcurrency: data.maxConcurrency,
    });
    if (!controlsValidation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid template controls: ${controlsValidation.errors.join('; ')}`,
            details: controlsValidation.errors,
          },
        })
      );
      return;
    }

    const template: WorkflowTemplateDto = {
      id: `user_${Date.now()}_${randomIdSuffix(6)}`,
      name: data.name,
      description: data.description || '',
      category: data.category || 'custom',
      steps: data.steps,
      author: data.author || 'user',
      isPublic: data.isPublic || false,
      usageCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tags: data.tags,
      ...(data.policy !== undefined ? { policy: data.policy } : {}),
      ...(data.maxConcurrency !== undefined
        ? { maxConcurrency: data.maxConcurrency }
        : {}),
    };

    const store = await templateStore();
    await store.upsert(template);
    logger.info('工作流模板已创建', {
      templateId: template.id,
      name: template.name,
    });
    recordWorkflowTemplateAudit({
      action: 'create',
      templateId: template.id,
      actor: getRequestPrincipal().userId,
      after: template,
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(template));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'create_workflow_template',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create workflow template',
      });
    }
  }
}

/**
 * 更新模板
 * PUT /v1/workflows/templates/:id
 */
export async function handleUpdateWorkflowTemplate(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  templateId: string
): Promise<void> {
  try {
    // 内建模板不可修改
    if (templateId.startsWith('builtin:')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'Cannot modify builtin template' } })
      );
      return;
    }

    const store = await templateStore();
    const existing = await store.get(templateId);
    if (!existing) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Template not found' } }));
      return;
    }

    const body = await ctx.readRequestBody(req);
    const parsedBody = parseWorkflowJsonObject(body);
    if (!parsedBody.ok) {
      sendWorkflowBadBody(res, parsedBody.message);
      return;
    }
    const data = parsedBody.data as any;

    const topLevelErrors = validateTemplateTopLevelFields(data, false);
    if (topLevelErrors.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid template fields: ${topLevelErrors.join('; ')}`,
            details: topLevelErrors,
          },
        })
      );
      return;
    }

    if (data.steps !== undefined) {
      const stepsValidation = validateWorkflowTemplateSteps(data.steps);
      if (!stepsValidation.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `Invalid template steps: ${stepsValidation.errors.join('; ')}`,
              details: stepsValidation.errors,
            },
          })
        );
        return;
      }
    }

    const controlsValidation = validateWorkflowTemplateControls({
      ...(data.policy !== undefined ? { policy: data.policy } : {}),
      ...(data.maxConcurrency !== undefined
        ? { maxConcurrency: data.maxConcurrency }
        : {}),
    });
    if (!controlsValidation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid template controls: ${controlsValidation.errors.join('; ')}`,
            details: controlsValidation.errors,
          },
        })
      );
      return;
    }

    // 乐观并发：客户端可选传 `expectedUpdatedAt`；未传时以本次读取到的快照值做 CAS
    if (
      data.expectedUpdatedAt !== undefined &&
      (typeof data.expectedUpdatedAt !== 'string' ||
        data.expectedUpdatedAt !== existing.updatedAt)
    ) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'Template has been modified by another request',
            code: 'workflow_template_conflict',
          },
        })
      );
      return;
    }
    const expectedUpdatedAt =
      typeof data.expectedUpdatedAt === 'string'
        ? data.expectedUpdatedAt
        : existing.updatedAt;

    const nowIso = new Date().toISOString();
    const updated: WorkflowTemplateDto = {
      ...existing,
      name: data.name !== undefined ? data.name : existing.name,
      description:
        data.description !== undefined
          ? data.description
          : existing.description,
      category: data.category !== undefined ? data.category : existing.category,
      steps: data.steps !== undefined ? data.steps : existing.steps,
      isPublic: data.isPublic !== undefined ? data.isPublic : existing.isPublic,
      tags: data.tags !== undefined ? data.tags : existing.tags,
      ...(data.policy !== undefined ? { policy: data.policy } : {}),
      ...(data.maxConcurrency !== undefined
        ? { maxConcurrency: data.maxConcurrency }
        : {}),
      // 保证 CAS 值前进（同毫秒连续更新也能区分版本）
      updatedAt:
        nowIso === existing.updatedAt
          ? new Date(Date.now() + 1).toISOString()
          : nowIso,
    };

    const applied = await store.updateIfUnchanged(updated, expectedUpdatedAt);
    if (!applied) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'Template has been modified by another request',
            code: 'workflow_template_conflict',
          },
        })
      );
      return;
    }

    recordWorkflowTemplateAudit({
      action: 'update',
      templateId: updated.id,
      actor: getRequestPrincipal().userId,
      before: existing,
      after: updated,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'update_workflow_template',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update workflow template',
      });
    }
  }
}

/**
 * 删除模板
 * DELETE /v1/workflows/templates/:id
 */
export async function handleDeleteWorkflowTemplate(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  templateId: string
): Promise<void> {
  try {
    if (templateId.startsWith('builtin:')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'Cannot delete builtin template' } })
      );
      return;
    }

    const store = await templateStore();
    const before = await store.get(templateId);
    // D4：由 store 的 `remove` 返回值判定 404（替代原 `has()` + `delete()` 两次访问）
    if (!(await store.remove(templateId))) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Template not found' } }));
      return;
    }
    recordWorkflowTemplateAudit({
      action: 'delete',
      templateId,
      actor: getRequestPrincipal().userId,
      ...(before ? { before } : {}),
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'delete_workflow_template',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to delete workflow template',
      });
    }
  }
}

/**
 * 校验模板载荷（不落库；Phase 1 Task 1-4）
 * POST /v1/workflows/templates/validate
 */
export async function handleValidateWorkflowTemplate(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const parsedBody = parseWorkflowJsonObject(body);
    if (!parsedBody.ok) {
      sendWorkflowBadBody(res, parsedBody.message);
      return;
    }
    const data = parsedBody.data as any;
    const topLevelErrors = validateTemplateTopLevelFields(data, false);
    const stepsValidation = validateWorkflowTemplateSteps(data.steps);
    const controlsValidation = validateWorkflowTemplateControls({
      ...(data.policy !== undefined ? { policy: data.policy } : {}),
      ...(data.maxConcurrency !== undefined
        ? { maxConcurrency: data.maxConcurrency }
        : {}),
    });
    const errors = [
      ...topLevelErrors,
      ...stepsValidation.errors,
      ...controlsValidation.errors,
    ];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ valid: errors.length === 0, errors }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'validate_workflow_template',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to validate workflow template',
      });
    }
  }
}

/**
 * 执行模板
 * POST /v1/workflows/templates/:id/run
 *
 * **P0-2(a)（2026-10-08）**：本端点与模型可见工具 `workflow:run-template` 均可触发模板执行
 * （2026-12-26 订正旧注释：工具已上线，二者同经 seam Provider 收口）；刻意**不**扩
 * `office:workflow` 的参数 `enum`（其由 doc 域静态生成且语义专属文档编排）。
 *
 * 权限策略（S24 ③）在 seam 侧 Provider 的**执行预检**里（仅非破坏性工具；唯一收口）。
 * 状态码：`not-found` → 404；`not-executable` → 400；`failed` → 400（body 带 `stopReason`）；
 * `completed` → 200。四态由 `outcome.kind` 判别（**非文案匹配**，CS02）。
 */
export async function handleRunWorkflowTemplate(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  templateId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    let params: Record<string, unknown> = {};
    let sessionId: string | undefined;
    if (body && body.trim()) {
      const parsedBody = parseWorkflowJsonObject(body);
      if (!parsedBody.ok) {
        sendWorkflowBadBody(res, parsedBody.message);
        return;
      }
      const data = parsedBody.data as {
        params?: Record<string, unknown>;
        sessionId?: unknown;
      };
      if (data.params !== undefined) {
        if (
          !data.params ||
          typeof data.params !== 'object' ||
          Array.isArray(data.params)
        ) {
          sendWorkflowBadBody(res, '字段 params 必须是 JSON 对象');
          return;
        }
        params = data.params;
      }
      if (typeof data.sessionId === 'string' && data.sessionId.trim() !== '') {
        sessionId = data.sessionId.trim();
      }
    }

    // issue #1912：sessionId 必须存在且当前 principal 可访问，防止跨会话写入
    if (sessionId) {
      const session = await getCoreAPI().getSession(sessionId, {
        skipMessageCounts: true,
      });
      if (!session) {
        sendApiError(res, {
          status: 404,
          code: 'session_not_found',
          message: 'Session not found',
        });
        return;
      }
      const owner = (session.metadata as { owner?: SessionOwner } | undefined)
        ?.owner;
      if (!canAccessSession(owner, getRequestPrincipal())) {
        sendApiError(res, {
          status: 403,
          code: 'session_forbidden',
          message: '无权访问目标会话',
        });
        return;
      }
    }

    // ⚠️ 内建模板**先判**：它们只存在于本文件的静态常量（不在 store）⇒ 若直接走端口会得到
    // 404 "not found"（与 `GET /templates/:id` 能取到内建**不一致**，属误导）。
    // 准确语义 = **存在但不可执行**（人工方法论清单：含 `manual`/`review` 步骤、未声明 `tool`；
    // 且 `WorkflowStep` 无 per-step `params` ⇒ 异质工具无法用同一 runtime params 驱动）。
    if (BUILTIN_TEMPLATES.some((t) => t.id === templateId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              `${templateId} 是内建模板：属**人工方法论清单**（含 manual/review 步骤），` +
              '未声明 tool ⇒ 不可自动执行。请改用用户自定义模板（每个步骤显式声明 tool）。',
          },
        })
      );
      return;
    }

    const outcome = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).runWorkflowTemplate(templateId, params, sessionId);

    switch (outcome.kind) {
      case 'not-found':
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Template not found' } }));
        return;
      case 'not-executable':
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: outcome.reason } }));
        return;
      case 'failed':
        logger.warn('工作流模板执行未完成', {
          templateId,
          stopReason: outcome.stopReason,
          completedSteps: outcome.completedSteps.length,
        });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: false,
            stopReason: outcome.stopReason,
            completedSteps: outcome.completedSteps,
            error: { message: outcome.error },
          })
        );
        return;
      case 'completed':
        logger.info('工作流模板执行完成', {
          templateId,
          completedSteps: outcome.completedSteps.length,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            completedSteps: outcome.completedSteps,
            ...(outcome.value === undefined ? {} : { value: outcome.value }),
          })
        );
        return;
    }
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'run_workflow_template',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to run workflow template',
      });
    }
  }
}
