/**
 * 工作台页（路由 `/workbench`）—— 全站功能目录
 *
 * 2026-10-22 改造（用户反馈："30 个功能铺开，眼睛看花也找不到对应功能"）：
 * - **搜索优先**：顶部输入即筛（标题 + id + 同义词）—— 补上"记得名字就能直达"这条路径；
 * - **最近使用**：本地记录最近 6 个入口，不预设固定置顶（用真实使用频率代替主观猜测）；
 * - **分组默认收起**：只展开第一组，其余组显示条目数按需展开
 *   —— 一屏可见的选择从 30 项降到「1 组卡片 + 3 行组标题」；
 * - 侧栏 / 移动底栏的「工作台」不再内联展开 30 项抽屉，统一落到本页（一处工作面）。
 *
 * 数据来源：`@/config/navRegistry`（与侧栏/首页/移动端底栏共用同一份定义，单一事实来源）。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";
import { useShallow } from "zustand/shallow";
import { useRootStore } from "@/stores/root-store";
import { selectEnabledModules } from "@/stores/selectors";
import { toastWarning } from "@/stores/toastStore";
import {
  toEnabledModuleIds,
  workbenchGroups,
  type NavEntry,
  type WorkbenchGroupId,
} from "@/config/navRegistry";
import { createLogger } from "@/utils/logger";
import { useHighFrequencyNavStore } from "@/stores/highFrequencyNavStore";
import { PreviewBadge } from "../common/PreviewBadge";
import HighFrequencyCustomizer from "./HighFrequencyCustomizer";
import InstalledExtensionsPanel, {
  type InstalledExtensionItem,
} from "./InstalledExtensionsPanel";
import OfficialPacksPanel from "./OfficialPacksPanel";
import {
  syncInstalledExtensionModules,
  syncInstalledExtensionNavEntries,
  type InstalledExtensionNavInfo,
} from "@/config/installedExtensionNav";
import ExtensionDiagnosticsPanel, {
  type ExtensionDiagnosticsSnapshot,
} from "./ExtensionDiagnosticsPanel";
import ExtensionFeedbackPreviewPanel from "./ExtensionFeedbackPreviewPanel";
import ExtensionSignatureReviewPanel from "./ExtensionSignatureReviewPanel";
import ExtensionFeedbackInboxPanel from "./ExtensionFeedbackInboxPanel";
import ExtensionSourceInstallPanel from "./ExtensionSourceInstallPanel";

const logger = createLogger("components:workbench:directory");

/** 最近使用（本地记录，最多 6 条）。只存 id，标题始终以 navRegistry 为准 */
const RECENT_STORAGE_KEY = "liri.workbench.recent";
const RECENT_MAX = 6;

/**
 * 搜索同义词：只补"用户会说、但标题里没有"的词（中英混排常见）。
 * 标题本身与 `id` 已参与匹配，此处不再重复维护名称。
 */
const SEARCH_ALIASES: Record<string, string[]> = {
  "wb-agent": ["智能体", "agent"],
  "wb-council": ["角色", "role"],
  "wb-evals": ["评测", "消融", "ablation", "eval"],
  "wb-cron": ["定时", "计划", "循环", "自动化", "schedule", "loop"],
  "wb-office": ["办公", "文档", "邮件", "日历", "office"],
  "wb-media": ["媒体", "图片", "视频", "media"],
  projects: ["项目", "project"],
  "notebook-notes": ["笔记", "note", "notes"],
  knowledge: ["知识库", "knowledge"],
  "wb-models": ["模型", "供应商", "provider", "model"],
  "wb-skills": ["技能", "skill"],
  "wb-files": ["文件", "目录", "file"],
  "wb-mcp": ["工具", "mcp"],
  "wb-plugins": ["插件", "plugin"],
  "wb-channels": ["渠道", "接入", "微信", "飞书", "channel"],
  "wb-permissions": ["权限", "授权", "permission"],
  "wb-apikeys": ["密钥", "凭据", "key", "token"],
  "wb-oauth": ["登录", "授权", "oauth"],
  "wb-usage": ["用量", "成本", "花费", "计费", "token", "cost"],
  "wb-logs": ["日志", "排查", "log"],
  "wb-sandbox": ["沙箱", "隔离", "sandbox"],
  "wb-security": ["安全", "审计", "security"],
  "wb-terminal": ["终端", "命令行", "shell", "terminal"],
  "wb-help": ["帮助", "快捷键", "help"],
  "wb-user": ["账户", "个人", "profile"],
};

