/**
 * #2669：Tauri dev 统一启动器 —— 同时托管后端 dev-watch 与前端 Vite dev，
 * 任一退出/收到信号时清理另一侧，避免遗留隐藏的旧后端进程。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const APP_DIR = join(REPO_ROOT, 'app');
const CLIENT_DIR = join(REPO_ROOT, 'client');

const children: ChildProcess[] = [];
let stopping = false;

function spawnManaged(command: string, args: string[], cwd: string): ChildProcess {
  const proc = spawn(command, args, {
    cwd,
    stdio: 'inherit',
    shell: false,
  });
  children.push(proc);
  proc.on('exit', (code, signal) => {
    if (!stopping) shutdown(code ?? (signal ? 1 : 0));
  });
  return proc;
}

function shutdown(code = 0): void {
  if (stopping) return;
  stopping = true;
  for (const proc of children) {
    try {
      proc.kill('SIGTERM');
    } catch {
      // already exited
    }
  }
  const force = setTimeout(() => {
    for (const proc of children) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
    process.exit(code);
  }, 5000);
  Promise.all(
    children.map(
      (proc) =>
        new Promise<void>((resolveExit) => {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            resolveExit();
            return;
          }
          proc.once('exit', () => resolveExit());
        })
    )
  ).then(() => {
    clearTimeout(force);
    process.exit(code);
  });
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => shutdown(0));
}

spawnManaged(
  process.platform === 'win32' ? 'bun.exe' : 'bun',
  [join(HERE, 'dev-watch.ts')],
  APP_DIR
);
spawnManaged(
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['run', 'dev'],
  CLIENT_DIR
);
