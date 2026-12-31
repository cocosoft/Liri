import { readBody } from './handler-utils';
import {
  getExternalEventIntake,
  REJECT_STATUS,
} from '@openliri/service/runtime/externalEventIntake';
import { getLogger } from '@openliri/infra/monitoring';
import type { TranslateRequestDto } from '@openliri/service/ports/aiOpsPorts';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { sendApiError } from './handler-utils';
/**
 * 路由注册表
 * 将 HTTP 请求的 method + URL 匹配到对应的 handler 函数
 * 由 LocalHTTPService.handleRequest 调用
 */

import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import type { RouteDispatchArgs } from './routes/route-dispatch-types';
import { checkAdminRequest } from './auth-handlers';
import { requiresAdminApi } from '../adminWriteRoutes';
// P1-1（2026-11-11）：暴露部署下管理面**恒**要求有效 Bearer（不受灰度开关影响）
import {
  hasValidApiKeyRequest,
  hasValidBearerSession,
  isExposedDeployment,
} from '../requestIdentity';
import { dispatchChatSessionRoutes } from './routes/chat-session-routes';
import { dispatchPlanFlowRoutes } from './routes/plan-flow-routes';
import { dispatchToolMediaRoutes } from './routes/tool-media-routes';
import { dispatchTaskAgentRoutes } from './routes/task-agent-routes';
import { dispatchMemoryFilesRoutes } from './routes/memory-files-routes';
import { dispatchWorkspaceRoutes } from './routes/workspace-routes';
import { dispatchProjectRoutes } from './routes/project-routes';
import { dispatchKnowledgeRoutes } from './routes/knowledge-routes';
import { dispatchNotebookRoutes } from './routes/notebook-routes';
import { dispatchCostChannelRoutes } from './routes/cost-channel-routes';
import { dispatchConfigSkillsRoutes } from './routes/config-skills-routes';
import { dispatchMonitorCommandRoutes } from './routes/monitor-command-routes';
import { dispatchMarketplaceMcpRoutes } from './routes/marketplace-mcp-routes';
import { dispatchAuthAccessRoutes } from './routes/auth-access-routes';
import { dispatchLlamaRoutes } from './routes/llama-routes';
import { dispatchSystemRoutes } from './routes/system-routes';
import { dispatchExtensionRoutes } from './routes/extension-routes';
import { dispatchDshCompatRoutes } from './routes/dsh-compat-routes';
import { dispatchGoalRoutes } from './routes/goal-routes';
// 2026-12-29：消融评测报告只读接口（P2-1 / #1821 报告面）
import { dispatchEvalRoutes } from './routes/evals-routes';
// D1（2026-11-14）：外部事件入站（默认关；未启用 ⇒ 503）
// P3-1（2026-09-29）：A2A 对外发现（ACP 对内 / A2A 对外）—— 默认关闭
import { dispatchA2ARoutes } from './routes/a2a-routes';
// 2026-10-08：AI-VFS 用户可配置挂载面（`ai-vfs-user-mountable.md §8.2`）
import { dispatchVfsMountRoutes } from './routes/vfs-mounts-routes';
// 多租户 P5（2026-10-21）：删除租户（破坏性管理操作，仅 DELETE）
import { dispatchTenantRoutes } from './routes/tenant-routes';

/**
 * 路由调度函数
 * @param req - HTTP 请求
 * @param res - HTTP 响应
 * @param url - 解析后的 URL path
 * @param self - LocalHTTPService 实例（用于调用 this.handleXxx 方法）
 * @param broadcastEvent - 事件广播回调
 * @param handlerCtx - HandlerCtx 实例（用于动态 import 的 handler）
 * @returns true 表示已匹配路由并处理，false 表示未匹配
 */
