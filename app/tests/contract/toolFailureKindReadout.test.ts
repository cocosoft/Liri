// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * INV-EC-O2「工具结果失败必须如实归因」—— 可复查读数（2026-12-13）
 *
 * 上位：`.trae/rules/execution-contract.md` §2 EC-4 / `.trae/architecture/invariant-registry.json`。
 * 注册表此前为 `status=partial`，缺的正是一条**可证伪**的读数：取值表里"语义齐全"不等于
 * "每类都有真实生产点"—— 若某类只剩下取值定义、没有任何工具写它，读数必须变红。
 *
 * 三条断言（任一失守即 fail）：
 *  1. `TOOL_FAILURE_KINDS` 覆盖不变量要求的五类语义（`sandbox_denied` 由
 *     `sandbox_write_denied` 承接，**不得**新增同名第二套取值造成双轨）；
 *  2. 五类在 `packages/**` 与 `app/src` 的 `*.ts` 里**各自至少一个**真实注入点
 *     （`failureKind: '<kind>'` 赋值位；`aborted` 允许 `TOOL_FAILURE_KIND_ABORTED`）。
 *     注释与字符串经 `scripts/lib/jsMask.ts` 屏蔽（CS01 复用），只认赋值位 ——
 *     `failureKind === 'aborted'` 这类比较不算注入点；
 *  3. 失败判定点 `resolveToolFailureText()`：`success:false` 且无 `error` 时**必须**
 *     产出非空文案（失败不得标成功），且 `aborted` 不被失败文案覆盖。
 *
 * 扫描面单一事实源：`scripts/lib/sourceRoots.ts`（`app/src` + `packages/*\/src`）。
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import {
  TOOL_FAILURE_KINDS,
  type ToolFailureKind,
} from '../../../packages/infra/src/utils/toolContract/ToolResult';
import { maskJs } from '../../../scripts/lib/jsMask';
import { resolveSourceRoots } from '../../../scripts/lib/sourceRoots';
import { resolveToolFailureText } from '../../src/chat/services/toolFailureText';
import { buildExecutedToolResultEntry } from '../../src/chat/toolResultPostProcess';

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..');

/** 不变量语句要求区分的五类语义（`sandbox_denied` 的实际取值名 = `sandbox_write_denied`） */
const REQUIRED_KINDS: readonly ToolFailureKind[] = [
  'not_found',
  'aborted',
  'permission_denied',
  'env_unavailable',
  'sandbox_write_denied',
];

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  'vendor',
  'third_party',
  'tests',
  '__tests__',
  'test',
  '__mocks__',
]);
const SKIP_FILE = /\.(d|test|spec)\.ts$/;

/** `failureKind:` 赋值位（比较运算 / 类型注解不含冒号，天然不命中） */
const KIND_ASSIGNMENT = /\bfailureKind\s*:\s*/g;

/** `aborted` 的条件式写法（工具侧复用该常量，不散落状态字面量） */
const ABORTED_CONST = 'TOOL_FAILURE_KIND_ABORTED';

interface KindSite {
  file: string;
  line: number;
  kind: ToolFailureKind;
}

function collectTsFiles(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name.toLowerCase())) collectTsFiles(full, out);
      continue;
    }
    if (entry.name.endsWith('.ts') && !SKIP_FILE.test(entry.name))
      out.push(full);
  }
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * 从一个文件里取出**赋值位**的分型注入点。
 *
 * 取值只在 `raw` 上读（`maskJs` 把字面量内容替换成空格，但保持长度与引号），
 * 定位只在 `masked` 上做 ⇒ 注释里的 `failureKind: 'x'` 不计入。
 */
function collectKindSites(raw: string, relPath: string): KindSite[] {
  const masked = maskJs(raw);
  const sites: KindSite[] = [];
  KIND_ASSIGNMENT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = KIND_ASSIGNMENT.exec(masked))) {
    const valueStart = match.index + match[0].length;
    if (
      masked.slice(valueStart, valueStart + ABORTED_CONST.length) ===
      ABORTED_CONST
    ) {
      sites.push({
        file: relPath,
        line: lineOf(masked, match.index),
        kind: 'aborted',
      });
      continue;
    }
    const quote = masked[valueStart];
    if (quote !== "'" && quote !== '"' && quote !== '`') continue;
    const valueEnd = raw.indexOf(quote, valueStart + 1);
    if (valueEnd === -1) continue;
    const value = raw.slice(valueStart + 1, valueEnd);
    if (!(TOOL_FAILURE_KINDS as readonly string[]).includes(value)) continue;
    sites.push({
      file: relPath,
      line: lineOf(masked, match.index),
      kind: value as ToolFailureKind,
    });
  }
  return sites;
}

