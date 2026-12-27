/**
 * Issue #1451：writeAuditLog 非法条目守卫，不损坏 JSONL。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { writeAuditLog } from '@openliri/knowledge/KnowledgeAuditLogger';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-audit-guard-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('审计日志条目守卫', () => {
  it('非法条目不落盘；合法条目正常追加 JSONL', async () => {
    await writeAuditLog(null as never);
    await writeAuditLog(undefined as never);
    await writeAuditLog({} as never);
    const logPath = join(home, 'data', 'knowledge-audit.log');
    expect(existsSync(logPath)).toBe(false);

    await writeAuditLog({
      timestamp: 1,
      action: 'create',
      target: { title: 'T', filePath: 'T.md' },
      result: 'success',
    });
    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as {
      action: string;
      target: { title: string };
    };
    expect(parsed.action).toBe('create');
    expect(parsed.target.title).toBe('T');
  });
});
