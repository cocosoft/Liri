/**
 * Agent 角色配置 CRUD HTTP 处理器
 *
 * 提供 Agent 管理页面的 REST API：
 * - GET    /v1/agent-roles             列出所有 Agent 角色
 * - GET    /v1/agent-roles/:agentId    查询单个 Agent 角色
 * - POST   /v1/agent-roles            创建 Agent 角色
 * - PUT    /v1/agent-roles/:agentId   更新 Agent 角色
 * - DELETE /v1/agent-roles/:agentId   删除 Agent 角色
 */

import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
// C1（2026-09-30 D-113，`workspace` 域 P1）：`getAgentRoleStore` 改经服务层端口句柄
// （原具名导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
// C1（2026-09-30 D-109，`ai` 域 P3）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
// 2026-10-01 D-194（tools 域取用面收敛）：原**静态** `@modules/tools` 取
// `refreshAvailableSubagentTypeNames` ⇒ `infrastructure -> app` 倒挂；改经 **service 侧端口**。
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';

const logger = getLogger('http:agentRoles');

/**
 * 解析定义侧工具清单（`allowedTools` / `disallowedTools`）。
 *
 * 2026-12-03（Agent 治理 P2）：DB 与解析链早已支持，但 HTTP 创建/更新未透传 ⇒ 用户无法配置。
 * 约定：`undefined` = 未提交（不改动）；`null` / `[]` = 清空；其余必须是字符串数组。
 */
function parseToolNameList(value: unknown): {
  provided: boolean;
  value?: string[];
  error?: string;
} {
  if (value === undefined) return { provided: false };
  if (value === null) return { provided: true, value: [] };
  if (!Array.isArray(value)) {
    return { provided: true, error: '必须是字符串数组' };
  }
  if (!value.every((item) => typeof item === 'string')) {
    return { provided: true, error: '数组元素必须是字符串' };
  }
  return {
    provided: true,
    value: value.map((item) => (item as string).trim()).filter(Boolean),
  };
}

/** 创建/更新共用字段（issue #137） */
export interface AgentRoleWriteFields {
  agentId?: string;
  name?: string;
  expertise?: string[];
  weight?: number;
  systemPrompt?: string;
  icon?: string;
  sortOrder?: number;
  enabled?: boolean;
  canDelegate?: boolean;
}

export type ParseAgentRoleWriteResult =
  | { ok: true; value: AgentRoleWriteFields }
  | { ok: false; error: string };

/**
 * 解析并校验 Agent 角色创建/更新字段（issue #137）。
 *
 * - 创建必须提供非空 `agentId` 与 `name`；更新只校验显式提交的字段；
 * - 拒绝空白名称、非字符串数组 expertise、非有限数值 weight、非整数 sortOrder 等坏输入；
 * - `model` / `allowedTools` / `disallowedTools` 仍由独立校验函数处理。
 */
export function parseAgentRoleWritePayload(
  raw: unknown,
  mode: 'create' | 'update'
): ParseAgentRoleWriteResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象' };
  }
  const input = raw as Record<string, unknown>;
  const out: AgentRoleWriteFields = {};

  if (mode === 'create' || input.agentId !== undefined) {
    const rawId = input.agentId;
    if (typeof rawId !== 'string' || !rawId.trim()) {
      return {
        ok: false,
        error:
          mode === 'create'
            ? '缺少必要参数：agentId（非空字符串）'
            : '字段 agentId 必须是非空字符串',
      };
    }
    const agentId = rawId.trim();
    if (agentId.length > 100) {
      return { ok: false, error: '字段 agentId 长度不能超过 100' };
    }
    out.agentId = agentId;
  }

  if (input.name !== undefined || mode === 'create') {
    if (typeof input.name !== 'string' || !input.name.trim()) {
      return { ok: false, error: '缺少必要参数：name（非空字符串）' };
    }
    out.name = input.name.trim();
  }

  if (input.expertise !== undefined) {
    if (
      !Array.isArray(input.expertise) ||
      !input.expertise.every((item) => typeof item === 'string')
    ) {
      return { ok: false, error: '字段 expertise 必须是字符串数组' };
    }
    out.expertise = input.expertise
      .map((item) => (item as string).trim())
      .filter(Boolean);
  }

  if (input.weight !== undefined) {
    if (typeof input.weight !== 'number' || !Number.isFinite(input.weight)) {
      return { ok: false, error: '字段 weight 必须是有限数值' };
    }
    out.weight = input.weight;
  }

  if (input.sortOrder !== undefined) {
    if (
      typeof input.sortOrder !== 'number' ||
      !Number.isInteger(input.sortOrder)
    ) {
      return { ok: false, error: '字段 sortOrder 必须是整数' };
    }
    out.sortOrder = input.sortOrder;
  }

  if (input.systemPrompt !== undefined) {
    if (typeof input.systemPrompt !== 'string') {
      return { ok: false, error: '字段 systemPrompt 必须是字符串' };
    }
    out.systemPrompt = input.systemPrompt;
  }

  if (input.icon !== undefined) {
    if (typeof input.icon !== 'string') {
      return { ok: false, error: '字段 icon 必须是字符串' };
    }
    out.icon = input.icon;
  }

  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      return { ok: false, error: '字段 enabled 必须是布尔值' };
    }
    out.enabled = input.enabled;
  }

  if (input.canDelegate !== undefined) {
    if (typeof input.canDelegate !== 'boolean') {
      return { ok: false, error: '字段 canDelegate 必须是布尔值' };
    }
    out.canDelegate = input.canDelegate;
  }

  return { ok: true, value: out };
}