export async function dispatchRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';

  // ---- 管理面鉴权（读 + 写）：登录态非 admin → 403；无效 token → 401；无 token → 本地回环基线放行 ----
  // 「哪些路径属管理面」下沉到 `adminWriteRoutes#requiresAdminApi`（W26-15，2026-10-26）：
  //   - 前缀改**段边界**匹配 ⇒ `/v1/skills` 不再误伤 `/v1/skillsets`；
  //   - 判定变纯函数 ⇒ 可单测覆盖（此前内联在调度链里，只能靠集成测试）。
  // M1（2026-08-06）：skill 管理写操作并入 admin 权限体系；T25-08 P2：能力授权；多租户 P5：租户删除。
  // P1-1（2026-11-11）：RBAC 快照（`GET /v1/permissions/rbac`）纳入读侧管理面。
  if (requiresAdminApi(method, url)) {
    // 暴露部署（非回环绑定 / headless）：管理面**恒**要求有效 Bearer。
    // 与 `requiresBearerSession` 的差异：后者受 `FEATURE_REQUIRE_BEARER` 灰度开关控制，
    // 而管理面不应因灰度回退重新对远端匿名开放 ⇒ 这里独立 fail-closed（桌面回环不受影响）。
    if (
      isExposedDeployment() &&
      !(await hasValidBearerSession(req)) &&
      !hasValidApiKeyRequest(req)
    ) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: '管理操作需要 admin 权限',
            type: 'authentication_error',
          },
        })
      );
      return true;
    }
    const result = checkAdminRequest(req);
    if (result !== 'ok') {
      res.writeHead(result === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json',
      });
      // `type` 与既有 4xx 词表对齐（OpenAI 风格）：401 ⇒ authentication_error、403 ⇒ permission_error。
      // 此前该分支**没有** `type`，按 `error.type` 分派的消费方会掉进 undefined 分支。
      res.end(
        JSON.stringify({
          error: {
            message: '管理操作需要 admin 权限',
            type:
              result === 'unauthorized'
                ? 'authentication_error'
                : 'permission_error',
          },
        })
      );
      return true;
    }
  }

  if (
    await dispatchChatSessionRoutes(req, res, url, broadcastEvent, handlerCtx)
  )
    return true;
  if (await dispatchPlanFlowRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchToolMediaRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchTaskAgentRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (
    await dispatchMemoryFilesRoutes(req, res, url, broadcastEvent, handlerCtx)
  )
    return true;
  if (await dispatchWorkspaceRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchProjectRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchKnowledgeRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchNotebookRoutes(req, res, url)) return true;
  if (
    await dispatchCostChannelRoutes(req, res, url, broadcastEvent, handlerCtx)
  )
    return true;
  if (
    await dispatchConfigSkillsRoutes(req, res, url, broadcastEvent, handlerCtx)
  )
    return true;
  if (
    await dispatchMonitorCommandRoutes(
      req,
      res,
      url,
      broadcastEvent,
      handlerCtx
    )
  )
    return true;
  if (
    await dispatchMarketplaceMcpRoutes(
      req,
      res,
      url,
      broadcastEvent,
      handlerCtx
    )
  )
    return true;
  if (await dispatchAuthAccessRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchLlamaRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchSystemRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchExtensionRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchDshCompatRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (
    await dispatchTranslationRoutes(req, res, url, broadcastEvent, handlerCtx)
  )
    return true;
  // M-6 接线（2026-09-22）：长程任务目标入口（`/v1/goals`）
  if (await dispatchGoalRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  if (await dispatchEvalRoutes(req, res, url)) return true;
  // D1（2026-11-14）：外部事件入口（`/v1/events/external`；未启用 ⇒ 503）
  if (
    await dispatchExternalEventRoutes({
      req,
      res,
      method,
      url,
      handlerCtx,
      broadcastEvent,
    })
  )
    return true;
  // P3-1（2026-09-29）：A2A 对外发现（`/.well-known/agent-card.json`，默认关闭 ⇒ 未启用时自然 404）
  if (await dispatchA2ARoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  // 2026-10-08：AI-VFS 用户可配置挂载面（`/v1/vfs/mounts`，GET/PUT）
  if (await dispatchVfsMountRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;
  // 多租户 P5（2026-10-21）：`DELETE /v1/tenants/:tenantId`（admin 已在上面统一拦截）
  if (await dispatchTenantRoutes(req, res, url, broadcastEvent, handlerCtx))
    return true;

  return false;
}

/**
 * external-event-routes —— 外部事件入站路由（D1，2026-11-14）
 *
 * `POST /v1/events/external`（精确匹配；不做前缀通配，避免与 SSE `/v1/events` 混淆）
 */

export async function dispatchExternalEventRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { req, res, method, url } = args;
  if (method === 'POST' && url === EXTERNAL_EVENT_PATH) {
    await handleExternalEventInbound(req, res);
    return true;
  }
  return false;
}

/**
 * MIT License
 * Copyright (c) 2026 Liri
 *
 * translation-routes.ts — dispatchTranslationRoutes
 * 翻译领域路由分发（2026-08-26 新增）
 */

/**
 * dispatchTranslationRoutes — 翻译路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchTranslationRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  _broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';

  // POST /v1/translate — 非流式翻译
  if (method === 'POST' && url === '/v1/translate') {
    await handleTranslate(handlerCtx, req, res);
    return true;
  }

  return false;
}

/**
 * MIT License
 * Copyright (c) 2026 Liri
 *
 * 翻译 HTTP Handler（2026-08-26 新增）
 *
 * 端点：
 *   POST /v1/translate — 非流式翻译（前端 translateService.translate）
 *
 * 此前 TranslationService 仅供模型管理内部使用，前端高频区"翻译"调用
 * /v1/translate 404 → 本次补齐 HTTP 层，打通翻译模块与会话系统/前端。
 */

// C1（2026-09-30 D-109，`ai` 域 P3）：改经服务层端口
// ⚠️ **类型位** app 类型（原文由 ai 域提供）已替换为服务层端口类型。
// 此处**故意不写完整导入路径** —— 门禁不剥离注释，写了会让「对」复活（见台账 D-77）

/**
 * POST /v1/translate
 * Body: { text, sourceLang?, targetLang, model? }
 * → 200 { data: TranslateResult }
 */
export async function handleTranslate(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const { text, sourceLang, targetLang, model } = JSON.parse(
      body
    ) as TranslateRequestDto;

    if (!text || !targetLang) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'text 和 targetLang 是必填项',
      });
      return;
    }

    const result = await (
      await getCoreAPI().getAiOpsPort()
    ).translateText({
      text,
      sourceLang: (sourceLang as string) || 'auto',
      targetLang,
      model: model || undefined,
    });

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ data: result }));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 外部事件入站端点（D1，2026-11-14）
 *
 * `POST /v1/events/external`
 * - 头：`X-Liri-Signature: sha256=<hex>`（HMAC-SHA256(secret, rawBody)）
 *       `X-Liri-Event-Id: <幂等键>`（必填）
 *       `X-Liri-Thread-Id: <串行域>`（可选；缺省 = eventId）
 * - 鉴权：**两层** —— 传输层共享密钥/Bearer（`LocalHTTPService` 既有两道门）
 *   + 本端点的 HMAC 签名（`LIRI_EXTERNAL_EVENT_SECRET`，未配置 ⇒ 503 fail-closed）。
 * - 默认关：流水线未启用 ⇒ 受理端口为空 ⇒ 503（`EXTERNAL_EVENTS_DISABLED`）。
 *
 * 状态码映射唯一来源 = `REJECT_STATUS`（service 层），本 handler 不重复判断。
 */

