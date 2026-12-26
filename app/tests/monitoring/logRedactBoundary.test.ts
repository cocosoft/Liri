import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  Logger,
  addLogHandler,
  type LogHandler,
  type StructuredLogEntry,
} from '@openliri/infra/monitoring/logs/Logger';
import {
  clearLogMemory,
  getLogMemoryCount,
  MODULE_LOG_MEMORY,
} from '@openliri/infra/monitoring/logs/LogMemory';
import { StructuredLogger } from '@openliri/infra/monitoring/logs/StructuredLogger';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';

describe('日志脱敏边界（内存/API/handler 统一脱敏）', () => {
  let unregister: (() => void) | null = null;

  beforeEach(() => {
    clearLogMemory();
    unregister = null;
  });

  afterEach(() => {
    unregister?.();
    clearLogMemory();
  });

  it('Logger 在写入内存与 handler 前完成脱敏，JSON 输出仍可解析', () => {
    const written: string[] = [];
    const handled: StructuredLogEntry[] = [];
    const handler: LogHandler = (entry) => handled.push(entry);
    unregister = addLogHandler(handler);

    const logger = new Logger({
      module: 'test:redact-boundary:logger',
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

    logger.info('request failed token: supersecret-token', {
      api_key: 'api_key: abc123',
      nested: { secret: 'secret: topsecret-value' },
      count: 3,
    });

    expect(getLogMemoryCount()).toBe(1);
    const memoryEntry = MODULE_LOG_MEMORY[0];
    expect(memoryEntry.message).not.toContain('supersecret-token');
    expect(JSON.stringify(memoryEntry.data)).not.toContain('abc123');
    expect(JSON.stringify(memoryEntry.data)).not.toContain('topsecret-value');

    expect(handled).toHaveLength(1);
    expect(handled[0].message).not.toContain('supersecret-token');
    expect(JSON.stringify(handled[0].data)).not.toContain('abc123');

    expect(written).toHaveLength(1);
    const parsed = JSON.parse(written[0]);
    expect(parsed.message).not.toContain('supersecret-token');
    expect(parsed.meta.count).toBe(3);
    expect(JSON.stringify(parsed)).not.toContain('abc123');
    expect(JSON.stringify(parsed)).not.toContain('topsecret-value');
  });

  it('StructuredLogger 在写入内存前完成对象级脱敏', () => {
    const logger = new StructuredLogger({
      module: 'test:redact-boundary:structured',
      traceEnabled: false,
      jsonOutput: true,
      level: 'info' as never,
      fileOutput: false,
      consoleOutput: false,
    });
    const target = logger as unknown as {
      writeToOutputs: (text: string) => void;
    };
    target.writeToOutputs = () => {};

    logger.structured('info' as never, 'login with token: structured-token', {
      nested: { authorization: 'authorization: Bearer abc123' },
      keep: 7,
    });

    const entry = MODULE_LOG_MEMORY.find(
      (item) => item.module === 'test:redact-boundary:structured'
    );
    expect(entry).toBeDefined();
    expect(entry!.message).not.toContain('structured-token');
    expect(JSON.stringify(entry!.data)).not.toContain('Bearer abc123');
    expect(entry!.data?.keep).toBe(7);
  });

  it('非本地身份写入的日志携带 tenantId，用于查询隔离', () => {
    const logger = new Logger({
      module: 'test:redact-boundary:tenant',
      format: 'json',
      consoleOutput: false,
      fileOutput: false,
    });
    const target = logger as unknown as {
      writeToOutputs: (text: string) => void;
    };
    target.writeToOutputs = () => {};

    runWithPrincipal(
      { tenantId: 'acme', userId: 'alice', roles: ['user'] },
      () => logger.info('tenant-scoped-log')
    );

    const entry = MODULE_LOG_MEMORY.find(
      (item) => item.module === 'test:redact-boundary:tenant'
    );
    expect(entry?.tenantId).toBe('acme');
  });

  it('Logger 将 meta 中的 traceId/spanId 提升到日志条目顶层字段', () => {
    const logger = new Logger({
      module: 'test:redact-boundary:trace',
      format: 'json',
      consoleOutput: false,
      fileOutput: false,
    });
    const target = logger as unknown as {
      writeToOutputs: (text: string) => void;
    };
    target.writeToOutputs = () => {};

    logger.info('traced', {
      traceId: 'trace-abc',
      spanId: 'span-xyz',
      other: 1,
    });

    const entry = MODULE_LOG_MEMORY.find(
      (item) => item.module === 'test:redact-boundary:trace'
    );
    expect(entry?.traceId).toBe('trace-abc');
    expect(entry?.spanId).toBe('span-xyz');
    expect(entry?.data?.other).toBe(1);
  });
});
