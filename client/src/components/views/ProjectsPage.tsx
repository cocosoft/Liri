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
import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { sessionBelongsToProject } from "@/stores/selectors";
import { useRootStore } from "@/stores/root-store";
import { useChatStore } from "@/stores/chat";
import { chatCoordinator } from "@/stores/chat/chatCoordinator";
import { sessionService } from "@/services/sessionService";
import { handleClientError } from "@/utils/handleError";
import {
  triggerEngineHook,
  deleteProject,
} from "@/services/projectArtifactService";
import { relocateProject, setProjectAutonomy } from "@/services/projectService";
import CreateProjectModal from "@/components/Workspace/CreateProjectModal";
import ChatArea from "@/components/ChatArea/ChatArea";
import SessionHistorySidebar from "@/components/ChatArea/SessionHistorySidebar";
import { DashboardIcon } from "@/assets/icons";
import { useUserProjects } from "@/hooks/useUserProjects";
import { useProjectInit } from "@/hooks/useProjectInit";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { ProjectHeader } from "@/components/projects/ProjectHeader";
import { ProjectListPanel } from "@/components/projects/ProjectListPanel";
import { ProjectRightPanel } from "@/components/projects/ProjectRightPanel";
import { sanitizeProjectDisplayName } from "@/utils/projectDisplay";

/** 右栏展开状态（记住用户上次选择） */
const RIGHT_PANEL_STORAGE_KEY = "liri.projects.rightPanelOpen";

/* ---------- 组件 ---------- */

