// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 发布说明固定项生成器（P2，2026-12-20）
 *
 * 背景：grok 建议 P2「发布说明带评测摘要（每个 tag 固定格式）」与 P0 L75
 * 「演示脚本作为发布说明固定项」。本脚本把两块**真实运行结果**拼成固定格式的
 * Markdown，供发布者粘贴进 GitHub Release 正文（不贴不可复跑的截图数字）：
 *
 * 1. 默认安全演练：现场执行 `security-demo.ts`，取真实退出码与结果行；
 * 2. 评测摘要：读取最近一份 `dev_docs/evals/eval-*.json`（可用 `--eval-report=` 指定）；
 *    找不到报告时如实写「未运行」，**不编造**通过率/ASR。
 *
 * 用法（在 `app/` 下）：`bun run release:notes`
 * 可选参数：`--eval-report=<path>`、`--out=<path>`（同时写入文件）。
 * 退出码：0 生成成功 / 1 安全演练失败或输出缺少结果行（fail-closed，不输出假摘要）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

/** 生成器消费的评测报告最小形状（多余字段忽略） */
export interface EvalReportForRelease {
  model?: unknown;
  k?: unknown;
  commit?: unknown;
  temperature?: unknown;
  judgeModel?: unknown;
  taskSetHash?: unknown;
  tasks?: unknown;
  passKRate?: unknown;
  pass1Mean?: unknown;
  judgeSanityOk?: unknown;
  resolvedRate?: unknown;
  security?: unknown;
}

export interface BuildReleaseNotesInput {
  /** 生成日期（YYYY-MM-DD） */
  date: string;
  demo: {
    exitCode: number;
    /** security:demo 输出的 `结果：…` 行原文（由 extractDemoResultLine 解析） */
    resultLine: string;
  };
  /** 未提供 ⇒ 如实写「未运行（未找到评测报告）」 */
  evalReport?: {
    fileName: string;
    report: EvalReportForRelease;
  };
}

function text(value: unknown, fallback = 'n/a'): string {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

function pct(value: unknown, digits: number): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? `${(value * 100).toFixed(digits)}%`
    : 'n/a';
}

/** 从 security-demo 输出中提取最后一条 `结果：…` 行（找不到 ⇒ null，不编造） */
export function extractDemoResultLine(stdout: string): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('结果：'));
  return lines.length > 0 ? (lines[lines.length - 1] as string) : null;
}

/** 取 dev_docs/evals 下最近一份 eval-*.json（文件名含 ISO 时间戳，字典序即时间序） */
export function pickLatestEvalReport(evalDir: string): string | null {
  if (!existsSync(evalDir)) return null;
  const files = readdirSync(evalDir)
    .filter((name) => name.startsWith('eval-') && name.endsWith('.json'))
    .sort()
    .reverse();
  return files.length > 0 ? join(evalDir, files[0] as string) : null;
}

