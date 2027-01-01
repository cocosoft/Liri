/**
 * sessionSlice 纯辅助函数（P1-16 拆分控行）：模块类型/项目归属换算与 Hub 记录构建。
 */
import type { SessionRecord } from "./types";
import type { Session } from "@/types";
import { chatCoordinator } from "@/stores/chat/chatCoordinator";
import {
  isModuleScopeWorkspaceId,
  isProjectWorkspace,
  type ModuleType,
} from "./moduleContextSlice";

/**
 * F5（SESS-25，2026-12-20）：切换/删除后统一写入「消息区 + 分页游标」。
 * 原实现只 loadMessages 不重置 hasOlder/oldestSeq ⇒ 下一页可能用旧会话游标请求。
 */
export async function applyLoadedConversation(
  sessionId: string,
  loaded: {
    messages: Array<{
      firstEventSeq?: number;
      lastEventSeq?: number;
    }>;
    hasMore?: boolean;
    nextCursor?: string;
    projectionRevision?: string;
  },
): Promise<void> {
  await chatCoordinator.loadMessages(loaded.messages as never, sessionId);
  const { useChatStore } = await import("@/stores/chat");
  const hasOlder = loaded.hasMore === true;
  useChatStore.getState().setHasOlder(hasOlder);
  useChatStore
    .getState()
    .setOldestSeq(
      hasOlder
        ? (loaded.messages[0]?.firstEventSeq ??
            loaded.messages[0]?.lastEventSeq ??
            null)
        : null,
    );
  // #2916：保留后端分页游标/投影版本，避免切换加载后丢失下一页锚点
  useChatStore
    .getState()
    .setHistoryPaging(
      loaded.nextCursor ?? null,
      loaded.projectionRevision ?? null,
    );
  void sessionId;
}

/** F5（SESS-25）：清空消息区并复位分页游标 */
export async function clearConversationState(): Promise<void> {
  await chatCoordinator.clearMessages().catch(() => {});
  const { useChatStore } = await import("@/stores/chat");
  useChatStore.getState().setHasOlder(false);
  useChatStore.getState().setOldestSeq(null);
  useChatStore.getState().setHistoryPaging(null, null);
}

export function resolveSessionModuleType(
  md: Record<string, unknown> | undefined,
  existing: SessionRecord | undefined,
  workspaceId: string,
): ModuleType {
  const mt = md?.moduleType;
  if (typeof mt === "string") return mt as ModuleType;
  if (workspaceId && isProjectWorkspace(workspaceId)) return "project";
  return (existing?.moduleType ?? "chat") as ModuleType;
}

export function resolveSessionProjectId(
  md: Record<string, unknown> | undefined,
  existing: SessionRecord | undefined,
  workspaceId: string,
): string | undefined {
  const pid = md?.projectId;
  if (typeof pid === "string" && pid) return pid;
  if (
    workspaceId &&
    isProjectWorkspace(workspaceId) &&
    !isModuleScopeWorkspaceId(workspaceId)
  ) {
    return workspaceId;
  }
  return existing?.projectId;
}

export function buildHubSyncRecords(
  sessions: Session[],
  existingRecords: Record<string, SessionRecord>,
): Record<string, SessionRecord> {
  const hubSync: Record<string, SessionRecord> = {};
  for (const s of sessions) {
    const existing = existingRecords[s.id];
    const md = s.metadata as Record<string, unknown> | undefined;
    const workspaceId = s.workspaceId ?? "";
    hubSync[s.id] = {
      id: s.id,
      moduleType: resolveSessionModuleType(md, existing, workspaceId),
      projectId: resolveSessionProjectId(md, existing, workspaceId),
      workspaceId,
      title: s.title,
      createdAt: new Date(s.createdAt).getTime(),
      updatedAt: new Date(s.updatedAt).getTime(),
      context: {
        moduleType: "chat" as const,
        modelId: s.modelId,
        agentId: s.agentId,
      },
    };
  }
  return hubSync;
}
