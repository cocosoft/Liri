// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * dev-watch —— `bun run dev*` 的**根目录 watch 启动器**（2026-11-20，2026-12-03 重写）
 *
 * ## 为什么需要
 * `bun --watch` 的 watch 根 = **启动时的 cwd**。`app/package.json` 的脚本以 `app/` 为 cwd 启动，
 * 而物理拆包后的模块在 `packages/<pkg>/src`（与 `app/` 平级）⇒ 启动即刷屏
 * `warn: File .../packages/... is not in the project directory and will not be watched`，
 * 且改 `packages/**` **不触发热重载**。
 *
 * ## 为什么不再直接用 `bun --watch`（2026-12-03）
 * 实测（Windows / bun 1.4.4）：`bun --watch` 收到 SIGTERM 后 **~102ms** 就拉起新实例并杀掉
 * 旧进程 —— 应用侧的优雅退出链（排空在飞回复 + flush + cleanShutdown 标记）根本没有执行窗口。
 * 真机事故 `session_mx6ydaz0f93d189b48`：改代码 → 旧进程被杀 → 在飞回复被切断、轮次变成
 * open-turn → 下次启动按崩溃恢复补写 synthetic cancel 并暂停会话。
 *
 * 因此本脚本改为**自管重启**：
 *   ① 监听运行时会加载的源码根（`app/src` + `packages`，过滤 node_modules/dist 等）；
 *   ② 变更去抖后，向子进程发 **SIGTERM**，**等它真正退出**（上界 `LIRI_DEV_WATCH_DRAIN_MS`，
 *      默认 45s）再拉起新实例 —— 给应用侧"排空在飞回复 + 有界清理钩子"留出时间；
 *   ③ 超时仍未退出才 SIGKILL（与旧行为兜底一致，避免重启流程卡死）。
 *
 * 平台兼容：递归 watch 在部分平台不可用 ⇒ **退回旧的 `bun --watch`**（行为与改造前一致，
 * 只是失去排空能力），并打印一次告警。
 *
 * ## 用法
 *   bun run scripts/dev-watch.ts                       # 等价旧 `bun run --watch src/main.ts`
 *   bun run scripts/dev-watch.ts --feature=DROP_CHANNELS_ALL   # 白名单内的 bun 开关放在 entry 之前
 *   bun run scripts/dev-watch.ts daemon --http-port 18990     # 其余参数原样透传给应用
 *
 * 环境变量：`LIRI_DEV_WATCH_DRAIN_MS`（等旧进程退出的上界）/ `LIRI_DEV_WATCH_DEBOUNCE_MS`（变更去抖）。
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, watch, type FSWatcher } from 'node:fs';

import { shouldRestartForWatchPath } from './dev-watch-policy.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** 仓库根 = `app/scripts/` 上两级 */
const REPO_ROOT = resolve(HERE, '..', '..');

/** 重启前等待旧进程退出的上界（须大于应用侧排空 + 清理钩子上界） */
const DRAIN_WAIT_MS = readPositiveInt('LIRI_DEV_WATCH_DRAIN_MS', 45_000);
/** 文件变更去抖窗口 */
const DEBOUNCE_MS = readPositiveInt('LIRI_DEV_WATCH_DEBOUNCE_MS', 500);

/** 运行时会加载的源码根（`packages/<pkg>/src` 在 packages 下） */
const WATCH_ROOTS = [
  join(REPO_ROOT, 'app', 'src'),
  join(REPO_ROOT, 'app', 'config'),
  join(REPO_ROOT, 'packages'),
].filter((root) => existsSync(root));

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

const argv = process.argv.slice(2).filter((a) => a !== '--');
/**
 * bun 自身开关的白名单前缀（须放在 entry **之前**）；其余参数原样透传给应用。
 *
 * 为什么不用 `--` 分隔：`bun <script> -- a b` 时 bun 会**吞掉** `--`，脚本收到的是 `['a','b']`
 * ⇒ 无法区分"bun 开关"与"应用参数"（2026-11-20 实测踩中：`daemon` 被当成 bun 脚本名 ⇒
 * `error: Script not found "daemon"`）。
 */
const BUN_FLAG_PREFIXES = ['--feature=', '--hot', '--no-clear-screen'];
const bunFlags = argv.filter((a) =>
  BUN_FLAG_PREFIXES.some((p) => a.startsWith(p))
);
const appArgs = argv.filter((a) => !bunFlags.includes(a));

/** app 入口（相对 REPO_ROOT） */
const APP_ENTRY = 'app/src/main.ts';

// ── 自管重启状态 ──────────────────────────────────────────────────────────

