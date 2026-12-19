#!/usr/bin/env bun
/**
 * README 本地链接校验器（2026-12-19）
 *
 * 背景：G-04 审查发现 README 存在本地断链（`app/src/daemon/README.md` 不存在）。
 * 本脚本把「README 本地链接 0 缺失」脚本化并接入 `.github/workflows/doc-gate.yml`，
 * 防止文档重构后断链复发。
 *
 * 口径：
 *  - 只检查 Markdown 行内链接 / 图片（`[text](target)` / `![alt](target)`）；
 *  - 跳过外链（`http(s):` / `mailto:` / `tel:` / `//`）、纯锚点（`#...`）与代码块内文本；
 *  - 目标去掉 `#fragment` / `?query` 后按 README 所在目录解析，必须存在（文件或目录）。
 *
 * 用法：`bun app/scripts/check-readme-links.ts`（CI：`.github/workflows/doc-gate.yml`）
 * 退出码：0 通过 / 1 存在断链（不静默放过，AR-3）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface BrokenLink {
  line: number;
  target: string;
}

/** 从 Markdown 文本中找出无法解析的本地链接（代码块内不检查）。 */
export function findBrokenLocalLinks(
  markdown: string,
  baseDir: string
): BrokenLink[] {
  const broken: BrokenLink[] = [];
  let inFence = false;
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const match of line.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      const raw = match[1]!.trim();
      if (!raw || /^(https?:|mailto:|tel:|#|\/\/)/i.test(raw)) continue;
      const target = raw.split(/\s+/)[0]!.replace(/^<|>$/g, '');
      const clean = target.split('#')[0]!.split('?')[0]!;
      if (!clean) continue;
      if (!existsSync(resolve(baseDir, clean))) {
        broken.push({ line: index + 1, target: raw });
      }
    }
  }
  return broken;
}

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const README = join(REPO_ROOT, 'README.md');

if (import.meta.main) {
  if (!existsSync(README)) {
    console.error(`❌ README 不存在: ${README}`);
    process.exit(1);
  }
  const broken = findBrokenLocalLinks(
    readFileSync(README, 'utf-8'),
    dirname(README)
  );
  if (broken.length > 0) {
    console.error(`❌ README 存在 ${broken.length} 处本地断链：`);
    for (const item of broken) {
      console.error(`  - L${item.line}: ${item.target}`);
    }
    process.exit(1);
  }
  console.log('✅ README 本地链接全部可解析（0 缺失）');
}
