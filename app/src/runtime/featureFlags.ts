/**
 * 功能开关（T3/3.5，2026-12-14）
 *
 * 桌面端没有自动更新通道（`client/src-tauri/src/lib.rs` 明确「updater 插件已禁用」），
 * 出事时唯一的止血手段是**用户改本地文件**：`~/.pyapp/flags.json`。
 *
 * 语义：
 * - 文件不存在 ⇒ 全部功能开启（默认全 `true`）；
 * - `{ "someFeature": false }` ⇒ 仅该功能关闭，其余不受影响；
 * - 只认布尔值，非布尔项忽略（避免 `{"x": "false"}` 这类手误被当成开启/关闭）；
 * - 解析失败只 WARN 并按全开处理（不阻断启动）。
 */
import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:featureFlags');

/** 开关文件路径（`~/.pyapp/flags.json`） */
function resolveFlagsPath(): string {
  return join(resolvePyappHome(), 'flags.json');
}

let cached: {
  path: string;
  mtimeMs: number;
  flags: Record<string, boolean>;
} | null = null;

/**
 * 读取全部开关（按 mtime 缓存；文件被改动后自动重新加载）
 * @returns 开关表；文件不存在或不可读时返回空表（等同全开）
 */
export function getAllFeatureFlags(): Record<string, boolean> {
  const path = resolveFlagsPath();
  try {
    if (!existsSync(path)) {
      cached = null;
      return {};
    }
    const mtimeMs = statSync(path).mtimeMs;
    if (cached && cached.path === path && cached.mtimeMs === mtimeMs) {
      return cached.flags;
    }

    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    const flags: Record<string, boolean> = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(
        parsed as Record<string, unknown>
      )) {
        if (typeof value === 'boolean') flags[key] = value;
      }
    } else {
      logger.warn('flags.json 不是对象，按全开处理', { path });
    }

    cached = { path, mtimeMs, flags };
    return flags;
  } catch (err) {
    // 用户手工编辑该文件，语法错误可由用户自行修复 ⇒ 记 WARN 不阻断
    logger.warn('读取 flags.json 失败，按全开处理', {
      path,
      error: String(err),
    });
    return {};
  }
}

/**
 * 指定开关是否开启
 * @param name 开关名（未登记 ⇒ 默认开启）
 */
export function isFeatureEnabled(name: string): boolean {
  return getAllFeatureFlags()[name] !== false;
}
