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

export interface ShutdownDrainOps {
  hasActiveStreams: () => boolean;
  /** #2819：中止前为在飞会话保存可恢复检查点（失败不阻断退出） */
  saveCheckpoints?: () => Promise<void> | void;
  /** #2784：排空超时后中止残留活跃流（返回中止数量）；#2819 传入 daemon_restart */
  abortAllActiveStreams?: (reason?: 'daemon_restart') => number;
}

export interface ShutdownDrainOptions extends DrainOptions {
  /** 中止后等待流收尾的上界（默认 5s） */
  abortSettleTimeoutMs?: number;
}

export interface ShutdownDrainResult {
  outcome: DrainOutcome;
  aborted: number;
  settledAfterAbort?: boolean;
  /** #2819：排空超时中止时使用的可恢复原因 */
  abortReason?: 'daemon_restart';
  checkpointed?: boolean;
}

/**
 * #2784：优雅退出排空；超时后主动中止残留流并等待其收尾。
 *
 * 背景：daemon 重启/关闭时若活跃长回合排空超时，旧实现直接继续退出，会留下
 * open-turn / 被下一进程按 crashRecovery paused。这里把「超时 ⇒ abort ⇒ 短等收尾」
 * 收成可测纯协调逻辑，由 `mainRuntimeGuard` 提供真实 ChatManager 探针/中止回调。
 */
export async function drainActiveStreamsForShutdown(
  ops: ShutdownDrainOps,
  options: ShutdownDrainOptions
): Promise<ShutdownDrainResult> {
  const outcome = await waitForStreamsIdle(ops.hasActiveStreams, options);
  if (outcome !== 'timeout') {
    return { outcome, aborted: 0 };
  }
  // #2819：先保存在飞回合检查点（标记 abortRecovery 供重启后恢复入口使用），
  // 再以 daemon_restart 原因中止；保存失败不阻断退出链。
  let checkpointed = false;
  if (ops.saveCheckpoints) {
    try {
      await ops.saveCheckpoints();
      checkpointed = true;
    } catch {
      // @ignore-catch — 检查点保存失败仍继续中止退出
    }
  }
  let aborted = 0;
  try {
    aborted = Math.max(0, ops.abortAllActiveStreams?.('daemon_restart') ?? 0);
  } catch {
    // @ignore-catch — 中止回调失败不应阻断退出链
    aborted = 0;
  }
  if (aborted <= 0) {
    return { outcome, aborted: 0, abortReason: 'daemon_restart', checkpointed };
  }
  const settle = await waitForStreamsIdle(ops.hasActiveStreams, {
    ...options,
    timeoutMs: options.abortSettleTimeoutMs ?? 5000,
  });
  return {
    outcome,
    aborted,
    settledAfterAbort: settle === 'settled',
    abortReason: 'daemon_restart',
    checkpointed,
  };
}
