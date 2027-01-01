import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStartupOneWayMigration } from '../../src/entrypoints/sessionStartupMigration';
import {
  JsonlSessionPersistence,
  kernelSessionDirPath,
} from '@modules/session/kernel/JsonlSessionPersistence';

const roots: string[] = [];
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

describe('v0.5.0 启动期一次性单向迁移（旧 v0 → v2 events.jsonl）', () => {
  test('先备份旧目录再迁移；二次运行为 skipped-existing；不生成 canary 策略文件', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'startup-migrate-'));
    roots.push(dataDir);
    const hash = 'hash-migrate';
    const legacyDir = join(dataDir, 'sessions', hash, 's-old');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'session.json'), JSON.stringify({ id: 's-old', title: 'old' }));
    writeFileSync(
      join(legacyDir, 'messages.jsonl'),
      [
        JSON.stringify({ id: 'u1', role: 'user', content: 'hello', timestamp: 1 }),
        JSON.stringify({ id: 'a1', role: 'assistant', content: 'world', timestamp: 2 }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const first = await runStartupOneWayMigration({
      dataDir,
      worktreeHash: hash,
      now: 1700000000000,
      execute: true,
    });
    expect(first.migrated).toBe(1);
    expect(first.failed).toBe(0);
    expect(existsSync(join(dataDir, 'backups', 'legacy-v0.4-1700000000000', 's-old', 'messages.jsonl'))).toBe(true);
    // 单向迁移完成后活动旧目录移除（旧数据只在备份中）
    expect(existsSync(legacyDir)).toBe(false);
    const kernelDir = kernelSessionDirPath(
      join(dataDir, 'session-kernel'),
      's-old'
    );
    expect(readdirSync(kernelDir).some((n) => n.startsWith('events'))).toBe(true);
    expect(existsSync(join(dataDir, 'session-kernel-canary.json'))).toBe(false);
    // 备份存在旧文件，内核存在新事件
    expect(readdirSync(kernelDir).some((n) => n.startsWith('events'))).toBe(true);

    const second = await runStartupOneWayMigration({
      dataDir,
      worktreeHash: hash,
      now: 1700000000001,
      execute: true,
    });
    expect(second.migrated).toBe(0);
    expect(second.skippedExisting).toBe(0);
    expect(second.total).toBe(0);
  });

  test('已迁移会话的遗留旧目录在启动时归档到 backup 并移出活动目录', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'startup-archive-old-'));
    roots.push(dataDir);
    const hash = 'hash-archive';
    const legacyDir = join(dataDir, 'sessions', hash, 's-archived');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'session.json'), JSON.stringify({ id: 's-archived' }));
    writeFileSync(join(legacyDir, 'messages.jsonl'), '{"id":"u1","role":"user","content":"old"}\n');

    const port = new JsonlSessionPersistence(join(dataDir, 'session-kernel'));
    const writer = await port.openForWrite('s-archived');
    await writer.append({
      type: 'user/message',
      time: 1,
      data: { content: 'kernel', messageId: 'k1' },
      schemaVersion: 1,
    });
    await writer.close();

    const report = await runStartupOneWayMigration({
      dataDir,
      worktreeHash: hash,
      backupDir: join(dataDir, 'backups', 'archive-test'),
      execute: true,
    });
    expect(report.skippedExisting).toBe(1);
    expect(existsSync(legacyDir)).toBe(false);
    expect(existsSync(join(dataDir, 'backups', 'archive-test', 's-archived', 'session.json'))).toBe(true);
  });

  test('dry-run 不写备份/内核，返回 would-migrate', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'startup-migrate-dry-'));
    roots.push(dataDir);
    const hash = 'hash-dry';
    const legacyDir = join(dataDir, 'sessions', hash, 's-dry');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'session.json'), JSON.stringify({ id: 's-dry', title: 'dry' }));
    writeFileSync(
      join(legacyDir, 'messages.jsonl'),
      `${JSON.stringify({ id: 'u1', role: 'user', content: 'x', timestamp: 1 })}\n`,
      'utf-8'
    );
    const result = await runStartupOneWayMigration({
      dataDir,
      worktreeHash: hash,
      execute: false,
    });
    expect(result.migrated).toBe(0);
    expect(result.items[0]?.status).toBe('would-migrate');
    expect(existsSync(join(dataDir, 'session-kernel', 's-dry', 'events.jsonl'))).toBe(false);
  });
});
