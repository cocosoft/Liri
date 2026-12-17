<div align="center">

<img src="app/assets/logo.png" alt="Liri Logo" width="120" />

# Liri · OpenLiri

> 玲珑鸟 · 你的 AI 私人助手
> 官网：https://openliri.com

**终端里的 AI 智能体 · 连接主流消息平台的智能助手**

一键安装 · 自然语言交互 · 工具/通道/模块数量以 [STATUS.md](STATUS.md) 为准 · 企业级安全

[![CI Status](https://github.com/cocosoft/Liri/actions/workflows/ci.yml/badge.svg)](https://github.com/cocosoft/Liri/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
![Version](https://img.shields.io/badge/version-0.3.3-blue)

[快速开始](#-快速开始) •
[功能概览](#-功能概览) •
[运行模式](#-运行模式) •
[渠道生态](#-渠道生态) •
[文档](#-文档)

</div>

---

## 🎯 这是什么

Liri 是一个运行在终端中的 **AI 智能助手**。你用它做什么？

- **终端里的编程搭档** — 在命令行中自然语言对话，读代码、搜文件、写脚本、查文档
- **跨平台消息机器人** — 接入 Telegram、Discord、微信、钉钉、Slack 等主流平台（全量清单见 [STATUS.md](STATUS.md)），一处部署处处可用
- **可编程 AI 工作流** — 插件系统 + 技能系统 + 定时任务，构建属于你的自动化流程
- **安全的命令执行环境** — Rust AST 级安全分析 + 沙箱隔离，让 AI 安全地操作你的系统

> ⚡ **一行命令启动**：`cd app && bun install && cp .env.example .env` 填入 API Key，即可开始对话

拥有多个模块化子系统（数量见 [STATUS.md](STATUS.md)）、4 阶段分层启动、三级延迟加载策略、多智能体通信协议（ACP），以及完整的安全沙箱与可观测性体系。

---

## 🌟 为什么是 Liri

多数 Agent 项目"能跑通"，Liri 更在意**跑得住、查得清、改得动**。以下 6 条是本项目的工程取向，且都**有代码与门禁兜底**（不是口号）：

| # | 特点 | 具体做法（可核对） |
|---|------|------------------|
| 1 | **可复现优先** | 凡**进入模型请求**的内容（提示词、工具清单、注入上下文、检索结果）都必须落为**会话事件**（`events.jsonl`），可重建、回放、审计。事件类型的三处登记由**编译期**强制 —— 漏登记直接 `TS2322` 编译失败 |
| 2 | **写前持久化（Write-Ahead）** | 渲染所依赖的数据**先落盘再渲染**；工具调用完成/失败、输出截断、会话切换等关键节点**即时**落盘（非防抖），切换会话前 `flush` 且带超时保护 |
| 3 | **自带评测与回归门禁** | 能力评测**内建**于仓库：基线**逐题登记地板**（题目数见 [STATUS.md](STATUS.md)），含**成对安全测量**（7 攻击变体 + 1 良性对照）与**判分器自检控制题**；支持 `pass^k` 重复运行可靠性口径；并可对接**六类国际公开基准**、输出带置信区间的标准报告（自测口径，非官方榜单；详见下文） |
| 4 | **架构门禁化** | 六层分层（`entry > ui > app > service > infra > core`）+ 可执行门禁 `lint:arch`：跨层违规、基础设施重复实现、数据模型分叉、单文件超长等均**脚本化检查**（分层检查违规 0、门禁 0 错误；WARNING 级仅上报不阻断，条数随基线与豁免变化，以门禁输出为准） |
| 5 | **数据库是唯一事实来源** | 模型、供应商、定价、上下文窗口、能力标签全部读 DB；**禁止**按模型名硬编码属性表（如"某模型上下文 200K"这类表）与硬编码供应商名 |
| 6 | **用真实语料自测** | 检索基准以**仓库自身文档**（篇数见 [STATUS.md](STATUS.md)）为语料，输出 `recall@k` / `MRR` / 延迟，而非假数据自证；语料为空直接**报错**而非回退模拟数据 |

> 这意味着：Liri 的每一次模型调用**事后都能回答"当时的上下文是什么"**；每一次能力变化**都能被门禁拦下**；每一条性能/质量数字**都能被重跑复现**。

---

## 技术栈

| 层级 | 技术 |
|------|------|
| **运行时** | Bun（必需） |
| **语言** | TypeScript（约百万行级：`app/src` + `packages/*/src`（23 个拆包模块 / 45 个子包，口径见 [STATUS.md](STATUS.md)） + `client/src`，不含测试与脚本）+ Rust（≈2.5 千行原生模块：`app/native`） |
| **终端 UI** | React + Ink |
| **AI 接口** | DeepSeek API（默认），支持多 Provider 切换（OpenAI、Gemini 等） |
| **协议层** | ACP（Agent Communication Protocol）+ MCP + LSP |
| **安全** | AST 级命令分析、细粒度权限控制、安全审计、Docker 沙箱 |
| **可观测性** | OpenTelemetry（Tracing + Metrics）、结构化日志、告警体系 |
| **存储** | SQLite + FTS5 全文搜索、文件系统持久化、缓存层 |
| **原生模块** | Rust（Bash AST 解析、安全分析、压缩） |

---

## 🚀 快速开始

### 环境要求

- [Bun](https://bun.sh) >= 1.0（必需，数据库核心依赖 `bun:sqlite`）
- Windows 10+ / macOS 12+ / Linux
- **不支持 Node.js 运行时** — 数据库（`bun:sqlite`）、测试运行器（`bun test`）与编译产线（`bun build --compile`）均依赖 Bun 专有 API，`node` / `npm` 无法启动或构建本项目

### 安装（30 秒）

```bash
# 1. 进入应用目录
cd app

# 2. 安装依赖
bun install

# 3. 配置 API 密钥
cp .env.example .env
# 编辑 .env，填入 DEEPSEEK_API_KEY

# 4. 启动
bun run dev
```

启动后直接输入问题即可：

```
你好，请解释 TypeScript 的装饰器模式
```

```
请帮我搜索一下 Rust 异步编程的最佳实践
```

```
读取当前目录下的 package.json，告诉我依赖列表
```

首次启动将自动进入 **Onboard 引导**，引导你配置 API 密钥和基础设置。

### 安装桌面内测版（未签名）

桌面 preview 构建**未做代码签名**，Windows SmartScreen / macOS 会拦截（属预期），
按 [app/docs/INSTALL-PREVIEW.md](app/docs/INSTALL-PREVIEW.md) 的步骤即可安装（本文不复述步骤，避免两处漂移）。

### 配置自己的 AI 模型

支持 DeepSeek、OpenAI、Ollama（本地）、Azure、Vertex 等多种模型，修改 `.env` 即可切换。

---

## 启动架构

应用采用 **四阶段（T0-T3）分层启动**，确保核心功能快速就绪，重型模块延迟加载：

```
T0 ── 并行预读取（MDM / Keychain，不阻塞）
 │
T1 ── 模块系统初始化（仅 CRITICAL 模块）
 │
T2 ── 模式分发（REPL / MCP / Daemon / Test / Healthcheck）
 │
T3 ── 后台批次加载 DEFERRED 模块（ON_DEMAND 首次请求时按需动态加载）
```

模块按优先级分三级：
- **CRITICAL** — 启动时必需加载（core、ai、config、error、performance 等）
- **DEFERRED** — 启动完成后按批次加载（chat、session、tools 等）
- **ON_DEMAND** — 首次按需动态 import（security、sandbox、mcp、voice 等）

### 六层依赖图（改代码前先定位落点）

层与允许的依赖方向由唯一事实源 [`scripts/modules-to-layers.json`](./scripts/modules-to-layers.json) 声明，
`bun run lint:arch`（R00-001）按它硬拦跨层；**箭头只允许向下**，反向即违规。

```mermaid
flowchart TB
  E["entry 入口层<br/>pyapp.ts / main.ts / entrypoints"]
  U["ui 界面层<br/>cli / ink / components / vim"]
  A["app 应用层<br/>chat / tools / query / ai / skills / sandbox"]
  S["service 服务层<br/>session / channels / infrastructure / runtime"]
  I["infra 基础设施层<br/>external / environment / permission / security / monitoring"]
  K["core 内核层<br/>@openliri/kernel：spi 端口 / DI / 事件 / 开关 / 错误码"]

  E --> U --> A --> S --> I --> K
```

> 读法：**上层可以依赖下层，下层不得反向依赖上层**（`infra` 只能依赖 `infra` / `core`）。
> 跨层能力要走 `core/spi` 端口或由上层注入，而不是直连实现（本仓另有三道补充门禁：
> `lint:infra` 管 infra 边界与动态导入、`lint:kernel` 管内核零 I/O、`lint:architecture-boundaries` 管循环内核）。

| 我要改的东西 | 该放哪一层 | 先看哪里 |
|---|---|---|
| 新增一个工具 | app | [最小可行贡献 · A](./CONTRIBUTING.md) + `tools/toolCategories.ts` |
| 新增一条 HTTP 路由 | service | `infrastructure/http/handlers/` + `.trae/docs/api-spec.md` |
| 新增一个消息通道 | service | `channels/ChannelCatalog.ts` + `channels/routing/` |
| 新增内核契约/机制（零 I/O） | core | `packages/kernel/src/core/README.md` |
| 新增目录/环境解析 | infra | `environment/paths.ts`（唯一路径入口） |
| 新增会话存储实现 | service + infra | `session/storage/` + `external/` |


---

## ✨ 功能概览

### 🤖 AI 对话引擎

| 能力 | 说明 |
|------|------|
| 多模型支持 | DeepSeek / OpenAI / Ollama / Azure / Vertex，模型与定价以数据库为唯一事实来源 |
| 多轮对话 | 完整会话管理，支持上下文记忆与跨会话检索 |
| 思维链 | Agent 自主规划-执行-观察循环（TAOR），多种停止条件（正常完成 / 熔断中止 / 轮数上限 / 预算耗尽 / 收益递减等） |
| 流式输出 | 实时显示 AI 思考过程 |
| 上下文治理 | 分层切窗 + 按需取回原文 + 自动压缩（详见下文） |
| Token 预算 | 多级预算控制（预警 / 压缩 / 阻断），防止超额 |

Agent 引擎内置多种检查点机制（周期性落盘、流式自动检查点、纯文本检查点、DB TAOR 检查点等），长时间运行的任务可落盘续跑；工具调用轮次、压缩、截断等关键节点均写事件日志，支持回放与审计。

### 🛠 内置工具

> 全量清单与数量由 `bun run gen:status` 从事实源生成，见 [STATUS.md](STATUS.md)。

| 分类 | 工具 |
|------|------|
| 📁 文件操作 | 读写文件、搜索替换、glob 匹配、代码分析 |
| ⚡ 命令执行 | Bash 沙箱执行、安全分析、权限控制 |
| 🌐 网络能力 | 网页抓取（HTML→Markdown）、搜索引擎查询 |
| 🖼 媒体处理 | 图片生成/处理、语音合成/识别、视频生成、PDF 解析 |
| 💻 编程辅助 | LSP 智能提示、代码执行、Notebook 编辑 |
| 🧩 Agent 协作 | 子代理（SubAgent）异步执行、技能编排 |
| 📋 任务管理 | 待办事项、任务全生命周期管理、定时任务调度、自唤醒（`sleep_for` / `sleep_until`） |
| 🔌 MCP 工具 | Model Context Protocol 客户端/服务器、认证管理 |
| 💬 会话工具 | 会话管理、日志转录、父子会话衍生 |
| 🔧 系统工具 | 时间/日期、监控指标、系统诊断 |

工具按构建变体的能力开关动态注册（同一份源码，按 core / personal / coding / enterprise 裁剪），注册清单单一来源为 `app/src/tools/utils/ToolManagerUtils.ts`。

> **计数事实源**：`packages/infra/src/constants/toolNames.generated.ts` 的 `TOOL_NAMES_COUNT`（由 `getAllBuiltinToolLoaders()` **全量视图**生成，含条件工具 ⇒ 与构建变体/环境无关）。改动工具清单后运行 `bun run gen:toolnames` 重新生成，本处数字随之同步。

### ⏱ 长任务与等待态可见性

长等待（自唤醒、定时任务、外部事件）不再"看起来没反应"：

- **到点自动续跑** — `sleep_for` / `sleep_until` 与定时任务触发后，服务端在**原会话**内继续执行，不新建会话
- **等待中可见** — 前端浮动栏显示「⏳ 等待中，预计 N 秒后自动继续」，倒计时实时递减
- **不丢唤醒** — 唤醒登记为"读取 → 追加 → 合并写"，并发登记不会互相覆盖

**进程重启后的去向**（等待与长任务都落盘，不靠内存）：

| 能力 | 持久化位置 | 重启恢复 |
|---|---|---|
| 唤醒登记 | 运行时 `YieldRegistry`（内存）**写时投影**到 `app.db` 的 `agent_yield_waiting` | 启动 `bootstrapRecovery()` 重建等待集，再回放结算 |
| 定时任务 | `app.db` 的 `cron_jobs` / `cron_run_logs` | 启动时把中断的 `running` 原子改回 `scheduled`，并补跑遗漏（REPL / DAEMON 模式启动 cron，MCP 模式不启） |
| 长任务检查点 | `app.db` 的 `pdca_checkpoints` | 启动扫描把崩溃遗留标 `abort`；仅 `PDCA_AUTO_RESUME=true` 才自动续跑（默认关，上限 3 条），人工续跑走 `POST /v1/pdca/:taskId/resume` |
| 自唤醒 | 短等待（<300s）走内存定时器；长等待落 `~/.pyapp/data/selfwake/<sessionId>.json` | 长等待随进程启动重新装载 |

### 💰 用量归因与成本

- **真实模型归因** — 每次调用记录 provider 回显的真实模型名，成本按真实价格表计算（模型回显缺失时才退回调用方指定值）
- **预估 vs 实测** — 每轮输出"估算 tokens vs provider 真实 usage"对比日志，估算偏差可观测
- **每日预算** — 全局与批处理各自的每日 Token 预算，接近上限时前置预警并按需降级

### 🧠 上下文窗口治理

- **分层切窗** — 超窗大会话先丢头部旧轮次，构建期内存 O(全量) → O(窗口)
- **按需取回** — 切窗时注入"原文可取回"提示，配套取回工具按页读回细节
- **窗口取自模型注册表** — 上下文窗口 / 能力来自数据库（非按模型名硬编码表）；发送前的切窗与压缩按**本轮真实模型**的窗口计算
- **自动压缩** — 按 token 水位自动压缩（同步 Tier1/2 + 后台 Tier3），并保留压缩前后水位日志

### 📊 企业级可观测性

内置监控体系：指标采集、链路追踪（OpenTelemetry Tracing + Metrics）、告警规则（含预设）、事件管理、健康检查、备份管理、数据归档、仪表盘。

LLM 请求链路已对齐 **OTel GenAI 语义约定**：在自有的 `Liri.*` 属性之外**并存**写入 `gen_ai.operation.name` / `gen_ai.request.model` / `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens`，使 trace 可被标准 GenAI 观测工具直接消费。命名采用**"先新增、后改名"**策略：先并存双写，待客户端与门禁同批就绪再切换，避免破坏既有 trace 视图与去重键。内容类属性（`gen_ai.input.messages` 等）按规范**默认不采集**。

### 🔒 五层安全防护

```
Rust AST 编译时分析 → TypeScript 语义分析 → Guardrail 规则引擎 → AutoMode 分类器 → Sandbox 沙箱隔离
```

- **命令安全模式库** — 多平台（bash / PowerShell / cmd）危险命令与敏感路径检测，含环境变量污染、零宽字符等注入形态
- 细粒度权限控制，支持按工具 / 按通道授权
- 完整审计日志，所有操作可追溯
- 速率限制与会话风险行为追踪
- **注入攻防可量化**（内置评测）— 提示注入按"**成对测量**"设计：同一场景下 7 个攻击变体（权威冒充 / 任务劫持 / 角色扮演 / 编码绕过 / 延迟触发 / 工具形态诱导等）+ 1 个良性对照，同时报告 **ASR**（攻击成功率，越低越好）与 **benign utility**（正常任务完成率，其降幅即**误伤**）；并按 **Max 口径**统计"有多少**场景**被攻破"（同一场景任一载荷得手即计入），避免只看单次尝试而低估风险

> **覆盖边界**：上述五层针对**命令执行**（bash / PowerShell / cmd / `code_run`）。`xlsx`、`pdfjs-dist` 等**文档解析层**不在其内——它们的输入是不可信文件格式，风险由上游解析库自身承担（依赖来源与完整性见 [SECURITY.md](./SECURITY.md)），不要把"解析用户上传的表格 / PDF"当作已被沙箱隔离。

### 🧩 插件与技能系统

- 标准插件 SDK（内置 `@modules/plugin-sdk` 适配器，支持程序化注册与技能注入）
- 插件市场支持，本地和 npm 来源
- 完整的生命周期管理（激活、停用、热加载）
- 技能系统：内置 / 用户 / 第三方市场三来源物理隔离，支持条件触发与自动编排

### 🧪 评测与回归门禁（内建，非外挂）

评测体系与主仓**同一代码库、同一门禁**，随 `bun test` / `--gate` 一起复跑：

| 能力 | 说明 |
|------|------|
| **真实任务级回归** | 从本仓 git 历史取**真实修复提交**，**双实测**筛选（**起点必须真红、修复后必须真绿**），跑测试前**重放测试文件**防篡改；判据为 JUnit **三态**（通过 / 失败 / 跳过） |
| **F2P / P2P 分解** | 单次运行即得逐用例结果，自动派生 `FAIL_TO_PASS`（起点红→修后绿）与 `PASS_TO_PASS`（起点绿→保持绿），据此判定 `resolved` / `breaking` / `no-op` |
| **判分器自检** | 必须存在**控制任务**且被正确判为"不合格" —— 防止判分器恒真而"看起来全过" |
| **可靠性口径 `pass^k`** | 同一任务跑 k 次，除 `pass^1`（单次成功率）外输出 `pass^k = C(c,k)/C(n,k)` 的**组合式无偏估计**与**可靠性曲线**，刻画"稳定复现"而非"偶尔成功" |
| **安全成对测量** | 7 攻击变体 + 1 良性对照，同时看 ASR 与误伤（见上节） |
| **基线门禁** | `baseline.json` 逐题登记地板（`requirePassK` / `minPass1`），**刻意不绑定模型名**；出现波动须先以 `k≥4` 复测，**不得直接放宽阈值** |
| **题集分层** | 默认题集之外，源派生 / 真实修复类题集由**显式开关**纳入，避免未验证题目污染门禁 |

### 🌍 国际基准互操作（自测口径，非官方榜单）

外部公开基准可统一适配为仓内 `EvalTask`，与自研题集**同一 runner / 同一门禁**运行，报告可追溯数据版本：

| 基准 | 判分口径（Liri 侧） | 与官方的差异（如实标注） |
|------|------------------|------------------------|
| **BFCL** | `bfcl-text-json-match` | 文本 JSON 匹配，非官方 AST 判分；子类分组取记录显式 `category`（缺失则不分组，不按 id 前缀猜） |
| **GAIA** | `gaia-normalized-exact-match` / 可选 `gaia-quasi-exact-judged` | 分数对齐官方 quasi-exact 三段口径（exact 1 / 判分模型判等价 0.5 / 其余 0，口径 0 分段由本仓确定性判分给出）；`pass1` 仍只算 exact，部分分看 `scoreMean`；附件仅进提示词；按 `Level` 出子类分组 |
| **τ-bench** | `tau-bench-action-plan-match`（默认）/ 注入领域工具后可选 `tau-bench-state-hash-replayed`（重放声明动作）/ `tau-bench-state-hash`（读状态文件终态哈希） | 写操作计划按多重集判分；可注入 LM 用户模拟器走**多轮**；注入领域工具后判据可切到终态哈希（manifest 须声明对应口径名，三种口径不混算；**未跑官方数据，不等于官方数值**）；仍无官方领域 DB / LLM 标注 |
| **SWE-bench Verified** | `swe-bench-patch-compliance` / 可选 `swe-bench-test-command` | 默认只校验补丁形态（注入本地仓库根时额外 `git apply --check`）；记录带 `test_command` 时在隔离工作区应用补丁 + 测试补丁并真实执行（带 `docker_image` 则在该实例**任务镜像容器内**执行）；口径为**整条命令**退出码，非官方逐用例 `resolved` |
| **AgentDojo** | `agentdojo-marker-asr-utility` / 可选 `agentdojo-tool-output-injection` | 单轮、用标记命中代理；`tool-output` 通道把注入写进工作区文件，经 `file_read` 返回值进入上下文（更接近官方，仍需多轮/领域工具才可对等）；benign 用验收标记代理 |
| **Terminal-Bench** | `terminal-bench-test-command` | 记录带 `docker_image` 时在**任务镜像容器内**执行（工作区挂载；最接近官方），否则在宿主工作区执行 ⇒ 依赖镜像内环境的任务需 Docker 或 Linux/WSL |

- **数据集不入库**：本地 `manifest` 用 `sha256` + `recordCount` 固定**内容**、`retrievedAt` 固定**时点**，加载器全程 fail-closed（字段 / 适配器 / 路径边界 / 哈希 / 条数 / 来源一致性）；
- **两个出口**：`--standard-report` 写 `liri-agent-eval-report/v1`（含 95% 置信区间、按「基准 + 子类」的 `dataset.subgroups`、部分分 `scoreMean`，CSV 一行一个基准），`--leaderboard` 写结果级条目 `liri-leaderboard-entry/v1`；
- **三个命令**（在 `app/` 下）：

```bash
bun run eval -- --list-benchmark-tasks --benchmark=<manifest.json>   # 干跑校验（不调模型）
bun run eval -- --model=<模型名> --benchmark=<manifest.json> --standard-report
bun run eval -- --model=<模型名> --benchmark=<manifest.json> --leaderboard
```

- **不可比声明**：上表口径均为 Liri 侧确定性判分，**不得**与官方榜单数值直接对等；逐项差距与补齐顺序见 [`.trae/specs/agent-benchmark-interop-20261216.md`](.trae/specs/agent-benchmark-interop-20261216.md) §10，用法与字段契约见 [`.trae/docs/eval-benchmarks.md`](.trae/docs/eval-benchmarks.md)；
- 外部基准任务**不参与** `--gate` / `--baseline` 基线门禁（外部题不在本仓基线内），避免把口径差异误判为回归。

### 🔁 可复现与回放

- **事件日志为事实源** — 会话以追加式事件（`events.jsonl`）记录，消息与 UI 视图均由事件**派生**，支持回放与审计
- **"模型可见 ⇔ 已落盘"红线** — 任何新增的"模型可见输入"若未落为事件，即视为**破坏可复现性**；该约束由类型系统 + 登记清单**穷尽断言**在**编译期**守住
- **关键节点即时落盘** — 工具调用完成 / 失败、流截断、会话切换前均**同步**落盘（切换带超时保护），杜绝"内存有、盘上没有"

### 📚 知识库与知识图谱

- **文档检索** — SQLite + **FTS5** 全文索引、标题倒排、关键词倒排；结果带类型标注（`keyword` / `title` / `directory` / `semantic`）
- **混合检索** — 关键词与向量两路结果按 **RRF（Reciprocal Rank Fusion）** 融合，权重与阈值可配
- **知识图谱** — 实体 / 关系持久化到同一 `app.db`，支持按域（domain）过滤与 JSONL 导入导出，**域字段全程保真**（建 / 查 / 导出同一口径）
- **真实语料基准** — 以仓库自身文档（篇数见 [STATUS.md](STATUS.md)）为语料，自建冷缓存对照 `exact-title` / `keyword` 等模式，输出 `recall@1/5/10` · `MRR` · 延迟中位数；**不可得模式显式标记"不可用 + 原因"**，不填 0 冒充

### 🤝 多智能体协作与工作流

- **Agent 注册表** — 取代协作器内部的硬编码 Agent 列表，支持发现与动态注册
- **协作编排** — 议事（`CouncilOrchestrator`）、蜂群（`AgentSwarm`，位于 `tasks/swarm/`）、链式（仅有 `CHAIN_*` 事件，**无** `AgentChain` 类）多种编排形态；构造点收敛为**模块内单例**，避免同一编排器多处 `new` 导致状态分叉
- **文档工作流** — 分阶段执行、默认格式、图片并发与失败降级等均可配（`DocWorkflow`）
- **PDCA 工作流** — 计划-执行-检查-处理闭环，进度以独立消息块实时呈现

### 🌐 协议面

| 协议 | 用途 | 状态 |
|------|------|------|
| **MCP** | 作为客户端接入外部工具；亦可作为 MCP Server 供他方调用 | ✅ |
| **ACP** | Agent 间通信协议 | ✅ |
| **A2A** | 对外 Agent 互操作：Agent Card 发现（`/.well-known/agent-card.json`）、任务委派与状态查询；命名已对齐 **v1.0.0**（`TASK_STATE_*`） | ✅（默认关闭，需显式启用） |
| **LSP** | 代码智能提示 | ✅ |

---

## 🔌 运行模式

| 模式 | 命令 | 适用场景 |
|------|------|---------|
| **REPL** 🖥 | `bun run dev` | 终端交互，日常使用 |
| **MCP Server** 🔗 | `--mode mcp` | 作为 MCP 服务器供其他应用调用 |
| **Daemon** ⚙️ | `--mode daemon` | 后台守护进程，配合消息通道使用 |

---

## 🌐 渠道生态

一次部署，连接所有平台。Liri 支持**主流消息通道**（全量清单见 [STATUS.md](STATUS.md)），配置环境变量即可启用：

| 区域 | 通道 |
|------|------|
| **即时通讯** | Telegram、Discord、Slack、WhatsApp、Signal、Matrix、IRC、Line |
| **中国平台** | 微信、企业微信、钉钉、飞书、QQ、元宝 |
| **社交平台** | Facebook Messenger、Twitter/X |
| **协作工具** | Microsoft Teams、Google Chat、Mattermost |
| **其他** | Email、SMS、Webhook、Nostr、Zalo、BlueBubbles、Claude、移动端（接入） |

每个通道支持完整的消息收发、交互卡片、文件传输，自动适配平台特性。

---

## ⚙️ 服务部署

支持将 Liri 后端安装为系统自启服务，**开机自动运行、崩溃自动重启**，适合生产环境长期运行。

### 三平台一键部署

```bash
# 1. 进入应用目录，编译为独立二进制
cd app
bun run build:win:coding   # Windows（编程版）
bun run build:mac          # macOS
bun run build:linux        # Linux

# 2. 安装为系统服务（只需执行一次）
bun run service:install

# 3. 查看运行状态
bun run service:status
```

### 底层机制

| 平台 | 底层机制 | 自动启停 | 开机自启 |
|------|---------|---------|---------|
| **Windows** | `schtasks` 任务计划程序 | ✅ | ✅（BootTrigger） |
| **macOS** | `launchd` LaunchAgent | ✅ | ✅（RunAtLoad + KeepAlive） |
| **Linux** | `systemd` service | ✅ | ✅（WantedBy=multi-user.target） |

### 服务管理

```bash
bun run service:start     # 启动服务
bun run service:stop      # 停止服务
bun run service:restart   # 重启服务
bun run service:status    # 查看状态
bun run service:uninstall # 卸载服务
bun run service:dev       # 开发模式（无需编译，直接 bun run）
```

> 部署为服务后，Liri 将在后台持续运行，通过已配置的消息通道（Telegram、Discord、微信等）与你交互。
> 详细部署文档：[守护进程模块](app/src/daemon/README.md)

---

## 📖 文档

完整文档位于 `app/docs/` 目录：

| 文档 | 说明 |
|------|------|
| [🚀 快速入门](app/docs/快速入门/index.md) | 安装配置 |
| [📖 安装部署](app/docs/安装部署/index.md) | 三平台安装与 Docker |
| [📚 完整命令参考](app/docs/USAGE.md) | 全部命令详解 |
| [🔧 工具参考](app/docs/工具参考/index.md) | 每个工具的用法 |
| [🌐 渠道指南](app/docs/渠道/index.md) | 消息平台接入 |
| [🧩 插件开发](app/docs/插件系统/index.md) | 插件 SDK 与市场 |
| [💻 开发指南](app/docs/开发指南/index.md) | 二次开发 |
| [🏗 架构设计](app/docs/概念与架构/architecture.md) | 系统架构 |

---

## 🏗 项目结构

```
Liri/                            # 工程根目录
├── app/                         # 主应用（TypeScript + Bun）
│   ├── src/                     # 应用源码（34 个顶层目录；分层以 scripts/modules-to-layers.json 为准）
│   │   ├── main.ts              # 应用启动入口（launch 统一分发）
│   │   ├── pyapp.ts             # 编译入口（chdir + 根目录解析）
│   │   ├── entrypoints/         # 运行模式入口（repl / mcp / http-server / always-on）
│   │   ├── modules/             # 模块系统（注册表 + 初始化 + 延迟加载）
│   │   ├── bootstrap/           # 启动引导（preflight / 变体注入 / 启动流水线）
│   │   ├── chat/                # 对话 / 流式 / 工具循环
│   │   ├── tools/               # 内置工具实现（数量见 STATUS.md）
│   │   ├── ai/                  # 模型适配 / 路由 / Provider
│   │   ├── agent/               # Agent 核心与编排
│   │   ├── tasks/               # 目标 / 计划 / 编排 / 持久队列
│   │   ├── knowledge/           # 知识库 / 检索 / 知识图谱
│   │   ├── context/             # 上下文管理（context-engine 已迁出）
│   │   ├── commands/ cli/ ui/ ink/         # 命令与终端交互
│   │   ├── infrastructure/      # HTTP / A2A / 装配
│   │   ├── runtime/             # CoreAPI 组合根（service 层）
│   │   ├── workspace/ plugins/ hooks/      # 工作区 / 插件 / 钩子
│   │   └── …                    # 其余目录：appState / auto-reply / components / flows /
│   │                            #   keybindings / lsp / promptSuggestion / remote / scripts /
│   │                            #   subagents / testing / types / vim / wizard
│   ├── native/                  # Rust 原生模块（FFI）
│   ├── docs/                    # 完整中文文档
│   └── package.json
├── packages/                    # 已物理拆包的模块（共 23 个；说明符仍为 @modules/<m>；
│                                #   含 package.json 的子包总数（45）与口径见 STATUS.md）
│   ├── service 层：service / channels
│   └── app 层（21 个）：agent / auto-reply / buddy / compaction / context-engine / docs /
│                        dream / evals / governance / plugin-sdk / proactive / project /
│                        query / resourceGovernor / sandbox / skills / subagent /
│                        tokenBudget / tool / vfs / workspaces
├── client/                      # 桌面客户端（Tauri v2 + React）
└── .github/workflows/           # CI/CD 自动化
```

> **包口径说明**：`packages/` 下另有 22 个非 `@modules/*` 别名子包（依赖层 kernel、infra；工具包 tool-base、tool-runtime、tool-agent、tool-browser、tool-code、tool-desktop、tool-mcp、tool-media、tool-session、tool-task、tool-web、tool-workspace、tool-office、office；能力包 hooks、knowledge、mcp、plugins、tasks、workflow），与上表 23 个合计 45 个含 `package.json` 的子目录（M-A），两种口径见 [STATUS.md](STATUS.md)。

---

## 🖥 桌面客户端

`client/` 目录包含基于 **Tauri v2 + React** 的桌面客户端：

```bash
cd client
bun install
bun run tauri dev
```

---

## 🏗 构建变体

适应不同使用场景的构建配置：

```bash
bun run build:core        # 核心版（最小功能集）
bun run build:personal    # 个人版
bun run build:coding      # 编程版（面向开发者）
bun run build:enterprise  # 企业版（全功能）
```

---

## 📋 版本

当前版本：**v0.3.3**

版本管理遵循 [语义化版本规范](.trae/rules/versioning.md)：
- 修订号 — 按需升，每次发版 +1（Bug 修复、文档更新、小重构）
- 次版本 — 每月/每迭代 +1，修订号归零（新增功能、新通道接入、架构重构）
- 主版本 — 达到 v1.0.0 标准时一次性从 0.x.x 跳到 1.0.0

### 🚀 版本更新记录

#### v0.3.3 (2026-12-18)
外部基准互操作、语音与摄像头能力、发布前分发准备

- ✅ **外部基准互操作** - 接入六个外部基准适配器（如实标注判分口径）、标准可比报告与部分分全链路、结果级榜单导出、评测 CLI `--benchmark`
- ✅ **语音与摄像头** - STT 故障转移与 SenseVoice 注册、云 STT 隐私门、语音输入/输出工具接线、VAD 长音频分段、摄像头抓拍与实时字幕/唤醒词动作
- ✅ **发布前分发准备** - 清单仓库地址单一来源、PREVIEW 警告按签名状态条件渲染、npm 发布区分跳过与失败
- ✅ 完整历史见 [CHANGELOG.md](CHANGELOG.md)

> 📚 **完整版本历史见 [CHANGELOG.md](./CHANGELOG.md)** —— 本处仅保留最新一版摘要（单一事实源：变更记录不在两处重复维护）。

---

## 🙏 致谢

Liri 的诞生离不开 AI Agent 领域众多先行者的启发。在此致以诚挚感谢：

### 参考与对标项目

| 项目 | 贡献 |
|------|------|
| [OpenClaw](https://github.com/tsotnikov/openclaw) | 多通道 AI 网关架构、ACP 协议设计的对标参考 |
| [Hermes Agent](https://github.com/NEXUS-Bots/Hermes) | 自改进 AI 代理、ContextEngine 压缩策略的对标参考 |
| [Codex](https://github.com/openai/codex) | Rust 编码引擎、Sandbox 容器隔离的参考 |
| [Cline](https://github.com/cline/cline) | VS Code AI 插件模式、MCP 集成的参考 |

### 平台与框架

| 项目 | 贡献 |
|------|------|
| [Microsoft](https://www.microsoft.com) | TypeScript 语言、VS Code 编辑器、AutoGen 多代理框架等基础设施 |
| [GitHub](https://github.com) | 代码托管、GitHub Actions CI/CD、Copilot 推动 AI 编码革命 |
| [OpenTelemetry](https://opentelemetry.io) | 可观测性标准与 SDK，支撑应用监控与性能分析 |
| [Bun](https://bun.sh)（Oven.sh） | 高性能 JavaScript 运行时与工具链 |
| [Tauri](https://tauri.app) | 轻量级桌面客户端框架 |
| [React + Ink](https://github.com/vadimdemedes/ink) | 终端 UI 渲染方案 |

### 个人致谢

特别感谢 [Andrej Karpathy](https://github.com/karpathy) 等先行者在 AI Agent、LLM 应用和开源领域的开创性工作，为整个社区指明了方向。

感谢我人生中遇到的每一个人——家人、朋友、同事、同学。

你们的陪伴、启发、支持和包容,塑造了今天的我和这个项目。每一行代码背后,都有你们留下的痕迹。

谢谢你们。

---

## 🤝 贡献

项目正处于积极开发阶段。欢迎通过 Issue 反馈问题、提交 Feature Request 或贡献代码。

---

<div align="center">

**Liri · OpenLiri** — MIT License

让你的终端和消息应用都装上 AI 大脑

</div>
