/**
 * DSH 插件面板（U1）：通过宿主 `/v1/dsh-compat/panel` 获取嵌入式 DSH Web 会话 URL，
 * 以 iframe 托管真实的 DSH Web 客户端面（未修改的 dsh.client/UI 插件在其中渲染）。
 *
 * 默认内建懒启动：首次打开时宿主按需准备/启动嵌入 DSH 运行时，面板轮询状态并在
 * 就绪后加载 iframe；`LIRI_DSH_COMPAT_ENABLED=false` 时显示已关闭。
 */
import { useEffect, useState } from "react";

interface PanelResponse {
  enabled?: boolean;
  state?: "disabled" | "idle" | "starting" | "ready" | "error";
  url?: string;
  reason?: string;
  error?: { message?: string };
}

type PanelViewState =
  | { kind: "loading" }
  | { kind: "starting" }
  | { kind: "disabled"; reason?: string }
  | { kind: "error"; message: string }
  | { kind: "ready"; url: string };

const POLL_INTERVAL_MS = 1500;

export default function DshPanelPage() {
  const [state, setState] = useState<PanelViewState>({ kind: "loading" });
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    setState({ kind: "loading" });

    const poll = async (): Promise<void> => {
      try {
        const url =
          retryNonce > 0 && first
            ? "/v1/dsh-compat/panel?retry=1"
            : "/v1/dsh-compat/panel";
        first = false;
        const response = await fetch(url);
        const payload = (await response.json()) as PanelResponse;
        if (cancelled) return;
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
        if (payload.state === "error") {
          setState({
            kind: "error",
            message: payload.error?.message ?? "DSH 运行时启动失败",
          });
          return;
        }
        if (payload.state === "ready" || payload.url) {
          if (!payload.url) {
            setState({ kind: "error", message: "missing panel url" });
            return;
          }
          setState({ kind: "ready", url: payload.url });
          return;
        }
        if (payload.state === "starting" || payload.state === "idle") {
          setState({ kind: "starting" });
          timer = setTimeout(() => {
            void poll();
          }, POLL_INTERVAL_MS);
          return;
        }
        setState({ kind: "error", message: "unexpected panel state" });
      } catch (error) {
        if (cancelled) return;
        setState({
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [retryNonce]);

  if (state.kind === "loading" || state.kind === "starting") {
    return (
      <div className="p-6 text-sm text-[var(--color-text-secondary)]" role="status">
        {state.kind === "loading"
          ? "正在检查 DSH 插件面板状态…"
          : "正在准备并启动嵌入的 DSH 运行时（首次使用需要下载 Node/DSH 运行时，可能需要几分钟）…"}
      </div>
    );
  }
  if (state.kind === "disabled") {
    return (
      <div className="p-6 text-sm">
        <h2 className="mb-2 text-base font-semibold">DSH 插件面板</h2>
        <p>
          DSH 插件面板默认随 Liri 内置，首次打开时按需启动嵌入 DSH 运行时；
          当前已通过 LIRI_DSH_COMPAT_ENABLED=false 关闭。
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
          onClick={() => setRetryNonce((value) => value + 1)}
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
