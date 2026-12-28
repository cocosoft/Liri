/**
 * 项目/模板/分解 HTTP 处理器（P2 切片 55 / issue #1810 自 workspaces-handlers.ts 抽出）
 */
import type http from 'http';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { mapChatErrorResponse, type ChatErrorBody } from './chat-handlers';
import { globalEventBus } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import {
  getWorkspaceContext,
  resolveWorkspacePath,
} from './workspacesManagementHandlers';

const logger = getLogger('http:workspaces');

export async function handleListProjects(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const projects = store.list(workspaceId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(projects));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'projects_list' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list projects',
      });
    }
  }
}

/**
 * 创建项目
 * POST /v1/workspaces/:id/projects
 */
export async function handleCreateProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { name, description, template, tags } = JSON.parse(body || '{}');

    if (!name) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'name is required' } }));
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.create({
      workspaceId,
      name,
      description,
      template,
      tags,
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(project));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_create' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create project',
      });
    }
  }
}

/**
 * 获取项目详情
 * GET /v1/workspaces/:id/projects/:projectId
 */
export async function handleGetProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.get(projectId);

    if (!project) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(project));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_get' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get project',
      });
    }
  }
}

/**
 * 更新项目
 * PATCH /v1/workspaces/:id/projects/:projectId
 */
export async function handleUpdateProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const updates = JSON.parse(body || '{}');

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const updated = store.update(projectId, updates);

    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_update' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update project',
      });
    }
  }
}

/**
 * 删除项目
 * DELETE /v1/workspaces/:id/projects/:projectId
 */
export async function handleDeleteProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const deleted = store.delete(projectId);

    if (!deleted) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    // 2026-11-03：与 `DELETE /v1/projects/:id` 同口径 —— 通知进程内订阅者注销自主执行运行时
    globalEventBus.publish('project:deleted', { projectId });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_delete' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to delete project',
      });
    }
  }
}

/**
 * 获取项目看板
 * GET /v1/workspaces/:id/projects/:projectId/board
 */
export async function handleGetProjectBoard(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const board = store.buildBoard(projectId);

    if (!board) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(board));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_board' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get project board',
      });
    }
  }
}

/**
 * 获取项目级规则
 * GET /v1/workspaces/:id/projects/:projectId/rules
 */
export async function handleGetProjectRules(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.get(projectId);

    if (!project) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    const rules = store.getRules(projectId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ content: rules }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'project_rules' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to get project rules',
      });
    }
  }
}

/**
 * 更新项目级规则
 * PUT /v1/workspaces/:id/projects/:projectId/rules
 */
export async function handleUpdateProjectRules(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { content } = JSON.parse(body || '{}');

    if (content === undefined) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'content is required' } }));
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const project = store.get(projectId);

    if (!project) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    store.saveRules(projectId, content);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'project_rules_update',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to update project rules',
      });
    }
  }
}

/**
 * 获取工作项模板列表
 * GET /v1/workspaces/:id/templates
 */
export async function handleGetTemplates(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string
): Promise<void> {
  try {
    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const templates = store.getTemplates();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(templates));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'templates_list' });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list templates',
      });
    }
  }
}

/**
 * 按模板创建工作项
 * POST /v1/workspaces/:id/projects/:projectId/items
 */
export async function handleCreateProjectWorkItem(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  workspaceId: string,
  projectId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { title, description, type } = JSON.parse(body || '{}');

    if (!title) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'title is required' } }));
      return;
    }

    const wsPath = await resolveWorkspacePath(workspaceId);

    if (!wsPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Workspace not found' } }));
      return;
    }

    const wsCtx = await getWorkspaceContext(wsPath);
    const store = wsCtx.getProjectStore();
    const item = store.createWorkItemFromTemplate(projectId, {
      title,
      description,
      type,
    });

    if (!item) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Project not found' } }));
      return;
    }

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(item));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'project_item_create',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to create project work item',
      });
    }
  }
}

/**
 * G-2/G（2026-10-11，Spec §5-D-1 G）：项目分解撞限的**响应映射**（纯函数，决策规则层便于单测）。
 *
 * 只处理**日预算撞限**这一种业务失败（其余错误保持既有流程不动 ⇒ 不回归）；响应体形状**复用**
 * 非流式 chat 的唯一映射 `mapChatErrorResponse`（429 + 真实码 + 上下文 + 放行入口）。
 *
 * @returns `null` ⇒ 非撞限（调用方继续既有流程）；否则为待写出的 `{status, body}`
 */
export function mapDecomposeBudgetDenial(response: {
  finishReason?: string;
  errorCode?: string;
  errorContext?: Record<string, unknown>;
}): { status: number; body: ChatErrorBody } | null {
  if (
    response.finishReason !== 'error' ||
    response.errorCode !== 'DAILY_BUDGET_EXCEEDED'
  ) {
    return null;
  }
  return mapChatErrorResponse(response);
}

