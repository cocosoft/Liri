# 国际可比 Agent 评测：标准报告格式与外部基准适配接口（2026-12-16）

> 状态：🟢 第一阶段已实施（标准报告 `liri-agent-eval-report/v1` + 外部基准适配契约/加载器）；外部基准具体适配器（SWE-bench Verified / τ-bench / GAIA / BFCL / AgentDojo / Terminal-Bench）待后续分批接入
> 上游需求：用户要求"在 Liri 代码中添加国际标准的 Agent 测评内容，便于与全球 Agent 平台横向对比"
> 前置：既有评测框架 `packages/evals`（pass^k / SWE-bench F2P-P2P / AgentDojo 成对安全 / S1 真实修复 / 反作弊 / 沙箱）

## 1. 目标

1. **标准报告**：新增 `liri-agent-eval-report/v1`（JSON + CSV），固定记录系统/运行环境、数据集身份、指标口径、置信区间与逐任务（含来源）明细，供横向对比与外部榜单/报表导入。
2. **基准适配契约**：定义 `BenchmarkSource` + `BenchmarkManifest` + `BenchmarkAdapter`，统一把外部公开基准 JSONL 记录转为既有 `EvalTask`，**不新建 runner/scoring**。
3. **可追溯/防漂移**：数据集不入库，本地 manifest 必须带固定 `sha256`/`recordCount`/`license`/`revision`/`scoringStandard`；加载器 fail-closed。

## 2. 契约

### 2.1 `EvalTask.source?: BenchmarkSource`（`packages/evals/src/evals/types.ts`）

字段：`benchmark` / `version` / `split` / `instanceId` / `license` / `sourceUrl?` / `revision?` / `scoringStandard?`。
无 `source` ⇒ 自研题集，报告分组为 `liri-internal`。

### 2.2 manifest（`packages/evals/src/evals/benchmarks/contract.ts`）

`BenchmarkManifest`：`schemaVersion: 1`、`benchmark`、`version`、`split`、`license`、`sourceUrl?`、`revision?`、`recordsFile`（相对 manifest 目录）、`sha256`（64 位 hex）、`recordCount`、`scoringStandard`、`adapter`。

`BenchmarkAdapter<TRecord>`：`id`、`displayName`、`toTasks(records, source)`；产出任务必须通过 `makeBenchmarkSource(source, instanceId)` 附来源。

### 2.3 加载器（`packages/evals/src/evals/benchmarks/manifest.ts`）

- `validateBenchmarkManifest(raw)`：纯函数，返回 `{ok:true, manifest} | {ok:false, errors}`；
- `loadBenchmarkTasks({manifestPath, adapter})`：fail-closed 校验链 = manifest 字段 → 适配器匹配 → 路径边界（禁绝对/`..`）→ SHA-256 → JSONL 解析 → `recordCount` → 适配器输出（id 唯一非空 + `source` 与 manifest 逐字段一致）。

### 2.4 标准报告（`packages/evals/src/evals/standardReport.ts`）

- `schema = 'liri-agent-eval-report/v1'`；字段：`system` / `dataset`（含 `benchmarks[]` 分组：版本/切片/许可/评分口径/任务数/通过率/置信区间）/ `evaluation` / `metrics` / `tasks`；
- 指标复用既有 `EvalRunSummary` 口径（`pass^1` / `pass^k` / `resolved` / `reliabilityCurve` / `security` / `variance` / `environmentNoise`），新增 95% 置信区间：`passKRate` 用 Wilson、`pass1Mean` 用正态近似（样本不足 ⇒ 不出区间，不伪造）；
- 逐任务 attempt 剥离 `finalText` / `toolCallsDetail` / `behavior`（可公开分享/上传），保留 `assertion` / 耗时 / failureKind / token / toolCalls / error；
- `writeStandardReport` 写 `standard-<stamp>.json` + `standard-<stamp>.csv`（CSV 一行一个 benchmark 分组，固定表头）；
- CLI 新增可选 `--standard-report`（缺省不写，既有输出逐字不变）；既有 `report.ts` JSON 在任务有 `source` 时附带该字段。

## 3. 非目标（本轮不做）

- 不打包官方数据集（许可/体积/离线要求）；不联网自动下载；
- 不实现具体基准适配器（下一批按优先级接入：BFCL/GAIA/τ-bench → SWE-bench Verified → AgentDojo/Terminal-Bench）；
- 不引入 Inspect AI / OpenAI Evals 导出器（后续可在标准报告之上加转换器）；
- 不改既有 `runner.ts` / `scoring.ts` / 门禁口径与基线。

## 4. 验证

- `app/tests/evals/benchmarkAdapter.test.ts`：manifest 校验、加载成功、SHA-256/条数/路径/JSON 损坏/适配器不匹配/漏 source/source 不一致/重复 id 全部 fail-closed；
- `app/tests/evals/standardReport.test.ts`：字段齐全、外部基准分组与来源、置信区间边界、长正文剥离、CSV/JSON 写出；
- 门禁：app `typecheck`、`lint:evals`、ESLint、`lint:error-handling:check`、全量 `bun run ci`。
