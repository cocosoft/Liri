/**
 * P0b-4: 旧数据迁移服务
 *
 * 1. 文件迁移：~/.pyapp/projects/ → ~/.pyapp/data/projects/
 * 2. 批量迁移：前端 localStorage worktree → 后端 Project 实体
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { resolveDataDir, resolvePyappHome } from '@openliri/infra/environment';
// 2026-12-01（packages 独立化 P2）：项目存储经**推送注入端口**（实现在 app 组合根），
// 不再 import `@modules/workspace/ProjectStore|WorkItemStore`（app/src）。
import { getProjectWorkspacePorts } from './projectWorkspacePorts';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('project:Migration');

/** worktree 旧 id 是否可直接作为项目 id（路径段安全） */
function isSafeWorktreeProjectId(id: string): boolean {
  if (!id || id.trim() !== id) return false;
  if (id === '.' || id === '..') return false;
  if (id.includes('/') || id.includes('\\') || id.includes('..')) return false;
  if (/^[a-zA-Z]:/.test(id) || id.includes('\0')) return false;
  return true;
}

/**
 * 解析迁移后的项目 id：
 * - 安全 id 原样保留（E-7：旧 worktreeId 可关联会话/历史）；
 * - 不安全/缺失 id 用经过清理的确定性派生 id（`migrated_<sha1前12位>`），保证幂等重试，
 *   且绝不用未校验的原始 id 参与路径拼接。
 */
function resolveWorktreeProjectId(wt: {
  id?: string;
  name: string;
  path?: string;
}): string {
  const rawId = typeof wt.id === 'string' ? wt.id : '';
  if (isSafeWorktreeProjectId(rawId)) return rawId;
  const seed = rawId.trim() ? rawId : `${wt.name ?? ''}\0${wt.path ?? ''}`;
  return `migrated_${createHash('sha1').update(seed).digest('hex').slice(0, 12)}`;
}

/**
 * 解析迁移路径（每次调用动态读取统一路径入口，支持运行期 override/
 * LIRI_HOME 切换，避免模块加载时固化或硬编码 homedir）。
 */
function getMigrationPaths(): {
  oldProjectsDir: string;
  newProjectsDir: string;
  marker: string;
} {
  const newProjectsDir = join(resolveDataDir(), 'projects');
  return {
    oldProjectsDir: join(resolvePyappHome(), 'projects'),
    newProjectsDir,
    marker: join(newProjectsDir, '.migrated_v8'),
  };
}

/** 递归复制旧项目目录内容：目标已有文件保留，记录本次创建的路径用于失败回滚 */
function copyLegacyDirectory(
  sourceDir: string,
  targetDir: string,
  createdFiles: string[],
  createdDirs: string[]
): number {
  let copiedCount = 0;
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const oldPath = join(sourceDir, entry.name);
    const newPath = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      if (existsSync(newPath)) {
        if (!statSync(newPath).isDirectory()) {
          throw new Error(`目标路径已存在且不是目录: ${newPath}`);
        }
      } else {
        mkdirSync(newPath, { recursive: true });
        createdDirs.push(newPath);
      }
      copiedCount += copyLegacyDirectory(
        oldPath,
        newPath,
        createdFiles,
        createdDirs
      );
    } else if (entry.isFile()) {
      if (existsSync(newPath)) {
        if (!statSync(newPath).isFile()) {
          throw new Error(`目标路径已存在且不是文件: ${newPath}`);
        }
        continue;
      }
      writeFileSync(newPath, readFileSync(oldPath));
      createdFiles.push(newPath);
      copiedCount++;
    }
  }
  return copiedCount;
}

/**
 * 文件级迁移：复制旧路径下未迁移的文件到新路径
 * 仅在标记文件不存在时执行
 */
