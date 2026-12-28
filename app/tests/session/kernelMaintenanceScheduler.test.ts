import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  SessionMaintenanceScheduler,
  type SessionMaintenanceSchedulerOptions,
} from '@modules/session/kernel/SessionMaintenanceScheduler';
import {
  isSessionMaintenanceExecuteEnabled,
  parseSessionMaintenanceIntervalMs,
  startSessionMaintenanceBootstrap,
} from '../../src/bootstrap/sessionMaintenanceBootstrap';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-maintenance-scheduler-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

async function seedSession(
  kernelDir: string,
  sessionId: string,
  oldMs = Date.now() - 30 * 24 * 60 * 60 * 1000
): Promise<string> {
  const port = new JsonlSessionPersistence(kernelDir);
  const handle = await port.openForWrite(sessionId);
  await handle.append({ type: 'turn/start', time: 1, data: { turn: 1 } });
  await handle.append({
    type: 'turn/end',
    time: 2,
    data: { turn: 1, finishReason: 'stop' },
  });
  await handle.close();
  const sessionDir = join(kernelDir, `s_${sessionId}`);
  const eventFile = readdirSync(sessionDir).find(
    (name) => name.startsWith('events') && name.endsWith('.jsonl')
  );
  if (!eventFile) throw new Error('event file missing');
  const file = join(sessionDir, eventFile);
  const old = oldMs / 1000;
  utimesSync(file, old, old);
  return file;
}

function schedulerOptions(
  root: string,
  overrides: Partial<SessionMaintenanceSchedulerOptions> = {}
): SessionMaintenanceSchedulerOptions {
  const legacyDir = join(root, 'legacy');
  const kernelDir = join(root, 'kernel');
  mkdirSync(legacyDir, { recursive: true });
  mkdirSync(kernelDir, { recursive: true });
  return {
    legacySessionsDir: legacyDir,
    kernelSessionsDir: kernelDir,
    intervalMs: 1000,
    execute: true,
    coldAfterMs: 1000,
    runRecovery: false,
    ...overrides,
  };
}

