import { beforeEach, describe, expect, it } from 'bun:test';
import { LogLevel, type StructuredLogEntry } from '@openliri/infra/monitoring';
import {
  appendLogEntry,
  clearLogMemory,
  getLogEntryId,
  MODULE_LOG_MEMORY,
} from '@openliri/infra/monitoring/logs/LogMemory';

function makeEntry(
  overrides: Partial<StructuredLogEntry> = {}
): StructuredLogEntry {
  return {
    timestamp: '2026-12-27T10:00:00.000Z',
    level: LogLevel.INFO,
    module: 'test:module-a',
    message: 'same-message',
    source: 'logger',
    ...overrides,
  };
}

describe('日志身份键（去重/查询 ID）', () => {
  beforeEach(() => {
    clearLogMemory();
  });

  it('同毫秒同 message 但 data 不同：两条都保留且 ID 不同', () => {
    appendLogEntry(makeEntry({ data: { requestId: 'a' } }));
    appendLogEntry(makeEntry({ data: { requestId: 'b' } }));

    expect(MODULE_LOG_MEMORY).toHaveLength(2);
    expect(getLogEntryId(MODULE_LOG_MEMORY[0]!)).not.toBe(
      getLogEntryId(MODULE_LOG_MEMORY[1]!)
    );
  });

  it('同毫秒同 message 但 module / source / level / error 不同：均保留', () => {
    appendLogEntry(makeEntry({ module: 'test:module-a' }));
    appendLogEntry(makeEntry({ module: 'test:module-b' }));
    appendLogEntry(makeEntry({ source: 'structured' }));
    appendLogEntry(makeEntry({ level: LogLevel.ERROR }));
    appendLogEntry(
      makeEntry({ error: { name: 'Error', message: 'first error' } })
    );
    appendLogEntry(
      makeEntry({ error: { name: 'Error', message: 'second error' } })
    );

    expect(MODULE_LOG_MEMORY).toHaveLength(6);
    const ids = MODULE_LOG_MEMORY.map((entry) => getLogEntryId(entry));
    expect(new Set(ids).size).toBe(6);
  });

  it('身份字段完全相同的条目仍去重为一条', () => {
    appendLogEntry(makeEntry({ data: { requestId: 'same' } }));
    appendLogEntry(makeEntry({ data: { requestId: 'same' } }));

    expect(MODULE_LOG_MEMORY).toHaveLength(1);
  });

  it('data 不可序列化时不抛异常且参与身份区分', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const first = makeEntry({ data: circular });
    const second = makeEntry({ message: 'other-message', data: circular });
    expect(() => appendLogEntry(first)).not.toThrow();
    expect(() => appendLogEntry(second)).not.toThrow();
    expect(MODULE_LOG_MEMORY).toHaveLength(2);
    expect(getLogEntryId(first)).not.toBe(getLogEntryId(second));
  });
});
