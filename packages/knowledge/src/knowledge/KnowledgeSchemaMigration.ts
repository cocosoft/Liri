// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 知识文件 Schema 版本兼容 — KnowledgeSchemaMigration
 *
 * 检测 frontmatter 中的 schema_version 字段，不匹配时触发迁移。
 */

import { readFile, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { basename, join } from 'path';
import { dump, load } from 'js-yaml';
import { getLogger } from '@openliri/infra/monitoring';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
const logger = getLogger('knowledge:schemaMigration');

const KNOWLEDGE_SCHEMA_VERSION = 1;

/** Frontmatter 结构（最小定义） */
interface KnowledgeFrontmatter {
  id?: string;
  title?: string;
  kind?: string;
  schema_version?: number;
  [key: string]: unknown;
}

function parseFrontmatter(content: string): {
  frontmatter: KnowledgeFrontmatter | null;
  body: string;
  malformed?: boolean;
} {
  const normalized = content.replace(/^\uFEFF/, '');
  // issue #2537：允许空 frontmatter（---\n---）
  const match = normalized.match(
    /^---\r?\n([\s\S]*?)\r?\n?---(?:\r?\n|$)([\s\S]*)$/
  );
  if (!match) return { frontmatter: null, body: normalized };
  if (!match[1] || match[1].trim() === '') {
    return { frontmatter: {}, body: match[2] ?? '' };
  }

  try {
    const parsed = load(match[1]!) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { frontmatter: null, body: normalized, malformed: true };
    }
    return {
      frontmatter: parsed as KnowledgeFrontmatter,
      body: match[2] ?? '',
    };
  } catch {
    return { frontmatter: null, body: normalized, malformed: true };
  }
}

/**
 * 检测并迁移知识文件的 schema 版本
 * 返回 { migrated: boolean, error?: string }
 */
export async function migrateKnowledgeSchema(
  filePath: string
): Promise<{ migrated: boolean; error?: string }> {
  try {
    if (!existsSync(filePath)) return { migrated: false };

    const content = await readFile(filePath, 'utf-8');
    const { frontmatter, body, malformed } = parseFrontmatter(content);

    if (!frontmatter) {
      if (malformed) {
        return {
          migrated: false,
          error: 'frontmatter YAML 解析失败',
        };
      }
      // 无 frontmatter → 自动添加 schema_version
      const title = basename(filePath).replace(/\.md$/i, '') || 'Untitled';
      const fmStr = dump(
        { title, schema_version: KNOWLEDGE_SCHEMA_VERSION },
        { lineWidth: -1, noRefs: true }
      ).trimEnd();
      const newContent = `---\n${fmStr}\n---\n\n${body}`;
      await writeFileAtomic(filePath, newContent);
      logger.info('Schema 迁移：添加 frontmatter', { filePath });
      return { migrated: true };
    }

    const previousVersion = frontmatter.schema_version;
    if (previousVersion === KNOWLEDGE_SCHEMA_VERSION) {
      return { migrated: false };
    }

    // 版本不匹配 → 更新版本号（YAML 序列化保留数组/数字类型）
    frontmatter.schema_version = KNOWLEDGE_SCHEMA_VERSION;
    const fmStr = dump(frontmatter, {
      lineWidth: -1,
      noRefs: true,
    }).trimEnd();
    const newContent = `---\n${fmStr}\n---\n\n${body.replace(/^\n+/, '')}`;
    await writeFileAtomic(filePath, newContent);
    logger.info('Schema 迁移：更新版本', {
      filePath,
      from: previousVersion,
      to: KNOWLEDGE_SCHEMA_VERSION,
    });
    return { migrated: true };
  } catch (err) {
    return {
      migrated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 批量迁移目录下的所有 .md 文件
 */
export async function migrateDirectory(
  dirPath: string
): Promise<{ migrated: number; errors: string[] }> {
  const { readdir } = await import('fs/promises');
  let migrated = 0;
  const errors: string[] = [];

  try {
    if (!existsSync(dirPath))
      return { migrated: 0, errors: [`目录不存在: ${dirPath}`] };

    const entries = await readdir(dirPath, { recursive: true });
    for (const entry of entries) {
      if (typeof entry !== 'string' || !entry.endsWith('.md')) continue;
      if (entry.split(/[\\/]/).some((seg) => seg.startsWith('.'))) continue;
      const fullPath = join(dirPath, entry);
      try {
        const stats = await stat(fullPath);
        if (!stats.isFile()) continue;
      } catch (err) {
        errors.push(
          `${entry}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      const result = await migrateKnowledgeSchema(fullPath);
      if (result.migrated) migrated++;
      if (result.error) errors.push(`${entry}: ${result.error}`);
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { migrated, errors };
}
