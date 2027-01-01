import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams, useNavigate } from "react-router-dom";
import { useConfigStore } from "../../stores/configStore";
import { useRootStore } from "../../stores/root-store";
import { getCurrentTier } from "../../stores/root-store/featureSlice";
import { chatService } from "../../services/chatService";
import { appConfigService } from "../../services/appConfigService";
import {
  setBackendPort as setBackendUrlPort,
  DEFAULT_BACKEND_PORT,
} from "../../services/backendUrl";
import { httpLegacy as http } from "../../services/httpClient";
import AIConfigPanel from "../settings/AIConfigPanel";
import AutoUpdatePanel from "../settings/AutoUpdatePanel";
import FeatureFlagsPanel from "../settings/FeatureFlagsPanel";
import AutonomyLimitsPanel, {
  type AutonomyLimitsValue,
} from "../settings/AutonomyLimitsPanel";
import LlamaConfigPanel from "../settings/LlamaConfigPanel";
import OllamaConfigPanel from "../settings/OllamaConfigPanel";
import OfficeProjectSettingsPanel from "../settings/OfficeProjectSettingsPanel";
import NotificationsPanel from "../settings/NotificationsPanel";
// PR-3c（2026-10-23）：「信任与隔离」合并页（信任工作区 + 沙箱 + 自动放行审计）
import TrustIsolationPanel from "../settings/TrustIsolationPanel";
import CustomRulesPanel from "../settings/CustomRulesPanel";
import VoiceSettings from "../settings/VoiceSettings";
import KnowledgeIngestPanel from "../settings/KnowledgeIngestPanel";
import MemoryPage from "../views/MemoryPage";
import SoulPanel from "../settings/SoulPanel";
import UserPanel from "../settings/UserPanel";
import AppearancePanel from "../settings/AppearancePanel";
import BackendServicePanel from "../settings/BackendServicePanel";
import DataStoragePanel from "../settings/DataStoragePanel";
import PDCAReviewSettingsPanel from "../settings/PDCAReviewSettingsPanel";
import EstopPanel from "../settings/EstopPanel";
import RouterConfigPanel from "../settings/RouterConfigPanel";
import VfsMountsPanel from "../settings/VfsMountsPanel";
import ToolsPanel from "../settings/ToolsPanel";
import HarnessPolicyPanel from "../settings/HarnessPolicyPanel";
import ModulesPanel from "../settings/ModulesPanel";
import { useSettingsPanelStore } from "@/stores/settingsPanelStore";
import type { BackendStatus } from "../../types";
import {
  SettingsIcon,
  MicIcon,
  FolderOpenIcon,
  BellIcon,
  ShieldIcon,
  ModelIcon,
  SlidersIcon,
  WrenchIcon,
  BookOpenIcon,
  UserIcon,
  OfficeIcon,
} from "../../assets/icons";
import type { BaseIconProps } from "../../assets/icons";

/** 导航项类型 */
interface NavItem {
  id: string;
  labelKey: string;
  icon: React.ComponentType<BaseIconProps>;
}

/** 导航分组定义 */
interface NavGroup {
  id: string;
  labelKey: string;
  badgeClass: string;
  items: NavItem[];
}

/**
 * 导航分组配置（A.3：设置页 24 → 16 项）。
 * 已搬出至工作台：logs/tasks/security-overview/permissions/apikeys/oauth/cost/sandbox
 * （均有独立路由，见 config/navRegistry.ts 的 workbenchGroups）。memory/estop 无独立路由，保留在设置页。
 */
