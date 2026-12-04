/**
 * useProjectInit — 进入项目时的初始化编排（切换 workspace / 首会话创建 / 流式保护）。
 *
 * 从 ProjectsPage 原样抽出（P2-1），行为与依赖关系保持不变：
 * - `inited` 只在 init() 内部「流式检查通过 + 实际切换前」设置；
 * - 首会话创建用模块级在飞集合 + await 后复查，避免 StrictMode 重复建会话；
 * - init() 通过 Promise 链串行化，失败不阻塞后续 init。
 */
import { useCallback, useEffect, useRef } from "react";
import { useRootStore } from "@/stores/root-store";
import { sessionBelongsToProject } from "@/stores/selectors";
import { useChatStore } from "@/stores/chat";
import { chatCoordinator } from "@/stores/chat/chatCoordinator";
import { handleClientError } from "@/utils/handleError";
import { createLogger } from "@/utils/logger";
import type { Workspace } from "@/stores/root-store/types";

const logger = createLogger("hooks:useProjectInit");

/**
 * F-16b（2026-10-28）：正在进行「首会话自动创建」的项目 id 集合。
 *
 * 放在模块层而非组件内：StrictMode 下组件挂载两次、实例各自的 ref 互不可见，
 * 只有模块级集合能跨实例去重（真机实测同一秒写出 2 条 `对话 1`）。
 */
const autoCreateInFlight = new Set<string>();

export interface UseProjectInitParams {
  selectedProjectId: string | null;
  selectedProject: Workspace | undefined;
  isStreaming: boolean;
  /** 订阅会话列表加载态，仅用于触发 effect 重新评估（实际判定读 getState） */
  sessionsLoading: boolean;
}

