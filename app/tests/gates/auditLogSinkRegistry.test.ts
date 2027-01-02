/**
 * #2944 LOG-2/LOG-3：AuditLogger 实现必须登记 owner/格式/落盘/轮转/保留/脱敏/查询契约；
 * 直接文件写入 sink 继续由 direct-file-write-sinks-baseline.json 冻结。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { resolveSourceRootPaths } from '../../../scripts/lib/sourceRoots';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const REGISTRY_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'audit-log-sink-registry.json'
);
const DIRECT_SINK_BASELINE = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'direct-file-write-sinks-baseline.json'
);
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'third_party',
  '__tests__',
  'tests',
]);

interface SinkEntry {
  symbol?: string;
  owner?: string;
  purpose?: string;
  format?: string;
  storage?: string;
  rotation?: string;
  retention?: string;
  redaction?: string;
  query?: string;
  duplicateOf?: string | null;
}

function collectAuditLoggerFiles(): string[] {
  const roots = resolveSourceRootPaths(REPO_ROOT).filter((p) => existsSync(p));
  const out: string[] = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
        continue;
      }
      if (!/AuditLogger\.(ts|tsx)$/.test(entry.name)) continue;
      out.push(relative(REPO_ROOT, abs).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

function findUnregistered(
  files: readonly string[],
  sinks: Readonly<Record<string, SinkEntry>>
): string[] {
  return files.filter((file) => !sinks[file]);
}

describe('审计日志 sink 登记（#2944）', () => {
  it('真实仓库：所有 AuditLogger 文件已登记且契约字段完整', () => {
    const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as {
      version?: number;
      owner?: string;
      reviewBy?: string;
      sinks?: Record<string, SinkEntry>;
      directFileSinkBaseline?: string;
    };
    expect(raw.version).toBe(1);
    expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
    expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const sinks = raw.sinks ?? {};
    const files = collectAuditLoggerFiles();
    expect(files.length).toBeGreaterThanOrEqual(4);
    expect(findUnregistered(files, sinks)).toEqual([]);
    for (const [file, entry] of Object.entries(sinks)) {
      expect(existsSync(join(REPO_ROOT, file)), `${file} 不存在`).toBe(true);
      for (const field of [
        'owner',
        'purpose',
        'format',
        'storage',
        'rotation',
        'retention',
        'redaction',
        'query',
      ] as const) {
        expect(
          entry[field]?.trim().length ?? 0,
          `${file} 缺 ${field}`
        ).toBeGreaterThan(0);
      }
      if (entry.duplicateOf) {
        expect(
          Object.prototype.hasOwnProperty.call(sinks, entry.duplicateOf),
          `${file} duplicateOf 未登记：${entry.duplicateOf}`
        ).toBe(true);
      }
    }
    expect(raw.directFileSinkBaseline).toBe(
      '.trae/architecture/direct-file-write-sinks-baseline.json'
    );
    expect(existsSync(DIRECT_SINK_BASELINE)).toBe(true);
    const baseline = JSON.parse(
      readFileSync(DIRECT_SINK_BASELINE, 'utf-8')
    ) as {
      entries?: Array<{ file?: string; owner?: string; reason?: string }>;
    };
    expect(Array.isArray(baseline.entries) && baseline.entries.length > 0).toBe(
      true
    );
    for (const entry of baseline.entries ?? []) {
      expect(entry.file?.trim().length ?? 0).toBeGreaterThan(0);
      expect(entry.owner?.trim().length ?? 0).toBeGreaterThan(0);
      expect(entry.reason?.trim().length ?? 0).toBeGreaterThan(0);
    }
  });

  it('门禁负向自证：新增未登记 AuditLogger 文件必报', () => {
    const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as {
      sinks?: Record<string, SinkEntry>;
    };
    const violations = findUnregistered(
      ['packages/x/src/FooAuditLogger.ts'],
      raw.sinks ?? {}
    );
    expect(violations).toEqual(['packages/x/src/FooAuditLogger.ts']);
    expect(basename('packages/x/src/FooAuditLogger.ts')).toBe(
      'FooAuditLogger.ts'
    );
  });
});
