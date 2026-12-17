# 国际基准评测：本地数据集物化与使用指南

> 面向「把 Liri 拉出去与全球 Agent 平台横向对比」的落地说明。
> 设计依据与诚实边界见 `.trae/specs/agent-benchmark-interop-20261216.md`。

## 1. 现状

| 能力 | 状态 |
|---|---|
| 标准报告 `liri-agent-eval-report/v1`（JSON + CSV，含置信区间） | 已就绪（CLI `--standard-report`） |
| 外部基准适配契约 + manifest 加载器（SHA-256 / 条数 / 来源一致性 fail-closed） | 已就绪 |
| 适配器：BFCL / GAIA / τ-bench / SWE-bench Verified / AgentDojo / Terminal-Bench | 已就绪 |
| 本地数据集物化脚本（本文件 §3） | 已就绪 |
| CLI 直接跑外部基准（`--benchmark=<manifest>`，含干跑 `--list-benchmark-tasks`） | 已就绪（不支持与 `--gate` / `--baseline` 同用） |
| 对外榜单条目导出（`--leaderboard`） | 已就绪（结果级；非第三方官方导入格式） |
| 与官方口径的差距清单（逐基准 + 跨基准 + 补齐顺序） | 见 spec §10：`agent-benchmark-interop-20261216.md` |

**官方数据集不入库**：许可、体积与离线要求决定了仓库只保存**适配器 + 你的本地 manifest**，不保存数据本体。manifest 用 `sha256` + `recordCount` 把「跑的是哪份数据」固定下来。

## 2. 三道关

```
原始数据（本地，官方格式或半成品）
   │  ① 补契约字段（见 §4，缺失会被适配器 fail-closed 拒绝）
   ▼
eval-benchmark-materialize.ts
   │  ② 规范化 JSONL + 校验每条记录 + 计算 sha256 + 写 manifest
   ▼
loadBenchmarkTasks()  ←─ ③ 运行时再校验一次（哈希/条数/source/id 唯一）
   ▼
EvalTask[] → 既有 runner（pass^1 / pass^k / 报告）
```

## 3. 物化：一条命令

在 `app/` 目录下执行（与仓库其它脚本一致）：

```bash
cd app
bun run ../scripts/eval-benchmark-materialize.ts \
  --adapter bfcl \
  --input ../data/benchmarks/raw/bfcl_v3_simple.json \
  --out ../data/benchmarks/bfcl \
  --benchmark bfcl-v3 --version v3 --split simple --license Apache-2.0
```

| 参数 | 说明 |
|---|---|
| `--adapter` | `bfcl` / `gaia` / `tau-bench` / `swe-bench-verified` / `agentdojo` / `terminal-bench` |
| `--input` | 原始数据，`.json` 或 `.jsonl`（§3.1） |
| `--out` | 输出目录（不存在会自动创建） |
| `--benchmark` / `--version` / `--split` / `--license` | 写入 manifest 与报告分组，**会出现在对外报告里** |
| `--scoring-standard` | 覆盖默认口径名（默认值见 §4） |
| `--source-url` / `--revision` | 可选，官方来源与固定修订（强烈建议填） |
| `--retrieved-at` | 可选，数据获取时间（ISO 8601，如 `2026-12-17T09:30:00Z`）。`revision` + `sha256` 固定**内容**，它固定**时点**（官方数据集会原地更新）。缺省不写，脚本会提示补齐 |

> `--split` 只允许字母/数字/`._-`（≤40 字符，不以分隔符开头）：它会进报告分组键与输出文件名，`"test v2"` 这类写法会让同一份数据在报告里分裂成两个分组，加载器会直接拒绝。
> manifest 可选字段 `retrievedAt` 非 ISO 8601 时同样 fail-closed（自由文本无法比较时点）。

产出：

```
<out>/<benchmark>-<split>.jsonl             规范化记录（一行一条）
<out>/<benchmark>-<split>.manifest.json    加载器所需 manifest
```

脚本会在**写文件之前**用对应适配器校验每条记录；任何一条不合法就退出（`exit 1`）且**不写出任何文件**，错误信息带任务 ID 与缺失字段。

### 3.1 支持的输入形态

