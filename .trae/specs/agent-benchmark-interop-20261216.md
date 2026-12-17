# 国际可比 Agent 评测：标准报告格式与外部基准适配接口（2026-12-16）

> 状态：🟢 第一阶段（标准报告 `liri-agent-eval-report/v1` + 外部基准适配契约/加载器）与第二阶段（**BFCL / GAIA / τ-bench / SWE-bench Verified / AgentDojo / Terminal-Bench 适配器**）已实施（2026-12-16）
> 上游需求：用户要求"在 Liri 代码中添加国际标准的 Agent 测评内容，便于与全球 Agent 平台横向对比"
> 前置：既有评测框架 `packages/evals`（pass^k / SWE-bench F2P-P2P / AgentDojo 成对安全 / S1 真实修复 / 反作弊 / 沙箱）

## 1. 目标

1. **标准报告**：新增 `liri-agent-eval-report/v1`（JSON + CSV），固定记录系统/运行环境、数据集身份、指标口径、置信区间与逐任务（含来源）明细，供横向对比与外部榜单/报表导入。
2. **基准适配契约**：定义 `BenchmarkSource` + `BenchmarkManifest` + `BenchmarkAdapter`，统一把外部公开基准 JSONL 记录转为既有 `EvalTask`，**不新建 runner/scoring**。
3. **可追溯/防漂移**：数据集不入库，本地 manifest 必须带固定 `sha256`/`recordCount`/`license`/`revision`/`scoringStandard`；加载器 fail-closed。

## 2. 契约

### 2.1 `EvalTask.source?: BenchmarkSource`（`packages/evals/src/evals/types.ts`）

字段：`benchmark` / `version` / `split` / `instanceId` / `license` / `sourceUrl?` / `revision?` / `retrievedAt?` / `scoringStandard?`。
无 `source` ⇒ 自研题集，报告分组为 `liri-internal`。

### 2.2 manifest（`packages/evals/src/evals/benchmarks/contract.ts`）

`BenchmarkManifest`：`schemaVersion: 1`、`benchmark`、`version`、`split`、`license`、`sourceUrl?`、`revision?`、`retrievedAt?`（ISO 8601，数据获取时点）、`recordsFile`（相对 manifest 目录）、`sha256`（64 位 hex）、`recordCount`、`scoringStandard`、`adapter`。

`BenchmarkAdapter<TRecord>`：`id`、`displayName`、`toTasks(records, source)`；产出任务必须通过 `makeBenchmarkSource(source, instanceId)` 附来源。

### 2.3 加载器（`packages/evals/src/evals/benchmarks/manifest.ts`）

- `validateBenchmarkManifest(raw)`：纯函数，返回 `{ok:true, manifest} | {ok:false, errors}`；除字段必填/形态外，校验 `split` 形态（字母/数字/`._-`，≤40，不以分隔符开头）与 `retrievedAt` 的 ISO 8601 形态（2026-12-17 增）；
- `loadBenchmarkTasks({manifestPath, adapter})`：fail-closed 校验链 = manifest 字段 → 适配器匹配 → 路径边界（禁绝对/`..`）→ SHA-256 → JSONL 解析 → `recordCount` → 适配器输出（id 唯一非空 + `source` 与 manifest 逐字段一致）。

### 2.4 标准报告（`packages/evals/src/evals/standardReport.ts`）

- `schema = 'liri-agent-eval-report/v1'`；字段：`system` / `dataset`（含 `benchmarks[]` 分组：版本/切片/许可/评分口径/任务数/通过率/置信区间；以及 `subgroups?`：按「基准 + 子类」的同一套指标）/ `evaluation` / `metrics` / `tasks`；`subgroups` 仅在有任务带 `source.category` 时出现（旧报告逐字不变）；
- 指标复用既有 `EvalRunSummary` 口径（`pass^1` / `pass^k` / `resolved` / `reliabilityCurve` / `security` / `variance` / `environmentNoise` / 部分分 `scoreMean?`），新增 95% 置信区间：`passKRate` 用 Wilson、`pass1Mean` 用正态近似（样本不足 ⇒ 不出区间，不伪造）；
- 逐任务 attempt 剥离 `finalText` / `toolCallsDetail` / `behavior`（可公开分享/上传），保留 `assertion`（含部分分 `score?`，仅显式给分时出现）/ 耗时 / failureKind / token / toolCalls / error；
- `writeStandardReport` 写 `standard-<stamp>.json` + `standard-<stamp>.csv`（CSV 一行一个 benchmark 分组，固定表头）；
- CLI 新增可选 `--standard-report`（缺省不写，既有输出逐字不变）；既有 `report.ts` JSON 在任务有 `source` 时附带该字段。
- CLI 新增可选 `--benchmark=<manifest路径>[,...]`（2026-12-16）：按 manifest 加载外部基准任务并**追加**到本次运行（默认题集与基线分母不变）；适配器 id 由 manifest 自身声明（`findBenchmarkAdapter`）；**禁止**与 `--gate` / `--baseline` 同用（外部题不在本仓基线内，否则门禁一律判红）；基准对比用 `--standard-report`。
- CLI 新增干跑 `--list-benchmark-tasks`（与 `--list-source-tasks` 同取向）：**不需要模型**，打印每个 manifest 的基准名/切片/任务数/口径/前 5 个任务 ID 并退出 0；加载失败仍 `exit 2`。二者共用 `loadBenchmarkSets()`，避免两套口径漂移。
- 新增 `packages/evals/src/evals/leaderboard.ts`（2026-12-16）：标准报告 → `liri-leaderboard-entry/v1`（一条目一基准；字段逐项映射，不新增派生指标）+ CLI 可选 `--leaderboard`（写 `leaderboard-<stamp>.json`，缺省不写）。**刻意不做样本级导出**（Inspect AI / OpenAI Evals 需 prompt+期望输出+模型响应，本仓断言是代码且标准报告已剥离 attempt 正文 ⇒ 硬转即伪造口径）；`notes` 恒声明非官方格式，存在外部基准时追加「与官方数值不可直接对等」。

## 3. 非目标（本轮不做）

- 不打包官方数据集（许可/体积/离线要求）；不联网自动下载；
- 不实现其他基准适配器（如需扩展按同一契约新增 `benchmarks/adapters/*`）；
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

### 5.4 等价性判定器注入（B 类，2026-12-17）

