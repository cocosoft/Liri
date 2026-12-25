/**
 * 按知识根串行化编译（同域的手动/HTTP/定时入口共享进程级互斥）。
 */
const compileLocks = new Map<string, Promise<void>>();

export async function withCompileLock<T>(
  key: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = compileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  compileLocks.set(key, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (compileLocks.get(key) === current) {
      compileLocks.delete(key);
    }
  }
}
