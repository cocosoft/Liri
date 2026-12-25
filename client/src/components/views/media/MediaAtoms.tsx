/**
 * MediaAtoms — MediaPage 共享小型展示组件（从 MediaPage 抽出以控制文件行数）
 */
export function InfoRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="flex items-start gap-2">
      <span className="min-w-[3em] text-gray-400 dark:text-gray-500">
        {label}
      </span>
      <span
        className={`truncate ${mono ? "font-mono text-[10px]" : ""}`}
        title={value}
      >
        {value}
      </span>
    </div>
  );
}

export function ActionButton({
  label,
  icon,
  isDark,
  onClick,
  danger,
}: {
  label: string;
  icon: string;
  isDark: boolean;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs transition-colors ${
        danger
          ? "text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20"
          : isDark
            ? "text-gray-300 hover:bg-gray-700"
            : "text-gray-600 hover:bg-gray-100"
      }`}
    >
      <span>{icon}</span>
      <span>{label}</span>
    </button>
  );
}
