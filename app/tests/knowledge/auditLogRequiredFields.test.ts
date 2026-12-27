/**
 * Issue #1590：writeAuditLog 校验必填 timestamp/result。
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
  home = mkdtempSync(join(tmpdir(), 'kb-audit-required-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(home, { recursive: true, force: true });
});

describe('审计日志必填字段校验', () => {
  it('非法 timestamp/result 不落盘；合法条目正常写入', async () => {
    const base = {
      action: 'create' as const,
      target: { title: 'T', filePath: 'T.md' },
    };
    await writeAuditLog({
      ...base,
      result: 'success',
    } as never);
    await writeAuditLog({
      ...base,
      timestamp: 'bad' as never,
      result: 'success',
    } as never);
    await writeAuditLog({
      ...base,
      timestamp: 1,
    } as never);
    await writeAuditLog({
      ...base,
      timestamp: 1,
      result: 'ok' as never,
    } as never);
    const logPath = join(home, 'data', 'knowledge-audit.log');
    expect(existsSync(logPath)).toBe(false);

    await writeAuditLog({
      timestamp: Date.now(),
      action: 'create',
      target: { title: 'T', filePath: 'T.md' },
      result: 'success',
    });
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as {
      action: string;
      result: string;
    };
    expect(parsed.action).toBe('create');
    expect(parsed.result).toBe('success');
  });
});
