/**
 * Issue #1696：writeAuditLog target.domain 类型守卫。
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
  home = mkdtempSync(join(tmpdir(), 'kb-audit-domain-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(home, { recursive: true, force: true });
});

describe('审计日志 target.domain 守卫', () => {
  it('非法 domain 不落盘；合法/缺省 domain 正常写入', async () => {
    const logPath = join(home, 'data', 'knowledge-audit.log');
    await writeAuditLog({
      timestamp: 1,
      action: 'create',
      target: { title: 'T', filePath: 'T.md', domain: {} as never },
      result: 'success',
    } as never);
    expect(existsSync(logPath)).toBe(false);

    await writeAuditLog({
      timestamp: 2,
      action: 'create',
      target: { title: 'T', filePath: 'T.md', domain: 'kb' },
      result: 'success',
    });
    await writeAuditLog({
      timestamp: 3,
      action: 'create',
      target: { title: 'T', filePath: 'T.md' },
      result: 'success',
    });
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as {
      target: { domain?: string };
    };
    expect(first.target.domain).toBe('kb');
    const second = JSON.parse(lines[1]!) as {
      target: { domain?: string };
    };
    expect(second.target.domain).toBeUndefined();
  });
});
