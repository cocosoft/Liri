/**
 * Buddy 状态存储 — 独立 Zustand Store
 *
 * 管理 AI 伙伴（Buddy Companion）的状态、交互与统计。
 */
import { create } from "zustand";
import { buddyService } from "../services/userService";
import { sseService } from "../services/sseService";
import { handleClientError } from "@/utils/handleError";
import { toastSuccess } from "./toastStore";
import i18n from "@/i18n";
import type { BuddyCompanion, BuddyInteractionResult } from "../types";

export type { BuddyCompanion, BuddyInteractionResult };

/** Buddy Store 状态切片 */
interface BuddyStore {
  companion: BuddyCompanion | null;
  lastInteraction: BuddyInteractionResult | null;
  stats: {
    interactions: number;
    dreamsCompleted: number;
    totalXp: number;
  } | null;
  isLoading: boolean;
  error: string | null;
  loadBuddy: () => Promise<void>;
  interact: (action: string) => Promise<void>;
  loadStats: () => Promise<void>;
  /** 更新伙伴资料（类型 / 名字 / 性格）；返回是否成功 */
  updateCompanion: (patch: {
    name?: string;
    personality?: string;
    species?: string;
  }) => Promise<boolean>;
}

/**
 * Buddy 状态管理 Store
 *
 * 提供伙伴的加载、交互和统计数据管理。
 * 所有操作通过 buddyService 代理到后端 /v1/buddy/* 接口。
 */
export const useBuddyStore = create<BuddyStore>((set) => ({
  companion: null,
  lastInteraction: null,
  stats: null,
  isLoading: false,
  error: null,

  loadBuddy: async () => {
    set({ isLoading: true, error: null });
    try {
      const companion = await buddyService.getBuddy();
      set({ companion, isLoading: false });
    } catch (e) {
      handleClientError(
        e,
        { module: "stores:buddyStore", action: "loadBuddy" },
        "warn",
      );
      set({ error: String(e), isLoading: false });
    }
  },

  interact: async (action: string) => {
    set({ error: null });
    try {
      const result = await buddyService.interact(action);
      set({ companion: result.companion, lastInteraction: result });
    } catch (e) {
      handleClientError(
        e,
        { module: "stores:buddyStore", action: "interact" },
        "warn",
      );
      set({ error: String(e) });
    }
  },

  loadStats: async () => {
    try {
      const stats = await buddyService.getStats();
      set({ stats });
    } catch (e) {
      handleClientError(
        e,
        { module: "stores:buddyStore", action: "loadStats" },
        "warn",
      );
      set({ error: String(e) });
    }
  },

  updateCompanion: async (patch) => {
    try {
      const companion = await buddyService.updateCompanion(patch);
      set({ companion, error: null });
      return true;
    } catch (e) {
      handleClientError(e, {
        module: "stores:buddyStore",
        action: "updateCompanion",
      });
      set({ error: String(e) });
      return false;
    }
  },
}));

// ── 伙伴实时状态：孵化 / 成长（经验·等级）由服务端广播（2026-11-25） ──
// 经验/等级真源 = `buddy-growth.json`；前端只做「收到事件 → 重新拉快照与统计」，
// 不再本地累加（旧实现基于服务端并不存在的 experience 字段，会算出 NaN）。
const refreshBuddyFromServer = (): void => {
  const state = useBuddyStore.getState();
  void state.loadBuddy();
  void state.loadStats();
};

/** 成就 id → 客户端本地化标题（未知新成就回退服务端 title） */
const ACHIEVEMENT_TITLE_KEYS: Record<string, string> = {
  first_dream: "buddy.achievementFirstDream",
  dreamer_5: "buddy.achievementDreamer5",
  dreamer_10: "buddy.achievementDreamer10",
  dreamer_25: "buddy.achievementDreamer25",
  week_dream: "buddy.achievementWeekDream",
  sessions_100: "buddy.achievementSessions100",
};

/** 成长事件：先按快照等级/成就给出可见反馈，再回拉服务端真源 */
const handleBuddyGrowthEvent = (data?: unknown): void => {
  const payload =
    data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : {};
  const prevLevel = useBuddyStore.getState().companion?.level;
  const nextLevel =
    typeof payload.level === "number" && Number.isFinite(payload.level)
      ? payload.level
      : undefined;
  if (prevLevel !== undefined && nextLevel !== undefined && nextLevel > prevLevel) {
    toastSuccess(i18n.t("buddy.levelUpToast", { level: nextLevel }));
  }
  if (Array.isArray(payload.achievements)) {
    for (const item of payload.achievements) {
      if (!item || typeof item !== "object") continue;
      const achievement = item as Record<string, unknown>;
      if (typeof achievement.id !== "string") continue;
      const titleKey = ACHIEVEMENT_TITLE_KEYS[achievement.id];
      const title = titleKey
        ? i18n.t(titleKey)
        : typeof achievement.title === "string"
          ? achievement.title
          : achievement.id;
      toastSuccess(i18n.t("buddy.achievementToast", { title }));
    }
  }
  refreshBuddyFromServer();
};

sseService.on("buddy:hatched", refreshBuddyFromServer);
sseService.on("buddy:growth", handleBuddyGrowthEvent);
sseService.on("buddy:updated", refreshBuddyFromServer);
