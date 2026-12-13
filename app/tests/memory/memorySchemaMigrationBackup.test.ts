/**
 * 记忆 schema 迁移前备份（T1/1.1–1.2，2026-12-14）
 *
 * 方案：`dev_docs/fix_plans/release-readiness-gates-20261213.md` §3
 * 覆盖验收：
 *  - A1：v1 元数据 + 显式传 `backupRootDir` ⇒ `backups/schema-v1-to-v2-…/` 存在且内容逐字节一致
 *  - A2：同一批数据重复调用两次，备份目录只产生 1 个（needsMigration 守卫）
 *  - 不传 `backupRootDir` ⇒ 零行为变化（不创建任何备份）
 *
 * ⚠️ 全程在系统临时目录内进行，不触碰真实 `~/.pyapp`。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import { migrateMetadata } from '@openliri/infra/memory/types/MemorySchemaRegistry';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

/** 构造一份「旧记忆」数据根：global/ + sessions/<id>/ 两级目录 */
function makeMemoryRoot(): { root: string; files: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), 'memory-schema-backup-'));
  createdDirs.push(root);
  const files: Record<string, string> = {
    'global/m1.md': '# 记忆一\n旧版本内容\n',
    'sessions/s1/m2.md': '# 记忆二\n旧版本内容\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content, 'utf-8');
  }
  return { root, files };
}

function listSchemaBackups(root: string): string[] {
  const backupRoot = join(root, 'backups');
  try {
    return readdirSync(backupRoot).filter((name) =>
      name.startsWith('schema-v1-to-v2-')
    );
  } catch {
    return [];
  }
}

/** 构造 v1 元数据（`schemaVersion` 缺省即视作 v1） */
function makeV1Metadata() {
  return createMemoryMetadata({ name: 'n1', schemaVersion: 1 });
}

describe('记忆 schema 迁移前备份', () => {
  it('A1：迁移前备份存在，且与迁移前内容逐字节一致', () => {
    const { root, files } = makeMemoryRoot();

    const migrated = migrateMetadata(makeV1Metadata(), root);

    expect(migrated.schemaVersion).toBe(2);
    const backups = listSchemaBackups(root);
    expect(backups).toHaveLength(1);

    const backupDir = join(root, 'backups', backups[0]!);
    for (const [rel, content] of Object.entries(files)) {
      expect(readFileSync(join(backupDir, rel), 'utf-8')).toBe(content);
    }
    // 备份目录不得把自身再复制进去（避免递归膨胀）
    expect(readdirSync(backupDir)).not.toContain('backups');
  });

  it('A2：同一批数据重复调用两次，备份目录只产生 1 个', () => {
    const { root } = makeMemoryRoot();

    const first = migrateMetadata(makeV1Metadata(), root);
    const second = migrateMetadata(first, root);

    expect(second.schemaVersion).toBe(2);
    expect(listSchemaBackups(root)).toHaveLength(1);
  });

  it('未传 backupRootDir ⇒ 不创建备份（零行为变化）', () => {
    const { root } = makeMemoryRoot();

    const migrated = migrateMetadata(makeV1Metadata());

    expect(migrated.schemaVersion).toBe(2);
    expect(listSchemaBackups(root)).toHaveLength(0);
  });
});