/** 读取最近使用（本地记录可能被旧版本写坏 ⇒ 按边界输入校验，失败即空） */
function readRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value): value is string => typeof value === "string")
      .slice(0, RECENT_MAX);
  } catch (err) {
    logger.warn("最近使用记录读取失败（按空处理）", { error: String(err) });
    return [];
  }
}

function writeRecent(ids: string[]): void {
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(ids));
  } catch (err) {
    logger.warn("最近使用记录写入失败（仅影响下次进入的记忆）", {
      error: String(err),
    });
  }
}

/** 是否命中查询：多关键词按 AND，标题 / id / 同义词任一包含即算 */
function matchesQuery(
  entry: NavEntry,
  label: string,
  tokens: string[],
): boolean {
  if (tokens.length === 0) return true;
  const haystack = [label, entry.id, ...(SEARCH_ALIASES[entry.id] ?? [])]
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function mapInstalledExtensions(
  rawExtensions: unknown[],
): InstalledExtensionItem[] {
  return rawExtensions
    .filter(
      (raw): raw is Record<string, unknown> =>
        Boolean(raw) && typeof raw === "object",
    )
    .map((raw) => {
      const source: InstalledExtensionItem["source"] =
        raw.source === "marketplace"
          ? "marketplace"
          : raw.source === "builtin"
            ? "builtin"
            : "local";
      return {
        id: String(raw.id ?? ""),
        name: String(raw.name ?? raw.id ?? ""),
        version: String(raw.version ?? ""),
        source,
        enabled: raw.enabled === true,
        capabilities: Array.isArray(raw.capabilities)
          ? raw.capabilities.map(String)
          : [],
        permissions: Array.isArray(raw.permissions)
          ? raw.permissions.map(String)
          : [],
      };
    })
    .filter((item) => item.id);
}

export default function WorkbenchDirectoryPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // §4.3-7：为当前页对应条目补 aria-current（与侧栏/底栏同一语义）
  const { pathname } = useLocation();
  // §4.3-6：组内条目需过模块门控（base 档隐藏 pro 模块），集合由 selectEnabledModules 派生
  const enabledModules = useRootStore(useShallow(selectEnabledModules));
  const currentSessionId = useRootStore(
    useShallow((state) => state.currentSessionId),
  );
  const groups = useMemo(
    () =>
      workbenchGroups(toEnabledModuleIds(enabledModules)).filter(
        (group) => group.items.length > 0,
      ),
    [enabledModules],
  );

  const [query, setQuery] = useState("");
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecent());
  const [installedExtensions, setInstalledExtensions] = useState<
    InstalledExtensionItem[]
  >([]);
  const [extensionDiagnostics, setExtensionDiagnostics] =
    useState<ExtensionDiagnosticsSnapshot | null>(null);
  const [catalogSizes, setCatalogSizes] = useState<Record<string, number>>({});

  const refreshInstalledExtensions = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch("/v1/app/info");
      if (!response.ok) return;
      const info = (await response.json()) as { extensions?: unknown[] };
      if (!Array.isArray(info.extensions)) return;
      setInstalledExtensions(mapInstalledExtensions(info.extensions));
      const extensions = info.extensions as InstalledExtensionNavInfo[];
      syncInstalledExtensionNavEntries(extensions);
      syncInstalledExtensionModules(extensions, useRootStore.getState());
      window.dispatchEvent(
        new CustomEvent("liri:extensions-updated", {
          detail: { extensions: info.extensions },
        }),
      );
      const diagnosticsResponse = await fetch("/v1/extensions/diagnostics");
      if (diagnosticsResponse.ok) {
        const diagnosticsData = (await diagnosticsResponse.json()) as {
          diagnostics?: ExtensionDiagnosticsSnapshot;
        };
        if (diagnosticsData.diagnostics) {
          setExtensionDiagnostics(diagnosticsData.diagnostics);
        }
      }
    } catch (err) {
      logger.warn("扩展列表刷新失败", { error: String(err) });
    }
  }, []);

  const toggleInstalledExtension = useCallback(
    async (id: string, enable: boolean): Promise<void> => {
      const action = enable ? "enable" : "disable";
      try {
        const response = await fetch(
          `/v1/extensions/official/${encodeURIComponent(id)}/${action}`,
          { method: "POST" },
        );
        if (!response.ok) {
          logger.warn("扩展启停失败", { id, action, status: response.status });
          toastWarning(`扩展${enable ? "启用" : "禁用"}失败`);
          return;
        }
        await refreshInstalledExtensions();
      } catch (err) {
        logger.warn("扩展启停请求失败", { id, action, error: String(err) });
        toastWarning(`扩展${enable ? "启用" : "禁用"}请求失败`);
      }
    },
    [refreshInstalledExtensions],
  );

  const uninstallInstalledExtension = useCallback(
    async (id: string, purgeData = false): Promise<void> => {
      if (!window.confirm(`确认卸载扩展 ${id}？`)) return;
      try {
        const response = await fetch(
          `/v1/extensions/official/${encodeURIComponent(id)}/uninstall`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ purgeData }),
          },
        );
        if (!response.ok) {
          logger.warn("扩展卸载失败", { id, status: response.status });
          toastWarning("扩展卸载失败");
          return;
        }
        await refreshInstalledExtensions();
      } catch (err) {
        logger.warn("扩展卸载请求失败", { id, error: String(err) });
        toastWarning("扩展卸载请求失败");
      }
    },
    [refreshInstalledExtensions],
  );

  const runOfficialAction = useCallback(
    async (id: string, action: "update" | "rollback"): Promise<void> => {
      const label = action === "update" ? "更新" : "回滚";
      if (!window.confirm(`确认${label}扩展 ${id}？`)) return;
      try {
        const response = await fetch(
          `/v1/extensions/official/${encodeURIComponent(id)}/${action}`,
          { method: "POST" },
        );
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          logger.warn("扩展操作失败", {
            id,
            action,
            status: response.status,
            message: body?.error?.message,
          });
          toastWarning(
            `扩展${action === "update" ? "更新" : "回滚"}失败：${
              body?.error?.message ?? `HTTP ${response.status}`
            }`,
          );
          return;
        }
        await refreshInstalledExtensions();
      } catch (err) {
        logger.warn("扩展操作请求失败", {
          id,
          action,
          error: String(err),
        });
        toastWarning(`扩展${action === "update" ? "更新" : "回滚"}请求失败`);
      }
    },
    [refreshInstalledExtensions],
  );

  const runOfficialAction = useCallback(
    async (id: string, action: "update" | "rollback"): Promise<void> => {
      try {
        const response = await fetch(
          `/v1/extensions/official/${encodeURIComponent(id)}/${action}`,
          { method: "POST" },
        );
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          logger.warn("扩展操作失败", {
            id,
            action,
            status: response.status,
            message: body?.error?.message,
          });
          return;
        }
        await refreshInstalledExtensions();
      } catch (err) {
        logger.warn("扩展操作请求失败", {
          id,
          action,
          error: String(err),
        });
      }
    },
    [refreshInstalledExtensions],
  );

  const installOfficialPack = useCallback(
    async (id: string): Promise<{ ok: boolean; error?: string }> => {
      const base = `/v1/extensions/official/${encodeURIComponent(id)}`;
      for (const action of ["install", "approve", "enable"] as const) {
        const response = await fetch(`${base}/${action}`, { method: "POST" });
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          return {
            ok: false,
            error: body?.error?.message ?? `${action} failed`,
          };
        }
      }
      await refreshInstalledExtensions();
      return { ok: true };
    },
    [refreshInstalledExtensions],
  );

  useEffect(() => {
    let cancelled = false;
    void fetch("/v1/extensions/official")
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            catalog?: Array<{ id?: unknown; sizeBytes?: unknown }>;
          } | null,
        ) => {
          if (cancelled || !Array.isArray(data?.catalog)) return;
          const sizes: Record<string, number> = {};
          for (const item of data.catalog) {
            if (
              typeof item.id === "string" &&
              typeof item.sizeBytes === "number"
            ) {
              sizes[item.id] = item.sizeBytes;
            }
          }
          setCatalogSizes(sizes);
        },
      )
      .catch((err) => {
        logger.warn("官方扩展目录读取失败（按空处理）", {
          error: String(err),
        });
      });
    void fetch("/v1/extensions/diagnostics")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { diagnostics?: ExtensionDiagnosticsSnapshot } | null) => {
        if (cancelled || !data?.diagnostics) return;
        setExtensionDiagnostics(data.diagnostics);
      })
      .catch((err) => {
        logger.warn("扩展诊断读取失败（按空处理）", { error: String(err) });
      });
    void fetch("/v1/app/info")
      .then((res) => (res.ok ? res.json() : null))
      .then((info: { extensions?: unknown[] } | null) => {
        if (cancelled || !Array.isArray(info?.extensions)) return;
        setInstalledExtensions(mapInstalledExtensions(info.extensions));
      })
      .catch((err) => {
        logger.warn("已安装扩展列表读取失败（按空处理）", {
          error: String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const selectedHighFrequencyIds = useHighFrequencyNavStore(
    (s) => s.selectedIds,
  );
  const toggleHighFrequency = useHighFrequencyNavStore((s) => s.toggle);
  // 2026-10-30（用户裁定）：默认**全部展开**。
  // 原实现"只展开第一组、其余收起"会让用户以为工作台只有 6 项能力（其余 5 组被折叠隐藏）。
  const [expanded, setExpanded] = useState<ReadonlySet<WorkbenchGroupId>>(
    () => new Set<WorkbenchGroupId>(groups.map((group) => group.id)),
  );

  const tokens = useMemo(
    () => query.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [query],
  );

  const entryById = useMemo(() => {
    const map = new Map<string, NavEntry>();
    for (const group of groups) {
      for (const item of group.items) map.set(item.id, item);
    }
    return map;
  }, [groups]);

  // 最近使用：只保留"仍存在且当前 tier 可见"的条目（模块/清单变化后自动失效）
  const recentEntries = useMemo(
    () =>
      recentIds
        .map((id) => entryById.get(id))
        .filter((entry): entry is NavEntry => entry !== undefined),
    [recentIds, entryById],
  );

  const visibleGroups = useMemo(
    () =>
      groups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) =>
            matchesQuery(item, t(item.labelKey), tokens),
          ),
        }))
        .filter((group) => group.items.length > 0),
    [groups, t, tokens],
  );

  /** 打开入口：记录到「最近使用」再跳转（无 path 的动作型条目不在此页出现） */
  const openEntry = useCallback(
    (id: string) => {
      const entry = entryById.get(id);
      if (!entry?.path) return;
      const next = [id, ...recentIds.filter((value) => value !== id)].slice(
        0,
        RECENT_MAX,
      );
      setRecentIds(next);
      writeRecent(next);
      navigate(entry.path);
    },
    [entryById, navigate, recentIds],
  );

  const toggleGroup = (id: WorkbenchGroupId): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderCard = (item: NavEntry) => {
    const ItemIcon = item.icon;
    const pinned = selectedHighFrequencyIds.includes(item.id);
    return (
      <div key={item.id} className="relative">
        <button
          type="button"
          aria-current={
            item.path && pathname === item.path.split("?")[0]
              ? "page"
              : undefined
          }
          onClick={() => openEntry(item.id)}
          className="flex w-full flex-col items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-2 py-3 text-gray-700 transition-colors hover:border-blue-400 hover:bg-blue-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:border-blue-500 dark:hover:bg-gray-700"
        >
          <ItemIcon size={20} />
          <span className="w-full truncate text-center text-xs flex items-center justify-center gap-1">
            {t(item.labelKey)}
            {item.preview && <PreviewBadge />}
          </span>
        </button>
        <button
          type="button"
          onClick={() => toggleHighFrequency(item.id)}
          aria-label={
            pinned ? t("workbench.unpinHighFreq") : t("workbench.pinToHighFreq")
          }
          title={
            pinned ? t("workbench.unpinHighFreq") : t("workbench.pinToHighFreq")
          }
          data-testid={`workbench-pin-${item.id}`}
          className={`absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded text-xs transition-colors ${
            pinned
              ? "text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/30"
              : "text-gray-300 hover:bg-gray-100 hover:text-amber-500 dark:text-gray-500 dark:hover:bg-gray-700"
          }`}
        >
          {pinned ? "★" : "☆"}
        </button>
      </div>
    );
  };

  return (
    <div className="h-full min-w-0 flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900">
      <div className="mx-auto max-w-6xl px-4 py-5">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <h1 className="shrink-0 text-lg font-semibold text-gray-800 dark:text-gray-100">
            {t("sidebar.workbench")}
          </h1>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("workbench.searchPlaceholder")}
            aria-label={t("workbench.searchPlaceholder")}
            className="h-8 min-w-[12rem] flex-1 rounded-md border border-gray-200 bg-white px-2 text-sm text-gray-700 outline-none focus:border-blue-400 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
          />
          <button
            type="button"
            onClick={() => setCustomizerOpen(true)}
            data-testid="workbench-customize-highfreq"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-gray-200 bg-white px-2.5 text-xs text-gray-600 transition-colors hover:border-blue-400 hover:text-blue-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:border-blue-500 dark:hover:text-blue-300"
          >
            <span className="text-amber-500">★</span>
            {t("workbench.customizeHighFreq")}
          </button>
        </div>

        <InstalledExtensionsPanel
          extensions={installedExtensions}
          onEnable={(id) => void toggleInstalledExtension(id, true)}
          onDisable={(id) => void toggleInstalledExtension(id, false)}
          onOpen={(id) => navigate(`/extensions/${encodeURIComponent(id)}`)}
          onUpdate={(id) => void runOfficialAction(id, "update")}
          onRollback={(id) => void runOfficialAction(id, "rollback")}
          onUninstall={(id, options) =>
            void uninstallInstalledExtension(id, options?.purgeData === true)
          }
        />
        <OfficialPacksPanel
          installedIds={installedExtensions.map((extension) => extension.id)}
          catalogSizes={catalogSizes}
          onOpenMarket={() => navigate("/market/plugins")}
          onInstall={installOfficialPack}
        />
        <ExtensionDiagnosticsPanel diagnostics={extensionDiagnostics} />
        <ExtensionSignatureReviewPanel />
        <ExtensionFeedbackInboxPanel />
        <ExtensionSourceInstallPanel onInstalled={refreshInstalledExtensions} />
        <ExtensionFeedbackPreviewPanel
          sessionId={currentSessionId ?? undefined}
        />

        {recentEntries.length > 0 && tokens.length === 0 && (
          <section className="mb-6">
            <h2 className="mb-2 flex items-center gap-1.5 text-xs font-medium text-gray-500 dark:text-gray-400">
              {t("workbench.recent")}
            </h2>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
              {recentEntries.map(renderCard)}
            </div>
          </section>
        )}

        {visibleGroups.map((group) => {
          const Icon = group.items[0]?.icon;
          // 搜索态强制展开：此时组内条目已是筛后结果，收起只会藏起匹配项
          const open = tokens.length > 0 || expanded.has(group.id);
          return (
            <section key={group.id} className="mb-3">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => toggleGroup(group.id)}
                className="mb-2 flex w-full items-center gap-1.5 rounded px-1 py-1 text-left text-xs font-medium text-gray-500 transition-colors hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
              >
                {Icon && <Icon size={14} />}
                <span>{t(group.labelKey)}</span>
                <span className="text-gray-400 dark:text-gray-500">
                  {t("workbench.itemCount", { count: group.items.length })}
                </span>
                <span className="ml-auto text-[10px] text-gray-400 dark:text-gray-500">
                  {open ? "▾" : "▸"}
                </span>
              </button>
              {open && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
                  {group.items.map(renderCard)}
                </div>
              )}
            </section>
          );
        })}

        {tokens.length > 0 && visibleGroups.length === 0 && (
          <p className="py-8 text-center text-sm text-gray-400 dark:text-gray-500">
            {t("workbench.searchEmpty")}
          </p>
        )}
      </div>
      <HighFrequencyCustomizer
        open={customizerOpen}
        onClose={() => setCustomizerOpen(false)}
      />
    </div>
  );
}
