import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rotateLogIfNeeded } from '@openliri/infra/security';
import { LOG_RETENTION_POLICY } from '@openliri/infra/monitoring';

const dirs: string[] = [];
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-security-audit-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 28 安全审计日志轮转', () => {
  it('达到阈值后生成时间戳备份，并清理超出保留数量的旧备份', () => {
    const dir = newDir();
    const current = join(dir, 'security-audit.log');
    writeFileSync(current, 'x'.repeat(200));
    writeFileSync(
      join(dir, 'security-audit.log.2026-01-01T00-00-00-000Z'),
      'old'
    );
    writeFileSync(
      join(dir, 'security-audit.log.2026-01-02T00-00-00-000Z'),
      'new'
    );

    rotateLogIfNeeded(current, { maxFileSize: 100, maxBackupFiles: 2 });
    const backups = readdirSync(dir).filter((name) =>
      name.startsWith('security-audit.log.')
    );
    expect(backups).toHaveLength(2);
    expect(backups).not.toContain(
      'security-audit.log.2026-01-01T00-00-00-000Z'
    );
    expect(backups).toContain('security-audit.log.2026-01-02T00-00-00-000Z');
  });

  it('未达到阈值时不轮转', () => {
    const dir = newDir();
    const current = join(dir, 'security-audit.log');
    writeFileSync(current, 'small');
    rotateLogIfNeeded(current, { maxFileSize: 100, maxBackupFiles: 2 });
    expect(readdirSync(dir)).toEqual(['security-audit.log']);
  });

  it('默认阈值与默认保留数来自 LOG_RETENTION_POLICY', () => {
    const dir = newDir();
    const current = join(dir, 'security-audit.log');
    writeFileSync(current, 'x'.repeat(LOG_RETENTION_POLICY.maxFileSizeBytes));
    for (let i = 1; i <= LOG_RETENTION_POLICY.maxRotatedFiles; i++) {
      writeFileSync(
        join(
          dir,
          `security-audit.log.2026-01-${String(i).padStart(2, '0')}T00-00-00-000Z`
        ),
        'old'
      );
    }

    rotateLogIfNeeded(current);
    const backups = readdirSync(dir).filter((name) =>
      name.startsWith('security-audit.log.')
    );
    expect(backups).toHaveLength(LOG_RETENTION_POLICY.maxRotatedFiles);
    expect(backups).not.toContain(
      'security-audit.log.2026-01-01T00-00-00-000Z'
    );
  });
});
