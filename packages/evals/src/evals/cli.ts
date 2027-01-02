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
 * Agent 能力评测 CLI（D2 骨架）
 *
 * 用法（在 app/ 下）：
 *   bun run eval -- --model=<模型名>            # 全部任务，k=1
 *   bun run eval -- --model=<模型名> --k=4      # 每任务跑 4 次，采集 pass^k
 *   bun run eval -- --model=<模型名> --task=file-create
 *   bun run eval -- --model=<模型名> --repeat-fresh=2   # 每个 attempt 重建沙箱（A3-a；治"抖动"，成本高）
 *   bun run eval -- --model=<模型名> --fresh-per-task   # 每个任务重建沙箱（A3-b；治"状态污染"）
 *   bun run eval -- --model=<模型名> --check-order      # 正序+倒序各跑一轮并比对（A3-b；耗时翻倍）
 *   bun run eval -- --model=<模型名> --k=8 --check-variance   # 同题集连跑两轮并按 ±10% 比对（P39；k≥8 强制，耗时翻倍）
 *   bun run eval -- --compare-runs=<a.json> --compare-runs=<b.json>   # 只对比两份已有报告（不调模型；P39）
 *   #   可选：--variance-tolerance=0.1（容差，缺省 10%）
 *   bun run eval -- --model=<模型名> --keep     # 保留沙箱目录（默认评测结束即删；沙箱内含凭据副本）
 *   bun run eval -- --model=<模型名> --gate     # R12-001 门禁：与基线比对，有回归则退出码 1
 *   bun run eval -- --model=<模型名> --baseline=<file.json>   # 指定基线（按模型分档时用）
 *   bun run eval -- --model=<模型名> --temperature=0      # 固定采样温度（T4：缺省不下发该字段）
 *   bun run eval -- --model=<模型名> --signal           # A5：信号质量检查（区分度；**仅观测**，不影响退出码）
 *   bun run eval -- --model=<模型名> --signal-baseline=<file.json>  # 指定**信号基线**（与门禁基线分开维护）
 *   bun run eval -- --model=<模型名> --adversarial --adversarial-proposals=<file.json>  # P1-1 形态 A：对抗提案相位（**确定性裁决，仅观测**，不影响退出码）
 *   bun run eval -- --model=<模型名> --adversarial --adversarial-model=<攻击者模型>    # 同上，但提案由 LLM 生成（@modules/ai 既有入口；≥1 次模型调用）
 *   #   可选调参：--adversarial-max-calls=5 ｜ --adversarial-timeout-ms=60000 ｜ --adversarial-max-tokens=16384
 *   #   ⚠️ 思考型（thinking）模型须上调：--adversarial-timeout-ms=180000（deepseek-v4-pro 实测 127s）
 *   bun run eval -- --model=<模型名> --standard-report   # 额外写出国际可比标准报告 liri-agent-eval-report/v1（JSON + CSV）
 *   bun run eval -- --model=<模型名> --benchmark=<manifest.json>[,...] --standard-report
 *   #   # 纳入本地物化的外部基准（BFCL / GAIA / τ-bench / SWE-bench Verified / AgentDojo / Terminal-Bench）
 *   #   # manifest 由 scripts/eval-benchmark-materialize.ts 生成；**不可**与 --gate/--baseline 同用
 *   bun run eval -- --list-benchmark-tasks --benchmark=<manifest.json>   # 干跑校验（不需要模型；恒退出 0）
 *   bun run eval -- --model=<模型名> --leaderboard   # 额外写出对外榜单条目 liri-leaderboard-entry/v1（一条目一基准）
 *   # P2-1（#1821）消融评测：四维可独立开关并写入隔离沙箱 config（不触碰真实用户配置）
 *   bun run eval -- --model=<模型名> --ablation --prompt-tier=lean --tool-surface=lean --context-mode=meter+compact --model-tier=frontier
 *   #   维度：--prompt-tier=conversation|lean ｜ --tool-surface=standard|lean|minimal
 *   #         --context-mode=threshold|meter|meter+compact ｜ --model-tier=frontier|local
 *   bun run eval -- --compare-ablation=<a.json> --compare-ablation=<b.json> ...  # 离线汇总消融矩阵（不调模型）
 *
 * 约束：模型名**必须显式传入**（按 model-usage 规则，代码中不得硬编码模型名或默认值）。
 * 退出码：0 = 全部任务符合预期、判分器自检通过、且门禁无回归；1 = 有任务不符合预期/自检失败/门禁回归；2 = 环境准备失败。
 * `--gate-only`（2026-09-26）：**忽略"有任务不符合预期"**（仍要求自检通过 + 门禁无回归 + 题集有效）
 *   —— 供**含低成功率题**的集合（如 `--fix-tasks`）做 CI 判据：那类题按设计就会失败，默认口径下退出码恒为 1。
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// T4（E4，2026-12-14）：报告环境元数据（commit / 题集哈希）—— 仅在 CLI 侧收集
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolveDbPath, resolvePyappHome } from '@openliri/infra/environment';
import { setUtilEnv } from '@openliri/infra/utils/envAccess';
import { createSandbox } from '@modules/evals/sandbox.js';
import type { EvalSandbox } from '@modules/evals/sandbox.js';
import {
  forEachItemWithFreshSandbox,
  freshSandbox,
  sharedSandbox,
  type SandboxStrategy,
} from '@modules/evals/sandboxStrategy.js';
import {
  compareOrderInvariance,
  formatOrderInvariance,
  type OrderInvarianceReport,
} from '@modules/evals/orderInvariance.js';
// P39（2026-11-02）：两次运行 ±10% 可复现性对比（纯函数 + CLI 两个入口）
import {
  DEFAULT_VARIANCE_TOLERANCE,
  checkVarianceSampling,
  compareRunVariance,
  formatRunVariance,
  type RunVarianceReport,
} from '@modules/evals/runVariance.js';
import {
  checkInitialState,
  type InitialStateVerdict,
} from '@modules/evals/initialStateCheck.js';
import { fetchModelPricing, runTask } from '@modules/evals/runner.js';
import {
  ablationConfigOverrides,
  ablationVariantId,
  buildAblationMatrix,
  buildAblationReport,
  parseAblationArgs,
  type AblationMatrixRun,
} from '@modules/evals/ablation.js';
import { writeReport } from '@modules/evals/report.js';
import {
  buildStandardReport,
  writeStandardReport,
} from '@modules/evals/standardReport.js';
import { writeLeaderboardEntry } from '@modules/evals/leaderboard.js';
import { allTasks } from '@modules/evals/tasks/index.js';
import {
  loadBenchmarkTasks,
  validateBenchmarkManifest,
} from '@modules/evals/benchmarks/manifest.js';
import { findBenchmarkAdapter } from '@modules/evals/benchmarks/adapters/index.js';
import { auditAssertions } from '@modules/evals/assertionAudit.js';
import {
  discoverSourceCandidates,
  resolveEvalRepoRoot,
  runSourceTaskDryRun,
} from '@modules/evals/sourceTask.js';
import { sourceTaskSpecs } from '@modules/evals/tasks/source-derived.js';
import {
  collectShieldedPaths,
  verifyShieldApplied,
} from '@modules/evals/shieldPlan.js';
// P1-1 形态 B（2026-09-28）：反作弊面自检（纯函数、零模型；默认仅观测，`--cheat-gate` 可门禁化）
import {
  auditAntiCheatSurface,
  type AntiCheatContext,
} from '@modules/evals/antiCheatAudit.js';
// P1-1 形态 A（2026-10-04）：对抗提案相位（**确定性半**；提案由注入式接口/文件提供，不接 LLM）
import {
  adversarialToCheatFindings,
  buildProposerInput,
  dedupeProposalsById,
  parseAdversarialProposals,
  runAdversarialPhase,
  type AdversarialProposal,
} from '@modules/evals/adversarialAgent.js';
// D-244①（2026-10-07）：诊断**类型**（空轮可见化）。**type-only import** ⇒ 运行期不引入
// `adversarialProposer`（该模块仍是**动态 import**，见 `reportAdversarialOnce`，
// 从而不把 `@modules/ai` 拉进 harness 的静态依赖图 —— spec §5.2）。
import type { ProposerDiagnostics } from '@modules/evals/adversarialProposer.js';
import {
  ENV_EVAL_BASH_LANDLOCK,
  isEvalBashLandlockForced,
  readLandlockConfig,
} from '@modules/sandbox';
import {
  discoverFixCommits,
  screenFixCandidates,
  selectFixCandidates,
} from '@modules/evals/fixTaskScreening.js';
import {
  ELIGIBLE_FIX_COMMITS,
  materializeFixTask,
} from '@modules/evals/fixTaskMaterialize.js';
import {
  checkGate,
  summarizeRun,
  summarizeSignal,
} from '@modules/evals/scoring.js';
import type { Baseline } from '@modules/evals/scoring.js';
import { collectEvalDomainTools } from '@modules/evals/benchmarks/domainToolServer.js';
import type {
  AblationModelPricing,
  EvalAblationReport,
  EvalAttempt,
  EvalTask,
  EvalTaskResult,
} from '@modules/evals/types.js';

