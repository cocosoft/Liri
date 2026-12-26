/**
 * Phase 3.2：工作区 `.liri` 配置契约（路径与清单唯一事实源）。
 *
 * 约定：
 * - 目录名来自 `@openliri/infra/environment` 的 `WORKSPACE_CONFIG_DIR_NAME`；
 * - 新增工作区配置/子目录必须在此登记（LiriConfigManager 同源复用）；
 * - JSON 读取区分 缺失(null) / 有效(value) / 非法(ok:false)，不静默吞坏配置。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_CONFIG_DIR_NAME } from '@openliri/infra/environment';

export const WORKSPACE_CONFIG_FILES = {
  config: 'config.json',
  rules: 'rules.md',
  knowledge: 'knowledge.json',
  tools: 'tools.json',
  memory: 'memory.json',
  worktreeEnvironment: 'environments/worktree.json',
} as const;

export type WorkspaceConfigFileKey = keyof typeof WORKSPACE_CONFIG_FILES;
export type WorkspaceJsonConfigKey = Exclude<WorkspaceConfigFileKey, 'rules'>;

/** `.liri/` 顶层文件清单（rules.md 为非 JSON 文本） */
export const WORKSPACE_CONFIG_TOP_LEVEL_FILES = [
  WORKSPACE_CONFIG_FILES.config,
  WORKSPACE_CONFIG_FILES.rules,
  WORKSPACE_CONFIG_FILES.knowledge,
  WORKSPACE_CONFIG_FILES.tools,
  WORKSPACE_CONFIG_FILES.memory,
] as const;

/** 默认 `.liri/` 子目录清单（environments 用于工作树环境契约） */
export const WORKSPACE_CONFIG_SUBDIRS = [
  'workflows',
  'agents',
  'projects',
  'teams',
  'memory',
  'environments',
] as const;

/** 构造工作区内 `.liri/<file>` 的绝对路径 */
export function workspaceConfigPath(
  workspaceRoot: string,
  key: WorkspaceConfigFileKey
): string {
  return join(
    workspaceRoot,
    WORKSPACE_CONFIG_DIR_NAME,
    WORKSPACE_CONFIG_FILES[key]
  );
}

export type WorkspaceJsonConfigResult<T> =
  | { ok: true; value: T | null }
  | { ok: false; error: string };

/** 读取 `.liri` 下 JSON 配置：缺失 ⇒ value=null；非法 ⇒ ok=false */
export function readWorkspaceJsonConfig<T = unknown>(
  workspaceRoot: string,
  key:
    | Exclude<WorkspaceJsonConfigKey, 'worktreeEnvironment'>
    | 'worktreeEnvironment'
): WorkspaceJsonConfigResult<T> {
  const path = workspaceConfigPath(workspaceRoot, key);
  if (!existsSync(path)) {
    return { ok: true, value: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as T;
    return { ok: true, value: parsed };
  } catch (error) {
    return {
      ok: false,
      error: `工作区配置解析失败 (${WORKSPACE_CONFIG_FILES[key]}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}
