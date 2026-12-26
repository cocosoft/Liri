import { useEffect } from "react";
import {
  useCronActivityStore,
  type CronActivityTask,
} from "../stores/cronActivityStore";

const POLL_INTERVAL = 60_000;
let activeSubscribers = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** 会话头部/列表共享的活动定时任务目录（单一轮询，60s 刷新） */
export function useCronActivityTasks(): Record<string, CronActivityTask[]> {
  const tasksBySession = useCronActivityStore((s) => s.tasksBySession);
  const load = useCronActivityStore((s) => s.load);

  useEffect(() => {
    activeSubscribers += 1;
    void load();
    if (pollTimer === null) {
      pollTimer = setInterval(() => {
        void useCronActivityStore.getState().load();
      }, POLL_INTERVAL);
    }
    return () => {
      activeSubscribers -= 1;
      if (activeSubscribers <= 0 && pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  }, [load]);

  return tasksBySession;
}
