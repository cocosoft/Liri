/**
 * 会话元数据/压缩/记忆 HTTP 处理器（P2 切片 57 / issue #1812 自 session-handlers.ts 抽出）
 */
import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { isWorkMode } from '@openliri/infra/utils/contracts/workMode';
import { isKnownToolProfileTag } from '@openliri/infra/utils/contracts/toolProfileTags';
import type { SessionWorkspaceInfo } from '@modules/runtime/api/CoreAPI';
import {
  tryParseJson,
  sendBadRequest,
  sendInternalError,
  sendNotFound,
  rejectIfSessionUnavailable,
  validateWorkspacePathInput,
} from './session-handlers-utils';
import { updateWorkspaceSessionLedger } from './session-handlers-utils';
import { AppError, LOCAL_SERVICE_HOST } from '@openliri/kernel';
import {
  AUTONOMY_PERMISSION_CONFLICT,
  PERMISSION_MODES,
  SECURITY_TIERS,
  isSecurityTier,
  resolveSecurityTier,
  type PermissionMode,
} from '@openliri/infra/permission';

type PlanReviewParseResult =
  | { ok: true; feedback?: string; rejection?: string }
  | { ok: false; message: string };

export function parsePlanReviewFields(
  data: Record<string, unknown>
): PlanReviewParseResult {
  let feedback: string | undefined;
  if (data.plan_revision_feedback !== undefined) {
    if (typeof data.plan_revision_feedback !== 'string') {
      return { ok: false, message: 'plan_revision_feedback must be a string' };
    }
    const trimmed = data.plan_revision_feedback.trim();
    if (trimmed.length === 0 || trimmed.length > 4000) {
      return {
        ok: false,
        message: 'plan_revision_feedback must be 1-4000 characters',
      };
    }
    if (data.work_mode === 'do') {
      return {
        ok: false,
        message:
          'plan_revision_feedback cannot be combined with work_mode "do"',
      };
    }
    feedback = trimmed;
  }
  let rejection: string | undefined;
  if (data.plan_rejection_reason !== undefined) {
    if (typeof data.plan_rejection_reason !== 'string') {
      return { ok: false, message: 'plan_rejection_reason must be a string' };
    }
    const trimmed = data.plan_rejection_reason.trim();
    if (trimmed.length > 4000) {
      return {
        ok: false,
        message: 'plan_rejection_reason must be at most 4000 characters',
      };
    }
    if (data.work_mode === 'do') {
      return {
        ok: false,
        message: 'plan_rejection_reason cannot be combined with work_mode "do"',
      };
    }
    rejection = trimmed;
  }
  // issue #2367：修订反馈与拒绝原因互斥，禁止同时传入
  if (feedback !== undefined && rejection !== undefined) {
    return {
      ok: false,
      message:
        'plan_revision_feedback cannot be combined with plan_rejection_reason',
    };
  }
  return { ok: true, feedback, rejection };
}
export async function handleUpdateSessionMeta(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    const coreAPI = getCoreAPI();
    // SESS-13：不存在 / 跨身份会话返回 404（此前静默 200 且无任何写入）
    if (await rejectIfSessionUnavailable(coreAPI, sessionId, res)) return;

    // M1-T1.3（2026-08-31）：pinned 严格 boolean 校验（防字符串 "false" 误置真）
    if (data.pinned !== undefined && typeof data.pinned !== 'boolean') {
      sendBadRequest(res, 'pinned must be a boolean');
      return;
    }
    let autoResumeMode: 'resume' | 'ask' | 'off' | undefined;
    if (data.auto_resume_mode !== undefined) {
      if (
        data.auto_resume_mode !== 'resume' &&
        data.auto_resume_mode !== 'ask' &&
        data.auto_resume_mode !== 'off'
      ) {
        sendBadRequest(
          res,
          'auto_resume_mode must be "resume" | "ask" | "off"'
        );
        return;
      }
      autoResumeMode = data.auto_resume_mode;
    }
    let expectedMetadataRevision: number | undefined;
    if (data.expectedMetadataRevision !== undefined) {
      if (
        typeof data.expectedMetadataRevision !== 'number' ||
        !Number.isInteger(data.expectedMetadataRevision) ||
        data.expectedMetadataRevision < 0
      ) {
        sendBadRequest(
          res,
          'expectedMetadataRevision must be a non-negative integer'
        );
        return;
      }
      expectedMetadataRevision = data.expectedMetadataRevision;
    }
    // 2026-12-25：session 分区标签校验（string 最长 40；null/空字符串清除）
    let sectionValue: string | null | undefined;
    if (data.section !== undefined) {
      if (data.section === null) {
        sectionValue = null;
      } else if (typeof data.section === 'string') {
        const trimmed = data.section.trim();
        if (trimmed.length > 40) {
          sendBadRequest(res, 'section must be at most 40 characters');
          return;
        }
        sectionValue = trimmed.length > 0 ? trimmed : null;
      } else {
        sendBadRequest(res, 'section must be a string or null');
        return;
      }
    }

    // 2026-10-04：plan/do 工作模式切换（输入区开关）——边界校验 fail loud，与
    // chat-handlers 的 work_mode 校验同一套语义（非法值 → 400，不静默忽略）。
    // 2026-11-24：取值契约在 infra（`utils/workMode`）⇒ 静态引用，不再动态导入 app。
    if (data.work_mode !== undefined && !isWorkMode(data.work_mode)) {
      sendBadRequest(res, 'work_mode must be "plan" | "do"');
      return;
    }

    // P4b（2026-10-16）：tool_profile 边界校验 —— 必须是字符串数组，且每个标签**已登记**
    // （`isKnownToolProfileTag` 的单一事实源 = infra `utils/toolProfileTags` 的标签表；app 侧映射表
    // 以 `Record<ToolProfileTag, …>` 声明 ⇒ 两侧不一致会编译期报错）。
    // 同 work_mode 口径：非法值 → 400，**不静默忽略** —— 静默忽略正是本项要修的根因：
    // 此前本 handler 的字段白名单里没有 toolProfile ⇒ 传了也被丢掉、且无任何提示，
    // 于是 `session.metadata.toolProfile` 成了「只有读方、没有写方」的休眠入口（TG-4 不可用）。
    // 2026-11-24：标签表在 infra（`utils/toolProfileTags`）⇒ 静态引用（同 work_mode）。
    if (data.tool_profile !== undefined) {
      if (
        !Array.isArray(data.tool_profile) ||
        data.tool_profile.some((t: unknown) => typeof t !== 'string')
      ) {
        sendBadRequest(res, 'tool_profile must be an array of strings');
        return;
      }
      const unknown = (data.tool_profile as string[]).filter(
        (t) => !isKnownToolProfileTag(t)
      );
      if (unknown.length > 0) {
        sendBadRequest(
          res,
          `unknown tool_profile tag(s): ${unknown.join(', ')}`
        );
        return;
      }
    }

    // PR-3（2026-10-23）：会话级审批模式 —— 只接受白名单值（非法值 400，不静默忽略）
    if (
      data.approval_mode !== undefined &&
      data.approval_mode !== 'ask' &&
      data.approval_mode !== 'auto-local'
    ) {
      sendBadRequest(res, 'approval_mode must be "ask" | "auto-local"');
      return;
    }

    // P1（2026-11-04）：会话级**权限模式**（UI 第三层）—— 只接受 9 档白名单，
    // 或 `null`（= 清除会话覆盖、跟随进程默认档）。非法值 400，不静默忽略。
    const rawPermissionMode = data.permission_mode;
    if (
      rawPermissionMode !== undefined &&
      rawPermissionMode !== null &&
      (typeof rawPermissionMode !== 'string' ||
        !(PERMISSION_MODES as readonly string[]).includes(rawPermissionMode))
    ) {
      sendBadRequest(
        res,
        `permission_mode must be one of: ${PERMISSION_MODES.join(', ')} (or null)`
      );
      return;
    }

    // 2026-12-19：默认安全三档 preset（仅工作区 / 需确认 / 全开）—— 只接受白名单值；
    // 底层字段由 `resolveSecurityTier` 单一映射，调用方不得再同时传 approval_mode /
    // permission_mode（两种写入口并存会静默覆盖，按 400 拒绝）。
    const rawSecurityTier = data.security_tier;
    if (rawSecurityTier !== undefined && !isSecurityTier(rawSecurityTier)) {
      sendBadRequest(
        res,
        `security_tier must be one of: ${SECURITY_TIERS.join(', ')}`
      );
      return;
    }
    if (
      rawSecurityTier !== undefined &&
      (data.approval_mode !== undefined || rawPermissionMode !== undefined)
    ) {
      sendBadRequest(
        res,
        'security_tier cannot be combined with approval_mode or permission_mode'
      );
      return;
    }
    const tierPreset =
      rawSecurityTier !== undefined
        ? resolveSecurityTier(rawSecurityTier)
        : undefined;

    // B1（2026-11-09）：会话自主度 —— 只接受白名单值（非法值 400，不静默忽略）
    if (
      data.autonomy !== undefined &&
      data.autonomy !== 'interactive' &&
      data.autonomy !== 'demand'
    ) {
      sendBadRequest(res, 'autonomy must be "interactive" | "demand"');
      return;
    }

    const planReview = parsePlanReviewFields(data);
    if (!planReview.ok) {
      sendBadRequest(res, planReview.message);
      return;
    }
    const planRevisionFeedback = planReview.feedback;
    const planRejectionReason = planReview.rejection;

    // issue #2181：严格校验 model/workspace_id/provider_id/tasks_override 类型
    for (const key of ['model', 'workspace_id', 'provider_id'] as const) {
      const value = data[key];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        sendBadRequest(res, `${key} must be a string`);
        return;
      }
    }
    if (data.tasks_override !== undefined && data.tasks_override !== null) {
      const override = data.tasks_override;
      if (
        typeof override !== 'object' ||
        Array.isArray(override) ||
        Object.values(override as Record<string, unknown>).some(
          (value) => value !== null && typeof value !== 'string'
        )
      ) {
        sendBadRequest(
          res,
          'tasks_override must be an object with string values'
        );
        return;
      }
    }

    // P0-1（2026-11-05）：会话工作区**重新定位**（工作区被删后的一键恢复入口）。
    // 边界校验 fail loud（同 work_mode / tool_profile 口径）：只接受绝对路径 + 已存在目录。
    // 2026-12-05：`null` = 清除会话覆盖（回落到项目目录 / 裸会话兜底），属合法入参。
    let workspaceChange: { path: string | null } | null = null;
    if (data.workspace_path !== undefined) {
      if (data.workspace_path === null) {
        workspaceChange = { path: null };
      } else {
        const checked = validateWorkspacePathInput(data.workspace_path);
        if (!checked.ok) {
          sendBadRequest(res, checked.error);
          return;
        }
        workspaceChange = { path: checked.path };
      }
    }

    // 2026-12-05：目录变更走专用端口（流式中 / 严格边界会话 = 409；并落审计事件）。
    // 先处理它：被拒绝时直接返回，不再写其它字段。
    const hasNonWorkspaceMeta =
      data.model !== undefined ||
      data.workspace_id !== undefined ||
      data.provider_id !== undefined ||
      data.tasks_override !== undefined ||
      data.pinned !== undefined ||
      data.work_mode !== undefined ||
      planRevisionFeedback !== undefined ||
      planRejectionReason !== undefined ||
      data.autonomy !== undefined ||
      data.tool_profile !== undefined ||
      sectionValue !== undefined ||
      autoResumeMode !== undefined ||
      data.approval_mode !== undefined ||
      rawPermissionMode !== undefined ||
      data.security_tier !== undefined;

    let workspace: SessionWorkspaceInfo | undefined;
    if (workspaceChange) {
      // 2026-12-27 Issue #1062：透传 optimistic revision 并暂抑制广播，
      // 由本 handler 在所有字段写入完成后单点广播（避免 revision 双增/重复事件）。
      const result = await coreAPI.updateSessionWorkspace(
        sessionId,
        workspaceChange.path,
        {
          suppressMetaBroadcast: true,
          ...(expectedMetadataRevision !== undefined
            ? { expectedMetadataRevision }
            : {}),
        }
      );
      if (!result.ok) {
        if (result.reason === 'not_found') {
          sendNotFound(res, 'Session not found');
          return;
        }
        if (result.reason === 'invalid_path') {
          sendBadRequest(res, '工作目录不存在或不是目录');
          return;
        }
        if (result.reason === 'event_write_failed') {
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
          });
          res.end(
            JSON.stringify({
              error: {
                message: '工作目录变更审计写入失败，未修改目录',
                type: 'internal_error',
                code: 'WORKSPACE_EVENT_WRITE_FAILED',
              },
            })
          );
          return;
        }
        const message =
          result.reason === 'turn_in_progress'
            ? '会话正在输出中，结束后才能修改工作目录'
            : '该会话的工作目录由任务隔离区管理，不允许修改';
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message,
              type: 'conflict',
              code:
                result.reason === 'turn_in_progress'
                  ? 'SESSION_STREAMING'
                  : 'WORKSPACE_STRICT',
            },
          })
        );
        return;
      }
      workspace = result.workspace;
    }

    const nextExpectedRevision =
      workspaceChange && expectedMetadataRevision !== undefined
        ? expectedMetadataRevision + 1
        : expectedMetadataRevision;
    // 2026-12-27 Issue #1062：仅 workspace_path 时不再执行空 updateSessionMeta
    //（此前会二次提升 revision、落盘并导致 expectedMetadataRevision 误冲突）。
    // Issue #1716：无实际字段且无 expected 校验需求时不调用 updateSessionMeta；
    // 仅 expectedMetadataRevision 时仍调用以保留 409 冲突校验。
    if (
      hasNonWorkspaceMeta ||
      (!workspaceChange && expectedMetadataRevision !== undefined)
    ) {
      try {
        await coreAPI.updateSessionMeta(sessionId, {
          model: data.model as string | undefined,
          workspaceId: data.workspace_id as string | undefined,
          providerId: data.provider_id as string | undefined,
          tasksOverride: data.tasks_override as
            | Record<string, string>
            | undefined,
          pinned: data.pinned as boolean | undefined,
          workMode: data.work_mode as 'plan' | 'do' | undefined,
          ...(planRevisionFeedback !== undefined
            ? { planRevisionFeedback }
            : {}),
          ...(planRejectionReason !== undefined ? { planRejectionReason } : {}),
          autonomy: data.autonomy as 'interactive' | 'demand' | undefined,
          toolProfile: data.tool_profile as string[] | undefined,
          ...(sectionValue !== undefined ? { section: sectionValue } : {}),
          ...(nextExpectedRevision !== undefined
            ? { expectedMetadataRevision: nextExpectedRevision }
            : {}),
          ...(autoResumeMode !== undefined ? { autoResumeMode } : {}),
          approvalMode: tierPreset
            ? tierPreset.approvalMode
            : (data.approval_mode as 'ask' | 'auto-local' | undefined),
          permissionMode: tierPreset
            ? tierPreset.permissionMode
            : rawPermissionMode === null
              ? null
              : (rawPermissionMode as PermissionMode | undefined),
          // 2026-12-19（P0 默认安全）：会话级沙箱权限位随三档 preset 落库（缺省跟随全局配置）
          ...(tierPreset
            ? { sandboxPermissionLevel: tierPreset.permissionLevel }
            : {}),
        });
      } catch (err) {
        // workspace 变更已生效但后续字段写入失败（如冲突）⇒ 仍广播已生效的工作目录变更
        if (workspaceChange) {
          ctx.broadcastEvent('session:meta_updated', {
            id: sessionId,
            workspace_path: workspaceChange.path,
          });
          // issue #2415：明确返回部分成功结果，避免客户端误以为目录也未修改
          const errCode =
            (err as { code?: string } | null)?.code ??
            'SESSION_META_PARTIAL_FAILED';
          const message = err instanceof Error ? err.message : String(err);
          const extra =
            err && typeof err === 'object'
              ? (err as { expectedRevision?: number; currentRevision?: number })
              : {};
          const status = errCode === 'SESSION_METADATA_CONFLICT' ? 409 : 500;
          res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
          });
          res.end(
            JSON.stringify({
              error: {
                code: errCode,
                message,
                ...(extra.expectedRevision !== undefined
                  ? { expectedRevision: extra.expectedRevision }
                  : {}),
                ...(extra.currentRevision !== undefined
                  ? { currentRevision: extra.currentRevision }
                  : {}),
              },
              partial: true,
              workspaceUpdated: true,
              ...(workspace ? { workspace } : { path: workspaceChange.path }),
            })
          );
          return;
        }
        throw err;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        ...(workspace ? { workspace } : {}),
        ...(tierPreset ? { security_preset: tierPreset } : {}),
      })
    );
    if (hasNonWorkspaceMeta || workspaceChange) {
      ctx.broadcastEvent('session:meta_updated', { id: sessionId, ...data });
    }
  } catch (err) {
    // 2026-11-11：`autonomy` × `permission_mode` 互斥（许愿式 × 逐次询问档）
    // 是**调用方组合错误**，按 400 回传（带可执行的修复指引），不能伪装成 500。
    if (err instanceof AppError && err.code === AUTONOMY_PERMISSION_CONFLICT) {
      sendBadRequest(res, err.message);
      return;
    }
    if (
      err instanceof Error &&
      (err as { code?: string }).code === 'SESSION_METADATA_CONFLICT'
    ) {
      const conflict = err as Error & {
        expectedRevision?: number;
        currentRevision?: number;
      };
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: {
            code: 'SESSION_METADATA_CONFLICT',
            message: conflict.message,
            expectedRevision: conflict.expectedRevision,
            currentRevision: conflict.currentRevision,
          },
        })
      );
      return;
    }
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理触发会话压缩请求
 * POST /v1/sessions/:id/compact
 *
 * 2026-12-04：如实返回压缩结果 —— 只有真正应用（事件 + 投影已提交）才 `success:true`
 * 并广播 `session:compacted`；未达阈值 / 并发冲突 / 提交失败一律 `success:false`。
 */