function isUniqueConstraintError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT');
}

function parseJsonObjectBody(
  body: string
): { ok: true; value: Record<string, unknown> } | { ok: false } {
  try {
    const parsed: unknown = body ? JSON.parse(body) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/**
 * 角色可用模型的最小信息（校验用；取自 `model_registry`）
 */
export interface AgentRoleModelInfo {
  modelId: string;
  /** 由能力集合推导的类型（`deriveModelType`） */
  type: string;
  /** 供应商归属（为空 ⇒ 数据不完整） */
  providerId: string;
  capabilities: string[];
}

/** 缺省取数：活跃模型（存在且 `enabled`）→ 投影为校验所需的四元组 */
async function defaultModelLookup(
  modelId: string
): Promise<AgentRoleModelInfo | null> {
  const aiOps = await getCoreAPI().getAiOpsPort();
  const models = await aiOps.listActiveModels();
  const hit = models.find((m) => m.modelId === modelId);
  if (!hit) return null;
  const capabilities = hit.capabilities ?? [];
  return {
    modelId: hit.modelId,
    type: await aiOps.deriveModelTypeOf(capabilities),
    providerId: hit.providerId ?? '',
    capabilities,
  };
}

/**
 * T5 校验：角色的 `model` 必须是**可用的对话模型**。
 *
 * 三道判据（按序）：
 * 1. **可用性**：必须在活跃模型集内（存在且 `enabled`）；
 * 2. **类型**：必须是**对话模型**（`deriveModelType(caps) === 'chat'`）—— 角色要被"委派去干活的模型"，
 *    选到生图/向量/语音模型只会在运行期失败；另对投影未覆盖的 `TEXT_TO_VIDEO`/`IMAGE_TO_VIDEO`
 *    取 **fail-closed**（见台账 N-40）；
 * 3. **归属**：`providerId` 不得为空（数据不完整 ⇒ 拒绝，避免"能选但用不了"）。
 *
 * 口径为何是"**模型名**"而不是 UUID：下游 `providerRegistry.getByModel(model)` 按
 * `model_registry.modelId`（模型名）做**精确匹配**（`resolveModelRoute` 明确注明
 * "返回 UUID 会导致 `getByModel(UUID)` 匹配失败"），且该字符串会被原样作为
 * `chat({ model })` 的取值发给上游 ⇒ 传 UUID 会 400（与本项目台账 N-27 同类现象）。
 *
 * `lookup` 可注入 ⇒ 纯逻辑可单测（不依赖真实 DB 内容）。
 *
 * @returns 错误文案（校验不通过）或 `null`（通过 / 未指定）
 */
export async function validateAgentRoleModel(
  model: unknown,
  lookup: (
    modelId: string
  ) => Promise<AgentRoleModelInfo | null> = defaultModelLookup
): Promise<string | null> {
  if (model === undefined || model === null) {
    return null; // 未提交该字段（如 PUT 的部分更新）⇒ 不动
  }
  if (typeof model !== 'string') {
    return '字段 model 必须是字符串（模型名）';
  }
  const name = model.trim();
  if (name === '') {
    return null; // 空值合法 = 沿用任务分工默认模型
  }

  const info = await lookup(name);
  if (!info) {
    return (
      `模型 "${name}" 不可用（未在「模型管理」注册，或已停用）。` +
      '请先在模型管理中注册/启用该模型，或留空以沿用任务分工的默认模型。'
    );
  }
  const nonChatVideoCaps = ['text_to_video', 'image_to_video'];
  const hasUnmappedVideoCap = info.capabilities.some((c) =>
    nonChatVideoCaps.includes(c)
  );
  if (info.type !== 'chat' || hasUnmappedVideoCap) {
    return (
      `模型 "${name}" 不是对话模型（类型：${info.type}）⇒ 不能作为 Agent 角色模型。` +
      '请选择对话模型，或留空以沿用任务分工的默认模型。'
    );
  }
  if (!info.providerId || info.providerId.trim() === '') {
    return (
      `模型 "${name}" 缺少供应商归属（providerId 为空）⇒ 数据不完整，无法用于委派。` +
      '请在「模型管理」中修复该模型的供应商后重试。'
    );
  }
  return null;
}

/**
 * O17/O18：角色配置变更后刷新**解析链真正依赖的可见面**。
 *
 * 原实现（O11-3）调用 `agentRegistry.invalidateCache()` —— 清的却是 `discover()` 的
 * 会话缓存，而解析链①走 DB 直查（无缓存）、②直读 `agents` Map（不经该缓存）
 * ⇒ 对目标路径**零作用**（复核认定为空修复）。现改为刷新 `subagent_type` 的
 * **工具 schema 可用清单快照**（模型事前可见的清单），该对象才是会被缓存/被消费的。
 *
 * 失败只记 warn（不回滚已落库的变更）。
 */
async function refreshAgentRoleSchema(): Promise<void> {
  try {
    const tools = await getCoreAPI().getToolsPort();
    await tools.refreshAvailableSubagentTypeNames();
  } catch (err) {
    // @ignore-catch — 快照刷新失败不影响已落库的角色变更，仅记录（下一轮写入或重启会重试）
    logger.warn('角色变更后刷新工具 schema 可用清单失败', {
      error: String(err),
    });
  }
}

/**
 * GET /v1/agent-roles
 * 列出所有 Agent 角色
 */
export async function handleListAgentRoles(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getAgentRoleStore();
    const roles = await store.listAll();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(roles));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * GET /v1/agent-roles/:agentId
 * 查询单个 Agent 角色
 */
export async function handleGetAgentRole(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  agentId: string
): Promise<void> {
  try {
    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getAgentRoleStore();
    const role = await store.getByAgentId(agentId);
    if (!role) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Agent 角色不存在',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(role));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * POST /v1/agent-roles
 * 创建 Agent 角色
 */
export async function handleCreateAgentRole(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const parsedBody = parseJsonObjectBody(body);
    if (!parsedBody.ok) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '请求体不是合法 JSON 对象',
      });
      return;
    }
    const data = parsedBody.value;
    const parsed = parseAgentRoleWritePayload(data, 'create');
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: parsed.error,
      });
      return;
    }
    const fields = parsed.value;

    // T5：`model` 必须是可用模型（模型名口径）；空/未提供 ⇒ 沿用任务分工默认
    const modelError = await validateAgentRoleModel(data.model);
    if (modelError) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: modelError }));
      return;
    }

    // P36（2026-12-03）：定义侧工具白/黑名单（此前 DB 与解析链支持，HTTP 未透传）
    const allowedTools = parseToolNameList(data.allowedTools);
    if (allowedTools.error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: `字段 allowedTools ${allowedTools.error}` })
      );
      return;
    }
    const disallowedTools = parseToolNameList(data.disallowedTools);
    if (disallowedTools.error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: `字段 disallowedTools ${disallowedTools.error}`,
        })
      );
      return;
    }

    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getAgentRoleStore();
    const duplicate = await store.getByAgentId(fields.agentId!);
    if (duplicate) {
      sendApiError(res, {
        status: 409,
        code: 'conflict',
        message: `Agent 角色已存在：${fields.agentId}`,
      });
      return;
    }

    let id: unknown;
    try {
      id = await store.insert({
        agentId: fields.agentId!,
        name: fields.name!,
        expertise: fields.expertise ?? [],
        weight: fields.weight ?? 1.0,
        systemPrompt: fields.systemPrompt ?? '',
        // O11-2：推荐模型可空（空 = 沿用默认/任务分工）；T5：入库前 trim
        model:
          typeof data.model === 'string'
            ? data.model.trim() || undefined
            : undefined,
        icon: fields.icon || '🤖',
        sortOrder: fields.sortOrder ?? 0,
        enabled: fields.enabled !== false,
        // T9：策略位（缺省 false = 不可再委派）
        canDelegate: fields.canDelegate === true,
        allowedTools: allowedTools.value,
        disallowedTools: disallowedTools.value,
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        sendApiError(res, {
          status: 409,
          code: 'conflict',
          message: `Agent 角色已存在：${fields.agentId}`,
        });
        return;
      }
      throw err;
    }
    await refreshAgentRoleSchema();

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id, message: 'Agent 角色创建成功' }));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * PUT /v1/agent-roles/:agentId
 * 更新 Agent 角色
 */
