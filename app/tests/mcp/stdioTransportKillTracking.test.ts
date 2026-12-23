/**
 * StdioTransport 终止子进程后必须等待 exit 再注销追踪：
 * 立即 untrack 会在 Windows 异步退出窗口内把正常关闭误标为孤儿。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { StdioTransport } from '@openliri/mcp/transports/StdioTransport';
import {
  clearAllTracking,
  getActiveProcessCount,
  getOrphanPids,
  trackProcess,
} from '@openliri/mcp/transports/ChildProcessTracker';

function fakeProc(pid: number): ChildProcess {
  let alive = true;
  const emitter = new EventEmitter() as unknown as ChildProcess;
  const self = emitter as unknown as {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (sig?: NodeJS.Signals | number) => boolean;
  };
  self.pid = pid;
  self.exitCode = null;
  self.signalCode = null;
  self.kill = (sig?: NodeJS.Signals | number): boolean => {
    if (sig === 'SIGTERM') {
      throw new Error('EINVAL');
    }
    if (sig === 0) {
      if (!alive) throw new Error('ESRCH');
      return true;
    }
    // 模拟 Windows 异步退出：调用返回后进程稍后才真正退出
    queueMicrotask(() => {
      alive = false;
      self.exitCode = 0;
      (emitter as EventEmitter).emit('exit', 0);
    });
    return true;
  };
  return emitter;
}

beforeEach(() => clearAllTracking());
afterEach(() => clearAllTracking());

describe('StdioTransport 终止追踪时序', () => {
  it('SIGTERM 抛错走强制终止时：exit 前不误标孤儿，exit 后清空追踪', async () => {
    const pid = 99001;
    const proc = fakeProc(pid);
    trackProcess(proc, 'probe-stdio');
    const transport = new StdioTransport({ command: 'probe' });
    (transport as unknown as { process: ChildProcess | null }).process = proc;

    transport.disconnect();

    expect(getOrphanPids()).not.toContain(pid);
    await Promise.resolve();
    await Promise.resolve();
    expect(getActiveProcessCount()).toBe(0);
    expect(getOrphanPids()).toEqual([]);
  });
});
