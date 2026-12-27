/**
 * 知识库迁移工具
 * 将旧路径 (app/docs/知识库/) 的知识迁移到新路径 (~/.pyapp/knowledge/)
 */
import { join } from 'path';
import { readFile, writeFile, mkdir, readdir, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  resolveKnowledgeDir,
  resolveKnowledgeBaseDir,
} from '@openliri/infra/environment';

const logger = getLogger('knowledge:knowledgeMigration');

/** 旧知识库迁移完成标记（写在用户知识库根，防重复迁移/覆盖用户改动） */
const LEGACY_MIGRATION_MARKER = '.legacy-knowledge-migration.json';

export interface MigrationResult {
  migrated: number;
  skipped: number;
  errors: string[];
  totalFound: number;
}

/**
 * 获取旧知识库路径（后端项目中的 docs/知识库/）
 */
function getOldKnowledgePath(): string {
  return resolveKnowledgeBaseDir();
}

/**
 * 获取新知识库路径（用户目录下）
 */
function getNewKnowledgePath(): string {
  return resolveKnowledgeDir();
}

/**
 * 执行知识库迁移
 * 将旧路径中的 .md 文件复制到新路径，保留 frontmatter 和内容
 */
export async function migrateKnowledgeBase(): Promise<MigrationResult> {
  const oldPath = getOldKnowledgePath();
  const newPath = getNewKnowledgePath();

  const result: MigrationResult = {
    migrated: 0,
    skipped: 0,
    errors: [],
    totalFound: 0,
  };

  if (!existsSync(oldPath)) {
    logger.info('旧知识库路径不存在，跳过迁移', { oldPath });
    return result;
  }

  await mkdir(newPath, { recursive: true });

  const markerPath = join(newPath, LEGACY_MIGRATION_MARKER);
  if (existsSync(markerPath)) {
    logger.info('旧知识库迁移已完成，跳过重复迁移', { markerPath });
    return result;
  }

  let files: string[];
  try {
    files = await readdir(oldPath);
  } catch (error) {
    logger.warning('读取旧知识库路径失败', { oldPath, error });
    return result;
  }

  for (const file of files) {
    if (!file.endsWith('.md')) continue;

    const oldFile = join(oldPath, file);
    const newFile = join(newPath, file);

    try {
      const stats = await stat(oldFile);
      if (!stats.isFile()) continue;

      result.totalFound++;

      if (existsSync(newFile)) {
        const existingContent = await readFile(newFile, 'utf-8');
        const oldContent = await readFile(oldFile, 'utf-8');

        if (existingContent.trim() === oldContent.trim()) {
          result.skipped++;
          continue;
        }

        // 用户已修改同名文件：不覆盖，只记录冲突跳过（旧版本仅作为历史来源）
        result.skipped++;
        logger.warn('迁移跳过：目标知识文件已存在且内容不同，保留用户版本', {
          from: oldFile,
          to: newFile,
        });
        continue;
      }

      const content = await readFile(oldFile, 'utf-8');
      await writeFile(newFile, content, 'utf-8');
      result.migrated++;

      logger.info('知识库文档已迁移', { from: oldFile, to: newFile });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      result.errors.push(`${file}: ${errMsg}`);
      await handleError(error, {
        module: 'knowledge:migration',
        action: 'migrate_document',
        context: { file: oldFile },
      });
    }
  }

  if (result.migrated > 0) {
    logger.info(
      `知识库迁移完成: ${result.migrated} 个文档已迁移, ${result.skipped} 个跳过, ${result.errors.length} 个错误`
    );
  }

  if (result.errors.length === 0) {
    try {
      await writeFile(
        markerPath,
        JSON.stringify(
          {
            version: 1,
            completedAt: new Date().toISOString(),
            migrated: result.migrated,
            skipped: result.skipped,
            errors: result.errors.length,
            source: oldPath,
            target: newPath,
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.warning('写入旧知识库迁移完成标记失败', {
        markerPath,
        error: errMsg,
      });
      result.errors.push(`迁移完成标记写入失败: ${errMsg}`);
    }
  } else {
    logger.warning('迁移存在失败文档，不写入完成标记以便下次重试', {
      errors: result.errors.length,
      markerPath,
    });
  }

  return result;
}

export { getOldKnowledgePath, getNewKnowledgePath };