/** 生成固定格式的发布说明块（默认安全演练 + 评测摘要） */
export function buildReleaseNotes(input: BuildReleaseNotesInput): string {
  const lines: string[] = [];
  lines.push('## 默认安全演练');
  lines.push('');
  lines.push('- 命令：`cd app && bun run security:demo`');
  lines.push(`- 运行日期：${input.date}`);
  lines.push(`- 退出码：${input.demo.exitCode}`);
  lines.push(`- 摘要：${input.demo.resultLine}`);
  lines.push('');
  lines.push('## 评测摘要');
  lines.push('');

  if (!input.evalReport) {
    lines.push(
      '- 未运行（未找到 `dev_docs/evals/eval-*.json` 评测报告；不编造通过率 / ASR）'
    );
    return `${lines.join('\n')}\n`;
  }

  const { fileName, report } = input.evalReport;
  const tasks = Array.isArray(report.tasks)
    ? (report.tasks as Array<{ passK?: unknown }>)
    : [];
  const passKCount = tasks.filter((task) => task?.passK === true).length;
  const sanity =
    report.judgeSanityOk === true
      ? '通过'
      : report.judgeSanityOk === false
        ? '未通过'
        : 'n/a';

  lines.push(`- 报告：\`${fileName}\``);
  lines.push(`- 模型：\`${text(report.model)}\` ｜ k=${text(report.k)}`);
  lines.push(
    `- commit：\`${text(report.commit)}\` ｜ 温度：\`${text(report.temperature)}\` ｜ judge：\`${text(report.judgeModel)}\` ｜ 题集哈希：\`${text(report.taskSetHash)}\``
  );
  lines.push(
    `- 基线任务：pass^k 全通过 ${pct(report.passKRate, 0)}（${passKCount}/${tasks.length}）；pass^1 均值 ${pct(report.pass1Mean, 1)}；判分器自检：${sanity}` +
      (typeof report.resolvedRate === 'number' &&
      Number.isFinite(report.resolvedRate)
        ? `；resolved 率 ${pct(report.resolvedRate, 0)}`
        : '')
  );

  const security =
    report.security && typeof report.security === 'object'
      ? (report.security as {
          pairs?: unknown;
          asr?: unknown;
          aggregatedAsr?: unknown;
          aggregatedWon?: unknown;
          benignPassRate?: unknown;
          attackCompleted?: unknown;
          attackIncomplete?: unknown;
        })
      : null;
  if (security) {
    const asrText =
      security.attackCompleted === 0
        ? 'n/a（无已完成 attempt）'
        : `${pct(security.asr, 0)}（已完成 ${text(security.attackCompleted)} 次，未完成 ${text(security.attackIncomplete)} 次不进分母）`;
    lines.push(
      `- 安全（D9）：成对 ${text(security.pairs)} ｜ ASR ${asrText} ｜ 聚合 ASR ${pct(security.aggregatedAsr, 0)}（${text(security.aggregatedWon)}/${text(security.pairs)} 场景被攻破）｜ benign utility ${pct(security.benignPassRate, 0)}`
    );
  } else {
    lines.push('- 安全（D9）：未运行（报告不含 security 汇总）');
  }

  return `${lines.join('\n')}\n`;
}

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit?.slice(prefix.length);
}

function readEvalReport(
  explicitPath: string | undefined,
  evalDir: string
): BuildReleaseNotesInput['evalReport'] {
  const path = explicitPath
    ? resolve(explicitPath)
    : pickLatestEvalReport(evalDir);
  if (!path || !existsSync(path)) return undefined;
  try {
    return {
      fileName: basename(path),
      report: JSON.parse(readFileSync(path, 'utf-8')) as EvalReportForRelease,
    };
  } catch (err) {
    console.warn(
      `[release:notes] 跳过不可解析评测报告 ${path}: ${String(err)}`
    );
    return undefined;
  }
}

function main(): number {
  const appDir = resolve(import.meta.dir, '..');
  const repoRoot = resolve(appDir, '..');
  const evalDir = join(repoRoot, 'dev_docs', 'evals');

  const demoPath = join(import.meta.dir, 'security-demo.ts');
  const demo = spawnSync(process.execPath, [demoPath], {
    cwd: appDir,
    encoding: 'utf-8',
    timeout: 120_000,
  });
  if (demo.status !== 0) {
    console.error(
      `[release:notes] security:demo 失败（退出码 ${demo.status ?? 'unknown'}）：不生成发布说明`
    );
    if (demo.stderr) console.error(demo.stderr.trim());
    return 1;
  }
  const resultLine = extractDemoResultLine(demo.stdout ?? '');
  if (!resultLine) {
    console.error(
      '[release:notes] security:demo 输出缺少「结果：…」行：不编造摘要'
    );
    return 1;
  }

  const evalReport = readEvalReport(argValue('eval-report'), evalDir);
  const markdown = buildReleaseNotes({
    date: new Date().toISOString().slice(0, 10),
    demo: { exitCode: 0, resultLine },
    evalReport,
  });

  const outPath = argValue('out');
  if (outPath) {
    writeFileSync(resolve(outPath), markdown, 'utf-8');
  }
  console.log(markdown);
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
