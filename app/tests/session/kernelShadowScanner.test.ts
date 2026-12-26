/**
 * 阶段 P3：只读影子扫描器测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import { migrateLegacyEventsToKernel } from '@modules/session/kernel/LegacyEventsMigration';
import {
  resetShadowScannerWarnState,
  scanSessionShadow,
  scanSessionsShadowBatch,
} from '@modules/session/kernel/SessionShadowScanner';
import { getLogger } from '@openliri/infra/monitoring';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-shadow-scan-'));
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

const lines = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'hello',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'world',
    timestamp: 1700000000002,
  }),
];

describe('只读影子扫描器（P3）', () => {
  test('迁移后对比一致 ⇒ ok=true，且不修改旧投影/内核文件', async () => {
    const root = newRoot();
    const legacyPath = join(root, 'messages.jsonl');
    writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-match',
      port,
    });
    const before = await Bun.file(legacyPath).text();
    const r = await scanSessionShadow({
      sessionId: 's-match',
      legacyFilePath: legacyPath,
      port,
    });
    expect(r.status).toBe('compared');
    expect(r.ok).toBe(true);
    expect(r.report?.ok).toBe(true);
    expect(r.legacyMessages).toBe(2);
    expect(r.kernelEvents).toBeGreaterThan(0);
    expect(await Bun.file(legacyPath).text()).toBe(before);
  });

  test('旧投影篡改 ⇒ mismatch 报告', async () => {
    const root = newRoot();
    const legacyPath = join(root, 'messages.jsonl');
    writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-mismatch',
      port,
    });
    writeFileSync(
      legacyPath,
      `${lines.join('\n')}\n${JSON.stringify({
        id: 'u2',
        role: 'user',
        content: 'tampered',
        timestamp: 1700000000003,
      })}\n`,
      'utf-8'
    );
    const r = await scanSessionShadow({
      sessionId: 's-mismatch',
      legacyFilePath: legacyPath,
      port,
    });
    expect(r.status).toBe('compared');
    expect(r.ok).toBe(false);
    expect(r.report?.issues.map((i) => i.kind)).toContain('missing-in-derived');
  });

  test('missing-kernel / missing-legacy 告警按会话去重，不刷屏且状态不变', async () => {
    resetShadowScannerWarnState();
    const logger = getLogger('session:kernel:shadowScanner');
    const warnSpy = (await import('bun:test'))
      .spyOn(logger, 'warn')
      .mockImplementation(() => {});
    try {
      const root = newRoot();
      const port = new JsonlSessionPersistence(join(root, 'kernel'));
      const missingLegacyPath = join(root, 'nope.jsonl');
      const legacyPath = join(root, 'messages.jsonl');
      writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
      for (let i = 0; i < 2; i += 1) {
        const missingLegacy = await scanSessionShadow({
          sessionId: 's-dedupe-legacy',
          legacyFilePath: missingLegacyPath,
          port,
        });
        expect(missingLegacy.status).toBe('missing-legacy');
        const missingKernel = await scanSessionShadow({
          sessionId: 's-dedupe-kernel',
          legacyFilePath: legacyPath,
          port,
        });
        expect(missingKernel.status).toBe('missing-kernel');
      }
      // 2026-12-26：missing-legacy 保留 warn；missing-kernel 为新会话常态，降为 debug
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      resetShadowScannerWarnState();
    }
  });

  test('缺旧投影/缺内核会话状态', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const missingLegacy = await scanSessionShadow({
      sessionId: 's-x',
      legacyFilePath: join(root, 'nope.jsonl'),
      port,
    });
    expect(missingLegacy.status).toBe('missing-legacy');

    const legacyPath = join(root, 'messages.jsonl');
    writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
    const missingKernel = await scanSessionShadow({
      sessionId: 's-no-kernel',
      legacyFilePath: legacyPath,
      port,
    });
    expect(missingKernel.status).toBe('missing-kernel');
    expect(missingKernel.ok).toBe(false);
  });

  test('旧 v1 events + metadata 删除墓碑 ⇒ 影子和内核读路径同口径应用后一致', async () => {
    const root = newRoot();
    const legacyPath = join(root, 'events.jsonl');
    const events = [
      {
        type: 'user/message',
        seq: 1,
        time: 1700000000001,
        sessionId: 's-deleted',
        schemaVersion: 1,
        data: { content: 'visible', messageId: 'u1' },
      },
      {
        type: 'assistant/text',
        seq: 2,
        time: 1700000000002,
        sessionId: 's-deleted',
        schemaVersion: 1,
        data: { content: 'old answer', messageId: 'a1' },
      },
    ];
    writeFileSync(
      legacyPath,
      `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf-8'
    );
    writeFileSync(
      join(root, 'session.json'),
      JSON.stringify({
        metadata: { deletedMessageRanges: [{ startSeq: 2, endSeq: 2 }] },
      }),
      'utf-8'
    );
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await migrateLegacyEventsToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-deleted',
      port,
    });

    const r = await scanSessionShadow({
      sessionId: 's-deleted',
      legacyFilePath: legacyPath,
      port,
    });
    expect(r.status).toBe('compared');
    expect(r.ok).toBe(true);
    expect(r.legacyMessages).toBe(1);
    expect(r.report?.derivedCount).toBe(1);
  });

  test('旧 v1 events + metadata 消息编辑覆盖 ⇒ 影子与内核读路径同口径应用后一致', async () => {
    const root = newRoot();
    const legacyPath = join(root, 'events.jsonl');
    const events = [
      {
        type: 'user/message',
        seq: 1,
        time: 1700000000001,
        sessionId: 's-edited',
        schemaVersion: 1,
        data: { content: 'visible', messageId: 'u1' },
      },
      {
        type: 'assistant/text',
        seq: 2,
        time: 1700000000002,
        sessionId: 's-edited',
        schemaVersion: 1,
        data: { content: 'old answer', messageId: 'a1' },
      },
    ];
    writeFileSync(
      legacyPath,
      `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf-8'
    );
    writeFileSync(
      join(root, 'session.json'),
      JSON.stringify({
        metadata: {
          messageOverrides: { a1: { content: 'edited answer' } },
        },
      }),
      'utf-8'
    );
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await migrateLegacyEventsToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-edited',
      port,
    });

    const r = await scanSessionShadow({
      sessionId: 's-edited',
      legacyFilePath: legacyPath,
      port,
    });
    expect(r.status).toBe('compared');
    expect(r.ok).toBe(true);
    expect(r.report?.derivedCount).toBe(2);
  });

  test('批量扫描汇总计数', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const p1 = join(root, 'm1.jsonl');
    const p2 = join(root, 'm2.jsonl');
    const p3 = join(root, 'missing.jsonl');
    writeFileSync(p1, `${lines.join('\n')}\n`, 'utf-8');
    writeFileSync(p2, `${lines[0]}\n`, 'utf-8');
    await migrateLegacyMessagesToKernel({
      legacyFilePath: p1,
      sessionId: 's1',
      port,
    });
    await migrateLegacyMessagesToKernel({
      legacyFilePath: p2,
      sessionId: 's2',
      port,
    });
    // 篡改 p2 让 s2 mismatch
    writeFileSync(p2, `${lines.join('\n')}\n`, 'utf-8');
    const batch = await scanSessionsShadowBatch({
      port,
      targets: [
        { sessionId: 's1', legacyFilePath: p1 },
        { sessionId: 's2', legacyFilePath: p2 },
        { sessionId: 's3', legacyFilePath: p3 },
      ],
    });
    expect(batch.total).toBe(3);
    expect(batch.okCount).toBe(1);
    expect(batch.mismatchCount).toBe(1);
    expect(batch.missingCount).toBe(1);
    expect(batch.results.find((r) => r.sessionId === 's2')?.ok).toBe(false);
  });
});
