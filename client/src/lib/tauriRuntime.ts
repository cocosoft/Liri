/**
 * Tauri 运行时判定（单一实现）
 *
 * 2026-12-06：从 `lib/floatingWindow.ts` 抽出，供导航门控（`config/navRegistry.ts`）
 * 与桌面专属页面复用 —— 避免同一条判定在多处各写一份。
 */
export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}