/**
 * AI 项目分解
 * POST /v1/workspaces/:id/projects/:projectId/decompose
 *
 * 使用 LLM 分析项目需求，拆解为结构化任务树（ProjectNode[]）。
 */
export async function handleDecomposeProject(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _workspaceId: string,
  _projectId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { requirements, model } = JSON.parse(body || '{}');

    if (!requirements || typeof requirements !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'requirements (string) is required' },
        })
      );
      return;
    }

    const coreAPI = getCoreAPI();
    // 跟随调用方显式传入的模型（前端手动选择）；未传入时交给 CoreAPI.resolveSmartModel
    // 自动决策（用户当前模型 / SmartRouter），不再硬编码 default 覆盖用户选择。
    const decomposeModel =
      typeof model === 'string' && model ? model : undefined;

    const response = await coreAPI.chat({
      content: [
        '你是一个项目管理专家。分析用户给出的项目需求，将其分解为结构化的任务树。',
        '',
        '输出格式要求：返回一个 JSON 对象，格式为 { "nodes": [...] }。',
        '每个 node 包含以下字段：',
        '- id: 唯一 ID（字符串，如 "task-1"）',
        '- type: "project" | "phase" | "story" | "task"',
        '- title: 任务标题（中文，简洁）',
        '- description: 任务描述（中文，50-100字）',
        '- priority: "P0" | "P1" | "P2" | "P3"',
        '- children: 子节点 ID 数组',
        '- dependsOn: 前置依赖节点 ID 数组',
        '- tags: 标签数组',
        '- estimatedEffort: 预估工时',
        '',
        '规则：',
        '1. 先拆成 2-4 个 phase，每个 phase 下拆 2-5 个 task。',
        '2. 节点 ID 格式：phase-1, task-1-1, task-1-2 等。',
        '3. 按优先级排列：P0 核心、P1 重要、P2 一般、P3 可选。',
        '4. 只返回 JSON，不要输出任何其他文字。',
        '',
        `请拆解以下项目需求：\n${requirements}`,
      ].join('\n'),
      stream: false,
      sessionId: `decompose-${_projectId}-${Date.now()}`,
      model: decomposeModel,
    });

    // G-2/G（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-D-1 G）：**撞限须给结构化可操作响应**。
    //
    // 闸门本身已由**非流式路径**（`sendMessageFlow`，T8）在 `coreAPI.chat` 内生效；此处缺的是**透出**：
    // 撞限时 `content` 为空 ⇒ 下方 JSON 解析失败 ⇒ 会误报「LLM 未返回有效 JSON」500（归因错误）。
    const decomposeDenial = mapDecomposeBudgetDenial(response);
    if (decomposeDenial) {
      logger.warning('项目分解被日预算闸门拦下', {
        projectId: _projectId,
        ...response.errorContext,
      });
      res.writeHead(decomposeDenial.status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(decomposeDenial.body));
      return;
    }

    // 提取 AI 回复中的 JSON（去除可能的 markdown 代码块包裹）
    const replyText = (response.content || '')
      .replace(/```(?:json)?\s*/gi, '')
      .replace(/```/g, '')
      .trim();
    const jsonMatch = replyText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'LLM 未返回有效 JSON',
        details: { reply: replyText.slice(0, 200) },
      });
      return;
    }

    const parsed = JSON.parse(jsonMatch[0]);
    const rawNodes: Array<Record<string, unknown>> = parsed.nodes || [];

    // 补充节点默认值，确保与前端 ProjectNode 接口对齐
    const nodes = rawNodes.map((n) => ({
      id: n.id || `auto-${Date.now()}-${randomIdSuffix(6)}`,
      projectId: _projectId,
      type: n.type || 'task',
      title: String(n.title || '未命名任务'),
      description: String(n.description || ''),
      priority: n.priority || 'P2',
      status: 'planning',
      progress: 0,
      children: Array.isArray(n.children) ? n.children : [],
      dependsOn: Array.isArray(n.dependsOn) ? n.dependsOn : [],
      tags: Array.isArray(n.tags) ? n.tags : [],
      estimatedEffort: String(n.estimatedEffort || '1d'),
      assignee: '',
      startedAt: 0,
      completedAt: 0,
      createdAt: Date.now(),
    }));

    logger.info('项目分解完成', {
      projectId: _projectId,
      nodeCount: nodes.length,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { nodes } }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'project_decompose',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '项目分解失败',
        details: { detail: (err as Error).message },
      });
    }
  }
}

// ========== Tasks API（Phase B: TaskNode 统一模型） ==========
// C1（2026-09-30 D-115）：任务存储 / 类型位改经服务层端口（取用见文件头 `getTaskStore`）

/**
 * 列出任务
 * GET /v1/tasks?workspaceId=xxx&projectId=xxx&status=xxx
 */
