// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * dev-watch 的**文件变更判定**（纯函数，2026-12-03）。
 *
 * 为什么单独成文件：`dev-watch.ts` 直接启动进程，不便单测；
 * 把"哪些路径变化需要重启后端"抽成纯函数，便于回归锁定。
 *
 * 口径：只重启运行时会加载的源码/配置；构建产物、依赖、测试、文档与
 * 已经排除的隐藏目录不触发重启。
 */

/** 命中即忽略的目录段（任一父级命中即忽略） */
const IGNORED_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  'tests',
  '.tmp',
  '.trae',
  '.idea',
  '.vscode',
]);

/** 会触发重启的扩展名（后端会加载的源码 / 配置） */
const WATCHED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.yaml',
  '.yml',
]);

/** 明确不触发的文件名后缀（日志/临时文件） */
const IGNORED_SUFFIXES = ['.log', '.tmp', '.bak', '.swp'];

/**
 * 该路径的变化是否需要重启后端。
 *
 * @param filePath 绝对或相对路径（Windows 反斜杠会自动归一）
 */
export function shouldRestartForWatchPath(filePath: string): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((segment) => IGNORED_DIR_SEGMENTS.has(segment))) {
    return false;
  }
  const base = segments[segments.length - 1] ?? '';
  if (IGNORED_SUFFIXES.some((suffix) => base.toLowerCase().endsWith(suffix)))
    return false;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  return WATCHED_EXTENSIONS.has(base.slice(dot).toLowerCase());
}