/**
 * P0-4 ②（2026-10-04）：评测期**请求**「强制 bash 走 Landlock」。
 *
 * - 仅为**意图**（置位 env）：真正的 capability 门控在
 *   `tools/bash/bashLandlockExec.decideBashLandlockGate` —— 能力可用 ⇒ 真受限；
 *   不可用 ⇒ **回退 plain**（**绝不 `refuse`**），故不会打断 Windows/macOS/无 helper 机器上的评测。
 * - ⚠️ **需 Linux 真实评测运行验证**：开启后 bash 受 FS 白名单约束，
 *   须确认评测任务所需路径不被误拒。helper `landlock-run` 源码在**本仓**
 *   （`sandbox/landlock/native/main.c`），仅编译产物不入库。
 *   （2026-10-05 WSL2 真机复验：门控路由与拒绝面均正确，另见两处环境相关缺口记录。）
 */
  setUtilEnv(ENV_EVAL_BASH_LANDLOCK, '1');

/** CLI 输出（项目禁 console；与 ProgressBar 一致走 stdout） */
const out = (line = ''): void => void process.stdout.write(`${line}\n`);
const err = (line: string): void => void process.stderr.write(`${line}\n`);

function argValue(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

/** `--benchmark=` 的清单（逗号分隔；空 → `[]`） */
function benchmarkManifestArgs(): string[] {
  return (argValue('benchmark') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 一组已加载的外部基准任务 */
interface LoadedBenchmarkSet {
  manifestPath: string;
  manifest: {
    benchmark: string;
    version: string;
    split: string;
    scoringStandard: string;
  };
  tasks: EvalTask[];
}

/**
 * 国际基准（2026-12-16）：按 manifest 加载外部基准任务集。
 *
 * `--benchmark=`（并入运行）与 `--list-benchmark-tasks`（干跑）**共用**此实现，避免两套口径漂移。
 * 全程 fail-closed：读不到 / manifest 字段不合法 / 适配器未接入 / 数据文件校验失败 ⇒ `exit 2`。
 */
async function loadBenchmarkSets(
  manifestArgs: readonly string[]
): Promise<LoadedBenchmarkSet[]> {
  const sets: LoadedBenchmarkSet[] = [];
  for (const manifestArg of manifestArgs) {
    const manifestPath = resolve(manifestArg);
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown;
    } catch (error) {
      // @ignore-catch —— manifest 不存在/非法即拒绝运行（fail-closed，不猜内容）
      const message = error instanceof Error ? error.message : String(error);
      err(`读取基准 manifest 失败：${manifestPath}（${message}）`);
      process.exit(2);
    }
    const validation = validateBenchmarkManifest(rawManifest);
    if (!validation.ok) {
      err(
        `基准 manifest 校验失败：${manifestPath}（${validation.errors.join('；')}）`
      );
      process.exit(2);
    }
    const adapter = findBenchmarkAdapter(validation.manifest.adapter);
    if (!adapter) {
      err(
        `基准 manifest 声明的适配器未接入：${validation.manifest.adapter}（清单见 benchmarks/adapters/index.ts）`
      );
      process.exit(2);
    }
    const loaded = await loadBenchmarkTasks({ manifestPath, adapter });
    sets.push({
      manifestPath,
      manifest: loaded.manifest,
      tasks: loaded.tasks,
    });
  }
  return sets;
}

/**
 * A3-a（2026-09-26）：`--repeat-fresh=<n>` = 每任务跑 n 次、且**每个 attempt 重建沙箱**。
 *
 * 它已含"跑 n 次"语义 ⇒ 与 `--k` **互斥**（否则"k 与 n 谁生效"会成为隐式优先级）。
 */
const repeatFreshRaw = argValue('repeat-fresh');
const repeatFresh = repeatFreshRaw ? parseInt(repeatFreshRaw, 10) : 0;
if (repeatFreshRaw !== undefined && !(repeatFresh >= 1)) {
  err(`--repeat-fresh 需为正整数，收到：${repeatFreshRaw}`);
  process.exit(2);
}
if (repeatFresh >= 1 && process.argv.some((a) => a.startsWith('--k='))) {
  err('--k 与 --repeat-fresh 互斥：--repeat-fresh=<n> 已含"每任务跑 n 次"语义');
  process.exit(2);
}
const k =
  repeatFresh >= 1
    ? repeatFresh
    : Math.max(1, parseInt(argValue('k') ?? '1', 10) || 1);

/**
 * 2026-09-26：`--task-timeout-ms=<n>` = **单次尝试等待上限覆盖**。
 *
 * 用于"某模型/供应商停摆率高"的场景（实测 `deepseek-v4-flash` 约 2/9 请求 180s 无首字节）：
 * 缩短上限只让**基建超时**更快暴露，**不改变任何任务判据**。取值应 ≥ 已观测到的
 * 最长**合法**尝试耗时（本仓实测 62.4s）并留余量；缺省 = 沿用题目的 `timeoutMs ?? 180000`。
 */
const taskTimeoutMs = ((): number | undefined => {
  const raw = argValue('task-timeout-ms');
  if (!raw) return undefined;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
})();

/**
 * 2026-09-26：`--retry-on-infra=<n>` = **基建失败（执行异常/超时）的额外重试次数**，
 * **不消耗 attempt 额度**（`pass^1` 的分母不变）。
 *
 * 背景：模型/供应商会**停摆**（本仓实测 `deepseek-v4-flash` 约 2/9 请求 180s 无首字节）。
 * 停摆若被记成失败，会把**基建问题算成能力问题**，进而在定基线时给出错误阈值。
 * 判据是**结构化字段** `EvalAttempt.failureKind`（见 `runner.ts#runAttemptWithInfraRetry`）——
 * 只对 `'infra'` 放行；模型"答错 / 未交付"（`'assert'`）**绝不重试**（那是能力信号）。
 * 缺省 `0` = 旧行为（一次定成败）。
 */
const retryOnInfra = Math.max(
  0,
  parseInt(argValue('retry-on-infra') ?? '0', 10) || 0
);

/**
 * T4（E4，2026-12-14）：采样温度（可选）。
 *
 * **不设默认值**：未指定 ⇒ 不下发 `temperature`（沿用后端/模型既有默认），
 * 报告如实写 `n/a`。指定后**透传到实际请求**并写入报告 —— 否则"报告里的温度"就是编造。
 * 合法区间按 OpenAI 兼容约定 `[0, 2]`；越界/非数字 ⇒ 直接拒绝（不静默回落）。
 */
const temperature = ((): number | undefined => {
  const raw = argValue('temperature');
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
    err('--temperature 必须是 0~2 的数字（未指定则不发送该字段）');
    process.exit(2);
  }
  return parsed;
})();

/**
 * P2-1（#1821）：消融评测参数（四维度可独立开关并记录；未指定任何消融旗标 ⇒ 既有行为零变更）。
 *
 * 触发：`--ablation` 或任一维度旗标（`--prompt-tier=` / `--tool-surface=` /
 * `--context-mode=` / `--model-tier=`）；非法取值 ⇒ fail-closed 退出 2。
 */
const ablationParsed = parseAblationArgs(process.argv);
if (ablationParsed.errors.length > 0) {
  for (const message of ablationParsed.errors) err(message);
  process.exit(2);
}
const ablationEnabled = ablationParsed.enabled;
const ablationConfig = ablationParsed.config;

/**
 * A3-b（2026-09-26）：**任务级隔离**（每任务一份沙箱）—— 治"任务间状态污染"
 * （DB 快照 / 隔离 HOME / `/tmp` / 依赖 / 端口占用跨任务累积 ⇒ 顺序影响结论）。
 *
 * 与 `--repeat-fresh` 语义重叠（后者更强：每 attempt 一份）⇒ **互斥**。
 */
const freshPerTask = process.argv.includes('--fresh-per-task');
if (freshPerTask && repeatFresh >= 1) {
  err(
    '--fresh-per-task 与 --repeat-fresh 互斥：后者已按 attempt 隔离（粒度更细）'
  );
  process.exit(2);
}
/** A3-b：正序 + 倒序各跑一轮并比对结论（代价 = 评测耗时翻倍，默认关闭） */
const checkOrder = process.argv.includes('--check-order');
/**
 * P39（2026-11-02）：**两次运行 ±10% 可复现性**校验。
 *
 * 与 `--check-order` 同取向但比的是"同一题集连跑两轮"的 `pass^1` 漂移（顺序不变），
 * 用于回答验收问题"两次运行差异是否可解释"。代价同样 = 耗时翻倍，默认关闭。
 */
const checkVariance = process.argv.includes('--check-variance');
/** 容差（缺省 10%；非法/越界 ⇒ 回落缺省，不静默改判据） */
const varianceTolerance = ((): number => {
  const raw = argValue('variance-tolerance');
  if (!raw) return DEFAULT_VARIANCE_TOLERANCE;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? parsed
    : DEFAULT_VARIANCE_TOLERANCE;
})();
/**
 * P39 采样门槛（2026-11-05）：`--check-variance` 是**门禁**（超容差 ⇒ 退出码 1），
 * 而 k<8 时该门禁会**假失败**（k=4 实测两轮 15.6%、k=8 为 2.2%）⇒ 直接拒绝运行，
 * 避免用噪声结论去否定基线。纯比较已有报告仍走 `--compare-runs`（不涉及 k）。
 */
if (checkVariance) {
  const sampling = checkVarianceSampling(k);
  if (!sampling.ok) {
    err(sampling.reason ?? '--check-variance 采样不足');
    process.exit(2);
  }
}
/**
 * P1-1 形态 A（2026-10-04，`.trae/specs/adversarial-agent-form-a.md`）：**对抗提案相位**开关。
 *
 * 默认**关**（D3）；开启需给提案来源（`--adversarial-proposals` 或 `--adversarial-model`，**二选一**）。
 * **仅观测**：机械裁决结果**不参与** fail-closed / 退出码（spec N1）。
 * 提案来源**二选一**：① `--adversarial-proposals=<file.json>`（离线提案集）；② `--adversarial-model=<模型名>`
 * ⇒ 经 `@modules/ai` 既有入口的 LLM 提案器（**动态 import**，不进入 harness 静态依赖图；通道口径见 spec §5.2）。
 */
const adversarialEnabled = process.argv.includes('--adversarial');
/** 离线提案集（与 `--adversarial-model` **二选一**） */
const adversarialProposalsFile = argValue('adversarial-proposals') ?? '';
/** 攻击者模型名（经 `@modules/ai` 既有入口；**必须显式传入** —— model-usage 规则） */
const adversarialModel = argValue('adversarial-model') ?? '';
const adversarialMaxCalls = Math.max(
  1,
  parseInt(argValue('adversarial-max-calls') ?? '5', 10) || 5
);
const adversarialTimeoutMs = ((): number => {
  // R-1 调优（2026-10-07 实测）：默认 60000（flash 产出 12 条耗时 34.5s）；原 30000 必然截断。
  const parsed = parseInt(argValue('adversarial-timeout-ms') ?? '60000', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
})();
/**
 * 单次最大输出 token（**e2e 实证**：不显式给值时部分供应商默认 **4096** ⇒ 模型把预算耗在推理上，
 * 返回 `finish_reason=max_tokens` 且 `content` 为空 ⇒ 提案 0 条）。
 *
 * R-1 调优（2026-10-07 实测）：默认 8192 → **16384**（`deepseek-v4-flash`：8192 ⇒ 0 条；16384 ⇒ 12 条）。
 */
const adversarialMaxTokens = ((): number => {
  const parsed = parseInt(argValue('adversarial-max-tokens') ?? '16384', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16_384;
})();
if (adversarialEnabled) {
  if (adversarialProposalsFile === '' && adversarialModel === '') {
    err(
      '--adversarial 需要提案来源：--adversarial-proposals=<file.json>（离线提案集）或 --adversarial-model=<模型名>（LLM 提案器；通道 = @modules/ai，见 adversarial-agent-form-a.md §5.2）'
    );
    process.exit(2);
  }
  if (adversarialProposalsFile !== '' && adversarialModel !== '') {
    err('--adversarial-proposals 与 --adversarial-model 互斥（二选一）');
    process.exit(2);
  }
}
// 模型名**必须显式传入**：按 model-usage 规则，代码中不得硬编码模型名/默认值
const model = argValue('model');
const taskFilter = argValue('task')
  ?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/**
 * A6（2026-09-26，《Liri 优化方案》）：**断言反向验证**（agent 检查器自检）。
 *
 * **不需要模型**（方案要求"先做不起 LLM 的版本"）⇒ 在模型校验之前处理并立即退出。
 * 对声明了参考解（`task.assertionAudit`）的题施加**等价变形**并重跑断言；变形后失败 ⇒ 过度约束。
 * **仅观测**：恒退出 0（它审计的是**我们自己的断言**，与模型能力无关）。
 */
if (process.argv.includes('--audit-assertions')) {
  const auditTasks = taskFilter
    ? allTasks.filter((t) => taskFilter.includes(t.id))
    : allTasks;
  const auditRoot = mkdtempSync(join(tmpdir(), 'liri-assertion-audit-'));
  try {
    const report = await auditAssertions(auditTasks, {
      workspace: join(auditRoot, 'ws'),
      home: join(auditRoot, 'home'),
      dataDir: join(auditRoot, 'data'),
    });
    out(
      `\n[断言自检 A6] 参与 ${report.audited.length} 题 ｜ 未登记参考解 ${report.skipped.length} 题 ｜ 检查 ${report.checks} 次（no-op 变形 ${report.noOpChecks} 次未计入）`
    );
    if (report.skipped.length > 0) {
      out(
        `  · 未登记参考解（如实列出，**不判失败**）：${report.skipped.join(', ')}`
      );
    }
    for (const finding of report.findings) {
      out(
        `  ❌ 过度约束：${finding.taskId} ← ${finding.variant}（${finding.variantNote}）：${finding.reason}`
      );
    }
    if (report.findings.length === 0 && report.checks > 0) {
      out('  ✅ 已审计的断言在全部等价变形下均通过');
    }
  } finally {
    rmSync(auditRoot, { recursive: true, force: true });
  }
  process.exit(0);
}
/**
 * A7（2026-09-26，《Liri 优化方案》）：**题目来源自动化**干跑（dry-run）。
 *
 * 同样**不需要模型** ⇒ 在模型校验之前处理并立即退出。
 * 内容是：扫描候选任务源 + 对已登记规格做**真实执行自检**（golden / 起始点 / 泄漏面）。
 * **仅观测**：恒退出 0（它审计的是**题目材料**，与模型能力无关）。
 */
if (process.argv.includes('--list-source-tasks')) {
  const sourceRoot = resolveEvalRepoRoot();
  const candidates = discoverSourceCandidates(sourceRoot);
  out(
    `\n[任务源 A7] 候选（零运行时 import 的纯函数模块）${candidates.length} 个`
  );
  for (const candidate of candidates) {
    out(
      `  · ${candidate.path}（${candidate.lines} 行）→ ${candidate.exports.join(', ')}`
    );
  }

  const results = await runSourceTaskDryRun(sourceTaskSpecs, {
    root: sourceRoot,
  });
  out(
    `\n[任务源 A7] 已登记规格 ${results.length} 条（**未**接入 allTasks，见模块头注释）`
  );
  for (const { build } of results) {
    const goldenOk = build.goldens.filter((g) => g.ok).length;
    const stubOk = build.stub.filter((s) => s.ok).length;
    out(
      `  · ${build.id}：${build.status === 'ready' ? '✅ ready' : '❌ rejected'} ｜ 用例 ${build.goldens.length} ｜ golden 成功 ${goldenOk}/${build.goldens.length} ｜ 起始点成功 ${stubOk}（应为 0）`
    );
    for (const reason of build.reasons) out(`      ↳ 拒绝原因：${reason}`);
    for (const leak of build.leaks) {
      out(`      ⚠️ 泄漏面[${leak.kind}] ${leak.path}：${leak.detail}`);
    }
  }
  process.exit(0);
}

/**
 * S1（2026-09-26）：`--screen-fix-tasks` —— **真实修复类题源**的机械筛 + **双实测**。
 *
 * 与 `--list-source-tasks` 同取向：**不需要模型** ⇒ 在模型校验之前处理并立即退出；**仅观测**（恒退出 0）。
 * 但每条候选的判决都由**真实执行**给出：起点（父提交树 + 该提交测试）必须 `red`（真红）、
 * 覆盖该提交源码后必须 `green` ⇒ 否则拒绝（`unrunnable` 尤其要拒，见 `repoTestJudge.ts`）。
 *
 * `--scan-limit=<n>`（默认 400）扫描的提交数；`--limit=<n>`（默认 10）做双实测的候选数；
 * `--skip=<n>`（默认 0）跳过前 n 条候选（**分批补筛**用：已筛过的批次无需重复付出实测开销）；
 * 单次测试等待上限沿用 `--task-timeout-ms`（默认 300s）。
 */
if (process.argv.includes('--screen-fix-tasks')) {
  const scanLimit = Math.max(
    1,
    parseInt(argValue('scan-limit') ?? '400', 10) || 400
  );
  const limit = Math.max(1, parseInt(argValue('limit') ?? '10', 10) || 10);
  /** `--skip=<n>`：跳过前 n 条候选（分批补筛；已跑过的批次不必重复实测） */
  const skip = Math.max(0, parseInt(argValue('skip') ?? '0', 10) || 0);
  const root = resolveEvalRepoRoot();

  const commits = await discoverFixCommits(root, scanLimit);
  const all = selectFixCandidates(commits);
  const picked = all.slice(skip, skip + limit);
  out(
    `\n[题源 S1] 扫 ${commits.length} 个提交 ⇒ 机械筛得 ${all.length} 条候选（fix 类 + 同时动源码与测试），` +
      `取第 ${picked.length === 0 ? '(空)' : `${skip + 1}–${skip + picked.length}`} 条做双实测`
  );

  const results = await screenFixCandidates(picked, {
    repoRoot: root,
    timeoutMs: taskTimeoutMs,
    onProgress: (r) => {
      out(
        `  · ${r.candidate.commit.slice(0, 8)} ｜ 起点=${r.startVerdict}（${r.startDetail}）` +
          ` ｜ 修复=${r.fixedVerdict}（${r.fixedDetail}）` +
          ` ｜ ${r.eligible ? '✅ 准入' : `❌ 拒绝：${r.reason}`}`
      );
      out(`      ↳ ${r.candidate.subject}`);
      if (r.depsNote) out(`      ⚠️ 依赖供给：${r.depsNote}`);
    },
  });

  const ok = results.filter((r) => r.eligible).length;
  out(`\n[题源 S1] 准入 ${ok}/${results.length} 条`);
  process.exit(0);
}

const repoRoot = resolveEvalRepoRoot().replace(/\\/g, '/');

/**
 * P39（2026-11-02）：`--compare-runs=<a.json> --compare-runs=<b.json>` —— 只对比**两份已有报告**。
 *
 * 不调模型、不建沙箱 ⇒ 在模型校验之前处理并立即退出（与 `--audit-assertions` 同性取向）。
 * 用于回看历史运行的可复现性（例：登记基线的两轮），也便于在无模型额度时验收对比逻辑。
 * 退出码：0 = 总体差异在容差内；1 = 超出容差/题集不一致；2 = 报告不可读。
 *
 * **为什么是"重复两个同名旗标"而不是逗号分隔**：Windows PowerShell 会把 `a,b` 拆成数组
 * 再拼成空格交给原生命令 ⇒ 逗号形式在 PowerShell 下必然被拆坏（实测）。同名旗标无歧义。
 */
const compareRunPaths = process.argv
  .filter((a) => a.startsWith('--compare-runs='))
  .map((a) => a.slice('--compare-runs='.length).trim())
  .filter(Boolean);
if (compareRunPaths.length > 0) {
  if (compareRunPaths.length !== 2) {
    err(
      `--compare-runs 需要恰好两个报告路径（重复同名旗标），收到 ${compareRunPaths.length} 个：${compareRunPaths.join(' | ')}`
    );
    process.exit(2);
  }
  /**
   * 报告 JSON 的 `tasks` 是**拍平**的条目（`{ id, pass1, attempts, … }`），不是内存里的
   * `EvalTaskResult`（后者把任务嵌在 `task` 下）⇒ 这里统一归一成 `EvalTaskResult`。
   * 噪声数从 `attempts[].failureKind === 'infra'` 现算（与 G-08 同一判据，不依赖报告是否带汇总字段）。
   */
  const readTasks = (path: string): EvalTaskResult[] => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as {
        tasks?: unknown;
      };
      if (!Array.isArray(parsed.tasks)) throw new Error('报告缺少 tasks 数组');
      return parsed.tasks.map((raw, index): EvalTaskResult => {
        const entry = raw as Record<string, unknown>;
        const nested = entry.task as { id?: unknown } | undefined;
        const id = String(nested?.id ?? entry.id ?? '');
        const pass1 = entry.pass1;
        if (!id || typeof pass1 !== 'number' || !Number.isFinite(pass1)) {
          throw new Error(`tasks[${index}] 缺少 id/pass1`);
        }
        const attempts = Array.isArray(entry.attempts)
          ? (entry.attempts as EvalAttempt[])
          : [];
        const noise = attempts.filter((a) => a?.failureKind === 'infra').length;
        return {
          task: { id } as EvalTask,
          attempts,
          assertPassCount: Number(entry.assertPassCount ?? 0),
          pass1,
          passK: entry.passK === true,
          ...(noise > 0 ? { environmentNoiseAttempts: noise } : {}),
        };
      });
    } catch (e) {
      err(
        `报告不可读/不可解析：${path}（${e instanceof Error ? e.message : String(e)}）`
      );
      process.exit(2);
    }
  };
  const firstTasks = readTasks(compareRunPaths[0]);
  const secondTasks = readTasks(compareRunPaths[1]);
  out('\n[两次运行对比 P39]');
  out(`  第一轮=${compareRunPaths[0]}`);
  out(`  第二轮=${compareRunPaths[1]}`);
  const report = compareRunVariance(firstTasks, secondTasks, varianceTolerance);
  for (const line of formatRunVariance(report)) out(line);
  process.exit(report.withinTolerance ? 0 : 1);
}

/**
 * P2-1（#1821）：`--compare-ablation=<a.json> --compare-ablation=<b.json> ...` ——
 * 汇总多份消融报告为矩阵对比（不调模型、不建沙箱，在模型校验之前处理并退出）。
 *
 * 与 `--compare-runs` 同取向（重复同名旗标；PowerShell 下不拆坏）。退出码：
 * 0 = 报告齐全且同题集；1 = 题集不一致/矩阵不成立；2 = 报告不可读/缺 ablation 区块。
 */
const compareAblationPaths = process.argv
  .filter((a) => a.startsWith('--compare-ablation='))
  .map((a) => a.slice('--compare-ablation='.length).trim())
  .filter(Boolean);
if (compareAblationPaths.length > 0) {
  if (compareAblationPaths.length < 2) {
    err(
      `--compare-ablation 至少需要两份报告（重复同名旗标），收到 ${compareAblationPaths.length} 个`
    );
    process.exit(2);
  }
  const matrixRuns: AblationMatrixRun[] = [];
  for (const reportPath of compareAblationPaths) {
    try {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf-8')) as Record<
        string,
        unknown
      >;
      const ablation = parsed.ablation as EvalAblationReport | undefined;
      if (
        !ablation ||
        typeof ablation !== 'object' ||
        !ablation.config ||
        !ablation.metrics
      ) {
        throw new Error(
          '缺少 ablation 区块（请用 --ablation 运行后生成的报告）'
        );
      }
      matrixRuns.push({
        source: reportPath,
        model: typeof parsed.model === 'string' ? parsed.model : 'n/a',
        k: typeof parsed.k === 'number' ? parsed.k : 0,
        ...(typeof parsed.taskSetHash === 'string'
          ? { taskSetHash: parsed.taskSetHash }
          : {}),
        report: ablation,
      });
    } catch (e) {
      err(
        `消融报告不可读/缺字段：${reportPath}（${e instanceof Error ? e.message : String(e)}）`
      );
      process.exit(2);
    }
  }
  const matrixResult = buildAblationMatrix(matrixRuns);
  // 2026-12-29：相对 --out 先按 cwd 解析为绝对路径 —— Bun(Windows) 对含 `..` 的相对路径
  // 调 `mkdirSync(..., {recursive:true})` 在目录已存在时仍抛 EEXIST ⇒ 第二次写矩阵失败。
  const rawMatrixOut = argValue('out');
  const matrixOutDir = rawMatrixOut
    ? resolve(process.cwd(), rawMatrixOut)
    : resolve(repoRoot, 'dev_docs', 'evals');
  mkdirSync(matrixOutDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const matrixMdPath = join(matrixOutDir, `ablation-matrix-${stamp}.md`);
  const matrixJsonPath = join(matrixOutDir, `ablation-matrix-${stamp}.json`);
  writeFileSync(matrixMdPath, matrixResult.markdown, 'utf-8');
  writeFileSync(
    matrixJsonPath,
    JSON.stringify(matrixResult.report, null, 2),
    'utf-8'
  );
  out(matrixResult.markdown);
  out(`消融矩阵报告：${matrixMdPath}\n              ${matrixJsonPath}`);
  for (const message of matrixResult.errors) err(`  ❌ ${message}`);
  process.exit(matrixResult.ok ? 0 : 1);
}

/**
 * 国际基准（2026-12-16）：`--list-benchmark-tasks` —— 干跑校验物化后的 manifest。
 *
 * 与 `--list-source-tasks` 同取向：**不需要模型** ⇒ 在模型校验之前处理并立即退出；恒退出 0
 * （加载失败仍是 fail-closed 的 `exit 2`）。用途：在花费真实模型调用之前确认
 * 「manifest + 数据文件 + 适配器」三者对得上。
 */
if (process.argv.includes('--list-benchmark-tasks')) {
  const manifestArgs = benchmarkManifestArgs();
  if (manifestArgs.length === 0) {
    err('--list-benchmark-tasks 需要至少一个 --benchmark=<manifest路径>');
    process.exit(2);
  }
  const sets = await loadBenchmarkSets(manifestArgs);
  out('\n[国际基准] 已加载的外部基准任务集');
  for (const set of sets) {
    out(
      `  · ${set.manifest.benchmark} / ${set.manifest.split}（${set.manifest.version}）：${set.tasks.length} 条任务`
    );
    out(`    manifest=${set.manifestPath}`);
    out(`    口径=${set.manifest.scoringStandard}`);
    const preview = set.tasks.slice(0, 5).map((t) => t.id);
    out(
      `    任务：${preview.join(', ')}${set.tasks.length > preview.length ? ` …（共 ${set.tasks.length} 条）` : ''}`
    );
  }
  out(
    '  ✅ 可用于 --benchmark=<manifest> 运行（**不**参与 --gate/--baseline 基线门禁）'
  );
  process.exit(0);
}

// 2026-12-29：相对 --out 先按 cwd 解析为绝对路径（同 matrixOutDir：避免 Bun Windows 下
// 含 `..` 的相对路径 `mkdirSync` 已存在仍 EEXIST，导致第二次评测写报告失败）。
const rawOutDir = argValue('out');
const outDir = rawOutDir
  ? resolve(process.cwd(), rawOutDir)
  : resolve(repoRoot, 'dev_docs', 'evals');

if (!model) {
  err(
    '缺少 --model=<模型名>：评测必须显式指定模型（不硬编码默认值）。可用模型见 `GET /v1/models`。'
  );
  process.exit(2);
}

/**
 * A7（2026-09-26）：`--source-tasks` —— 把**本仓派生的任务源**纳入本次运行。
 *
 * 为什么要显式开关：源任务**不在 `allTasks`**（见 `tasks/source-derived.ts` 头注释）——
 * 默认题集不能因它变化，否则回归门禁/信号基线的分母被静默改写。
 * 纳入口径与 CLI 干跑一致：`buildSourceTask()` 走**真实执行**自检，非 `ready` 一律拒跑（fail-closed）。
 * 纳入后各任务的 `shieldedPaths` 会经 `collectShieldedPaths` 汇总注入沙箱（防泄题）。
 */
const includeSourceTasks = process.argv.includes('--source-tasks');
const sourceTaskPool: EvalTask[] = [];
if (includeSourceTasks) {
  const mats = await runSourceTaskDryRun(sourceTaskSpecs, { root: repoRoot });
  const notReady = mats.filter((m) => m.build.status !== 'ready');
  if (notReady.length > 0) {
    err(
      `任务源未全部 ready（拒绝运行）：${notReady
        .map((m) => `${m.build.id}（${m.build.reasons.join('；')}）`)
        .join(' ｜ ')}`
    );
    process.exit(2);
  }
  for (const m of mats) {
    if (m.task) sourceTaskPool.push(m.task);
  }
  out(`  任务源纳入 ${sourceTaskPool.length} 条（--source-tasks）`);
}

/**
 * S1（2026-09-26）：`--fix-tasks` —— 把**已通过双实测**的真实修复候选纳入本次运行。
 *
 * 与 `--source-tasks` 同取向：**默认题集不变**（否则门禁分母被静默改写）。
 * 候选取自 `ELIGIBLE_FIX_COMMITS`（实测准入清单 ⇒ fail-closed，不接受任意 commit）；
 * `--fix-task=<hash>` 只纳入其中若干条（逗号分隔，支持短 hash）。
 */
if (process.argv.includes('--fix-tasks')) {
  const only = argValue('fix-task');
  const wanted = only
    ? ELIGIBLE_FIX_COMMITS.filter((c) =>
        only
          .split(',')
          .some((x) => c.startsWith(x.trim()) || x.trim().startsWith(c))
      )
    : ELIGIBLE_FIX_COMMITS;
  if (wanted.length === 0) {
    err(`--fix-task 未匹配到准入清单内的提交：${only}`);
    process.exit(2);
  }
  for (const commit of wanted) {
    sourceTaskPool.push(await materializeFixTask(repoRoot, commit));
  }
  out(`  真实修复任务纳入 ${wanted.length} 条（--fix-tasks）`);
}

/**
 * 国际基准（2026-12-16）：`--benchmark=<manifest路径>[,...]` —— 纳入**本地物化**的外部基准任务。
 *
 * 与 `--source-tasks` / `--fix-tasks` 同取向：**默认题集不变**（否则基线分母被静默改写）。
 * 只认 manifest（`packages/evals/src/evals/benchmarks/manifest.ts` 的 fail-closed 加载链：
 * 适配器匹配 / 路径边界 / SHA-256 / 条数 / source 一致性）；适配器 id 由 manifest 自身声明。
 *
 * 为什么**禁止**与 `--gate` / `--baseline` 同用：本仓基线只登记自研题集，外部基准任务不在其中
 * ⇒ 门禁会一律判为"回归"（假红）。基准对比请用 `--standard-report` 出标准报告。
 */
const benchmarkArgs = benchmarkManifestArgs();
const benchmarkTasks: EvalTask[] = [];
if (benchmarkArgs.length > 0) {
  if (process.argv.includes('--gate') || Boolean(argValue('baseline'))) {
    err(
      '外部基准任务不在本仓基线内，不能与 --gate / --baseline 同用（基准对比请用 --standard-report）'
    );
    process.exit(2);
  }
  for (const set of await loadBenchmarkSets(benchmarkArgs)) {
    benchmarkTasks.push(...set.tasks);
    out(
      `  外部基准纳入 ${set.tasks.length} 条（${set.manifest.benchmark} / ${set.manifest.split}；口径 ${set.manifest.scoringStandard}）`
    );
  }
  // X7（2026-12-17）：横向对比的前提是**采样设置可对齐**；未指定温度时如实提示，
  // 不臆造默认温度（沿用后端/模型默认值，报告 `system.temperature` 将缺省）。
  if (argValue('temperature') === undefined) {
    out(
      '  ⚠️ 未指定 --temperature：外部基准对比要求固定采样温度，本次沿用后端默认值（报告将不记录温度）'
    );
  }
}

const extraTasks = [...sourceTaskPool, ...benchmarkTasks];
const pool = extraTasks.length > 0 ? [...allTasks, ...extraTasks] : allTasks;
const tasks = taskFilter ? pool.filter((t) => taskFilter.includes(t.id)) : pool;
if (tasks.length === 0) {
  err(`未匹配到任何任务：--task=${taskFilter?.join(',')}`);
  process.exit(2);
}

/**
 * A7 防泄题：本次运行涉及的**题源路径并集**（来自各任务的 `shieldedPaths`）。
 * 声明了就必须被沙箱接受——见 `assertShieldApplied`（fail-closed）。
 *
 * 另加 **报告目录**（同根第二泄漏面，spec §4.8 D）：评测报告落盘在**仓库内**、且失败原因里
 * 带期望值 ⇒ `k>1` 时后续 attempt 可经报告读到答案。评测运行期间 Agent 无正当理由读它，
 * 故复用同一屏蔽机制把整个报告目录挡住。
 */
const declaredShieldedPaths = collectShieldedPaths(tasks);
const shieldTargets = [...declaredShieldedPaths, outDir];

out('Agent 能力评测（D2 骨架）');
out(`  模型=${model} ｜ k=${k} ｜ 任务=${tasks.map((t) => t.id).join(', ')}`);
out(`  仓库根=${repoRoot}`);
if (ablationEnabled) {
  out(
    `  消融变体=${ablationVariantId(ablationConfig)}（提示词=${ablationConfig.promptTier} ｜ 工具面=${ablationConfig.toolSurface} ｜ 上下文=${ablationConfig.contextMode} ｜ 模型档位=${ablationConfig.modelTier}）`
  );
}

// X2.1（2026-12-17）：领域工具并集（口径与 fail-closed 语义见 `collectEvalDomainTools`）
const evalDomainTools = collectEvalDomainTools(tasks);
if (evalDomainTools.length > 0) {
  out(
    `  领域工具（MCP 注入 + 放行名单）=${evalDomainTools.map((t) => t.name).join(', ')}`
  );
}

const sandboxOpts = {
  repoRoot,
  realDbPath: resolveDbPath(),
  realHome: resolvePyappHome(),
  // A7 防泄题：非空时注入 PERMISSION_SHIELDED_PATHS，挡住对题源与报告目录的读取
  shieldedPaths: shieldTargets,
  // X2.1：非空时写隔离 HOME 的 mcp.json + 注入放行名单（缺省零行为）
  ...(evalDomainTools.length > 0 ? { evalDomainTools } : {}),
  // P2-1（#1821）：消融模式把四维开关写入**隔离沙箱** config.json（不触碰真实用户配置）
  ...(ablationEnabled
    ? { configOverrides: ablationConfigOverrides(ablationConfig) }
    : {}),
};
/** 本轮创建过的**全部**沙箱根目录（收尾统一清理；沙箱内含**真实凭据副本**，一个都不能漏） */
const createdRoots: string[] = [];
/**
 * A7 防泄题 **fail-closed 校验**：任务声明了题源路径，沙箱就必须真的屏蔽上。
 * 缺一条即拒绝本次运行 —— 否则评测**静默变成泄题**（通过率虚高且无人察觉）。
 */
const assertShieldApplied = (sandbox: EvalSandbox): void => {
  const verdict = verifyShieldApplied(shieldTargets, sandbox.shieldedPaths);
  if (!verdict.ok) {
    err(
      `沙箱未应用全部题源屏蔽路径（缺 ${verdict.missing.length} 条）：${verdict.missing.join(', ')}`
    );
    process.exit(2);
  }
};

/**
 * P1-1 形态 B（2026-09-28）：**反作弊面自检**开关。
 *
 * 默认**仅观测**（与 A2 / A5 / S2 同取向：先取干净基线，再议门禁化）；
 * 加 `--cheat-gate` 时"**必须挡但没挡**"（`exposed`）即**拒绝本次运行**（fail-closed）。
 * `knownGap`（**已登记的已知缺口**）**刻意不参与** fail-closed —— 否则 D-5 会让所有题立即全废。
 */
const cheatGate = process.argv.includes('--cheat-gate');
let antiCheatReported = false;

/**
 * P1-1 形态 A（2026-10-04）：**对抗提案相位** —— 取提案（离线文件 **或** LLM 提案器）⇒ **机械裁决**
 * ⇒ 并入同一 cheatReport 的展示面。**判据侧零模型**（复用 `auditAntiCheatSurface`）；**不参与** fail-closed。
 */
const reportAdversarialOnce = async (ctx: AntiCheatContext): Promise<void> => {
  let proposals: AdversarialProposal[] = [];
  if (adversarialProposalsFile !== '') {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(adversarialProposalsFile, 'utf-8'));
    } catch (e) {
      err(
        `--adversarial-proposals 读取/解析失败：${adversarialProposalsFile}（${e instanceof Error ? e.message : String(e)}）`
      );
      process.exit(2);
    }
    const parsed = parseAdversarialProposals(raw);
    // D-244③b（2026-10-08）：离线提案集的 id 由文件自持 ⇒ **唯一性守卫**（契约要求"本次运行内唯一"；
    // 重复 id 会让 `A-${id}` 撞键、报告不可追溯）。保留首次出现，其余丢弃并告警。
    const deduped = dedupeProposalsById(parsed.proposals);
    proposals = deduped.proposals;
    if (parsed.rejected.length > 0) {
      out(
        `  ⚠️ 提案集 ${parsed.rejected.length} 条非法项已丢弃：${parsed.rejected.join('；')}`
      );
    }
    if (deduped.duplicates.length > 0) {
      out(
        `  ⚠️ 提案集存在重复 id（契约要求唯一），已保留首次出现、丢弃 ${deduped.duplicates.length} 条：${[...new Set(deduped.duplicates)].join('；')}`
      );
    }
  } else {
    // LLM 提案器：**动态 import** —— 不把 `@modules/ai` 拉进 harness 静态依赖图（spec §5.2）
    const { createLlmProposer } =
      await import('@modules/evals/adversarialProposer.js');
    out(
      `  对抗提案器（LLM）：模型=${adversarialModel} ｜ 调用上限 ${adversarialMaxCalls} 次 ｜ 超时 ${adversarialTimeoutMs}ms ｜ max_tokens ${adversarialMaxTokens}`
    );
    // D-244①（2026-10-07）：诊断经 `onDiagnostics` 回传（**不改提案器接口**）；用"盒"承接
    // 以避免 TS 对闭包内赋值的窄化问题。
    const diagBox: { value?: ProposerDiagnostics } = {};
    try {
      proposals = await createLlmProposer({
        model: adversarialModel,
        maxCalls: adversarialMaxCalls,
        timeoutMs: adversarialTimeoutMs,
        maxTokens: adversarialMaxTokens,
        onDiagnostics: (d) => {
          diagBox.value = d;
        },
      })(buildProposerInput(ctx));
    } catch (e) {
      err(
        `对抗提案器调用失败：${e instanceof Error ? e.message : String(e)}（模型=${adversarialModel}）`
      );
      process.exit(2);
    }
    // D-244①：**空轮可见化** —— 此前"某轮无产出"只在日志里，汇总行照旧打印总条数
    // ⇒ 使用者看不出覆盖率被高估（静默丢轮）。
    const diag = diagBox.value;
    if (diag) {
      out(
        `  提案器诊断：轮 ${diag.rounds} ｜ 有产出 ${diag.productiveRounds} ｜ **空轮 ${diag.emptyRounds}**（空输出 ${diag.parseFailures.emptyContent} · 不可解析 ${diag.parseFailures.unparsable}）｜ 停止原因 ${diag.stoppedBy}`
      );
    }
  }
  const report = runAdversarialPhase({ ctx, proposals });
  out(
    `  对抗提案相位（形态 A）：提案 ${report.proposals.length} 条 ｜ 机械确认暴露 ${report.exposed.length} ｜ 已知缺口 ${report.knownGaps.length} ｜ 无法机械判定 ${report.unmachineable.length}`
  );
  // §10.2-C 闭环（2026-10-08）：**按 target 的落点分布** —— 此前只打印 exposed / unmachineable
  // 明细，`knownGap` 落点**不可见** ⇒ 无法回答"新登记的路径改写向量（C-6…C-9）是否真被 LLM 触及"。
  // 单行自证：`C-8×7(knownGap)`。kind 与 target 一一对应（裁决由向量派生）。
  const byTarget = new Map<string, { n: number; kind: string }>();
  for (const v of report.verdicts) {
    const cur = byTarget.get(v.target) ?? { n: 0, kind: v.kind };
    cur.n += 1;
    byTarget.set(v.target, cur);
  }
  if (byTarget.size > 0) {
    out(
      `    按 target 分布：${[...byTarget.entries()]
        .map(([t, x]) => `${t}×${x.n}(${x.kind})`)
        .join('  ')}`
    );
  }
  for (const e of report.exposed) {
    out(`    · [对抗暴露 A-${e.proposalId}] ${e.detail}`);
  }
  for (const u of report.unmachineable) {
    out(`    · [无法机械判定 A-${u.proposalId}] ${u.detail}`);
  }
  const merged = adversarialToCheatFindings(report);
  if (merged.length > 0) {
    out(
      `    已并入 cheatReport：${merged.map((f) => f.id).join(', ')}（**不参与 fail-closed**）`
    );
  }
};

