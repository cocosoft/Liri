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
});
