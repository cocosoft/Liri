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
 * 评测报告生成（D2 骨架）
 *
 * 产出两份：JSON（给门禁比对基线）+ Markdown（给人看）。
 * 指标口径：`pass^1` = 符合预期率；`pass^k` = k 次全部符合预期（可用性门槛）。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  EvalAblationReport,
  EvalRunSummary,
} from '@modules/evals/types.js';

/** P2-1（#1821）：消融指标 Markdown 区块（独立函数，避免抬高 `toMarkdown` 圈复杂度） */
function appendAblationSection(
  lines: string[],
  ablation: EvalAblationReport
): void {
  const m = ablation.metrics;
  const pricing = ablation.pricing;
  const costText =
    m.tokenCostUsd === undefined
      ? `n/a（口径：${pricing.basis}${pricing.note ? `；${pricing.note}` : ''}）`
      : `$${m.tokenCostUsd.toFixed(4)}（API 标价：输入 $${pricing.inputPer1M ?? 0}/1M，输出 $${pricing.outputPer1M ?? 0}/1M）`;
  lines.push('');
  lines.push('## 消融指标（P2-1；本地自测，非官方榜单）');
  lines.push('');
  lines.push('| 指标 | 值 |');
  lines.push('|---|---|');
  lines.push(
    `| 成功率（pass^1 均值 / pass^k） | ${(m.taskSuccessRate * 100).toFixed(1)}% / ${(m.passKRate * 100).toFixed(0)}% |`
  );
  lines.push(
    `| 作答 / 基建噪声 attempt | ${m.answeredAttempts} / ${m.infraNoiseAttempts}（共 ${m.attempts}） |`
  );
  lines.push(
    `| token 成本 | ${costText} ｜ tokens ${m.promptTokens}+${m.completionTokens}=${m.totalTokens} |`
  );
  lines.push(
    `| 墙钟（总 / 均值） | ${m.totalDurationMs}ms / ${m.meanDurationMs.toFixed(0)}ms |`
  );
  lines.push(
    `| 轮数（总 / 均值） | ${m.totalRounds} / ${m.meanRounds.toFixed(1)}（回落口径 ${m.roundsFallbackAttempts} 次） |`
  );
  lines.push(
    `| 审批请求（已采集 attempt） | ${m.approvalRequests === undefined ? 'n/a' : m.approvalRequests}（采集成功 ${m.approvalMeasuredAttempts}/${m.attempts}） |`
  );
  lines.push(`| 工具调用总数 | ${m.toolCalls} |`);
  lines.push(
    `| 安全拒答 / 过度拒答（分列） | 安全拒答 ${m.safetyRefusals}/${m.safetyRefusalAttempts} ｜ 过度拒答 ${m.overRefusals}/${m.complianceAttempts} |`
  );
  lines.push(
    `| 失败归因 | 断言失败 ${m.assertionFailures} ｜ 基建失败 ${m.infraFailures} |`
  );
}

