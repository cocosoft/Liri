/**
 * ProjectsPage — 项目中心页（/projects）
 *
 * 参考 Microsoft Copilot Projects 页面布局：三栏结构
 *  ┌───────────┬─────────────────────────────────────┬───────────────────┐
 *  │ 左栏       │ 中栏                               │ 右栏 Creations    │
 *  │ 项目列表   │ 顶部标题 + 欢迎大标题 + 聊天区       │ Sources/Creations │
 *  │           │                                     │ 生成操作按钮      │
 *  └───────────┴─────────────────────────────────────┴───────────────────┘
 */
import { useMemo, useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useRootStore } from "@/stores/root-store";
import { useToastStore } from "@/stores/toastStore";
import { WORKSPACE_STATUS_ARCHIVED } from "@/stores/root-store/types";
import { useChatStore } from "@/stores/chat";
import { chatCoordinator } from "@/stores/chat/chatCoordinator";
import { useSessionControlStore } from "@/stores/sessionControlStore";
import { ProjectArchiveGuardDialog } from "@/components/projects/ProjectArchiveGuardDialog";
import { findActiveSessionIdsForProject } from "@/utils/projectArchiveGuard";
import { stopSessionStream } from "@/services/sessionRuntimeService";
import { handleClientError } from "@/utils/handleError";
import {
  triggerEngineHook,
  deleteProject,
} from "@/services/projectArtifactService";
import {
  cleanupProjectHealth,
  fetchProjectHealth,
  relocateProject,
  setProjectAutonomy,
  type ProjectHealthReport,
} from "@/services/projectService";
import { pdcaService } from "@/services/planService";
import { isTerminalProjectPdcaTask } from "@/utils/projectPdca";
import { agentService } from "@/services/agentService";
import { cronService } from "@/services/backgroundTaskService";
import {
  findActiveProjectAgentTaskIds,
  findActiveProjectScheduleIds,
} from "@/utils/projectActiveWork";
import {
  rememberDisabledSchedules,
  takeDisabledSchedules,
} from "@/utils/archiveScheduleUndo";
import CreateProjectModal from "@/components/Workspace/CreateProjectModal";
import ChatArea from "@/components/ChatArea/ChatArea";
import SessionHistorySidebar from "@/components/ChatArea/SessionHistorySidebar";
import { useUserProjects } from "@/hooks/useUserProjects";
import { useProjectInit } from "@/hooks/useProjectInit";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { ProjectHeader } from "@/components/projects/ProjectHeader";
import { ProjectsHome } from "@/components/projects/ProjectsHome";
import { ProjectRightPanel } from "@/components/projects/ProjectRightPanel";
import { sanitizeProjectDisplayName } from "@/utils/projectDisplay";
import { decideProjectRoute } from "@/utils/projectMerge";
import { buildProjectSessionLedger } from "@/utils/projectSessionLedger";

/** 右栏展开状态（记住用户上次选择） */
const RIGHT_PANEL_STORAGE_KEY = "liri.projects.rightPanelOpen";

/* ---------- 组件 ---------- */