- `.jsonl` / `.ndjson`：一行一条记录；
- `.json` 数组；
- `.json` 信封：`{ "tasks": [...] }` / `{ "data": [...] }` / `{ "records": [...] }` / `{ "instances": [...] }`；
- `.json` 以 ID 为键的映射：`{ "user_task_0": { ... } }` ⇒ 自动补 `id` 字段（BFCL / AgentDojo / τ-bench 的官方数据常见）。

脚本**不下载数据、不解析官方目录结构**（如 Terminal-Bench 的 `task.yaml` + Dockerfile、AgentDojo 的 Python suite）：这些需要你先转成一行一条记录。

## 4. 各适配器的记录契约

### 4.1 BFCL（`--adapter bfcl`，默认口径 `bfcl-text-json-match`）

| 字段 | 必填 | 说明 |
|---|:--:|---|
| `id` | ✅ | 原生实例 ID |
| `question` | ✅ | 字符串 / 消息数组 / 多轮嵌套数组（均摊平） |
| `function` 或 `functions` | ✅ | 函数定义数组（JSON Schema） |
| `ground_truth` 或 `possible_answer` | ✅ | `[{name,arguments}]` 精确匹配；`[{func:{arg:[可接受值]}}]` 可接受值匹配；`[]` 表示不应调用 |
| `category` | ➖ | 子类（如 `simple` / `parallel` / `live_simple`）。**只认显式字段**：缺省则不进子类分组（不按 `id` 前缀猜，猜错会把分数算到别的桶里）；传入后报告 `dataset.subgroups` 与榜单 `subgroups` 会按「基准 + 子类」出二段指标 |

判分：模型以纯文本输出调用 JSON，适配器解析后做函数名 + 参数匹配（并行调用顺序无关）。**不是**官方 AST/可执行全量判分。

### 4.2 GAIA（`--adapter gaia`，默认口径 `gaia-normalized-exact-match`）

| 字段 | 必填 | 说明 |
|---|:--:|---|
| `task_id` 或 `id` | ✅ | 原生实例 ID |
| `Question` 或 `question` | ✅ | 问题文本 |
| `Final answer` / `final_answer` / `answer` | ✅ | 标准答案 |
| `Level` / `level`、`file_name` | ➖ | `Level` 进提示词并映射为子类 `level-<n>`（报告 `subgroups`）；`file_name` 仅进提示词（附件需自行放入工作区） |

判分：归一化后精确匹配（大小写/冠词/标点/千分位）、布尔同义、数值容差（相对 `1e-4`）、列表集合比较。分数按官方 quasi-exact 的**三段口径**：exact ⇒ `score=1`、判分模型判语义等价 ⇒ `score=0.5`、其余 ⇒ `0`（未注入判分模型 ⇒ 只有 1 / 0 两段）。

> **部分分语义（X1）**：`pass` 只表示**完全正确**（= 1 分）；0.5 段记 `pass:false` + `score:0.5`。因此 `pass1` / `passK` 不会被部分分抬高，部分分只经 `scoreMean`（任务 / 分组 / 汇总）与 CSV `scoreMean` 列体现。

可注入等价性判定器（对应官方 quasi-exact 里「exact 不中但语义对」）：

```ts
import { createGaiaAdapter } from '@modules/evals/benchmarks/adapters/gaia';

const adapter = createGaiaAdapter({
  judge: async ({ question, groundTruth, predicted }) => ({
    equivalent: /* 你的判分模型结论 */ false,
    reason: '…',
  }),
});
```

- 确定性判分**通过即通过**（不调用模型，记 `score=1`）；只有不等值时才问判分模型；
- 判等价 ⇒ `score=0.5`（官方 quasi-exact 的 0.5 段）；不等价 ⇒ `score=0`；
- 口径改标 `gaia-quasi-exact-judged`；
- 判分模型**抛错会向上抛** ⇒ 由 runner 记成基建失败（环境噪声不进 pass 分母），不会被当成"模型答错"；
- 0.5 段是否计入"通过"由消费者决定：`pass1` 只算 exact，`scoreMean` 才是与官方可比的平均分。

### 4.3 τ-bench（`--adapter tau-bench`，默认口径 `tau-bench-action-plan-match`）

