import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Readable } from 'stream';
import type http from 'http';
import { Logger } from '@openliri/infra/monitoring';
import { LogLevel, type StructuredLogEntry } from '@openliri/infra/monitoring';
import {
  appendLogEntry,
  clearLogMemory,
} from '@openliri/infra/monitoring/logs/LogMemory';
import { productEnvKey } from '@openliri/kernel';
import { formatApplicationDateKey } from '@openliri/infra/config';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { requiresAdminApi } from '../../src/infrastructure/http/adminWriteRoutes';
import {
  handleCleanupRotatedLogs,
  handleExportLogs,
  handleMonitorLogDiagnostics,
  handleMonitorLogs,
  handleMonitorLogsStream,
  handleMonitorRunLogs,
  handleMonitorSessions,
} from '../../src/infrastructure/http/handlers/monitoring-handlers';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

const ctx = {} as HandlerCtx;
const DATA_ENV_KEY = productEnvKey('DATA_DIR');

interface Captured {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function makeRes(): { res: http.ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: '' };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      if (headers) captured.headers = { ...captured.headers, ...headers };
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) captured.body += chunk.toString();
      return res;
    },
  } as unknown as http.ServerResponse;
  return { res, captured };
}

function makeReq(
  url: string,
  options: { method?: string; body?: string } = {}
): http.IncomingMessage {
  const stream = options.body
    ? Readable.from([Buffer.from(options.body, 'utf-8')])
    : Readable.from([]);
  return Object.assign(stream, {
    url,
    method: options.method ?? 'GET',
    headers: { host: '127.0.0.1' },
  }) as unknown as http.IncomingMessage;
}

function entry(overrides: Partial<StructuredLogEntry>): StructuredLogEntry {
  return {
    timestamp: '2026-12-26T10:00:00.000Z',
    level: LogLevel.INFO,
    module: 'test:logs',
    message: 'hello',
    source: 'logger',
    ...overrides,
  };
}

