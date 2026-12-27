import { useEffect, useCallback, useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useConfigStore } from "../../stores/configStore";
import { useSkillStore } from "../../stores/skillStore";
import { useToastStore } from "../../stores/toastStore";
import type { ClawHubSkillMeta } from "../../services/skillService";
import { skillService } from "../../services/skillService";
import { SkillDetailModal } from "./SkillDetailModal";
import ConfirmDialog from "../common/ConfirmDialog";
import MarketErrorBanner from "../common/MarketErrorBanner";
import { partitionSkillSources } from "../../utils/skillSources";

/** 来源过滤选项 */
const SOURCE_OPTIONS: {
  value: string;
  labelKey?: string;
  label?: string;
  dotColor: string;
}[] = [
  { value: "all", labelKey: "common.all", dotColor: "" },
  { value: "clawhub", label: "ClawHub", dotColor: "bg-green-500" },
  { value: "github", label: "GitHub", dotColor: "bg-gray-500" },
  { value: "hermes", label: "Hermes", dotColor: "bg-blue-500" },
  { value: "gitee", label: "Gitee", dotColor: "bg-red-500" },
  { value: "skillhub", label: "SkillHub", dotColor: "bg-purple-500" },
  { value: "local", labelKey: "skill.sourceLocal", dotColor: "bg-blue-500" },
  {
    value: "plugin",
    labelKey: "skill.sourcePlugin",
    dotColor: "bg-purple-500",
  },
  { value: "mcp", label: "MCP", dotColor: "bg-cyan-500" },
];

