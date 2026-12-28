/**
 * HarnessPolicyPanel —— Freehand 对标开关的前端管理面板（设置 → AI → Harness 策略）
 *
 * 覆盖 4 个后端已落地的设置命名空间：
 * - 提示词档位（`settings.promptTier`：standard | lean）
 * - 每轮上下文计量表（`settings.contextMeter`）
 * - 模型主动压缩（`settings.modelCompaction`）
 * - 命令超时策略（`settings.shellTimeout`：defaultTimeoutMs / maxTimeoutMs）
 *
 * 工具面档位（`settings.toolSurface`）已有实现位于 ToolsPanel，本面板仅只读展示并给出跳转，
 * 不复制第二份写入口（frontend.md §4.4.2 同域两门）。
 *
 * 硬边界：
 * - 读取失败 ⇒ 显示错误态并禁用保存，不得用默认值覆盖后端真实配置；
 * - 保存前前端校验超时范围；非法输入不发 PUT；
 * - 保存失败如实显示失败，不显示“已保存”。
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ConfigItem,
  ConfigSection,
  SelectConfig,
  TextConfig,
  ToggleConfig,
} from "./ConfigComponents";
import {
  harnessPolicyService,
  HARNESS_TIMEOUT_LIMITS,
  normalizePromptTierValue,
  validateShellTimeoutPolicy,
  type PromptTier,
  type ShellTimeoutValidationError,
} from "../../services/harnessPolicyService";
import {
  toolService,
  type ToolSurfaceProfile,
} from "../../services/toolService";

export interface HarnessPolicyPanelProps {
  isDark: boolean;
  /** 跳转到「工具可见性」设置子页（由 SettingsPage 注入 switchNav("tools")） */
  onOpenTools?: () => void;
}

const SURFACE_LABEL_KEYS: Record<ToolSurfaceProfile, string> = {
  minimal: "settings.toolsSurfaceMinimal",
  lean: "settings.toolsSurfaceLean",
  standard: "settings.toolsSurfaceStandard",
  full: "settings.toolsSurfaceFull",
};

const TIMEOUT_ERROR_KEYS: Record<ShellTimeoutValidationError, string> = {
  min: "settings.harnessTimeoutMin",
  max: "settings.harnessTimeoutMax",
  defaultExceedsMax: "settings.harnessTimeoutDefaultExceedsMax",
};

function parseTimeoutInput(value: string): number {
  if (!value.trim()) return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : Number.NaN;
}