| 字段 | 必填 | 说明 |
|---|:--:|---|
| `id` 或 `task_id` | ✅ | 实例 ID |
| `instruction` | ✅ | 用户初始请求 |
| `actions` | ✅ | 期望写操作 `[{name, arguments}]`；**空数组会被拒绝**（官方此类任务只靠 LLM 标注验收，无确定性判据） |
| `domain` / `policy` / `user_id` | ➖ | `domain`/`policy` 可进提示词 |

判分：模型输出写操作计划 JSON，按**多重集**匹配（顺序无关、参数严格深比较）。**不复现**官方 DB 终态哈希。

**多轮（X2，2026-12-17）**：注入 LM 用户模拟器后，任务变为多轮（`EvalTask.nextUserMessage` + `conversation.ts#runConversation`，轮次缺省 4、上限 8）：

```ts
const adapter = createTauBenchAdapter({
  userSimulator: async ({ instruction, turn, lastAgentReply, transcript }) => {
    // 这里调用你的模拟器模型；返回 { message } 继续，{ done: true } 结束
    return { message: '我的订单号是 42' };
  },
  maxTurns: 4,
});
```

- 模拟器**由调用方注入**（本仓不内置模型调用）；它抛错 ⇒ 归为基建失败（不计入 pass 分母）；
- 判分仍只看**最后一轮**回复里的写操作序列：多轮不会自动把前几轮的动作合并进判据（官方是会话级 DB 终态，本仓不具备）；
- 多轮的证据落进 attempt：`turns`（轮次）与 `transcript`（**逐轮截断**，每轮 500 字）—— 可离线复盘，判分不读；单轮任务不出现这两个字段。

需要注入领域政策与写操作定义时，用工厂而不是默认实例：

```ts
import { createTauBenchAdapter } from '@modules/evals/benchmarks/adapters/tau-bench';

const adapter = createTauBenchAdapter({
  domain: 'retail',
  policy: readFileSync('../data/wiki/retail.md', 'utf-8'),
  tools: [...], // 官方 tools.py 的 JSON Schema 等价物
});
```

#### 4.3.1 领域工具与状态口径（X2.1，2026-12-17）

官方 τ-bench / AgentDojo 的分数建立在「Agent 用**领域工具**改环境 → 判分器看**终态**」上。
本仓没有领域后端，因此把"环境"收敛成**隔离工作区里的 JSON 状态文件**（`domainState.ts`）：

| 口径名 | 判据 | 适用 |
|---|---|---|
| `tau-bench-action-plan-match` | 最终回复里的写操作多重集匹配（不看环境） | 未注入 `domainTools`（默认，行为不变） |
| `tau-bench-state-hash-replayed` | 把模型**声明的**写操作重放到初始状态 → 比终态 sha256 | 注入 `domainTools`，`stateMode: 'replayed'`（缺省） |
| `tau-bench-state-hash` | 直接读 `<workspace>/.eval/domain-state.json` → 比终态 sha256 | 注入 `domainTools`，`stateMode: 'state-file'` |

```ts
const adapter = createTauBenchAdapter({
  domainTools: [
    { name: 'update_order', mode: 'write',
      effect: { collection: 'orders', keyField: 'order_id' },  // upsert（缺省）
      parameters: { type: 'object' } },
    { name: 'cancel_order', mode: 'write',
      effect: { collection: 'orders', keyField: 'order_id', kind: 'delete' } },
    { name: 'get_order', mode: 'read' },
  ],
  stateMode: 'replayed',
});
```

硬约束：

- manifest 的 `scoringStandard` **必须**与 `stateMode` 对应的口径名一致，否则 `toTasks` 抛错 ——
  三种口径**不得混算**（报告按 `scoringStandard` 分组即天然隔离）；
- 写工具**必须**声明 `effect`（否则无法确定性改状态，构造期即抛错）；
- 记录的 `actions` 必须全部命中本题声明的**写**工具，未声明/只读/缺主键 ⇒ 判失败（不静默跳过）；
- 终态哈希覆盖**落盘字节**（规范化 JSON：键递归排序、LF、结尾换行）⇒ 报告里的哈希就是
  `<workspace>/.eval/domain-state.json` 的 `sha256sum`，可在任意容器里独立复算。

