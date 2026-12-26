/**
 * Phase 0.F：旧工作区数据幂等迁移到统一 ProjectStore。
 *
 * 读取来源：
 * - `~/.pyapp/workspaces.json` 注册表（name → path）
 * - `data/workspaces/` 下带 `.workspace.json` 的目录
 *
 * 口径：
 * - 保留旧 `ws_*` id、name、description、sandboxPath；
 * - 同 id 或同规范路径已存在 ⇒ 跳过（不覆盖既有项目，不删除任何文件）；
 * - 非法 meta 记录到 `errors` 并继续，不中断其他工作区迁移；
 * - 迁移只新增 Project，重复执行幂等。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  resolveDataSubDir,
  resolvePyappHome,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import type { ProjectStore } from './ProjectStore';

const logger = getLogger('workspace:LegacyWorkspaceMigration');

export interface LegacyWorkspaceMigrationOptions {
  store: ProjectStore;
  registryPath?: string;
  dataWorkspacesDir?: string;
}

export interface LegacyWorkspaceMigrationResult {
  scanned: number;
  created: number;
  skipped: number;
  errors: string[];
}

interface LegacyWorkspaceMeta {
  id?: string;
  name?: string;
  description?: string;
}

function pathKey(p: string): string {
  const normalized = resolve(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function readRegistryPaths(registryPath: string, errors: string[]): string[] {
  if (!existsSync(registryPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(registryPath, 'utf-8')) as {
      workspaces?: Record<string, unknown>;
    };
    const workspaces = parsed?.workspaces;
    if (!workspaces || typeof workspaces !== 'object') return [];
    return Object.values(workspaces).filter(
      (v): v is string => typeof v === 'string' && v.trim().length > 0
    );
  } catch (error) {
    // @ignore-catch — 记录到 errors 并继续其他工作区迁移
    errors.push(
      `读取旧工作区注册表失败 (${registryPath}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return [];
  }
}

function scanDataWorkspaces(dataWorkspacesDir: string): string[] {
  if (!existsSync(dataWorkspacesDir)) return [];
  const result: string[] = [];
  try {
    for (const entry of readdirSync(dataWorkspacesDir, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      const dir = join(dataWorkspacesDir, entry.name);
      if (existsSync(join(dir, '.workspace.json'))) {
        result.push(dir);
      }
    }
  } catch {
    // @ignore-catch — 扫描失败按无候选处理，后续由调用方日志暴露
  }
  return result;
}

function readMeta(
  workspaceDir: string,
  errors: string[]
): LegacyWorkspaceMeta | null {
  const metaPath = join(workspaceDir, '.workspace.json');
  if (!existsSync(metaPath)) {
    errors.push(`旧工作区缺少 .workspace.json: ${workspaceDir}`);
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`旧工作区 meta 非对象: ${workspaceDir}`);
      return null;
    }
    return parsed as LegacyWorkspaceMeta;
  } catch (error) {
    // @ignore-catch — 记录到 errors 并继续其他工作区迁移
    errors.push(
      `旧工作区 meta 解析失败 (${workspaceDir}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return null;
  }
}

function safeLegacyId(id: unknown): string | undefined {
  if (typeof id !== 'string') return undefined;
  const trimmed = id.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) return undefined;
  if (trimmed.includes('..')) return undefined;
  return trimmed;
}

export function migrateLegacyWorkspaces(
  options: LegacyWorkspaceMigrationOptions
): LegacyWorkspaceMigrationResult {
  const registryPath =
    options.registryPath ?? join(resolvePyappHome(), 'workspaces.json');
  const dataWorkspacesDir =
    options.dataWorkspacesDir ?? resolveDataSubDir('workspaces');
  const errors: string[] = [];
  const candidateKeys = new Set<string>();
  const candidates: string[] = [];
  const addCandidate = (dir: string) => {
    const key = pathKey(dir);
    if (candidateKeys.has(key)) return;
    candidateKeys.add(key);
    candidates.push(resolve(dir));
  };

  for (const p of readRegistryPaths(registryPath, errors)) {
    addCandidate(p);
  }
  for (const dir of scanDataWorkspaces(dataWorkspacesDir)) {
    addCandidate(dir);
  }

  let created = 0;
  let skipped = 0;
  for (const workspaceDir of candidates) {
    const meta = readMeta(workspaceDir, errors);
    if (!meta) continue;
    const id = safeLegacyId(meta.id);
    if (id && options.store.get(id)) {
      skipped++;
      continue;
    }
    const name =
      typeof meta.name === 'string' && meta.name.trim()
        ? meta.name.trim()
        : basename(workspaceDir);
    const description =
      typeof meta.description === 'string' ? meta.description : '';
    try {
      const project = options.store.create({
        ...(id ? { id } : {}),
        workspaceId: 'default',
        name,
        description,
        sandboxPath: workspaceDir,
        delaySandbox: true,
      });
      if (id && project.id !== id) {
        // 同规范路径已有其它项目 ⇒ ProjectStore 复用既有，不覆盖
        skipped++;
      } else {
        created++;
      }
    } catch (error) {
      // @ignore-catch — 记录到 errors 并继续其他工作区迁移
      errors.push(
        `迁移旧工作区失败 (${workspaceDir}): ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  logger.info('旧工作区迁移完成', {
    scanned: candidates.length,
    created,
    skipped,
    errors: errors.length,
  });
  return { scanned: candidates.length, created, skipped, errors };
}
