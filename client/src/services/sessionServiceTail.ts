/**
 * 会话服务尾段方法（P2 切片 4 / issue #1350）
 *
 * 自 sessionService.ts 抽出的批量/元数据/压缩/记忆方法，保持行为逐字不变；
 * 通过 clearMemoryFallback 回调与主模块共享降级状态。
 */
import type {
  ApprovalMode,
  SecurityTier,
  SecurityTierPreset,
  SessionPermissionMode,
  SessionSandboxPermissionLevel,
} from "../types";
import { http as apiHttp } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { createLogger } from "../utils/logger";
import { handleClientError } from "../utils/handleError";
import { getOTelTracing } from "../monitoring/otel";
import i18n from "../i18n";
import { removeSessionFromListCache } from "./sessionService";

const logger = createLogger("sessionService");

export function createSessionServiceTail(clearMemoryFallback: () => void) {
  return {
    /**
     * A′（2026-09-23）：按**显式 id 列表**批删会话（`POST /v1/sessions/batch-delete`）。
     *
     * 前端"清空历史"由此 1 个请求完成，替代 N 个逐条 `DELETE /v1/sessions/:id`
     * —— 会话多时逐条会撞浏览器同源 6 连接上限，表现为"点了清不掉"。
     * 作用域由调用方按 id 判定，后端不做模块推断（消除方案 A 前后端口径不一致）。
     *
     * @param ids 待删除会话 id 列表（后端要求：非空数组、元素 `/^[A-Za-z0-9_-]{1,128}$/`、≤5000）
     * @returns `{ deleted, failed }` 实际删除/失败计数；后端非 ok 时 **抛错**（不静默成功）
     */
    batchDelete: async (
      ids: string[],
    ): Promise<{ deleted: number; failed: number }> => {
      return getOTelTracing().asyncWrap(
        "services:session:batchDelete",
        async () => {
          const res = await apiHttp.post<{
            success?: boolean;
            deleted?: number;
            failed?: number;
          }>(ENDPOINTS.session.batchDelete, { ids });
          if (!res.ok || res.data?.success !== true) {
            const msg = (
              res.data as { error?: { message?: string } } | null | undefined
            )?.error?.message;
            logger.warn("批量删除会话失败", {
              count: ids.length,
              error: res.error,
            });
            throw new Error(msg ?? i18n.t("chat.batchDeleteSessionsFailed"));
          }
          clearMemoryFallback();
          // #2876：批量删除成功同样维护列表降级缓存，避免断网回退已删会话
          for (const id of ids) removeSessionFromListCache(id);
          return {
            deleted: res.data?.deleted ?? 0,
            failed: res.data?.failed ?? 0,
          };
        },
      );
    },

    /**
     * 删除单条消息
     */
    deleteMessage: async (
      sessionId: string,
      messageId: string,
    ): Promise<{ messages: Array<Record<string, unknown>> }> => {
      try {
        const res = await apiHttp.delete<{
          success: boolean;
          messages: Array<Record<string, unknown>>;
        }>(ENDPOINTS.session.messageById(sessionId, messageId));
        if (res.ok && res.data) {
          clearMemoryFallback();
          return { messages: res.data.messages };
        }
      } catch (e) {
        handleClientError(e, {
          module: "services:session",
          action: "deleteMessage",
        });
        throw e;
      }
      throw new Error(i18n.t("chat.deleteMessageFailed"));
    },

    /**
     * 截断消息（回退到指定消息之前）
     */
    truncateMessages: async (
      sessionId: string,
      beforeMessageId: string,
    ): Promise<{
      messages: Array<Record<string, unknown>>;
      remainingRollbacks: number;
      undoResults?: Array<{
        roundId: number;
        success: boolean;
        error?: string;
      }>;
    }> => {
      try {
        const res = await apiHttp.post<{
          success: boolean;
          messages: Array<Record<string, unknown>>;
          remainingRollbacks: number;
          undoResults?: Array<{
            roundId: number;
            success: boolean;
            error?: string;
          }>;
        }>(ENDPOINTS.session.messagesTruncate(sessionId), {
          beforeMessageId,
        });
        if (res.ok && res.data) {
          clearMemoryFallback();
          return {
            messages: res.data.messages,
            remainingRollbacks: res.data.remainingRollbacks,
            undoResults: res.data.undoResults,
          };
        }
      } catch (e) {
        handleClientError(e, {
          module: "services:session",
          action: "truncateMessages",
        });
        throw e;
      }
      throw new Error(i18n.t("chat.truncateMessagesFailed"));
    },

    /**
     * 更新会话元数据（绑定模型、工作空间等）
     * M1-T1.3：后端 PATCH /v1/sessions/{id}/meta 已实现（session-handlers.ts）；
     * 请求失败返回 false（handleClientError 已记录），调用方按需降级
     */
    updateSessionMeta: async (
      sessionId: string,
      meta: {
        modelId?: string;
        providerId?: string;
        workspaceId?: string;
        tasksOverride?: Record<string, string>;
        /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；输入区开关写入，后端 PATCH meta 落库） */
        workMode?: "plan" | "do";
        /** #1618：对当前计划产物请求修订（写入 feedback 并置 revision_requested） */
        planRevisionFeedback?: string;
        /** #1618：明确拒绝当前计划产物（写入 rejectionReason 并置 rejected） */
        planRejectionReason?: string;
        /**
         * B1（2026-11-09）：会话自主度（`demand` = 许愿式）。
         * 未经 UI 暴露（与行为一起在 B2 上线）；缺省（不传）⇒ 不改动会话已有自主度。
         */
        autonomy?: "interactive" | "demand";
        /**
         * P4b（2026-10-16）：会话级**工具能力 profile**（TG-4）能力标签（如 `media` / `coding`）
         * ⇒ 后端把对应工具类别追加进本会话可见白名单。
         * **程序化写入口**（渠道 / 侧车按需注入，对齐 TG-4），非 UI 开关；
         * 用户级可见性控制走设置页（`PUT /v1/settings/tools`）。未传 ⇒ 零行为变更。
         */
        toolProfile?: string[];
        /**
         * PR-3（2026-10-23）：会话级**审批模式**。
         * `auto-local` = 只读 + 会话工作区内的本地写自动执行（后端受 `FEATURE_SESSION_AUTO_LOCAL`
         * 开关约束，默认关）；缺省 `ask`。
         */
        approvalMode?: "ask" | "auto-local";
        /**
         * P1（2026-11-04）：会话级**权限模式**（UI 第三层；9 档，后端 400 校验）。
         * `null` ⇒ 清除会话覆盖、跟随进程默认档。
         */
        permissionMode?: SessionPermissionMode | null;
        /**
         * 2026-12-19：默认安全三档 preset（`workspace` 仅工作区 / `ask` 需确认 / `full` 全开）。
         * 由后端 `resolveSecurityTier` 单一映射到 approval_mode / permission_mode；
         * 与上面两个字段互斥（同时传后端 400）。
         */
        securityTier?: SecurityTier;
        /**
         * P0-1（2026-11-05）：会话工作区**重新定位**（绝对路径；后端校验「已存在目录」）。
         * 用户在工作区失效提示条里选中新目录后写入，下一轮工具 cwd 即跟随。
         * 2026-12-05：`null` = 清除会话覆盖（回落到项目目录 / 兜底目录）。
         */
        workspacePath?: string | null;
        /** 2026-12-26（Phase 24）：崩溃恢复自动续跑策略（resume/ask/off） */
        autoResumeMode?: "resume" | "ask" | "off";
      },
    ): Promise<boolean> => {
      try {
        const body: Record<string, unknown> = {};
        if (meta.modelId !== undefined) body.model = meta.modelId;
        if (meta.providerId !== undefined) body.provider_id = meta.providerId;
        if (meta.workspaceId !== undefined)
          body.workspace_id = meta.workspaceId;
        if (meta.tasksOverride !== undefined)
          body.tasks_override = meta.tasksOverride;
        if (meta.workMode !== undefined) body.work_mode = meta.workMode;
        if (meta.planRevisionFeedback !== undefined)
          body.plan_revision_feedback = meta.planRevisionFeedback;
        if (meta.planRejectionReason !== undefined)
          body.plan_rejection_reason = meta.planRejectionReason;
        // B1（2026-11-09）：自主度（后端白名单校验，非法值 400）
        if (meta.autonomy !== undefined) body.autonomy = meta.autonomy;
        if (meta.toolProfile !== undefined)
          body.tool_profile = meta.toolProfile;
        if (meta.approvalMode !== undefined)
          body.approval_mode = meta.approvalMode;
        // P1（2026-11-04）：权限模式（`null` 是合法值 = 清除会话覆盖，故用 !== undefined 判）
        if (meta.permissionMode !== undefined)
          body.permission_mode = meta.permissionMode;
        // 2026-12-19：三档 preset（后端白名单校验 + 单一映射，非法值 400）
        if (meta.securityTier !== undefined)
          body.security_tier = meta.securityTier;
        // P0-1（2026-11-05）：工作区重新定位（后端校验绝对路径 + 已存在目录）
        if (meta.workspacePath !== undefined)
          body.workspace_path = meta.workspacePath;
        if (meta.autoResumeMode !== undefined)
          body.auto_resume_mode = meta.autoResumeMode;
        const res = await apiHttp.patch(
          ENDPOINTS.session.meta(sessionId),
          body,
        );
        if (res.ok) {
          clearMemoryFallback();
          return true;
        }
      } catch (e) {
        handleClientError(e, {
          module: "services:session",
          action: "updateSessionMeta",
        });
        // 网络错误
      }
      logger.debug("updateSessionMeta 静默降级：PATCH API 不可用", {
        sessionId,
      });
      return false;
    },

    /**
     * 2026-12-20（P0 默认安全 Web UI）：切换会话安全三档 preset。
     *
     * 与 CLI `/permissions tier set` 走同一后端入口（`PATCH /v1/sessions/:id/meta { security_tier }`），
     * 底层字段由后端 `resolveSecurityTier` 单一映射；返回后端回显的 `security_preset`，
     * 前端据此刷新本地会话（不自行复制映射表）。失败/响应缺少合法 preset ⇒ 返回 null（不伪造成功）。
     */
    updateSessionSecurityTier: async (
      sessionId: string,
      tier: SecurityTier,
      options?: { autonomy?: "interactive" | "demand" },
    ): Promise<SecurityTierPreset | null> => {
      try {
        const body: Record<string, unknown> = { security_tier: tier };
        if (options?.autonomy !== undefined) body.autonomy = options.autonomy;
        const res = await apiHttp.patch(
          ENDPOINTS.session.meta(sessionId),
          body,
        );
        if (res.ok) {
          clearMemoryFallback();
          const preset = (res.data as { security_preset?: unknown } | undefined)
            ?.security_preset;
          if (preset && typeof preset === "object") {
            const p = preset as Record<string, unknown>;
            if (
              p.tier === tier &&
              (p.approvalMode === "ask" || p.approvalMode === "auto-local") &&
              typeof p.permissionMode === "string" &&
              (p.permissionLevel === "readonly" ||
                p.permissionLevel === "standard" ||
                p.permissionLevel === "full")
            ) {
              return {
                tier: p.tier as SecurityTier,
                approvalMode: p.approvalMode as ApprovalMode,
                permissionMode: p.permissionMode as SessionPermissionMode,
                sandboxEnabled: p.sandboxEnabled !== false,
                permissionLevel:
                  p.permissionLevel as SessionSandboxPermissionLevel,
              };
            }
          }
          logger.debug(
            "updateSessionSecurityTier 响应缺少有效 security_preset",
            {
              sessionId,
              tier,
            },
          );
          return null;
        }
      } catch (e) {
        handleClientError(e, {
          module: "services:session",
          action: "updateSessionSecurityTier",
        });
      }
      logger.debug("updateSessionSecurityTier 失败：PATCH API 不可用", {
        sessionId,
        tier,
      });
      return null;
    },

    compact: async (sessionId: string): Promise<unknown | null> => {
      try {
        const res = await apiHttp.post(ENDPOINTS.session.compact(sessionId));
        if (res.ok) {
          clearMemoryFallback();
          return res.data;
        }
      } catch (e) {
        handleClientError(e, { module: "services:session", action: "compact" });
        // 网络错误
      }
      logger.debug("compact 静默降级：API 不可用", { sessionId });
      return null;
    },

    // P2-22 同步：后端 prune 为全量修剪（无单会话实现），路由为 POST /v1/sessions/prune
    prune: async (): Promise<unknown | null> => {
      try {
        const res = await apiHttp.post(ENDPOINTS.session.prune);
        if (res.ok) {
          clearMemoryFallback();
          return res.data;
        }
      } catch (e) {
        handleClientError(e, { module: "services:session", action: "prune" });
        // 网络错误
      }
      logger.debug("prune 静默降级：API 不可用");
      return null;
    },

    getMemory: async (
      sessionId: string,
      query?: string,
      topK?: number,
    ): Promise<{ items: unknown[]; sessionId: string } | null> => {
      try {
        const params = new URLSearchParams();
        if (query) params.set("q", query);
        if (topK) params.set("topK", String(topK));
        const qs = params.toString();
        const url = `${ENDPOINTS.session.memory(sessionId)}${qs ? `?${qs}` : ""}`;
        const res = await apiHttp.get<{ items: unknown[]; sessionId: string }>(
          url,
        );
        if (res.ok) {
          clearMemoryFallback();
          return res.data as { items: unknown[]; sessionId: string } | null;
        }
      } catch (e) {
        handleClientError(e, {
          module: "services:session",
          action: "getMemory",
        });
        // 网络错误
      }
      logger.debug("getMemory 静默降级：API 不可用", { sessionId });
      return null;
    },
  };
}
