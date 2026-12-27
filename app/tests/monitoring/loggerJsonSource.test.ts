import { beforeEach, describe, expect, it } from 'bun:test';
import { Logger } from '@openliri/infra/monitoring/logs/Logger';
import {
  clearLogMemory,
  getLogEntryId,
  MODULE_LOG_MEMORY,
} from '@openliri/infra/monitoring/logs/LogMemory';

describe('Logger JSON 输出 source 字段', () => {
  beforeEach(() => {
    clearLogMemory();
  });

  it('非默认 source 的 JSON 输出包含 source，且与内存条目及身份 ID 一致', () => {
    const written: string[] = [];
    const logger = new Logger({
      module: 'test:logger-json-source',
      source: 'llm',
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

    logger.info('source-check', { requestId: 'req-1' });

    expect(written).toHaveLength(1);
    const parsed = JSON.parse(written[0]!) as {
      source?: string;
      timestamp: string;
      level: string;
      module: string;
      message: string;
      meta?: Record<string, unknown>;
    };
    expect(parsed.source).toBe('llm');

    const memoryEntry = MODULE_LOG_MEMORY[0]!;
    expect(memoryEntry.source).toBe('llm');

    const historyEquivalent = {
      timestamp: parsed.timestamp,
      level: parsed.level,
      module: parsed.module,
      message: parsed.message,
      data: parsed.meta,
      source: parsed.source as 'llm',
    } as unknown as typeof memoryEntry;
    expect(getLogEntryId(memoryEntry)).toBe(getLogEntryId(historyEquivalent));
  });

  it('非对象 meta 内存规范化为 {meta}，JSON 输出保留原值契约', () => {
    const written: string[] = [];
    const logger = new Logger({
      module: 'test:logger-json-meta',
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

    logger.info('primitive-meta', 'world');

    expect(JSON.parse(written[0]!).meta).toBe('world');
    const memoryEntry = MODULE_LOG_MEMORY[0]!;
    expect(memoryEntry.data).toEqual({ meta: 'world' });
  });

  it('数组与 null meta 内存与 JSON 输出保持一致', () => {
    const written: string[] = [];
    const logger = new Logger({
      module: 'test:logger-json-meta-complex',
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

    logger.info('array-meta', [1, 2]);
    expect(JSON.parse(written[0]!).meta).toEqual([1, 2]);
    expect(MODULE_LOG_MEMORY[0]!.data).toEqual({ meta: [1, 2] });

    logger.info('null-meta', null);
    expect(JSON.parse(written[1]!).meta).toBeNull();
    expect(MODULE_LOG_MEMORY[1]!.data).toEqual({ meta: null });
  });

  it('默认 source 也显式写入 JSON 文件输出', () => {
    const written: string[] = [];
    const logger = new Logger({
      module: 'test:logger-json-source-default',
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

    logger.info('default-source-check');

    const parsed = JSON.parse(written[0]!) as { source?: string };
    expect(parsed.source).toBe('logger');
  });
});
