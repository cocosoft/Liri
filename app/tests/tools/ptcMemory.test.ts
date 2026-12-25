/**
 * code_run 子进程内存硬上限（Phase 3）
 */
import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  parseRssKbFromProcStatus,
  parseTasklistRssKb,
  parsePsRssKb,
  resolveCodeRunMaxRssMb,
} from '@openliri/tool-code/CodeRunner/memoryGuard';
import { runRpcChildProcess } from '@openliri/tool-code/CodeRunner/CrossPlatformRunner';
import { CodeRunnerBridge } from '@openliri/tool-code/CodeRunner/RuntimeBridge';

class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  exitCode: number | null = null;
  killed = false;
  stdout: PassThrough | null = null;
  stderr: null = null;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function makeBridge(
  executeTool: (
    name: string,
    args: Record<string, unknown>
  ) => Promise<{
    ok: boolean;
    result?: unknown;
    error?: string;
    errorCode?: string;
  }> = async () => ({
    ok: true,
  })
): CodeRunnerBridge {
  return new CodeRunnerBridge({
    sessionId: 'mem-test',
    executeTool,
    readContext: async () => ({ unavailable: true }),
    writeEvent: async () => undefined,
    toolWhitelist: new Set<string>(['x']),
  });
}

describe('code_run 内存上限解析', () => {
  it('解析 Linux /proc/<pid>/status VmRSS', () => {
    expect(
      parseRssKbFromProcStatus('Name:\tbun\nVmRSS:\t  12345 kB\nThreads: 1')
    ).toBe(12345);
    expect(parseRssKbFromProcStatus('Name:\tbun\n')).toBeNull();
  });

  it('解析 macOS ps / Windows tasklist', () => {
    expect(parsePsRssKb(' 20480\n')).toBe(20480);
    expect(parsePsRssKb('   ')).toBeNull();
    expect(
      parseTasklistRssKb('"bun.exe","4242","Console","1","12,345 K"')
    ).toBe(12345);
    expect(parseTasklistRssKb('INFO: No tasks are running')).toBeNull();
  });

  it('env 覆盖：缺省 512MB，0 = 关闭，非法回落默认', () => {
    expect(resolveCodeRunMaxRssMb(undefined)).toBe(512);
    expect(resolveCodeRunMaxRssMb('0')).toBeNull();
    expect(resolveCodeRunMaxRssMb('256')).toBe(256);
    expect(resolveCodeRunMaxRssMb('abc')).toBe(512);
    expect(resolveCodeRunMaxRssMb('-1')).toBe(512);
  });

  it('RSS 超过上限 ⇒ 终止子进程并返回 MEMORY_LIMIT_EXCEEDED', async () => {
    const raw = new FakeChild();
    const res = await runRpcChildProcess(raw as unknown as ChildProcess, {
      bridge: makeBridge(),
      timeoutMs: 5_000,
      maxRssMb: 100,
      rssPollIntervalMs: 10,
      readChildRssMb: async () => 200 * 1024,
    });
    expect(res.status).toBe('failed');
    expect(res.errorCode).toBe('MEMORY_LIMIT_EXCEEDED');
    expect(String(res.error)).toContain('MEMORY_LIMIT_EXCEEDED');
    expect(raw.killed).toBe(true);
  }, 5_000);

  it('RSS 低于上限 ⇒ 不误杀（继续等到超时/退出）', async () => {
    const raw = new FakeChild();
    const res = await runRpcChildProcess(raw as unknown as ChildProcess, {
      bridge: makeBridge(),
      timeoutMs: 60,
      maxRssMb: 100,
      rssPollIntervalMs: 10,
      readChildRssMb: async () => 50 * 1024,
    });
    expect(res.status).toBe('timeout');
    expect(res.errorCode).toBeUndefined();
  }, 5_000);

  it('子调用返回 WORKSPACE_CHANGED ⇒ 终止程序并带出 errorCode', async () => {
    const raw = new FakeChild();
    const stdout = new PassThrough();
    raw.stdout = stdout;
    const pending = runRpcChildProcess(raw as unknown as ChildProcess, {
      bridge: makeBridge(async () => ({
        ok: false,
        error: 'workspace changed',
        errorCode: 'WORKSPACE_CHANGED',
      })),
      timeoutMs: 5_000,
      maxRssMb: null,
    });
    stdout.write(
      JSON.stringify({
        id: 1,
        method: 'callTool',
        params: { name: 'x', args: {} },
      }) + '\n'
    );
    const res = await pending;
    expect(res.status).toBe('canceled');
    expect(res.errorCode).toBe('WORKSPACE_CHANGED');
    expect(String(res.error)).toContain('WORKSPACE_CHANGED');
  }, 5_000);
});
