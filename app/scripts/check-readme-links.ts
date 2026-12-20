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
 *  - 目标去掉 `#fragment` / `?query` 后按 README 所在目录解析，必须存在（文件或目录）；
 *  - 2026-12-20 起同时校验中英双语 README 的结构一致性（标题层级序列、表格行数、
 *    代码块语言序列、本地链接目标集合；语言切换链接除外），防只改一份造成文档漂移。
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

export interface ReadmeStructure {
  headingLevels: number[];
  tableRows: number;
  fenceLangs: string[];
  localLinks: string[];
}

/** 提取与语言无关的结构指纹，用于中英文 README 内容一致性比对。 */
export function readmeStructure(markdown: string): ReadmeStructure {
  const headingLevels: number[] = [];
  const fenceLangs: string[] = [];
  const localLinks: string[] = [];
  let tableRows = 0;
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (inFence) fenceLangs.push(line.trim().slice(3).trim());
      continue;
    }
    if (inFence) continue;
    const heading = line.match(/^(#{1,6})\s/);
    if (heading) headingLevels.push(heading[1]!.length);
    if (/^\|/.test(line.trim())) tableRows++;
    for (const match of line.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      const raw = match[1]!.trim();
      if (!raw || /^(https?:|mailto:|tel:|#|\/\/)/i.test(raw)) continue;
      const target = raw.split(/\s+/)[0]!.replace(/^<|>$/g, '');
      const clean = target.split('#')[0]!.split('?')[0]!;
      if (!clean) continue;
      // 语言切换链接天然只出现在各自文件，不参与结构比对
      if (clean === 'README.md' || clean === 'README.zh-CN.md') continue;
      localLinks.push(clean.replace(/\\/g, '/'));
    }
  }
  localLinks.sort();
  return { headingLevels, tableRows, fenceLangs, localLinks };
}

/** 比较两份 README 的结构指纹，返回差异描述（空数组 = 一致）。 */
export function compareReadmeStructures(
  en: ReadmeStructure,
  zh: ReadmeStructure
): string[] {
  const differences: string[] = [];
  const check = (label: string, a: unknown, b: unknown): void => {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      differences.push(
        `${label}：README.md=${JSON.stringify(a)} / README.zh-CN.md=${JSON.stringify(b)}`
      );
    }
  };
  check('标题层级序列', en.headingLevels, zh.headingLevels);
  check('表格行数', en.tableRows, zh.tableRows);
  check('代码块语言序列', en.fenceLangs, zh.fenceLangs);
  check('本地链接目标集合', en.localLinks, zh.localLinks);
  return differences;
}

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const README_FILES = ['README.md', 'README.zh-CN.md'] as const;

if (import.meta.main) {
  let brokenTotal = 0;
  const contents: Record<string, string> = {};
  for (const file of README_FILES) {
    const readmePath = join(REPO_ROOT, file);
    if (!existsSync(readmePath)) {
      console.error(`❌ ${file} 不存在: ${readmePath}`);
      process.exit(1);
    }
    const content = readFileSync(readmePath, 'utf-8');
    contents[file] = content;
    const broken = findBrokenLocalLinks(content, dirname(readmePath));
    if (broken.length > 0) {
      brokenTotal += broken.length;
      console.error(`❌ ${file} 存在 ${broken.length} 处本地断链：`);
      for (const item of broken) {
        console.error(`  - L${item.line}: ${item.target}`);
      }
    }
  }
  const parityDiffs = compareReadmeStructures(
    readmeStructure(contents['README.md']!),
    readmeStructure(contents['README.zh-CN.md']!)
  );
  if (parityDiffs.length > 0) {
    console.error('❌ 中英文 README 结构不一致（请同步两份文件）：');
    for (const diff of parityDiffs) console.error(`  - ${diff}`);
    process.exit(1);
  }
  if (brokenTotal > 0) process.exit(1);
  console.log('✅ README 本地链接全部可解析（中英文 0 缺失），中英文结构一致');
}
