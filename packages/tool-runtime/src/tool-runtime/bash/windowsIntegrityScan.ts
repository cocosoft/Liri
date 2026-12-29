/**
 * #1852：项目内残留 Low 完整性标签的诊断扫描。
 *
 * 跳过依赖/构建/VCS 大目录，并限制 5000 条，避免 `diagnose integrity` 拖垮启动/终端。
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const DESCENDANT_SCAN_SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'target',
  '.trae',
  '.agents',
  'build',
  'coverage',
]);

export function collectProjectDescendantPaths(projectRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (out.length >= 5000) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch 目录不可读/已消失 ⇒ 跳过该项，继续诊断其余子项
      return;
    }
    for (const entry of entries) {
      if (out.length >= 5000) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (DESCENDANT_SCAN_SKIP.has(entry.name)) continue;
        out.push(full);
        walk(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  };
  walk(projectRoot);
  return out;
}
