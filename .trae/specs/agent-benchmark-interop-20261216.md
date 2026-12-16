# 国际可比 Agent 评测：标准报告格式与外部基准适配接口（2026-12-16）

> 状态：🟢 第一阶段（标准报告 `liri-agent-eval-report/v1` + 外部基准适配契约/加载器）与第二阶段首批（**BFCL / GAIA 适配器**）已实施（2026-12-16）；剩余适配器（SWE-bench Verified / τ-bench / AgentDojo / Terminal-Bench）待后续分批接入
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
- 不实现剩余基准适配器（后续按优先级：τ-bench → SWE-bench Verified → AgentDojo/Terminal-Bench）；
- 不引入 Inspect AI / OpenAI Evals 导出器（后续可在标准报告之上加转换器）；
- 不改既有 `runner.ts` / `scoring.ts` / 门禁口径与基线。

## 4. 验证

- `app/tests/evals/benchmarkAdapter.test.ts`：manifest 校验、加载成功、SHA-256/条数/路径/JSON 损坏/适配器不匹配/漏 source/source 不一致/重复 id 全部 fail-closed；
- `app/tests/evals/standardReport.test.ts`：字段齐全、外部基准分组与来源、置信区间边界、长正文剥离、CSV/JSON 写出；
- 门禁：app `typecheck`、`lint:evals`、ESLint、`lint:error-handling:check`、全量 `bun run ci`。

## 5. 第二阶段：BFCL / GAIA 适配器（2026-12-16）

### 5.1 BFCL（`packages/evals/src/evals/benchmarks/adapters/bfcl.ts`）

- **适配器 id** `bfcl`（manifest 的 `adapter: "bfcl"`，`benchmark` 可填 `bfcl-v3`/`bfcl-v4` 等，写入报告 `source.benchmark`）。
- **输入记录**：`id` + `question`（字符串 / 消息数组 / 多轮嵌套数组，均摊平为对话）+ `function`/`functions`（JSON Schema 函数定义）+ `ground_truth`/`possible_answer`（BFCL 经典 `{func:{arg:[可接受值]}}` 或规范 `{name, arguments}`）。
- **判分口径**：要求模型纯文本输出 JSON 调用数组（不调用真实工具），适配器确定性解析（容忍 ```` ```json ```` 围栏与前后说明）+ 函数名/参数匹配（参数键集必须一致；经典形态按可接受值列表匹配；并行调用与顺序无关；空 ground_truth 要求输出 `[]`）。`scoringStandard` 取 manifest（建议 `bfcl-ast-match` 或自定义口径名如实标注）。
- **诚实边界**：这是「模型在 Liri 框架下的函数调用」口径，不执行 BFCL 官方 AST/可执行全量判分；需要严格执行判分时可在后续扩展专用 scorer。
- **fail-closed**：缺少 `question` / 函数定义 / `ground_truth` 或形态非法 ⇒ 显式抛错（不静默跳过）。

### 5.2 GAIA（`packages/evals/src/evals/benchmarks/adapters/gaia.ts`）

- **适配器 id** `gaia`；记录兼容 `task_id`/`id`、`Question`/`question`、`Final answer`/`final_answer`/`answer`、`Level`/`level`、`file_name`。
- **提示词**：注入问题、可选 Level 与附件文件名说明；要求只输出简短最终答案。
- **确定性判分**：`scoreGaiaAnswer` 归一化（大小写/冠词/标点/空白、千分位与小数/负号保留）→ 文本等值 → 布尔同义（yes/no）→ 数值容差（相对 `1e-4`）→ 列表集合比较；不引入 LLM 判分（官方 quasi-exact 部分由 manifest `scoringStandard` 如实标注，建议 `gaia-normalized-exact-match`）。
- **附件说明**：`file_name` 仅进提示词；适配器不臆造附件内容（需工作区准备同名附件或选用无附件切片）。

### 5.3 回归

- 新增 `app/tests/evals/benchmarkAdapters.test.ts`（7 例）：manifest 加载贯通、BFCL 可接受值/围栏/错误参数/irrelevance/并行/缺字段 fail-closed；GAIA 级别/附件提示、归一化/布尔/数值容差/列表、缺字段 fail-closed。
- 全量 `bun run ci` 通过（见提交记录）。
