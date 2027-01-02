/**
 * DT-4（#2956）运行时 legacy 符号棘轮。
 *
 * 生产 TS/TSX（app/src、client/src、packages/*\/src，排除测试、__tests__、.d.ts）中，
 * 已登记的旧运行时兼容符号按文件计数冻结在
 * `.trae/architecture/dual-track-runtime-baseline.json`：
 * - 新文件使用；或既有文件出现次数增加 ⇒ 失败；
 * - 已删除符号（bridgeLegacyChannels / LegacyChannel）基线为空，再次出现即失败；
 * - 这是原始文本计数（含注释/字符串），因为 legacy 导入路径与 CLI flag 本身是字符串。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { resolveSourceRootPaths } from '../../../scripts/lib/sourceRoots';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const BASELINE_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'dual-track-runtime-baseline.json'
);
const PATTERNS = [
  'httpLegacy',
  'legacyMessageImporter',
  'importLegacyMessages',
  'shouldFallbackToLegacy',
  'legacyFilePath',
  'executeLegacy',
  'bridgeLegacyChannels',
  'LegacyChannel',
  '--legacy-repl',
] as const;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'third_party',
  '__tests__',
]);

type PatternCounts = Record<string, Record<string, number>>;
interface Baseline {
  version: number;
  owner: string;
  reviewBy: string;
  reason: string;
  patterns: PatternCounts;
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, out);
      continue;
    }
    if (
      !/\.(ts|tsx)$/.test(name) ||
      name.endsWith('.d.ts') ||
      /\.(test|spec)\.(ts|tsx)$/.test(name)
    ) {
      continue;
    }
    out.push(full);
  }
  return out;
}

function scanRepoFiles(): Array<{ file: string; text: string }> {
  const roots = [
    ...resolveSourceRootPaths(REPO_ROOT),
    join(REPO_ROOT, 'client', 'src'),
  ].filter((p) => existsSync(p));
  return roots.flatMap((root) =>
    collectSourceFiles(root).map((abs) => ({
      file: relative(REPO_ROOT, abs).replace(/\\/g, '/'),
      text: readFileSync(abs, 'utf-8'),
    }))
  );
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

function scanEntries(
  entries: Array<{ file: string; text: string }>
): PatternCounts {
  const result: PatternCounts = {};
  for (const pattern of PATTERNS) result[pattern] = {};
  for (const { file, text } of entries) {
    for (const pattern of PATTERNS) {
      const count = countOccurrences(text, pattern);
      if (count > 0) result[pattern][file] = count;
    }
  }
  return result;
}

function loadBaseline(): Baseline {
  const raw = JSON.parse(
    readFileSync(BASELINE_PATH, 'utf-8')
  ) as Partial<Baseline>;
  expect(raw.version).toBe(1);
  expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(raw.reason?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.patterns).toBeDefined();
  return raw as Baseline;
}

/** 纯函数（供负向自证）：返回相对基线新增文件或计数增加的违规 */
function findViolations(
  actual: PatternCounts,
  baseline: PatternCounts
): string[] {
  const violations: string[] = [];
  for (const pattern of PATTERNS) {
    const allowed = baseline[pattern] ?? {};
    const current = actual[pattern] ?? {};
    for (const [file, count] of Object.entries(current)) {
      const max = allowed[file] ?? 0;
      if (count > max)
        violations.push(`${pattern}: ${file} (${count} > ${max})`);
    }
  }
  return violations.sort();
}

describe('DT-4 运行时 legacy 符号棘轮（#2956）', () => {
  it('真实仓库：无基线外的新增 legacy 符号使用或计数增加', () => {
    const entries = scanRepoFiles();
    expect(entries.length).toBeGreaterThan(1000);
    const baseline = loadBaseline();
    expect(Object.keys(baseline.patterns).sort()).toEqual([...PATTERNS].sort());
    expect(findViolations(scanEntries(entries), baseline.patterns)).toEqual([]);
  });

  it('已删除的旧通道桥接符号保持零基线', () => {
    const baseline = loadBaseline();
    expect(baseline.patterns['bridgeLegacyChannels']).toEqual({});
    expect(baseline.patterns['LegacyChannel']).toEqual({});
  });

  it('门禁自证：同文件同计数通过；增密/新文件/零基线符号均失败', () => {
    const baseline: PatternCounts = {
      httpLegacy: { 'app/src/a.ts': 1 },
      bridgeLegacyChannels: {},
    };
    const entries = (file: string, text: string) => [{ file, text }];
    expect(
      findViolations(
        scanEntries(entries('app/src/a.ts', 'httpLegacy')),
        baseline
      )
    ).toEqual([]);
    expect(
      findViolations(
        scanEntries(entries('app/src/a.ts', 'httpLegacy httpLegacy')),
        baseline
      )
    ).toHaveLength(1);
    expect(
      findViolations(
        scanEntries(entries('app/src/b.ts', 'httpLegacy')),
        baseline
      )
    ).toHaveLength(1);
    expect(
      findViolations(
        scanEntries(entries('app/src/c.ts', 'bridgeLegacyChannels')),
        baseline
      )
    ).toHaveLength(2); // bridgeLegacyChannels 同时命中零基线的 LegacyChannel 子串
  });
});