describe('SessionMaintenanceScheduler', () => {
  test('intervalMs=0 不启动定时器，显式正数才启动', () => {
    const root = newRoot();
    const disabled = new SessionMaintenanceScheduler(
      schedulerOptions(root, { intervalMs: 0 })
    );
    disabled.start();
    expect(disabled.isRunning()).toBe(false);

    const enabled = new SessionMaintenanceScheduler(
      schedulerOptions(root, { intervalMs: 500 })
    );
    enabled.start();
    expect(enabled.isRunning()).toBe(true);
    enabled.stop();
    expect(enabled.isRunning()).toBe(false);
  });

  test('tick 压缩冷会话并统计 compressed', async () => {
    const root = newRoot();
    const opts = schedulerOptions(root);
    await seedSession(opts.kernelSessionsDir, 's-cold');
    const scheduler = new SessionMaintenanceScheduler(opts);
    const report = await scheduler.tick();
    expect(report.compressed).toBe(1);
    expect(report.failures).toEqual([]);
    const eventGz = join(
      opts.kernelSessionsDir,
      's_s-cold',
      `${readdirSync(join(opts.kernelSessionsDir, 's_s-cold')).find((n) => n.includes('events') && n.endsWith('.gz')) ?? 'missing'}`
    );
    expect(existsSync(eventGz)).toBe(true);
  });

  test('活跃 writer 持有 lease 时记录 compressionSkippedBusy 而非绕过', async () => {
    const root = newRoot();
    const opts = schedulerOptions(root);
    await seedSession(opts.kernelSessionsDir, 's-busy');
    const port = new JsonlSessionPersistence(opts.kernelSessionsDir);
    const writer = await port.openForWrite('s-busy');
    try {
      const scheduler = new SessionMaintenanceScheduler(opts);
      const report = await scheduler.tick();
      expect(report.compressed).toBe(0);
      expect(report.compressionSkippedBusy).toBe(1);
      expect(report.failures).toEqual([]);
    } finally {
      await writer.close();
    }
  });

  test('单项压缩失败写入 failures 且继续处理其他会话', async () => {
    const root = newRoot();
    const opts = schedulerOptions(root);
    await seedSession(opts.kernelSessionsDir, 's-bad');
    await seedSession(opts.kernelSessionsDir, 's-good');
    const compressCalls: string[] = [];
    const scheduler = new SessionMaintenanceScheduler({
      ...opts,
      compressLog: async ({ sessionId }) => {
        compressCalls.push(sessionId);
        if (sessionId === 's-bad') throw new Error('boom');
        return {
          sessionId,
          compressed: true,
          dryRun: false,
        };
      },
    });
    const report = await scheduler.tick();
    expect(compressCalls.sort()).toEqual(['s-bad', 's-good']);
    expect(report.compressed).toBe(1);
    expect(report.failures.some((item) => item.includes('s-bad'))).toBe(true);
  });

  test('stop 后 tick 不执行维护', async () => {
    const root = newRoot();
    const opts = schedulerOptions(root);
    await seedSession(opts.kernelSessionsDir, 's-cold');
    let calls = 0;
    const scheduler = new SessionMaintenanceScheduler({
      ...opts,
      compressLog: async ({ sessionId }) => {
        calls += 1;
        return { sessionId, compressed: false, dryRun: false };
      },
    });
    scheduler.start();
    scheduler.stop();
    const report = await scheduler.tick();
    expect(calls).toBe(0);
    expect(report.compressed).toBe(0);
  });

  test('stopAndWait 等待在飞 tick 完成后再返回', async () => {
    const root = newRoot();
    const opts = schedulerOptions(root);
    await seedSession(opts.kernelSessionsDir, 's-cold');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scheduler = new SessionMaintenanceScheduler({
      ...opts,
      compressLog: async ({ sessionId }) => {
        await gate;
        return { sessionId, compressed: true, dryRun: false };
      },
    });
    const tick = scheduler.tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    let stopped = false;
    const stopping = scheduler.stopAndWait().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    await tick;
  });

  test('tick 重叠时串行化，同一时间只执行一次维护', async () => {
    const root = newRoot();
    const opts = schedulerOptions(root);
    await seedSession(opts.kernelSessionsDir, 's-cold');
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scheduler = new SessionMaintenanceScheduler({
      ...opts,
      compressLog: async ({ sessionId }) => {
        calls += 1;
        await gate;
        return { sessionId, compressed: true, dryRun: false };
      },
    });
    const first = scheduler.tick();
    const second = scheduler.tick();
    // 条件等待首个 tick 进入 compressLog（固定 5ms 在负载高时 flaky）
    const deadline = Date.now() + 2000;
    while (calls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(calls).toBe(1);
    release();
    const [r1, r2] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(r1.compressed).toBe(1);
    expect(r2.compressed).toBe(1);
  });
});

describe('sessionMaintenanceBootstrap', () => {
  test('环境变量缺失/0/非法值均不启动', () => {
    expect(parseSessionMaintenanceIntervalMs({} as NodeJS.ProcessEnv)).toBe(0);
    expect(
      parseSessionMaintenanceIntervalMs({
        LIRI_SESSION_MAINTENANCE_INTERVAL_MS: '0',
      } as NodeJS.ProcessEnv)
    ).toBe(0);
    expect(
      parseSessionMaintenanceIntervalMs({
        LIRI_SESSION_MAINTENANCE_INTERVAL_MS: 'oops',
      } as NodeJS.ProcessEnv)
    ).toBe(0);
    expect(
      parseSessionMaintenanceIntervalMs({
        LIRI_SESSION_MAINTENANCE_INTERVAL_MS: '60000',
      } as NodeJS.ProcessEnv)
    ).toBe(60000);
    // 超过 Node 2^31-1 上限会被 setInterval 降级为 1ms，必须拒绝
    expect(
      parseSessionMaintenanceIntervalMs({
        LIRI_SESSION_MAINTENANCE_INTERVAL_MS: '2592000000',
      } as NodeJS.ProcessEnv)
    ).toBe(0);
  });

  test('后台执行开关默认关闭，仅显式 EXECUTE=1 开启', () => {
    expect(isSessionMaintenanceExecuteEnabled({} as NodeJS.ProcessEnv)).toBe(
      false
    );
    expect(
      isSessionMaintenanceExecuteEnabled({
        LIRI_SESSION_MAINTENANCE_EXECUTE: '0',
      } as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(
      isSessionMaintenanceExecuteEnabled({
        LIRI_SESSION_MAINTENANCE_EXECUTE: '1',
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });

  test('无显式间隔环境变量时 bootstrap 返回 null', () => {
    const previous = process.env.LIRI_SESSION_MAINTENANCE_INTERVAL_MS;
    delete process.env.LIRI_SESSION_MAINTENANCE_INTERVAL_MS;
    try {
      expect(startSessionMaintenanceBootstrap()).toBeNull();
    } finally {
      if (previous !== undefined) {
        process.env.LIRI_SESSION_MAINTENANCE_INTERVAL_MS = previous;
      }
    }
  });
});
