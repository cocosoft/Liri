/**
 * 高频区自定义配置 — 用户从工作台选择并排序后持久化到 localStorage
 */
import { create } from "zustand";
import {
  defaultHighFrequencyIds,
  isFixedHighFrequencyId,
} from "../config/navRegistry";

const STORAGE_KEY = "liri-high-frequency-nav-v1";

function readStoredIds(): string[] {
  if (typeof localStorage === "undefined") return defaultHighFrequencyIds();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultHighFrequencyIds();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return defaultHighFrequencyIds();
    return parsed.filter(
      (value): value is string =>
        typeof value === "string" && !isFixedHighFrequencyId(value),
    );
  } catch {
    // @ignore-catch — 配置损坏或 localStorage 不可用时回退默认高频区
    return defaultHighFrequencyIds();
  }
}

function persistIds(ids: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // @ignore-catch — 写入失败时仅当前会话生效
  }
}

interface HighFrequencyNavState {
  selectedIds: string[];
  setSelectedIds: (ids: string[]) => void;
  toggle: (id: string) => void;
  move: (id: string, delta: -1 | 1) => void;
  reset: () => void;
}

function commit(
  set: (state: Partial<HighFrequencyNavState>) => void,
  ids: string[],
): void {
  persistIds(ids);
  set({ selectedIds: ids });
}

export const useHighFrequencyNavStore = create<HighFrequencyNavState>(
  (set, get) => ({
    selectedIds: readStoredIds(),

    setSelectedIds: (ids) => commit(set, ids),

    toggle: (id) => {
      const current = get().selectedIds;
      const next = current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id];
      commit(set, next);
    },

    move: (id, delta) => {
      const current = [...get().selectedIds];
      const index = current.indexOf(id);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= current.length) return;
      [current[index], current[target]] = [current[target], current[index]];
      commit(set, current);
    },

    reset: () => commit(set, defaultHighFrequencyIds()),
  }),
);