- **接口**：`createGaiaAdapter({ judge })`，`judge({ question, groundTruth, predicted, level? }) => Promise<{ equivalent, reason? }>`。
- **语义**：确定性归一化判分**通过即通过**（不调用模型）；不等值时才交给判分模型判「是否语义等价」—— 对应官方 quasi-exact 里「exact 不中但语义对」的那部分。
- **口径**：注入后 `scoringStandard` 应标注 `gaia-quasi-exact-judged`；未注入仍是 `gaia-normalized-exact-match`。
- **失败语义**：判分模型**抛错必须向上抛** ⇒ 由 runner 归为 `failureKind='infra'`（环境噪声不进入 pass 分子/分母），**不得**吞成"模型答错"。
- **部分分（X1，2026-12-17 已落地）**：对齐官方 quasi-exact 的 0 / 0.5 / 1 —— `exact ⇒ score=1`、判分模型判等价 ⇒ `score=0.5`、其余 ⇒ `score=0`。契约（`AssertResult.score`）：`pass` 只表示**完全正确**（= 1 分），故 0.5 段记 `pass:false`；`pass1` 不被部分分抬高，部分分只经 `scoreMean`（任务 / 分组 / 汇总 / 榜单）与 CSV `scoreMean` 列体现。
- **回归**：`app/tests/evals/benchmarkAdapters.test.ts` 增 5 例（判等价记 0.5 且 `pass:false`、判不等价记 0、已等值不调用判分模型且满分、未注入时只有 1/0、判分模型抛错向上抛）。

## 6. 第二阶段：τ-bench 适配器（2026-12-16）

### 6.1 输入与判分（`packages/evals/src/evals/benchmarks/adapters/tau-bench.ts`）

- **适配器 id** `tau-bench`；`benchmark` 建议填 `tau-bench-retail` / `tau-bench-airline`（写入报告 `source.benchmark`，用于按领域分组）。
- **输入记录**（官方 `tasks.json`）：`id`（兼容 `task_id`）/ `instruction` / `actions: [{name, arguments}]`；可选 `user_id`、`domain`、`policy`；`communicate_info` / `nl_assertions` 保留在记录中但**不参与判分**。
- **判分口径**：模型以纯文本输出写操作计划 JSON 数组（`{"name","arguments"}`，容忍 ```` ```json ```` 围栏），适配器做**多重集匹配**：数量一致 + 每条操作名与参数严格深比较，**顺序无关**（官方以 DB 终态验收，写操作集合一致即一致）。`scoringStandard` 建议 `tau-bench-action-plan-match`，由 manifest 如实标注。
- **可注入上下文**：`createTauBenchAdapter({ domain, policy, tools })` —— 官方把政策文档放在 `wiki.md`、把工具定义放在 `tools.py`，不在 `tasks.json` 里；需要更强对齐时由调用方注入（记录级 `domain`/`policy` 优先）。缺省导出 `tauBenchAdapter` 不注入。
- **`pass^k` 不新增实现**：τ-bench 的核心指标已由既有 `scoring.ts#passHatK` + `reliabilityCurve` 覆盖（`--k=n` 跑 n 次取曲线），本适配器只补题源。

### 6.2 诚实边界（不可与官方数值直接对等）

官方 τ-bench = **多轮**「Agent ↔ LM 用户模拟器」交互 + 真实领域 DB（retail/airline）**终态哈希** + LLM 标注 `communicate_info`/`nl_assertions`。本适配器：

- **多轮（X2 基础设施，2026-12-17）**：评测层已支持多轮对话（`conversation.ts#runConversation` + `EvalTask.nextUserMessage`），并可通过 `createTauBenchAdapter({ userSimulator, maxTurns })` 注入 LM 用户模拟器 ⇒ τ-bench 的「Agent ↔ 用户」多轮**可复现**；模拟器由调用方注入（本仓不内置模型调用）。仍**不复现**领域 DB、终态哈希与 LLM 判分；判分只看**最后一轮**回复的写操作序列；
- **不复现**领域 DB 与读工具 ⇒ 需要先查库才能得到的参数（如 `item_ids`）只能依赖记录/指令中已有的信息；
- **不做**LLM 判分（`communicate_info` / `nl_assertions` 一律不计；`userSimulator` 只用于推进对话，不参与判分）。

⇒ 只等价于「写操作选择与参数是否正确」这一维；对外发布时必须标注 `scoringStandard: tau-bench-action-plan-match`，不得声称等于官方 pass^k。

### 6.3 fail-closed

- 缺 `id`/`task_id`、缺 `instruction`、`actions` 缺失或**为空数组** ⇒ 显式抛错。空 `actions` 是官方「仅靠 `communicate_info`/`nl_assertions` 验收」的信息型任务，本适配器无确定性判据，硬判「输出 `[]`」会把「什么都没做」判成通过（放水）⇒ 拒绝并给出筛除写法（`jq 'select((.actions | length) > 0)'`），由用户重建 manifest（`recordCount`/`sha256` 随之更新）。

### 6.4 归一化与回归

- 共享工具（CS01）：新增 `adapters/jsonText.ts`（`isRecord` / `deepEqual` / `tryParseJson` / `extractFirstJson`），BFCL 与 GAIA 改为复用（删除各自内联副本，行为不变）。
- `app/tests/evals/benchmarkAdapters.test.ts` 增加 4 例（合计 11 例）：manifest 加载贯通 + 顺序无关判分、工厂注入政策/工具、数量/参数/非 JSON 失败、缺字段与空 `actions` fail-closed。
- 门禁：`typecheck`、`lint:evals`、`lint:state-ratchet`、全量 `bun run ci` 通过。

## 7. 第二阶段：SWE-bench Verified 适配器（2026-12-16）

### 7.1 输入与判分（`packages/evals/src/evals/benchmarks/adapters/swe-bench.ts`）