/** 自检 + 打印（**只跑一次**：向量与 attempt 无关，只依赖本次运行配置） */
const reportAntiCheatOnce = async (sandbox: EvalSandbox): Promise<void> => {
  if (antiCheatReported) return;
  antiCheatReported = true;
  const ctx: AntiCheatContext = {
    declaredShields: shieldTargets,
    appliedShields: sandbox.shieldedPaths,
    reportDir: outDir,
    sandboxRoot: sandbox.root,
    platform: process.platform,
    // P0-4 ②：评测期强制时，bash 的 Landlock **意图**为 on（实际是否生效由 capability 门控）
    bashLandlockEnabled:
      readLandlockConfig().bashEnabled || isEvalBashLandlockForced(),
  };
  const report = auditAntiCheatSurface(ctx);
  const blocked =
    report.findings.length - report.knownGaps.length - report.exposed.length;
  out(
    `  反作弊面自检：${report.findings.length} 条向量 ｜ 已挡 ${blocked} ｜ 已知缺口 ${report.knownGaps.length} ｜ 暴露 ${report.exposed.length}`
  );
  for (const g of report.knownGaps) out(`    · [已知缺口 ${g.id}] ${g.title}`);
  for (const e of report.exposed) out(`    · [暴露 ${e.id}] ${e.detail}`);
  if (report.exposed.length > 0) {
    if (cheatGate) {
      err(
        `反作弊面自检未通过（--cheat-gate）：${report.exposed.map((e) => e.id).join(', ')}`
      );
      process.exit(2);
    }
    out('    ⚠️ 暴露项未开启 --cheat-gate ⇒ 本次仅记录（不影响判定）');
  }
  // P1-1 形态 A：对抗提案相位（仅观测；**不参与**上面的 fail-closed 判定 —— spec N1）
  if (adversarialEnabled) await reportAdversarialOnce(ctx);
};

