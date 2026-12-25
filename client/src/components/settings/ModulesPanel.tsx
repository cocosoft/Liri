/**
 * ModulesPanel — 功能模块管理（启用/停用、固定、固定顺序）。
 *
 * 消费 root-store 的 FeatureSlice：`toggleModule / pinModule / unpinModule /
 * reorderPinned` 四个既有能力在此接入用户界面；后端 `/v1/app/info` 下发的
 * `modules.disabled` 经 `applyBackendModuleEnablement()` 同步后，被后端禁用的
 * 模块在此明确标注且禁止前端重新启用（前后端启停同源）。
 */
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useRootStore } from "@/stores/root-store";
import { getModuleLabel } from "@/stores/root-store/moduleRegistry";
import type { FeatureModule } from "@/stores/root-store/types";
import { ConfigSection, ToggleConfig } from "./ConfigComponents";

export interface ModulesPanelProps {
  isDark: boolean;
}

export default function ModulesPanel({ isDark }: ModulesPanelProps) {
  const { t } = useTranslation();
  const modules = useRootStore((s) => s.modules);
  const pinnedModuleIds = useRootStore((s) => s.pinnedModuleIds);
  const backendDisabledModuleIds = useRootStore(
    (s) => s.backendDisabledModuleIds,
  );
  const toggleModule = useRootStore((s) => s.toggleModule);
  const pinModule = useRootStore((s) => s.pinModule);
  const unpinModule = useRootStore((s) => s.unpinModule);
  const reorderPinned = useRootStore((s) => s.reorderPinned);

  const pinnedSet = useMemo(() => new Set(pinnedModuleIds), [pinnedModuleIds]);
  const backendDisabledSet = useMemo(
    () => new Set(backendDisabledModuleIds),
    [backendDisabledModuleIds],
  );
  const byId = useMemo(
    () => new Map(modules.map((m) => [m.id, m])),
    [modules],
  );
  const pinned = pinnedModuleIds
    .map((id) => byId.get(id))
    .filter((m): m is FeatureModule => Boolean(m));
  const others = modules.filter((m) => !pinnedSet.has(m.id));

  const labelOf = (module: FeatureModule) => t(getModuleLabel(module.type));
  const textSecondary = isDark ? "text-gray-400" : "text-gray-500";
  const rowClass =
    "flex items-center justify-between gap-3 py-2.5 border-b border-gray-100 dark:border-gray-700 last:border-b-0";
  const actionClass =
    "rounded border border-gray-200 px-2 py-0.5 text-xs text-gray-600 hover:border-blue-400 hover:text-blue-600 disabled:opacity-40 disabled:cursor-not-allowed dark:border-gray-600 dark:text-gray-300";

  function renderRow(
    module: FeatureModule,
    options: { pinnedRow?: boolean; pinIndex?: number },
  ) {
    const label = labelOf(module);
    const backendDisabled = backendDisabledSet.has(module.id);
    return (
      <div
        key={module.id}
        data-testid={`module-row-${module.id}`}
        className={rowClass}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span
              className={`text-sm font-medium ${isDark ? "text-gray-200" : "text-gray-800"}`}
            >
              {label}
            </span>
            {backendDisabled ? (
              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                {t("settings.modulesBackendDisabled")}
              </span>
            ) : (
              <span className={`text-[11px] ${textSecondary}`}>
                {module.enabled
                  ? t("settings.modulesEnabled")
                  : t("settings.modulesDisabled")}
              </span>
            )}
          </div>
          <p className={`mt-0.5 text-xs ${textSecondary}`}>
            {t("settings.modulesId", { id: module.id })}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <ToggleConfig
            isDark={isDark}
            checked={module.enabled && !backendDisabled}
            disabled={backendDisabled}
            ariaLabel={t("settings.modulesToggleAria", { name: label })}
            onChange={() => toggleModule(module.id)}
          />
          {options.pinnedRow && options.pinIndex !== undefined ? (
            <>
              <button
                type="button"
                className={actionClass}
                aria-label={`${t("settings.modulesMoveUp")} ${label}`}
                disabled={options.pinIndex === 0}
                onClick={() =>
                  reorderPinned(options.pinIndex!, options.pinIndex! - 1)
                }
              >
                ↑
              </button>
              <button
                type="button"
                className={actionClass}
                aria-label={`${t("settings.modulesMoveDown")} ${label}`}
                disabled={options.pinIndex === pinned.length - 1}
                onClick={() =>
                  reorderPinned(options.pinIndex!, options.pinIndex! + 1)
                }
              >
                ↓
              </button>
              <button
                type="button"
                className={actionClass}
                aria-label={`${t("settings.modulesUnpin")} ${label}`}
                onClick={() => unpinModule(module.id)}
              >
                {t("settings.modulesUnpin")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className={actionClass}
              aria-label={`${t("settings.modulesPin")} ${label}`}
              onClick={() => pinModule(module.id)}
            >
              {t("settings.modulesPin")}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <ConfigSection
        title={t("settings.modules")}
        description={t("settings.modulesDesc")}
        isDark={isDark}
      >
        <p className={`text-xs ${textSecondary}`}>
          {t("settings.modulesBackendSyncHint")}
        </p>
      </ConfigSection>

      <ConfigSection
        title={t("settings.modulesPinned")}
        description={t("settings.modulesPinnedDesc")}
        isDark={isDark}
      >
        {pinned.length === 0 ? (
          <p className={`text-sm ${textSecondary}`}>
            {t("settings.modulesEmptyPinned")}
          </p>
        ) : (
          pinned.map((module, index) =>
            renderRow(module, { pinnedRow: true, pinIndex: index }),
          )
        )}
      </ConfigSection>

      <ConfigSection
        title={t("settings.modulesOther")}
        description={t("settings.modulesOtherDesc")}
        isDark={isDark}
      >
        {others.length === 0 ? (
          <p className={`text-sm ${textSecondary}`}>
            {t("settings.modulesEmptyOther")}
          </p>
        ) : (
          others.map((module) => renderRow(module, {}))
        )}
      </ConfigSection>
    </div>
  );
}
