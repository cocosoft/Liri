#!/usr/bin/env bun
/**
 * contract:golden —— L3 契约回归门禁（S5）
 *
 * 上位方案：`dev_docs/20261130/长链路执行治理体系-方案.md` §4（四标本 / 六读数）/ §5（门禁准入四问）。
 *
 * 做什么：
 *  1. 读 `.trae/fixtures/golden/<标本>/events.jsonl`（脱敏骨架），计算六读数；
 *  2. 与 `.trae/architecture/golden-readings-baseline.json` 逐项比对**棘轮**（只许变好）；
 *  3. 额外强制两条**契约断言**（基线也不得豁免）：
 *       · `args` 空对象率 = 0（INV-EC-O1）；
 *       · `aborted` 轮的中断归因率 = 100%（INV-EC-C1/C2 的结构证据）。
 *
 * 不做什么：不验证模型答得好不好（那是 eval 的事）。
 *
 * 用法：
 *   bun run contract:golden                     # CI / 本地：fixtures + 基线棘轮
 *   bun run contract:golden --update-baseline   # 重新采样基线（须附证据、人工复核）
 *   bun run contract:golden --real              # 发版前：跑真实会话，只打印读数
 *   bun run contract:golden --real --compare    # 真实会话也做棘轮比对（会话仍在增长时会漂移）
 *
 * 退出码：0 = 通过；1 = 退化 / 契约断言失败 / 输入缺失（不得静默降级，AR-3）。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  READING_DIRECTIONS,
  READING_LABELS,
  READING_ORDER,
  compareReadings,
  computeReadings,
  goldenContractProblems,
  normalizeEvents,
  type Fraction,
  type GoldenEvent,
  type RawEvent,
  type ReadingKey,
  type SpecimenReadings,
} from './lib/goldenReadings';
import { GOLDEN_SPECIMENS } from './lib/goldenSpecimens';

const REPO_ROOT = resolve(import.meta.dir, '..');
const FIXTURES_ROOT = join(REPO_ROOT, '.trae', 'fixtures', 'golden');
const BASELINE_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'golden-readings-baseline.json'
);

const UPDATE_BASELINE = process.argv.includes('--update-baseline');
const REAL = process.argv.includes('--real');
const COMPARE_REAL = process.argv.includes('--compare');
const HELP = process.argv.includes('--help') || process.argv.includes('-h');

interface BaselineFile {
  $comment: string;
  version: number;
  updatedAt: string;
  direction: Record<ReadingKey, 'lower' | 'higher'>;
  specimens: Record<string, SpecimenReadings>;
}

function fail(message: string): never {
  console.error(`❌ [contract:golden] ${message}`);
  process.exit(1);
}

function fractionText(f: Fraction): string {
  if (f.total === 0) return 'N/A';
  return `${f.count}/${f.total}（${((f.count / f.total) * 100).toFixed(2)}%）`;
}

function cell(key: ReadingKey, readings: SpecimenReadings): string {
  const value = readings[key];
  return typeof value === 'number' ? String(value) : fractionText(value);
}

function printTable(
  rows: ReadonlyArray<{ specimen: string; readings: SpecimenReadings }>
): void {
  const header = ['标本', ...READING_ORDER.map((k) => READING_LABELS[k])];
  console.log(`| ${header.join(' | ')} |`);
  console.log(`|${header.map(() => '---').join('|')}|`);
  for (const row of rows) {
    console.log(
      `| ${row.specimen} | ${READING_ORDER.map((k) => cell(k, row.readings)).join(' | ')} |`
    );
  }
}

function findSessionDir(
  sessionsRoot: string,
  sessionId: string
): string | null {
  if (!existsSync(sessionsRoot)) return null;
  for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(sessionsRoot, entry.name, sessionId);
    if (existsSync(join(candidate, 'events.jsonl'))) return candidate;
  }
  const direct = join(sessionsRoot, sessionId);
  return existsSync(join(direct, 'events.jsonl')) ? direct : null;
}

function readRawEvents(path: string): RawEvent[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line, i) => {
      try {
        return JSON.parse(line) as RawEvent;
      } catch (err) {
        throw new Error(`${path} 第 ${i + 1} 行无法解析: ${String(err)}`);
      }
    });
}

function loadFixtures(): Array<{
  specimen: string;
  readings: SpecimenReadings;
}> {
  if (!existsSync(FIXTURES_ROOT)) {
    fail(
      `fixtures 目录不存在: ${FIXTURES_ROOT}（先跑 scripts/extract-golden-fixtures.ts）`
    );
  }
  const known = new Set(GOLDEN_SPECIMENS.map((s) => s.name));
  const dirs = readdirSync(FIXTURES_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  const unknown = dirs.filter((d) => !known.has(d));
  if (unknown.length > 0) {
    fail(
      `fixtures 含未登记标本：${unknown.join(', ')}（同步 scripts/lib/goldenSpecimens.ts）`
    );
  }

  const rows: Array<{ specimen: string; readings: SpecimenReadings }> = [];
  for (const spec of GOLDEN_SPECIMENS) {
    const dir = join(FIXTURES_ROOT, spec.name);
    const metaPath = join(dir, 'meta.json');
    const eventsPath = join(dir, 'events.jsonl');
    if (!existsSync(metaPath) || !existsSync(eventsPath)) {
      fail(`fixture 不完整: ${spec.name}（缺 meta.json 或 events.jsonl）`);
    }
    let meta: { specimen?: unknown; eventCount?: unknown };
    let events: GoldenEvent[];
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        specimen?: unknown;
        eventCount?: unknown;
      };
      events = readFileSync(eventsPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as GoldenEvent);
    } catch (err) {
      fail(`${spec.name}: fixture 解析失败（${String(err)}）`);
    }
    if (meta.specimen !== spec.name) {
      fail(`${spec.name}: meta.specimen 不匹配（${String(meta.specimen)}）`);
    }
    if (
      typeof meta.eventCount === 'number' &&
      meta.eventCount !== events.length
    ) {
      fail(
        `${spec.name}: meta.eventCount=${meta.eventCount} 与 events.jsonl 行数 ${events.length} 不一致`
      );
    }
    rows.push({
      specimen: spec.name,
      readings: computeReadings(events),
    });
  }
  return rows;
}

function loadReal(): Array<{ specimen: string; readings: SpecimenReadings }> {
  const rootArg = process.argv.find((a) => a.startsWith('--sessions-root='));
  const sessionsRoot = resolve(
    rootArg
      ? rootArg.slice('--sessions-root='.length)
      : join(homedir(), '.pyapp', 'data', 'sessions')
  );
  const rows: Array<{ specimen: string; readings: SpecimenReadings }> = [];
  for (const spec of GOLDEN_SPECIMENS) {
    const dir = findSessionDir(sessionsRoot, spec.sessionId);
    if (!dir) fail(`找不到真实会话 ${spec.sessionId}（根 ${sessionsRoot}）`);
    const eventsPath = join(dir as string, 'events.jsonl');
    rows.push({
      specimen: spec.name,
      readings: computeReadings(normalizeEvents(readRawEvents(eventsPath))),
    });
  }
  return rows;
}

function readBaseline(): BaselineFile {
  if (!existsSync(BASELINE_PATH)) {
    fail(
      `基线不存在: ${BASELINE_PATH}（运行 bun run contract:golden --update-baseline 生成）`
    );
  }
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as BaselineFile;
  } catch (err) {
    fail(`基线 JSON 解析失败: ${String(err)}`);
  }
}

function writeBaseline(
  rows: ReadonlyArray<{ specimen: string; readings: SpecimenReadings }>
): void {
  const specimens: Record<string, SpecimenReadings> = {};
  for (const spec of GOLDEN_SPECIMENS) {
    const row = rows.find((r) => r.specimen === spec.name);
    if (!row) fail(`缺标本读数，拒绝写基线: ${spec.name}`);
    specimens[spec.name] = row.readings;
  }
  const baseline: BaselineFile = {
    $comment:
      'L3 golden 回归基线（S5）。读数定义见 scripts/lib/goldenReadings.ts；方向：拦截率/空参率/审批轮数只许降，applied 率/归因率/一致率只许升。更新须附证据并人工复核。',
    version: 1,
    updatedAt: '2026-12-01',
    direction: READING_DIRECTIONS,
    specimens,
  };
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify(baseline, null, 2)}\n`,
    'utf8'
  );
  console.log(`✅ 基线已更新: ${BASELINE_PATH}`);
}

// ─── main ───────────────────────────────────────────────────────────────────

if (HELP) {
  console.log(
    [
      'contract:golden —— L3 契约回归（六读数 + 基线棘轮）',
      '  （无参数）             fixtures 回放 + 基线比对',
      '  --update-baseline     重新采样基线',
      '  --real                跑真实会话（发版前），只打印读数',
      '  --real --compare      真实会话也做基线比对',
      '  --sessions-root=<dir> 指定会话根（默认 <home>/.pyapp/data/sessions）',
    ].join('\n')
  );
  process.exit(0);
}

const rows = REAL ? loadReal() : loadFixtures();

console.log(
  `=== contract:golden（${REAL ? '真实会话' : 'fixtures 回放'} · 六读数） ===`
);
printTable(rows);

let failed = false;

for (const row of rows) {
  const problems = goldenContractProblems(row.specimen, row.readings);
  if (problems.length > 0) {
    failed = true;
    for (const p of problems) console.error(`❌ 契约断言失败 → ${p}`);
  }
}

if (UPDATE_BASELINE) {
  if (REAL)
    fail('--update-baseline 只接受 fixtures 读数（真实会话会持续增长）');
  if (failed) fail('存在契约断言失败，拒绝把违规读数写进基线');
  writeBaseline(rows);
} else if (!REAL || COMPARE_REAL) {
  const baseline = readBaseline();
  const regressions = rows.flatMap((row) => {
    const base = baseline.specimens[row.specimen];
    if (!base) {
      fail(`基线缺标本 ${row.specimen}（运行 --update-baseline）`);
    }
    return compareReadings(row.specimen, row.readings, base);
  });
  if (regressions.length > 0) {
    failed = true;
    console.error('❌ 读数相对基线退化（棘轮只许变好）:');
    for (const r of regressions) {
      console.error(
        `   - ${r.specimen} · ${READING_LABELS[r.key]}: ${r.baseline} → ${r.current}（方向 ${READING_DIRECTIONS[r.key]}）`
      );
    }
  } else {
    console.log('✅ 六读数未相对基线退化');
  }
}

if (failed) process.exit(1);
