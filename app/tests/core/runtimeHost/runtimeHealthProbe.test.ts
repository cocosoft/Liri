// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import {
  evaluateRuntimeVersionDrift,
  getRuntimeHealthSnapshot,
  inspectRuntimeVersionDrift,
  probeHealthWithBackoff,
  readRuntimeHealthReport,
  resolveBuildIdentity,
  resolveDiskBuildInfo,
  startRuntimeHealthProbe,
  stopRuntimeHealthProbe,
} from '@openliri/infra/runtimeHost/RuntimeHealthProbe';

let tmpDir: string;

const healthFile = (): string => path.join(tmpDir, 'runtime-health.json');
const previousHealthFile = (): string =>
  path.join(tmpDir, 'runtime-health-prev.jsonl');

/** 读取 prev 的行（一进程一行） */
const previousLines = (): Array<Record<string, unknown>> =>
  fs
    .readFileSync(previousHealthFile(), 'utf-8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('waitFor 超时');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-health-probe-'));
});

// 探针是**进程级单例**：别的用例/别的文件启动过 ⇒ start() 变 no-op，本文件会读到旧心跳文件。
// 每个用例前先停探针并清空心跳文件，使 start() 真正生效且落盘目标只属于本用例。
beforeEach(() => {
  stopRuntimeHealthProbe();
  fs.rmSync(healthFile(), { force: true });
  fs.rmSync(previousHealthFile(), { force: true });
});

