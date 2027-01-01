/**
 * Root Store 共享类型定义
 *
 * 定义 Workspace/Worktree、SessionContext、FeatureModule 等核心数据模型。
 * 所有 Slice 从此文件引用类型，避免循环依赖。
 */

import type { Message, ToolCall } from "@/types/message";

// ─── Workspace ──────────────────────────────────────

/** 工作项状态 */
export type WorkItemStatus =
  "pending" | "running" | "paused" | "review" | "done" | "failed";

/** 工作项 */
/** 旧 workspaceStore 列表兼容项（由项目列表映射，不再调用旧 /v1/workspaces） */
export interface WorkspaceListItem {
  id: string;
  name: string;
  description: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkItem {
  id: string;
  title: string;
  description: string;
  status: WorkItemStatus;
  workspaceId: string;
  createdAt: number;
  updatedAt: number;
}

/** 执行阶段数据 */
export interface ExecutionPhaseData {
  phase:
    | "analyzing"
    | "designing"
    | "implementing"
    | "verifying"
    | "presenting"
    | null;
  progress: number;
  description: string;
}

/** 工作空间统一模型：环境隔离 + 任务管理 + 会话历史 + UI 布局 */
export interface Workspace {
  id: string;
  name: string;
  /** 关联的文件夹路径（必填，工作空间的核心绑定） */
  path: string;
  description?: string;

  /** 项目状态：active=活跃, paused=已暂停, completed=已完成, archived=已归档 */
  status?: "active" | "paused" | "completed" | "archived";

  /** 置顶标记 */
  pinned?: boolean;

  /** 手动排序权重（越小越靠前；持久化到后端） */
  sortOrder?: number;

  /** Phase 0.5：后端最近一次返回的 updatedAt（乐观并发基线） */
  remoteUpdatedAt?: string;

  /** 自动创建时间戳（用于30分钟撤销） */
  autoCreatedAt?: number;

  /** 工作空间来源：system = 内置模块，user = 用户创建的 */
  workspaceSource?: "system" | "user";
  /** 工作空间类型：module = 功能模块，project = 用户项目，chat = 聊天模块（例外） */
  workspaceType?: "module" | "project" | "chat";

  /** 环境隔离 */
  modelConfig: {
    modelId: string;
    providerId: string;
  };
  agentId: string;
  knowledgeBaseIds: string[];

  /** 绑定 Git 仓库 */
  gitRepo?: {
    path: string;
    currentBranch: string;
  };

  /** 任务管理 */
  workItems: WorkItem[];
  executionPhase: ExecutionPhaseData | null;

  /** 布局状态 */
  layout: WorkspaceLayout;

  /** 元数据 */
  createdAt: number;
  updatedAt: number;
}

/** 项目状态终态取值（唯一字面量来源；消费方用常量，避免新增状态字面量出现点） */
type PersistedProjectStatus = "active" | "completed" | "archived";
export const WORKSPACE_STATUS_ACTIVE: PersistedProjectStatus = "active";
export const WORKSPACE_STATUS_COMPLETED: PersistedProjectStatus = "completed";
export const WORKSPACE_STATUS_ARCHIVED: PersistedProjectStatus = "archived";

export interface WorkspaceLayout {
  activeModuleId: string | null;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  rightPanelOpen: boolean;
  /** 各模块自行注册的 UI 快照 */
  uiSnapshots: Record<string, Record<string, unknown>>;
}

/** 默认工作区布局（唯一字面量来源；每次调用返回新对象） */
export function createDefaultWorkspaceLayout(): WorkspaceLayout {
  return {
    activeModuleId: null,
    sidebarCollapsed: false,
    sidebarWidth: 280,
    rightPanelOpen: false,
    uiSnapshots: {},
  };
}

/** 工作空间切换过程中的资源加载状态 */
export interface WorkspaceTransition {
  targetId: string;
  status: "idle" | "pending" | "completed" | "partial";
  errors: { source: string; error: string }[];
}

// ─── Session Context（受歧视联合类型） ─────────────────

export interface ChatSessionContext {
  moduleType: "chat";
  modelId?: string;
  agentId?: string;
}

export interface MediaSessionContext {
  moduleType: "media";
  prompt: string;
  size?: string;
  style?: string;
  negativePrompt?: string;
  currentFile?: string;
}

export interface OfficeSessionContext {
  moduleType: "office";
  fileRef: string;
}

export interface CalendarSessionContext {
  moduleType: "calendar";
  eventId?: string;
  view?: "month" | "week" | "day";
  dateRange?: { start: string; end: string };
}

export interface TranslationSessionContext {
  moduleType: "translation";
  sourceLang: string;
  targetLang: string;
  sourceText?: string;
}

export interface KnowledgeSessionContext {
  moduleType: "knowledge";
  query?: string;
  selectedDocIds?: string[];
}

export type SessionContext =
  | ChatSessionContext
  | MediaSessionContext
  | OfficeSessionContext
  | CalendarSessionContext
  | TranslationSessionContext
  | KnowledgeSessionContext;

/** 统一会话记录 */
export interface SessionRecord {
  id: string;
  moduleType: string;
  workspaceId: string;
  /** 所属项目 ID（仅 project 模块） */
  projectId?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  context: SessionContext;
}

// ─── Feature Module ────────────────────────────────────

export interface FeatureModule {
  /** 唯一标识，如 'chat'、'mcp-server' */
  id: string;
  /** 模块类型，如 'chat'、'media'、'mcp'、'skill' */
  type: string;
  enabled: boolean;
  pinned: boolean;
  /** 模块对应的 URL 路径（用于 auto-create session 映射） */
  paths?: string[];
  /**
   * 模块自带视图组件（供 ViewRouter 动态渲染）。
   * 注：ViewRouter 当前**未被挂载**（页面由 `routes/index.tsx` 的 lazy 路由渲染），
   * 该机制属**规划中**（见 `hooks/useAutoCreateSession.ts` 中"Phase 4 全部迁移后由
   * ViewRouter 直接管理"的说明），故 Phase B **保留**本字段而非删除。
   */
  component?: React.ComponentType<{ sessionId: string }>;
  /** 版本分层：base（默认）/ pro（Pro 专属）。license 就绪前由本地 tier 占位决定可见性 */
  tier?: "base" | "pro";
}

// ─── Git ───────────────────────────────────────────────

export interface GitStatus {
  staged: number;
  modified: number;
  untracked: number;
  branch: string;
  ahead: number;
  behind: number;
}

export interface GitLogEntry {
  hash: string;
  message: string;
  author: string;
  date: string;
}

// ─── Channel ───────────────────────────────────────────

export interface UnifiedMessage {
  id: string;
  channelId: string;
  channelType: "telegram" | "discord" | "email" | "webhook" | "github" | "web";
  workspaceId?: string;
  direction: "inbound" | "outbound";
  content: string;
  metadata: Record<string, unknown>;
  timestamp: number;
  read: boolean;
}

// ─── Re-exports ────────────────────────────────────────

export type { Message, ToolCall };
