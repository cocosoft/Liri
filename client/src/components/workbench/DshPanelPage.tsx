/**
 * DSH 插件面板（U1）：通过宿主 `/v1/dsh-compat/panel` 获取嵌入式 DSH Web 会话 URL，
 * 以 iframe 托管真实的 DSH Web 客户端面（未修改的 dsh.client/UI 插件在其中渲染）。
 * 功能默认关闭；未启用或启动失败时给出明确提示。
 */
import { useCallback, useEffect, useState } from "react";

interface PanelResponse {
  enabled?: boolean;
  url?: string;
  reason?: string;
  error?: { message?: string };
}

export default function DshPanelPage() {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "disabled"; reason?: string }
    | { kind: "error"; message: string }
    | { kind: "ready"; url: string }
  >({ kind: "loading" });

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const response = await fetch("/v1/dsh-compat/panel");
      const payload = (await response.json()) as PanelResponse;
      if (!response.ok) {
        setState({
          kind: "error",
          message: payload.error?.message ?? `HTTP ${response.status}`,
        });
        return;
      }
      if (!payload.enabled) {
        setState({ kind: "disabled", reason: payload.reason });
        return;
      }
      if (!payload.url) {
        setState({ kind: "error", message: "missing panel url" });
        return;
      }
      setState({ kind: "ready", url: payload.url });
    } catch (error) {
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (state.kind === "loading") {
    return (
      <div className="p-6 text-sm text-[var(--color-text-secondary)]">
        正在启动嵌入的 DSH 运行时…
      </div>
    );
  }
  if (state.kind === "disabled") {
    return (
      <div className="p-6 text-sm">
        <h2 className="mb-2 text-base font-semibold">DSH 插件面板</h2>
        <p>
          该功能默认关闭。设置环境变量 LIRI_DSH_COMPAT_ENABLED=true 后重启 Liri
          即可启用。
        </p>
        {state.reason ? (
          <p className="mt-2 text-[var(--color-text-secondary)]">
            {state.reason}
          </p>
        ) : null}
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="p-6 text-sm">
        <h2 className="mb-2 text-base font-semibold">DSH 插件面板启动失败</h2>
        <p role="alert">{state.message}</p>
        <button
          type="button"
          className="mt-3 rounded border px-3 py-1"
          onClick={() => void load()}
        >
          重试
        </button>
      </div>
    );
  }
  return (
    <div className="flex h-full w-full flex-col">
      <iframe
        title="DSH 插件面板"
        src={state.url}
        className="h-full w-full flex-1 border-0"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
        referrerPolicy="no-referrer"
      />
    </div>
  );
}