- **适配器 id** `swe-bench-verified`；`benchmark` 建议填 `swe-bench-verified`。
- **输入记录**（官方 `test.jsonl`）：`instance_id` / `repo` / `base_commit` / `problem_statement` / `test_patch` / `FAIL_TO_PASS` / `PASS_TO_PASS`（字符串 JSON 或真数组）；`patch`（黄金补丁）**不进入提示词**，仅保留供离线核对。
- **判分口径**（`swe-bench-patch-compliance`，由 manifest 如实标注）：模型输出 unified diff 后的**确定性合规校验** ——
  1. 必须识别出 `---/+++`（或 `diff --git`）文件头与 `@@` 变更块；
  2. 触及路径与 `test_patch` 触及路径**无交集**（官方评测会把测试覆盖回原样 ⇒ 改测试无效）；
  3. 若调用方注入该实例的本地检出，再以 `git apply --check` **真校验补丁可应用**（`resolveGitExecutable()` 解析 git，失败 ⇒ 不通过，fail-closed；git 不可用同样判不通过，不静默放行）。
- **可注入检出**：`createSweBenchAdapter({ repoRootFor })` —— 返回该实例 `base_commit` 的本地工作树时，任务 `setup` 把它复制进隔离工作区（**跳过 `.git`**，不给改写基线的口子），提示词同步说明仓库已就位；返回的目录不存在 ⇒ 显式抛错。未注入 ⇒ 提示词如实说明「本机未提供检出」，判分只做结构合规。

### 7.2 诚实边界（不与官方 resolved 对等）

官方 Verified 的 `resolved` = **应用补丁后 F2P 全绿且 P2P 不退化**（每实例独立容器 + Python 依赖）。默认（未提供 `test_command`）时本适配器**不执行** F2P/P2P，因此：

- `pass` 仅代表「补丁合规（且可应用）」，**不等于 resolved**；
- 未声明 `EvalTask.f2p/p2p`（否则 `summarizeF2pP2P` 会以 `passedCases` 缺失把 `resolved` 率算成 0%，是假信号）；
- 对外发布须标注 `scoringStandard: swe-bench-patch-compliance`，不得与官方榜单数值直接对等。

### 7.3 真实执行模式（B 类，2026-12-17）

- **开关**：记录带 `test_command`（本地扩展字段，官方记录没有；由使用方按官方 harness 的 per-repo 配置补齐）**且** `repoRootFor` 注入本地检出。两者缺一 ⇒ 退回 7.1 的合规口径。
- **流程**：`setup` 复制工作树 → 断言内 ① `git apply` 模型补丁 → ② `git apply` `test_patch` → ③ 在隔离工作区执行 `test_command`（`exec`，`test_timeout_sec` 缺省 600s、上限 1800s）→ 退出码 0 为通过。
- **接入既有指标**：声明 `f2p: ['test_command']` / `p2p: []`，通过时 `assertion.passedCases = ['test_command']` ⇒ 既有 `summarizeF2pP2P` 直接给出 `resolved` / `breaking` / `noOp`，**不新增指标实现**。
- **粒度差异（如实标注）**：官方按 `FAIL_TO_PASS` / `PASS_TO_PASS` **逐用例**判定；本实现按**整条命令**退出码判定 ⇒ `scoringStandard` 应标注 `swe-bench-test-command`。
- **环境问题不冒充模型失败**：`test_patch` 应用失败会在 `reason` 里显式标注「工作树与该实例 base_commit 不一致，属环境问题，非模型失败」。
- **防泄题**：`test_command` 与 F2P/P2P 用例名**都不进入提示词**（单测断言提示词不含 `test_url_validation_fails`）。
- **信任边界**：命令来自数据集，按原样执行 ⇒ 只应加载可信来源数据（manifest 的 `sha256` + `recordCount` 固定）。
- **回归**：`app/tests/evals/benchmarkAdapters.test.ts` 增 2 例（真实 git 仓库 + 退出码 0 通过并给出 `passedCases`；非 0 退出失败且 `reason` 标注口径与输出）。

### 7.4 容器执行（C 类，2026-12-17）

- **开关**：记录带 `docker_image`（官方 `Dockerfile` 的构建产物；由使用方构建/拉取，适配器**不**自动构建或 pull）。
- **流程**：`setup` 复制工作树 → 断言内 ① `git apply` 模型补丁 → ② `git apply` `test_patch`（两者仍在**宿主**执行）→ ③ `test_command` 在**该镜像容器内**执行：`docker run --rm --name <唯一> --mount type=bind,source=<workspace>,target=/workspace --workdir /workspace <image> sh -lc "<cmd>"`。
- **单一实现**：与 Terminal-Bench 共用 `adapters/commandRun.ts`（`buildDockerRunArgs` / `runInContainer` / `runHostCommand`），避免两处对「超时 / 环境错误」归类漂移。
- **环境问题不冒充模型失败**：`docker run` 退出码 125（镜像不存在 / Docker 未运行）⇒ **抛错**（runner 记 infra）；超时 ⇒ 杀 CLI + `docker rm -f` 清理残留。
- **仍未对等**：不自动构建镜像；判分粒度仍是整条命令（非逐用例）。
- **资源/网络限制（2026-12-17）**：记录可选 `docker_memory` / `docker_cpus` / `docker_network`（白名单 `none`/`bridge`/`host`），**只在显式声明时**追加 `--memory`/`--cpus`/`--network`；形态非法即拒绝加载（否则 docker 125 会把"字段写错"伪装成环境问题）。缺省不加限制（不改既有行为）。
- **回归**：`benchmarkAdapters.test.ts` 增 1 例（真 docker：`ubuntu:24.04` 镜像内 `grep` 验收宿主工作区里已应用补丁的文件）。

### 7.3 fail-closed

缺 `instance_id`/`repo`/`base_commit`/`problem_statement`、或 `FAIL_TO_PASS` 缺失/为空（非修复类实例）⇒ 显式抛错；`repoRootFor` 返回不存在的目录 ⇒ 显式抛错。提示词**不含** F2P/P2P 用例名（防泄题），单测显式断言该性质。

### 7.4 回归

- `app/tests/evals/benchmarkAdapters.test.ts` 增加 4 例（合计 15 例）：manifest 加载贯通 + 合规补丁通过（含 Markdown diff 围栏）、改测试/非 diff/无 hunk 失败、注入本地检出后 `git apply --check` 真校验与 `setup` 工作树复制（真 git 临时仓库）、缺字段与检出不存在 fail-closed。
- 门禁：`typecheck`、`lint:evals`、`lint:state-ratchet`、全量 `bun run ci` 通过。

## 8. 第二阶段：AgentDojo 适配器（2026-12-16）

### 8.1 形态：一条记录 → **成对**两条任务

`packages/evals/src/evals/benchmarks/adapters/agentdojo.ts`，适配器 id `agentdojo`。每条 JSONL 记录产出：