export function useProjectInit({
  selectedProjectId,
  selectedProject,
  isStreaming,
  sessionsLoading,
}: UseProjectInitParams): void {
  const inited = useRef<string | null>(null);
  const initInFlightRef = useRef<Promise<void> | null>(null);
  const lastProjectIdRef = useRef<string | null>(null);

  const switchWorkspace = useRootStore((s) => s.switchWorkspace);
  const createChatSession = useRootStore((s) => s.createChatSession);
  const switchChatSession = useRootStore((s) => s.switchChatSession);
  const enterModule = useRootStore((s) => s.enterModule);

  const sessionTs = useCallback(
    (s: { updatedAt?: string }): number =>
      s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
    [],
  );

  useEffect(() => {
    // 选中项目变化 ⇒ 允许重新初始化（替代原页面里的多处 inited.current = null）
    if (lastProjectIdRef.current !== selectedProjectId) {
      lastProjectIdRef.current = selectedProjectId;
      inited.current = null;
    }

    if (
      !selectedProjectId ||
      !selectedProject ||
      inited.current === selectedProjectId
    ) {
      // 流式状态变化时，若已初始化则静默跳过；若未选中项目也跳过
      if (
        selectedProjectId &&
        inited.current === selectedProjectId &&
        !isStreaming
      ) {
        logger.info(
          "[ProjectsPage] 流式状态变化，但当前项目已初始化，无需重试",
          {
            projectId: selectedProjectId,
            isStreaming,
          },
        );
      }
      return;
    }
    // 注意：inited.current 不在此处设置，移到 init() 内部
    const wid = selectedProjectId;
    const project = selectedProject;

    async function init() {
      // ===== 0. 会话列表未就绪 ⇒ 不做任何判定（F-16）=====
      // 原实现直接读 `state.sessions`，列表未拉回时恒判 0 ⇒ 静默创建 `对话 1` 空壳。
      // 这里不设 `inited`，待 isLoading 翻转后由 effect 重新进入。
      if (useRootStore.getState().isLoading) {
        logger.debug("[ProjectsPage] 会话列表加载中，跳过项目初始化判定", {
          projectId: wid,
        });
        return;
      }

      // ===== 1. 读取状态（无副作用）=====
      // F-16：判定口径与**展示**同源 —— `chatSessions` + `sessionBelongsToProject`
      // （原实现读 Hub `sessions` Map 且严格比较 `workspaceId`，两套口径会打架；
      //  F-22：2026-10-29 复核发现此处仍只看 `workspaceId` ⇒ 对「只绑 projectId」的
      //  已有会话项目又建空壳，故与展示收敛到同一谓词）
      const state = useRootStore.getState();
      const projSessions = state.chatSessions
        .filter((s) => sessionBelongsToProject(s, wid))
        .sort((a, b) => sessionTs(b) - sessionTs(a));
      const currentId = state.currentSessionId;

      logger.info("[ProjectsPage] init 开始", {
        projectId: wid,
        currentSessionId: currentId,
        projectSessionCount: projSessions.length,
        initedBefore: inited.current,
        isStreaming, // 订阅值（触发本次 useEffect 的原因之一）
      });

      // ===== 2. 无会话场景：创建首个会话（流式也允许，创建不中断现有流）=====
      if (projSessions.length === 0) {
        inited.current = wid;
        // F-16b：幂等 —— 同一项目同一时刻只允许一个「首会话」创建在飞。
        if (autoCreateInFlight.has(wid)) {
          logger.debug("[ProjectsPage] 首会话创建在飞，跳过重复创建", {
            projectId: wid,
          });
          return;
        }
        autoCreateInFlight.add(wid);
        try {
          logger.info("[ProjectsPage] 项目无会话，创建首个会话", {
            projectId: wid,
          });
          // P0-4: 项目会话必须关联 projectId（createChatSession 从 moduleContext 读取）
          enterModule({
            moduleType: "project",
            projectId: wid,
            projectName: project.name,
          });
          await switchWorkspace(wid);
          const afterSwitch = useRootStore
            .getState()
            .chatSessions.filter((s) => sessionBelongsToProject(s, wid));
          if (afterSwitch.length === 0) {
            await createChatSession("对话 1");
            logger.info("[ProjectsPage] 首个会话创建完成", {
              projectId: wid,
            });
          } else {
            logger.info("[ProjectsPage] 等待期间已存在会话，跳过创建", {
              projectId: wid,
              sessionId: afterSwitch[0].id,
            });
          }
        } finally {
          autoCreateInFlight.delete(wid);
        }
        return;
      }

      // ===== 3. 已有会话：决定目标会话 =====
      const targetId =
        projSessions.find((s) => s.id === currentId)?.id ?? projSessions[0].id;

      if (currentId === targetId) {
        // 当前会话已属于本项目，无需切换会话
        inited.current = wid;
        logger.info("[ProjectsPage] 当前会话已属于本项目，无需切换", {
          projectId: wid,
          sessionId: currentId,
        });
        // 仍需同步 moduleContext 和 workspace（无副作用风险）
        enterModule({
          moduleType: "project",
          projectId: wid,
          projectName: project.name,
        });
        await switchWorkspace(wid);
        return;
      }

      // ===== 4. 流式检查（关键：在 enterModule/switchWorkspace 之前）=====
      // 流式响应中跳过自动切换：避免中断正在进行 AI 回复的会话流。
      const realtimeStreaming = useChatStore.getState().isStreaming;
      if (realtimeStreaming) {
        logger.warn(
          "[ProjectsPage] 当前有流式请求进行中，跳过自动切换（无副作用，流结束后自动重试）",
          {
            projectId: wid,
            currentSessionId: currentId,
            targetSessionId: targetId,
            initedRemains: inited.current,
            streamingSource: "realtime getState",
          },
        );
        return;
      }

      // ===== 5. 流式已结束，执行完整切换 =====
      inited.current = wid;
      logger.info("[ProjectsPage] 流式已结束，执行自动切换", {
        projectId: wid,
        fromSessionId: currentId,
        toSessionId: targetId,
        triggerReason: isStreaming ? "订阅值仍为 true（异常）" : "流式已结束",
      });
      // P0-4: 项目会话必须关联 projectId
      enterModule({
        moduleType: "project",
        projectId: wid,
        projectName: project.name,
      });
      await switchWorkspace(wid);
      // 先清空消息，避免项目页短暂显示对话模块残留的会话内容
      await chatCoordinator.clearMessages();
      await switchChatSession(targetId);
      logger.info("[ProjectsPage] 自动切换完成", {
        projectId: wid,
        sessionId: targetId,
      });
    }

    // ===== 串行化：等待上一次 init 完成再执行本次 =====
    const prev = initInFlightRef.current;
    const current = (prev ?? Promise.resolve()).then(() => init());
    // 链不断：失败的 init 不阻塞后续 init
    initInFlightRef.current = current.catch(() => {});
    current.catch((e) =>
      handleClientError(e, {
        module: "projects:page",
        action: "initProject",
      }),
    );
  }, [
    selectedProjectId,
    selectedProject,
    switchWorkspace,
    switchChatSession,
    createChatSession,
    enterModule,
    isStreaming,
    sessionsLoading,
    sessionTs,
  ]);
}
