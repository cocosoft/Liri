/**
 * #2955 基线/例外治理登记门禁：
 * `.trae/architecture` 下所有 baseline/allowlist/exceptions JSON 及
 * `scripts/layer-exceptions.json` / `scripts/state-machine-allowlist.json`
 * 必须在 baseline-governance-registry.json 登记 owner / reviewBy / reason，
 * 且 reviewBy 不得过期。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const REGISTRY_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'baseline-governance-registry.json'
);

interface RegistryEntry {
  owner: string;
  reviewBy: string;
  reason: string;
  maxWeight?: number;
}

const METADATA_KEYS = new Set([
  'version',
  'schemaVersion',
  'reason',
  'owner',
  'reviewBy',
  'expiresAt',
  'expiresOn',
  'deprecatedAt',
  'generatedAt',
  'recordedAt',
  'capturedAt',
  'updatedAt',
  'lastUpdated',
  'note',
  'description',
  'baselineCommit',
  'upstream',
]);

/** 基线内容规模（叶子条目数；忽略顶层元数据字段），用于「只减不增」棘轮。 */
function entryWeight(value: unknown, top = true): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'object') {
    if (Array.isArray(value)) {
      return value.reduce((sum, item) => sum + entryWeight(item, false), 0);
    }
    let sum = 0;
    for (const [key, child] of Object.entries(
      value as Record<string, unknown>
    )) {
      if (top && METADATA_KEYS.has(key)) continue;
      sum += entryWeight(child, false);
    }
    return sum;
  }
  return 1;
}

function collectBaselineFiles(): string[] {
  const files: string[] = [];
  const archDir = join(REPO_ROOT, '.trae', 'architecture');
  for (const name of readdirSync(archDir)) {
    if (!name.endsWith('.json')) continue;
    if (!/(baseline|allowlist|exceptions)\.json$/.test(name)) continue;
    files.push(`.trae/architecture/${name}`);
  }
  for (const extra of [
    'scripts/layer-exceptions.json',
    'scripts/state-machine-allowlist.json',
  ]) {
    if (existsSync(join(REPO_ROOT, extra))) files.push(extra);
  }
  return files.sort();
}

function findGovernanceViolations(
  files: readonly string[],
  entries: Readonly<Record<string, RegistryEntry>>,
  today: string
): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const entry = entries[file];
    if (!entry) {
      violations.push(`${file} 未在 baseline-governance-registry.json 登记`);
      continue;
    }
    if (!entry.owner?.trim()) violations.push(`${file} 缺少 owner`);
    if (!entry.reason?.trim()) violations.push(`${file} 缺少 reason`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.reviewBy ?? '')) {
      violations.push(`${file} reviewBy 非法：${String(entry.reviewBy)}`);
    } else if (entry.reviewBy < today) {
      violations.push(
        `${file} 基线/例外已过复核期（reviewBy=${entry.reviewBy} < ${today}）`
      );
    }
  }
  return violations;
}

function findBaselineExpansionViolations(
  files: readonly string[],
  entries: Readonly<Record<string, RegistryEntry>>
): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const entry = entries[file];
    if (!entry) continue;
    if (typeof entry.maxWeight !== 'number' || entry.maxWeight < 0) {
      violations.push(`${file} 缺少 maxWeight（基线只减不增上限）`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(REPO_ROOT, file), 'utf-8'));
    } catch {
      violations.push(`${file} 无法解析 JSON，不能核对基线规模`);
      continue;
    }
    const current = entryWeight(parsed);
    if (current > entry.maxWeight) {
      violations.push(
        `${file} 基线规模 ${current} 超过登记上限 ${entry.maxWeight}（只减不增；扩容须显式更新登记并说明理由）`
      );
    }
  }
  return violations;
}

function loadRegistry(): Record<string, RegistryEntry> {
  const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as {
    version?: number;
    owner?: string;
    reviewBy?: string;
    entries?: unknown;
  };
  expect(raw.version).toBe(1);
  expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(raw.entries && typeof raw.entries === 'object').toBe(true);
  return raw.entries as Record<string, RegistryEntry>;
}

describe('基线/例外 owner/到期治理（#2955）', () => {
  it('真实仓库：所有 baseline/allowlist/exceptions 已登记 owner/reviewBy/reason 且未过期', () => {
    const files = collectBaselineFiles();
    expect(files.length).toBeGreaterThan(40);
    const entries = loadRegistry();
    const registered = Object.keys(entries);
    expect(registered.length).toBeGreaterThan(40);
    const violations = findGovernanceViolations(
      files,
      entries,
      new Date().toISOString().slice(0, 10)
    );
    expect(violations).toEqual([]);
    expect(findBaselineExpansionViolations(files, entries)).toEqual([]);
    // 登记表不得引用不存在或未纳入扫描的陈旧文件。
    const stale = registered.filter(
      (file) => !files.includes(file) || !existsSync(join(REPO_ROOT, file))
    );
    expect(stale).toEqual([]);
    expect(relative(REPO_ROOT, REGISTRY_PATH).replace(/\\/g, '/')).toBe(
      '.trae/architecture/baseline-governance-registry.json'
    );
  });

  it('门禁负向自证：未登记/缺 owner/复核过期均报违规', () => {
    const files = ['a-baseline.json', 'b-allowlist.json', 'c-exceptions.json'];
    const violations = findGovernanceViolations(
      files,
      {
        'b-allowlist.json': {
          owner: '',
          reviewBy: '2099-01-01',
          reason: 'x',
        },
        'c-exceptions.json': {
          owner: 'x',
          reviewBy: '2000-01-01',
          reason: 'x',
        },
      },
      '2027-01-02'
    );
    expect(violations.some((v) => v.includes('a-baseline.json 未在'))).toBe(
      true
    );
    expect(
      violations.some((v) => v.includes('b-allowlist.json 缺少 owner'))
    ).toBe(true);
    expect(
      violations.some(
        (v) => v.includes('c-exceptions.json') && v.includes('已过复核期')
      )
    ).toBe(true);
  });

  it('门禁负向自证：基线规模超过登记上限（刷新 baseline 扩容）即失败', () => {
    const registry = loadRegistry();
    const files = collectBaselineFiles();
    const target = files[0]!;
    const base = registry[target]!;
    const violations = findBaselineExpansionViolations(
      [target],
      {
        [target]: { ...base, maxWeight: 0 },
      }
    );
    expect(
      violations.some((v) => v.includes('超过登记上限') && v.includes(target))
    ).toBe(true);
    // 合成 JSON：上限按真实快照，不限 fake 文件
    const weight = entryWeight({ entries: ['a', 'b', 'c'] });
    expect(weight).toBe(3);
    expect(weight > 2).toBe(true);
  });
});
