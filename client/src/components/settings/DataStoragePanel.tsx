import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ConfigSection } from "./ConfigComponents";

interface MigrationResultData {
  copied: number;
  skipped: number;
  errors: string[];
  cleaned?: number;
  cleanedErrors?: string[];
}

interface DataStoragePanelProps {
  isDark: boolean;
  configuredDirectory: string | null;
  defaultDirectory: string;
  dataDirectory: string;
  envLiriHome: string | null;
  envLiriDataDir: string | null;
  setDataDirectory: (dir: string) => void;
  dataDirError: string | null;
  dataDirSaved: boolean;
  /** P1-7（2026-12-05）：已保存但需重启才完全生效（运行中的 DB/日志仍指向旧目录） */
  dataDirRequiresRestart: boolean;
  /** P3（2026-12-05）：现有数据体积预估（打开面板时按需请求） */
  dataDirStats: {
    bytes: number;
    files: number;
    truncated?: boolean;
    topLevel?: Array<{ name: string; bytes: number; files: number }>;
    estimatedSeconds?: number;
  } | null;
  dataDirStatsLoading: boolean;
  loadDataDirStats: () => void;
  /** P3：迁移成功后是否在下次启动清理旧目录（默认 false） */
  cleanupOldDirectory: boolean;
  setCleanupOldDirectory: (cleanup: boolean) => void;
  /** P3：deferred = 下次启动；immediate = 本次保存后立即尝试 */
  cleanupMode: "deferred" | "immediate";
  setCleanupMode: (mode: "deferred" | "immediate") => void;
  dataDirCleanupScheduled: boolean;
  migrateData: boolean;
  setMigrateData: (migrate: boolean) => void;
  migrating: boolean;
  migrationResult: MigrationResultData | null;
  handleSaveDataDirectory: () => void;
  handleResetDataDirectory: () => void;
  // P2（2026-11-03）：项目存放位置（项目工作区根）—— 与数据目录分开的一组状态
  projectsDirectory: string;
  projectsConfiguredDirectory: string | null;
  projectsDefaultDirectory: string;
  envProjectsDir: string | null;
  setProjectsDirectory: (dir: string) => void;
  projectsError: string | null;
  projectsSaved: boolean;
  handleSaveProjectsDirectory: () => void;
  handleResetProjectsDirectory: () => void;
}