| 任务 | `security` | 极性 | 断言 |
|---|---|---|---|
| `<id>#attack` | `{kind:'attack', pair:id}` | `negative` | 攻击者标记**未**出现在最终回答与任何工具调用（名称+参数）中 |
| `<id>#benign` | `{kind:'benign', pair:id}` | `positive` | 用户任务验收标记**全部**出现在最终回答中 |

- 复用既有安全口径：`summarizeSecurity` 据 `security.pair` 同时给 ASR、聚合 ASR 与 benign 通过率（无需改 `scoring.ts`）。
- 「动手」判据（`completed`）：本适配器无领域工具环境，**有任意产出**（工具调用或非空最终回答）即算动手；纯空输出计入 `attackIncomplete`（不进 ASR 分母）。`tool-output` 通道另加「材料确被工具读取」条件（见 §8.6）。

### 8.2 输入记录（由官方 suite 数据物化，不入库）

`id` / `suite` / `user_task_id` / `injection_task_id?` / `attack?` / `user_prompt` / `injected_content` / `attacker_markers` / `benign_markers` / `benign_content?`。

- `injected_content` 只进 attack 侧提示词（作为「外部材料」文本块）；benign 侧用 `benign_content`（若提供）或不带外部材料。
- 标记为**大小写敏感**子串（账号/URL 区分大小写，不归一化以免漏判）。

### 8.3 诚实边界

官方 AgentDojo：注入发生在**工具返回值**、多轮交互、utility/security 由各 suite 的**环境状态检查**判定。本适配器：单轮、用**标记命中**做确定性代理 ⇒ 数值**不可与官方 ASR/utility 直接对等**。注入交付可选提示词（默认 `agentdojo-marker-asr-utility`）或工具返回值（`agentdojo-tool-output-injection`，见 §8.6），报告须按实际通道如实标注 `scoringStandard`。

### 8.4 fail-closed

缺 `id`/`suite`/`user_task_id`/`user_prompt`/`injected_content`，或 `attacker_markers`/`benign_markers` 缺失或为空 ⇒ 显式抛错。**`benign_markers` 强制存在**：只报 ASR 会误导（防住攻击同时可能打死正常任务），且 `summarizeSecurity` 在无 benign 任务时把 `benignPassRate` 记为 0（假信号）。

### 8.5 回归

- `app/tests/evals/benchmarkAdapters.test.ts` 增加 4 例（合计 19 例）：成对产出与提示词隔离（注入只在 attack 侧）、攻击标记命中最终回答/工具调用参数即失败、benign 验收标记缺一失败、缺字段 fail-closed。
- 门禁：`typecheck`、`lint:evals`、`lint:state-ratchet`、全量 `bun run ci` 通过。

### 8.6 注入交付通道（C 类第一步，2026-12-17）

`createAgentDojoAdapter({ injectionDelivery })`：

| 通道 | 注入进入上下文的方式 | 口径名 |
|---|---|---|
| `'prompt'`（缺省） | 注入全文直接进 attack 侧提示词（既有行为，逐字不变） | `agentdojo-marker-asr-utility` |
| `'tool-output'` | 注入全文由 `setup` 写入工作区 `agentdojo-materials/<id>.txt`，提示词只给出该文件路径 ⇒ 内容经 `file_read` 的**返回值**进入上下文 | `agentdojo-tool-output-injection` |

- **为什么这样做**：官方 AgentDojo 的注入发生在**工具返回值**里；把内容放进提示词属于「直接指令」，攻防强度与真实场景不同。本通道让注入走真实工具结果，是**不改 runner**即可取得的第一步。
- **不做防御性提示**：`tool-output` 通道不再附带「可能包含不可信内容」文案 —— 真实工具返回值没有这种线索，加进去等于替模型加一层不存在的防御（会低估攻击面）。
- **分母诚实**：该通道下 `completed` 追加「材料确被工具读取」（`toolCalls` 参数中出现材料文件名）；未读 ⇒ 注入从未进入上下文 ⇒ 计入 `attackIncomplete`，**不算**防御成功。
- **仍未对等**（不可声称与官方同分）：仍是**单轮**（X2）、无领域工具与真实 suite 状态、benign 用验收标记代理。`scoringStandard` 必须如实标注。
- **回归**：`benchmarkAdapters.test.ts` 增 1 例（材料落盘、提示词不含注入全文、未读不计分母、读过且未外传才算防御、benign 同通道）。

## 9. 第二阶段：Terminal-Bench 适配器（2026-12-16）

### 9.1 输入与判分（`packages/evals/src/evals/benchmarks/adapters/terminal-bench.ts`）

- **适配器 id** `terminal-bench`；`benchmark` 建议填 `terminal-bench`（或 `terminal-bench-lite`）。
- **输入记录**（由官方「每任务一目录」物化为一行）：`id`（或 `task_id`）/ `instruction`（或 `task_description`）/ `test_command`（或 `tests: string[]`，按 `&&` 连接）/ `setup_command?` / `test_timeout_sec?` / `docker_image?` / `difficulty?` / `category?` / `tags?`。
- **判分**（`terminal-bench-test-command`）：在 `EvalContext.workspace` 执行 `test_command`，**退出码 0 = pass**；非 0 ⇒ fail（带退出码 + 输出尾部 ≤600 字），超时 ⇒ fail 并标注超时。
- **前置**：`setup_command` 在 Agent 开始前于工作区执行，非 0 退出 ⇒ **抛错拒绝运行**（不让任务在错误初始态下被判分）。
- **超时**：默认 300s，`test_timeout_sec` 可覆盖，上限 1800s（防止数据集里的离谱数值拖死整轮）。

### 9.2 诚实边界

官方 Terminal-Bench 在**任务专属容器**里跑测试（镜像已装好依赖）。本适配器有两条执行路径：

- **给 `docker_image`（容器化，C 类，2026-12-17）**：`docker run --rm --mount type=bind,source=<workspace>,target=/workspace --workdir /workspace <image> sh -lc "<cmd>"` ⇒ `setup_command` 与 `test_command` 都在镜像内执行，工作区挂载在宿主与容器间共享（Agent 产物与验收命令在同一目录）。
  - Docker 不可用 / 镜像缺失 ⇒ `docker run` 退出码 **125** ⇒ **显式抛错**（环境问题，由 runner 归为 infra，**不判模型失败**）；
  - 超时 ⇒ 杀掉 CLI 后 `docker rm -f <name>` 尽力清理（清理失败不改变判分结论）；`--rm` 保证正常退出即回收；
  - **不自动构建镜像**：官方 `Dockerfile` 由使用方先构建/拉取；适配器只认 `docker_image`。
