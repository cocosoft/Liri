/**
 * 评测基线体检（T4/E4，2026-12-14）
 *
 * 方案：`.trae/specs/release-readiness-gates-20261213.md` §6.2
 *
 * 回答两个问题：
 *  ① **结论稳不稳**：同一任务跨多份报告的 `pass1` 是否抖动到不可信（`FLAKY`）；
 *  ② **阈值合不合理**：基线里的 `minPass1` 是否高于**观测分布**给出的下界（疑似过严/凭感觉）。
 *
 * 输入：`dev_docs/evals/eval-*.json` 最近 N 份（默认 5，`--recent=<n>` 可调）。
 * 输出：stdout + `dev_docs/evals/audit-{YYYY-MM-DD}.md`。
 *
 * 判据（与方案一致，不做"差不多"的第二套口径）：
 *  - `FLAKY`：跨 run 的 `pass1` 极差 > 0.15 **或** 标准差 > 0.08；
 *  - 阈值可疑：观测均值 `m` 与标准差 `σ` 满足 `m - 2σ < baseline.minPass1`；
 *  - `NEVER_RUN`：基线登记但**从未**在 recent 报告中出现；
 *  - `NO_THRESHOLD`：`minPass1 === 0`（等于无通过门槛，方案 §F4）。
 *
 * 运行：`bun run eval:audit`（根目录）或 `bun run app/scripts/eval-audit.ts`。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '..', '..');
const evalDir = join(repoRoot, 'dev_docs', 'evals');
const baselinePath = join(
  repoRoot,
  'packages',
  'evals',
  'src',
  'evals',
  'baseline.json'
);

/** 判定阈值（方案 §6.2 4.4(b)） */
const FLAKY_RANGE_THRESHOLD = 0.15;
const FLAKY_STD_THRESHOLD = 0.08;

/** 报告 JSON 里本脚本消费的最小形状（多余字段忽略） */
interface ReportTask {
  id: string;
  pass1: number;
}

interface Report {
  startedAt?: string;
  model?: string;
  k?: number;
  /** T4 起报告头带 commit（B3：窗口构成要能看出"修复前/后"） */
  commit?: string;
  tasks?: ReportTask[];
}

interface BaselineEntry {
  minPass1: number;
  requirePassK?: boolean;
}

interface Baseline {
  note?: string;
  calibratedModel?: string;
  tasks: Record<string, BaselineEntry>;
}

/** 单任务跨 run 的观测统计 */
interface TaskStats {
  id: string;
  series: number[];
  mean: number;
  range: number;
  std: number;
}

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit?.slice(prefix.length);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf-8')) as T;
}

/** 取最近 N 份报告（文件名含 ISO 时间戳，字典序即时间序） */
function listRecentReports(limit: number): Array<{ path: string; report: Report }> {
  if (!existsSync(evalDir)) {
    return [];
  }
  const files = readdirSync(evalDir)
    .filter((name) => name.startsWith('eval-') && name.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, limit);
  const out: Array<{ path: string; report: Report }> = [];
  for (const name of files) {
    const path = join(evalDir, name);
    try {
      out.push({ path, report: readJson<Report>(path) });
    } catch (err) {
      console.warn(`[eval-audit] 跳过不可解析报告 ${name}: ${String(err)}`);
    }
  }
  return out;
}

