/**
 * Task 3-3（可选）：会话头部活动定时任务时钟标识。
 *
 * 复用现有 cronService.list()（不新增第二套任务目录 API），仅显示
 * 目标为当前会话且已启用的任务数量与悬浮摘要。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cronService } from "../../services/backgroundTaskService";
import { handleClientError } from "../../utils/handleError";
import type { CronTask } from "../../types";

interface Props {
  sessionId: string;
}

const REFRESH_INTERVAL = 60_000;

export default function SessionCronIndicator({ sessionId }: Props) {
  const { t } = useTranslation();
  const [tasks, setTasks] = useState<CronTask[]>([]);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      cronService
        .list()
        .then((list) => {
          if (cancelled) return;
          setTasks(
            (Array.isArray(list) ? list : []).filter(
              (task) =>
                task.enabled &&
                task.target?.kind === "session" &&
                task.target.sessionId === sessionId,
            ),
          );
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          handleClientError(
            err,
            {
              module: "components:chat:SessionCronIndicator",
              action: "loadCronTasks",
            },
            "warn",
          );
        });
    };
    load();
    const timer = setInterval(load, REFRESH_INTERVAL);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId]);

  if (tasks.length === 0) return null;

  const summary = tasks
    .map((task) => {
      const next = task.nextRun
        ? ` · ${new Date(task.nextRun).toLocaleString()}`
        : "";
      return `${task.name}${next}`;
    })
    .join("\n");

  return (
    <span
      title={summary}
      className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300"
    >
      ⏰{" "}
      {t("cron.sessionCronIndicator", "活动定时任务 {{count}}", {
        count: tasks.length,
      })}
    </span>
  );
}
