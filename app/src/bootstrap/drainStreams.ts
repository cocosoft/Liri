// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 优雅退出前的**在飞回复排空**（2026-12-03）。
 *
 * 背景（真机 `session_mx6ydaz0f93d189b48`）：`bun --watch` 在文件变更后只给旧进程
 * ~100ms 就杀进程并拉起新实例（实测 102ms），在飞回复被切断、轮次留下 open-turn，
 * 下次启动按崩溃恢复补写 synthetic cancel。应用侧即使想在退出时等待回复完成，
 * 也来不及执行 —— 因此排空必须与 dev-watch 的「等旧进程退出再重启」配合。
 *
 * 本模块只提供**纯决策**：按注入的 `isBusy` / 时钟 / sleep 轮询到空闲或有界超时；
 * 业务探针（`hasActiveStreams`）由调用方注入，便于单测。
 */

export type DrainOutcome = 'settled' | 'timeout' | 'disabled';

export interface DrainOptions {
  /** 排空上界（毫秒）；`<= 0` = 不排空（旧行为） */
  timeoutMs: number;
  /** 轮询间隔（默认 250ms） */
  intervalMs?: number;
  /** 注入 sleep（测试用） */
  sleep?: (ms: number) => Promise<void>;
  /** 注入时钟（测试用） */
  now?: () => number;
}

/**
 * 等待 `isBusy()` 归零，最多 `timeoutMs`。
 *
 * - `disabled`：上界为 0，调用方应直接继续退出链；
 * - `settled`：在飞回复已全部完成（含一开始就没有在飞回复）；
 * - `timeout`：到上界仍有回复在飞，调用方应记录告警并继续退出（不得无限挂起）。
 */
export async function waitForStreamsIdle(
  isBusy: () => boolean,
  options: DrainOptions
): Promise<DrainOutcome> {
  if (!(options.timeoutMs > 0)) return 'disabled';
  const intervalMs = Math.max(1, options.intervalMs ?? 250);
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;

  if (!isBusy()) return 'settled';
  const deadline = now() + options.timeoutMs;
  while (now() < deadline) {
    await sleep(intervalMs);
    if (!isBusy()) return 'settled';
  }
  return 'timeout';
}