describe('monitoring logs handlers（Phase 0 查询/导出/隔离）', () => {
  let tempDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    clearLogMemory();
    tempDir = mkdtempSync(join(tmpdir(), 'monitor-logs-'));
    mkdirSync(join(tempDir, 'logs'), { recursive: true });
    previousDataDir = process.env[DATA_ENV_KEY];
    process.env[DATA_ENV_KEY] = tempDir;
  });

  afterEach(() => {
    clearLogMemory();
    if (previousDataDir === undefined) delete process.env[DATA_ENV_KEY];
    else process.env[DATA_ENV_KEY] = previousDataDir;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('T0-9：WARNING/FATAL 归一化为 warn/error 且 level 过滤一致', async () => {
    appendLogEntry(entry({ message: 'fatal-line', level: LogLevel.FATAL }));
    appendLogEntry(entry({ message: 'warning-line', level: LogLevel.WARNING }));
    appendLogEntry(entry({ message: 'error-line', level: LogLevel.ERROR }));
    appendLogEntry(entry({ message: 'info-line', level: LogLevel.INFO }));

    const all = makeRes();
    await handleMonitorLogs(ctx, makeReq('/v1/monitor/logs?limit=50'), all.res);
    expect(all.captured.status).toBe(200);
    const allBody = JSON.parse(all.captured.body) as {
      logs: Array<{ message: string; level: string }>;
    };
    const byMessage = Object.fromEntries(
      allBody.logs.map((item) => [item.message, item.level])
    );
    expect(byMessage['fatal-line']).toBe('error');
    expect(byMessage['warning-line']).toBe('warn');
    expect(byMessage['error-line']).toBe('error');
    expect(byMessage['info-line']).toBe('info');

    const errors = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?level=error'),
      errors.res
    );
    const errorBody = JSON.parse(errors.captured.body) as {
      logs: Array<{ message: string }>;
    };
    expect(errorBody.logs.map((l) => l.message).sort()).toEqual([
      'error-line',
      'fatal-line',
    ]);

    const warns = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?level=warn'),
      warns.res
    );
    const warnBody = JSON.parse(warns.captured.body) as {
      logs: Array<{ message: string }>;
    };
    expect(warnBody.logs.map((l) => l.message)).toEqual(['warning-line']);
  });

  it('T0-3：非法参数返回 400，时间/module/traceId 筛选生效', async () => {
    for (const url of [
      '/v1/monitor/logs?level=banana',
      '/v1/monitor/logs?source=banana',
      '/v1/monitor/logs?limit=0',
      '/v1/monitor/logs?limit=abc',
      '/v1/monitor/logs?offset=-1',
      '/v1/monitor/logs?start_time=abc',
      '/v1/monitor/logs?start_time=200&end_time=100',
    ]) {
      const { res, captured } = makeRes();
      await handleMonitorLogs(ctx, makeReq(url), res);
      expect(captured.status).toBe(400);
    }

    appendLogEntry(
      entry({
        timestamp: '2026-12-26T10:00:00.000Z',
        message: 'old-entry',
        module: 'mod:old',
        traceId: 'trace-old',
      })
    );
    appendLogEntry(
      entry({
        timestamp: '2026-12-26T11:00:00.000Z',
        message: 'target-entry',
        module: 'mod:target',
        traceId: 'trace-target',
        data: { marker: 'find-me-in-data' },
      })
    );

    const byTrace = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?traceId=trace-target'),
      byTrace.res
    );
    expect(byTrace.captured.status).toBe(200);
    expect(
      (
        JSON.parse(byTrace.captured.body) as {
          logs: Array<{ message: string }>;
        }
      ).logs
    ).toHaveLength(1);
    expect(
      (
        JSON.parse(byTrace.captured.body) as {
          logs: Array<{ message: string }>;
        }
      ).logs[0].message
    ).toBe('target-entry');

    const byModule = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?module=mod:old'),
      byModule.res
    );
    expect(
      (
        JSON.parse(byModule.captured.body) as {
          logs: Array<{ message: string }>;
        }
      ).logs.map((l) => l.message)
    ).toEqual(['old-entry']);

    const byDataSearch = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?search=find-me-in-data'),
      byDataSearch.res
    );
    expect(
      (
        JSON.parse(byDataSearch.captured.body) as {
          logs: Array<{ message: string }>;
        }
      ).logs.map((l) => l.message)
    ).toEqual(['target-entry']);

    const startMs = Date.parse('2026-12-26T10:30:00.000Z');
    const endMs = Date.parse('2026-12-26T11:30:00.000Z');
    const byTime = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq(`/v1/monitor/logs?start_time=${startMs}&end_time=${endMs}`),
      byTime.res
    );
    expect(
      (
        JSON.parse(byTime.captured.body) as {
          logs: Array<{ message: string }>;
        }
      ).logs.map((l) => l.message)
    ).toEqual(['target-entry']);
  });

  it('T0-3：查询 ID 跨请求稳定，游标分页不重复不漏条', async () => {
    for (let i = 0; i < 5; i++) {
      appendLogEntry(
        entry({
          timestamp: `2026-12-26T10:0${i}:00.000Z`,
          message: `page-item-${i}`,
        })
      );
    }

    const first = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?limit=2'),
      first.res
    );
    const firstBody = JSON.parse(first.captured.body) as {
      logs: Array<{ id: string; message: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(firstBody.logs.map((l) => l.message)).toEqual([
      'page-item-4',
      'page-item-3',
    ]);
    expect(firstBody.hasMore).toBe(true);
    expect(firstBody.nextCursor).toBeTruthy();

    const repeat = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?limit=2'),
      repeat.res
    );
    expect(
      (
        JSON.parse(repeat.captured.body) as {
          logs: Array<{ id: string }>;
        }
      ).logs.map((l) => l.id)
    ).toEqual(firstBody.logs.map((l) => l.id));

    const second = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq(
        `/v1/monitor/logs?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor!)}`
      ),
      second.res
    );
    const secondBody = JSON.parse(second.captured.body) as {
      logs: Array<{ id: string; message: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(secondBody.logs.map((l) => l.message)).toEqual([
      'page-item-2',
      'page-item-1',
    ]);

    const third = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq(
        `/v1/monitor/logs?limit=2&cursor=${encodeURIComponent(secondBody.nextCursor!)}`
      ),
      third.res
    );
    const thirdBody = JSON.parse(third.captured.body) as {
      logs: Array<{ message: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(thirdBody.logs.map((l) => l.message)).toEqual(['page-item-0']);
    expect(thirdBody.hasMore).toBe(false);
    expect(thirdBody.nextCursor).toBeNull();
  });

  it('T0-2：日志路由纳入管理面，并按租户隔离（本地身份保持全量）', async () => {
    expect(requiresAdminApi('GET', '/v1/monitor/logs')).toBe(true);
    expect(requiresAdminApi('POST', '/v1/monitor/logs/export')).toBe(true);
    expect(requiresAdminApi('GET', '/v1/monitor/logsX')).toBe(false);

    appendLogEntry(entry({ message: 'tenant-acme', tenantId: 'acme' }));
    appendLogEntry(entry({ message: 'tenant-beta', tenantId: 'beta' }));
    appendLogEntry(entry({ message: 'no-tenant' }));

    const acme = makeRes();
    await runWithPrincipal(
      { tenantId: 'acme', userId: 'alice', roles: ['user'] },
      () => handleMonitorLogs(ctx, makeReq('/v1/monitor/logs'), acme.res)
    );
    expect(
      (
        JSON.parse(acme.captured.body) as {
          logs: Array<{ message: string }>;
        }
      ).logs.map((l) => l.message)
    ).toEqual(['tenant-acme']);

    const local = makeRes();
    await handleMonitorLogs(ctx, makeReq('/v1/monitor/logs'), local.res);
    expect(
      (
        JSON.parse(local.captured.body) as {
          logs: Array<{ message: string }>;
        }
      ).logs.map((l) => l.message)
    ).toHaveLength(3);
  });

  it('合并 app.log 历史与内存时，非对象 meta 日志身份一致只保留一条', async () => {
    const logsDir = join(tempDir, 'logs');
    const written: string[] = [];
    const logger = new Logger({
      module: 'file:primitive-meta',
      format: 'json',
      consoleOutput: false,
      fileOutput: false,
    });
    const target = logger as unknown as {
      writeToOutputs: (text: string) => void;
    };
    target.writeToOutputs = (text: string) => {
      written.push(text);
    };
    logger.info('primitive-meta-line', 'world');
    writeFileSync(join(logsDir, 'app.log'), written[0]!);

    const { res, captured } = makeRes();
    await handleMonitorLogs(
      ctx,
      makeReq('/v1/monitor/logs?module=file:primitive-meta'),
      res
    );
    expect(captured.status).toBe(200);
    const body = JSON.parse(captured.body) as {
      logs: Array<{ message: string; details?: string }>;
    };
    expect(body.logs).toHaveLength(1);
    expect(body.logs[0]?.message).toBe('primitive-meta-line');
    expect(JSON.parse(body.logs[0]?.details ?? '{}')).toEqual({
      meta: 'world',
    });
  });

  it('T0-4：合并 app.log 与轮转文件历史，并优先内存条目去重', async () => {
    const logsDir = join(tempDir, 'logs');
    writeFileSync(
      join(logsDir, 'app.log'),
      [
        JSON.stringify({
          timestamp: '2026-12-26T09:00:00.000Z',
          level: 'info',
          module: 'file:current',
          message: 'from-current-file',
        }),
        'not-json-line',
        JSON.stringify({
          timestamp: '2026-12-26T08:00:00.000Z',
          level: 'error',
          module: 'file:dup',
          message: 'duplicate-line',
        }),
      ].join('\n')
    );
    writeFileSync(
      join(logsDir, 'app.log.2026-12-26T07-00-00-000Z'),
      JSON.stringify({
        timestamp: '2026-12-26T07:00:00.000Z',
        level: 'warn',
        module: 'file:rotated',
        message: 'from-rotated-file',
      })
    );
    appendLogEntry(
      entry({
        timestamp: '2026-12-26T08:00:00.000Z',
        level: LogLevel.ERROR,
        module: 'file:dup',
        message: 'duplicate-line',
      })
    );

    const { res, captured } = makeRes();
    await handleMonitorLogs(ctx, makeReq('/v1/monitor/logs?limit=50'), res);
    expect(captured.status).toBe(200);
    const logs = (
      JSON.parse(captured.body) as {
        logs: Array<{ timestamp: number; message: string; level: string }>;
      }
    ).logs;
    expect(logs.map((l) => l.message)).toEqual([
      'from-current-file',
      'duplicate-line',
      'from-rotated-file',
    ]);
    expect(logs.filter((l) => l.message === 'duplicate-line')).toHaveLength(1);
    expect(logs.find((l) => l.message === 'from-rotated-file')?.level).toBe(
      'warn'
    );
  });

  it('T0-2/T0-3：导出复用筛选并记录审计日志', async () => {
    appendLogEntry(
      entry({
        timestamp: '2026-12-26T10:00:00.000Z',
        message: 'export-target token: supersecret',
        module: 'export:mod',
      })
    );
    appendLogEntry(
      entry({
        timestamp: '2026-12-26T11:00:00.000Z',
        message: 'export-other',
        module: 'export:other',
      })
    );

    const { res, captured } = makeRes();
    await handleExportLogs(
      ctx,
      makeReq('/v1/monitor/logs/export', {
        method: 'POST',
        body: JSON.stringify({
          format: 'json',
          module: 'export:mod',
          startTime: Date.parse('2026-12-26T09:00:00.000Z'),
          endTime: Date.parse('2026-12-26T10:30:00.000Z'),
        }),
      }),
      res
    );
    expect(captured.status).toBe(200);
    const parsed = JSON.parse(captured.body) as {
      logs: Array<{ message: string; module: string }>;
    };
    expect(parsed.logs).toHaveLength(1);
    expect(parsed.logs[0].module).toBe('export:mod');
    expect(parsed.logs[0].message).not.toContain('supersecret');

    const auditEntry = (
      await import('@openliri/infra/monitoring/logs/LogMemory')
    ).MODULE_LOG_MEMORY.find((item) => item.module === 'audit:logs-export');
    expect(auditEntry).toBeDefined();
    expect(auditEntry?.message).toContain('export');
  });

  it('T1-3：导出包含 manifest/hash，raw 模式需二次确认并记录审计', async () => {
    appendLogEntry(
      entry({ message: 'manifest-target', module: 'export:manifest' })
    );

    const normal = makeRes();
    await handleExportLogs(
      ctx,
      makeReq('/v1/monitor/logs/export', {
        method: 'POST',
        body: JSON.stringify({ format: 'json', module: 'export:manifest' }),
      }),
      normal.res
    );
    expect(normal.captured.status).toBe(200);
    const normalBody = JSON.parse(normal.captured.body) as {
      manifest?: {
        sha256?: string;
        count?: number;
        redacted?: boolean;
        rawRequested?: boolean;
      };
    };
    expect(normalBody.manifest?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(normalBody.manifest?.count).toBe(1);
    expect(normalBody.manifest?.redacted).toBe(true);
    expect(normalBody.manifest?.rawRequested).toBe(false);

    const noConfirm = makeRes();
    await handleExportLogs(
      ctx,
      makeReq('/v1/monitor/logs/export', {
        method: 'POST',
        body: JSON.stringify({ format: 'json', raw: true }),
      }),
      noConfirm.res
    );
    expect(noConfirm.captured.status).toBe(400);

    const rawRes = makeRes();
    await handleExportLogs(
      ctx,
      makeReq('/v1/monitor/logs/export', {
        method: 'POST',
        body: JSON.stringify({ format: 'json', raw: true, confirmRaw: true }),
      }),
      rawRes.res
    );
    expect(rawRes.captured.status).toBe(200);
    const rawBody = JSON.parse(rawRes.captured.body) as {
      manifest?: { rawRequested?: boolean; redacted?: boolean };
    };
    expect(rawBody.manifest?.rawRequested).toBe(true);
    expect(rawBody.manifest?.redacted).toBe(true);

    const auditEntries = (
      await import('@openliri/infra/monitoring/logs/LogMemory')
    ).MODULE_LOG_MEMORY.filter((item) => item.module === 'audit:logs-export');
    const lastAudit = auditEntries[auditEntries.length - 1];
    expect((lastAudit?.data as { raw?: boolean } | undefined)?.raw).toBe(true);
  });

  it('T2-4：诊断接口返回日志文件清单与诊断结果', async () => {
    writeFileSync(
      join(tempDir, 'logs', 'app.log'),
      JSON.stringify({
        timestamp: '2026-12-26T10:00:00.000Z',
        level: 'error',
        module: 'diag:test',
        message: 'diagnostic-error-line',
      })
    );
    const { res, captured } = makeRes();
    await handleMonitorLogDiagnostics(
      ctx,
      makeReq('/v1/monitor/logs/diagnostics'),
      res
    );
    expect(captured.status).toBe(200);
    const body = JSON.parse(captured.body) as {
      files: Array<{ name: string; size: number }>;
      totalBytes: number;
      diagnostic: { overall: string; stats: { totalLines: number } };
    };
    expect(body.files.some((file) => file.name === 'app.log')).toBe(true);
    expect(body.totalBytes).toBeGreaterThan(0);
    expect(body.diagnostic.stats.totalLines).toBeGreaterThan(0);
    expect(['healthy', 'degraded', 'unhealthy']).toContain(
      body.diagnostic.overall
    );
  });

  it('T2-4：清理超过保留期的轮转日志并返回回执（管理写）', async () => {
    expect(requiresAdminApi('POST', '/v1/monitor/logs/cleanup')).toBe(true);
    const logsDir = join(tempDir, 'logs');
    const oldFile = join(logsDir, 'app.log.2026-01-01T00-00-00-000Z');
    const newFile = join(logsDir, 'app.log.2026-12-26T00-00-00-000Z');
    writeFileSync(oldFile, 'old-rotated-log');
    writeFileSync(newFile, 'new-rotated-log');
    const oldTime = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, oldTime, oldTime);

    const { res, captured } = makeRes();
    await handleCleanupRotatedLogs(
      ctx,
      makeReq('/v1/monitor/logs/cleanup'),
      res
    );
    expect(captured.status).toBe(200);
    const body = JSON.parse(captured.body) as {
      deleted: number;
      files: string[];
      bytesFreed: number;
    };
    expect(body.deleted).toBe(1);
    expect(body.files).toEqual(['app.log.2026-01-01T00-00-00-000Z']);
    expect(body.bytesFreed).toBeGreaterThan(0);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(newFile)).toBe(true);
  });

  it('会话列表校验非法 limit/offset 参数', async () => {
    for (const [query, expectedMessage] of [
      ['limit=abc', 'limit 必须是正整数'],
      ['limit=0', 'limit 必须是正整数'],
      ['offset=-1', 'offset 必须是非负整数'],
    ] as const) {
      const { res, captured } = makeRes();
      await handleMonitorSessions(
        ctx,
        makeReq(`/v1/monitor/sessions?${query}`),
        res
      );
      expect(captured.status).toBe(400);
      expect(captured.body).toContain('invalid_request_error');
      expect(captured.body).toContain(expectedMessage);
    }
  });

  it('T2-5：run-logs 按日/session 查询并脱敏，纳入管理面', async () => {
    expect(requiresAdminApi('GET', '/v1/monitor/run-logs')).toBe(true);
    expect(requiresAdminApi('GET', '/v1/monitor/logs/diagnostics')).toBe(true);

    const runLogsDir = join(tempDir, 'run-logs');
    mkdirSync(runLogsDir, { recursive: true });
    writeFileSync(
      join(runLogsDir, '2026-12-26.jsonl'),
      [
        JSON.stringify({
          runId: 'run-1',
          sessionId: 'sess-1',
          startedAt: '2026-12-26T10:00:00.000Z',
          endedAt: '2026-12-26T10:00:01.000Z',
          prompt: 'use token: run-secret-123',
          reason: 'completed',
        }),
        JSON.stringify({
          runId: 'run-2',
          sessionId: 'sess-2',
          startedAt: '2026-12-26T11:00:00.000Z',
          prompt: 'other session',
          reason: 'completed',
        }),
      ].join('\n')
    );

    const { res, captured } = makeRes();
    await handleMonitorRunLogs(
      ctx,
      makeReq('/v1/monitor/run-logs?date=2026-12-26&sessionId=sess-1&limit=10'),
      res
    );
    expect(captured.status).toBe(200);
    const body = JSON.parse(captured.body) as {
      total: number;
      entries: Array<{ sessionId?: string; prompt?: string }>;
    };
    expect(body.total).toBe(1);
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0].sessionId).toBe('sess-1');
    expect(body.entries[0].prompt).not.toContain('run-secret-123');
    expect(captured.body).not.toContain('run-secret-123');
  });

  it('T2-5：run-logs 未传 date 时默认读取应用时区当天文件', async () => {
    const runLogsDir = join(tempDir, 'run-logs');
    mkdirSync(runLogsDir, { recursive: true });
    const today = formatApplicationDateKey();
    writeFileSync(
      join(runLogsDir, `${today}.jsonl`),
      JSON.stringify({
        runId: 'run-default-date',
        sessionId: 'sess-default',
        startedAt: new Date().toISOString(),
        reason: 'completed',
      })
    );

    const { res, captured } = makeRes();
    await handleMonitorRunLogs(
      ctx,
      makeReq('/v1/monitor/run-logs?limit=10'),
      res
    );
    expect(captured.status).toBe(200);
    const body = JSON.parse(captured.body) as {
      date: string;
      total: number;
      entries: Array<{ runId?: string }>;
    };
    expect(body.date).toBe(today);
    expect(body.total).toBe(1);
    expect(body.entries[0].runId).toBe('run-default-date');
  });

  it('T1-1：SSE 实时日志流按筛选推送，连接关闭后解绑', async () => {
    const writes: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      writeHead() {
        return res;
      },
      write(chunk: string | Buffer) {
        writes.push(chunk.toString());
        return true;
      },
      end() {
        return res;
      },
    }) as unknown as http.ServerResponse;
    const req = Object.assign(new EventEmitter(), {
      url: '/v1/monitor/logs/stream?level=error',
      method: 'GET',
      headers: { host: '127.0.0.1' },
    }) as unknown as http.IncomingMessage;

    await handleMonitorLogsStream(ctx, req, res);
    expect(writes.join('')).toContain('event: connected');

    const logger = new Logger({
      module: 'test:logs:stream',
      format: 'json',
      consoleOutput: false,
      fileOutput: false,
    });
    const target = logger as unknown as {
      writeToOutputs: (text: string) => void;
    };
    target.writeToOutputs = () => {};

    logger.info('stream-ignored-info');
    logger.error('stream-delivered-error');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const body = writes.join('');
    expect(body).toContain('event: log');
    expect(body).toContain('stream-delivered-error');
    expect(body).not.toContain('stream-ignored-info');

    res.emit('close');
    logger.error('stream-after-close');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writes.join('')).not.toContain('stream-after-close');
  });
});