let child: ChildProcess | null = null;
/** 正在执行一次"等旧进程退出 → 拉起新进程"的流程 */
let restarting = false;
/** 重启期间又收到变更 ⇒ 本轮结束后再重启一次 */
let pendingRestart = false;
/** 父进程正在退出（信号转发），不得再拉起新实例 */
let stopping = false;

let crashRestarts = 0;
const MAX_CRASH_RESTARTS = 3;

function spawnChild(extraFlags: string[] = []): ChildProcess {
  const args = [...bunFlags, ...extraFlags, APP_ENTRY, ...appArgs];
  const proc = spawn('bun', args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: false,
  });
  proc.on('error', (error) => {
    console.error('[dev-watch] 子进程启动失败', error);
    process.exit(1);
  });
  proc.on('exit', (code, signal) => {
    // 自管重启 / 主动停止期间的退出由对应流程处理
    if (restarting || stopping) return;
    const abnormal = code !== 0 && !signal;
    if (abnormal && crashRestarts < MAX_CRASH_RESTARTS) {
      crashRestarts += 1;
      const delay = 500 * crashRestarts;
      console.warn(
        `[dev-watch] 子进程异常退出 code=${code}，${delay}ms 后自动拉起（${crashRestarts}/${MAX_CRASH_RESTARTS}）`
      );
      setTimeout(() => {
        if (!stopping && !restarting) child = spawnChild(extraFlags);
      }, delay);
      return;
    }
    // 应用自身正常退出（或崩溃超过阈值）⇒ 父进程跟随退出
    process.exit(signal ? 0 : (code ?? 0));
  });
  return proc;
}

function waitForExit(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveExit) =>
    proc.once('exit', () => resolveExit())
  );
}

async function restartOnce(): Promise<void> {
  const current = child;
  if (!current) return;

  const exited = waitForExit(current);
  try {
    current.kill('SIGTERM');
  } catch {
    // 竞态：进程已退出
  }
  let forceKilled = false;
  const killTimer = setTimeout(() => {
    forceKilled = true;
    try {
      current.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
  }, DRAIN_WAIT_MS);

  await exited;
  clearTimeout(killTimer);
  if (forceKilled) {
    console.warn(
      `[dev-watch] 旧进程 ${DRAIN_WAIT_MS}ms 内未退出，已强制结束（可能未完成排空）`
    );
  }
  if (!stopping) {
    child = spawnChild();
  }
}

async function scheduleRestart(): Promise<void> {
  if (stopping) return;
  if (restarting) {
    pendingRestart = true;
    return;
  }
  restarting = true;
  try {
    do {
      pendingRestart = false;
      await restartOnce();
    } while (pendingRestart && !stopping);
  } finally {
    restarting = false;
  }
}

// ── 文件监听 ──────────────────────────────────────────────────────────────

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
function onFileChange(absPath: string): void {
  if (stopping || !shouldRestartForWatchPath(absPath)) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void scheduleRestart();
  }, DEBOUNCE_MS);
}

function installWatchers(): FSWatcher[] {
  const watchers: FSWatcher[] = [];
  for (const root of WATCH_ROOTS) {
    try {
      const watcher = watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        onFileChange(resolve(root, filename.toString()));
      });
      watchers.push(watcher);
    } catch (error) {
      console.warn(`[dev-watch] 无法递归监听 ${root}: ${String(error)}`);
    }
  }
  return watchers;
}

// ── 启动 ─────────────────────────────────────────────────────────────────

const watchers = installWatchers();
if (watchers.length !== WATCH_ROOTS.length) {
  // 平台不支持递归 watch ⇒ 退回 bun --watch（保持旧行为，失去排空能力）
  for (const watcher of watchers) watcher.close();
  console.warn(
    '[dev-watch] 递归监听不可用，退回 `bun --watch`（重启不再等待旧进程退出）'
  );
  child = spawnChild(['--watch']);
} else {
  child = spawnChild();
}

const forwardSignal = (signal: NodeJS.Signals): void => {
  if (stopping) return;
  stopping = true;
  if (debounceTimer) clearTimeout(debounceTimer);
  for (const watcher of watchers) watcher.close();

  const current = child;
  if (!current) {
    process.exit(0);
    return;
  }
  // 给应用侧排空留时间；超时才强杀
  const killTimer = setTimeout(() => {
    try {
      current.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
  }, DRAIN_WAIT_MS + 5_000);
  current.once('exit', () => {
    clearTimeout(killTimer);
    // 被信号终止 ⇒ 以 0 退出，避免"用户 Ctrl+C"被当成失败（沿用旧语义）
    process.exit(0);
  });
  try {
    current.kill(signal);
  } catch {
    clearTimeout(killTimer);
    process.exit(0);
  }
};

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));
