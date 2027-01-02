/**
 * DC-3（#2961）：同包重复导出类棘轮门禁。
 *
 * 跨包同名（如 app / packages/service / packages/office*）暂视为领域隔离，留待 DC-0 分类；
 * 同一 package 内新增同名 `export class` 必须进入基线（含 owner/reviewBy）才能通过。
 * 生产源码口径：app/src、client/src、packages/*\/src；排除 tests/specs、__tests__、d.ts。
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
  'duplicate-export-classes-baseline.json'
);
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'third_party',
  '__tests__',
]);

interface SourceEntry {
  file: string;
  text: string;
}

interface DuplicateGroup {
  name: string;
  package: string;
  files: string[];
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

function packageOf(rel: string): string {
  if (rel.startsWith('packages/')) return rel.split('/').slice(0, 2).join('/');
  return rel.split('/')[0];
}

/** 纯函数：给定文件内容，找出同一 package 内重复导出的 class（供负向自证） */
function findSamePackageDuplicates(entries: SourceEntry[]): DuplicateGroup[] {
  const byName = new Map<string, Map<string, string[]>>();
  for (const { file, text } of entries) {
    const stripped = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const re =
      /^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(stripped)) !== null) {
      const name = m[1];
      if (!byName.has(name)) byName.set(name, new Map());
      const pkg = packageOf(file);
      const bucket = byName.get(name)!;
      const files = bucket.get(pkg) ?? [];
      files.push(file);
      bucket.set(pkg, files);
    }
  }
  const groups: DuplicateGroup[] = [];
  for (const [name, packages] of byName) {
    for (const [pkg, files] of packages) {
      if (files.length > 1) {
        groups.push({ name, package: pkg, files: [...files].sort() });
      }
    }
  }
  return groups.sort(
    (a, b) => a.name.localeCompare(b.name) || a.package.localeCompare(b.package)
  );
}

function baselineKey(entry: { name: string; files: string[] }): string {
  return `${entry.name}\u0000${[...entry.files].sort().join('\u0000')}`;
}

function loadEntries(): Array<{ name: string; files: string[] }> {
  const raw = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as {
    version?: number;
    owner?: string;
    reviewBy?: string;
    entries?: Array<{
      name?: unknown;
      files?: unknown;
      owner?: unknown;
      reason?: unknown;
      reviewBy?: unknown;
    }>;
  };
  expect(raw.version).toBe(1);
  expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  expect(entries.length).toBeGreaterThan(0);
  return entries.map((e) => {
    expect(typeof e.name).toBe('string');
    expect(Array.isArray(e.files) && e.files.length === 2).toBe(true);
    expect(
      typeof e.owner === 'string' && e.owner.trim().length > 0,
      `${String(e.name)} 缺少逐项 owner`
    ).toBe(true);
    expect(
      typeof e.reason === 'string' && e.reason.trim().length > 0,
      `${String(e.name)} 缺少逐项 reason`
    ).toBe(true);
    expect(
      typeof e.reviewBy === 'string' ? e.reviewBy : '',
      `${String(e.name)} 缺少逐项 reviewBy`
    ).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    return {
      name: e.name as string,
      files: (e.files as string[]).sort(),
    };
  });
}

function scanRepoEntries(): SourceEntry[] {
  const roots = [
    ...resolveSourceRootPaths(REPO_ROOT),
    join(REPO_ROOT, 'client', 'src'),
  ].filter((p) => existsSync(p));
  return roots.flatMap((root) =>
    collectSourceFiles(root).map((abs) => {
      const rel = relative(REPO_ROOT, abs).replace(/\\/g, '/');
      return { file: rel, text: readFileSync(abs, 'utf-8') };
    })
  );
}

describe('DC-3 同包重复导出类棘轮（#2961）', () => {
  it('真实仓库：无基线外的新增同包重复导出类', () => {
    const entries = scanRepoEntries();
    expect(entries.length).toBeGreaterThan(1000);
    const current = findSamePackageDuplicates(entries);
    const allowed = new Set(loadEntries().map(baselineKey));
    const violations = current.filter((g) => !allowed.has(baselineKey(g)));
    expect(violations).toEqual([]);
  });

  it('门禁自证：同包同名 ⇒ 报重复；跨包同名 ⇒ 不报', () => {
    const samePkg = findSamePackageDuplicates([
      { file: 'app/src/a.ts', text: 'export class Dup {}' },
      { file: 'app/src/b.ts', text: 'export abstract class Dup {}' },
    ]);
    expect(samePkg).toHaveLength(1);
    expect(samePkg[0]!.name).toBe('Dup');

    const crossPkg = findSamePackageDuplicates([
      { file: 'packages/a/src/x.ts', text: 'export class Dup {}' },
      { file: 'packages/b/src/y.ts', text: 'export class Dup {}' },
    ]);
    expect(crossPkg).toEqual([]);
  });
});