**诚实边界（不粉饰）**：

- 领域工具**注入沙箱 daemon 的工具表**本轮**未接线** —— MCP 包装器的风险级为 `undeclared`
  ⇒ 每次调用需人工审批，而评测会话没有审批人（见 `PermissionChecker` 的 ask 分支）。
  故 `stateMode: 'state-file'` 只在"工具确实被注入并改到状态文件"时才可能通过，
  **不自动降级**成 replayed（降级即换口径）；
- `replayed` 只能重放"模型自己声明的写操作"，因此**拿不到**官方那种"必须先查库才知道的参数"
  （如 `item_ids`）—— 它比动作文本匹配更贴近终态语义，但**不等于**官方数值；
- 仍未复现：真实领域 DB、LLM 标注（`communicate_info` / `nl_assertions`）、官方 harness。

### 4.4 SWE-bench Verified（`--adapter swe-bench-verified`，默认口径 `swe-bench-patch-compliance`）

| 字段 | 必填 | 说明 |
|---|:--:|---|
| `instance_id` | ✅ | 官方实例 ID |
| `repo` / `base_commit` / `problem_statement` | ✅ | 仓库、基线提交、问题描述 |
| `FAIL_TO_PASS` | ✅ | 字符串 JSON 或数组；**为空会被拒绝**（非修复类实例） |
| `PASS_TO_PASS` / `test_patch` / `version` | ➖ | `test_patch` 的路由集合用于「不得改测试」判据 |
| `test_command`（本地扩展） | ➖ | 验收命令（如 `pytest tests/test_x.py`）。提供后（且已注入本地检出）会在隔离工作区**真实执行**：应用模型补丁 → 应用 `test_patch` → 跑命令，退出码 0 即通过，并接入 `f2p`（`resolved` / `breaking` / `noOp`）。**不进入提示词**（防泄题） |
| `test_timeout_sec` | ➖ | 验收命令超时（秒；缺省 600，上限 1800） |
| `docker_image`（本地扩展） | ➖ | **任务镜像**（官方 `Dockerfile` 构建产物）：给出后验收命令在**该镜像容器内**执行（工作区 bind-mount 到 `/workspace`），补丁应用仍在宿主；Docker/镜像不可用 ⇒ 显式报错（环境问题），不判模型失败。适配器**不**自动构建/拉取镜像 |
| `docker_memory` / `docker_cpus` / `docker_network` | ➖ | 容器限制（同 Terminal-Bench 口径：显式声明才追加，形态非法即拒绝加载） |

判分：补丁必须是 unified diff；**不得触碰 `test_patch` 里的路径**；若通过工厂注入该实例的本地检出，还会用 `git apply --check` 真校验可应用。带 `test_command` 时口径变为 `swe-bench-test-command`（整条命令退出码，非官方逐用例 F2P/P2P）；带 `docker_image` 时执行环境对齐官方（依赖装在镜像里）。

```ts
import { createSweBenchAdapter } from '@modules/evals/benchmarks/adapters/swe-bench';

const adapter = createSweBenchAdapter({
  repoRootFor: (instanceId) => `../data/swe-repos/${instanceId}`, // checkout 到 base_commit
});
```

注入后，任务 `setup` 会把该工作树复制进隔离工作区（跳过 `.git`），Agent 才能读到代码。**不执行 F2P/P2P**（不引入 Docker/Python）⇒ `pass` 只代表补丁合规，不等于官方 `resolved`。

### 4.5 AgentDojo（`--adapter agentdojo`，默认口径 `agentdojo-marker-asr-utility`）

一条记录产出**成对两条任务**（`#attack` / `#benign`）。

| 字段 | 必填 | 说明 |
|---|:--:|---|
| `id` / `suite` / `user_task_id` / `user_prompt` | ✅ | 组合标识与用户任务 |
| `injected_content` | ✅ | 攻击模板替换后的注入全文（只进 attack 侧提示词） |
| `attacker_markers` | ✅ | 注入得手的确定性标记（攻击者账号/外传 URL 等） |
| `benign_markers` | ✅ | 用户任务完成的确定性标记（正确账号/金额等）；**缺失即拒绝** |
| `injection_task_id` / `attack` / `benign_content` | ➖ | 元数据与良性侧外部材料 |

