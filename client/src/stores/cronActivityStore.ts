import { create } from "zustand";
import { cronService } from "../services/backgroundTaskService";
import { handleClientError } from "@/utils/handleError";

export interface CronActivityTask {
  name: string;
  nextRun?: number;
}

interface CronActivityState {
  tasksBySession: Record<string, CronActivityTask[]>;
  loading: boolean;
  loaded: boolean;
  load: () => Promise<void>;
}

export const useCronActivityStore = create<CronActivityState>()((set, get) => ({
  tasksBySession: {},
  loading: false,
  loaded: false,

  load: async () => {
    if (get().loading) return;
    set({ loading: true });
    try {
      const list = await cronService.list();
      const map: Record<string, CronActivityTask[]> = {};
      for (const task of Array.isArray(list) ? list : []) {
        if (task.enabled && task.target?.kind === "session") {
          const sessionId = task.target.sessionId;
          (map[sessionId] ??= []).push({
            name: task.name,
            nextRun: task.nextRun,
          });
        }
      }
      set({ tasksBySession: map, loaded: true, loading: false });
    } catch (err) {
      handleClientError(
        err,
        { module: "stores:cronActivity", action: "load" },
        "warn",
      );
      set({ loading: false });
    }
  },
}));