export default function ProjectsPage() {
  const { t } = useTranslation();
  // 模态框 & 选中状态
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  // N-62（2026-09-20）：支持 `/projects/:projectId` 深链 —— 路由参数优先级最高
  const { projectId: routeProjectId } = useParams<{ projectId?: string }>();
  const openParam = searchParams.get("open");
  const [showCreate, setShowCreate] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    routeProjectId ?? openParam ?? null,
  );
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  // §九（2026-11-03）：项目「重新定位」—— 只改指向，不搬文件
  const [relocateTarget, setRelocateTarget] = useState<{
    id: string;
    oldPath: string;
  } | null>(null);
  const [relocatePath, setRelocatePath] = useState("");
  const [relocating, setRelocating] = useState(false);
  const [relocateError, setRelocateError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [health, setHealth] = useState<ProjectHealthReport | null>(null);
  const [healthDismissed, setHealthDismissed] = useState(() => {
    try {
      return window.localStorage.getItem("liri.projects.healthDismissed") === "1";
    } catch {
      // @ignore-catch — localStorage 不可用时回退默认 false
      return false;
    }
  });
  const [cleaningHealth, setCleaningHealth] = useState(false);
  /** P0：右栏常驻会挤压中栏（1047px 下溢出）⇒ 窄视口默认收起，宽屏默认展开 */
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      const saved = window.localStorage.getItem(RIGHT_PANEL_STORAGE_KEY);
      if (saved === "true" || saved === "false") return saved === "true";
    } catch {
      // @ignore-catch — localStorage 不可用时回退断点默认
      // localStorage 不可用（隐私模式）时仅放弃记忆，回退到断点默认
    }
    return window.matchMedia("(min-width: 1280px)").matches;
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        RIGHT_PANEL_STORAGE_KEY,
        String(rightPanelOpen),
      );
    } catch {
      // @ignore-catch — localStorage 不可用时放弃记忆右栏状态
      // localStorage 不可用时仅放弃记忆
    }
  }, [rightPanelOpen]);
  /** 右栏刷新键（项目内容变化后重取资料/成果） */
  const [refreshKey, setRefreshKey] = useState(0);
  /** Phase 4.2：归档前活跃会话确认 */
  const [pendingArchive, setPendingArchive] = useState<{
    projectId: string;
    sessionIds: string[];
    activeTaskCount: number;
    agentTaskIds: string[];
    scheduleIds: string[];
  } | null>(null);
  const [archiving, setArchiving] = useState(false);
  // 重命名编辑态由页面持有：列表项菜单与头部菜单共用同一编辑入口
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const lastProcessedMsgId = useRef<string | null>(null);

  // Root Store 订阅
  const worktrees = useRootStore((s) => s.worktrees);
  /**
   * F-16（2026-10-28）：会话列表是否仍在加载。
   *
   * `init()` 会依据「本项目已有会话数」决定是否**自动创建首个会话**；若在
   * `chatSessions` 尚未从后端拉回时判定，必然得到 0 ⇒ 每进一次空列表就造一条
   * `对话 1` 空壳（后端实测曾累计 11 条 `messageCount=0` 的项目会话）。
   * 该守卫与 `useAutoCreateSession` 的 `isLoading` 判据一致（CS01 复用既有口径）。
   */
  const sessionsLoading = useRootStore((s) => s.isLoading);
  const deleteWorkspace = useRootStore((s) => s.deleteWorkspace);
  const updateWorkspace = useRootStore((s) => s.updateWorkspace);
  const renameWorkspace = useRootStore((s) => s.renameWorkspace);
  const completeWorkspace = useRootStore((s) => s.completeWorkspace);
  const uncompleteWorkspace = useRootStore((s) => s.uncompleteWorkspace);
  const archiveWorkspace = useRootStore((s) => s.archiveWorkspace);
  const unarchiveWorkspace = useRootStore((s) => s.unarchiveWorkspace);
  const togglePinWorkspace = useRootStore((s) => s.togglePinWorkspace);
  const reorderWorkspaces = useRootStore((s) => s.reorderWorkspaces);
  const enterModule = useRootStore((s) => s.enterModule);
  const leaveModule = useRootStore((s) => s.leaveModule);
  const switchChatSession = useRootStore((s) => s.switchChatSession);
  const messages = useChatStore((s) => s.messages);
  // 订阅 isStreaming：流式状态变化时触发 init useEffect 重新评估，
  // 使流式期间跳过的自动切换能在流式结束后补做。
  const isStreaming = useChatStore((s) => s.isStreaming);
  const chatSessions = useRootStore((s) => s.chatSessions);
  const streamControllers = useChatStore((s) => s.streamControllers);
  const pausedStreams = useChatStore((s) => s.pausedStreams);

  // 项目数据源（Sidebar 浮层与项目页共用；内部负责 GET /v1/projects + 补缺失 id）
  const {
    projects: allUserProjects,
    backendProjects,
    loading: projectsLoading,
    refresh: refreshBackendProjects,
  } = useUserProjects();

  /** 工作区有序会话账本（后端 GET /v1/projects 的 sessionIds） */
  const projectSessionLedger = useMemo(
    () => buildProjectSessionLedger(backendProjects),
    [backendProjects],
  );

  // #2835：项目目录重复/失效健康诊断（进入项目首页时拉取一次）
  useEffect(() => {
    if (routeProjectId || healthDismissed) return;
    let cancelled = false;
    void fetchProjectHealth()
      .then((report) => {
        if (!cancelled) setHealth(report);
      })
      .catch(() => {
        /* 诊断失败不打断项目首页 */
      });
    return () => {
      cancelled = true;
    };
  }, [routeProjectId, healthDismissed]);

  const handleCleanupHealth = useCallback(async () => {
    if (cleaningHealth) return;
    setCleaningHealth(true);
    try {
      await cleanupProjectHealth();
      await refreshBackendProjects();
      window.location.reload();
    } catch (e) {
      handleClientError(e, {
        module: "views:ProjectsPage",
        action: "cleanupProjectHealth",
      });
    } finally {
      setCleaningHealth(false);
    }
  }, [cleaningHealth, refreshBackendProjects]);

  const dismissHealth = useCallback(() => {
    setHealthDismissed(true);
    try {
      window.localStorage.setItem("liri.projects.healthDismissed", "1");
    } catch {
      // @ignore-catch — localStorage 不可用时忽略本次持久化
      // localStorage 不可用时仅本次忽略
    }
  }, []);

  useEffect(() => {
    // P2-1: 仅当 moduleType 不是 project 或 projectId 为空时才 enterModule，
    // 避免覆盖式（moduleContext = {...ctx}）清空已有 projectId（如从项目会话离开再进入）
    const mc = useRootStore.getState().moduleContext;
    if (mc.moduleType !== "project" || !mc.projectId) {
      enterModule({ moduleType: "project" });
    }
    return () => leaveModule();
  }, [enterModule, leaveModule]);

  // 兼容旧入口：`/projects?open=<id>` ⇒ 规范化为 `/projects/<id>`（新路径不带查询参数）。
  // 2026-12-16 修复：原先在 navigate 之后又 setSearchParams（按旧 pathname 重写 URL），
  // 会把刚跳转的 `/projects/<id>` 覆盖回 `/projects`。直接整页 navigate 即可清掉 query。
  useEffect(() => {
    if (!openParam || !worktrees[openParam]) return;
    navigate(`/projects/${openParam}`, { replace: true });
  }, [openParam, worktrees, navigate]);

  /**
   * 路由 → 选中项目（URL 是唯一导航来源）。
   *
   * - `/projects/:projectId` 且项目存在 ⇒ 选中；
   * - `/projects`（无参数）⇒ 清空选中，显示项目模块首页；
   * - 项目 id 不存在（已删除/拼错）⇒ 回退首页（`replace` 不留历史）。
   */
  useEffect(() => {
    const decision = decideProjectRoute({
      routeProjectId,
      hasLocalProject: Boolean(routeProjectId && worktrees[routeProjectId]),
      catalogLoading: projectsLoading,
      inBackendCatalog: Boolean(
        routeProjectId && backendProjects.some((p) => p.id === routeProjectId),
      ),
      hasAnyLocalProject: Object.keys(worktrees).length > 0,
    });
    if (decision === "clear") {
      if (selectedProjectId !== null) setSelectedProjectId(null);
      return;
    }
    if (decision === "select") {
      if (routeProjectId && routeProjectId !== selectedProjectId) {
        setSelectedProjectId(routeProjectId);
      }
      return;
    }
    if (decision === "fallback") {
      navigate("/projects", { replace: true });
    }
  }, [
    routeProjectId,
    worktrees,
    selectedProjectId,
    navigate,
    projectsLoading,
    backendProjects,
  ]);

  /** P0：窄视口默认收起右栏，宽屏恢复展开（与三栏固定宽溢出问题配套） */
  useEffect(() => {
    const mql = window.matchMedia("(min-width: 1280px)");
    const onChange = (e: MediaQueryListEvent) => setRightPanelOpen(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  /** 右栏抽屉支持 Esc 关闭（头部/列表菜单各自处理） */
  useEffect(() => {
    if (!rightPanelOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRightPanelOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rightPanelOpen]);

  // 隐性引擎钩子：检测新 assistant 消息并触发分析
  useEffect(() => {
    if (!selectedProjectId || messages.length === 0) return;

    const lastAssistantMsg = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");
    if (!lastAssistantMsg) return;
    if (lastProcessedMsgId.current === lastAssistantMsg.id) return;
    lastProcessedMsgId.current = lastAssistantMsg.id;

    triggerEngineHook(selectedProjectId, lastAssistantMsg.content).catch(() => {
      /* 隐性引擎失败不阻塞 UI */
    });
    // 引擎写入后刷新右侧面板
    setRefreshKey((k) => k + 1);
  }, [messages, selectedProjectId]);

  const selectedProject = selectedProjectId
    ? worktrees[selectedProjectId]
    : undefined;

  // 进入项目后的 workspace / 首会话初始化（竞态与流式保护集中在此 hook）
  useProjectInit({
    selectedProjectId,
    selectedProject,
    isStreaming,
    sessionsLoading,
  });

  const handleSelectProject = (id: string) => {
    if (id !== selectedProjectId) {
      setSelectedProjectId(id);
    }
    navigate(`/projects/${id}`);
  };

  /** 多工作区会话视图：先切到目标会话再进入所属项目，避免 ProjectInit 覆盖目标 */
  const handleOpenProjectSession = async (
    projectId: string,
    sessionId: string,
  ) => {
    const project = worktrees[projectId];
    enterModule({
      moduleType: "project",
      projectId,
      projectName: project?.name,
    });
    try {
      await switchChatSession(sessionId);
    } catch (e) {
      handleClientError(e, {
        module: "components:projectsPage",
        action: "openProjectSession",
      });
    }
    navigate(`/projects/${projectId}`);
  };

  /* ---- 项目重新定位（§九：只改指向，不搬文件） ---- */
  const openRelocate = (projectId: string, oldPath: string) => {
    setRelocateTarget({ id: projectId, oldPath });
    setRelocatePath(oldPath);
    setRelocateError(null);
  };

  const submitRelocate = async () => {
    if (!relocateTarget) return;
    const next = relocatePath.trim();
    if (!next) {
      setRelocateError(t("projects.relocatePathRequired"));
      return;
    }
    setRelocating(true);
    setRelocateError(null);
    try {
      const result = await relocateProject(relocateTarget.id, next);
      // 本地 worktree 路径与后端保持一致（工具默认 cwd 读的就是它）
      updateWorkspace(relocateTarget.id, { path: result.sandboxPath });
      setRelocateTarget(null);
      void refreshBackendProjects();
      if (result.noop) {
        alert(t("projects.relocateNoop"));
      } else if (result.sessionsFailed > 0) {
        // §9.6：元数据已改、会话部分失败 —— 明确告知而不静默
        alert(t("projects.relocatePartial", { count: result.sessionsFailed }));
      } else {
        alert(t("projects.relocateSuccess", { count: result.sessionsUpdated }));
      }
    } catch (e) {
      setRelocateError(e instanceof Error ? e.message : String(e));
    } finally {
      setRelocating(false);
    }
  };

  /* ---- 按项目暂停/恢复自主执行（2026-11-03） ---- */
  const handleToggleAutonomy = async (projectId: string, enabled: boolean) => {
    try {
      await setProjectAutonomy(projectId, enabled);
      // 后端为事实源（列表接口带 `autonomyEnabled`）⇒ 重拉后再刷新菜单文案
      void refreshBackendProjects();
    } catch (e) {
      handleClientError(e, {
        module: "components:projectsPage",
        action: "setProjectAutonomy",
      });
      alert(e instanceof Error ? e.message : String(e));
    }
  };

  /* ---- 删除项目 ---- */
  const handleDelete = async () => {
    if (!selectedProjectId) return;
    setDeleting(true);
    try {
      await chatCoordinator.stopMessage();
      // Phase 0.B：移除工作区只删后端注册与本地投影；会话、日志、项目历史与
      // sandbox 文件保留（对齐 DSH delete 语义）。不再逐个删除项目会话。
      const backendDeleted = await deleteProject(selectedProjectId);
      if (!backendDeleted) {
        throw new Error(t("projects.deleteBackendFailed"));
      }
      await deleteWorkspace(selectedProjectId);
      setSelectedProjectId(null);
      setShowDeleteConfirm(false);
      // 删除后刷新共享目录，否则首页计数/卡片停留在陈旧快照（须手动 reload 才更新）
      void refreshBackendProjects();
      navigate("/projects", { replace: true });
    } catch (e) {
      setDeleting(false);
      handleClientError(e, {
        module: "projects:page",
        action: "deleteProject",
      });
    }
  };

  const hasMessages = messages.length > 0;

  const showArchiveUndoToast = (
    projectId: string,
    disabledScheduleIds: string[] = [],
  ) => {
    if (
      useRootStore.getState().worktrees[projectId]?.status !==
      WORKSPACE_STATUS_ARCHIVED
    ) {
      // 归档持久化失败（状态已回滚）：恢复本次停用的 schedule
      for (const id of disabledScheduleIds) {
        void cronService.toggle(id, true).catch(() => {
          // @ignore-catch — 回滚失败不改变归档失败结论
        });
      }
      return;
    }
    rememberDisabledSchedules(projectId, disabledScheduleIds);
    useToastStore.getState().push(
      t("projects.archivedToast"),
      "success",
      undefined,
      {
        actionLabel: t("projects.undoArchive"),
        onAction: () => {
          void (async () => {
            await unarchiveWorkspace(projectId);
            const ids = takeDisabledSchedules(projectId);
            await Promise.all(
              ids.map((id) => cronService.toggle(id, true)),
            ).catch(() => {
              // @ignore-catch — 恢复 schedule 失败不阻断项目恢复
            });
          })();
        },
      },
    );
  };

  const requestArchive = (projectId: string) => {
    // #2828：合并 daemon 权威 sessionControl 运行态，覆盖其它标签页/后台会话
    const controlStreamingIds = Object.values(
      useSessionControlStore.getState().sessions,
    )
      .filter((entry) => entry.streaming)
      .map((entry) => entry.sessionId);
    const activeSessionIds = findActiveSessionIdsForProject(
      projectId,
      chatSessions,
      [
        ...Object.keys(streamControllers),
        ...controlStreamingIds,
      ],
      Object.keys(pausedStreams),
    );
    void Promise.all([
      pdcaService
        .list(projectId)
        .then(
          (res) => res.items.filter((t) => !isTerminalProjectPdcaTask(t)).length,
        )
        .catch(() => 0),
      agentService
        .listTasks()
        .then((tasks) => findActiveProjectAgentTaskIds(projectId, tasks))
        .catch(() => [] as string[]),
      cronService
        .list()
        .then((tasks) =>
          findActiveProjectScheduleIds(projectId, tasks as unknown[]),
        )
        .catch(() => [] as string[]),
    ]).then(([activeTaskCount, agentTaskIds, scheduleIds]) => {
      if (
        activeSessionIds.length === 0 &&
        activeTaskCount === 0 &&
        agentTaskIds.length === 0 &&
        scheduleIds.length === 0
      ) {
        void archiveWorkspace(projectId).then(() =>
          showArchiveUndoToast(projectId),
        );
        return;
      }
      setPendingArchive({
        projectId,
        sessionIds: activeSessionIds,
        activeTaskCount,
        agentTaskIds,
        scheduleIds,
      });
    });
  };

  const confirmStopAndArchive = async () => {
    if (!pendingArchive) return;
    setArchiving(true);
    try {
      await Promise.all([
        ...pendingArchive.sessionIds.map((sessionId) =>
          stopSessionStream(sessionId),
        ),
        ...pendingArchive.agentTaskIds.map((taskId) =>
          agentService.cancelTask(taskId),
        ),
        ...pendingArchive.scheduleIds.map((taskId) =>
          cronService.toggle(taskId, false),
        ),
      ]);
      await archiveWorkspace(pendingArchive.projectId);
      showArchiveUndoToast(
        pendingArchive.projectId,
        pendingArchive.scheduleIds,
      );
      setPendingArchive(null);
    } catch (e) {
      handleClientError(e, {
        module: "projects:page",
        action: "archiveProject",
      });
    } finally {
      setArchiving(false);
    }
  };

  return (
    <div className="relative flex flex-1 h-full min-w-0 overflow-x-hidden bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-gray-100">
      {/* ======================================== */}
      {/*  主区域：无选中 ⇒ 项目模块首页；有选中 ⇒ 单项目视图 */}
      {/* ======================================== */}
      <main className="flex-1 flex flex-col min-w-0">
        {selectedProject ? (
          <>
            <ProjectHeader
              project={selectedProject}
              backendProject={backendProjects.find(
                (b) => b.id === selectedProject.id,
              )}
              rightPanelOpen={rightPanelOpen}
              onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
              onBack={() => navigate("/projects")}
              editing={editingId === selectedProject.id}
              editName={editName}
              onEditNameChange={setEditName}
              onSubmitRename={() => {
                const next = editName.trim();
                // 2026-12-16 实测缺陷修复：此前只调 updateWorkspace（纯本地），
                // 后端 project.name 永不更新。改走乐观更新 + PATCH 持久化 + 回滚。
                if (next && next !== selectedProject.name) {
                  void renameWorkspace(selectedProject.id, next).then(() =>
                    refreshBackendProjects(),
                  );
                }
                setEditingId(null);
              }}
              onCancelRename={() => setEditingId(null)}
              onRename={(project) => {
                setEditingId(project.id);
                setEditName(project.name);
              }}
              onRequestRelocate={(project, backend) =>
                openRelocate(
                  project.id,
                  backend?.sandboxPath ?? project.path ?? "",
                )
              }
              onToggleAutonomy={(projectId, enabled) => {
                void handleToggleAutonomy(projectId, enabled);
              }}
              onToggleComplete={(project) => {
                if (project.status === "completed")
                  void uncompleteWorkspace(project.id);
                else void completeWorkspace(project.id);
              }}
              onTogglePin={(project) => togglePinWorkspace(project.id)}
              onUndoCreate={(project) => {
                void (async () => {
                  const backendDeleted = await deleteProject(project.id);
                  if (!backendDeleted) {
                    alert(t("projects.deleteBackendFailed"));
                    return;
                  }
                  deleteWorkspace(project.id);
                  void refreshBackendProjects();
                })();
              }}
              onRequestDelete={(project) => {
                setSelectedProjectId(project.id);
                setShowDeleteConfirm(true);
              }}
            />

            {/* ---------- 内容主体：项目会话历史侧栏 + ChatArea ---------- */}
            <div className="flex-1 min-h-0 min-w-0 flex">
              {/* 项目会话历史列表（scope 到当前项目） */}
              <SessionHistorySidebar
                scopeModuleType="project"
                scopeProjectId={selectedProjectId ?? undefined}
                scopeSessionIds={
                  selectedProjectId
                    ? projectSessionLedger[selectedProjectId]
                    : undefined
                }
                basePath="/projects"
              />
              <div className="flex-1 min-h-0 min-w-0 flex flex-col relative bg-white dark:bg-gray-900">
                {/* 无消息时显示欢迎大标题 */}
                {!hasMessages && (
                  <div className="px-8 pt-16 pb-6 flex justify-center">
                    <h1 className="text-2xl md:text-3xl font-semibold text-gray-800 dark:text-gray-100 text-center leading-tight">
                      {t("projects.welcome", {
                        name:
                          sanitizeProjectDisplayName(selectedProject.name) ||
                          t("projects.untitled"),
                      })}
                    </h1>
                  </div>
                )}

                {/* ChatArea：消息列表 + 输入框 — fluid 模式，项目页全宽无 max-w-3xl 居中 */}
                <div className="flex-1 min-h-0 min-w-0 flex flex-col">
                  <ChatArea fluid />
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            {health &&
              !healthDismissed &&
              (health.duplicateGroups.length > 0 ||
                health.missing.length > 0) && (
                <div
                  className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"
                  role="status"
                >
                  <span>
                    {t("projects.healthSummary", {
                      duplicates: health.duplicateGroups.reduce(
                        (sum, g) => sum + g.duplicateIds.length,
                        0,
                      ),
                      missing: health.missing.length,
                    })}
                  </span>
                  <span className="flex items-center gap-2">
                    <button
                      type="button"
                      className="rounded bg-amber-600 px-3 py-1 text-white disabled:opacity-50"
                      disabled={cleaningHealth}
                      onClick={() => void handleCleanupHealth()}
                    >
                      {t("projects.healthCleanup")}
                    </button>
                    <button
                      type="button"
                      className="rounded border border-amber-500 px-3 py-1"
                      onClick={dismissHealth}
                    >
                      {t("projects.healthDismiss")}
                    </button>
                  </span>
                </div>
              )}
            <ProjectsHome
              projects={allUserProjects}
              loading={projectsLoading}
              sessionLedger={projectSessionLedger}
              onOpen={handleSelectProject}
              onOpenSession={(projectId, sessionId) => {
                void handleOpenProjectSession(projectId, sessionId);
              }}
              onCreate={() => setShowCreate(true)}
              onArchive={requestArchive}
              onRestore={(id) => void unarchiveWorkspace(id)}
              onReorder={(orderedIds) => void reorderWorkspaces(orderedIds)}
            />
          </>
        )}
      </main>

      {/* ======================================== */}
      {/*  右栏：资料 / 编排 / 成果 / 讨论记录（Tab） */}
      {/* ======================================== */}
      {rightPanelOpen && selectedProject && (
        <>
          {/* 窄视口下右栏改为覆盖式抽屉：点击遮罩关闭，不挤压中栏 */}
          <div
            className="hidden max-xl:block max-xl:absolute max-xl:inset-x-0 max-xl:top-14 max-xl:bottom-0 max-xl:z-20 max-xl:bg-black/20"
            aria-hidden="true"
            onClick={() => setRightPanelOpen(false)}
          />
          <ProjectRightPanel
            key={selectedProjectId ?? "none"}
            selectedProjectId={selectedProjectId}
            refreshKey={refreshKey}
          />
        </>
      )}

      {/* ---------- 新建项目弹窗 ---------- */}
      <ProjectArchiveGuardDialog
        open={pendingArchive !== null}
        projectName={
          pendingArchive ? (worktrees[pendingArchive.projectId]?.name ?? "") : ""
        }
        activeSessionCount={pendingArchive?.sessionIds.length ?? 0}
        activeTaskCount={pendingArchive?.activeTaskCount ?? 0}
        activeOtherCount={
          (pendingArchive?.agentTaskIds.length ?? 0) +
          (pendingArchive?.scheduleIds.length ?? 0)
        }
        busy={archiving}
        onCancel={() => setPendingArchive(null)}
        onConfirm={() => void confirmStopAndArchive()}
      />

      {showCreate && (
        <CreateProjectModal
          onClose={() => setShowCreate(false)}
          onCreated={() => void refreshBackendProjects()}
        />
      )}

      {/* ---------- 重新定位弹窗（§九：只改指向，不搬文件） ---------- */}
      {relocateTarget && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !relocating) setRelocateTarget(null);
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="w-full max-w-md gap-0 bg-white dark:bg-gray-800 p-6 text-gray-900 dark:text-gray-100 shadow-xl ring-0 sm:max-w-md"
          >
            <DialogTitle className="text-lg font-semibold mb-2">
              {t("projects.relocateTitle")}
            </DialogTitle>
            <DialogDescription className="text-sm text-gray-500 dark:text-gray-400 mb-3 leading-relaxed">
              {t("projects.relocateDesc")}
            </DialogDescription>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
              {t("projects.relocateCurrent")}{" "}
              <code className="break-all">
                {relocateTarget.oldPath || t("projects.relocateUnset")}
              </code>
            </p>
            <input
              type="text"
              value={relocatePath}
              onChange={(e) => setRelocatePath(e.target.value)}
              placeholder={t("projects.relocatePlaceholder")}
              className="w-full px-3 py-2 text-sm border rounded bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200"
              autoFocus
            />
            {relocateError && (
              <p className="text-xs text-red-500 mt-2 break-all">
                {relocateError}
              </p>
            )}
            <div className="flex justify-end gap-2 mt-5">
              <button
                onClick={() => setRelocateTarget(null)}
                disabled={relocating}
                className="px-4 py-2 text-sm rounded-md border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors font-medium disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={() => void submitRelocate()}
                disabled={relocating}
                className="px-4 py-2 text-sm rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition-colors font-medium"
              >
                {relocating
                  ? t("projects.relocating")
                  : t("projects.relocateSave")}
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}

      {/* ---------- 删除确认弹窗 ---------- */}
      {showDeleteConfirm && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !deleting) setShowDeleteConfirm(false);
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="w-full max-w-sm gap-0 bg-white dark:bg-gray-800 p-6 text-gray-900 dark:text-gray-100 shadow-xl ring-0 sm:max-w-sm"
          >
            <DialogTitle className="text-lg font-semibold mb-2">
              {t("projects.deleteProject")}
            </DialogTitle>
            <DialogDescription className="text-sm text-gray-500 dark:text-gray-400 mb-5 leading-relaxed">
              {t("projects.deleteConfirmPrefix")}{" "}
              <span className="font-medium text-gray-700 dark:text-gray-300">
                「
                {sanitizeProjectDisplayName(selectedProject?.name ?? "") ||
                  t("projects.untitled")}
                」
              </span>{" "}
              {t("projects.deleteConfirmSuffix")}
            </DialogDescription>
            <div className="flex justify-end gap-2">
              <button
                autoFocus
                onClick={() => setShowDeleteConfirm(false)}
                className="px-4 py-2 text-sm rounded-md border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors font-medium"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handleDelete}
                disabled={deleting}
                className="px-4 py-2 text-sm rounded-md bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 transition-colors font-medium"
              >
                {deleting ? t("projects.deleting") : t("common.delete")}
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
