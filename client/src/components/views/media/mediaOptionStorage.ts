/**
 * mediaOptionStorage — 视觉分析弹窗选项本地记忆（localStorage，失败静默降级）
 */
export function loadStoredJson<T>(key: string): T | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    // @ignore-catch — 本地存储不可用时返回 null（调用方使用默认值）
    return null;
  }
}

export function saveStoredJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // @ignore-catch — 存储不可用/超限时忽略，不影响当前分析
  }
}
