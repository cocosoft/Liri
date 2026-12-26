import type { ReactNode } from "react";

export interface LogToolbarProps {
  isDark?: boolean;
  ariaLabel?: string;
  className?: string;
  children: ReactNode;
}

/**
 * 共享日志工具栏容器（Phase 2 收敛）：统一日志筛选/操作栏的卡片外观与 toolbar 语义。
 */
export function LogToolbar({
  isDark = false,
  ariaLabel,
  className = "",
  children,
}: LogToolbarProps) {
  return (
    <div
      role="toolbar"
      aria-label={ariaLabel}
      className={`rounded-lg border p-4 ${isDark ? "bg-gray-800 border-gray-700" : "bg-white border-gray-200"} ${className}`}
    >
      {children}
    </div>
  );
}