interface ScanReading {
  fileCount: number;
  sites: KindSite[];
}

let cached: ScanReading | null = null;

function scanProduction(): ScanReading {
  if (cached) return cached;
  const files: string[] = [];
  for (const root of resolveSourceRoots(REPO_ROOT)) {
    collectTsFiles(root.path, files);
  }
  const sites: KindSite[] = [];
  for (const file of files) {
    const relPath = relative(REPO_ROOT, file).replace(/\\/g, '/');
    sites.push(...collectKindSites(readFileSync(file, 'utf8'), relPath));
  }
  cached = { fileCount: files.length, sites };
  return cached;
}

describe('取值表覆盖不变量要求的五类语义', () => {
  it('TOOL_FAILURE_KINDS 含 not_found / aborted / permission_denied / env_unavailable / sandbox_write_denied', () => {
    const missing = REQUIRED_KINDS.filter(
      (kind) => !(TOOL_FAILURE_KINDS as readonly string[]).includes(kind)
    );
    expect(missing).toEqual([]);
  });

  it('不变量语句里的 sandbox_denied 由 sandbox_write_denied 承接，不新增同名第二套取值', () => {
    expect(TOOL_FAILURE_KINDS as readonly string[]).not.toContain(
      'sandbox_denied'
    );
  });
});

describe('五类语义各自至少一个真实注入点（packages/** + app/src）', () => {
  const reading = scanProduction();

  it('扫描面有效（源码根非空、且解析到注入点）', () => {
    expect(reading.fileCount).toBeGreaterThan(0);
    expect(reading.sites.length).toBeGreaterThan(0);
  });

  for (const kind of REQUIRED_KINDS) {
    it(`${kind}：至少一处 failureKind 赋值`, () => {
      const hits = reading.sites.filter((site) => site.kind === kind);
      // 归零 ⇒ 该类只剩取值定义、无生产者 ⇒ 该条不变量不再成立（读数必须变红）
      expect(hits.length).toBeGreaterThan(0);
    });
  }

  it('读数判据可证伪：赋值位计入、比较与注释不计入', () => {
    expect(
      collectKindSites("const r = { failureKind: 'not_found' };", 's.ts')
    ).toHaveLength(1);
    expect(
      collectKindSites("if (entry.failureKind === 'aborted') {}", 's.ts')
    ).toHaveLength(0);
    expect(
      collectKindSites("// 曾写作 failureKind: 'not_found'\n", 's.ts')
    ).toHaveLength(0);
    expect(
      collectKindSites(
        'const r = { failureKind: TOOL_FAILURE_KIND_ABORTED };',
        's.ts'
      )
    ).toHaveLength(1);
  });
});

describe('失败不得标成功（判定点：resolveToolFailureText）', () => {
  it('success:false 且无 error ⇒ 取 output 作为失败文案', () => {
    expect(
      resolveToolFailureText('plan', {
        success: false,
        output: 'Plan not found: plan_1',
      })
    ).toBe('Plan not found: plan_1');
  });

  it('success:false 且三处皆空 ⇒ 仍是非空文案（留空即等于把失败当成功）', () => {
    const text = resolveToolFailureText('channel', { success: false });
    expect(text).not.toBeUndefined();
    expect((text ?? '').trim().length).toBeGreaterThan(0);
  });

  it('aborted 不被失败文案覆盖（状态仍为 aborted）', () => {
    const error = resolveToolFailureText('bash', { success: false });
    const entry = buildExecutedToolResultEntry(
      { id: 'call_1', name: 'bash' },
      { error, failureKind: 'aborted' }
    );
    expect(entry.status).toBe('aborted');
    expect(entry.failureKind).toBe('aborted');
  });
});
