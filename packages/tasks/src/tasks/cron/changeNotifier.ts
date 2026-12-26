/**
 * Task 3-3：定时任务变更通知（进程内监听，由宿主注册到会话层）。
 *
 * `CronService` 在 update/pause/resume/delete 后广播；宿主（CoreAPIImpl）注册监听
 * 并调用 `appendScheduleNotice` 写入相关会话，不依赖具体 HTTP/工具入口。
 */
export type CronChangeAction = 'update' | 'pause' | 'resume' | 'delete';

export interface CronChangeNotice {
  jobId: string;
  name: string;
  action: CronChangeAction;
  targetKind?: string;
  targetSessionId?: string;
  sessionKey?: string;
}

type CronChangeListener = (notice: CronChangeNotice) => void | Promise<void>;

let listener: CronChangeListener | null = null;

export function setCronChangeListener(next: CronChangeListener | null): void {
  listener = next;
}

export function notifyCronChange(notice: CronChangeNotice): void {
  if (!listener) return;
  try {
    const result = listener(notice);
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch(() => {
        // @ignore-catch — 通知监听异步失败不影响任务管理写操作
      });
    }
  } catch {
    // @ignore-catch — 通知监听同步失败不影响任务管理写操作
  }
}
