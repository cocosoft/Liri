/**
 * W6：本地扩展目录 → `.liri-pack` 文件映射。
 *
 * 读取时拒绝符号链接，防止通过扩展目录把宿主任意文件带入包校验/安装。
 */

import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { LiriPackFileContent } from '@openliri/workbench-pack';

export function readPackDirectory(
  rootDir: string
): Record<string, LiriPackFileContent> {
  const root = resolve(rootDir);
  const files: Record<string, LiriPackFileContent> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Symbolic link is not allowed in liri-pack: ${relative(root, full)}`
        );
      }
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(
          `Unsupported file type in liri-pack: ${relative(root, full)}`
        );
      }
      const rel = relative(root, full).replace(/\\/g, '/');
      files[rel] = readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return files;
}
