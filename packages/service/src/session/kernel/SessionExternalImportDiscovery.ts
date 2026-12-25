import { promises as fs } from 'fs';
import { join } from 'path';

/** 2026-12-26（对标 Codex external-agent-sessions detect）：外部会话 JSONL 发现扫描 */
export interface ExternalSessionDiscoveryFile {
  sourcePath: string;
  fileName: string;
  size: number;
  mtimeMs: number;
}

export interface ExternalSessionDiscoveryError {
  path: string;
  error: string;
}

export interface ExternalSessionDiscoveryResult {
  files: ExternalSessionDiscoveryFile[];
  scannedFiles: number;
  truncated: boolean;
  errors: ExternalSessionDiscoveryError[];
}

export interface ExternalSessionDiscoveryOptions {
  roots: readonly string[];
  limit?: number;
  maxDepth?: number;
  maxFiles?: number;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg']);

export async function discoverExternalSessionJsonlFiles(
  options: ExternalSessionDiscoveryOptions
): Promise<ExternalSessionDiscoveryResult> {
  const limit =
    typeof options.limit === 'number' &&
    Number.isFinite(options.limit) &&
    options.limit > 0
      ? Math.min(200, Math.floor(options.limit))
      : 50;
  const maxDepth =
    typeof options.maxDepth === 'number' && options.maxDepth >= 0
      ? Math.floor(options.maxDepth)
      : 5;
  const maxFiles =
    typeof options.maxFiles === 'number' && options.maxFiles > 0
      ? Math.floor(options.maxFiles)
      : 1000;
  const collected: ExternalSessionDiscoveryFile[] = [];
  const errors: ExternalSessionDiscoveryError[] = [];
  let scannedFiles = 0;
  let truncated = false;

  const pushError = (path: string, err: unknown): void => {
    if (errors.length >= 20) return;
    errors.push({
      path,
      error: err instanceof Error ? err.message : String(err),
    });
  };

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      // @ignore-catch — 已收集到 errors 并继续扫描
      pushError(dir, err);
      return;
    }
    for (const entry of entries) {
      if (scannedFiles >= maxFiles) {
        truncated = true;
        return;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === maxDepth) {
          truncated = true;
          continue;
        }
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) {
        continue;
      }
      scannedFiles += 1;
      try {
        const stat = await fs.stat(fullPath);
        collected.push({
          sourcePath: fullPath,
          fileName: entry.name,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch (err) {
        // @ignore-catch — 已收集到 errors 并继续扫描
        pushError(fullPath, err);
      }
    }
  };

  for (const root of options.roots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    await walk(trimmed, 0);
  }
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (collected.length > limit) truncated = true;
  return {
    files: collected.slice(0, limit),
    scannedFiles,
    truncated,
    errors,
  };
}
