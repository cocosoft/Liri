/**
 * LOG-5（#2944）console 使用棘轮（LOG-0 首批盘点：70 个文件）。
 *
 * 生产源码（app/src、client/src、packages/*\/src，排除测试、__tests__、.d.ts）中的
 * `console.*(` 调用必须在 `.trae/architecture/console-usage-baseline.json` 登记；
 * 新出现 console 调用的文件未登记即失败；注释与字符串字面量不误报。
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
  'console-usage-baseline.json'
);
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'third_party',
  '__tests__',
]);
const CONSOLE_CALL = /\bconsole\s*\.\s*\w+\s*\(/;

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

function stripCommentsAndStrings(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/`(?:\\.|[^`])*`/g, '')
    .replace(/'(?:\\.|[^'])*'/g, '')
    .replace(/"(?:\\.|[^"])*"/g, '');
}

/** 纯函数（供负向自证）：返回存在 console 调用（排除注释/字符串后）的文件 */
function filesWithConsoleCalls(
  inputs: Array<{ file: string; text: string }>
): string[] {
  const hits: string[] = [];
  for (const { file, text } of inputs) {
    if (!text.includes('console')) continue;
    if (CONSOLE_CALL.test(stripCommentsAndStrings(text))) hits.push(file);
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

function loadBaseline(): string[] {
  const raw = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as {
    version?: number;
    owner?: string;
    reviewBy?: string;
    files?: unknown;
  };
  expect(raw.version).toBe(1);
  expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(Array.isArray(raw.files)).toBe(true);
  const files = raw.files as unknown[];
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) expect(typeof f).toBe('string');
  return files as string[];
}

describe('LOG-5 console 使用棘轮（#2944）', () => {
  it('真实仓库：无基线外的新增 console 调用文件', () => {
    const entries = scanRepoFiles();
    expect(entries.length).toBeGreaterThan(1000);
    const actual = filesWithConsoleCalls(entries);
    const allowed = new Set(loadBaseline());
    expect(actual.filter((f) => !allowed.has(f))).toEqual([]);
  });

  it('门禁自证：代码调用被检测；注释/字符串不误报', () => {
    const hits = filesWithConsoleCalls([
      { file: 'app/src/a.ts', text: "console.log('x');" },
      {
        file: 'app/src/b.ts',
        text: "// console.log('x')\n/* console.error('x') */",
      },
      {
        file: 'app/src/c.ts',
        text: "const x = 'console.log(1)';\nconst y = \"console.warn(2)\";",
      },
      { file: 'packages/x/src/d.ts', text: "if (x) { console.warn('y'); }" },
    ]);
    expect(hits).toEqual(['app/src/a.ts', 'packages/x/src/d.ts']);
  });
});