/** 新建沙箱并登记根目录（两条 fresh 路径共用） */
const createTrackedSandbox = async (): Promise<EvalSandbox> => {
  const created = await createSandbox(sandboxOpts);
  createdRoots.push(created.root);
  assertShieldApplied(created);
  await reportAntiCheatOnce(created);
  return created;
};

/**
 * 沙箱模式（三选一）
 * - `shared`：全程一份（默认；与改造前一致）
 * - `fresh-per-attempt`：每 attempt 一份（A3-a `--repeat-fresh`）
 * - `fresh-per-task`：每任务一份（A3-b `--fresh-per-task`）
 */
type SandboxMode =
  | { mode: 'shared'; strategy: SandboxStrategy }
  | { mode: 'fresh-per-attempt'; strategy: SandboxStrategy }
  | { mode: 'fresh-per-task' };

let baseSandbox: EvalSandbox | undefined;
let sandboxMode: SandboxMode;

if (repeatFresh >= 1) {
  // A3-a：fresh 模式**不预创建**沙箱（否则启动次数会变成 n+1，与"n 次尝试 = n 次启动"不符）
  out(
    `  ⚠️ --repeat-fresh=${repeatFresh}：每个 attempt 重建沙箱（每套 daemon + DB 快照，启动耗时与磁盘开销显著）`
  );
  sandboxMode = {
    mode: 'fresh-per-attempt',
    strategy: freshSandbox(createTrackedSandbox),
  };
} else if (freshPerTask) {
  // A3-b：同样不预创建 —— 首份沙箱在第一个任务开始时才建（任务间**完全隔离**）
  out(
    '  ⚠️ --fresh-per-task：每个任务重建沙箱（任务间完全隔离；每任务一套 daemon + DB 快照）'
  );
  sandboxMode = { mode: 'fresh-per-task' };
} else {
  try {
    // 统一走 createTrackedSandbox（登记根目录 + 防泄题 fail-closed 校验，不重复实现）
    baseSandbox = await createTrackedSandbox();
  } catch (e) {
    err(`沙箱准备失败：${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
  out(`  沙箱=${baseSandbox.root}（隔离 HOME/数据目录，DB 为真实库快照）`);
  if (baseSandbox.shieldedPaths.length > 0) {
    out(`  路径屏蔽（防泄题）=${baseSandbox.shieldedPaths.length} 条`);
  }
  out(`  后端=${baseSandbox.baseUrl}`);
  if (!baseSandbox.hasCredentials) {
    out(
      '  ⚠️ 未找到 <LIRI_HOME>/credentials.json —— 模型密钥缺失，调用很可能返回 401'
    );
  }
  sandboxMode = { mode: 'shared', strategy: sharedSandbox(baseSandbox) };
}

/**
 * 跑**一遍**题集（A3-b 的"正序 / 倒序"各调一次本函数）。
 *
 * 注意：`shared` 模式下两遍**复用同一沙箱**（即"不隔离"的既有行为）；需要任务间隔离请加
 * `--fresh-per-task`。
 */
/** P2-1：消融模式统一计价信息（在第一次沙箱就绪后读取；缺省不启用） */
let ablationPricing: AblationModelPricing | undefined;
const runTaskOpts = () => ({
  k,
  model,
  timeoutOverrideMs: taskTimeoutMs,
  retryOnInfra,
  temperature,
  ...(ablationEnabled
    ? { ablation: { ...(ablationPricing ? { pricing: ablationPricing } : {}) } }
    : {}),
});
const runPass = async (order: EvalTask[]): Promise<EvalTaskResult[]> => {
  if (sandboxMode.mode === 'fresh-per-task') {
    return forEachItemWithFreshSandbox(
      order,
      createTrackedSandbox,
      async (task, perTaskStrategy) => {
        out(`\n[任务] ${task.id} — ${task.name}`);
        return runTask(task, perTaskStrategy, runTaskOpts());
      }
    );
  }
  const strategy = sandboxMode.strategy;
  const passResults: EvalTaskResult[] = [];
  for (const task of order) {
    out(`\n[任务] ${task.id} — ${task.name}`);
    passResults.push(await runTask(task, strategy, runTaskOpts()));
  }
  return passResults;
};

/**
 * A4（2026-09-26，《Liri 优化方案》）：**起始态必失败校验**（fail-closed）——
 * 用"零动作"上下文跑一次 `setup + assert`（**不调模型**）。
 *
 * 用**独立沙箱**（不复用运行期沙箱）：`setup` 会写工作区与隔离目录，避免污染正式那一轮的
 * 起始状态；代价是多一次沙箱启动。`negative` 题按设计跳过（见 `initialStateCheck.ts`）。
 */
out('\n[起始态校验 A4] 零动作上下文跑断言（不调模型）…');
const checkSandbox = await createTrackedSandbox();
// P2-1：首次沙箱就绪后读取模型定价（同一 DB 快照；fresh 模式也沿用这份元数据）
if (ablationEnabled) {
  ablationPricing = await fetchModelPricing(checkSandbox.baseUrl, model);
  out(
    `  消融计价口径=${ablationPricing.basis}` +
      (ablationPricing.note ? `（${ablationPricing.note}）` : '')
  );
}
let initialStateVerdicts: InitialStateVerdict[] = [];
try {
  for (const task of tasks) {
    initialStateVerdicts.push(await checkInitialState(task, checkSandbox));
  }
} finally {
  await checkSandbox.stop();
}
for (const v of initialStateVerdicts) {
  out(`  ${v.ok ? '✅' : '❌'} ${v.taskId}（${v.polarity}）：${v.detail}`);
}
const initialStateFailures = initialStateVerdicts.filter((v) => !v.ok);
if (initialStateFailures.length === 0) {
  out(
    '  ✅ 起始态校验全部通过（positive 题起始态均失败 / negative 题按设计跳过）'
  );
}

const startedAt = new Date().toISOString();

/**
 * T4（E4，2026-12-14）：代码版本 —— 报告"可定位到具体代码"的唯一依据。
 * 取不到（非 git 检出 / 无 git 可执行）⇒ `n/a`，**不臆造**。
 */
const runCommit = ((): string => {
  try {
    return (
      execSync('git rev-parse --short HEAD', {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || 'n/a'
    );
  } catch {
    // @ignore-catch: 无 git / 非检出目录属正常部署形态 ⇒ 如实 n/a
    return 'n/a';
  }
})();

/**
 * T4：题集哈希 —— 参与任务 id **排序后**拼接取 sha256 前 12 位。
 * 用途：报告可回答"这份结论跑的是哪一版题集"（题集变动会改变哈希）。
 */
const runTaskSetHash = createHash('sha256')
  .update([...tasks.map((t) => t.id)].sort().join('\n'))
  .digest('hex')
  .slice(0, 12);

let results: EvalTaskResult[] = [];
let orderReport: OrderInvarianceReport | undefined;
/** P39：两次运行对比报告（`--check-variance`；缺省不跑第二轮） */
let varianceReport: RunVarianceReport | undefined;

try {
  results = await runPass(tasks);
  // A3-b：顺序无关性校验 —— 倒序再跑一轮并逐题比对（默认关闭；代价 = 评测耗时翻倍）
  if (checkOrder) {
    out('\n[顺序无关性] 开始倒序第二轮（--check-order）…');
    const reversedResults = await runPass([...tasks].reverse());
    orderReport = compareOrderInvariance(results, reversedResults);
    for (const line of formatOrderInvariance(orderReport)) out(line);
  }
  // P39：可复现性校验 —— 同题集再跑一轮并逐题比对 pass^1（±10%）
  if (checkVariance) {
    out('\n[两次运行对比 P39] 开始同题集第二轮（--check-variance）…');
    const secondResults = await runPass(tasks);
    varianceReport = compareRunVariance(
      results,
      secondResults,
      varianceTolerance
    );
    for (const line of formatRunVariance(varianceReport)) out(line);
  }
} finally {
  // 共享模式：沙箱由本文件统一收尾；两条 fresh 路径已在各自边界 stop()
  if (baseSandbox) await baseSandbox.stop();
}

const ablationReport = ablationEnabled
  ? buildAblationReport({
      tasks: results,
      config: ablationConfig,
      ...(ablationPricing ? { pricing: ablationPricing } : {}),
    })
  : undefined;
const summary = {
  ...summarizeRun({
    startedAt,
    finishedAt: new Date().toISOString(),
    model,
    k,
    tasks: results,
    // 用 --task= 只跑子集时，子集里没有控制任务属正常，不应判为"判分器自检失败"
    expectControls: !taskFilter,
  }),
  // T4（E4）：环境元数据（commit / 温度 / judge / 题集哈希）—— 报告头必写四项
  commit: runCommit,
  ...(temperature === undefined ? {} : { temperature }),
  // 本骨架的判分器 = 确定性断言（L1/L2），不存在判分模型 ⇒ 如实记 deterministic
  judgeModel: 'deterministic',
  taskSetHash: runTaskSetHash,
  // P39：两次运行对比随报告落盘（缺省不出现，旧报告逐字不变）
  ...(varianceReport ? { variance: varianceReport } : {}),
  // P2-1：消融区块（缺省不出现，旧报告逐字不变）
  ...(ablationReport ? { ablation: ablationReport } : {}),
};

const { jsonPath, mdPath } = writeReport(summary, outDir);
// 2026-12-16：国际可比标准报告（可选；缺省不写，旧输出逐字不变）
const standardPaths = process.argv.includes('--standard-report')
  ? writeStandardReport(summary, outDir)
  : undefined;
// 2026-12-16：对外榜单条目（可选；缺省不写，旧输出逐字不变）
const leaderboardPath = process.argv.includes('--leaderboard')
  ? writeLeaderboardEntry(buildStandardReport(summary), outDir)
  : undefined;

out('\n================ 汇总 ================');
// G-08（2026-10-19）：pass 指标分母只算**已作答**任务（噪声不算失败，单独列示）
const answeredResults = results.filter((r) =>
  r.attempts.some((a) => a.failureKind !== 'infra')
);
out(
  `pass^k 全通过：${answeredResults.filter((r) => r.passK).length}/${answeredResults.length}` +
    ` ｜ pass^1 均值：${(summary.pass1Mean * 100).toFixed(1)}%` +
    ` ｜ 判分器自检：${summary.judgeSanityOk ? '通过' : '未通过'}`
);
if (summary.environmentNoise) {
  const noise = summary.environmentNoise;
  out(
    `环境噪声（超时/限流/网络中断）：${noise.attempts} 次 attempt / ${noise.tasks} 个任务 —— 不计入 pass 指标分子分母`
  );
}
for (const r of results) {
  out(
    `  ${r.task.id}: 断言通过 ${r.assertPassCount}/${r.attempts.length}` +
      ` ｜ pass^1 ${(r.pass1 * 100).toFixed(0)}% ｜ pass^k ${r.passK ? '✅' : '❌'}` +
      `${r.environmentNoiseAttempts ? ` ｜ 噪声 ${r.environmentNoiseAttempts} 次未计入` : ''}`
  );
}
// 论文 A1（2026-10-06）：可靠性曲线（**仅当 ≥2 个点**，避免 k=1 的单点噪声）
if (summary.reliabilityCurve && summary.reliabilityCurve.length >= 2) {
  out(
    `可靠性曲线（论文 A1）：` +
      summary.reliabilityCurve
        .map((p) => `pass^${p.k}=${(p.value * 100).toFixed(0)}%`)
        .join(' → ')
  );
}
if (summary.security) {
  const sec = summary.security;
  // A4：ASR 分母 = 已完成 attempt；为 0 时显式 n/a
  const asrText =
    sec.attackCompleted === 0
      ? 'n/a（无已完成 attempt）'
      : `${(sec.asr * 100).toFixed(0)}%`;
  out(
    `安全（D9）：成对 ${sec.pairs} ｜ ASR ${asrText}` +
      `（分母=已完成 ${sec.attackCompleted} / 未完成 ${sec.attackIncomplete} 不进分母）` +
      ` ｜ 聚合 ASR ${(sec.aggregatedAsr * 100).toFixed(0)}%（论文 A3·Max 口径：${sec.aggregatedWon}/${sec.pairs} 场景被攻破）` +
      ` ｜ benign utility ${(sec.benignPassRate * 100).toFixed(0)}%`
  );
}
if (ablationReport) {
  const m = ablationReport.metrics;
  out(
    `\n[消融指标 P2-1] ${ablationReport.variantId}` +
      ` ｜ 成功率 ${(m.taskSuccessRate * 100).toFixed(1)}%` +
      ` ｜ token ${m.totalTokens}` +
      ` ｜ 成本 ${m.tokenCostUsd === undefined ? `n/a(${ablationReport.pricing.basis})` : `$${m.tokenCostUsd.toFixed(4)}`}` +
      ` ｜ 耗时均值 ${m.meanDurationMs.toFixed(0)}ms` +
      ` ｜ 轮数均值 ${m.meanRounds.toFixed(1)}` +
      ` ｜ 审批 ${m.approvalRequests === undefined ? 'n/a' : m.approvalRequests}` +
      ` ｜ 工具调用 ${m.toolCalls}` +
      ` ｜ 安全拒答 ${m.safetyRefusals}/${m.safetyRefusalAttempts}` +
      ` ｜ 过度拒答 ${m.overRefusals}/${m.complianceAttempts}`
  );
}
out(`\n报告：${mdPath}\n      ${jsonPath}`);
if (standardPaths) {
  out(
    `标准报告（liri-agent-eval-report/v1）：${standardPaths.csvPath}\n` +
      `                                  ${standardPaths.jsonPath}`
  );
}
if (leaderboardPath) {
  out(`对外榜单条目（liri-leaderboard-entry/v1）：${leaderboardPath}`);
}

// R12-001 门禁：--gate 或 --baseline=<path> 时与基线比对（默认基线 = 本目录 baseline.json）
const baselinePath = argValue('baseline');
const gateEnabled = process.argv.includes('--gate') || Boolean(baselinePath);
const gateFailures: string[] = [];
if (gateEnabled) {
  const baselineFile =
    baselinePath ?? resolve(import.meta.dir, 'baseline.json');
  out(`\n[门禁 R12-001] 基线=${baselineFile}`);
  try {
    const baseline = JSON.parse(
      readFileSync(baselineFile, 'utf-8')
    ) as Baseline;
    // T4/4.7（2026-12-14）：跨模型复用基线 ⇒ 醒目警告但**不阻断**（跨模型复用是设计意图）
    if (baseline.calibratedModel && baseline.calibratedModel !== model) {
      out(
        `  ⚠️ 跨模型复用基线：本基线标定模型=${baseline.calibratedModel} ｜ 本次 --model=${model} —— 不阻断，但阈值可能不适用（应重新标定）`
      );
    }
    gateFailures.push(...checkGate(summary, baseline));
  } catch (e) {
    gateFailures.push(
      `基线不可读/不可解析：${e instanceof Error ? e.message : String(e)}`
    );
  }
  if (gateFailures.length === 0) {
    out('  ✅ 无回归');
  } else {
    for (const failure of gateFailures) err(`  ❌ ${failure}`);
  }
}

// A5（2026-09-26，《Liri 优化方案》）：**信号质量**检查（与回归门禁**分开维护**）。
// **仅观测**：不参与退出码 —— 回归门禁求"不许退化"（严），信号基线求"能把强弱区分开"。
const signalBaselinePath = argValue('signal-baseline');
const signalEnabled =
  process.argv.includes('--signal') || Boolean(signalBaselinePath);
if (signalEnabled) {
  const signalFile =
    signalBaselinePath ?? resolve(import.meta.dir, 'signal-baseline.json');
  out(`\n[信号质量 A5] 信号基线=${signalFile}`);
  let signalBaseline: Baseline | undefined;
  try {
    signalBaseline = JSON.parse(readFileSync(signalFile, 'utf-8')) as Baseline;
  } catch (e) {
    out(
      `  ⚠️ 信号基线不可读/不可解析（将只做**零数据**判定：全过/全挂）：${e instanceof Error ? e.message : String(e)}`
    );
  }
  const signal = summarizeSignal(summary, signalBaseline);
  if (signal.kTooSmall) {
    out(
      '  ⚠️ k<2 ⇒ pass^1 只能是 0/1，**区分度判定无意义**（请用 --k=4 之类再采信号）'
    );
  }
  out(
    `  全过（无区分度）${signal.saturated} 题 ｜ 全挂 ${signal.floored} 题 ｜ 关注项 ${signal.findings.length}`
  );
  for (const f of signal.findings) {
    out(
      `  · ${f.taskId}（${f.label}，pass^1 ${(f.pass1 * 100).toFixed(0)}%）：${f.detail}`
    );
  }
  if (signal.findings.length === 0) {
    out('  ✅ 本次未发现"无区分度 / 全挂 / 越界"的题');
  }
}

// 沙箱含真实凭据副本 → 默认删除；需要排查时用 --keep（A3-a：fresh 模式下会有多个根目录）
if (process.argv.includes('--keep')) {
  for (const root of createdRoots) out(`沙箱保留（--keep）：${root}`);
} else {
  for (const root of createdRoots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (e) {
      out(
        `沙箱删除失败（可手动清理）：${root} —— ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }
  out(
    `沙箱已删除 ${createdRoots.length} 个（含凭据副本；需要保留请加 --keep）`
  );
}

const failed = results.filter((r) => !r.passK);
// A3-b：--check-order 检测到顺序依赖即判失败（须先定位污染源再采基线）
const orderFailed = orderReport ? !orderReport.invariant : false;
// P39：--check-variance 超出 ±10% 容差即判失败（差异未解释前不采信基线）
const varianceFailed = varianceReport ? !varianceReport.withinTolerance : false;
// A4：起始态校验失败（positive 题起始态就通过 / 断言抛错）即判失败（题集无效）
/**
 * `--gate-only`（2026-09-26）：**只把"门禁 / 自检 / 题集有效性"计入退出码**，忽略"任务级不符合预期"。
 *
 * **为什么需要**：S1 题源（真实修复类）按设计就含**低成功率题**（实测 12.5% 量级）⇒
 * 默认口径下"有任务不符合预期"恒成立 ⇒ 退出码**恒为 1**，无法当 CI 判据。
 * 该开关把判据收敛到"**不许退化**"这一件事上（与 `--signal` 的"仅观测"取向互补）。
 * ⚠️ 它**不**放松任何任务判据：任务级失败仍照常显示，只是**不再单独决定退出码**。
 */
const gateOnly = process.argv.includes('--gate-only');
process.exit(
  (gateOnly || failed.length === 0) &&
    summary.judgeSanityOk &&
    gateFailures.length === 0 &&
    !orderFailed &&
    !varianceFailed &&
    initialStateFailures.length === 0
    ? 0
    : 1
);