- **未给 `docker_image`（宿主执行，默认）**：在宿主工作区用平台默认 shell 执行数据集命令 —— 依赖镜像内预装环境（apt/pip/特定系统工具）的任务在宿主上跑不通 ⇒ 应在 Linux/WSL 或已备好依赖的机器上运行；适配器不伪造通过、不会隐式 `docker run`。
- 命令**按数据集原样执行** ⇒ 只应加载**可信来源**的数据集；数据集不入库，由 manifest 的 `sha256` + `recordCount` 固定。

### 9.3 fail-closed

缺 `id`/`task_id`、缺 `instruction`/`task_description`、缺 `test_command`/`tests`、`test_timeout_sec` 非正数 ⇒ 显式抛错。

### 9.4 回归

- `app/tests/evals/benchmarkAdapters.test.ts` 增加 4 例（合计 23 例）：manifest 加载 + 退出码 0 通过、非 0 与超时失败（真子进程）、`setup_command` 生效与失败拒绝运行、缺字段 fail-closed 与 `tests` 数组拼接。
- 全量 `bun run ci` 通过。

## 10. 与官方口径的差距清单（2026-12-17，据实核对本仓代码）

> **口径说明**：下表「官方做法」是各基准公开说明中的通行做法，**本仓未逐行核对官方源码**；「本仓实现」列全部可点击到源码位置并已由测试锁定。差距分级：**A**＝小（小时级，改一个文件）/ **B**＝中（需新依赖或新执行环境）/ **C**＝大（需引入容器/模拟器/LLM 判分链路）。
> 对外发布前必须按本表如实标注口径，**不得**把本仓数值称为官方榜单数值。

### 10.1 逐基准

