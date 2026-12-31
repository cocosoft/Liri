/**
 * LiriPresenceAvatar — 轻量 SVG/CSS 状态显示器（状态驱动虚拟人 2026-12-31）
 *
 * 纯展示组件：只接收 state / amplitude / visionFocused / 折叠与关闭回调，
 * 不读取 store、不启动麦克风/摄像头、不发起网络请求、不引入 Live2D 依赖。
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AVATAR_STATE, type AvatarState } from "../../avatar/avatarContract";
import "./avatarStyles.css";

export interface LiriPresenceAvatarProps {
  state: AvatarState;
  /** 0..1 可选口型振幅；缺省由 CSS 说话开合动画驱动 */
  amplitude?: number;
  /** 视觉输入聚焦（仅眼睛反馈，不改变主状态） */
  visionFocused?: boolean;
  /** 短错误码（仅 error 态展示；不接收原始错误正文） */
  errorCode?: string;
  collapsed?: boolean;
  onClose?: () => void;
  onToggleCollapse?: () => void;
  /** 错误态重试入口（可选；复用现有重试链路） */
  onRetry?: () => void;
  className?: string;
  /** 可选视觉皮肤节点（不改变状态/控件/可访问性） */
  visual?: ReactNode;
}

function usePrefersReducedMotion(): boolean {
  const readPreference = (): boolean => {
    if (typeof window === "undefined") return false;
    if (typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  };
  const [reduced, setReduced] = useState(readPreference);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(query.matches);
    setReduced(query.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);

  return reduced;
}

function clampAmplitude(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

export function LiriPresenceAvatar({
  state,
  amplitude,
  visionFocused = false,
  errorCode,
  collapsed = false,
  onClose,
  onToggleCollapse,
  onRetry,
  className = "",
  visual,
}: LiriPresenceAvatarProps) {
  const { t } = useTranslation();
  const regionId = useId();
  const reducedMotion = usePrefersReducedMotion();
  const animated =
    !reducedMotion &&
    state !== AVATAR_STATE.PAUSED &&
    state !== AVATAR_STATE.OFFLINE;
  const normalizedAmplitude = clampAmplitude(amplitude);
  const label = t(`avatar.state.${state}`);
  const mouthStyle =
    normalizedAmplitude !== undefined
      ? { transform: `scaleY(${0.2 + normalizedAmplitude * 0.8})` }
      : undefined;

  return (
    <div
      id={regionId}
      role="group"
      aria-label={t("avatar.regionLabel")}
      data-avatar-state={state}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-animated={animated ? "true" : "false"}
      data-collapsed={collapsed ? "true" : "false"}
      className={`liri-avatar relative flex flex-col items-center gap-0.5 rounded-2xl border border-gray-200/80 bg-white/90 px-2 py-1.5 text-indigo-500 shadow-sm backdrop-blur-sm dark:border-gray-700/80 dark:bg-gray-900/85 ${
        animated ? "liri-avatar--animated" : ""
      } ${collapsed ? "liri-avatar--collapsed" : ""} ${className}`}
    >
      <span role="status" aria-live="polite" className="sr-only">
        {label}
      </span>

      {collapsed ? (
        <span
          aria-hidden="true"
          className="h-2.5 w-2.5 rounded-full bg-current"
        />
      ) : (
        <>
          {visual ?? (
            <svg
              viewBox="0 0 96 96"
              aria-hidden="true"
              focusable="false"
              className="liri-avatar__svg h-14 w-14"
            >
              <g
                data-ear-active={
                  state === AVATAR_STATE.LISTENING ? "true" : "false"
                }
                className="liri-avatar__ears"
              >
                <circle
                  cx="14"
                  cy="48"
                  r="9"
                  fill="currentColor"
                  opacity="0.85"
                />
                <circle
                  cx="82"
                  cy="48"
                  r="9"
                  fill="currentColor"
                  opacity="0.85"
                />
                <path
                  className="liri-avatar__ear-wave"
                  d="M2 40 Q-2 48 2 56"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                />
                <path
                  className="liri-avatar__ear-wave"
                  d="M94 40 Q98 48 94 56"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                />
              </g>

              <circle
                className="liri-avatar__body"
                cx="48"
                cy="48"
                r="32"
                fill="currentColor"
                opacity="0.14"
              />
              <circle
                cx="48"
                cy="48"
                r="30"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                opacity="0.7"
              />

              <g
                data-eye-focus={visionFocused ? "true" : "false"}
                className="liri-avatar__eyes"
              >
                <ellipse cx="37" cy="44" rx="4" ry="5" fill="currentColor" />
                <ellipse cx="59" cy="44" rx="4" ry="5" fill="currentColor" />
                {visionFocused && (
                  <>
                    <circle
                      cx="37"
                      cy="44"
                      r="7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      opacity="0.8"
                    />
                    <circle
                      cx="59"
                      cy="44"
                      r="7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      opacity="0.8"
                    />
                  </>
                )}
              </g>

              <rect
                data-mouth-active={
                  state === AVATAR_STATE.SPEAKING ? "true" : "false"
                }
                data-avatar-amplitude={
                  normalizedAmplitude !== undefined
                    ? String(normalizedAmplitude)
                    : undefined
                }
                className="liri-avatar__mouth"
                x="40"
                y="57"
                width="16"
                height="8"
                rx="4"
                fill="currentColor"
                style={mouthStyle}
              />

              {state === AVATAR_STATE.AWAITING_APPROVAL && (
                <g data-approval-badge="true" className="liri-avatar__badge">
                  <circle cx="72" cy="24" r="10" fill="currentColor" />
                  <path
                    d="M72 18v7l4 2"
                    fill="none"
                    stroke="#fff"
                    strokeWidth="2"
                    strokeLinecap="round"
                  />
                </g>
              )}
              {state === AVATAR_STATE.WAITING_EXTERNAL && (
                <g data-waiting-badge="true" className="liri-avatar__badge">
                  <circle cx="72" cy="24" r="10" fill="currentColor" />
                  <circle
                    className="liri-avatar__waiting-dot"
                    cx="67"
                    cy="24"
                    r="1.6"
                    fill="#fff"
                  />
                  <circle
                    className="liri-avatar__waiting-dot"
                    cx="72"
                    cy="24"
                    r="1.6"
                    fill="#fff"
                  />
                  <circle
                    className="liri-avatar__waiting-dot"
                    cx="77"
                    cy="24"
                    r="1.6"
                    fill="#fff"
                  />
                </g>
              )}
              {state === AVATAR_STATE.TOOL_RUNNING && (
                <g data-tool-badge="true" className="liri-avatar__gear">
                  <circle cx="72" cy="24" r="10" fill="currentColor" />
                  <circle cx="72" cy="24" r="4" fill="#fff" />
                  <path
                    d="M72 12v4M72 32v4M60 24h4M80 24h4"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />
                </g>
              )}
              {state === AVATAR_STATE.THINKING && (
                <g data-thinking-badge="true" className="liri-avatar__badge">
                  <circle cx="66" cy="24" r="2" fill="currentColor" />
                  <circle cx="72" cy="24" r="2" fill="currentColor" />
                  <circle cx="78" cy="24" r="2" fill="currentColor" />
                </g>
              )}
              {state === AVATAR_STATE.PAUSED && (
                <g data-paused-badge="true">
                  <rect
                    x="64"
                    y="16"
                    width="4"
                    height="14"
                    rx="2"
                    fill="currentColor"
                  />
                  <rect
                    x="74"
                    y="16"
                    width="4"
                    height="14"
                    rx="2"
                    fill="currentColor"
                  />
                </g>
              )}
              {state === AVATAR_STATE.ERROR && (
                <g data-error-badge="true">
                  <path d="M72 13l11 18H61z" fill="currentColor" />
                  <path
                    d="M72 19v6M72 28v1"
                    stroke="#fff"
                    strokeWidth="2"
                    strokeLinecap="round"
                  />
                </g>
              )}
              {state === AVATAR_STATE.OFFLINE && (
                <g data-offline-badge="true">
                  <circle cx="72" cy="24" r="10" fill="currentColor" />
                  <path
                    d="M65 31L79 17"
                    stroke="#fff"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />
                </g>
              )}
            </svg>
          )}

          <span
            aria-hidden="true"
            className="max-w-24 truncate text-[10px] font-medium text-gray-600 dark:text-gray-300"
          >
            {label}
          </span>
          {state === AVATAR_STATE.ERROR && errorCode && (
            <span
              data-avatar-error-code={errorCode}
              aria-hidden="true"
              title={errorCode}
              className="max-w-24 truncate font-mono text-[9px] text-red-500 dark:text-red-400"
            >
              {errorCode}
            </span>
          )}
        </>
      )}

      {(onToggleCollapse ||
        onClose ||
        (state === AVATAR_STATE.ERROR && onRetry)) && (
        <div className="absolute -right-1 -top-1 flex items-center gap-0.5">
          {state === AVATAR_STATE.ERROR && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              aria-label={t("common.retry")}
              title={t("common.retry")}
              className="flex h-6 w-6 items-center justify-center rounded-full border border-gray-200 bg-white text-xs leading-none text-gray-600 shadow-sm hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-400 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              ↻
            </button>
          )}
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-label={collapsed ? t("avatar.expand") : t("avatar.collapse")}
              aria-expanded={!collapsed}
              aria-controls={regionId}
              title={collapsed ? t("avatar.expand") : t("avatar.collapse")}
              className="flex h-6 w-6 items-center justify-center rounded-full border border-gray-200 bg-white text-xs leading-none text-gray-600 shadow-sm hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-400 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              {collapsed ? "+" : "−"}
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t("avatar.hide")}
              title={t("avatar.hide")}
              className="flex h-6 w-6 items-center justify-center rounded-full border border-gray-200 bg-white text-xs leading-none text-gray-600 shadow-sm hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-400 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              ×
            </button>
          )}
        </div>
      )}
    </div>
  );
}
