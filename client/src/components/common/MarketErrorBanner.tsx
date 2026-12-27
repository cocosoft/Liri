interface MarketErrorBannerProps {
  message: string;
  onDismiss: () => void;
  dismissLabel: string;
  className?: string;
}

const DEFAULT_CLASS =
  "mb-4 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-sm text-red-700 dark:text-red-400 flex items-start justify-between gap-3";

export default function MarketErrorBanner({
  message,
  onDismiss,
  dismissLabel,
  className = DEFAULT_CLASS,
}: MarketErrorBannerProps) {
  return (
    <div role="alert" className={className}>
      <span>{message}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={dismissLabel}
        title={dismissLabel}
        className="shrink-0 opacity-70 hover:opacity-100"
      >
        ✕
      </button>
    </div>
  );
}
