// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * MemorySchemaRegistry — 记忆 schema 版本迁移注册表
 *
 * 负责将旧版本 MemoryMetadata 迁移到当前版本。
 * 新增字段时在此注册迁移函数，读取时自动执行迁移链。
 */

import { cpSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { join } from 'path';
import type { MemoryMetadata } from './MemoryMetadata';
import { CURRENT_SCHEMA_VERSION } from './MemoryMetadata';

/** 备份目录名（相对待迁移的记忆根目录） */
const BACKUP_DIR_NAME = 'backups';

/**
 * 各版本已知字段清单（用于迁移引用检查）
 */
const schemaRegistry = {
  versions: {
    1: [
      'name',
      'description',
      'type',
      'createdAt',
      'updatedAt',
      'tags',
      'priority',
      'expiresAt',
      'author',
      'source',
      'importance',
      'isPinned',
      'accessLevel',
      'encrypted',
      'sessionId',
    ],
    2: [
      'dreamProcessedAt',
      'dreamSource',
      'dreamRefined',
      'schemaVersion',
      'deprecatedBy',
      'deprecatedAt',
      'supersedes',
    ],
  },
};

/**
 * 迁移函数映射表
 * key: "1→2", value: (old) => new
 */
const migrations: Record<string, (meta: MemoryMetadata) => MemoryMetadata> = {
  '1→2': (old: MemoryMetadata): MemoryMetadata => ({
    ...old,
    schemaVersion: 2,
    dreamProcessedAt: null,
    dreamRefined: false,
  }),
};

/**
 * 迁移前整目录备份
 *
 * 把 `rootDir`（记忆数据根目录，通常为 `<dataDir>/memory`）下的文件递归复制到
 * `<rootDir>/backups/schema-v{from}-to-v{to}-{时间戳}/`，返回备份目录绝对路径。
 *
 * - 备份目录自身被排除在复制范围外（避免递归复制历史备份）；
 * - 时间戳取 ISO8601 并把 `:` / `.` 替换为 `-`（Windows 文件名不允许冒号，替换后仍保持字典序）；
 * - 仅用 `fs`/`path` 内置能力，不引入新依赖。
 *
 * **当前无调用方**：只有 `migrateMetadata()` 在调用方**显式传入** `backupRootDir` 时才触发，
 * 而 `migrateMetadata()` 目前全仓零调用（读取路径不执行迁移链）。
 */
export function backupBeforeMigration(
  rootDir: string,
  fromVersion: number,
  toVersion: number
): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = join(rootDir, BACKUP_DIR_NAME);
  const targetDir = join(
    backupRoot,
    `schema-v${fromVersion}-to-v${toVersion}-${stamp}`
  );

  mkdirSync(targetDir, { recursive: true });
  if (!existsSync(rootDir)) {
    return targetDir;
  }

  // 逐项复制（不用 cpSync(rootDir, targetDir)：目标位于源目录内部，fs 会直接拒绝
  // "copy to a subdirectory of self"；逐项复制同时天然排除 backups 自身）
  for (const entry of readdirSync(rootDir)) {
    if (entry === BACKUP_DIR_NAME) continue;
    cpSync(join(rootDir, entry), join(targetDir, entry), { recursive: true });
  }

  return targetDir;
}

/**
 * 将 MemoryMetadata 迁移到当前 schema 版本
 *
 * ⚠️ **当前无调用方**（全仓零调用）：读取路径（`MemoryStore`）只按
 * `data.schemaVersion ?? 1` 读入、不回写，本迁移链不会自动执行。
 * 接线到读取路径前，必须先有「备份 → 恢复」的验证测试
 * （见 `dev_docs/fix_plans/release-readiness-gates-20261213.md` §3 / §4）。
 *
 * @param meta 原始元数据（可能为旧版本）
 * @param backupRootDir 可选：提供时在**迁移前**整目录备份（仅当确实需要迁移才执行）
 * @returns 当前版本的元数据
 */
export function migrateMetadata(
  meta: MemoryMetadata,
  backupRootDir?: string
): MemoryMetadata {
  let current = { ...meta };

  // 补默认值（读取旧文件时可能缺失）
  if (current.schemaVersion === undefined || current.schemaVersion < 1) {
    current.schemaVersion = 1;
  }

  // 迁移前备份：只在需要迁移时执行一次（禁止在 while 内逐条备份）
  if (backupRootDir && needsMigration(current)) {
    backupBeforeMigration(
      backupRootDir,
      current.schemaVersion ?? 1,
      CURRENT_SCHEMA_VERSION
    );
  }

  while ((current.schemaVersion ?? 1) < CURRENT_SCHEMA_VERSION) {
    const key = `${current.schemaVersion}→${current.schemaVersion! + 1}`;
    const migrator = migrations[key];
    if (!migrator) break;
    current = migrator(current);
  }

  return current;
}

/**
 * 判断是否需要迁移
 * @param meta 元数据
 * @returns 是否需要迁移
 */
export function needsMigration(meta: MemoryMetadata): boolean {
  return (meta.schemaVersion ?? 1) < CURRENT_SCHEMA_VERSION;
}