export async function handleUpdateAgentRole(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  agentId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const parsedBody = parseJsonObjectBody(body);
    if (!parsedBody.ok) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '请求体不是合法 JSON 对象',
      });
      return;
    }
    const data = parsedBody.value;
    const parsed = parseAgentRoleWritePayload(data, 'update');
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: parsed.error,
      });
      return;
    }
    const fields = parsed.value;

    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getAgentRoleStore();
    const existing = await store.getByAgentId(agentId);
    if (!existing) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Agent 角色不存在',
      });
      return;
    }

    // T5：仅当本次提交了 `model` 才校验；提交值与现有值相同 ⇒ 视为未变更，
    // 不因已停用/失效模型阻断名称等其他字段更新（issue #715）
    const submittedModel =
      typeof data.model === 'string' ? data.model.trim() : undefined;
    const existingModel = (existing.model ?? '').trim();
    const modelUnchanged =
      submittedModel !== undefined && submittedModel === existingModel;
    const modelError = modelUnchanged
      ? null
      : await validateAgentRoleModel(data.model);
    if (modelError) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: modelError }));
      return;
    }

    // P36（2026-12-03）：仅当显式提交工具清单才改写（`undefined` ⇒ 不动）
    const allowedTools = parseToolNameList(data.allowedTools);
    if (allowedTools.error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: `字段 allowedTools ${allowedTools.error}` })
      );
      return;
    }
    const disallowedTools = parseToolNameList(data.disallowedTools);
    if (disallowedTools.error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: `字段 disallowedTools ${disallowedTools.error}`,
        })
      );
      return;
    }

    const currentAgentId = agentId.trim().toLowerCase();
    const nextAgentId = fields.agentId
      ? fields.agentId.toLowerCase()
      : currentAgentId;
    if (nextAgentId !== currentAgentId) {
      const conflict = await store.getByAgentId(nextAgentId);
      if (conflict && conflict.id !== existing.id) {
        sendApiError(res, {
          status: 409,
          code: 'conflict',
          message: `Agent 角色已存在：${fields.agentId}`,
        });
        return;
      }
    }

    try {
      await store.update(existing.id!, {
        agentId: fields.agentId,
        name: fields.name,
        expertise: fields.expertise,
        weight: fields.weight,
        systemPrompt: fields.systemPrompt,
        // issue #2589：显式提交空模型 ⇒ 落 NULL（与创建接口口径一致）
        model:
          typeof data.model === 'string'
            ? data.model.trim() || null
            : undefined,
        icon: fields.icon,
        sortOrder: fields.sortOrder,
        enabled: fields.enabled,
        // T9：仅当显式提交布尔值才改（`undefined` ⇒ 不动该字段）
        canDelegate: fields.canDelegate,
        allowedTools: allowedTools.provided ? allowedTools.value : undefined,
        disallowedTools: disallowedTools.provided
          ? disallowedTools.value
          : undefined,
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        sendApiError(res, {
          status: 409,
          code: 'conflict',
          message: `Agent 角色已存在：${fields.agentId}`,
        });
        return;
      }
      throw err;
    }
    await refreshAgentRoleSchema();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        message: 'Agent 角色更新成功',
        agentId: nextAgentId,
      })
    );
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * DELETE /v1/agent-roles/:agentId
 * 删除 Agent 角色
 */
export async function handleDeleteAgentRole(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  agentId: string
): Promise<void> {
  try {
    const store = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).getAgentRoleStore();
    const existing = await store.getByAgentId(agentId);
    if (!existing) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: 'Agent 角色不存在',
      });
      return;
    }

    await store.delete(existing.id!);
    await refreshAgentRoleSchema();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Agent 角色删除成功' }));
  } catch (err) {
    ctx.sendError(res, err);
  }
}