export async function handleCompactSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const existing = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!existing) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Session not found' } }));
      return;
    }
    // #2435：活跃流式轮次禁止手动压缩，避免并发改写 messages/投影
    if (coreAPI.chatManager?.isSessionStreaming?.(sessionId) === true) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'SESSION_STREAMING',
            message: '会话正在流式输出，请等待当前轮次结束后再压缩',
          },
        })
      );
      return;
    }
    const { applied, reason } = (await coreAPI.compactSession(sessionId)) as {
      applied: boolean;
      reason?: string;
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: applied, applied, reason }));
    if (applied) {
      ctx.broadcastEvent('session:compacted', { id: sessionId });
    }
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/** POST /v1/sessions/prune（全量修剪） */
export async function handlePruneSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    // 2026-12-28 Issue #1755：prune 后同步 detach 被删除会话的项目台账
    const metadataById = new Map<string, Record<string, unknown> | undefined>();
    try {
      const listed = (await coreAPI.listSessions()) as unknown as Array<{
        id?: unknown;
        metadata?: unknown;
      }>;
      for (const item of listed) {
        if (typeof item.id === 'string') {
          metadataById.set(
            item.id,
            item.metadata as Record<string, unknown> | undefined
          );
        }
      }
    } catch (err) {
      await handleError(err, {
        module: 'infra:http',
        action: 'session_prune_ledger_targets',
      });
    }
    const result = await coreAPI.pruneSessions();
    if (!result) {
      sendApiError(res, {
        status: 501,
        code: 'not_implemented',
        message: 'Session pruner is not configured',
      });
      return;
    }
    const deletedIds = (result as { deletedIds?: unknown }).deletedIds;
    if (Array.isArray(deletedIds)) {
      for (const id of deletedIds) {
        if (typeof id !== 'string') continue;
        const metadata = metadataById.get(id);
        if (metadata) {
          await updateWorkspaceSessionLedger(id, metadata, 'detach');
        }
        // #2454：修剪删除会话后清理持久投影缓存
        await (
          await import('./session-log-projection-cache')
        ).clearSessionProjectionCache(id);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, result }));
    ctx.broadcastEvent('session:pruned', {});
    // 2026-12-28 Issue #1791：手动 prune 对每个已删会话广播 deleted，清理已打开标签
    if (Array.isArray(deletedIds)) {
      for (const id of deletedIds) {
        if (typeof id === 'string') {
          ctx.broadcastEvent('session:deleted', { id });
        }
      }
    }
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理获取会话记忆请求
 * GET /v1/sessions/:id/memory
 */