export default function HarnessPolicyPanel({
  isDark,
  onOpenTools,
}: HarnessPolicyPanelProps) {
  const { t } = useTranslation();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [timeoutError, setTimeoutError] =
    useState<ShellTimeoutValidationError | null>(null);

  const [promptTier, setPromptTier] = useState<PromptTier>("standard");
  const [contextMeter, setContextMeter] = useState(false);
  const [modelCompaction, setModelCompaction] = useState(false);
  const [defaultTimeoutInput, setDefaultTimeoutInput] = useState(
    String(HARNESS_TIMEOUT_LIMITS.defaultDefaultMs),
  );
  const [maxTimeoutInput, setMaxTimeoutInput] = useState(
    String(HARNESS_TIMEOUT_LIMITS.defaultMaxMs),
  );
  const [toolSurface, setToolSurface] = useState<ToolSurfaceProfile | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError(false);
      try {
        const [policy, surface] = await Promise.all([
          harnessPolicyService.get(),
          // 只读摘要：工具面读取失败不阻断策略面板保存
          toolService.getToolSurface().catch(() => null),
        ]);
        if (cancelled) return;
        setPromptTier(policy.promptTier);
        setContextMeter(policy.contextMeter);
        setModelCompaction(policy.modelCompaction);
        setDefaultTimeoutInput(String(policy.shellTimeout.defaultTimeoutMs));
        setMaxTimeoutInput(String(policy.shellTimeout.maxTimeoutMs));
        setToolSurface(surface);
      } catch {
        if (cancelled) return;
        setLoadError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const markDirty = () => {
    setSaved(false);
    setSaveError(false);
  };

  const handleSave = async () => {
    setSaved(false);
    setSaveError(false);
    setTimeoutError(null);

    const shellTimeout = {
      defaultTimeoutMs: parseTimeoutInput(defaultTimeoutInput),
      maxTimeoutMs: parseTimeoutInput(maxTimeoutInput),
    };
    const validation = validateShellTimeoutPolicy(shellTimeout);
    if (validation) {
      setTimeoutError(validation);
      return;
    }

    setSaving(true);
    try {
      await harnessPolicyService.save({
        promptTier,
        contextMeter,
        modelCompaction,
        shellTimeout,
      });
      setSaved(true);
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  };

  const profileLabel = toolSurface ? t(SURFACE_LABEL_KEYS[toolSurface]) : "-";

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden">
      <ConfigSection
        title={t("settings.harness")}
        description={t("settings.harnessDesc")}
        isDark={isDark}
      >
        {loading ? (
          <div className="py-4 text-sm text-gray-400 dark:text-gray-500">
            {t("settings.harnessLoading")}
          </div>
        ) : loadError ? (
          <div
            role="alert"
            className="py-3 text-sm text-red-600 dark:text-red-400"
          >
            {t("settings.harnessLoadFailed")}
          </div>
        ) : (
          <>
            <ConfigItem
              label={t("settings.harnessPromptTier")}
              description={t("settings.harnessPromptTierDesc")}
              isDark={isDark}
            >
              <SelectConfig
                isDark={isDark}
                value={promptTier}
                onChange={(value) => {
                  setPromptTier(normalizePromptTierValue(value));
                  markDirty();
                }}
                options={[
                  {
                    value: "standard",
                    label: t("settings.harnessPromptTierStandard"),
                  },
                  {
                    value: "lean",
                    label: t("settings.harnessPromptTierLean"),
                  },
                ]}
              />
            </ConfigItem>

            <ConfigItem
              label={t("settings.harnessContextMeter")}
              description={t("settings.harnessContextMeterDesc")}
              isDark={isDark}
            >
              <ToggleConfig
                isDark={isDark}
                checked={contextMeter}
                ariaLabel={t("settings.harnessContextMeter")}
                onChange={(checked) => {
                  setContextMeter(checked);
                  markDirty();
                }}
              />
            </ConfigItem>

            <ConfigItem
              label={t("settings.harnessModelCompaction")}
              description={t("settings.harnessModelCompactionDesc")}
              isDark={isDark}
            >
              <ToggleConfig
                isDark={isDark}
                checked={modelCompaction}
                ariaLabel={t("settings.harnessModelCompaction")}
                onChange={(checked) => {
                  setModelCompaction(checked);
                  markDirty();
                }}
              />
            </ConfigItem>

            <div className="mt-4 border-t border-gray-100 pt-3 dark:border-gray-700">
              <h4
                className={`text-sm font-medium ${isDark ? "text-gray-200" : "text-gray-700"}`}
              >
                {t("settings.harnessShellTimeout")}
              </h4>
              <p
                className={`text-xs mt-0.5 ${isDark ? "text-gray-500" : "text-gray-400"}`}
              >
                {t("settings.harnessShellTimeoutDesc")}
              </p>
            </div>

            <ConfigItem
              label={t("settings.harnessShellDefaultTimeout")}
              isDark={isDark}
            >
              <TextConfig
                isDark={isDark}
                type="number"
                value={defaultTimeoutInput}
                onChange={(value) => {
                  setDefaultTimeoutInput(value);
                  setTimeoutError(null);
                  markDirty();
                }}
              />
            </ConfigItem>

            <ConfigItem
              label={t("settings.harnessShellMaxTimeout")}
              isDark={isDark}
            >
              <TextConfig
                isDark={isDark}
                type="number"
                value={maxTimeoutInput}
                onChange={(value) => {
                  setMaxTimeoutInput(value);
                  setTimeoutError(null);
                  markDirty();
                }}
              />
            </ConfigItem>

            {timeoutError && (
              <p
                role="alert"
                className="text-xs text-red-600 dark:text-red-400"
              >
                {t(TIMEOUT_ERROR_KEYS[timeoutError])}
              </p>
            )}

            <ConfigItem
              label={t("settings.harnessToolsSurface")}
              description={t("settings.harnessToolsSurfaceDesc", {
                profile: profileLabel,
              })}
              isDark={isDark}
            >
              {onOpenTools && (
                <button
                  type="button"
                  onClick={onOpenTools}
                  className="px-3 py-1.5 text-sm border rounded border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
                >
                  {t("settings.harnessOpenTools")}
                </button>
              )}
            </ConfigItem>
          </>
        )}

        {!loading && (
          <div className="mt-4 flex items-center gap-3">
            <button
              type="button"
              disabled={loadError || saving}
              onClick={() => void handleSave()}
              className={`px-4 py-1.5 text-sm rounded text-white ${
                loadError || saving
                  ? "bg-gray-400 cursor-not-allowed"
                  : "bg-blue-500 hover:bg-blue-600"
              }`}
            >
              {saving ? t("settings.harnessSaving") : t("settings.harnessSave")}
            </button>
            {saved && (
              <span
                role="status"
                className="text-xs text-green-600 dark:text-green-400"
              >
                {t("settings.harnessSaved")}
              </span>
            )}
            {saveError && (
              <span
                role="alert"
                className="text-xs text-red-600 dark:text-red-400"
              >
                {t("settings.harnessSaveFailed")}
              </span>
            )}
          </div>
        )}
      </ConfigSection>
    </div>
  );
}
