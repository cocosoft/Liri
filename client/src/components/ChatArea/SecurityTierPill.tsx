/**
 * 会话级「默认安全档位」胶囊（2026-12-20，P0 默认安全 Web UI）
 *
 * 三档 preset（仅工作区 / 需确认 / 全开）的 Web 入口：选中后经
 * `sessionService.updateSessionSecurityTier` → `PATCH /v1/sessions/:id/meta { security_tier }`
 * 写入，底层字段由后端 `resolveSecurityTier` 单一映射（与 CLI `/permissions tier set` 同源）。
 *
 * 口径：
 * - 当前档只用于展示高亮（`resolveSecurityTierView`），不参与权限判定；
 * - 切「全开」需二次确认（与 `PermissionModeMenu` 的 bypass 确认一致）；
 * - 成功后就地刷新会话字段（取后端回显的 `security_preset`，不复制映射表）；
 * - 失败 / 响应缺少合法 preset 时提示错误，不伪造成功（CS03）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ApprovalMode,
  AutonomyMode,
  SecurityTier,
  SecurityTierPreset,
  SessionPermissionMode,
} from "@/types";
import { sessionService } from "@/services/sessionService";
import { handleClientError } from "@/utils/handleError";
import { toastError } from "@/stores/toastStore";
import {
  autonomyPatchForTier,
  resolveSecurityTierView,
  SECURITY_TIER_KEYS,
} from "./securityTierOptions";
import PermissionModeIcon from "./permissionModeIcons";

interface SecurityTierPillProps {
  /** 绑定会话 id；缺省时禁用 */
  sessionId?: string;
  /** 当前会话权限模式（源：metadata.permission_mode） */
  permissionMode?: SessionPermissionMode;
  /** 当前会话审批模式（源：metadata.approvalMode） */
  approvalMode?: ApprovalMode;
  /** 当前会话自主度（切「需确认」与许愿式互斥时需一并收回） */
  autonomy?: AutonomyMode;
  /** 会话类型（本地桌面会话缺省档展示为「仅工作区」） */
  sessionType?: string;
  /** 切换成功回调（携带后端回显的 security_preset，供调用方就地更新会话缓存） */
  onChanged?: (preset: SecurityTierPreset) => void;
  /** 流式输出等场景由调用方统一禁用 */
  disabled?: boolean;
}

export default function SecurityTierPill({
  sessionId,
  permissionMode,
  approvalMode,
  autonomy,
  sessionType,
  onChanged,
  disabled = false,
}: SecurityTierPillProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [confirmingFull, setConfirmingFull] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const view = resolveSecurityTierView({
    approvalMode,
    permissionMode,
    sessionType,
  });
  const label = t(`chat.securityTier.${view}`);
  const iconMode: SessionPermissionMode =
    view === "full"
      ? "bypass"
      : view === "ask"
        ? "plan"
        : (permissionMode ?? "default");

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const root = rootRef.current;
      if (root && !root.contains(event.target as Node)) {
        setOpen(false);
        setConfirmingFull(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        setConfirmingFull(false);
      }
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

  const apply = useCallback(
    async (tier: SecurityTier) => {
      if (!sessionId || pending) return;
      setPending(true);
      try {
        const preset = await sessionService.updateSessionSecurityTier(
          sessionId,
          tier,
          autonomyPatchForTier(tier, autonomy),
        );
        if (!preset) {
          toastError(new Error(t("chat.securityTier.switchFailed")));
          return;
        }
        onChanged?.(preset);
        setOpen(false);
      } catch (err) {
        handleClientError(err, {
          module: "components:chat:SecurityTierPill",
          action: "switch",
        });
        toastError(new Error(t("chat.securityTier.switchFailed")));
      } finally {
        setPending(false);
        setConfirmingFull(false);
      }
    },
    [sessionId, pending, autonomy, onChanged, t],
  );

  const handleSelect = (tier: SecurityTier) => {
    if (!sessionId || disabled || pending) return;
    if (tier === "full") {
      setConfirmingFull(true);
      return;
    }
    void apply(tier);
  };

  const tone =
    view === "full"
      ? "border-amber-400 bg-amber-50 text-amber-700 dark:border-amber-600 dark:bg-amber-900/30 dark:text-amber-300"
      : view === "ask"
        ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
        : view === "workspace"
          ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
          : "border-gray-300 bg-white text-gray-600 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300";

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={!sessionId || disabled || pending}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("chat.securityTier.pillAria", { label })}
        title={t("chat.securityTier.pillHint")}
        className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${tone}`}
      >
        <PermissionModeIcon mode={iconMode} className="h-3.5 w-3.5 shrink-0" />
        <span className="max-w-[7.5rem] truncate">{label}</span>
        <svg
          className={`h-3 w-3 shrink-0 transition-transform ${open ? "rotate-180" : ""}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t("chat.securityTier.menuTitle")}
          className="absolute bottom-full left-0 z-20 mb-1 max-h-[50vh] w-80 overflow-y-auto rounded-lg border border-gray-200 bg-white pb-1 shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          <div className="px-3 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200">
            {t("chat.securityTier.menuTitle")}
          </div>
          <div role="listbox" aria-label={t("chat.securityTier.menuTitle")}>
            {SECURITY_TIER_KEYS.map((tier) => {
              const active = view === tier;
              return (
                <button
                  key={tier}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={pending}
                  onClick={() => handleSelect(tier)}
                  className={`flex w-full flex-col gap-0.5 px-3 py-2 text-left text-sm transition-colors disabled:opacity-50 ${
                    active
                      ? "bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400"
                      : "text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                  }`}
                >
                  <span>{t(`chat.securityTier.${tier}`)}</span>
                  <span className="text-[11px] text-gray-400">
                    {t(`chat.securityTier.${tier}Desc`)}
                  </span>
                </button>
              );
            })}
          </div>
          {view === "custom" && (
            <div className="px-3 py-1.5 text-[11px] text-gray-400">
              {t("chat.securityTier.customHint")}
            </div>
          )}
          {confirmingFull && (
            <div className="mx-2 my-1 rounded border border-amber-400/50 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              <div className="mb-1">
                {t("chat.securityTier.fullConfirmBody")}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void apply("full")}
                  disabled={pending}
                  className="rounded bg-amber-500 px-2 py-0.5 font-medium text-white hover:bg-amber-600 disabled:opacity-50"
                >
                  {t("chat.securityTier.fullConfirm")}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingFull(false)}
                  disabled={pending}
                  className="rounded px-2 py-0.5 text-gray-600 hover:text-gray-800 disabled:opacity-50 dark:text-gray-300"
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
