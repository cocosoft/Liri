/**
 * 子代理**控制面** HTTP 处理器（方案 O10a① + E2 用户入口）
 *
 * - `GET  /v1/agents/control`        查询暂停态 + 活跃代理（只读投影，不外泄 sessionId）
 * - `GET  /v1/agents/runs`           查询最近运行台账（磁盘，含 `descriptor_source`；T8）
 * - `POST /v1/agents/pause`          暂停 spawn（**阻断新增、在途不受影响**）
 * - `POST /v1/agents/resume`         恢复 spawn
 * - `POST /v1/agents/:id/stop`       停止指定代理（body 带 `sessionId` ⇒ Tier2 归属校验；
 *                                    无会话上下文的运维调用须**显式** `privileged: true`）
 *
 * O10a① 语义：**带** `sessionId` 时做"请求方会话 == 代理归属"校验（不一致 ⇒ 拒绝）；
 * **不带**时必须显式声明 `privileged: true`（2026-10-23 起不再"不传即特权"）。
 */

import type http from 'http';
// 2026-10-01 D-199（tools 域取用面收敛，`tools` 域**最后一条**）：原先**静态**导入 5 个符号
// （`AgentTool` 类型 · `getAgentRunStore` · `resolveAgentToolInstance` · `setSpawnPaused` ·
// `getSpawnPauseState`）⇒ `infrastructure -> app` 倒挂。现已**全部**改经 service 侧端口
// （`getCoreAPI().getToolsPort()`，端口于 D-199 步骤 1 就绪）。
// service 侧端口取用入口（同 D-93 先例）
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { aggregateAgentUsage } from '@openliri/service/runtime/api/agentUsage';
import {
  aggregateLoopRunsBy,
  getLoopRunStore,
  type LoopRunGroupBy,
} from '@openliri/infra/system/loopRuns';
import {
  getLoopShadowMode,
  readLoopShadow,
} from '@openliri/infra/system/loopShadow';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import type { HandlerCtx } from './handler-utils';
// 2026-12-12（P2）：错误响应改经唯一构造点（原 `sendJson(res, status, { error })` 直写
// 与结构化形态不一致）。
import { sendApiError } from './handler-utils';

/**
 * 取 AgentTool 真身（R6，2026-09-22）。
 *
 * 修复前：`getToolManager().getTool('agent') instanceof AgentTool` —— 而 `getTool()` 返回的是
 * `ToolLazyWrapper`（`implements Tool`，**非 extends**）⇒ 恒 false ⇒ 本控制面全量 503，
 * `AgentTool.stopAgent`（含批次级取消 R1）的修复代码**一行都不会被执行**。
 * 现统一走 `resolveAgentToolInstance()`（解包 + 能力判定，见该模块注释；其内部自带 error 日志）。
 */
