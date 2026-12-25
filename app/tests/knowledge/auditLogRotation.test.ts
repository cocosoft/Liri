/**
 * 审计日志轮转回归（二次评估改进项）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'kb-audit-rotate-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(home, { recursive: true, force: true });
});

describe('KnowledgeAuditLogger 轮转', () => {
  it('超过 30 天的 knowledge-audit.log 轮转为 .1 后写新文件', async () => {
    const dir = join(home, 'data');
    mkdirSync(dir, { recursive: true });
    const auditPath = join(dir, 'knowledge-audit.log');
    writeFileSync(auditPath, '{"old":true}\n', 'utf-8');
    const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(auditPath, oldTime, oldTime);

    await writeAuditLog({
      timestamp: Date.now(),
      action: 'create',
      target: { title: 't', filePath: 'f' },
      result: 'success',
    });

    expect(existsSync(`${auditPath}.1`)).toBe(true);
    expect(readFileSync(`${auditPath}.1`, 'utf-8')).toContain('"old":true');
    const current = readFileSync(auditPath, 'utf-8');
    expect(current).toContain('"action":"create"');
    expect(current).not.toContain('"old":true');
  });
});