function computeStats(id: string, series: number[]): TaskStats {
  const n = series.length;
  const mean = series.reduce((a, b) => a + b, 0) / n;
  const variance = series.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n;
  return {
    id,
    series,
    mean,
    range: Math.max(...series) - Math.min(...series),
    std: Math.sqrt(variance),
  };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function main(): number {
  const recent = Number(argValue('recent') ?? 5);
  const limit = Number.isFinite(recent) && recent > 0 ? Math.floor(recent) : 5;

  const reports = listRecentReports(limit);
  if (reports.length === 0) {
    console.error(
      `[eval-audit] ${evalDir} 下没有可用的 eval-*.json 报告，无法体检（先跑一次评测）`
    );
    return 1;
  }
  if (!existsSync(baselinePath)) {
    console.error(`[eval-audit] 基线不存在：${baselinePath}`);
    return 1;
  }
  const baseline = readJson<Baseline>(baselinePath);

  // 按时间正序（旧 → 新）聚合每个任务的 pass1 序列
  const seriesByTask = new Map<string, number[]>();
  for (const { report } of [...reports].reverse()) {
    for (const task of report.tasks ?? []) {
      const list = seriesByTask.get(task.id) ?? [];
      list.push(task.pass1);
      seriesByTask.set(task.id, list);
    }
  }
  const stats = [...seriesByTask.entries()].map(([id, series]) =>
    computeStats(id, series)
  );

  const flaky = stats.filter(
    (s) =>
      s.series.length > 1 &&
      (s.range > FLAKY_RANGE_THRESHOLD || s.std > FLAKY_STD_THRESHOLD)
  );
  const baselineIds = Object.keys(baseline.tasks);
  const neverRun = baselineIds.filter((id) => !seriesByTask.has(id));
  const noThreshold = baselineIds.filter(
    (id) => baseline.tasks[id]!.minPass1 === 0
  );
  const suspicious = baselineIds
    .filter((id) => {
      const s = stats.find((x) => x.id === id);
      const threshold = baseline.tasks[id]!.minPass1;
      if (!s || s.series.length < 2 || threshold === 0) return false;
      return s.mean - 2 * s.std < threshold;
    })
    .map((id) => {
      const s = stats.find((x) => x.id === id)!;
      return { id, stats: s, threshold: baseline.tasks[id]!.minPass1 };
    });

  const lines: string[] = [];
  lines.push('# 评测基线体检（T4 / E4）');
  lines.push('');
  lines.push(
    `> 数据源：最近 ${reports.length} 份报告（${reports[reports.length - 1]!.path.split(/[\\/]/).pop()} → ${reports[0]!.path.split(/[\\/]/).pop()}）`
  );
  lines.push(
    `> 基线：\`packages/evals/src/evals/baseline.json\`（标定模型：${baseline.calibratedModel ?? 'n/a'}）`
  );
  lines.push('');
  // B3（2026-12-14）：把**窗口构成**显式打出来 —— 跨 `commit` / 不同题集 / 不同 k 的报告混算，
  // FLAKY 会把"题集变化"和"harness 故障"误读成"模型不稳"（实测：窗口里同时有 51 题 k=1、
  // 15 题 k=3、6 题 k=8）。看到这张表才能判断本轮读数是否可比。
  lines.push('## 窗口构成（判断可比性用）');
  lines.push('');
  lines.push('| 报告 | commit | 题数 | k |');
  lines.push('|---|---|---:|---:|');
  for (const { path, report } of reports) {
    const name = path.split(/[\\/]/).pop() ?? path;
    const taskCount = (report.tasks ?? []).length;
    lines.push(
      `| ${name.replace(/^eval-|\.json$/g, '')} | ${report.commit ?? 'n/a'} | ${taskCount} | ${report.k ?? 'n/a'} |`
    );
  }
  lines.push('');
  lines.push('## FLAKY（结论不稳，不可作硬门禁）');
  lines.push('');
  lines.push(
    `判据：跨 run 极差 > ${FLAKY_RANGE_THRESHOLD} 或标准差 > ${FLAKY_STD_THRESHOLD}。`
  );
  lines.push('');
  if (flaky.length === 0) {
    lines.push('- （无）');
  } else {
    for (const s of flaky) {
      lines.push(
        `- \`${s.id}\`：序列 ${s.series.map(pct).join(' → ')} ｜ 均值 ${pct(s.mean)} ｜ 极差 ${pct(s.range)} ｜ σ ${pct(s.std)}`
      );
      lines.push(
        '  - 建议：降低 k 期望 / 移出硬门禁 / 先查环境噪声（超时·限流·网络中断）'
      );
    }
  }
  lines.push('');
  lines.push('## 阈值可疑（minPass1 高于观测下界）');
  lines.push('');
  lines.push('判据：观测均值与标准差满足 `m - 2σ < minPass1`。');
  lines.push('');
  if (suspicious.length === 0) {
    lines.push('- （无）');
  } else {
    for (const item of suspicious) {
      lines.push(
        `- \`${item.id}\`：观测均值 ${pct(item.stats.mean)} ｜ σ ${pct(item.stats.std)} ｜ 下界 ${pct(item.stats.mean - 2 * item.stats.std)} < 基线 ${pct(item.threshold)}`
      );
    }
  }
  lines.push('');
  lines.push('## NEVER_RUN（基线登记但 recent 报告从未跑到）');
  lines.push('');
  if (neverRun.length === 0) {
    lines.push('- （无）');
  } else {
    for (const id of neverRun) {
      lines.push(`- \`${id}\``);
    }
  }
  lines.push('');
  lines.push('## NO_THRESHOLD（minPass1 = 0，等于无通过门槛）');
  lines.push('');
  if (noThreshold.length === 0) {
    lines.push('- （无）');
  } else {
    for (const id of noThreshold) {
      lines.push(`- \`${id}\``);
    }
  }
  lines.push('');

  const markdown = lines.join('\n');
  mkdirSync(evalDir, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const auditPath = join(evalDir, `audit-${date}.md`);
  writeFileSync(auditPath, markdown, 'utf-8');

  console.log(markdown);
  console.log(`\n体检报告已写入：${auditPath}`);
  return 0;
}

process.exit(main());
