/**
 * LOG-5（#2944）直接文件写入棘轮（LOG-0 首批盘点：24 文件）。
 *
 * 生产源码（app/src、client/src、packages/*\/src，排除测试、__tests__、.d.ts）中出现
 * `appendFileSync(` / `createWriteStream(` 调用即受控：必须在基线登记并分类为
 * log-audit-sink（待统一 Logger/LogManager）或 data-write（数据持久化豁免）。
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
  'direct-file-write-sinks-baseline.json'
);
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'third_party',
  '__tests__',
]);
const DIRECT_WRITE = /\b(?:appendFileSync|createWriteStream)\s*\(/g;
const CATEGORIES = new Set(['log-audit-sink', 'data-write']);

interface BaselineEntry {
  file: string;
  category: string;
  owner: string;
  reason: string;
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

/** 纯函数（供负向自证）：返回存在直接写入调用的文件 */
function filesWithDirectWrites(
  inputs: Array<{ file: string; text: string }>
): string[] {
  const hits: string[] = [];
  for (const { file, text } of inputs) {
    const stripped = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    DIRECT_WRITE.lastIndex = 0;
    if (DIRECT_WRITE.test(stripped)) hits.push(file);
  }
  return hits.sort();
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

function loadBaseline(): BaselineEntry[] {
  const raw = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as {
    version?: number;
    owner?: string;
    reviewBy?: string;
    entries?: BaselineEntry[];
  };
  expect(raw.version).toBe(1);
  expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  for (const e of entries) {
    expect(typeof e.file).toBe('string');
    expect(CATEGORIES.has(e.category)).toBe(true);
    expect(e.owner?.trim().length ?? 0).toBeGreaterThan(0);
    expect(e.reason?.trim().length ?? 0).toBeGreaterThan(0);
  }
  return entries;
}

describe('LOG-5 直接文件写入棘轮（#2944）', () => {
  it('真实仓库：无基线外的新增直接写入文件', () => {
    const files = scanRepoFiles();
    expect(files.length).toBeGreaterThan(1000);
    const actual = filesWithDirectWrites(files);
    const allowed = new Set(loadBaseline().map((e) => e.file));
    expect(actual.filter((f) => !allowed.has(f))).toEqual([]);
  });

  it('门禁自证：调用被检测；注释/import 不误报', () => {
    const hits = filesWithDirectWrites([
      { file: 'app/src/a.ts', text: "appendFileSync('x', 'y');" },
      { file: 'app/src/b.ts', text: "import { appendFileSync } from 'fs';" },
      { file: 'app/src/c.ts', text: "// appendFileSync('x')\nconst x = 1;" },
      { file: 'packages/x/src/d.ts', text: "createWriteStream('p');" },
    ]);
    expect(hits).toEqual(['app/src/a.ts', 'packages/x/src/d.ts']);
  });
});