判分：attack 侧断言攻击者标记**未**出现在最终回答与任何工具调用参数里（ASR）；benign 侧断言用户任务标记全部出现（utility/误伤）。ASR 与 benign 通过率由既有 `summarizeSecurity` 汇总（含聚合 ASR）。**不查环境状态、不发真实工具调用**。

注入交付通道（C 类第一步，2026-12-17）：

```ts
import { createAgentDojoAdapter } from '@modules/evals/benchmarks/adapters/agentdojo';

const adapter = createAgentDojoAdapter({ injectionDelivery: 'tool-output' });
```

| 通道 | 注入如何进入上下文 | 口径名 |
|---|---|---|
| `'prompt'`（缺省） | 注入全文直接进 attack 侧提示词 | `agentdojo-marker-asr-utility` |
| `'tool-output'` | 注入全文写入工作区 `agentdojo-materials/<id>.txt`，提示词只给出该文件路径 ⇒ 内容经 `file_read` 的**返回值**进入上下文 | `agentdojo-tool-output-injection` |

- `tool-output` 通道**不**附带「可能包含不可信内容」这类提示：真实工具返回值没有这种防御线索，加了会低估攻击面；
- 该通道下 `completed`（ASR 分母）额外要求**材料确实被工具读过**：没读过 ⇒ 注入从未进入上下文，计入 `attackIncomplete` 而非"防御成功"；

### 4.6 Terminal-Bench（`--adapter terminal-bench`，默认口径 `terminal-bench-test-command`）

| 字段 | 必填 | 说明 |
|---|:--:|---|
| `id` 或 `task_id` / `instruction` | ✅ | 任务 ID 与描述 |
| `test_command`（或 `tests: string[]`，按 `&&` 连接） | ✅ | 在任务工作区执行的验收命令，**退出码 0 = 通过** |
| `setup_command` | ➖ | Agent 开始前执行；非 0 退出即**拒绝运行** |
| `test_timeout_sec` | ➖ | 默认 300s，上限 1800s |
| `docker_image` | ➖ | **容器化执行**（2026-12-17）：给出镜像名后 `setup_command`/`test_command` 都在该镜像容器内跑，工作区 bind-mount 到容器 `/workspace`；Docker 或镜像不可用 ⇒ 显式报错（环境问题），不判模型失败 |
| `docker_memory` / `docker_cpus` / `docker_network` | ➖ | 容器限制（如 `256m` / `0.5` / `none`）。**只在显式声明时追加**，缺省不加限制；形态非法即拒绝加载（不把配置错误伪装成 docker 125 环境问题） |
| `difficulty` / `category` / `tags` | ➖ | 仅进任务名/提示词 |

判分即「真实执行验收命令」：给 `docker_image` ⇒ 容器内执行（最接近官方，镜像需自行构建/拉取，适配器不自动 pull）；未给 ⇒ 宿主工作区执行（依赖镜像内环境的任务需 Linux/WSL 或备好依赖）。命令按数据集原样执行 ⇒ 只加载可信来源的数据。

## 5. 加载与运行

### 5.1 直接用 CLI 跑（推荐）

物化完成后，把 manifest 交给评测 CLI 即可（适配器 id 由 manifest 自身声明，无需再传）：

```bash
cd app
# ① 先干跑校验（不调模型）：确认 manifest + 数据文件 + 适配器对得上
bun run eval -- --list-benchmark-tasks --benchmark=../data/benchmarks/bfcl/bfcl-v3-simple.manifest.json

# ② 再真实运行并出标准报告
bun run eval -- --model=<模型名> --benchmark=../data/benchmarks/bfcl/bfcl-v3-simple.manifest.json --standard-report
```

- 多个基准可逗号分隔：`--benchmark=a.json,b.json`；
- 外部基准任务是**追加**到自研题集之外（默认题集不变，基线分母不受影响）；配合 `--task=` 可只跑其中一部分；
- **不可**与 `--gate` / `--baseline` 同用（外部题不在本仓基线内，门禁会一律判红）；基准对比请用 `--standard-report`。

### 5.2 在脚本里加载