export function migrateLegacyFiles(): { copied: number; skipped: number } {
  let copied = 0;
  let skipped = 0;
  let failed = 0;
  const { oldProjectsDir, newProjectsDir, marker } = getMigrationPaths();

  if (existsSync(marker)) {
    logger.info('迁移标记已存在，跳过文件迁移');
    return { copied: 0, skipped: 0 };
  }

  if (!existsSync(oldProjectsDir)) {
    logger.info('旧路径不存在，无需文件迁移');
    // 仍写标记，避免重复检查
    writeMigrationMarker(marker, newProjectsDir);
    return { copied: 0, skipped: 0 };
  }

  try {
    const entries = readdirSync(oldProjectsDir, { withFileTypes: true });
    if (!existsSync(newProjectsDir)) {
      mkdirSync(newProjectsDir, { recursive: true });
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const oldDir = join(oldProjectsDir, entry.name);
      const newDir = join(newProjectsDir, entry.name);

      const dirExistedBefore = existsSync(newDir);
      const createdFiles: string[] = [];
      const createdDirs: string[] = [];
      let createdNewDir = false;

      try {
        if (!dirExistedBefore) {
          mkdirSync(newDir, { recursive: true });
          createdNewDir = true;
        }
        if (!statSync(newDir).isDirectory()) {
          throw new Error(`目标路径已存在且不是目录: ${newDir}`);
        }
        const copiedCount = copyLegacyDirectory(
          oldDir,
          newDir,
          createdFiles,
          createdDirs
        );
        if (dirExistedBefore && copiedCount === 0) {
          skipped++;
          continue;
        }
        copied++;
        logger.info('项目文件已迁移', {
          projectId: entry.name,
          files: copiedCount,
        });
      } catch (e) {
        failed++;
        logger.warn('迁移项目文件失败', {
          projectId: entry.name,
          error: String(e),
        });
        // 仅回滚本次新建内容，保留目标目录原有文件，确保下次可重试
        try {
          if (createdNewDir) {
            rmSync(newDir, { recursive: true, force: true });
          } else {
            for (const filePath of createdFiles) {
              rmSync(filePath, { force: true });
            }
            for (const dirPath of [...createdDirs].reverse()) {
              rmSync(dirPath, { recursive: false, force: true });
            }
          }
        } catch (cleanupErr) {
          logger.warn('清理迁移失败项目目录出错', {
            projectId: entry.name,
            error: String(cleanupErr),
          });
        }
      }
    }

    if (failed === 0) {
      writeMigrationMarker(marker, newProjectsDir);
      logger.info('旧数据文件迁移完成', { copied, skipped });
    } else {
      logger.warn('部分项目迁移失败，保留迁移标记以便下次重试', {
        copied,
        skipped,
        failed,
      });
    }
  } catch (e) {
    // @ignore-catch best-effort：整体迁移失败仅记录，不影响应用启动
    logger.error('文件迁移过程出错', { error: String(e) });
  }

  return { copied, skipped };
}

function writeMigrationMarker(marker: string, newProjectsDir: string): void {
  try {
    if (!existsSync(newProjectsDir)) {
      mkdirSync(newProjectsDir, { recursive: true });
    }
    writeFileSync(marker, new Date().toISOString(), 'utf-8');
  } catch {
    // @ignore-catch 写标记失败不影响主流程
  }
}

/**
 * 批量迁移工作空间到 Project 实体
 * 从 localStorage worktree 数据调用此 API，为每个旧 worktree 创建 Project
 */
export function migrateWorktrees(
  worktrees: Array<{
    id: string;
    name: string;
    path?: string;
    description?: string;
  }>,
  workspaceId: string = 'default'
): { created: number; skipped: number } {
  if (!Array.isArray(worktrees)) {
    logger.warn('worktrees 入参不是数组，跳过迁移', {
      type: typeof worktrees,
    });
    return { created: 0, skipped: 0 };
  }

  const dataDir = resolveDataDir();
  const store = getProjectWorkspacePorts().createProjectStore(dataDir);

  let created = 0;
  let skipped = 0;

  for (const raw of worktrees as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      logger.warn('跳过非法的 worktree 迁移项', { reason: 'not-object' });
      continue;
    }
    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.name !== 'string' ||
      (candidate.id !== undefined && typeof candidate.id !== 'string') ||
      (candidate.path !== undefined && typeof candidate.path !== 'string') ||
      (candidate.description !== undefined &&
        typeof candidate.description !== 'string')
    ) {
      logger.warn('跳过非法的 worktree 迁移项', {
        id: candidate.id,
        reason: 'invalid-fields',
      });
      continue;
    }
    const wt = candidate as {
      id?: string;
      name: string;
      path?: string;
      description?: string;
    };
    // 先校验/派生安全 id，再用它查询已有项目，避免未校验 id 参与路径拼接
    const id = resolveWorktreeProjectId(wt);
    // 检查是否已存在对应 Project
    const existing = store.get(id);
    if (existing) {
      skipped++;
      continue;
    }

    try {
      // P0（2026-11-03，cwd 方案 §六.3）：迁移写入期可见性 —— worktree 路径已不存在
      // 时仍迁移（delaySandbox 延迟创建契约），但留痕；相对路径/路径是文件会被
      // ProjectStore.create 的写入期校验直接拒绝（走下方 catch 记 warn）。
      if (wt.path && !existsSync(wt.path)) {
        logger.warn(
          '迁移的 worktree 路径当前不存在（将按延迟创建落盘元数据）',
          {
            oldId: wt.id,
            path: wt.path,
          }
        );
      }
      store.create({
        id,
        workspaceId,
        name: wt.name,
        description: wt.description || '',
        sandboxPath: wt.path,
        delaySandbox: true, // 不重复创建已有文件夹
      });
      created++;
      logger.info('worktree 已迁移为 Project', { oldId: wt.id, name: wt.name });
    } catch (e) {
      // @ignore-catch best-effort：单个 worktree 迁移失败仅记录，继续迁移其余
      logger.warn('worktree 迁移失败', { id: wt.id, error: String(e) });
    }
  }

  logger.info('worktree 批量迁移完成', { created, skipped });
  return { created, skipped };
}