export default function ProjectsPage() {
  const { t } = useTranslation();
  // 模态框 & 选中状态
  const [searchParams, setSearchParams] = useSearchParams();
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
  const [showSmartMenu, setShowSmartMenu] = useState(false);
  /** P0：右栏常驻会挤压中栏（1047px 下溢出）⇒ 窄视口默认收起，宽屏默认展开 */
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      const saved = window.localStorage.getItem(RIGHT_PANEL_STORAGE_KEY);
      if (saved === "true" || saved === "false") return saved === "true";
    } catch {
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
      // localStorage 不可用时仅放弃记忆
    }
  }, [rightPanelOpen]);
  /** P0：左栏可收起（窄视口给中栏让出空间） */
  const [listCollapsed, setListCollapsed] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  // 重命名编辑态由页面持有：列表项菜单与头部菜单共用同一编辑入口
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const lastProcessedMsgId = useRef<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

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
  const completeWorkspace = useRootStore((s) => s.completeWorkspace);
  const uncompleteWorkspace = useRootStore((s) => s.uncompleteWorkspace);
  const togglePinWorkspace = useRootStore((s) => s.togglePinWorkspace);
  const enterModule = useRootStore((s) => s.enterModule);
  const leaveModule = useRootStore((s) => s.leaveModule);
  const messages = useChatStore((s) => s.messages);
  // 订阅 isStreaming：流式状态变化时触发 init useEffect 重新评估，
  // 使流式期间跳过的自动切换能在流式结束后补做。
  const isStreaming = useChatStore((s) => s.isStreaming);

  // P0-E（2026-08-14）：create_project 创建的项目注册为 workspace 后，
  // 通过 workspaceList 补全 worktrees，使项目名称在 /projects 列表可见
  const listWorkspaces = useRootStore((s) => s.listWorkspaces);
  const createWorkspace = useRootStore((s) => s.createWorkspace);
  const workspaceList = useRootStore((s) => s.workspaceList);
  // 项目数据源（Sidebar 浮层与项目页共用；内部负责 GET /v1/projects + 补缺失 id）
  const {
    projects: allUserProjects,
    backendProjects,
    refresh: refreshBackendProjects,
  } = useUserProjects();

  // 挂载时拉取后端 workspace 列表
  useEffect(() => {
    listWorkspaces();
  }, [listWorkspaces]);

  // 将后端 workspaceList 中尚未进入 worktrees 的项目补全（create_project 工具创建的项目在此可见）
  useEffect(() => {
    if (workspaceList.length === 0) return;
    const worktreeIds = new Set(Object.keys(worktrees));
    const missing = workspaceList.filter((w) => !worktreeIds.has(w.id));
    if (missing.length === 0) return;
    for (const w of missing) {
      createWorkspace({
        id: w.id,
        name: w.name,
        description: w.description,
        path: "",
        workspaceSource: "user",
      });
    }
  }, [workspaceList, worktrees, createWorkspace]);

  useEffect(() => {
    // P2-1: 仅当 moduleType 不是 project 或 projectId 为空时才 enterModule，
    // 避免覆盖式（moduleContext = {...ctx}）清空已有 projectId（如从项目会话离开再进入）
    const mc = useRootStore.getState().moduleContext;
    if (mc.moduleType !== "project" || !mc.projectId) {
      enterModule({ moduleType: "project" });
    }
    return () => leaveModule();
  }, [enterModule, leaveModule]);

  // S5a/A5: URL ?open= 参数用于选中项目，选中后清除参数避免刷新重复选中。
  // 独立 effect 响应 openParam 变化（含侧边栏项目 flyout 点击时导航带 ?open= 的联动）
  useEffect(() => {
    if (openParam && worktrees[openParam]) {
      setSelectedProjectId(openParam);
      searchParams.delete("open");
      setSearchParams(searchParams, { replace: true });
    }
  }, [openParam, worktrees, searchParams]);

  /**
   * N-62（2026-09-20）：`/projects/:projectId` 深链支持。
   * 仅在 `worktrees` 已加载**且该 id 存在**时采纳路由参数（避免把已删除/拼错的 id 当作选中项）；
   * 若 id 不存在则回退到项目列表（`replace` 不留历史）。
   */
  useEffect(() => {
    if (!routeProjectId) return;
    if (worktrees[routeProjectId]) {
      if (routeProjectId !== selectedProjectId) {
        setSelectedProjectId(routeProjectId);
      }
      return;
    }
    // worktrees 尚未加载完成时不判定"不存在"，避免误回退
    if (Object.keys(worktrees).length > 0) {
      navigate("/projects", { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeProjectId, worktrees]);

  /**
   * N-62：把选中项目**镜像到 URL**（URL 是状态的镜像，不作为唯一来源）。
   * 仅在 id 不一致时写入，且用 `replace` 避免历史堆积。
   */
  useEffect(() => {
    if (!selectedProjectId) return;
    if (routeProjectId === selectedProjectId) return;
    navigate(`/projects/${selectedProjectId}`, { replace: true });
  }, [selectedProjectId, routeProjectId, navigate]);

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
      if (result.sessionsFailed > 0) {
        // §9.6：元数据已改、会话部分失败 —— 明确告知而不静默
        alert(t("projects.relocatePartial", { count: result.sessionsFailed }));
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
      // N-62 V2：与展示同源（`chatSessions`）—— 删除项目时清理的会话集合应与卡片/侧栏所见一致
      // F-22（2026-10-29）：此处原只看 `workspaceId` ⇒ 只绑 `projectId` 的会话会被漏删（数据残留），
      // 改为与展示同一谓词。
      const state = useRootStore.getState();
      const projSessions = state.chatSessions.filter((s) =>
        sessionBelongsToProject(s, selectedProjectId),
      );
      for (const s of projSessions) {
        try {
          await sessionService.delete(s.id);
        } catch {
          /* @ignore-catch 单个会话删除失败不阻塞 */
        }
      }
      // BUG-3 修复：同步删除后端项目实体（project.json/rules.md/items.db/artifacts/
      // history/.workspace.json）。原实现只调 deleteWorkspace（后端无 DELETE /v1/workspaces
      // 路由必然失败被忽略），刷新后 listWorkspaces 补全逻辑把项目重新拉回列表（"复活"）。
      const backendDeleted = await deleteProject(selectedProjectId);
      if (!backendDeleted) {
        throw new Error(t("projects.deleteBackendFailed"));
      }
      await deleteWorkspace(selectedProjectId);
      setSelectedProjectId(null);
      setShowDeleteConfirm(false);
    } catch (e) {
      setDeleting(false);
      handleClientError(e, {
        module: "projects:page",
        action: "deleteProject",
      });
    }
  };

  const hasMessages = messages.length > 0;

  return (
    <div className="relative flex flex-1 h-full min-w-0 overflow-x-hidden bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-gray-100">
      <ProjectListPanel
        allProjects={allUserProjects}
        backendProjects={backendProjects}
        selectedProjectId={selectedProjectId}
        editingId={editingId}
        editName={editName}
        setEditingId={setEditingId}
        setEditName={setEditName}
        collapsed={listCollapsed}
        onToggleCollapsed={() => setListCollapsed((v) => !v)}
        onSelectProject={handleSelectProject}
        onCreateProject={() => setShowCreate(true)}
        onRequestRelocate={(project, backend) =>
          openRelocate(project.id, backend?.sandboxPath ?? project.path ?? "")
        }
        onToggleAutonomy={(projectId, enabled) => {
          void handleToggleAutonomy(projectId, enabled);
        }}
        onRequestDelete={(project) => {
          setSelectedProjectId(project.id);
          setShowDeleteConfirm(true);
        }}
        searchInputRef={searchInputRef}
      />

      {/* ======================================== */}
      {/*  中栏：项目主区域                          */}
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
              onFocusSearch={() => {
                if (listCollapsed) {
                  setListCollapsed(false);
                  window.setTimeout(() => {
                    searchInputRef.current?.focus();
                    searchInputRef.current?.select();
                  }, 0);
                  return;
                }
                searchInputRef.current?.focus();
                searchInputRef.current?.select();
              }}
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
          <div className="flex flex-col items-center justify-center h-full text-gray-500 dark:text-gray-500">
            <DashboardIcon
              size={48}
              className="mb-3 text-gray-300 dark:text-gray-700"
            />
            <p className="text-lg mb-1 font-medium text-gray-700 dark:text-gray-300">
              {t("projects.selectProject")}
            </p>
            <p className="text-sm text-gray-400 dark:text-gray-600">
              {t("projects.selectProjectHint")}
            </p>
          </div>
        )}
      </main>

      {/* ======================================== */}
      {/*  右栏：资料 / 编排 / 成果 / 讨论记录（Tab） */}
      {/* ======================================== */}
      {rightPanelOpen && (
        <>
          {/* 窄视口下右栏改为覆盖式抽屉：点击遮罩关闭，不挤压中栏 */}
          <div
            className="hidden max-xl:block max-xl:fixed max-xl:inset-0 max-xl:z-20 max-xl:bg-black/20"
            aria-hidden="true"
            onClick={() => setRightPanelOpen(false)}
          />
          <ProjectRightPanel
            selectedProjectId={selectedProjectId}
            refreshKey={refreshKey}
          />
        </>
      )}

      {/* ---------- Smart 菜单（输入框左侧下拉，浮层预留位） ---------- */}
      {showSmartMenu && (
        <div className="fixed z-50" onClick={() => setShowSmartMenu(false)} />
      )}

      {/* ---------- 新建项目弹窗 ---------- */}
      {showCreate && (
        <CreateProjectModal onClose={() => setShowCreate(false)} />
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