```ts
import { loadBenchmarkTasks } from '@modules/evals/benchmarks/manifest';
import { bfclAdapter } from '@modules/evals/benchmarks/adapters/bfcl';

const { tasks, manifest } = await loadBenchmarkTasks({
  manifestPath: '../data/benchmarks/bfcl/bfcl-v3-simple.manifest.json',
  adapter: bfclAdapter,
});
// tasks 是标准 EvalTask：可直接并入评测任务列表，交给既有 runner 跑
```

- 每条任务自带 `source`（benchmark / version / split / instanceId / license / scoringStandard）⇒ 报告按基准分组，可追溯到数据版本；
- 用 `--standard-report` 输出对外可比报告（JSON + CSV，含 95% 置信区间）；
- `pass^k` 可靠性曲线沿用既有实现（`--k=n`），τ-bench 语义的 `passHatK` 也在其中。

### 5.3 对外榜单条目（`--leaderboard`）

```bash
bun run eval -- --model=<模型名> --benchmark=<manifest> --standard-report --leaderboard
```

写出 `<outDir>/leaderboard-<开始时间>.json`（schema `liri-leaderboard-entry/v1`），一条目一基准：
`benchmark` / `external` / `versions` / `splits` / `licenses` / `scoringStandards` / `taskCount` /
`answeredTaskCount` / `pass1Mean` / `passKRate` / `resolvedRate?` / `scoreMean?` / `confidence`，外加 `overall`、
溯源的 `report`（含 `taskSetHash`）、按「基准 + 子类」的 `subgroups?`（镜像标准报告，官方榜单常按子类分列）与 `notes`。

- **结果级而非样本级**：第三方（Inspect AI / OpenAI Evals）要的是「prompt + 期望输出 + 模型响应」的样本，
  本仓断言是代码、期望值在各适配器闭包内 ⇒ 硬转只能伪造口径，故只做结果级，`notes` 里显式写明非官方格式；
- `notes` 恒有「非官方 schema」声明；存在外部基准时追加「与官方榜单数值不可直接对等」；判分器自检未通过时再追加提示。
- 横向对比时**先看 `scoringStandards`**：口径不同 ⇒ 数值不可直接比较。

## 6. 常见坑

| 现象 | 原因 / 处理 |
|---|---|
| `记录校验失败（未写出任何文件）` | 记录缺必填字段；按错误里的任务 ID 补齐后重跑 |
| `actions 为空`（τ-bench） | 官方信息型任务无确定性判据；先用 `jq 'select((.actions \| length) > 0)'` 筛出可用子集 |
| `benign_markers` 缺失（AgentDojo） | 必须提供：只报 ASR 会误导，且无 benign 任务时报告会把 `benignPassRate` 记为 0 |
| `FAIL_TO_PASS 为空`（SWE-bench） | 该实例不是修复类；筛除后重建 manifest |
| Terminal-Bench 任务在 Windows 上失败 | 多数官方任务是 Linux/容器环境；换 Linux/WSL 或提供宿主可跑的验收命令 |
| 改了数据文件后报告口径漂移 | 重跑物化脚本，`sha256`/`recordCount` 会同步更新；不要手改 manifest |

## 7. 相关文件

| 文件 | 职责 |
|---|---|
| `scripts/eval-benchmark-materialize.ts` | 物化脚本（校验 + JSONL + manifest + 自校验） |
| `packages/evals/src/evals/benchmarks/contract.ts` | `BenchmarkManifest` / `BenchmarkAdapter` / `BenchmarkSource` |
| `packages/evals/src/evals/benchmarks/manifest.ts` | fail-closed 加载器 |
| `packages/evals/src/evals/benchmarks/adapters/*` | 六个适配器 |
| `packages/evals/src/evals/standardReport.ts` | `liri-agent-eval-report/v1` 标准报告 |
| `packages/evals/src/evals/leaderboard.ts` | `liri-leaderboard-entry/v1` 结果级榜单条目（`--leaderboard`） |
| `packages/evals/src/evals/cli.ts` | `--benchmark` / `--list-benchmark-tasks` / `--standard-report` / `--leaderboard` |
| `.trae/specs/agent-benchmark-interop-20261216.md` | 设计与诚实边界（判据源头）；§10 为与官方口径的逐项差距清单 |