const NAV_GROUPS: NavGroup[] = [
  {
    id: "general",
    labelKey: "settings.categoryGeneral",
    badgeClass:
      "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
    items: [
      {
        id: "config",
        labelKey: "settings.generalConfig",
        icon: SettingsIcon,
      },
      {
        id: "modules",
        labelKey: "settings.modules",
        icon: SlidersIcon,
      },
      {
        id: "notifications",
        labelKey: "settings.notifications",
        icon: BellIcon,
      },
      {
        id: "pdca-review",
        labelKey: "settings.pdcaReview",
        icon: SlidersIcon,
      },
    ],
  },
  {
    id: "ai",
    labelKey: "settings.categoryAI",
    badgeClass:
      "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400",
    items: [
      {
        id: "router",
        labelKey: "settings.router",
        icon: SlidersIcon,
      },
      { id: "soul", labelKey: "settings.soul", icon: BookOpenIcon },
      { id: "user", labelKey: "settings.user", icon: UserIcon },
      {
        id: "memory",
        labelKey: "settings.memory",
        icon: BookOpenIcon,
      },
      {
        // P3（2026-10-16 工具治理）：工具可见性（报表 + 三态覆写）
        id: "tools",
        labelKey: "settings.tools",
        icon: WrenchIcon,
      },
      {
        // 2026-12-28 Freehand 对标：Harness 策略（提示词档位/计量表/主动压缩/命令超时）
        id: "harness",
        labelKey: "settings.harness",
        icon: SlidersIcon,
      },
    ],
  },
  {
    id: "security",
    labelKey: "settings.categorySecurity",
    badgeClass: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
    items: [
      {
        id: "trusted-workspaces",
        labelKey: "settings.trustIsolation",
        icon: FolderOpenIcon,
      },
      {
        id: "custom-rules",
        labelKey: "settings.customRules",
        icon: WrenchIcon,
      },
      {
        id: "estop",
        labelKey: "settings.estop",
        icon: ShieldIcon,
      },
    ],
  },
  {
    id: "integration",
    labelKey: "settings.categoryIntegration",
    badgeClass:
      "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
    items: [
      {
        id: "voice",
        labelKey: "settings.voice",
        icon: MicIcon,
      },
      {
        id: "llama",
        labelKey: "settings.llama",
        icon: ModelIcon,
      },
      {
        id: "ollama",
        labelKey: "settings.ollama",
        icon: ModelIcon,
      },
      {
        id: "office",
        labelKey: "settings.office",
        icon: OfficeIcon,
      },
    ],
  },
  {
    id: "storage",
    labelKey: "settings.categoryStorage",
    badgeClass:
      "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
    items: [
      {
        id: "data-dir",
        labelKey: "settings.dataDir",
        icon: FolderOpenIcon,
      },
      {
        id: "ingest",
        labelKey: "settings.ingest",
        icon: BookOpenIcon,
      },
      {
        id: "vfs",
        labelKey: "settings.vfs",
        icon: FolderOpenIcon,
      },
    ],
  },
];

/**
 * 跨面板「相关入口」（2026-10-22 收边界）
 *
 * 设置管**偏好**（拨开关、即时生效），工作台管**实体**（模型/渠道/密钥/沙箱…有列表与增删改查）。
 * 两者不该合并（18 + 30 = 48 项会重新变成"看花"），但同一域里"改配置"与"管理资源"常被放进
 * 两个地方 ⇒ 在**设置侧**给出直达链接，用户不必靠猜"另一半在哪"。
 *
 * 判定规则见 `.trae/rules/frontend.md`「导航归属：偏好 vs 实体」。
 */
const CROSS_LINK_ENTRIES: Record<string, { labelKey: string; path: string }> = {
  // 模型：本地推理参数在设置，云端模型的增删改查在工作台
  llama: { labelKey: "model.title", path: "/models" },
  ollama: { labelKey: "model.title", path: "/models" },
  // 语音：参数在设置，"测试一下"在工作台
  voice: { labelKey: "workbench.voiceTest", path: "/voice-stt" },
  // 安全：三条偏好（信任工作区/自定义规则/急停）→ 完整权限管理页
  "trusted-workspaces": {
    labelKey: "workbench.permissions",
    path: "/permissions",
  },
  "custom-rules": { labelKey: "workbench.permissions", path: "/permissions" },
  estop: { labelKey: "workbench.permissions", path: "/permissions" },
  // 身份：资料编辑在设置，个人中心页在工作台
  user: { labelKey: "header.userCenter", path: "/user" },
  // 办公：集成开关在设置，办公产品页在左侧高频区
  office: { labelKey: "nav.office", path: "/office" },
};

/** 页面描述映射（nav ID → i18n key；K3：16 项全覆盖含 estop） */
const PAGE_DESCRIPTION_KEYS: Record<string, string> = {
  config: "settings.desc.config",
  notifications: "settings.desc.notifications",
  "pdca-review": "settings.desc.pdcaReview",
  router: "settings.desc.router",
  soul: "settings.desc.soul",
  user: "settings.desc.user",
  memory: "settings.desc.memory",
  "trusted-workspaces": "settings.desc.trustedWorkspaces",
  "custom-rules": "settings.desc.customRules",
  estop: "settings.desc.estop",
  voice: "settings.desc.voice",
  llama: "settings.desc.llama",
  ollama: "settings.desc.ollama",
  office: "settings.desc.office",
  "data-dir": "settings.desc.dataDir",
  ingest: "settings.desc.ingest",
  vfs: "settings.desc.vfs",
  tools: "settings.desc.tools",
  harness: "settings.desc.harness",
};

/** 获取所有导航项 */
const ALL_NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

/** 数据目录 API 响应 */
interface DataDirectoryResponse {
  currentDirectory: string;
  configuredDirectory: string | null;
  defaultDirectory: string;
  envLiriHome?: string | null;
  envLiriDataDir?: string | null;
  /** P3（2026-12-05）：`?stats=1` 时的体积预估 */
  dataStats?: {
    bytes: number;
    files: number;
    entries?: number;
    truncated?: boolean;
    errors?: string[];
    topLevel?: Array<{ name: string; bytes: number; files: number }>;
    estimatedSeconds?: number;
  } | null;
}
interface SetDataDirectoryResponse {
  success: boolean;
  message: string;
  directory: string;
  /** P1-7（2026-12-05）：目录已切换，但运行中的 DB/日志仍指向旧目录 ⇒ 需重启才完全生效 */
  requiresRestart?: boolean;
  /** P3（2026-12-05）：旧目录清理已登记（下次启动执行） */
  cleanupScheduled?: boolean;
  cleanupMode?: "deferred" | "immediate";
  cleanupError?: string;
  migration?: {
    copied: number;
    skipped: number;
    errors: string[];
    cleaned?: number;
    cleanedErrors?: string[];
  };
}