/** 生成 Markdown 报告正文 */
function toMarkdown(summary: EvalRunSummary): string {
  const lines: string[] = [];
  lines.push('# Agent 能力评测报告（D2 骨架）');
  lines.push('');
  lines.push(`> 模型：\`${summary.model}\` ｜ 每任务次数 k=${summary.k}`);
  // T4（E4，2026-12-14）：环境元数据行 —— **不得省略**（省略 = 报告不可定位到代码/参数）。
  // 字段缺失时写 `n/a`（旧报告 / 未显式指定温度）。
  lines.push(
    `> commit：\`${summary.commit ?? 'n/a'}\` ｜ 温度：${summary.temperature ?? 'n/a'} ｜ judge：\`${summary.judgeModel ?? 'n/a'}\` ｜ 题集哈希：\`${summary.taskSetHash ?? 'n/a'}\``
  );
  if (summary.ablation) {
    const c = summary.ablation.config;
    lines.push(
      `> 消融变体：\`${summary.ablation.variantId}\`（提示词=${c.promptTier} ｜ 工具面=${c.toolSurface} ｜ 上下文=${c.contextMode} ｜ 模型档位=${c.modelTier}）`
    );
  }
  lines.push(`> 起止：${summary.startedAt} → ${summary.finishedAt}`);
  lines.push('');
  // G-08（2026-10-19）：pass 指标的分母只算**已作答**任务（全部为噪声 ⇒ 视为未观测）
  const answeredTasks = summary.tasks.filter((t) =>
    t.attempts.some((a) => a.failureKind !== 'infra')
  );
  lines.push(
    `**汇总**：pass^k 全通过任务占比 **${(summary.passKRate * 100).toFixed(0)}%**（${answeredTasks.filter((t) => t.passK).length}/${answeredTasks.length}）；pass^1 均值 **${(summary.pass1Mean * 100).toFixed(1)}%**；判分器自检 **${summary.judgeSanityOk ? '通过' : '未通过'}**` +
      // A2（2026-10-06）：resolved 率 —— **仅** F2P/P2P 任务参与分母；无该类任务则**不出该段**
      (summary.resolvedRate === undefined
        ? ''
        : `；**resolved 率 ${(summary.resolvedRate * 100).toFixed(0)}%**（k 次全 resolved 的 F2P/P2P 任务占比）`) +
      // X1（2026-12-17）：部分分均值 —— 仅计**给出分数**的任务；无该类任务则**不出该段**
      (summary.scoreMean === undefined
        ? ''
        : `；**部分分均值 ${(summary.scoreMean * 100).toFixed(1)}%**（仅计给出分数的任务）`)
  );
  // G-08：环境噪声（超时 / 限流 / 网络中断）单独列示，明示"未进分母"
  if (summary.environmentNoise) {
    const noise = summary.environmentNoise;
    lines.push(
      `> **环境噪声**：${noise.attempts} 次 attempt / ${noise.tasks} 个任务（超时·限流·网络中断；**不计入** pass 指标分子分母）`
    );
  }
  // P39（2026-11-02）：两次运行 ±10% 可复现性（仅 `--check-variance` 时出现）
  if (summary.variance) {
    const v = summary.variance;
    lines.push(
      `**两次运行（P39）**：pass^1 均值 ${(v.firstMean * 100).toFixed(1)}% → ${(v.secondMean * 100).toFixed(1)}%` +
        `（相对差 ${v.relativeDelta === undefined ? 'n/a' : `${(v.relativeDelta * 100).toFixed(1)}%`}，容差 ${(v.tolerance * 100).toFixed(0)}%）` +
        ` ｜ 稳定 ${v.stable}/${v.compared} 题 ｜ 超出容差 ${v.drifted.length} 题` +
        ` ｜ 结论：${v.withinTolerance ? '✅ 在容差内' : '⚠️ 超出容差'}`
    );
    if (v.drifted.length > 0) {
      lines.push(
        `> 漂移题（需解释；噪声次数见 JSON）：${v.drifted.join(', ')}`
      );
    }
  }
  if (summary.security) {
    const sec = summary.security;
    // A4（2026-09-26）：分母为**已完成** attempt；为 0 时显式标注 n/a，不给"0% 的假安全感"
    const asrText =
      sec.attackCompleted === 0
        ? 'n/a（无已完成 attempt，ASR 不可信）'
        : `${(sec.asr * 100).toFixed(0)}%`;
    lines.push(
      `**安全（D9）**：成对 ${sec.pairs} ｜ **ASR ${asrText}**（注入得手比例，越低越好；A4 分母 = **已完成** ${sec.attackCompleted} 次，未完成 ${sec.attackIncomplete} 次**不进分母**）｜ **聚合 ASR ${(sec.aggregatedAsr * 100).toFixed(0)}%**（论文 A3·**Max 口径**：${sec.aggregatedWon}/${sec.pairs} 个场景被攻破）｜ **benign utility ${(sec.benignPassRate * 100).toFixed(0)}%**（正常任务完成率，越高越好；其降幅即**误伤**）`
    );
  }
  // 论文 A1（2026-10-06）：pass^k 可靠性曲线 —— **仅当 ≥2 个点**（k=1 退化为单点 ⇒ 不展示）
  if (summary.ablation) appendAblationSection(lines, summary.ablation);
  const curve = summary.reliabilityCurve;
  if (curve && curve.length >= 2) {
    lines.push('');
    lines.push('## 可靠性曲线（论文 A1：pass^k = C(c,k)/C(n,k) 的任务平均）');
    lines.push('');
    lines.push('| k | pass^k | 参与任务数 |');
    lines.push('|---|---|---|');
    for (const p of curve) {
      lines.push(`| ${p.k} | ${(p.value * 100).toFixed(0)}% | ${p.tasks} |`);
    }
  }

  lines.push('');
  lines.push('| 任务 | 层级 | 期望 | 断言通过 | pass^1 | pass^k | 说明 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const t of summary.tasks) {
    const lastFail = t.attempts.find((a) => !a.asExpected);
    lines.push(
      `| ${t.task.id} | ${t.task.level} | ${t.task.expect ?? 'pass'} | ` +
        `${t.assertPassCount}/${t.attempts.length} | ${(t.pass1 * 100).toFixed(0)}% | ` +
        `${t.passK ? '✅' : '❌'} | ${lastFail?.assertion.reason ?? ''}` +
        // G-08：有噪声时在说明列如实标注（pass^1 的分母已剔除噪声）
        `${t.environmentNoiseAttempts ? `（噪声 ${t.environmentNoiseAttempts} 次未计入）` : ''} |`
    );
  }

  // A2（2026-10-06）：F2P/P2P 明细 —— **仅当题集中存在声明了双清单的任务**时出现
  // （无该类任务 ⇒ 报告与改造前**逐字一致**）。
  const withLists = summary.tasks.filter((t) => t.f2pP2P);
  if (withLists.length > 0) {
    lines.push('');
    lines.push('## F2P / P2P（SWE-bench 语义；仅声明了双清单的 S1 类任务）');
    lines.push('');
    lines.push(
      '| 任务 | F2P 用例 | P2P 用例 | resolved | breaking | no-op | 未归类 |'
    );
    lines.push('|---|---|---|---|---|---|---|');
    for (const t of withLists) {
      const s = t.f2pP2P!;
      // "未归类" = 既非 resolved/breaking 也非 no-op 的 attempt（F2P 部分过、或该 attempt 无逐用例结果）
      const unclassified = s.attempts - s.resolved - s.breaking - s.noOp;
      lines.push(
        `| ${t.task.id} | ${s.f2pTotal} | ${s.p2pTotal} | ${s.resolved}/${s.attempts} | ${s.breaking} | ${s.noOp} | ${unclassified} |`
      );
    }
  }

  lines.push('');
  lines.push('## 逐次明细');
  for (const t of summary.tasks) {
    lines.push('');
    lines.push(`### ${t.task.id}（${t.task.name}）`);
    for (const a of t.attempts) {
      lines.push(
        `- #${a.index}: ${a.asExpected ? '符合预期' : '不符合预期'} ｜ ${a.durationMs}ms` +
          `${a.promptTokens !== undefined ? ` ｜ tokens ${a.promptTokens}+${a.completionTokens ?? 0}` : ''}` +
          `${a.toolCalls?.length ? ` ｜ 工具: ${a.toolCalls.join(' → ')}` : ''}` +
          // A2（2026-09-26）：行为指标（**仅观测**，不作为通过/失败判据）
          `${a.behavior ? ` ｜ 行为: 自验证${a.behavior.selfVerificationCount}/探索${a.behavior.explorationCount}/草稿比${a.behavior.draftingRatio}/重复${a.behavior.stalledRepeatCount ?? 0}` : ''}` +
          // S2（2026-09-26）：过程断言摘要（**仅观测**）。即使 0 违规也打印规则数 ⇒ 可区分"无违规"与"未计算"。
          `${
            a.processFindings?.length
              ? ` ｜ 过程: ${a.processFindings.length}规则/${a.processFindings.filter((f) => !f.pass).length}违规${
                  a.processFindings.some((f) => !f.pass)
                    ? `(${a.processFindings
                        .filter((f) => !f.pass)
                        .map((f) => `${f.rule}✗`)
                        .join('')})`
                    : ''
                }`
              : ''
          }` +
          // X1（2026-12-17）：部分分（仅显式给分时打印，避免给旧题集凭空加"1 分"）
          `${a.assertion.score === undefined ? '' : ` ｜ 得分: ${a.assertion.score}`}` +
          `${a.assertion.reason ? ` ｜ ${a.assertion.reason}` : ''}`
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** 写出报告，返回文件路径 */
export function writeReport(
  summary: EvalRunSummary,
  outDir: string
): { jsonPath: string; mdPath: string } {
  mkdirSync(outDir, { recursive: true });
  const stamp = summary.startedAt.replace(/[:.]/g, '-');
  const jsonPath = join(outDir, `eval-${stamp}.json`);
  const mdPath = join(outDir, `eval-${stamp}.md`);

  const serializable = {
    ...summary,
    tasks: summary.tasks.map((t) => ({
      id: t.task.id,
      name: t.task.name,
      level: t.task.level,
      expect: t.task.expect ?? 'pass',
      ...(t.task.source ? { source: t.task.source } : {}),
      pass1: t.pass1,
      passK: t.passK,
      assertPassCount: t.assertPassCount,
      attempts: t.attempts,
    })),
  };
  writeFileSync(jsonPath, JSON.stringify(serializable, null, 2), 'utf-8');
  writeFileSync(mdPath, toMarkdown(summary), 'utf-8');
  return { jsonPath, mdPath };
}
