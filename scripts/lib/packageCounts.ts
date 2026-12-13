#!/usr/bin/env bun
/**
 * packages/ 计数口径（T6，2026-12-14）
 *
 * 背景：README 长期写「已物理拆包的模块（共 23 个）」，而 `packages/` 下实际有 44 个含
 * `package.json` 的子目录 —— 两个数字都不错，错的是**两套口径混用**。
 * 本模块把口径写成可复算的代码（README 里只留指针，数字由脚本产出）：
 *
 * | 口径 | 定义 | 用途 |
 * |---|---|---|
 * | **M-A** | `packages/*\/package.json` 的子目录数 | "packages 目录里到底有多少个包" |
 * | **M-B** | 被 `@modules/*` 别名指向的物理包（`app/tsconfig.json#paths`） | "已物理拆包的模块（说明符仍为 `@modules/<m>`）" |
 *
 * 为什么 M-B 用别名而不是 `package.json#name`：仓内包名统一是 `@openliri/<pkg>`，
 * `@modules/<m>` 只是编译期别名 ⇒ 按 `name` 前缀统计会得到 **0**（2026-12-14 实测）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type PackageCountMode = 'M-A' | 'M-B';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');

/** `@modules/*` 指向 `../../packages/<pkg>/…` 的路径形状 */
const ALIAS_TO_PACKAGE_RE = /^\.\.\/\.\.\/packages\/([^/]+)\//;

/** M-B：被 `@modules/*` 别名指向的包名（排序后返回） */
export function listAliasedPackages(): string[] {
  const tsconfigPath = join(REPO_ROOT, 'app', 'tsconfig.json');
  let paths: Record<string, string[]>;
  try {
    paths =
      (
        JSON.parse(readFileSync(tsconfigPath, 'utf-8')) as {
          compilerOptions?: { paths?: Record<string, string[]> };
        }
      ).compilerOptions?.paths ?? {};
  } catch (err) {
    throw new Error(
      `app/tsconfig.json 解析失败（fail-closed）: ${String(err)}`
    );
  }

  const packages = new Set<string>();
  for (const [alias, targets] of Object.entries(paths)) {
    if (!alias.startsWith('@modules/') || !alias.endsWith('/*')) continue;
    const matched = targets[0]?.match(ALIAS_TO_PACKAGE_RE);
    if (matched?.[1]) packages.add(matched[1]);
  }
  return [...packages].sort();
}

/**
 * 按指定口径统计包数量
 * @param mode `M-A`（含 package.json 的子目录）/ `M-B`（被 `@modules/*` 别名指向的包）
 * @throws 口径解析为 0 时抛错（AR-3：解析失效不得静默当成 0）
 */
export function countPackages(mode: PackageCountMode = 'M-B'): number {
  const packagesDir = join(REPO_ROOT, 'packages');
  if (!existsSync(packagesDir)) {
    throw new Error(`packages 目录不存在: ${packagesDir}`);
  }

  const count =
    mode === 'M-A'
      ? readdirSync(packagesDir, { withFileTypes: true }).filter(
          (e) =>
            e.isDirectory() &&
            existsSync(join(packagesDir, e.name, 'package.json'))
        ).length
      : listAliasedPackages().length;

  if (count === 0) {
    throw new Error(
      `${mode} 计数为 0（${
        mode === 'M-A' ? 'packages/*/package.json' : '@modules/* 别名'
      } 解析失效？）`
    );
  }
  return count;
}