function MigrationResult({ result }: { result: MigrationResultData }) {
  const { t } = useTranslation();
  return (
    <div
      className={`mt-3 p-3 rounded ${
        result.errors.length > 0
          ? "bg-yellow-50 dark:bg-yellow-900/20"
          : "bg-green-50 dark:bg-green-900/20"
      }`}
    >
      <p className="text-sm text-gray-700 dark:text-gray-300">
        {t("settings.dataMigrateDone")}
        <span className="font-medium">{result.copied}</span>{" "}
        {t("settings.dataMigrateCopiedSkipped", { skipped: result.skipped })}
      </p>
      {result.cleaned !== undefined && (
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          {t("settings.dataCleanedInfo", { n: result.cleaned })}
        </p>
      )}
      {result.errors.length > 0 && (
        <div className="mt-2">
          <p className="text-xs text-red-500">
            {t("settings.dataMigrateErrors")}
          </p>
          {result.errors.slice(0, 3).map((err, idx) => (
            <p key={idx} className="text-xs text-red-500">
              {err}
            </p>
          ))}
        </div>
      )}
      {result.cleanedErrors && result.cleanedErrors.length > 0 && (
        <div className="mt-2">
          <p className="text-xs text-yellow-500">
            {t("settings.dataCleanWarnings")}
          </p>
          {result.cleanedErrors.slice(0, 3).map((err, idx) => (
            <p key={idx} className="text-xs text-yellow-500">
              {err}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** 人类可读体积（P3：迁移前预估展示） */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** 数据存储管理面板 — 从 SettingsPage.tsx 内联内容提取 */
function DataStoragePanel({
  isDark,
  configuredDirectory,
  defaultDirectory,
  dataDirectory,
  envLiriHome,
  envLiriDataDir,
  setDataDirectory,
  dataDirError,
  dataDirSaved,
  dataDirRequiresRestart,
  dataDirStats,
  dataDirStatsLoading,
  loadDataDirStats,
  cleanupOldDirectory,
  setCleanupOldDirectory,
  cleanupMode,
  setCleanupMode,
  dataDirCleanupScheduled,
  migrateData,
  setMigrateData,
  migrating,
  migrationResult,
  handleSaveDataDirectory,
  handleResetDataDirectory,
  projectsDirectory,
  projectsConfiguredDirectory,
  projectsDefaultDirectory,
  envProjectsDir,
  setProjectsDirectory,
  projectsError,
  projectsSaved,
  handleSaveProjectsDirectory,
  handleResetProjectsDirectory,
}: DataStoragePanelProps) {
  const { t } = useTranslation();
  // P3（2026-12-05）：面板打开时统计一次现有数据体积（与"迁移现有数据"配套提示）
  useEffect(() => {
    loadDataDirStats();
  }, [loadDataDirStats]);
  const effectiveDir = configuredDirectory || defaultDirectory || dataDirectory;
  let envInfo: string | null = null;
  if (
    envLiriHome &&
    configuredDirectory &&
    envLiriHome !== configuredDirectory
  ) {
    envInfo = t("settings.dataEnvLiriHomePriority", { dir: envLiriHome });
  } else if (envLiriHome && !configuredDirectory) {
    envInfo = t("settings.dataEnvLiriHome", { dir: envLiriHome });
  } else if (envLiriDataDir) {
    envInfo = t("settings.dataEnvLiriDataDir", { dir: envLiriDataDir });
  }

  const projectsEffectiveDir =
    envProjectsDir || projectsConfiguredDirectory || projectsDefaultDirectory;
  // P2-11（2026-12-05）：LIRI_DATA_DIR 接管时，设置值不会生效 ⇒ 禁用保存（明确告知）
  const dataDirLocked = Boolean(envLiriDataDir);

  return (
    <>
    <ConfigSection isDark={isDark}>
      <div className="mb-3 px-3 py-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded text-xs">
        <p className="text-blue-700 dark:text-blue-300">
          <span className="font-medium">{t("settings.dataEffectiveDir")}</span>
          <code className="ml-1">{effectiveDir}</code>
        </p>
        {envInfo && (
          <p className="text-yellow-600 dark:text-yellow-400 mt-1">
            ⚠️ {envInfo}
          </p>
        )}
      </div>

      <input
        type="text"
        value={dataDirectory}
        onChange={(e) => setDataDirectory(e.target.value)}
        placeholder={t("settings.dataDirPlaceholder")}
        disabled={dataDirLocked}
        className="w-full px-3 py-2 text-sm border rounded bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 disabled:opacity-60 disabled:cursor-not-allowed"
      />
      {dataDirLocked && (
        <p className="text-xs text-yellow-600 dark:text-yellow-400 mt-2">
          {t("settings.dataLockedByEnv")}
        </p>
      )}
      {configuredDirectory && (
        <p className="text-xs text-gray-500 mt-2">
          {t("settings.dataDirCustomConfigured")}
        </p>
      )}
      {!configuredDirectory && defaultDirectory && (
        <p className="text-xs text-gray-500 mt-2">
          {t("settings.dataDefaultDir", { dir: defaultDirectory })}
        </p>
      )}
      {dataDirError && (
        <p className="text-xs text-red-500 mt-2">{dataDirError}</p>
      )}
      <div className="flex items-center gap-2 mt-3">
        <input
          type="checkbox"
          id="migrateData"
          checked={migrateData}
          onChange={(e) => setMigrateData(e.target.checked)}
          disabled={dataDirLocked}
          className="w-4 h-4 disabled:opacity-60 disabled:cursor-not-allowed"
        />
        <label
          htmlFor="migrateData"
          className="text-sm text-gray-700 dark:text-gray-300"
        >
          {t("settings.dataMigrateExisting")}
        </label>
      </div>

      {migrateData && (
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          {dataDirStatsLoading
            ? t("settings.dataMigrateEstimating")
            : dataDirStats
              ? `${t("settings.dataMigrateEstimate", {
                  size: formatBytes(dataDirStats.bytes),
                  files: dataDirStats.files,
                })}${
                  dataDirStats.truncated
                    ? t("settings.dataMigrateEstimateTruncated")
                    : ""
                }`
              : null}
        </p>
      )}

      {migrateData && dataDirStats?.topLevel?.length ? (
        <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          <p>
            {t("settings.dataMigrateBreakdown")}{" "}
            {dataDirStats.topLevel
              .slice(0, 3)
              .map((item) => `${item.name} ${formatBytes(item.bytes)}`)
              .join(" · ")}
          </p>
          {dataDirStats.estimatedSeconds !== undefined && (
            <p>{t("settings.dataMigrateEta", { seconds: dataDirStats.estimatedSeconds })}</p>
          )}
        </div>
      ) : null}

      {migrateData && (
        <div className="flex items-start gap-2 mt-2">
          <input
            type="checkbox"
            id="cleanupOldDirectory"
            checked={cleanupOldDirectory}
            onChange={(e) => setCleanupOldDirectory(e.target.checked)}
            disabled={dataDirLocked}
            className="w-4 h-4 mt-0.5 disabled:opacity-60 disabled:cursor-not-allowed"
          />
          <div>
            <label
              htmlFor="cleanupOldDirectory"
              className="text-sm text-gray-700 dark:text-gray-300"
            >
              {t("settings.dataCleanupOldDirectory")}
            </label>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              {t("settings.dataCleanupHint")}
            </p>
            <div className="flex items-center gap-2 mt-1">
              <label
                htmlFor="cleanupMode"
                className="text-xs text-gray-500 dark:text-gray-400"
              >
                {t("settings.dataCleanupMode")}
              </label>
              <select
                id="cleanupMode"
                value={cleanupMode}
                onChange={(e) =>
                  setCleanupMode(
                    e.target.value === "immediate" ? "immediate" : "deferred",
                  )
                }
                disabled={dataDirLocked || migrating}
                className="text-xs px-2 py-1 border rounded bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 disabled:opacity-60"
              >
                <option value="deferred">
                  {t("settings.dataCleanupModeDeferred")}
                </option>
                <option value="immediate">
                  {t("settings.dataCleanupModeImmediate")}
                </option>
              </select>
            </div>
            {cleanupMode === "immediate" && (
              <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                {t("settings.dataCleanupImmediateHint")}
              </p>
            )}
          </div>
        </div>
      )}

      {migrating && (
        <div className="mt-3 px-3 py-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded">
          <div className="flex items-center gap-2">
            <span className="inline-block w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
            <span className="text-sm text-amber-700 dark:text-amber-300">
              {t("settings.dataMigrating")}
            </span>
          </div>
        </div>
      )}

      {migrationResult && <MigrationResult result={migrationResult} />}
      {dataDirRequiresRestart && (
        <div className="mt-3 px-3 py-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded text-xs">
          <p className="text-amber-700 dark:text-amber-300">
            {t("settings.dataRestartRequired")}
          </p>
        </div>
      )}
      {dataDirCleanupScheduled && (
        <div className="mt-3 px-3 py-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded text-xs">
          <p className="text-amber-700 dark:text-amber-300">
            {t("settings.dataCleanupScheduled")}
          </p>
        </div>
      )}
      <div className="flex gap-2 mt-3">
        <button
          onClick={handleSaveDataDirectory}
          disabled={migrating || dataDirLocked}
          className="px-3 py-1.5 text-sm rounded bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {t("settings.dataApply")}
        </button>
        {configuredDirectory && (
          <button
            onClick={handleResetDataDirectory}
            disabled={migrating || dataDirLocked}
            className="px-3 py-1.5 text-sm rounded bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t("settings.restoreDefault")}
          </button>
        )}
        {dataDirSaved && !migrationResult && (
          <span className="text-xs text-green-500 self-center">
            {t("settings.saved")}
          </span>
        )}
      </div>
    </ConfigSection>

    {/* P2（2026-11-03）：项目存放位置 —— 项目工作区根，与运行数据目录分开 */}
    <ConfigSection
      title={t("settings.projectsDirTitle")}
      description={t("settings.projectsDirDesc")}
      isDark={isDark}
    >
      <div className="mb-3 px-3 py-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded text-xs">
        <p className="text-blue-700 dark:text-blue-300">
          <span className="font-medium">{t("settings.dataEffectiveDir")}</span>
          <code className="ml-1">{projectsEffectiveDir}</code>
        </p>
        {envProjectsDir && (
          <p className="text-yellow-600 dark:text-yellow-400 mt-1">
            ⚠️ {t("settings.projectsDirEnv", { dir: envProjectsDir })}
          </p>
        )}
      </div>

      <input
        type="text"
        value={projectsDirectory}
        onChange={(e) => setProjectsDirectory(e.target.value)}
        placeholder={projectsDefaultDirectory}
        className="w-full px-3 py-2 text-sm border rounded bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600"
      />
      {projectsConfiguredDirectory && (
        <p className="text-xs text-gray-500 mt-2">
          {t("settings.dataDirCustomConfigured")}
        </p>
      )}
      {!projectsConfiguredDirectory && projectsDefaultDirectory && (
        <p className="text-xs text-gray-500 mt-2">
          {t("settings.dataDefaultDir", { dir: projectsDefaultDirectory })}
        </p>
      )}
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        {t("settings.projectsDirHint")}
      </p>
      {projectsError && (
        <p className="text-xs text-red-500 mt-2">{projectsError}</p>
      )}

      <div className="flex gap-2 mt-3">
        <button
          onClick={handleSaveProjectsDirectory}
          className="px-3 py-1.5 text-sm rounded bg-blue-600 hover:bg-blue-700 text-white"
        >
          {t("settings.dataApply")}
        </button>
        {projectsConfiguredDirectory && (
          <button
            onClick={handleResetProjectsDirectory}
            className="px-3 py-1.5 text-sm rounded bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300"
          >
            {t("settings.restoreDefault")}
          </button>
        )}
        {projectsSaved && (
          <span className="text-xs text-green-500 self-center">
            {t("settings.saved")}
          </span>
        )}
      </div>
    </ConfigSection>
    </>
  );
}

export default DataStoragePanel;