export async function handleGetSessionMemory(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    // TB-14（2026-09-24）：会话已被外部进程软删除 ⇒ 404（与详情接口同口径，
    // 否则会返回 200 空记忆，掩盖"会话已不存在"）
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { getSessionMemoryManager } =
      await import('@modules/session/bootstrap/SessionSystemBootstrap');
    const mm = getSessionMemoryManager();
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const query = url.searchParams.get('q') || undefined;
    const topK = parseInt(url.searchParams.get('topK') || '5', 10);

    let items;
    if (query) {
      items = await mm.searchMemory(sessionId, query, topK);
    } else {
      const memory = mm.loadMemory(sessionId);
      items = memory.items;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ items, sessionId }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * M1 事件溯源：处理获取会话事件流请求
 * GET /v1/sessions/:id/events?fromSeq=X&toSeq=Y&types=a,b&limit=N
 *
 * 查询参数：
 *   - fromSeq: 起始 seq（包含），默认 1
 *   - toSeq: 结束 seq（包含），默认 Infinity
 *   - types: 逗号分隔的事件类型白名单
 *   - limit: 最大返回数，默认 1000，上限 10000
 *   - recent: 1/true 时且未传 fromSeq → 尾部优先（最后 limit 条），日志/轨迹面板显示最近事件
 *
 * 响应：
 *   200: { events: LiriEvent[], tailSeq: number, hasMore: boolean }
 *   400: 参数错误
 *   500: 服务器错误
 *
 * 首次访问时若 events.jsonl 不存在但 messages.jsonl 存在，自动触发迁移。
 */
