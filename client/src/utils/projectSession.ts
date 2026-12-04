/**
 * 项目会话保障（P0-2）：`useProjectInit` 与项目页启动编排共用。
 *
 * 收敛原 `useProjectInit` 内联的建会话逻辑（F-16/F-16b）：
 * - 同一项目同一时刻只允许一个“首会话创建”在飞；
 * - 切换会话前清空消息，避免短暂显示上一会话内容；
 * - 创建完成后返回真实会话 id，失败返回 null（由调用方展示错误）。
 */
import { chatCoordinator } from "@/stores/chat/chatCoordinator";
import { useRootStore } from "@/stores/root-store";
import { sessionBelongsToProject } from "@/stores/selectors";
import { createLogger } from "@/utils/logger";

const logger = createLogger("utils:projectSession");

/** 项目 id → 正在创建首会话的 Promise（模块级，跨组件实例去重） */
const creatingSessions = new Map<string, Promise<string | null>>();

function latestProjectSessionId(projectId: string): string | null {
  const sessions = useRootStore
    .getState()
    .chatSessions.filter((session) =>
      sessionBelongsToProject(session, projectId),
    )
    .sort(
      (a, b) =>
        (Date.parse(b.updatedAt ?? "") || 0) -
          (Date.parse(a.updatedAt ?? "") || 0) ||
        a.id.localeCompare(b.id),
    );
  return sessions[0]?.id ?? null;
}

async function createFirstSession(
  projectId: string,
  projectName: string,
): Promise<string | null> {
  const root = useRootStore.getState();
  root.enterModule({ moduleType: "project", projectId, projectName });
  await root.switchWorkspace(projectId);

  const existing = latestProjectSessionId(projectId);
  if (existing) return existing;

  await useRootStore.getState().createChatSession("对话 1");
  return (
    latestProjectSessionId(projectId) ??
    useRootStore.getState().currentSessionId ??
    null
  );
}

/**
 * 确保项目有可用会话并切换到目标会话。
 *
 * - 传 `targetSessionId` ⇒ 切换到该会话（编排在别的会话时使用）；
 * - 不传 ⇒ 优先复用项目已有会话，没有则创建首个会话。
 */
export async function ensureProjectSession(params: {
  projectId: string;
  projectName: string;
  targetSessionId?: string;
}): Promise<string | null> {
  const { projectId, projectName, targetSessionId } = params;

  if (targetSessionId) {
    const root = useRootStore.getState();
    root.enterModule({ moduleType: "project", projectId, projectName });
    await root.switchWorkspace(projectId);
    if (useRootStore.getState().currentSessionId !== targetSessionId) {
      await chatCoordinator.clearMessages();
      await useRootStore.getState().switchChatSession(targetSessionId);
    }
    return useRootStore.getState().currentSessionId === targetSessionId
      ? targetSessionId
      : null;
  }

  const inFlight = creatingSessions.get(projectId);
  if (inFlight) return inFlight;

  const task = createFirstSession(projectId, projectName)
    .catch((e) => {
      logger.warn("项目会话创建失败", {
        projectId,
        error: String(e),
      });
      return null;
    })
    .finally(() => {
      creatingSessions.delete(projectId);
    });
  creatingSessions.set(projectId, task);
  return task;
}
