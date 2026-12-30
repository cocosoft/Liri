/**
 * RuntimeVersionDriftBar —— #2661：运行中进程与磁盘代码/构建漂移提示条。
 *
 * 长驻进程在修复提交后仍运行旧代码，用户看到的行为与仓库最新源码不一致。
 * 后端 `/v1/app/info` 返回 `runtime.drift`（running vs disk commit / 构建时间），
 * 这里只做非阻断提示；重启 Liri 后生效。接口不可用或未漂移时不渲染任何内容。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { httpLegacy } from "../../services/httpClient";
import { createLogger } from "@/utils/logger";

const logger = createLogger("components:runtime-drift");

interface AppInfoRuntimeDrift {
  drifted?: boolean;
  running?: { buildCommit?: string; appVersion?: string };
  disk?: { buildCommit?: string | null };
}

interface AppInfoResponse {
  runtime?: { drift?: AppInfoRuntimeDrift };
}

interface RuntimeVersionDriftBarProps {
  fluid?: boolean;
}

function RuntimeVersionDriftBar({ fluid }: RuntimeVersionDriftBarProps) {
  const { t } = useTranslation();
  const [drift, setDrift] = useState<AppInfoRuntimeDrift | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const info = await httpLegacy.get<AppInfoResponse>("/v1/app/info");
        if (!cancelled) setDrift(info?.runtime?.drift ?? null);
      } catch (err) {
        // @ignore-catch —— 版本漂移提示属增强信息，接口不可用不影响聊天
        logger.warn("读取运行时版本漂移信息失败", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!drift?.drifted || dismissed) return null;

  const running =
    drift.running?.buildCommit || drift.running?.appVersion || "unknown";
  const disk = drift.disk?.buildCommit || "unknown";

  return (
    <div className="w-full px-3 pb-1">
      <div className={fluid ? "w-full" : "max-w-3xl mx-auto"}>
        <div
          role="status"
          className="flex items-start gap-2 px-4 py-2 rounded-xl border text-xs bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400"
        >
          <span className="text-sm shrink-0 leading-5">⚠️</span>
          <span className="flex-1 min-w-0 leading-5">
            {t("chat.runtimeVersionDrift", {
              running,
              disk,
              defaultValue:
                "检测到磁盘代码/构建有更新（运行 {{running}} → 磁盘 {{disk}}），当前进程仍运行旧版本；重启 Liri 后新修复才会生效。",
            })}
          </span>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            aria-label={t("chat.dismiss", "关闭")}
            className="shrink-0 hover:underline"
          >
            ×
          </button>
        </div>
      </div>
    </div>
  );
}

export default RuntimeVersionDriftBar;
