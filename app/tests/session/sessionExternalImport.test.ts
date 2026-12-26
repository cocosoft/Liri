import { describe, expect, it } from 'bun:test';
import {
  buildExternalImportEvents,
  createEmptyExternalImportLedger,
  externalImportSourceHash,
  isExternalSessionImported,
  parseExternalSessionJsonl,
  readExternalImportLedger,
  recordExternalSessionImport,
} from '../../../packages/service/src/session/kernel/SessionExternalImport';

describe('外部 Agent 会话导入（Codex external-agent-sessions 对齐）', () => {
  it('解析通用/嵌套 JSONL，损坏与无角色行跳过并统计', () => {
    const raw = [
      JSON.stringify({ cwd: '/proj/a', title: 'Import Test' }),
      JSON.stringify({ role: 'user', content: 'hello' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'world' },
            { type: 'image', data: 'ignored' },
          ],
        },
      }),
      'not-json',
      JSON.stringify({ foo: 'bar' }),
      '',
      JSON.stringify({ type: 'human', content: '中文问题', timestamp: 12345 }),
    ].join('\n');
    const parsed = parseExternalSessionJsonl(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.title).toBe('Import Test');
    expect(parsed.cwd).toBe('/proj/a');
    expect(parsed.skippedLines).toBe(3);
    expect(parsed.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'hello'],
      ['assistant', 'world'],
      ['user', '中文问题'],
    ]);
    expect(parsed.messages[2].timestamp).toBe(12345);

    const empty = parseExternalSessionJsonl(
      'bad\n{"role":"system","content":"x"}'
    );
    expect(empty.ok).toBe(false);
    expect(empty.messages).toEqual([]);
  });

  it('ledger 按 sourceKey+contentHash 幂等去重，损坏 ledger 安全降级', () => {
    const raw = '{"role":"user","content":"hi"}';
    const hash = externalImportSourceHash(raw);
    expect(hash).toHaveLength(64);
    expect(externalImportSourceHash(raw)).toBe(hash);
    let ledger = createEmptyExternalImportLedger();
    expect(isExternalSessionImported(ledger, '/tmp/a.jsonl', hash)).toBe(false);
    ledger = recordExternalSessionImport(ledger, {
      sourceKey: '/tmp/a.jsonl',
      contentHash: hash,
      sessionId: 's-new',
      importedAt: 100,
      messageCount: 1,
    });
    expect(isExternalSessionImported(ledger, '/tmp/a.jsonl', hash)).toBe(true);
    expect(isExternalSessionImported(ledger, '/tmp/a.jsonl', 'other')).toBe(
      false
    );
    expect(isExternalSessionImported(ledger, '/tmp/b.jsonl', hash)).toBe(false);
    const roundtrip = readExternalImportLedger(
      JSON.parse(JSON.stringify(ledger))
    );
    expect(roundtrip.entries).toHaveLength(1);
    expect(readExternalImportLedger({ version: 99, entries: [] })).toEqual({
      version: 1,
      entries: [],
    });
    expect(readExternalImportLedger(null)).toEqual({ version: 1, entries: [] });

    const updated = recordExternalSessionImport(ledger, {
      sourceKey: '/tmp/a.jsonl',
      contentHash: hash,
      sessionId: 's-newer',
      importedAt: 200,
      messageCount: 1,
    });
    expect(updated.entries).toHaveLength(1);
    expect(updated.entries[0].sessionId).toBe('s-newer');
  });

  it('消息转换为闭合 turn 事件模板（时间单调、id 稳定）', () => {
    const events = buildExternalImportEvents(
      [
        { role: 'user', content: 'q1', timestamp: 1000 },
        { role: 'assistant', content: 'a1', timestamp: 1002 },
      ],
      900
    );
    expect(events.map((e) => e.type)).toEqual([
      'turn/start',
      'user/message',
      'assistant/text',
      'turn/end',
    ]);
    expect(events[1].data).toMatchObject({
      content: 'q1',
      messageId: 'ext_user_1',
    });
    expect(events[2].data).toMatchObject({
      content: 'a1',
      messageId: 'ext_assistant_2',
    });
    expect(events[3].data).toEqual({ turn: 1, finishReason: 'stop' });
    expect(events[1].time).toBeGreaterThanOrEqual(1000);
    expect(events[0].time).toBeLessThanOrEqual(events[1].time);
    expect(events[3].time).toBeGreaterThan(events[2].time);
    expect(buildExternalImportEvents([])).toEqual([]);
  });
});