// （D-199：原 `getAgentTool()` helper 已删除 —— 其"解包 + 能力判定"职责并入端口：
// `isAgentToolAvailable()` / `getActiveAgents()` / `stopAgent()`。）

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/** GET /v1/agents/control —— 暂停态 + 活跃代理（只读；投影不含 sessionId） */
export async function handleGetAgentControl(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const tools = await getCoreAPI().getToolsPort();
    sendJson(res, 200, {
      spawn: tools.getSpawnPauseState(),
      agents: tools.getActiveAgents(),
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/** Agent 目录条目（内置子代理 / DB 角色 / PDCA 角色 / 内部编排角色） */
interface AgentCatalogEntry {
  agentId: string;
  name: string;
  description: string;
  source: 'builtin' | 'db' | 'pdca' | 'internal';
  /** P2-3：可委派类型 vs 仅编排内部使用（不可作为 `subagent_type`） */
  kind: 'selectable' | 'internal';
  enabled: boolean;
  model: string | null;
  canDelegate: boolean;
  supportBackground: boolean;
  phase?: string;
}

/** 构建只读 Agent 目录（catalog / usage 共用；同名时 DB 角色覆盖内置） */
async function buildAgentCatalog(): Promise<AgentCatalogEntry[]> {
  const tools = await getCoreAPI().getToolsPort();
  const workspaceOps = await getCoreAPI().getWorkspaceOpsPort();
  const store = await workspaceOps.getAgentRoleStore();
  // 端口只声明最小读写面 ⇒ `listAll()` 返回 unknown；在边界收窄为目录所需字段。
  const roles = (await store.listAll()) as Array<{
    agentId: string;
    name: string;
    expertise: string[];
    enabled: boolean;
    model?: string;
    canDelegate?: boolean;
  }>;

  const entries = new Map<string, AgentCatalogEntry>();

  for (const item of tools.listBuiltinAgentTypes()) {
    entries.set(item.agentType, {
      agentId: item.agentType,
      name: item.name,
      description: item.description,
      source: 'builtin',
      kind: 'selectable',
      enabled: true,
      model: null,
      canDelegate: false,
      supportBackground: item.supportBackground,
    });
  }
  for (const role of roles) {
    entries.set(role.agentId, {
      agentId: role.agentId,
      name: role.name,
      description: role.expertise.join(' / ') || '用户自定义 Agent 角色',
      source: 'db',
      kind: 'selectable',
      enabled: role.enabled,
      model: role.model ?? null,
      canDelegate: role.canDelegate === true,
      supportBackground: false,
    });
  }
  for (const role of await tools.listPdcaRoles()) {
    // P2-2：PDCA 角色的模型/启用态可由同名 agent_roles 行覆盖（提示词仍只读）
    const override = roles.find((item) => item.agentId === role.roleId);
    // issue #2602：同名 DB 角色优先（与 resolveAgentDescriptor 优先级一致），不被内部条目覆盖
    if (entries.has(role.roleId)) continue;
    entries.set(role.roleId, {
      agentId: role.roleId,
      name: role.name,
      description: `PDCA ${role.phase} 阶段角色`,
      source: 'pdca',
      // P2-3：PDCA 角色由编排内部使用，不是合法 subagent_type
      kind: 'internal',
      enabled: override?.enabled ?? true,
      model: override?.model ?? null,
      canDelegate: false,
      supportBackground: false,
      phase: role.phase,
    });
  }
  // P2-3：Swarm verifier / synthesizer 等内部编排角色（不可委派，但需在目录中可见）
  for (const role of await tools.listInternalAgentRoles()) {
    // issue #2602：DB 角色优先，内部角色不覆盖同名 DB 条目
    if (entries.has(role.agentId)) continue;
    entries.set(role.agentId, {
      agentId: role.agentId,
      name: role.name,
      description: role.description,
      source: 'internal',
      kind: 'internal',
      enabled: true,
      model: null,
      canDelegate: false,
      supportBackground: false,
    });
  }

  return [...entries.values()];
}

/**
 * GET /v1/agents/catalog —— 只读 Agent 目录（内置子代理 + DB 角色 + PDCA 角色）。
 *
 * 2026-12-03（Agent 治理 P1）：给「Agent 高级」的策略 / Swarm 与「Agent 管理」
 * 提供**同一份**目录，避免前端各自硬编码类型名单。同名时 DB 角色覆盖内置（与解析链一致）。
 */
export async function handleListAgentCatalog(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const entries = await buildAgentCatalog();
    const { configManager } = await import('@openliri/infra/config');
    const configured = configManager.getConfigValue('agent.defaultStrategy');

    sendJson(res, 200, {
      entries,
      defaultStrategy: typeof configured === 'string' ? configured : null,
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * GET /v1/agents/usage —— 角色使用情况（目录 + `agent_runs` 聚合）。
 *
 * 2026-12-03（Agent 治理 P3-1）：直接回答「哪些 Agent 有定义但从未使用」。
 * PDCA 角色不经 `AgentTool` 台账 ⇒ 其 `runs` 恒 0，前端需按来源说明。
 */
export async function handleGetAgentUsage(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const tools = await getCoreAPI().getToolsPort();
    const [entries, runs] = await Promise.all([
      buildAgentCatalog(),
      tools.listAgentRuns(),
    ]);

    const stats = aggregateAgentUsage(runs);

    sendJson(res, 200, {
      entries: entries.map((entry) => {
        const stat = stats.get(entry.agentId);
        return {
          ...entry,
          runs: stat?.runs ?? 0,
          lastStartedAt: stat?.lastStartedAt ?? null,
          lastStatus: stat?.lastStatus ?? null,
        };
      }),
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/** POST /v1/agents/pause —— 暂停新 spawn（在途继续跑） */
export async function handlePauseAgentSpawn(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    let data: { reason?: string } = {};
    if (body) {
      try {
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendApiError(res, {
            status: 400,
            code: 'bad_request',
            message: '请求体必须是 JSON 对象',
          });
          return;
        }
        data = parsed as { reason?: string };
      } catch {
        sendApiError(res, {
          status: 400,
          code: 'bad_request',
          message: '请求体不是合法 JSON',
        });
        return;
      }
    }
    const tools = await getCoreAPI().getToolsPort();
    const state = tools.setSpawnPaused(
      true,
      typeof data.reason === 'string' ? data.reason : undefined
    );
    sendJson(res, 200, {
      message: '子代理 spawn 已暂停（在途不受影响）',
      spawn: state,
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * GET /v1/agents/runs?limit=N —— 最近的子代理运行台账（只读；T8 运行态面板的数据源）。
 *
 * 与 `/v1/agents/control` 互补：后者是**内存活跃投影**（"此刻谁在跑"），
 * 本端点读**磁盘台账**（`agent_runs`，"刚跑完的那些结果如何、用的是 DB 角色还是内置"）。
 *
 * 字段裁剪（守 O10a②）：**不外泄 `sessionId` / `owner_pid` / `owner_started_at`**；
 * 返回 `descriptorSource`（O19 落盘）供前端展示"来源"列。
 */
export async function handleListAgentRuns(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 从 `req.url` 取参数（路由传入的 `url` 可能已去查询串，故不依赖它）
    const parsed = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const rawLimit = Number(parsed.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
      : 50;

    const tools = await getCoreAPI().getToolsPort();
    const rows = await tools.listAgentRuns(); // 按 started_at 升序
    const recent = rows.slice(-limit).reverse(); // 面板要"最近优先"

    sendJson(res, 200, {
      total: rows.length,
      runs: recent.map((row) => ({
        toolCallId: row.toolCallId,
        agentId: row.agentId,
        name: row.name,
        agentType: row.agentType,
        status: row.status,
        descriptorSource: row.descriptorSource ?? null,
        batchId: row.batchId ?? null,
        taskKey: row.taskKey ?? null,
        startedAt: row.startedAt ?? null,
        endedAt: row.endedAt ?? null,
        error: row.error ?? null,
        // 接线期③ ③-A（2026-09-24）：未完成 run 的失败归因（系统图快照 + 根因候选）
        attribution: row.attribution ?? null,
      })),
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * GET /v1/agents/loops?limit=N&groupBy=loopType|roleId&loopType=&roleId=&triggerKind=
 *
 * 与 `/v1/agents/runs` 分源：后者只记 AgentTool 子代理；本端点记
 * ReAct / TAOR / PDCA / cron / selfWake 等循环，回答「谁跑的、什么角色、为什么停」。
 *
 * P1-1 验收补齐（2026-12-03）：支持按 `loopType` / `roleId` 聚合与精确过滤。
 */
export async function handleListAgentLoops(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsed = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const rawLimit = Number(parsed.searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500)
      : 100;
    const readParam = (key: string): string | undefined => {
      const value = parsed.searchParams.get(key)?.trim();
      return value ? value : undefined;
    };
    const groupBy: LoopRunGroupBy =
      readParam('groupBy') === 'roleId' ? 'roleId' : 'loopType';
    const filters = {
      ...(readParam('loopType') ? { loopType: readParam('loopType') } : {}),
      ...(readParam('roleId') ? { roleId: readParam('roleId') } : {}),
      ...(readParam('triggerKind')
        ? { triggerKind: readParam('triggerKind') }
        : {}),
    };

    const store = getLoopRunStore();
    const [entries, forSummary] = await Promise.all([
      store.query({ limit, ...filters }),
      store.query({ limit: 1000, ...filters }),
    ]);
    sendJson(res, 200, {
      entries,
      summary: aggregateLoopRunsBy(forSummary, groupBy),
      groupBy,
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * GET /v1/agents/loops/shadow?limit=N
 *
 * P3-3（2026-12-03）：影子账本只读查询。
 * `mode` 如实返回当前灰度模式；未开启时 `entries` 通常为空（文件不存在不算错误）。
 */
export async function handleListLoopShadow(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsed = new URL(
      req.url ?? '/v1/agents/loops/shadow',
      REQUEST_URL_PARSE_BASE
    );
    const rawLimit = Number(parsed.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500)
      : 50;
    const entries = await readLoopShadow({ limit });
    sendJson(res, 200, { mode: getLoopShadowMode(), entries });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/** POST /v1/agents/resume —— 恢复 spawn */ export async function handleResumeAgentSpawn(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const tools = await getCoreAPI().getToolsPort();
    const state = tools.setSpawnPaused(false);
    sendJson(res, 200, { message: '子代理 spawn 已恢复', spawn: state });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * `/stop` 的授权意图解析结果（**纯函数**，2026-10-23）。
 *
 * 背景（O14 显式化）：原实现 `privileged: sessionId === undefined` —— "不传会话"**自动**
 * 变成特权调用，无法区分"运维确有意"与"调用方漏传/拼错字段"。现要求二选一：
 * - 带 `sessionId` ⇒ 走 Tier2 归属校验（`privileged: false`）；
 * - 不带 `sessionId` ⇒ **必须显式** `privileged: true`，否则 400。
 *
 * 两者同时出现 ⇒ 拒绝（避免"带会话却偷偷提权"的歧义）。
 */
export type StopAgentAuthIntent =
  | { ok: true; requesterSessionId?: string; privileged: boolean }
  | { ok: false; reason: string; hint: string };

export function resolveStopAgentAuthIntent(body: unknown): StopAgentAuthIntent {
  const input =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const rawSessionId = input['sessionId'];
  const hasSessionId =
    typeof rawSessionId === 'string' && rawSessionId.trim() !== '';
  const privileged = input['privileged'] === true;

  if (hasSessionId && privileged) {
    return {
      ok: false,
      reason: '不可同时提供 sessionId 与 privileged',
      hint: '带会话时走归属校验；无会话的运维调用才使用 {"privileged": true}',
    };
  }
  if (hasSessionId) {
    return {
      ok: true,
      requesterSessionId: (rawSessionId as string).trim(),
      privileged: false,
    };
  }
  if (privileged) {
    return { ok: true, privileged: true };
  }
  return {
    ok: false,
    reason: '缺少 sessionId，且未显式声明 privileged',
    hint: '会话内停止请传 {"sessionId":"<id>"}；无会话的运维调用请传 {"privileged": true}',
  };
}

/**
 * POST /v1/agents/:id/stop —— 停止指定代理。
 *
 * 授权意图见 {@link resolveStopAgentAuthIntent}：`sessionId` ⇒ Tier2 归属校验；
 * 显式 `privileged: true` ⇒ 运维级停止；二者皆无 ⇒ 400（不再隐式授予特权）。
 */
export async function handleStopAgent(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  agentId: string
): Promise<void> {
  try {
    const tools = await getCoreAPI().getToolsPort();
    if (!tools.isAgentToolAvailable()) {
      sendApiError(res, {
        status: 503,
        code: 'tool_unavailable',
        message: 'Agent 工具当前不可用（工具管理器未注册）',
      });
      return;
    }

    const rawBody = await ctx.readRequestBody(req);
    let parsedBody: unknown = {};
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        sendApiError(res, {
          status: 400,
          code: 'bad_request',
          message: '请求体不是合法 JSON',
        });
        return;
      }
    }

    const intent = resolveStopAgentAuthIntent(parsedBody);
    if (!intent.ok) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: intent.reason,
        details: { hint: intent.hint },
      });
      return;
    }

    const stopped = tools.stopAgent(agentId, {
      requesterSessionId: intent.requesterSessionId,
      privileged: intent.privileged,
    });

    if (!stopped) {
      // 三种可能：不存在 / 已停止 / 请求方会话与归属不一致（后者见服务端 warn 日志）
      sendJson(res, 409, {
        stopped: false,
        error:
          '未停止：该代理不存在、已停止，或请求方会话与其归属不一致（详见服务端日志）',
      });
      return;
    }
    sendJson(res, 200, { stopped: true, agentId });
  } catch (err) {
    ctx.sendError(res, err);
  }
}
