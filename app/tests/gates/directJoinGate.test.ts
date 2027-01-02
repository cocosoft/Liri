/**
 * PATH-5（#2946）direct join 棘轮。
 *
 * 生产 TS/TSX（app/src、client/src、packages/*\/src）中
 * `join(resolve<根/目录>(...))` 按文件计数冻结在
 * `.trae/architecture/direct-join-baseline.json`：
 * - 新文件出现或既有文件计数增加 => 失败；
 * - 减少允许，随 PATH-2 迁移后下调基线；
 * - `packages/infra/src/environment/paths.ts` 自身实现不计入。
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
  'direct-join-baseline.json'
);
const PATHS_FILE = 'packages/infra/src/environment/paths.ts';
const DIRECT_JOIN =
  /\bjoin\s*\(\s*resolve(?:PyappHome|BuiltinPyappHome|DataDir|ProjectRoot|UserConfigPath|UserSettingsPath|SessionsDir|LogsDir|CacheDir|MemoryDir|UserMemoryDir|OutputDir|TempDir|DownloadsDir|AttachmentsDir|SecurityDir|OAuthDir|PermissionsDir|ArtifactsDir|SnapshotsDir|KnowledgeDir|Skills?Dir|Plugins?Dir|WorkspaceDataRoot)\s*\(/g;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'third_party',
  '__tests__',
]);

interface Baseline {
  version: number;
  owner: string;
  reviewBy: string;
  reason: string;
  files: Record<string, number>;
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
  return roots
    .flatMap((root) =>
      collectSourceFiles(root).map((abs) => ({
        file: relative(REPO_ROOT, abs).replace(/\\/g, '/'),
        text: readFileSync(abs, 'utf-8'),
      }))
    )
    .filter((entry) => entry.file !== PATHS_FILE);
}

function scanEntries(
  entries: Array<{ file: string; text: string }>
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const { file, text } of entries) {
    if (!text.includes('join')) continue;
    DIRECT_JOIN.lastIndex = 0;
    let count = 0;
    while (DIRECT_JOIN.exec(text)) count++;
    if (count > 0) result[file] = count;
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
  expect(raw.files && typeof raw.files === 'object').toBe(true);
  for (const [file, count] of Object.entries(raw.files ?? {})) {
    expect(file.length).toBeGreaterThan(0);
    expect(Number.isInteger(count)).toBe(true);
    expect(count).toBeGreaterThan(0);
  }
  return raw as Baseline;
}

/** 纯函数（供负向自证）：返回相对基线新增文件或计数增加的违规 */
function findViolations(
  actual: Record<string, number>,
  baseline: Record<string, number>
): string[] {
  const violations: string[] = [];
  for (const [file, count] of Object.entries(actual)) {
    const max = baseline[file] ?? 0;
    if (count > max) violations.push(`${file} (${count} > ${max})`);
  }
  return violations.sort();
}

describe('PATH-5 direct join 棘轮（#2946）', () => {
  it('真实仓库：无基线外的新增 direct join 或计数增加', () => {
    const entries = scanRepoFiles();
    expect(entries.length).toBeGreaterThan(1000);
    const baseline = loadBaseline();
    expect(baseline.files[PATHS_FILE]).toBeUndefined();
    expect(findViolations(scanEntries(entries), baseline.files)).toEqual([]);
  });

  it('门禁自证：同计数/下降通过；增密/新文件失败', () => {
    const baseline: Record<string, number> = { 'app/src/a.ts': 2 };
    const entries = (text: string, file = 'app/src/a.ts') => [{ file, text }];
    expect(
      findViolations(
        scanEntries(
          entries(
            "join(resolveProjectRoot(), 'a'); join(resolveProjectRoot(), 'b');"
          )
        ),
        baseline
      )
    ).toEqual([]);
    expect(
      findViolations(
        scanEntries(entries("join(resolveProjectRoot(), 'a');")),
        baseline
      )
    ).toEqual([]);
    expect(
      findViolations(
        scanEntries(
          entries(
            "join(resolveProjectRoot(), 'a'); join(resolveProjectRoot(), 'b'); join(resolveProjectRoot(), 'c');"
          )
        ),
        baseline
      )
    ).toHaveLength(1);
    expect(
      findViolations(
        scanEntries(
          entries("join(resolveProjectRoot(), 'a');", 'app/src/b.ts')
        ),
        baseline
      )
    ).toHaveLength(1);
  });
});