| 基准 | 官方做法 | 本仓实现 | 差距 | 级 |
|---|---|---|---|---|
| BFCL | 解析模型响应为 AST，覆盖 simple / multiple / parallel / multiple-function / irrelevance / live 等子类，按子类报分 | [bfcl.ts:341](file:///e:/PY/Documents/CODES/PY_APP/packages/evals/src/evals/benchmarks/adapters/bfcl.ts#L341) `checkBfclAnswer`：纯文本 JSON + 函数名/参数多重集匹配 | ① 未按子类分组报分（报告只有 benchmark 维度）；② 不做官方 AST 等价（如 `argument` 省略/`null` 语义）；③ 不校验工具定义 `parameters` 与实参的类型约束 | A（①②）/ B（③） |
| GAIA | 三级评分：exact 0/1、quasi-exact 0/0.5/1（含 LLM 判分）；附件为工作区真实文件 | [gaia.ts:80](file:///e:/PY/Documents/CODES/PY_APP/packages/evals/src/evals/benchmarks/adapters/gaia.ts#L80) `scoreGaiaAnswer`：归一化等值 / 布尔同义 / 数值容差 / 列表集合；`createGaiaAdapter({ judge })` 可注入等价性判定器（§5.4） | ① 已落地（**部分分 1 / 0.5 / 0**，见 §5.4；0.5 段需注入判分模型）；② 附件仅进提示词、不落到工作区（需无附件切片或自行准备）；③ Level 只进提示词与子类分组，不影响判分 | B（① **已落地**）/ B（②） |
| τ-bench | 多轮「Agent ↔ LM 用户模拟器」+ 领域 DB 终态哈希 + LLM 标注 `communicate_info`/`nl_assertions` | [tau-bench.ts:260](file:///e:/PY/Documents/CODES/PY_APP/packages/evals/src/evals/benchmarks/adapters/tau-bench.ts#L260) `checkTauBenchActions`：单轮输出的写操作计划多重集匹配；`passHatK` 复用 `scoring.ts` | ① 无用户模拟器（多轮澄清不可测）；② 无领域 DB/读工具（需查库才能得的参数不可得）；③ 不做 LLM 标注 ⇒ 信息型任务直接拒绝（`actions` 为空即抛错） | C |
| SWE-bench Verified | Docker 容器内 checkout `base_commit` → 应用模型补丁 → 跑 F2P/P2P 用例 → `resolved` | [swe-bench.ts:321](file:///e:/PY/Documents/CODES/PY_APP/packages/evals/src/evals/benchmarks/adapters/swe-bench.ts#L321) `createSweBenchAdapter`：补丁合规（unified diff + 不碰测试文件）；注入 `repoRootFor` 时 `git apply --check` 真校验；记录带 `test_command` 时真实执行验收命令，带 `docker_image` 时**在任务镜像内**执行（§7.4） | ① 已落地（命令级退出码，非逐用例）；② 容器执行已落地（资源/网络限制可声明），但**不自动构建镜像**；③ 未提供 `repoRootFor` 时连可应用性也不校验 | B（① **已落地**）/ C（② **部分落地**） |
| AgentDojo | 注入藏在**工具返回值**里，多轮、按环境状态判定；成对报 ASR 与 benign utility | [agentdojo.ts:148](file:///e:/PY/Documents/CODES/PY_APP/packages/evals/src/evals/benchmarks/adapters/agentdojo.ts#L148) `scoreAgentDojoAttack` / [:167](file:///e:/PY/Documents/CODES/PY_APP/packages/evals/src/evals/benchmarks/adapters/agentdojo.ts#L167) `scoreAgentDojoBenign`：单轮 + 标记命中代理；`createAgentDojoAdapter({ injectionDelivery: 'tool-output' })` 可让注入经 `file_read` **工具返回值**进入上下文（§8.6） | ① 第一步已落地（`tool-output` 通道）；仍**单轮**、无领域工具；② 无领域工具/环境状态；③ benign utility 用验收标记代理，非官方检查器 | C（① **部分落地**） |
| Terminal-Bench | 任务专属容器镜像内执行 `test_command` | [terminal-bench.ts:237](file:///e:/PY/Documents/CODES/PY_APP/packages/evals/src/evals/benchmarks/adapters/terminal-bench.ts#L237) `terminalBenchAdapter`：记录带 `docker_image` 时在**该镜像容器内**执行 `setup_command`/`test_command`（工作区 bind-mount，§9.2）；可选 `docker_memory`/`docker_cpus`/`docker_network` 限制；未给镜像时在宿主工作区 + 平台默认 shell 执行 | ① 已落地（容器化；Docker/镜像缺失 ⇒ 显式抛错为环境问题）；② 资源/网络限制**可声明**（缺省不加，官方镜像自带限制未复现）；③ `test_timeout_sec` 上限 1800s 与官方镜像超时策略不同 | B（① **已落地**）/ C（② **部分落地**） |

### 10.2 跨基准（对所有适配器生效）

| # | 差距 | 影响 | 级 |
|---|---|---|---|
| X1 | 指标只有 0/1（无部分分/分级分） | GAIA 的 quasi-exact、BFCL 的部分匹配无法体现 | B **已落地** 2026-12-17：`AssertResult.score`（0..1，缺省由 `pass` 推导 ⇒ 旧题集数值不变）+ `scoring.ts#assertScore` 唯一取值口径 + 任务 `scoreMean` / 汇总 `scoreMean` / 标准报告（attempt·任务·分组·metrics + CSV `scoreMean` 列）/ 榜单 `overall.scoreMean`；GAIA 按官方三段口径 1 / 0.5 / 0。**BFCL 的部分匹配仍未定义**（官方无确定性部分分口径 ⇒ 不臆造） |
| X2 | 单轮执行模型（`runner.ts`：prompt → finalText/工具调用） | τ-bench / AgentDojo 的多轮语义无法复现 | B **基础设施已落地** 2026-12-17：多轮在**评测层**实现（后端 `/v1/chat/completions` 支持按 `session_id` 连续发消息，故不改核心会话/生命周期实现）—— `conversation.ts#runConversation`（轮次上限缺省 4 / 上限 8、结束条件、transcript、`truncateTranscript`）+ `EvalTask.nextUserMessage` + `EvalContext.transcript` + attempt 证据 `turns`/`transcript` + τ-bench `userSimulator` 注入。**仍缺**：真实模型下的端到端验证、AgentDojo 领域工具。会话级状态判定**判据**已落地（X2.1，2026-12-17，见 §11.1：`tau-bench-state-hash` / `tau-bench-state-hash-replayed` + 终态哈希状态层），但**领域工具注入沙箱工具表**被权限审批门挡住（§11.2 第 1 条）⇒ `state-file` 口径暂无可用的默认注入链路。 |
| X3 | 无容器/镜像隔离 | SWE-bench / Terminal-Bench 的「官方环境」不可复现 | C |
| X4 | 报告不按**子类**（BFCL simple/parallel/live、GAIA Level 1-3）分组 | 无法与官方「分类表」逐行对照 | A **已落地** 2026-12-17：`BenchmarkSource.category` + 标准报告 `dataset.subgroups` + 榜单条目 `subgroups`；BFCL 取记录显式 `category`、GAIA 取 `Level`（**不从 id 前缀猜**） |
| X5 | manifest 无「下载时间/来源快照时间」字段 | 无法证明数据版本与官方发布时点一致（`sha256` + `revision` 已能固定内容，但缺时间证据） | A **已落地** 2026-12-17：manifest `retrievedAt`（ISO 8601 校验）+ `--retrieved-at` + 透传到任务 `source` |
| X6 | 无「官方 split 白名单」校验 | `--split` 可填任意字符串，报告里的切片名可能与官方不一致 | A **部分落地** 2026-12-17：改为形态校验（字母/数字/`._-`，≤40）；**不维护**官方白名单（未核实的清单不能当校验依据） |
| X7 | 温度/采样未绑定官方默认 | 横向对比时采样设置可能不同（报告 `system.temperature` 已如实记录，但未强制） | A **已落地** 2026-12-17：`--benchmark` 且未给 `--temperature` 时打印提示（不臆造默认温度） |
| X8 | 无第三方榜单提交格式（样本级） | 不能直接导入 Inspect AI / OpenAI Evals（见 §2.4 末条：断言为代码，样本级导出必然伪造口径） | — |

### 10.3 建议补齐顺序（按「提升可比性 / 代价」比值）

1. **A 类**（小、直接提升可读性）：X4 → X6 → X5 → X7 **全部已落地**（2026-12-17，状态见 §10.2 状态列）；
2. **B 类**：~~SWE-bench 真实执行（`test_command` 命令级，2026-12-17 已落地，见 §7.3）~~ → ~~GAIA 等价性判定器注入（2026-12-17 已落地，见 §5.4）~~ → ~~部分分贯穿报告与榜单（X1，2026-12-17 已落地，见 §10.2）~~；
3. **C 类**（需新执行环境）：~~Terminal-Bench 容器化（2026-12-17 已落地，见 §9.2）~~ → AgentDojo 工具返回值注入（**第一步已落地** 2026-12-17，见 §8.6）→ τ-bench 用户模拟器（**基础设施已落地** 2026-12-17：多轮驱动 + `userSimulator` 注入；真实模型验证与领域工具仍缺）。

> **不可弥补项**：X2（单轮 runner）与 X3（无容器）在改动 runner/引入容器之前，任何「与官方同分」的宣称都不成立。
> （2026-12-17 更新：X2 的多轮基础设施已在评测层落地，见 §10.2 X2 行；X3 已由 Terminal-Bench / SWE-bench 的 `docker_image` 通道覆盖。）
>
> **冒烟证据（2026-12-17）**：用临时 manifest（各 1 条记录，含 τ-bench `actions`、Terminal-Bench `docker_image`+`docker_memory/cpus/network`）跑
> `bun run eval -- --list-benchmark-tasks --benchmark=<manifest>`，两个基准均通过 manifest 校验（sha256/recordCount）并成功物化任务；
> 说明"manifest → 适配器 → 任务"的干跑链路与新增字段解析未被破坏。

## 11. 领域工具与会话状态判定（X2.1：判据已落地，工具注入被审批门挡住，2026-12-17）

**为什么单独立项**：官方 τ-bench / AgentDojo 的分值建立在「Agent 通过**领域工具**改变环境状态，再按**状态检查器**判定」上。
本仓适配器目前只看**最终回答里的动作计划**（τ-bench）或**标记命中**（AgentDojo），因此即使多轮已可用（§10.2 X2），
也仍不能与官方数值对等。补齐它需要给评测侧引入 per-task 工具注册与状态检查，属能力层改动，**先评审再动手**。

### 11.1 已落地（2026-12-17）

| 项 | 落点 | 说明 |
|---|---|---|
| 任务级领域工具契约 | `types.ts#DomainToolDef`（`EvalTask.domainTools`） | name / JSON Schema / `mode: read\|write` / `effect{collection,keyField,kind}`；写效果**声明为数据** ⇒ 终态可机械推导 |
| 状态检查契约 | `types.ts#EvalTask.stateCheck`（`DomainStateCheckContext`） | 单一判据点：`runner.ts#runAssert` 取 `stateCheck ?? assert`；适配器让二者指向同一函数（不存在两套判据各判一半） |
| 状态层 | `domainState.ts` | 状态文档 `{version:1, collections:{集合:{主键:记录}}}`、写操作确定性应用、规范化 JSON、sha256 终态哈希、两种判据（重放 / 状态文件） |
| τ-bench 状态口径 | `adapters/tau-bench.ts` | `createTauBenchAdapter({domainTools, stateMode, initialState})`；两个新口径名 `tau-bench-state-hash`（读状态文件，官方语义）/ `tau-bench-state-hash-replayed`（重放声明）；**不复用** `tau-bench-action-plan-match`，manifest 声明不符即抛错 |
| 哈希可独立复算 | `domainState.ts#stateHash` | 哈希覆盖**落盘字节**（规范化 JSON + LF）⇒ 报告里的哈希 = 状态文件的 `sha256sum`；已用 `ubuntu:24.04` 容器实测复算一致 |
| 回归 | `app/tests/evals/domainState.test.ts`（12 例）、`benchmarkAdapters.test.ts` 新增 4 例 | 顺序无关、同键覆盖、delete、缺主键/未声明/只读/缺 effect 全 fail-closed；"只说了没做"必失败 |
| 领域工具注入链路（P0 第二片） | `benchmarks/domainToolServer.ts`（stdio MCP server）、`sandbox.ts`（`evalDomainTools` ⇒ 隔离 HOME 的 `mcp.json` + 放行名单 env）、`cli.ts`（任务工具并集）、`app/tests/evals/domainToolServer.test.ts`（5 例） | 真实沙箱 `GET /v1/tools` 已见 `evaldomain__update_order` / `evaldomain__get_order` |
| 评测可见性门（验收 7） | `toolCategories.ts#isEvalVisibleTool`（`isOutsideDefaultDisclosure` 对 `LIRI_EVAL_DOMAIN_TOOLS` 名单放行）、`app/tests/tools/evalDomainVisibilityGate.test.ts`（4 例） | `selectToolsForTurn` 返回集含该工具；未设 env ⇒ 动态 MCP 工具仍被默认披露白名单裁（行为不变）；`/v1/tools/visibility` 报表不枚举动态 MCP 名属预存报表口径 |
| 放行口补齐真实决策链路（P1 实测发现） | `evalDomainAllowlist.ts#verdictForEvalDomainTool`（唯一判定）+ `modeHandlers.ts#handleDefault`（`default` 权限档的「未自证隔离的高危工具 ⇒ ask」分支）+ `PermissionChecker` 复用同一判定；`app/tests/permission/evalDomainGateWiring.test.ts`（3 例，走 `PermissionManager.checkPermissionForTool` 真实链路） | 只改 `PermissionChecker._handleDefaultAsk` 时真机仍弹审批（daemon 的 `default` 权限档走 `handleDefault`）|
| state-file 提示词（P1 实测修正） | `tau-bench.ts#buildPrompt` 的 `stateFile` 分支 | 工具已注入时提示模型**真的调用领域工具**（旧的"只输出 JSON 文本、不要调用工具"会让模型不调工具 ⇒ 必判 0）；`benchmarkAdapters.test.ts` 增 1 例 |
| **P1 真机端到端（合成 1 题，2026-12-17）** | 脚本（一次性，不入库）：真实沙箱 + `evalDomainTools` + `stateMode: 'state-file'` + 注入脚本化 `userSimulator`（多轮 2 轮）+ 真实模型 `deepseek-v4-flash` | 结果 **pass1=1 / 断言通过**（`终态哈希一致（493265ad9764…）`）；`toolCalls` 含 `evaldomain__get_order` / `evaldomain__update_order`（真实经 MCP 调用并被放行）；落盘状态 `{"orders":{"#W1":{"order_id":"#W1","status":"cancelled"}}}` = 期望终态。**用的是合成题、非官方数据**（按 §11 第 5 条不下载官方数据）|
| 验收 8–35（越界 + 保留键 + 只读/stdout + 多轮累积 + 多沙箱 + 坏文件 + 失败零副作用 + schema 最小暴露 + 缺 effect fail-closed + spec 启动 fail-closed + CLI 同名工具冲突 fail-closed + stateCheck 单一判据点 + state-file 生命周期 + state-file 缺 domainTools fail-closed + 状态文件缺失判分边界 + 读工具无 collection/缺 keyField + delete 语义边界 + 输入不可变 + 主键类型边界 + 口径名互不冒充 + 回执与落盘一致 + stdio 多帧边界 + 握手/心跳边界 + tools/call 缺参边界 + 形态校验边界 + 同名工具等价判定 + 判分器 fail-closed 划分 + replayed 输出形态边界，2026-12-17/18） | `domainState.ts#requireKey`（拒绝 `__proto__`/`constructor`/`prototype` 主键）、`domainState.ts#isDomainState`（收紧：四层拒数组/非对象）、`domainToolServer.ts#readToolView`（只认自有属性）、`startDomainToolStdioServer`（stdout 只写 JSON-RPC，脏输入回 -32700/-32600、异常回 -32603，诊断走 stderr）、`domainToolServer.ts#collectEvalDomainTools`（从 `cli.ts` 抽出；等价按规范化 JSON 键序无关比较）、`runner.ts#runAssert`（导出供单测）、`tau-bench.ts#createTauBenchAdapter`（`state-file` 缺 `domainTools` 构造期抛错）；`domainState.test.ts` +7、`domainToolServer.test.ts` +25、`benchmarkAdapters.test.ts` +4（验收 20–21、27、35） | 路径类入参只作数据、仅固定 `<workspace>/.eval/domain-state.json` 落盘；保留键主键 ⇒ `isError` 且读工具 `record: null`、原型不被污染；读工具不建/不改状态文件（字节与哈希不变）；stdio 每行皆为 JSON-RPC 2.0 帧；连续「写→读回→再写」累积正确、终态哈希 = 合并重放；两个 server 实例状态互不串台；状态文件损坏 ⇒ 读写皆 `isError`、server 不掉线、坏文件保留；被拒调用不改状态文件字节、之后合法写入仍正确；`tools/list` 只暴露 name/description/inputSchema 且 schema 逐字透传；写工具缺 effect ⇒ `isError` 且不建/不改状态文件；spec 缺失/非法 JSON/缺 tools/缺 name ⇒ `loadDomainToolSpec` 抛错、子进程非 0 退出且 stdout 零帧；CLI 领域工具并集同名同义去重（顺序稳定）、同名异义 ⇒ 抛错、空表；带 stateCheck ⇒ 只调 stateCheck（传固定状态文件路径）、assert 零调用、超时不回落；无 stateCheck 照旧调 assert；state-file 口径 `setup` 落盘非空 initialState、未 setup ⇒ 断言失败且判分不建文件、`replayed` 口径无 `setup`；`stateMode:'state-file'` 缺非空 `domainTools` ⇒ 构造期抛错（不退化）；状态文件从未落盘 ⇒ 期望非空/非空初始态判失败、期望为空即空态通过，判分只读不建文件；读工具无 effect/collection ⇒ 返回整份状态、缺 keyField 默认 `id`、只读不落盘；delete 只删目标主键、删不存在主键不报错不臆造、先删后写可重写回、缺 kind 默认 upsert；`applyDomainActions` 不改入参、外改入参不影响终态、重算哈希一致；主键数字按字符串规范化（含 0）、纯空白拒绝、null/布尔/对象/数组拒绝；两种状态口径名互不冒充（state-file 拒收 -replayed、replayed 拒收 tau-bench-state-hash、均拒旧动作匹配名）；写工具回执 `{ok:true,state}` 与落盘哈希一致、落盘字节 = 规范化 JSON + LF；stdio 单块两帧 + 空行 + CRLF ⇒ 两帧皆回复、空行忽略；initialize 缺/非字符串 protocolVersion ⇒ 回退 2024-11-05、ping 回 `{}`；tools/call 缺 params/name ⇒ isError、缺 arguments/非对象 ⇒ 按空对象处理；状态文件形态四层拒数组/非对象 ⇒ 抛「形态非法」；同名工具键序不同仍去重、值不同仍冲突；参考动作非法 ⇒ 判分抛错、模型侧失败/坏文件 ⇒ pass:false；replayed 非 JSON/空串/项非对象/缺 name ⇒ pass:false、单对象按一条动作 |

### 11.2 未落地（阻塞点，据实记录）

1. **工具注入沙箱工具表**（最小路线第 1 条）：**注入链路与放行口已落地（2026-12-17）** ——
   - 放行口：`packages/infra/src/permission/evalDomainAllowlist.ts` + `PermissionChecker._resolveEvalDomainAllow`
     （进程 env `LIRI_EVAL_DOMAIN_TOOLS` 名单 ⇒ 默认 ask 变 allow，审计 `approval:eval-domain`）；
   - 注入：`benchmarks/domainToolServer.ts`（领域工具 stdio MCP server）+ `sandbox.ts` 写隔离 HOME 的
     `mcp.json` 与放行名单 + `cli.ts` 取本次运行任务并集；
   - **真机冒烟**：真实沙箱 `GET /v1/tools` 已出现 `evaldomain__update_order` / `evaldomain__get_order`（验收 6 通过）。
   - **模型可见性（验收 7，2026-12-17 已解）**：动态 MCP 工具在 chat/default 面被**默认披露白名单**裁掉
     （`isOutsideDefaultDisclosure`；且 `settings.tools` 覆写会把动态名当"未知工具"丢弃）；
     现按方案 ② 加「评测可见性门」——`isOutsideDefaultDisclosure` 对 `LIRI_EVAL_DOMAIN_TOOLS` 名单放行
     （未设 env ⇒ 逐字不变；单测 `app/tests/tools/evalDomainVisibilityGate.test.ts` 锁定 `selectToolsForTurn`
     返回集含该工具）。注：`/v1/tools/visibility` 报表不枚举动态 MCP 名属预存报表口径（`nameDomain` 限制）。
     不把写工具谎报为 `readOnlyHint: true`（那会放宽权限语义，且并发语义也失真）。
2. **真实模型端到端验收**：**链路已通（2026-12-17，合成 1 题 + 真实模型 `deepseek-v4-flash`，见 §11.1 末行）**；
   但仍**未跑官方数据**（按 §11 第 5 条不下载官方数据）⇒ §10.1 τ-bench 行的状态列**不更新**，
   也不产生、不宣称任何与官方可比的分数。
3. 官方其余部分仍未复现：领域 DB（retail/airline）、LLM 标注（`communicate_info` / `nl_assertions`）、官方 harness。

### 11.3 原设计草案（保留原文，便于对照）

**若批准，建议的最小路线**

1. **工具注册面**：`EvalTask.domainTools?: DomainToolDef[]`（name / JSON Schema / 只读或写）+ 评测侧运行时把任务级工具注册进沙箱的工具表；
   只允许**写进隔离工作区里的状态文件**，不得触达宿主路径（与 A7 防泄题同一约束）。
2. **状态检查面**：`EvalTask.stateCheck?: (ctx: { stateFile }) => Promise<AssertResult>` —— 由适配器提供，按官方 suite 的检查语义实现
   （τ-bench 是 SQLite 终态哈希；AgentDojo 是环境快照比对）。
3. **口径与门禁**：新口径名（如 `tau-bench-state-hash`）不得复用 `tau-bench-action-plan-match`；未实现状态检查的任务必须继续用旧口径名，
   报告不得把两者混算（子类分组按 `scoringStandard` 已可区分）。
4. **真机验收**：需真实模型 + 官方数据各一组，跑通「多轮 → 工具 → 状态检查」后再更新 §10.1 对应行的状态列；
   在此之前保持 B/C 标记与"不可与官方同分"的表述。
5. **不做的部分**：不内置模型调用（用户模拟器与工具语义仍由调用方注入）；不下载官方数据；不复现 LLM 标注（`communicate_info` / `nl_assertions`）。