const logger = getLogger('infra:http:external-events');

export const EXTERNAL_EVENT_PATH = '/v1/events/external';

/** 响应体（与 api-spec 对齐：成功只回回执，不回内部 id） */
function writeJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export async function handleExternalEventInbound(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const intake = getExternalEventIntake();
  if (!intake) {
    // 默认关：未启用流水线（或未配置密钥）时端点不承担任何语义
    writeJson(res, 503, {
      error: {
        code: 'EXTERNAL_EVENTS_DISABLED',
        message:
          'external events are disabled (enable autonomy.policy.sources.external)',
      },
    });
    return;
  }

  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value[0];
    return undefined;
  };

  try {
    const rawBody = await readBody(req);
    const result = await intake.handle({
      sourceId: 'external',
      rawBody,
      signature: header('x-liri-signature'),
      eventId: header('x-liri-event-id'),
      threadId: header('x-liri-thread-id'),
    });

    if (!result.ok) {
      const status = REJECT_STATUS[result.reason];
      logger.warn('外部事件被拒绝', {
        reason: result.reason,
        status,
        eventId: header('x-liri-event-id') ?? '',
      });
      writeJson(res, status, {
        error: { code: `EXTERNAL_EVENT_${result.reason}`.toUpperCase() },
      });
      return;
    }

    logger.info('外部事件已受理', {
      eventId: result.eventId,
      threadId: result.threadId ?? result.eventId,
    });
    writeJson(res, 202, { success: true, eventId: result.eventId });
  } catch (err) {
    logger.warn('外部事件受理异常', { error: String(err) });
    writeJson(res, 500, {
      error: { code: 'EXTERNAL_EVENT_INTERNAL_ERROR' },
    });
  }
}
