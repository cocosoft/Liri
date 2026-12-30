/**
 * #2623：同一仓库共享 .git 的写操作串行化（进程内 FIFO）。
 * 避免并发 fetch/commit/worktree 写争用 FETCH_HEAD / index.lock / refs。
 */
const gitWriteQueues = new Map<string, Promise<void>>();

function lockKey(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export async function runGitSerialized<T>(
  cwd: string,
  operation: () => Promise<T>
): Promise<T> {
  const key = lockKey(cwd);
  const previous = gitWriteQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => gate);
  gitWriteQueues.set(key, tail);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (gitWriteQueues.get(key) === tail) {
      gitWriteQueues.delete(key);
    }
  }
}
