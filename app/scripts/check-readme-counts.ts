#!/usr/bin/env bun
/**
 * README 数字校验器（T6/6.4，2026-12-14；2026-12-20 起支持中英双语 README）
 *
 * 只校验 **packages 这一处**（方案 §8.1 口径 M-B：被 `@modules/*` 别名指向的包），三件事同时成立才算通过：
 *  ① README 存在「已物理拆包的模块（共 N 个…）」/ "Physically split modules (N total…)" 表述；
 *  ② 该 N 等于 `countPackages('M-B')`（`scripts/lib/packageCounts.ts` 唯一口径）；
 *  ③ 紧随其后的清单里出现的**唯一包名**数量也等于 N（防止"数字改了、清单没改"）。
 * 中英双语 README.md / README.zh-CN.md 两份都必须通过。
 * 另外顺带校验 `STATUS.md` 的机器可读区块（`<!-- PKG-COUNT-MB:N -->`）与口径一致。
 *
 * 用法：`bun run app/scripts/check-readme-counts.ts`（CI：`.github/workflows/doc-gate.yml`）
 * 退出码：0 通过 / 1 不一致（不静默放过，AR-3）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  countPackages,
  listAliasedPackages,
} from '../../scripts/lib/packageCounts';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const STATUS = join(REPO_ROOT, 'STATUS.md');

/** 每个 README 语言的「packages 物理拆包计数」树形块首行格式 */
const README_SPECS: ReadonlyArray<{ file: string; headerRe: RegExp }> = [
  {
    file: 'README.md',
    headerRe: /^.*packages\/\s+#\s*Physically split modules \((\d+) total.*$/m,
  },
  {
    file: 'README.zh-CN.md',
    headerRe: /^.*packages\/\s+#\s*已物理拆包的模块（共 (\d+) 个.*$/m,
  },
];
/** 块结束：下一个树形根节点（`├── client/` 等） */
const BLOCK_END_RE = /^[├└]── /;

function fail(message: string): never {
  console.error(`❌ ${message}`);
  process.exit(1);
}

function verifyReadme(
  file: string,
  headerRe: RegExp,
  expected: number,
  packageNames: Set<string>
): number {
  const readmePath = join(REPO_ROOT, file);
  if (!existsSync(readmePath)) fail(`${file} 不存在: ${readmePath}`);
  const readme = readFileSync(readmePath, 'utf-8');
  const headerMatch = readme.match(headerRe);
  if (!headerMatch) {
    fail(
      `${file} 缺少物理拆包模块计数标题（口径见 scripts/lib/packageCounts.ts）`
    );
  }

  const claimed = Number(headerMatch[1]);
  if (!Number.isFinite(claimed) || claimed !== expected) {
    fail(
      `${file} 的模块数口径不一致：写的是 ${headerMatch[1]}，脚本按 M-B 现算为 ${expected}`
    );
  }

  // 清单条目：取标题行之后的树形行，与真实包名做交集后去重计数
  const lines = readme.split('\n');
  const headerIndex = lines.findIndex((line) => headerRe.test(line));
  const listed = new Set<string>();
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (BLOCK_END_RE.test(line)) break;
    for (const token of line.match(/[A-Za-z][\w-]*/g) ?? []) {
      if (packageNames.has(token)) listed.add(token);
    }
  }
  if (listed.size !== expected) {
    const missing = listAliasedPackages().filter((p) => !listed.has(p));
    fail(
      `${file} 清单条目数 ${listed.size} ≠ 模块数 ${expected}` +
        (missing.length > 0 ? `；清单缺少：${missing.join(', ')}` : '')
    );
  }
  return listed.size;
}

function main(): number {
  const expected = countPackages('M-B');
  const packageNames = new Set(
    readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  );

  const listedCounts = README_SPECS.map((spec) =>
    verifyReadme(spec.file, spec.headerRe, expected, packageNames)
  );

  // STATUS.md 机器可读区块（脚本产数；防止有人只改一处）
  if (existsSync(STATUS)) {
    const status = readFileSync(STATUS, 'utf-8');
    const mb = status.match(/^<!-- PKG-COUNT-MB:(\d+) -->$/m);
    if (!mb) {
      fail('STATUS.md 缺少 <!-- PKG-COUNT-MB:N --> 机器可读区块');
    }
    if (Number(mb[1]) !== expected) {
      fail(
        `STATUS.md 的 PKG-COUNT-MB=${mb[1]} 与现算 ${expected} 不一致（请重跑 gen:status）`
      );
    }
  }

  console.log(
    `✅ README 模块口径一致：共 ${expected} 个（M-B），中英文清单条目 ${listedCounts.join('/')} 个，STATUS.md 机器可读区块一致`
  );
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`❌ README 校验失败（不视为通过）: ${String(err)}`);
  process.exit(1);
}