/** Uint8Array → base64（ZIP 导入传输用，分块避免栈溢出） */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function SkillMarketPage() {
  const { t } = useTranslation();
  const { config } = useConfigStore();
  const isDark = config.theme === "dark";

  const {
    searchResults,
    recommended,
    marketInstalled: installed,
    marketCategories: categories,
    availableSources,
    marketSource,
    isLoading,
    operatingId,
    error,
    updatingIds,
    searchMarket,
    loadMarketInstalled: loadInstalled,
    loadRecommended,
    loadMarketCategories: loadCategories,
    loadSources,
    installMarketSkill: installSkill,
    uninstallMarketSkill: uninstallSkill,
    updateMarketSkill: updateSkill,
    updateAllMarketSkills: updateAllSkills,
    toggleMarketSkill: toggleSkill,
    setSearchQuery,
    setSourceFilter,
    setMarketSource,
    categoryFilter,
    setCategoryFilter,
    isMarketInstalled: isInstalled,
    isMarketEnabled: isEnabled,
    getMarketStats: getStats,
    hasMarketUpdates: hasUpdates,
    page,
    pageSize,
    setPage,
    addCustomSource,
    removeCustomSource,
    checkUpdates,
    checkingUpdates,
    enableSkill,
    clearError,
  } = useSkillStore();

  const sourceFilter = useSkillStore((s) => s.sourceFilter);
  const { addToast } = useToastStore();

  const [selectedSkill, setSelectedSkill] = useState<ClawHubSkillMeta | null>(
    null,
  );
  const [showDetail, setShowDetail] = useState(false);
  const [uninstallTarget, setUninstallTarget] = useState<string | null>(null);
  /** 导入权限审批目标（含敏感权限技能，默认未启用） */
  const [approvalTarget, setApprovalTarget] = useState<{
    skillId: string;
    name: string;
  } | null>(null);
  const [localSearch, setLocalSearch] = useState("");
  const [isImporting, setIsImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [browseActive, setBrowseActive] = useState(false);
  const [showAddSource, setShowAddSource] = useState(false);
  const [newSourceName, setNewSourceName] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [isAddingSource, setIsAddingSource] = useState(false);
  const [removingSource, setRemovingSource] = useState<string | null>(null);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const isMounted = useRef(false);
  const [isLoadingHome, setIsLoadingHome] = useState(true);

  // ── 首次加载 ──────────────────────────────────────

  useEffect(() => {
    Promise.all([
      loadInstalled(),
      loadRecommended(),
      loadCategories(),
      loadSources(),
    ]).finally(() => {
      setIsLoadingHome(false);
    });
  }, [loadInstalled, loadRecommended, loadCategories, loadSources]);

  useEffect(() => {
    isMounted.current = true;
  }, []);

  // ── 搜索防抖 ──────────────────────────────────────

  useEffect(() => {
    // Bug 4: 跳过初始挂载时的空搜索
    if (!isMounted.current) return;

    const timer = setTimeout(() => {
      setSearchQuery(localSearch);
      if (localSearch.trim()) {
        searchMarket(
          localSearch,
          categoryFilter !== "all" ? categoryFilter : undefined,
          marketSource || undefined,
        );
        setBrowseActive(false);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [localSearch, categoryFilter, marketSource, setSearchQuery, searchMarket]);

  // ── 市场来源切换时自动刷新浏览 ────────────────────

  useEffect(() => {
    if (browseActive) {
      searchMarket(
        "",
        categoryFilter !== "all" ? categoryFilter : undefined,
        marketSource || undefined,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marketSource]);

  // ── 浏览态空搜索切换分类时刷新远端 ────────────────

  useEffect(() => {
    if (!browseActive || localSearch.trim()) return;
    searchMarket(
      "",
      categoryFilter !== "all" ? categoryFilter : undefined,
      marketSource || undefined,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [categoryFilter]);

  const stats = getStats();
  const updatable = hasUpdates();
  const { builtin: builtinSources, custom: customSources } =
    partitionSkillSources(availableSources);

  // ── 带 Toast 的操作 ────────────────────────────────

  const handleInstall = useCallback(
    async (skillId: string) => {
      try {
        await installSkill(skillId);
        const name =
          searchResults.find((r) => r.skill.id === skillId)?.skill.name ??
          recommended.find((r) => r.skill.id === skillId)?.skill.name ??
          skillId;
        addToast("success", t("skill.marketInstallSuccess", { name }));
      } catch {
        addToast("error", t("skill.installFailed"));
      }
    },
    [installSkill, searchResults, recommended, addToast, t],
  );

  const handleUninstall = useCallback(async () => {
    if (!uninstallTarget) return;
    try {
      await uninstallSkill(uninstallTarget);
      addToast("success", t("skill.uninstallSuccess"));
    } catch {
      addToast("error", t("skill.uninstallFailed"));
    } finally {
      setUninstallTarget(null);
    }
  }, [uninstallTarget, uninstallSkill, addToast, t]);

  const handleToggle = useCallback(
    async (skillId: string, enabled: boolean) => {
      try {
        await toggleSkill(skillId, enabled);
        addToast("info", enabled ? t("skill.enabled") : t("skill.disabled"));
      } catch {
        addToast("error", t("skill.operationFailed"));
      }
    },
    [toggleSkill, addToast, t],
  );

  const handleUpdate = useCallback(
    async (skillId: string) => {
      try {
        await updateSkill(skillId);
        addToast("success", t("skill.updateSuccess"));
      } catch {
        addToast("error", t("skill.updateFailed"));
      }
    },
    [updateSkill, addToast, t],
  );

  const handleBatchUpdate = useCallback(async () => {
    try {
      await updateAllSkills();
      addToast("success", t("skill.batchUpdateSuccess"));
    } catch {
      addToast("error", t("skill.batchUpdateFailed"));
    }
  }, [updateAllSkills, addToast, t]);

  const handleShowDetail = (skill: ClawHubSkillMeta) => {
    setSelectedSkill(skill);
    setShowDetail(true);
    void skillService.getMarketDetail(skill.id).then((detail) => {
      if (!detail?.skill) return;
      setSelectedSkill((prev) =>
        prev && prev.id === skill.id ? { ...prev, ...detail.skill } : prev,
      );
    });
  };

  // ── 导出技能 ──────────────────────────────────────

  const handleExport = useCallback(async () => {
    try {
      // S2-1：导出为 ZIP 二进制并触发下载（后端返回 application/zip）
      const blob = await skillService.exportAll();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `pyapp-skills-export-${Date.now()}.zip`;
      a.click();
      URL.revokeObjectURL(url);
      addToast("success", t("skill.exportZipSuccess"));
    } catch {
      addToast("error", t("skill.exportFailed"));
    }
  }, [addToast, t]);

  // ── 导入技能 ──────────────────────────────────────

  const handleImportClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleImportFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;

      setIsImporting(true);
      try {
        // ZIP 导入（5.4）：完整技能包，含权限审批
        if (file.name.endsWith(".zip")) {
          const buf = await file.arrayBuffer();
          const zipBase64 = bytesToBase64(new Uint8Array(buf));
          const result = await skillService.importSkillZip(zipBase64);
          addToast(
            "success",
            t("skill.zipImportSuccess", { id: result.skillId }),
          );
          if (result.requiresApproval) {
            // 含敏感权限 → 已默认未启用，弹审批确认
            setApprovalTarget({
              skillId: result.skillId,
              name: result.skillId,
            });
          }
          return;
        }

        const text = await file.text();
        let skills: Array<{
          name: string;
          description?: string;
          category?: string;
        }>;

        if (file.name.endsWith(".json")) {
          skills = JSON.parse(text);
          if (!Array.isArray(skills)) {
            skills = [skills];
          }
        } else if (file.name.endsWith(".md")) {
          // Markdown 文件：提取第一个 # 标题作为技能名
          const nameMatch = text.match(/^#\s+(.+)/m);
          skills = [
            {
              name: (nameMatch?.[1] || file.name.replace(/\.md$/, ""))
                .replace(/\s+/g, "-")
                .toLowerCase(),
              description: text
                .slice(0, 200)
                .replace(/^#\s+.+\n/m, "")
                .trim(),
            },
          ];
        } else {
          addToast("error", t("skill.unsupportedFormatWithZip"));
          return;
        }

        // Bug 9: 导入前检查重名
        const existingNames = new Set(installed.map((s) => s.meta.name));
        const duplicates = skills.filter((s) => existingNames.has(s.name));
        if (duplicates.length > 0) {
          addToast(
            "warning",
            t("skill.duplicateWarning", {
              list: duplicates.map((d) => d.name).join(", "),
            }),
          );
        }

        await skillService.importSkills(skills);
        await loadInstalled();
        addToast("success", t("skill.importSuccess", { count: skills.length }));
      } catch (err) {
        addToast(
          "error",
          t("skill.importFailedWithReason", {
            reason: err instanceof Error ? err.message : t("skill.formatError"),
          }),
        );
      } finally {
        setIsImporting(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [addToast, loadInstalled, t],
  );

  /** 导入权限审批：确认后启用含敏感权限的技能（5.4） */
  const handleApproveSkill = useCallback(async () => {
    if (!approvalTarget) return;
    try {
      await enableSkill(approvalTarget.skillId);
      addToast(
        "success",
        t("skill.enabledToast", { name: approvalTarget.name }),
      );
    } catch {
      addToast("error", t("skill.enableFailed"));
    } finally {
      setApprovalTarget(null);
    }
  }, [approvalTarget, enableSkill, addToast, t]);

  // ── 克隆技能 ──────────────────────────────────────

  const handleClone = useCallback(
    async (skillId: string) => {
      if (cloningId) return;
      setCloningId(skillId);
      try {
        await skillService.cloneSkill(skillId);
        await loadInstalled();
        addToast("success", t("skill.cloneSuccess"));
      } catch {
        addToast("error", t("skill.cloneFailed"));
      } finally {
        setCloningId(null);
      }
    },
    [cloningId, addToast, loadInstalled, t],
  );

  // ── 获取技能状态标签 ──────────────────────────────

  const getStatusBadge = (skillId: string) => {
    if (!isInstalled(skillId)) return null;
    const enabled = isEnabled(skillId);
    return (
      <span
        className={`px-2 py-0.5 text-xs rounded-full ${
          enabled
            ? isDark
              ? "bg-green-900/30 text-green-400"
              : "bg-green-100 text-green-700"
            : isDark
              ? "bg-gray-700 text-gray-400"
              : "bg-gray-100 text-gray-600"
        }`}
      >
        {enabled ? t("skill.enabled") : t("skill.disabled")}
      </span>
    );
  };

  // ── 过滤来源 + 分类 ──────────────────────────────

  const filteredResults = searchResults.filter((r) => {
    if (
      sourceFilter !== "all" &&
      (r.source || "").toLowerCase() !== sourceFilter
    )
      return false;
    if (categoryFilter !== "all" && r.skill.category !== categoryFilter)
      return false;
    return true;
  });

  // ── 分页切片 ──────────────────────────────────────

  const totalPages = Math.max(1, Math.ceil(filteredResults.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedResults = filteredResults.slice(
    (safePage - 1) * pageSize,
    safePage * pageSize,
  );

  // Bug 11: 当 filteredResults 变化导致总页数减少时，同步 page 到 safePage
  useEffect(() => {
    if (page > totalPages) {
      setPage(safePage);
    }
  }, [filteredResults.length, pageSize, page, totalPages, safePage, setPage]);

  // ── 渲染搜索结果行 ────────────────────────────────

  const renderResultRow = (result: (typeof filteredResults)[number]) => (
    <div
      key={result.skill.id}
      className="px-4 py-4 flex items-center justify-between hover:bg-gray-50 dark:hover:bg-gray-700/50 cursor-pointer"
      onClick={() => handleShowDetail(result.skill)}
    >
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-3">
          <div
            className={`w-10 h-10 rounded-lg flex items-center justify-center ${isDark ? "bg-gray-700" : "bg-gray-100"}`}
          >
            <svg
              className="w-5 h-5 text-gray-500"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M13 10V3L4 14h7v7l9-11h-7z"
              />
            </svg>
          </div>
          <div>
            <h4
              className={`font-medium ${isDark ? "text-gray-100" : "text-gray-900"}`}
            >
              {result.skill.name}
            </h4>
            <p
              className={`text-sm ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {result.skill.description}
            </p>
          </div>
        </div>
        <div className="mt-2 ml-13 flex items-center gap-4">
          <span
            className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
          >
            v{result.skill.version}
          </span>
          <span
            className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
          >
            {t("common.author")}: {result.skill.author}
          </span>
          {result.skill.category && (
            <span
              className={`px-2 py-0.5 text-xs rounded-full ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600"}`}
            >
              {result.skill.category}
            </span>
          )}
          <span
            className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
          >
            {t("skill.sourcePrefix")}
            {result.source}
          </span>
        </div>
      </div>
      <div
        className="flex items-center gap-3 ml-4"
        onClick={(e) => e.stopPropagation()}
      >
        {getStatusBadge(result.skill.id)}
        {isInstalled(result.skill.id) ? (
          <div className="flex gap-2">
            <button
              onClick={() =>
                handleToggle(result.skill.id, !isEnabled(result.skill.id))
              }
              disabled={operatingId === result.skill.id}
              className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${
                isEnabled(result.skill.id)
                  ? "bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300"
                  : "bg-blue-600 hover:bg-blue-700 text-white"
              } disabled:opacity-50`}
            >
              {isEnabled(result.skill.id)
                ? t("common.disable")
                : t("common.enable")}
            </button>
            <button
              onClick={() => handleClone(result.skill.id)}
              disabled={
                operatingId === result.skill.id || cloningId === result.skill.id
              }
              title={t("skill.cloneTooltip")}
              className="px-3 py-1.5 text-sm rounded-lg bg-purple-100 hover:bg-purple-200 text-purple-700 dark:bg-purple-900/30 dark:hover:bg-purple-900/50 dark:text-purple-400 transition-colors disabled:opacity-50"
            >
              {t("skill.clone")}
            </button>
            <button
              onClick={() => setUninstallTarget(result.skill.id)}
              disabled={operatingId === result.skill.id}
              className="px-3 py-1.5 text-sm rounded-lg bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900/30 dark:hover:bg-red-900/50 dark:text-red-400 transition-colors disabled:opacity-50"
            >
              {t("skill.uninstall")}
            </button>
          </div>
        ) : (
          <button
            onClick={() => handleInstall(result.skill.id)}
            disabled={operatingId === result.skill.id}
            className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${
              operatingId === result.skill.id
                ? "bg-blue-400 text-white cursor-not-allowed"
                : "bg-blue-600 hover:bg-blue-700 text-white"
            }`}
          >
            {operatingId === result.skill.id
              ? t("common.installing")
              : t("skill.install")}
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div
      className={`flex-1 overflow-y-auto ${isDark ? "bg-gray-900" : "bg-gray-50"}`}
    >
      <div className="max-w-5xl mx-auto p-6">
        {/* ── 标题 ── */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1
              className={`text-2xl font-bold ${isDark ? "text-gray-100" : "text-gray-900"}`}
            >
              {t("skill.title")}
            </h1>
            <p
              className={`text-sm ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("skill.marketSubtitle")}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.md,.zip"
              className="hidden"
              onChange={handleImportFile}
            />
            <button
              onClick={handleImportClick}
              disabled={isImporting}
              className={`px-3 py-1.5 text-sm rounded-lg font-medium transition-colors ${
                isDark
                  ? "bg-gray-700 text-gray-300 hover:bg-gray-600"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              } disabled:opacity-50`}
            >
              {isImporting ? t("skill.importing") : t("common.import")}
            </button>
            <button
              onClick={handleExport}
              className={`px-3 py-1.5 text-sm rounded-lg font-medium ${
                isDark
                  ? "bg-gray-700 text-gray-300 hover:bg-gray-600"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              }`}
            >
              {t("common.export")}
            </button>
            {updatable && (
              <button
                onClick={handleBatchUpdate}
                disabled={updatingIds.size > 0}
                className={`px-3 py-1.5 text-sm rounded-lg font-medium transition-colors disabled:opacity-50 ${
                  isDark
                    ? "bg-yellow-900/30 text-yellow-400 hover:bg-yellow-800/30 border border-yellow-600/30"
                    : "bg-yellow-50 text-yellow-700 hover:bg-yellow-100 border border-yellow-200"
                }`}
              >
                {t("skill.updateAll")}
              </button>
            )}
            <button
              onClick={() => {
                loadInstalled();
                loadRecommended();
              }}
              className={`px-3 py-1.5 text-sm rounded-lg font-medium ${
                isDark
                  ? "bg-gray-700 text-gray-300 hover:bg-gray-600"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              }`}
            >
              {t("common.refresh")}
            </button>
            <button
              onClick={() => checkUpdates(true)}
              disabled={checkingUpdates}
              className={`px-3 py-1.5 text-sm rounded-lg font-medium transition-colors disabled:opacity-50 ${
                isDark
                  ? "bg-gray-700 text-gray-300 hover:bg-gray-600"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              }`}
              title={t("skill.forceCheckTooltip")}
            >
              {checkingUpdates ? t("skill.checking") : t("skill.checkUpdates")}
            </button>
          </div>
        </div>

        {/* ── 统计面板 ── */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
          {[
            {
              label: t("skill.installed"),
              value: stats.installedTotal,
              color: "text-blue-600 dark:text-blue-400",
            },
            {
              label: t("skill.enabled"),
              value: stats.installedEnabled,
              color: "text-green-600 dark:text-green-400",
            },
            {
              label: t("skill.disabled"),
              value: stats.installedDisabled,
              color: "text-gray-500 dark:text-gray-400",
            },
            {
              label: t("skill.updatable"),
              value: stats.updatableCount,
              color: "text-yellow-600 dark:text-yellow-400",
            },
          ].map((item) => (
            <div
              key={item.label}
              className={`p-3 rounded-lg border ${isDark ? "bg-gray-800 border-gray-700" : "bg-white border-gray-200"}`}
            >
              <div
                className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
              >
                {item.label}
              </div>
              <div className={`text-xl font-bold mt-1 ${item.color}`}>
                {item.value}
              </div>
            </div>
          ))}
        </div>

        {/* ── 搜索 ── */}
        <div className="flex flex-col sm:flex-row gap-3 mb-3">
          <div
            className={`flex-1 relative ${isDark ? "bg-gray-800" : "bg-white"} rounded-lg border ${isDark ? "border-gray-700" : "border-gray-300"}`}
          >
            <input
              type="text"
              value={localSearch}
              onChange={(e) => {
                setLocalSearch(e.target.value);
                if (e.target.value) setBrowseActive(false);
              }}
              placeholder={t("skill.search")}
              className={`w-full px-4 py-2 text-sm outline-none rounded-lg ${isDark ? "bg-transparent text-white placeholder-gray-400" : "bg-white text-gray-900 placeholder-gray-500"}`}
            />
            <svg
              className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
          </div>
        </div>

        {/* ── 市场来源选择器 + 浏览按钮 ── */}
        {availableSources.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <span
              className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
            >
              {t("skill.market")}:
            </span>
            <button
              onClick={() => {
                setMarketSource("");
                setBrowseActive(false);
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                !marketSource
                  ? isDark
                    ? "bg-blue-900/50 text-blue-300 border border-blue-600"
                    : "bg-blue-100 text-blue-700 border border-blue-300"
                  : isDark
                    ? "text-gray-400 hover:text-gray-200 border border-gray-700"
                    : "text-gray-600 hover:text-gray-900 border border-gray-200"
              }`}
            >
              {t("common.all")}
            </button>
            {builtinSources.map((s) => (
              <button
                key={s}
                onClick={() => {
                  setMarketSource(s);
                  setBrowseActive(false);
                }}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  marketSource === s
                    ? isDark
                      ? "bg-blue-900/50 text-blue-300 border border-blue-600"
                      : "bg-blue-100 text-blue-700 border border-blue-300"
                    : isDark
                      ? "text-gray-400 hover:text-gray-200 border border-gray-700"
                      : "text-gray-600 hover:text-gray-900 border border-gray-200"
                }`}
              >
                {s === "clawhub"
                  ? "ClawHub"
                  : s === "github"
                    ? "GitHub"
                    : s === "hermes"
                      ? "Hermes"
                      : s === "gitee"
                        ? "Gitee"
                        : s === "skillhub"
                          ? "SkillHub"
                          : s}
              </button>
            ))}
            {customSources.map((s) => (
              <span
                key={s}
                className={`inline-flex items-center gap-0.5 rounded-md text-xs ${
                  isDark
                    ? "bg-gray-700 text-gray-300 border border-gray-600"
                    : "bg-gray-100 text-gray-600 border border-gray-300"
                }`}
                title={t("skill.customSourceUnsupportedHint")}
              >
                <span className="px-2 py-1">{s}</span>
                <button
                  onClick={async (e) => {
                    e.stopPropagation();
                    if (removingSource) return;
                    setRemovingSource(s);
                    try {
                      await removeCustomSource(s);
                    } catch {
                      addToast("error", t("skill.sourceRemoveFailed"));
                    } finally {
                      setRemovingSource(null);
                    }
                  }}
                  disabled={removingSource === s}
                  className={`px-1 py-1 text-xs transition-colors disabled:opacity-50 ${
                    isDark
                      ? "text-gray-500 hover:text-red-400"
                      : "text-gray-400 hover:text-red-500"
                  }`}
                  title={t("skill.removeSource", { name: s })}
                >
                  ×
                </button>
              </span>
            ))}
            <button
              onClick={async () => {
                setBrowseActive(true);
                setLocalSearch("");
                await searchMarket(
                  "",
                  categoryFilter !== "all" ? categoryFilter : undefined,
                  marketSource || undefined,
                );
              }}
              disabled={isLoading}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                isLoading
                  ? "bg-gray-300 text-gray-500 cursor-not-allowed dark:bg-gray-700 dark:text-gray-500"
                  : isDark
                    ? "bg-green-900/30 text-green-400 hover:bg-green-800/30 border border-green-600/30"
                    : "bg-green-50 text-green-700 hover:bg-green-100 border border-green-200"
              }`}
            >
              {isLoading && browseActive
                ? t("skill.loading")
                : t("skill.browseMarket")}
            </button>
            {/* 添加自定义源 */}
            <button
              onClick={() => setShowAddSource(!showAddSource)}
              className={`inline-flex items-center px-1.5 py-1 rounded-md text-xs font-medium transition-colors ${
                isDark
                  ? "text-gray-400 hover:text-gray-200 border border-dashed border-gray-600"
                  : "text-gray-500 hover:text-gray-800 border border-dashed border-gray-300"
              }`}
              title={t("skill.addCustomSource")}
            >
              {showAddSource ? "−" : "+"}
            </button>
          </div>
        )}

        {/* ── 自定义源添加表单 ── */}
        {showAddSource && (
          <div
            className={`flex flex-wrap items-end gap-2 mb-3 p-3 rounded-lg border ${isDark ? "bg-gray-800 border-gray-600" : "bg-gray-50 border-gray-300"}`}
          >
            <input
              type="text"
              value={newSourceName}
              onChange={(e) => setNewSourceName(e.target.value)}
              placeholder={t("skill.sourceNamePlaceholder")}
              className={`px-2 py-1 text-xs rounded border ${isDark ? "bg-gray-700 border-gray-600 text-white placeholder-gray-500" : "bg-white border-gray-300 text-gray-900 placeholder-gray-400"}`}
            />
            <input
              type="text"
              value={newSourceUrl}
              onChange={(e) => setNewSourceUrl(e.target.value)}
              placeholder={t("skill.sourceUrlPlaceholder")}
              className={`flex-1 min-w-[200px] px-2 py-1 text-xs rounded border ${isDark ? "bg-gray-700 border-gray-600 text-white placeholder-gray-500" : "bg-white border-gray-300 text-gray-900 placeholder-gray-400"}`}
            />
            <button
              onClick={async () => {
                if (isAddingSource) return;
                const name = newSourceName.trim();
                const url = newSourceUrl.trim();
                if (!name || !url) return;
                setIsAddingSource(true);
                try {
                  await addCustomSource(name, url);
                  setNewSourceName("");
                  setNewSourceUrl("");
                  setShowAddSource(false);
                  addToast("success", t("skill.sourceAdded"));
                } catch {
                  addToast("error", t("skill.sourceAddFailed"));
                } finally {
                  setIsAddingSource(false);
                }
              }}
              disabled={
                isAddingSource || !newSourceName.trim() || !newSourceUrl.trim()
              }
              className={`px-2.5 py-1 text-xs rounded font-medium transition-colors ${
                isDark
                  ? "bg-blue-600 hover:bg-blue-700 text-white"
                  : "bg-blue-600 hover:bg-blue-700 text-white"
              } disabled:opacity-50`}
            >
              {t("skill.addSource")}
            </button>
          </div>
        )}

        {/* ── 分类过滤按钮组 ── */}
        {categories.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 mb-3">
            <button
              onClick={() => setCategoryFilter("all")}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                categoryFilter === "all"
                  ? isDark
                    ? "bg-blue-900/50 text-blue-300 border border-blue-600"
                    : "bg-blue-100 text-blue-700 border border-blue-300"
                  : isDark
                    ? "text-gray-400 hover:text-gray-200 border border-gray-700"
                    : "text-gray-600 hover:text-gray-900 border border-gray-200"
              }`}
            >
              {t("common.all")}
            </button>
            {categories.map((cat) => (
              <button
                key={cat.id}
                onClick={() =>
                  setCategoryFilter(cat.id === categoryFilter ? "all" : cat.id)
                }
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  categoryFilter === cat.id
                    ? isDark
                      ? "bg-blue-900/50 text-blue-300 border border-blue-600"
                      : "bg-blue-100 text-blue-700 border border-blue-300"
                    : isDark
                      ? "text-gray-400 hover:text-gray-200 border border-gray-700"
                      : "text-gray-600 hover:text-gray-900 border border-gray-200"
                }`}
              >
                {cat.capability || cat.id}
                {cat.count > 0 && (
                  <span
                    className={`text-[10px] ${isDark ? "text-gray-500" : "text-gray-400"}`}
                  >
                    {cat.count}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* ── 来源过滤按钮组 ── */}
        <div className="flex flex-wrap items-center gap-1.5 mb-4">
          {SOURCE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              onClick={() => setSourceFilter(opt.value)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                sourceFilter === opt.value
                  ? isDark
                    ? "bg-blue-900/50 text-blue-300 border border-blue-600"
                    : "bg-blue-100 text-blue-700 border border-blue-300"
                  : isDark
                    ? "text-gray-400 hover:text-gray-200 border border-gray-700"
                    : "text-gray-600 hover:text-gray-900 border border-gray-200"
              }`}
            >
              {opt.dotColor && (
                <span
                  className={`inline-block w-2 h-2 rounded-full ${opt.dotColor}`}
                />
              )}
              {opt.labelKey ? t(opt.labelKey) : opt.label}
            </button>
          ))}
        </div>

        {/* ── 错误提示 ── */}
        {error && (
          <MarketErrorBanner
            message={error}
            onDismiss={clearError}
            dismissLabel={t("common.close")}
          />
        )}

        {/* ── 主内容区 ── */}
        {localSearch.trim() || browseActive ? (
          // ── 搜索/浏览结果 ──
          <div
            className={`rounded-lg border ${isDark ? "bg-gray-800 border-gray-700" : "bg-white border-gray-200"}`}
          >
            {isLoading ? (
              <div className="p-8 text-center text-gray-400">
                {t("skill.searching")}
              </div>
            ) : filteredResults.length === 0 ? (
              <div className="p-8 text-center text-gray-400">
                {t("skill.noMatch")}
              </div>
            ) : (
              <>
                <div className="divide-y divide-gray-200 dark:divide-gray-700">
                  {paginatedResults.map(renderResultRow)}
                </div>
                {/* 分页控件 */}
                {totalPages > 1 && (
                  <div className="flex items-center justify-center gap-2 py-3 border-t border-gray-200 dark:border-gray-700">
                    <button
                      onClick={() => setPage(Math.max(1, page - 1))}
                      disabled={page <= 1}
                      className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-30 hover:bg-gray-100 dark:hover:bg-gray-700"
                    >
                      {t("common.prevPage")}
                    </button>
                    <span
                      className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
                    >
                      {t("skill.pageIndicator", {
                        page: safePage,
                        total: totalPages,
                        count: filteredResults.length,
                      })}
                    </span>
                    <button
                      onClick={() => setPage(Math.min(totalPages, page + 1))}
                      disabled={page >= totalPages}
                      className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-30 hover:bg-gray-100 dark:hover:bg-gray-700"
                    >
                      {t("common.nextPage")}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          // ── 首页发现区 ──
          <div className="space-y-6">
            {/* Bug 10: 骨架屏加载态 */}
            {isLoadingHome ? (
              <>
                <div>
                  <div
                    className={`h-4 w-24 rounded mb-3 ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {[1, 2, 3].map((i) => (
                      <div
                        key={i}
                        className={`p-4 rounded-lg border ${isDark ? "bg-gray-800 border-gray-700" : "bg-white border-gray-200"}`}
                      >
                        <div className="flex items-center gap-2 mb-2">
                          <div
                            className={`w-8 h-8 rounded-lg ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                          />
                          <div className="flex-1 space-y-1.5">
                            <div
                              className={`h-3 w-24 rounded ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                            />
                            <div
                              className={`h-2.5 w-16 rounded ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                            />
                          </div>
                        </div>
                        <div className="space-y-1.5 mb-3">
                          <div
                            className={`h-2.5 w-full rounded ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                          />
                          <div
                            className={`h-2.5 w-3/4 rounded ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                          />
                        </div>
                        <div
                          className={`h-7 w-full rounded-lg ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                        />
                      </div>
                    ))}
                  </div>
                </div>
                <div>
                  <div
                    className={`h-4 w-24 rounded mb-3 ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                  />
                  <div
                    className={`rounded-lg border divide-y ${isDark ? "bg-gray-800 border-gray-700 divide-gray-700" : "bg-white border-gray-200 divide-gray-200"}`}
                  >
                    {[1, 2, 3].map((i) => (
                      <div
                        key={i}
                        className="px-4 py-3 flex items-center gap-3"
                      >
                        <div
                          className={`w-8 h-8 rounded-lg flex-shrink-0 ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                        />
                        <div className="flex-1 space-y-1.5">
                          <div
                            className={`h-3 w-32 rounded ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                          />
                          <div
                            className={`h-2.5 w-20 rounded ${isDark ? "bg-gray-700" : "bg-gray-200"} animate-pulse`}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <>
                {/* 推荐技能 */}
                {recommended.length > 0 && (
                  <div>
                    <h2
                      className={`text-sm font-semibold mb-3 ${isDark ? "text-gray-300" : "text-gray-700"}`}
                    >
                      {t("skill.recommended")}
                    </h2>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {recommended.map((r) => (
                        <div
                          key={r.skill.id}
                          className={`p-4 rounded-lg border cursor-pointer transition-colors ${
                            isDark
                              ? "bg-gray-800 border-gray-700 hover:bg-gray-700"
                              : "bg-white border-gray-200 hover:bg-gray-50"
                          }`}
                          onClick={() => handleShowDetail(r.skill)}
                        >
                          <div className="flex items-center gap-2 mb-2">
                            <div
                              className={`w-8 h-8 rounded-lg flex items-center justify-center ${isDark ? "bg-gray-700" : "bg-gray-100"}`}
                            >
                              <svg
                                className="w-4 h-4 text-gray-500"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2}
                                  d="M13 10V3L4 14h7v7l9-11h-7z"
                                />
                              </svg>
                            </div>
                            <div className="flex-1 min-w-0">
                              <h3
                                className={`text-sm font-medium truncate ${isDark ? "text-gray-200" : "text-gray-800"}`}
                              >
                                {r.skill.name}
                              </h3>
                              <span
                                className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                              >
                                {r.skill.author} · v{r.skill.version}
                              </span>
                            </div>
                          </div>
                          <p
                            className={`text-xs line-clamp-2 mb-3 ${isDark ? "text-gray-400" : "text-gray-500"}`}
                          >
                            {r.skill.description}
                          </p>
                          <div onClick={(e) => e.stopPropagation()}>
                            {isInstalled(r.skill.id) ? (
                              <div className="flex items-center justify-between">
                                {getStatusBadge(r.skill.id)}
                                <div className="flex gap-2">
                                  <button
                                    onClick={() =>
                                      handleToggle(
                                        r.skill.id,
                                        !isEnabled(r.skill.id),
                                      )
                                    }
                                    disabled={operatingId === r.skill.id}
                                    className={`px-2 py-1 text-xs rounded transition-colors ${
                                      isEnabled(r.skill.id)
                                        ? "bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300"
                                        : "bg-blue-600 hover:bg-blue-700 text-white"
                                    } disabled:opacity-50`}
                                  >
                                    {isEnabled(r.skill.id)
                                      ? t("common.disable")
                                      : t("common.enable")}
                                  </button>
                                  <button
                                    onClick={() =>
                                      setUninstallTarget(r.skill.id)
                                    }
                                    disabled={operatingId === r.skill.id}
                                    className="px-2 py-1 text-xs rounded bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900/30 dark:hover:bg-red-900/50 dark:text-red-400 transition-colors disabled:opacity-50"
                                  >
                                    {t("skill.uninstall")}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <button
                                onClick={() => handleInstall(r.skill.id)}
                                disabled={operatingId === r.skill.id}
                                className={`w-full py-1.5 text-xs rounded-lg font-medium transition-colors ${
                                  operatingId === r.skill.id
                                    ? "bg-blue-400 text-white cursor-not-allowed"
                                    : "bg-blue-600 hover:bg-blue-700 text-white"
                                }`}
                              >
                                {operatingId === r.skill.id
                                  ? t("common.installing")
                                  : t("skill.install")}
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* 已安装技能 */}
                {installed.length > 0 && (
                  <div>
                    <h2
                      className={`text-sm font-semibold mb-3 ${isDark ? "text-gray-300" : "text-gray-700"}`}
                    >
                      {t("skill.installedSkills")} ({installed.length})
                    </h2>
                    <div
                      className={`rounded-lg border divide-y ${isDark ? "bg-gray-800 border-gray-700 divide-gray-700" : "bg-white border-gray-200 divide-gray-200"}`}
                    >
                      {installed.map((s) => (
                        <div
                          key={s.meta.id}
                          className="px-4 py-3 flex items-center justify-between hover:bg-gray-50 dark:hover:bg-gray-700/50"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div
                              className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${isDark ? "bg-gray-700" : "bg-gray-100"}`}
                            >
                              <svg
                                className="w-4 h-4 text-gray-500"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2}
                                  d="M13 10V3L4 14h7v7l9-11h-7z"
                                />
                              </svg>
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`text-sm font-medium truncate ${isDark ? "text-gray-200" : "text-gray-800"}`}
                                >
                                  {s.meta.name}
                                </span>
                                {s.hasUpdate && (
                                  <span
                                    className={`px-1.5 py-0.5 text-xs rounded-full flex-shrink-0 ${
                                      isDark
                                        ? "bg-yellow-900/30 text-yellow-400"
                                        : "bg-yellow-100 text-yellow-700"
                                    }`}
                                  >
                                    {t("skill.hasUpdate")}
                                  </span>
                                )}
                                {s.enabled ? (
                                  <span
                                    className="w-1.5 h-1.5 rounded-full bg-green-500 flex-shrink-0"
                                    title={t("skill.enabled")}
                                  />
                                ) : (
                                  <span
                                    className="w-1.5 h-1.5 rounded-full bg-gray-400 flex-shrink-0"
                                    title={t("skill.disabled")}
                                  />
                                )}
                              </div>
                              <span
                                className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}
                              >
                                v{s.meta.version} · {s.meta.author}
                              </span>
                            </div>
                          </div>
                          <div className="flex items-center gap-2 flex-shrink-0">
                            {s.hasUpdate && (
                              <button
                                onClick={() => handleUpdate(s.meta.id)}
                                disabled={updatingIds.has(s.meta.id)}
                                className={`px-2 py-1 text-xs rounded transition-colors ${
                                  isDark
                                    ? "bg-yellow-900/30 text-yellow-400 hover:bg-yellow-800/30"
                                    : "bg-yellow-50 text-yellow-700 hover:bg-yellow-100"
                                }`}
                              >
                                {updatingIds.has(s.meta.id)
                                  ? t("skill.updating")
                                  : t("skill.update")}
                              </button>
                            )}
                            <button
                              onClick={() =>
                                handleToggle(s.meta.id, !s.enabled)
                              }
                              disabled={operatingId === s.meta.id}
                              className={`px-2 py-1 text-xs rounded transition-colors ${
                                s.enabled
                                  ? "bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-300"
                                  : "bg-blue-600 hover:bg-blue-700 text-white"
                              } disabled:opacity-50`}
                            >
                              {s.enabled
                                ? t("common.disable")
                                : t("common.enable")}
                            </button>
                            <button
                              onClick={() => handleClone(s.meta.id)}
                              disabled={
                                operatingId === s.meta.id ||
                                cloningId === s.meta.id
                              }
                              title={t("skill.clone")}
                              className="px-2 py-1 text-xs rounded bg-purple-100 hover:bg-purple-200 text-purple-700 dark:bg-purple-900/30 dark:hover:bg-purple-900/50 dark:text-purple-400 transition-colors disabled:opacity-50"
                            >
                              {t("skill.clone")}
                            </button>
                            <button
                              onClick={() => setUninstallTarget(s.meta.id)}
                              disabled={operatingId === s.meta.id}
                              className="px-2 py-1 text-xs rounded bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900/30 dark:hover:bg-red-900/50 dark:text-red-400 transition-colors disabled:opacity-50"
                            >
                              {t("skill.uninstall")}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* 完全空状态（无推荐无已安装） */}
                {recommended.length === 0 && installed.length === 0 && (
                  <div className="text-center py-12">
                    <div className="text-4xl mb-3">🔍</div>
                    <p
                      className={`text-sm ${isDark ? "text-gray-400" : "text-gray-500"}`}
                    >
                      {t("skill.searchMarketHint")}
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* ── 详情弹窗 ── */}
      {showDetail && selectedSkill && (
        <SkillDetailModal
          skill={selectedSkill}
          isInstalled={isInstalled(selectedSkill.id)}
          isEnabled={isEnabled(selectedSkill.id)}
          installing={operatingId === selectedSkill.id}
          onClose={() => {
            setShowDetail(false);
            setSelectedSkill(null);
          }}
          onInstall={() => handleInstall(selectedSkill.id)}
          onUninstall={async () => {
            try {
              await uninstallSkill(selectedSkill.id);
              addToast("success", t("skill.uninstallSuccess"));
              setShowDetail(false);
              setSelectedSkill(null);
            } catch {
              addToast("error", t("skill.uninstallFailed"));
            }
          }}
          onToggle={(enabled) => handleToggle(selectedSkill.id, enabled)}
        />
      )}

      {/* ── 卸载确认对话框 ── */}
      <ConfirmDialog
        open={uninstallTarget !== null}
        title={t("skill.uninstallSkillTitle")}
        message={t("skill.uninstallMarketSkillConfirm", {
          name: uninstallTarget
            ? (installed.find((s) => s.meta.id === uninstallTarget)?.meta
                .name ?? uninstallTarget)
            : "",
        })}
        confirmText={t("skill.uninstall")}
        variant="danger"
        onConfirm={handleUninstall}
        onCancel={() => setUninstallTarget(null)}
      />

      {/* ── 导入权限审批对话框（5.4）── */}
      <ConfirmDialog
        open={approvalTarget !== null}
        title={t("skill.importApprovalTitle")}
        message={t("skill.importApprovalMsg", {
          name: approvalTarget?.name ?? "",
        })}
        confirmText={t("common.enable")}
        cancelText={t("skill.keepDisabled")}
        onConfirm={handleApproveSkill}
        onCancel={() => setApprovalTarget(null)}
      />
    </div>
  );
}

export default SkillMarketPage;
