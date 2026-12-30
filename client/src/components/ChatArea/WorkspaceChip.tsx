/**
 * 会话工作目录 chip（2026-12-05，方案 `会话工作目录显示与修改-方案.md` §6）。
 *
 * 目标：让用户**随时看到**当前会话真实运行目录（= 下一次工具调用的 cwd = 系统提示
 * 使用的目录），并可只针对本会话修改。
 *
 * 数据来源：`GET /v1/sessions/:id/workspace`（后端与工具/提示词同源解析）。
 * 修改入口：`PATCH /v1/sessions/:id/meta`（`workspace_path`；`null` = 恢复跟随项目）。
 * 状态刷新：`session:meta_updated` SSE 广播（另一窗口/入口改动也能同步）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { open as openDirectoryDialog } from "@tauri-apps/plugin-dialog";
import { sessionService } from "@/services/sessionService";
import { sseService } from "@/services/sseService";
import { useChatStore } from "@/stores/chat";
import { useSessionStore } from "@/stores/sessionStore";
import { toastError } from "@/stores/toastStore";
import { handleClientError } from "@/utils/handleError";
import { DirectoryPickerModal } from "@/components/common/DirectoryPickerModal";
import { listProjectWorktrees } from "@/services/projectService";
import {
  resolveWorkspaceWorktreeKind,
  type WorkspaceWorktreeKind,
} from "@/utils/worktreeKind";
import type { SessionWorkspaceInfo } from "@/types";

/** 取路径末段（同时兼容 Windows `\` 与 POSIX `/`） */
function baseNameOfPath(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/** chip 上显示的主文案（窄屏只用目录名，tooltip 给全路径） */
function resolveWorkspaceChipLabel(
  info: SessionWorkspaceInfo,
  t: (key: string) => string,
): string {
  if (info.strict) return `🔒 ${baseNameOfPath(info.effectiveCwd)}`;
  if (info.source === "bare-default") {
    return t("chat.workspaceChip.sourceBare");
  }
  return baseNameOfPath(info.effectiveCwd);
}

function sourceLabelKey(info: SessionWorkspaceInfo): string {
  if (info.source === "session") return "chat.workspaceChip.sourceSession";
  if (info.source === "project") return "chat.workspaceChip.sourceProject";
  return "chat.workspaceChip.sourceBare";
}

export default function WorkspaceChip({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const streaming = useChatStore((s) => s.isStreaming);
  const [info, setInfo] = useState<SessionWorkspaceInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [worktreeKind, setWorktreeKind] =
    useState<WorkspaceWorktreeKind | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async (id: string): Promise<boolean> => {
    try {
      const next = await sessionService.getWorkspaceInfo(id);
      // 会话可能已切走：落地前复核（避免把 A 的目录显示在 B 上）
      if (useSessionStore.getState().currentSession?.id !== id) return true;
      setInfo(next);
      return true;
    } catch (err) {
      // issue #2450：刷新的 rejection 必须被捕获，避免 unhandled rejection
      handleClientError(err, {
        module: "ui:workspace-chip",
        action: "refreshWorkspaceInfo",
        meta: { sessionId: id },
      });
      return false;
    }
  }, []);

  useEffect(() => {
    setInfo(null);
    setOpen(false);
    if (!sessionId) return;
    let cancelled = false;
    void sessionService.getWorkspaceInfo(sessionId).then(
      (next) => {
        if (cancelled) return;
        setInfo(next);
      },
      (err) => {
        if (cancelled) return;
        handleClientError(err, {
          module: "ui:workspace-chip",
          action: "loadWorkspaceInfo",
          meta: { sessionId },
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // Phase 4.5：Local / Worktree 标识
  useEffect(() => {
    setWorktreeKind(null);
    const projectId = info?.projectId;
    const cwd = info?.effectiveCwd;
    if (!projectId || !cwd) return;
    let cancelled = false;
    listProjectWorktrees(projectId)
      .then((result) => {
        if (cancelled) return;
        setWorktreeKind(resolveWorkspaceWorktreeKind(cwd, result.worktrees));
      })
      .catch(() => {
        // @ignore-catch — 工作树标识查询失败不阻塞目录 chip 展示
      });
    return () => {
      cancelled = true;
    };
  }, [info?.projectId, info?.effectiveCwd]);

  useEffect(() => {
    if (!sessionId) return;
    const onMetaUpdated = (data: unknown) => {
      const id = (data as { id?: string } | null)?.id;
      if (id === sessionId) void refresh(sessionId);
    };
    sseService.on("session:meta_updated", onMetaUpdated);
    return () => sseService.off("session:meta_updated", onMetaUpdated);
  }, [sessionId, refresh]);

  // 点面板外 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const root = rootRef.current;
      if (root && !root.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // 失效提示条等外部入口：打开同一个浮层（单一选择/落库实现）
  useEffect(() => {
    const openChip = () => setOpen(true);
    window.addEventListener("liri:workspace-chip-open", openChip);
    return () =>
      window.removeEventListener("liri:workspace-chip-open", openChip);
  }, []);

  if (!sessionId) return null;

  const isStreaming = streaming || info?.isStreaming === true;
  const locked = info?.strict === true;
  // 裸会话的兜底目录可能尚未创建（编译版首次使用时才建）⇒ 不当作"失效"报警
  const missing = info?.status === "missing" && info.source !== "bare-default";
  const defaultDirPending =
    info?.status === "missing" && info.source === "bare-default";
  const disabled = !info || pending || isStreaming || locked;

  const applyWorkspace = async (workspacePath: string | null) => {
    if (!sessionId || pending) return;
    setPending(true);
    try {
      const ok = await sessionService.updateSessionMeta(sessionId, {
        workspacePath,
      });
      if (!ok) {
        toastError(new Error(t("chat.workspaceChip.changeFailed")));
        return;
      }
      // 后端已更新成功：刷新失败不应误报 changeFailed
      await refresh(sessionId);
      setOpen(false);
    } catch {
      // @ignore-catch — 失败必须让用户看到，不静默假装成功
      toastError(new Error(t("chat.workspaceChip.changeFailed")));
    } finally {
      setPending(false);
    }
  };

  const handlePick = async () => {
    if (disabled) return;
    let selected: string | null = null;
    try {
      const picked = await openDirectoryDialog({
        directory: true,
        multiple: false,
        title: t("chat.workspaceRelocatePick"),
      });
      selected = typeof picked === "string" ? picked : null;
    } catch {
      // @ignore-catch — 非 Tauri（浏览器 dev）无系统目录对话框 ⇒ 打开应用内目录选择器兜底
      setOpen(false);
      setPickerOpen(true);
      return;
    }
    if (selected) await applyWorkspace(selected);
  };

  const handleCopy = async () => {
    if (!info) return;
    try {
      await navigator.clipboard.writeText(info.effectiveCwd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      toastError(new Error(t("chat.toastCopyFailed")));
      handleClientError(err, {
        module: "ui:workspace-chip",
        action: "copyWorkspacePath",
      });
    }
  };

  const tone = locked
    ? "border-gray-300 bg-gray-100 text-gray-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-400"
    : missing
      ? "border-red-300 bg-red-50 text-red-700 dark:border-red-700 dark:bg-red-900/30 dark:text-red-300"
      : info?.source === "bare-default"
        ? "border-gray-300 bg-white text-gray-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-400"
        : "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-300";

  const tooltip = info
    ? [
        info.effectiveCwd,
        t(sourceLabelKey(info)),
        missing ? t("chat.workspaceChip.missing") : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : t("chat.workspaceChip.hint");

  return (
    <div className="relative flex-shrink-0" ref={rootRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={!info}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("chat.workspaceChip.aria", {
          path: info?.effectiveCwd ?? "",
        })}
        title={tooltip}
        className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${tone}`}
      >
        <span className="shrink-0">{locked ? "🔒" : "📁"}</span>
        <span className="max-w-[8rem] truncate">
          {info
            ? resolveWorkspaceChipLabel(info, t)
            : t("chat.workspaceChip.loading")}
        </span>
        {worktreeKind && (
          <span
            className={`shrink-0 rounded px-1 text-[10px] ${
              worktreeKind === "worktree"
                ? "bg-purple-50 text-purple-600 dark:bg-purple-900/30 dark:text-purple-300"
                : "bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300"
            }`}
          >
            {t(
              worktreeKind === "worktree"
                ? "chat.workspaceChip.kindWorktree"
                : "chat.workspaceChip.kindLocal",
            )}
          </span>
        )}
        {missing && <span className="shrink-0">⚠️</span>}
      </button>

      {open && info && (
        <div
          role="dialog"
          aria-label={t("chat.workspaceChip.label")}
          className="absolute right-0 top-full z-30 mt-1 w-80 max-w-[calc(100vw-2rem)] rounded-lg border border-gray-200 bg-white p-3 text-xs shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          <div className="mb-1 font-medium text-gray-700 dark:text-gray-200">
            {t("chat.workspaceChip.label")}
          </div>
          <div className="flex items-start gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-gray-50 px-2 py-1 font-mono text-[11px] text-gray-700 dark:bg-gray-900 dark:text-gray-300">
              {info.effectiveCwd}
            </code>
            <button
              type="button"
              onClick={handleCopy}
              className="shrink-0 rounded px-1.5 py-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
              title={t("chat.workspaceChip.copyPath")}
            >
              {copied ? "✅" : "📋"}
            </button>
          </div>

          <div className="mt-2 space-y-1 text-gray-500 dark:text-gray-400">
            <div>
              {t("chat.workspaceChip.source")}: {t(sourceLabelKey(info))}
            </div>
            {missing && (
              <div className="text-red-600 dark:text-red-400">
                {t("chat.workspaceChip.missing")}
              </div>
            )}
            {defaultDirPending && (
              <div>{t("chat.workspaceChip.defaultDirPending")}</div>
            )}
            {info.roots.length > 1 && (
              <div className="break-all">
                {t("chat.workspaceChip.extraRoots")}:{" "}
                {info.roots.slice(1).join("、")}
              </div>
            )}
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handlePick()}
              disabled={disabled}
              className="rounded-md bg-blue-600 px-2.5 py-1 text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("chat.workspaceChip.change")}
            </button>
            {info.projectId && (
              <button
                type="button"
                onClick={() => void applyWorkspace(null)}
                disabled={disabled}
                className="rounded-md border border-gray-300 px-2.5 py-1 text-gray-600 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {t("chat.workspaceChip.restoreProject")}
              </button>
            )}
          </div>

          <div className="mt-2 text-[11px] text-gray-400 dark:text-gray-500">
            {isStreaming
              ? t("chat.workspaceChip.streamingDisabled")
              : locked
                ? t("chat.workspaceChip.strictDisabled")
                : t("chat.workspaceChip.changeHint")}
          </div>
        </div>
      )}

      <DirectoryPickerModal
        open={pickerOpen}
        initialPath={info?.effectiveCwd}
        onCancel={() => setPickerOpen(false)}
        onSelect={(selected) => {
          setPickerOpen(false);
          void applyWorkspace(selected);
        }}
      />
    </div>
  );
}