afterAll(() => {
  stopRuntimeHealthProbe();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('RuntimeHealthProbe — 运行时心跳', () => {
  test('启动后立即落盘心跳，字段完整', async () => {
    startRuntimeHealthProbe({ intervalMs: 50, dataDir: tmpDir });
    await waitFor(() => fs.existsSync(healthFile()));

    const snapshot = JSON.parse(
      fs.readFileSync(healthFile(), 'utf-8')
    ) as Record<string, unknown>;
    expect(snapshot.pid).toBe(process.pid);
    expect(snapshot.startedAt).toBeTruthy();
    expect(Number(snapshot.rssMb)).toBeGreaterThan(0);
    expect(Number(snapshot.heapUsedMb)).toBeGreaterThan(0);
    expect(typeof snapshot.eventLoopLagMs).toBe('number');
    expect(snapshot.schemaVersion).toBe(2);
    expect(typeof snapshot.staleAfterMs).toBe('number');
    expect(Number(snapshot.staleAfterMs)).toBeGreaterThanOrEqual(60_000);
    expect(typeof snapshot.sampledAtMs).toBe('number');
    // #2661：心跳带运行版本/构建身份，供版本漂移检测与排障
    expect(typeof snapshot.appVersion).toBe('string');
    expect((snapshot.appVersion as string).length).toBeGreaterThan(0);
    expect(typeof snapshot.buildCommit).toBe('string');
    expect((snapshot.buildCommit as string).length).toBeGreaterThan(0);
    expect(typeof snapshot.buildCommitSource).toBe('string');
    expect(typeof snapshot.startedAtMs).toBe('number');
    const report = readRuntimeHealthReport(tmpDir);
    expect(report.stale).toBe(false);
    expect(report.error).toBeUndefined();
    expect(report.snapshot?.pid).toBe(process.pid);
    expect(report.ageMs).toBeGreaterThanOrEqual(0);
  });

  test('读取端强制新鲜度：46 天前快照/旧格式/损坏均标记 stale=true', async () => {
    expect(readRuntimeHealthReport(tmpDir).error).toBe('missing');

    const oldAt = new Date(Date.now() - 46 * 24 * 60 * 60 * 1000);
    fs.writeFileSync(
      healthFile(),
      JSON.stringify({
        schemaVersion: 2,
        at: oldAt.toISOString(),
        sampledAtMs: oldAt.getTime(),
        staleAfterMs: 60_000,
        pid: 1,
        rssMb: 430,
      })
    );
    const oldReport = readRuntimeHealthReport(tmpDir);
    expect(oldReport.stale).toBe(true);
    expect(oldReport.snapshot?.rssMb).toBe(430);
    expect(oldReport.ageMs).toBeGreaterThan(45 * 24 * 60 * 60 * 1000);

    // 旧格式（缺 schemaVersion/staleAfterMs）即使时间很新也按 stale 处理
    fs.writeFileSync(
      healthFile(),
      JSON.stringify({ at: new Date().toISOString(), pid: 2, rssMb: 1 })
    );
    expect(readRuntimeHealthReport(tmpDir).stale).toBe(true);

    fs.writeFileSync(healthFile(), '{bad json');
    const invalid = readRuntimeHealthReport(tmpDir);
    expect(invalid.stale).toBe(true);
    expect(invalid.snapshot).toBeNull();
    expect(invalid.error).toBe('invalid');

    // 启动探针后恢复新鲜
    startRuntimeHealthProbe({ intervalMs: 50, dataDir: tmpDir });
    await waitFor(() => {
      const r = readRuntimeHealthReport(tmpDir);
      return r.snapshot?.pid === process.pid && !r.stale;
    });
    expect(readRuntimeHealthReport(tmpDir).stale).toBe(false);
  });

  test('重复启动幂等：不重置 startedAt', () => {
    // 自足：首次启动由本用例自己完成（不再依赖上一用例遗留的运行中探针）
    startRuntimeHealthProbe({ intervalMs: 999, dataDir: tmpDir });
    const startedAt = getRuntimeHealthSnapshot().startedAt;
    startRuntimeHealthProbe({ intervalMs: 999, dataDir: tmpDir });
    expect(getRuntimeHealthSnapshot().startedAt).toBe(startedAt);
  });

  // 2026-11-08（pid 1976 取证）：prev 曾是覆盖写 ⇒ 下一次启动即抹掉上一次的末次心跳。
  // 改为 JSONL 追加后，重启风暴下每轮各留一行。
  test('启动时把上一次进程的末次心跳**追加**到 prev（不覆盖既有记录）', async () => {
    stopRuntimeHealthProbe();
    fs.rmSync(previousHealthFile(), { force: true });
    fs.writeFileSync(
      healthFile(),
      JSON.stringify({ pid: 999999, rssMb: 2048, at: '2026-11-08T05:00:00Z' })
    );

    startRuntimeHealthProbe({ intervalMs: 50, dataDir: tmpDir });

    const first = previousLines();
    expect(first.length).toBe(1);
    expect(first[0]!.pid).toBe(999999);
    expect(first[0]!.rssMb).toBe(2048);

    // 心跳落盘是异步的（writeFileAtomic）⇒ 轮询等待覆盖为当前进程
    const readPid = (): number =>
      (JSON.parse(fs.readFileSync(healthFile(), 'utf-8')) as { pid: number })
        .pid;
    await waitFor(() => readPid() === process.pid);
    expect(readPid()).toBe(process.pid);

    // 第二次启动 ⇒ 追加第二行，第一行仍在
    stopRuntimeHealthProbe();
    fs.writeFileSync(
      healthFile(),
      JSON.stringify({ pid: 888888, rssMb: 1024, at: '2026-11-08T06:00:00Z' })
    );
    startRuntimeHealthProbe({ intervalMs: 50, dataDir: tmpDir });

    const both = previousLines();
    expect(both.length).toBe(2);
    expect(both[0]!.pid).toBe(999999);
    expect(both[1]!.pid).toBe(888888);
    expect(both[1]!.rssMb).toBe(1024);
  });
});

describe('#2661 运行版本身份与磁盘漂移检测', () => {
  test('evaluateRuntimeVersionDrift：commit 变化 / 构建晚于启动时间 / 一致', () => {
    const base = {
      running: {
        appVersion: '1.0.0',
        buildCommit: 'aaaaaaa',
        startedAtMs: 1000,
      },
      disk: { source: 'git' as const, buildCommit: 'aaaaaaa' },
    };
    expect(evaluateRuntimeVersionDrift(base).drifted).toBe(false);

    const commitChanged = evaluateRuntimeVersionDrift({
      ...base,
      disk: { source: 'git', buildCommit: 'bbbbbbb' },
    });
    expect(commitChanged.drifted).toBe(true);
    expect(commitChanged.reasons).toEqual(['commit_changed']);

    const rebuilt = evaluateRuntimeVersionDrift({
      ...base,
      disk: {
        source: 'build-info',
        buildCommit: 'aaaaaaa',
        builtAt: new Date(2000).toISOString(),
      },
      diskBuiltAt: new Date(2000).toISOString(),
    });
    expect(rebuilt.drifted).toBe(true);
    expect(rebuilt.reasons).toEqual(['build_rebuilt']);

    // 运行身份未知（n/a）不误报 commit 漂移
    expect(
      evaluateRuntimeVersionDrift({
        running: { appVersion: '1.0.0', buildCommit: 'n/a' },
        disk: { source: 'git', buildCommit: 'bbbbbbb' },
      }).drifted
    ).toBe(false);
  });

  test('resolveBuildIdentity / resolveDiskBuildInfo 优先 build-info.json 与 env', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-identity-'));
    try {
      fs.writeFileSync(
        path.join(root, 'build-info.json'),
        JSON.stringify({
          commit: 'abcdef1234567890',
          commitShort: 'abcdef1',
          builtAt: '2026-12-30T00:00:00.000Z',
        })
      );
      const fromStamp = resolveBuildIdentity({
        projectRoot: root,
        env: {} as NodeJS.ProcessEnv,
      });
      expect(fromStamp.buildCommit).toBe('abcdef1');
      expect(fromStamp.source).toBe('stamp');

      const fromEnv = resolveBuildIdentity({
        projectRoot: root,
        env: { LIRI_BUILD_COMMIT: '9988776655' } as NodeJS.ProcessEnv,
      });
      expect(fromEnv.buildCommit).toBe('9988776655');
      expect(fromEnv.source).toBe('env');

      const disk = resolveDiskBuildInfo({ projectRoot: root });
      expect(disk).toEqual({
        source: 'build-info',
        buildCommit: 'abcdef1',
        builtAt: '2026-12-30T00:00:00.000Z',
      });

      const drift = inspectRuntimeVersionDrift({
        projectRoot: root,
        running: {
          appVersion: '1.0.0',
          buildCommit: 'old0000',
          startedAtMs: Date.parse('2026-12-29T00:00:00.000Z'),
        },
      });
      expect(drift.drifted).toBe(true);
      expect(drift.reasons).toEqual(expect.arrayContaining(['commit_changed']));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('probeHealthWithBackoff — 就绪探测', () => {
  test('健康端点可用时首次即通过', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve())
    );
    const port = (server.address() as AddressInfo).port;

    try {
      const result = await probeHealthWithBackoff(`http://127.0.0.1:${port}`, {
        maxAttempts: 3,
        initialDelayMs: 5,
        timeoutMs: 1000,
      });
      expect(result.ok).toBe(true);
      expect(result.attempts).toBe(1);
      expect(result.httpStatus).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('端口不可达时退避耗尽并给出错误', async () => {
    const probe = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) =>
      probe.listen(0, '127.0.0.1', () => resolve())
    );
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const result = await probeHealthWithBackoff(`http://127.0.0.1:${port}`, {
      maxAttempts: 2,
      initialDelayMs: 5,
      maxDelayMs: 10,
      timeoutMs: 300,
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(2);
    expect(result.error).toBeTruthy();
  });
});