/** 项目存放位置 API 响应（P2，2026-11-03） */
interface ProjectsDirectoryResponse {
  currentDirectory: string;
  configuredDirectory: string | null;
  defaultDirectory: string;
  envProjectsDir?: string | null;
}

/** 侧边栏选中项持久化 */
const SETTINGS_PAGE_ACTIVE_NAV_KEY = "liri-settings-active-nav";

/** Base 简单视角导航项（U3：换大脑+外观=config / 通知 / 语音 / 我的信息） */
const SIMPLE_NAV_ITEMS = new Set(["config", "notifications", "voice", "user"]);

/** 简单视角导航标签白话覆盖（U1：值 = i18n terms.plain 的 key；K6 补齐 voice/user） */
const SIMPLE_NAV_PLAIN: Record<string, string> = {
  config: "terms.plain.brain", // 常规设置 → 换大脑
  notifications: "terms.plain.reminder", // 通知 → 提醒
  voice: "terms.plain.mic", // 语音设置 → 麦克风/说话
  user: "terms.plain.me", // 用户身份 → 我的信息
};

function getPersistedNav(fallback: string): string {
  try {
    const s = localStorage.getItem(SETTINGS_PAGE_ACTIVE_NAV_KEY);
    if (s && ALL_NAV_ITEMS.some((n) => n.id === s)) return s;
  } catch {
    /* ignore */
  }
  return fallback;
}

function SettingsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { config, setConfig } = useConfigStore();
  const enterModule = useRootStore((s) => s.enterModule);
  const leaveModule = useRootStore((s) => s.leaveModule);
  useEffect(() => {
    enterModule({ moduleType: "system" });
    return () => leaveModule();
  }, [enterModule, leaveModule]);

  // D-f：深链 ?nav=<id> 优先于 localStorage（通知中心/工作台可直达子页面）
  const [activeNav, setActiveNav] = useState(() => {
    const fromUrl = searchParams.get("nav");
    if (fromUrl && ALL_NAV_ITEMS.some((n) => n.id === fromUrl)) return fromUrl;
    return getPersistedNav("config");
  });
  /** 视图模式（U3）：base 默认简单视角，pro 恒高级；用户可手动切换（localStorage 持久化） */
  const [viewMode, setViewMode] = useState<"simple" | "advanced">(() => {
    try {
      const stored = localStorage.getItem("liri-settings-view-mode");
      if (stored === "simple" || stored === "advanced") return stored;
    } catch {
      /* ignore */
    }
    return getCurrentTier() === "pro" ? "advanced" : "simple";
  });
  const switchViewMode = (mode: "simple" | "advanced") => {
    setViewMode(mode);
    try {
      localStorage.setItem("liri-settings-view-mode", mode);
    } catch {
      /* ignore */
    }
  };
  /** 简单视角下持久化的高级 nav 项不可见 → 回退 config（避免空白页） */
  const effectiveNav =
    viewMode === "simple" && !SIMPLE_NAV_ITEMS.has(activeNav)
      ? "config"
      : activeNav;
  /** U1：简单视角用白话术语覆盖 nav 标签（换大脑/本月花费/提醒） */
  const navLabel = (item: { id: string; labelKey: string }) =>
    viewMode === "simple" && SIMPLE_NAV_PLAIN[item.id]
      ? t(SIMPLE_NAV_PLAIN[item.id])
      : t(item.labelKey);
  const [backendStatus, setBackendStatus] = useState<BackendStatus>({
    running: false,
    port: null,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backendPort, setBackendPort] = useState(String(DEFAULT_BACKEND_PORT));
  const [portSaved, setPortSaved] = useState(false);
  const [dataDirectory, setDataDirectory] = useState("");
  const [configuredDirectory, setConfiguredDirectory] = useState<string | null>(
    null,
  );
  const [defaultDirectory, setDefaultDirectory] = useState("");
  const [dataDirSaved, setDataDirSaved] = useState(false);
  const [dataDirRequiresRestart, setDataDirRequiresRestart] = useState(false);
  // P3（2026-12-05）：迁移体积预估 + 旧目录清理（默认保留旧目录）
  const [dataDirStats, setDataDirStats] = useState<{
    bytes: number;
    files: number;
    truncated?: boolean;
    topLevel?: Array<{ name: string; bytes: number; files: number }>;
    estimatedSeconds?: number;
  } | null>(null);
  const [dataDirStatsLoading, setDataDirStatsLoading] = useState(false);
  const [cleanupOldDirectory, setCleanupOldDirectory] = useState(false);
  const [cleanupMode, setCleanupMode] = useState<"deferred" | "immediate">(
    "deferred",
  );
  const [dataDirCleanupScheduled, setDataDirCleanupScheduled] = useState(false);
  const [dataDirError, setDataDirError] = useState<string | null>(null);
  const [migrateData, setMigrateData] = useState(true);
  const [migrating, setMigrating] = useState(false);
  const [migrationResult, setMigrationResult] = useState<{
    copied: number;
    skipped: number;
    errors: string[];
    cleaned?: number;
    cleanedErrors?: string[];
  } | null>(null);
  const [envLiriHome, setEnvLiriHome] = useState<string | null>(null);
  const [envLiriDataDir, setEnvLiriDataDir] = useState<string | null>(null);
  // P2（2026-11-03）：项目存放位置（项目工作区根）—— 与数据目录各自独立
  const [projectsDirectory, setProjectsDirectory] = useState("");
  const [projectsConfiguredDirectory, setProjectsConfiguredDirectory] =
    useState<string | null>(null);
  const [projectsDefaultDirectory, setProjectsDefaultDirectory] = useState("");
  const [envProjectsDir, setEnvProjectsDir] = useState<string | null>(null);
  const [projectsSaved, setProjectsSaved] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const isDark = config.theme === "dark";

  /** 导航切换（D-f：同步 ?nav= URL，支持深链与浏览器前进后退） */
  const switchNav = (id: string) => {
    setActiveNav(id);
    try {
      localStorage.setItem(SETTINGS_PAGE_ACTIVE_NAV_KEY, id);
    } catch {
      /* ignore */
    }
    setSearchParams({ nav: id }, { replace: true });
  };

  /** 2026-12-21：切换设置子页时复位主内容滚动（原实现沿用上一页 scrollTop ⇒ 新页从中间开始、标题被顶栏遮住） */
  const mainRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [effectiveNav]);

  // ── 初始化 ──
  useEffect(() => {
    loadPersistedPort();
    loadDataDirectory();
    loadProjectsDirectory();
    checkBackendStatus();
    const iv = setInterval(checkBackendStatus, 5000);
    return () => clearInterval(iv);
  }, []);

  // ── 数据目录 ──
  const loadDataDirectory = async () => {
    try {
      const r = await http.get<DataDirectoryResponse>(
        "/v1/settings/data-directory",
      );
      if (r) {
        setDataDirectory(r.currentDirectory || "");
        setConfiguredDirectory(r.configuredDirectory || null);
        setDefaultDirectory(r.defaultDirectory || "");
        if ("envLiriHome" in r) setEnvLiriHome(r.envLiriHome ?? null);
        if ("envLiriDataDir" in r) setEnvLiriDataDir(r.envLiriDataDir ?? null);
      }
    } catch {
      /* ignore */
    }
  };
  /** P3（2026-12-05）：按需统计数据目录体积（仅打开数据目录面板时调用） */
  const loadDataDirectoryStats = useCallback(async () => {
    setDataDirStatsLoading(true);
    try {
      const r = await http.get<DataDirectoryResponse>(
        "/v1/settings/data-directory?stats=1",
      );
      const s = r?.dataStats;
      setDataDirStats(
        s
          ? {
              bytes: s.bytes,
              files: s.files,
              truncated: s.truncated,
              topLevel: s.topLevel,
              estimatedSeconds: s.estimatedSeconds,
            }
          : null,
      );
    } catch {
      /* ignore — 体积预估失败不影响目录设置 */
      setDataDirStats(null);
    } finally {
      setDataDirStatsLoading(false);
    }
  }, []);
  const handleSaveDataDirectory = async () => {
    if (!dataDirectory.trim()) {
      setDataDirError(t("settings.dataDirRequired"));
      return;
    }
    setDataDirSaved(false);
    setDataDirError(null);
    setMigrationResult(null);
    setDataDirCleanupScheduled(false);
    setMigrating(migrateData);
    try {
      const r = await http.put<SetDataDirectoryResponse>(
        "/v1/settings/data-directory",
        {
          directory: dataDirectory,
          migrate: migrateData,
          cleanupOldDirectory,
          cleanupMode,
        },
      );
      if (r?.success) {
        setConfiguredDirectory(dataDirectory);
        setDataDirSaved(true);
        setDataDirRequiresRestart(Boolean(r.requiresRestart));
        setDataDirCleanupScheduled(Boolean(r.cleanupScheduled));
        if (r.migration) setMigrationResult(r.migration);
        setTimeout(() => {
          setDataDirSaved(false);
          setMigrationResult(null);
        }, 8000);
      }
    } catch (e) {
      const err = e as {
        response?: { data?: { error?: { message?: string } } };
      };
      setDataDirError(
        err.response?.data?.error?.message || t("settings.dataDirSaveFailed"),
      );
    } finally {
      setMigrating(false);
    }
  };
  const handleResetDataDirectory = async () => {
    try {
      const r = await http.put<SetDataDirectoryResponse>(
        "/v1/settings/data-directory",
        {
          directory: defaultDirectory,
          migrate: migrateData,
        },
      );
      setDataDirectory(defaultDirectory);
      setConfiguredDirectory(null);
      setDataDirSaved(true);
      setDataDirRequiresRestart(Boolean(r?.requiresRestart));
      setDataDirCleanupScheduled(false);
      setTimeout(() => setDataDirSaved(false), 3000);
    } catch {
      /* ignore */
    }
  };

  // ── 项目存放位置（P2，2026-11-03）──
  const loadProjectsDirectory = async () => {
    try {
      const r = await http.get<ProjectsDirectoryResponse>(
        "/v1/settings/projects-directory",
      );
      if (r) {
        setProjectsDirectory(r.configuredDirectory || "");
        setProjectsConfiguredDirectory(r.configuredDirectory || null);
        setProjectsDefaultDirectory(r.defaultDirectory || "");
        setEnvProjectsDir(r.envProjectsDir ?? null);
      }
    } catch {
      /* ignore */
    }
  };
  const handleSaveProjectsDirectory = async () => {
    setProjectsSaved(false);
    setProjectsError(null);
    try {
      // 空串 ⇒ 后端按"恢复默认"处理（删除设置键，不删文件）
      const r = await http.put<{
        success?: boolean;
        configuredDirectory?: string | null;
      }>("/v1/settings/projects-directory", {
        directory: projectsDirectory.trim(),
      });
      if (r) {
        setProjectsConfiguredDirectory(r.configuredDirectory ?? null);
        if (!r.configuredDirectory) setProjectsDirectory("");
        setProjectsSaved(true);
        setTimeout(() => setProjectsSaved(false), 8000);
      }
    } catch (e) {
      const err = e as {
        response?: { data?: { error?: { message?: string } } };
      };
      setProjectsError(
        err.response?.data?.error?.message ||
          t("settings.projectsDirSaveFailed"),
      );
    }
  };
  const handleResetProjectsDirectory = async () => {
    try {
      await http.put("/v1/settings/projects-directory", { directory: "" });
      setProjectsDirectory("");
      setProjectsConfiguredDirectory(null);
      setProjectsSaved(true);
      setTimeout(() => setProjectsSaved(false), 3000);
    } catch {
      /* ignore */
    }
  };

  // ── 端口 ──
  const loadPersistedPort = async () => {
    try {
      const a = await appConfigService.get();
      setBackendPort(String(a.httpPort));
    } catch {
      /* ignore */
    }
  };
  const handleSavePort = async () => {
    const port = parseInt(backendPort, 10);
    if (isNaN(port) || port < 1024 || port > 65535) {
      setError(t("settings.portRangeInvalid"));
      return;
    }
    setPortSaved(false);
    setError(null);
    try {
      // P0-0 端口校准（2026-08-27）：设置页保存即"用户显式设置"，
      // 置 httpPortUserSet=true 使其在下次启动时生效（否则后端事实来源 18990 优先）
      await appConfigService.set({
        ...(await appConfigService.get()),
        httpPort: port,
        httpPortUserSet: true,
      });
      setBackendUrlPort(port);
      if (
        typeof window !== "undefined" &&
        ("__TAURI__" in window || "__TAURI_INTERNALS__" in window)
      ) {
        try {
          const c = await import("@tauri-apps/api/core");
          if (c && typeof c.invoke === "function")
            await c.invoke("set_backend_port", { port });
        } catch {
          /* ignore */
        }
      }
      setPortSaved(true);
      setTimeout(() => setPortSaved(false), 3000);
    } catch (e) {
      setError(String(e));
    }
  };

  // ── 后端 ──
  const checkBackendStatus = async () => {
    try {
      const s = await chatService.getBackendStatus();
      setBackendStatus(s);
      if (s.port) setBackendPort(String(s.port));
    } catch {
      setBackendStatus({ running: false, port: null });
    }
  };
  const handleStartBackend = async () => {
    setLoading(true);
    setError(null);
    try {
      await chatService.startBackend();
      await checkBackendStatus();
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };
  const handleStopBackend = async () => {
    setLoading(true);
    setError(null);
    try {
      await chatService.stopBackend();
      await checkBackendStatus();
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  const toggleTheme = () => setConfig("theme", isDark ? "light" : "dark");

  return (
    <div className="flex flex-1 min-w-0 h-full bg-gray-50 dark:bg-gray-900">
      {/* ── 左侧导航 ── */}
      <aside className="w-52 flex-shrink-0 overflow-y-auto border-r border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
        <div className="px-4 pt-5 pb-3">
          <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
            {t("settings.title")}
          </h2>
        </div>
        <nav className="pb-6">{renderSidebar()}</nav>
      </aside>

      {/* ── 右侧主内容区（居中显示）── */}
      <main
        ref={mainRef}
        className="flex-1 min-w-0 overflow-y-auto bg-white dark:bg-gray-800"
      >
        {/* 当前页面标题栏 */}
        <div className="sticky top-0 z-10 px-6 py-3 border-b border-gray-200 dark:border-gray-700 bg-white/95 dark:bg-gray-800/95 backdrop-blur-sm">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400">
              {t("settings.title")}
              <span className="mx-1.5 text-gray-300 dark:text-gray-600">/</span>
              <span className="text-gray-900 dark:text-gray-100">
                {(() => {
                  for (const group of NAV_GROUPS) {
                    const item = group.items.find((i) => i.id === effectiveNav);
                    if (item) return navLabel(item);
                  }
                  return "";
                })()}
              </span>
            </h2>
            {/* U3：视图模式切换（恒显示；pro 默认高级视角，用户可手动切回简单视角） */}
            <button
              onClick={() =>
                switchViewMode(viewMode === "simple" ? "advanced" : "simple")
              }
              className="px-3 py-1.5 text-xs rounded-lg border transition-colors border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
            >
              {viewMode === "simple"
                ? t("settings.advancedMode")
                : t("settings.simpleMode")}
            </button>
          </div>
        </div>
        <div className="max-w-4xl mx-auto">
          {/* 页面标题 */}
          {(() => {
            for (const group of NAV_GROUPS) {
              const item = group.items.find((i) => i.id === effectiveNav);
              if (item) {
                return (
                  <div className="px-6 pt-6 pb-4">
                    <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">
                      {navLabel(item)}
                    </h1>
                    {(() => {
                      const descKey = PAGE_DESCRIPTION_KEYS[effectiveNav];
                      const desc = descKey ? t(descKey) : undefined;
                      return desc ? (
                        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                          {desc}
                        </p>
                      ) : null;
                    })()}
                    {(() => {
                      const link = CROSS_LINK_ENTRIES[effectiveNav];
                      if (!link) return null;
                      return (
                        <button
                          type="button"
                          onClick={() => {
                            // 设置常以抽屉形式打开：先收起再跳转，避免抽屉盖住目标页
                            useSettingsPanelStore.getState().closePanel();
                            navigate(link.path);
                          }}
                          className="mt-2 inline-flex items-center gap-1 rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 transition-colors hover:border-blue-400 hover:text-blue-600 dark:border-gray-600 dark:text-gray-300"
                        >
                          {t("settings.relatedEntry")}：{t(link.labelKey)} →
                        </button>
                      );
                    })()}
                  </div>
                );
              }
            }
            return null;
          })()}
          {renderContent()}
        </div>
      </main>
    </div>
  );

  function renderSidebar() {
    return NAV_GROUPS.map((group) => (
      <div key={group.id} className="mb-2">
        {/* 分组标题 */}
        <div className="px-4 pt-3 pb-1">
          <span
            className={`inline-block px-2 py-0.5 text-xs font-medium rounded-full ${group.badgeClass}`}
          >
            {t(group.labelKey)}
          </span>
        </div>
        {/* 分组导航项 */}
        {group.items.map((item) => {
          // U3：简单视角只显示 Base 核心项
          if (viewMode === "simple" && !SIMPLE_NAV_ITEMS.has(item.id)) {
            return null;
          }
          const isActive = effectiveNav === item.id;
          const IconComponent = item.icon;
          return (
            <button
              key={item.id}
              onClick={() => switchNav(item.id)}
              className={`w-full flex items-center gap-2.5 px-4 py-2 text-sm transition-colors text-left ${
                isActive
                  ? "bg-blue-50 dark:bg-blue-900/20 text-blue-600 dark:text-blue-400 font-medium border-r-2 border-blue-500"
                  : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700 hover:text-gray-900 dark:hover:text-gray-200"
              }`}
            >
              <IconComponent size={18} />
              <span className="truncate">{navLabel(item)}</span>
            </button>
          );
        })}
      </div>
    ));
  }

  function renderContent() {
    switch (effectiveNav) {
      case "pdca-review":
        return <PDCAReviewSettingsPanel />;
      case "config":
        return (
          <>
            <AppearancePanel
              isDark={isDark}
              config={config}
              setConfig={setConfig}
              toggleTheme={toggleTheme}
              collapsible
            />
            {viewMode === "simple" ? null : (
              <BackendServicePanel
                isDark={isDark}
                backendStatus={backendStatus}
                backendPort={backendPort}
                setBackendPort={setBackendPort}
                handleSavePort={handleSavePort}
                portSaved={portSaved}
                error={error}
                loading={loading}
                handleStopBackend={handleStopBackend}
                handleStartBackend={handleStartBackend}
                checkBackendStatus={checkBackendStatus}
                collapsible
              />
            )}
            <AIConfigPanel isDark={isDark} collapsible />
            {/* U3：简单视角隐藏高级配置（功能开关/本地 Agent/自动更新/通知），走"高级设置" */}
            {viewMode === "simple" ? null : (
              <>
                <FeatureFlagsPanel
                  isDark={isDark}
                  collapsible
                  features={
                    {
                      autoCompact: true,
                      showTurnDuration: true,
                      fileCheckpointing: true,
                      terminalProgressBar: true,
                      showStatusInTerminalTab: false,
                      respectGitignore: true,
                      copyFullResponse: false,
                      todoEnabled: true,
                      showExpandedTodos: false,
                      // 与后端 `FEATURE_FLAGS.ALWAYSON`（默认开）一致：
                      // 未写过该键时不得显示"关"，否则"显示关、实际在跑"（2026-11-03）
                      alwaysOn: true,
                      // O1-1 / #2934：长任务自动接管 opt-out（后端读 settings.longTaskAutoEscalation，默认开）
                      longTaskAutoEscalation:
                        typeof config["settings.longTaskAutoEscalation"] ===
                        "boolean"
                          ? (config[
                              "settings.longTaskAutoEscalation"
                            ] as boolean)
                          : true,
                      // 2026-11-16：与后端 `FEATURE_FLAGS.SELF_VERIFY_PATTERN`（已翻转为默认开，用户裁定）一致；
                      // 开启后验证线路（自校验 / 多轮精修）在命中 verify/refine 意图的回合真正生效
                      selfVerifyPattern: true,
                      // 2026-11-03：与后端 `FEATURE_FLAGS.COMPETITIVE_STRATEGY`（默认关）一致
                      competitiveStrategy: false,
                      // 2026-11-16：与后端 `FEATURE_FLAGS.TOOL_DISCLOSURE_STRICT` / `SWARM_VERIFY_RETRY`（均默认开）一致；
                      // 这两项是翻转后的「用户可关」回退路径（后端经 `resolveFeatureGate` 读取）
                      toolDisclosureStrict: true,
                      swarmVerifyRetry: true,
                      // 2026-11-16：启动期续跑三项（后端均默认开）；关闭后下次启动不再扫描，
                      // 已登记的唤醒也会在触发前二次校验时作废
                      planStartupResume: true,
                      planSystemResume: true,
                      goalStartupResume: true,
                      // 2026-11-21：两个 GUI 工具后端默认 `false`（高风险）⇒ 设置页如实显示"关"
                      browser: false,
                      computerUse: false,
                      // 2026-11-21（P2）：新增能力包开关，与后端 `TOOL_PACK_*` 默认开一致
                      toolPackDesktop: true,
                      toolPackKnowledge: true,
                      toolPackWeb: true,
                      toolPackCode: true,
                      // 合并而非整体替换：`config.features` 缺键时保留上述默认
                      ...((config.features as Record<string, unknown>) || {}),
                    } as unknown as Parameters<
                      typeof FeatureFlagsPanel
                    >[0]["features"]
                  }
                  onUpdate={(u) => {
                    // O1-1：长任务 opt-out 写后端真实读取的 settings.longTaskAutoEscalation（非 features.*）
                    const {
                      longTaskAutoEscalation,
                      ...featureUpdates
                    } = u as Partial<
                      Parameters<typeof FeatureFlagsPanel>[0]["features"]
                    >;
                    if (longTaskAutoEscalation !== undefined) {
                      void setConfig(
                        "settings.longTaskAutoEscalation",
                        longTaskAutoEscalation
                      );
                    }
                    if (Object.keys(featureUpdates).length > 0) {
                      void setConfig("features", {
                        ...((config.features as object) || {}),
                        ...featureUpdates,
                      });
                    }
                  }}
                />
                {/* 2026-11-03 P0：自主执行运行预算（默认与后端 DEFAULT_AUTONOMY_LIMITS 一致） */}
                <AutonomyLimitsPanel
                  isDark={isDark}
                  collapsible
                  limits={
                    {
                      timeoutMinutes: 45,
                      maxToolCalls: 400,
                      dailyBudget: 8,
                      cooldownMinutes: 30,
                      ...((config["autonomy.limits"] as
                        Partial<AutonomyLimitsValue> | undefined) || {}),
                    } as AutonomyLimitsValue
                  }
                  onUpdate={(patch) =>
                    setConfig("autonomy.limits", {
                      ...((config["autonomy.limits"] as object) || {}),
                      ...patch,
                    })
                  }
                />
                <AutoUpdatePanel
                  isDark={isDark}
                  collapsible
                  autoUpdate={
                    (config.autoUpdate as {
                      enabled: boolean;
                      checkIntervalMs: number;
                      channel: "stable" | "beta";
                      checkOnStartup: boolean;
                      verbose: boolean;
                    }) || {
                      enabled: true,
                      checkIntervalMs: 86400000,
                      channel: "stable",
                      checkOnStartup: true,
                      verbose: false,
                    }
                  }
                  onUpdate={(u) =>
                    setConfig("autoUpdate", {
                      ...((config.autoUpdate as object) || {}),
                      ...u,
                    })
                  }
                />
                <NotificationsPanel
                  isDark={isDark}
                  collapsible
                  notifications={
                    ((config.notifications as Record<string, unknown>) || {
                      preferredChannel: "auto",
                      idleThresholdMs: 60000,
                      taskCompleteEnabled: true,
                      inputNeededEnabled: true,
                      agentPushEnabled: true,
                      dndEnabled: false,
                      dndStartHour: 22,
                      dndEndHour: 8,
                      categoryBadges: {
                        approval: true,
                        todo: true,
                        system: true,
                        mention: true,
                      },
                      desktopNotifyMinUnread: 1,
                    }) as unknown as Parameters<
                      typeof NotificationsPanel
                    >[0]["notifications"]
                  }
                  onUpdate={(u) =>
                    setConfig("notifications", {
                      ...((config.notifications as object) || {}),
                      ...u,
                    })
                  }
                />
              </>
            )}
          </>
        );
      case "notifications":
        return (
          <NotificationsPanel
            isDark={isDark}
            notifications={
              ((config.notifications as Record<string, unknown>) || {
                preferredChannel: "auto",
                idleThresholdMs: 60000,
                taskCompleteEnabled: true,
                inputNeededEnabled: true,
                agentPushEnabled: true,
                dndEnabled: false,
                dndStartHour: 22,
                dndEndHour: 8,
                categoryBadges: {
                  approval: true,
                  todo: true,
                  system: true,
                  mention: true,
                },
                desktopNotifyMinUnread: 1,
              }) as unknown as Parameters<
                typeof NotificationsPanel
              >[0]["notifications"]
            }
            onUpdate={(u) =>
              setConfig("notifications", {
                ...((config.notifications as object) || {}),
                ...u,
              })
            }
          />
        );
      case "router":
        return (
          <RouterConfigPanel
            isDark={isDark}
            config={config}
            setConfig={setConfig}
          />
        );
      case "soul":
        return <SoulPanel isDark={isDark} />;
      case "user":
        return <UserPanel isDark={isDark} />;
      case "trusted-workspaces":
        return <TrustIsolationPanel isDark={isDark} />;
      case "custom-rules":
        return <CustomRulesPanel isDark={isDark} />;
      case "estop":
        return <EstopPanel isDark={isDark} collapsible />;
      case "voice":
        return <VoiceSettings isDark={isDark} />;
      case "llama":
        return <LlamaConfigPanel isDark={isDark} />;
      case "ollama":
        return <OllamaConfigPanel isDark={isDark} />;
      case "office":
        return <OfficeProjectSettingsPanel isDark={isDark} />;
      case "data-dir":
        return (
          <DataStoragePanel
            isDark={isDark}
            configuredDirectory={configuredDirectory}
            defaultDirectory={defaultDirectory}
            dataDirectory={dataDirectory}
            envLiriHome={envLiriHome}
            envLiriDataDir={envLiriDataDir}
            setDataDirectory={setDataDirectory}
            dataDirError={dataDirError}
            dataDirSaved={dataDirSaved}
            dataDirRequiresRestart={dataDirRequiresRestart}
            dataDirStats={dataDirStats}
            dataDirStatsLoading={dataDirStatsLoading}
            loadDataDirStats={loadDataDirectoryStats}
            cleanupOldDirectory={cleanupOldDirectory}
            setCleanupOldDirectory={setCleanupOldDirectory}
            cleanupMode={cleanupMode}
            setCleanupMode={setCleanupMode}
            dataDirCleanupScheduled={dataDirCleanupScheduled}
            migrateData={migrateData}
            setMigrateData={setMigrateData}
            migrating={migrating}
            migrationResult={migrationResult}
            handleSaveDataDirectory={handleSaveDataDirectory}
            handleResetDataDirectory={handleResetDataDirectory}
            projectsDirectory={projectsDirectory}
            projectsConfiguredDirectory={projectsConfiguredDirectory}
            projectsDefaultDirectory={projectsDefaultDirectory}
            envProjectsDir={envProjectsDir}
            setProjectsDirectory={setProjectsDirectory}
            projectsError={projectsError}
            projectsSaved={projectsSaved}
            handleSaveProjectsDirectory={handleSaveProjectsDirectory}
            handleResetProjectsDirectory={handleResetProjectsDirectory}
          />
        );
      case "ingest":
        return <KnowledgeIngestPanel isDark={isDark} />;
      case "vfs":
        return <VfsMountsPanel isDark={isDark} />;
      case "tools":
        return <ToolsPanel isDark={isDark} />;
      case "harness":
        return (
          <HarnessPolicyPanel
            isDark={isDark}
            onOpenTools={() => switchNav("tools")}
          />
        );
      case "modules":
        return <ModulesPanel isDark={isDark} />;
      case "memory":
        return (
          <div className="p-6">
            <MemoryPage />
          </div>
        );
      default:
        return null;
    }
  }
}

export default SettingsPage;
