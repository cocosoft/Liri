# BootPipeline 切轨方案（2026-11-29）

> 性质：**方案（只设计，不改代码）**。
> 依据：`.trae/specs/boot-pipeline-phase5-parity.md`（Phase 2–6 与生产启动逐条等价 ⇒ 切轨收益≈0）
> 与其中 §2.3 的三条前置条件。**本方案的定位是"若确需切轨，怎样切才可验收、可回滚"**；
> 不构成"现在就该切"的结论 —— 默认保持 `LIRI_BOOT_PIPELINE` 关闭。

---

## 1. 目标与非目标

**目标**：让 `main.ts → launch()` 在不改变任何业务语义（模块初始化顺序 / 失败聚合 / 模式分发 /
信号与退出路径）的前提下，改由 `BootPipeline` 的 8 阶段驱动；提供双轨并存与开关回滚。

**非目标**：
- 不改各 Phase 的业务内容（Phase 2–6 已等价，见 parity 清单）；
- 不删 `launch()` 及其子启动器（`launchREPL` / `launchMCPServer` / `launchDaemon` / `launchTest` / `launchHealthcheck`）——
  它们承载模式专属逻辑（HTTP 端口、http-only 分支、REPL 渲染、DAEMON 挂起）；
- 不改 `initFailures` 的**用户可见语义**（启动末尾仍汇总报告、非致命项不阻断）。

---

## 2. 现状事实（方案必须尊重）

| 事实 | 证据 |
|---|---|
| `BootPipeline.execute()` **吞掉**单个处理器失败（仅 `ctx.debug` 时中止并抛出） | `bootstrap/pipeline/BootPipeline.ts:333-359` |
| 阶段"全失败"也**不中止**管道（`phaseSuccess` 从不置 false，除非 debug） | 同上 `:331`、`:372-374` |
| `launch()` 的失败聚合是 `wrapInit` + 局部数组 `initFailures`，末尾 `reportBootCompletion(initFailures)` | `main.ts:1292-1312`、`:1884` |
| T1 有 20+ 个内联步骤（OTel / LLM 跟踪 / 模型配置 / llama / Ollama / 价格同步 / 通知 / 主动消息 / 预读 / ACP / SmartRouter / CG3 / AlwaysOn / Recovery / 目标续接 / 计划续跑 / PDCA 检查点扫描） | `main.ts:1314-1848` |
| T2 模式分发 = `switch (options.mode)`：REPL / MCP / DAEMON / TEST / HEALTHCHECK（http-only 是 REPL 内部分支） | `main.ts:1850-1873`、`:610-621` |
| DAEMON 下 `launch()` 尾部永不执行（`launchDaemon` 末尾永久挂起） | `main.ts:1728-1730`、`:698-702` |
| 唯一现网消费者是 benchmark 脚本（`mode:'test', skipEnvInit:true`） | `scripts/benchmark-startup.ts:57-60` |

---

## 3. 三条前置条件 → 具体缺口

| # | 前置条件（parity §2.3） | 当前缺口 | 设计决策 |
|---|---|---|---|
| P1 | 模式分发改为 Phase 7 子处理器 | Phase 7 仅打日志；`launchREPL` 等在 `main.ts` 内，pipeline 不能静态依赖 `main.ts` | 新增**模式启动器注册表**（`registerLaunchMode(mode, fn)`），由 `main.ts` 在 `execute()` 前注册；Phase 7 只做查表分发 |
| P2 | `initFailures` + `wrapInit` 迁入管道 | 管道无"步骤"概念、无失败收集、无 critical 语义 | `BootContext` 增 `failures` 与 `runStep(name, fn, {critical})`；handler 描述符增 `critical?: boolean`；`BootPipeline` 对 critical 失败**中止**并标记整体失败 |
| P3 | dry-run 对照 + 灰度 | 只有 benchmark 一条路径，无双轨开关与对照口径 | 新增 `LIRI_BOOT_PIPELINE=1` 灰度开关（默认关）；新增对照脚本采集**同一进程形态**下的结构化启动报告 |

---

## 4. 方案设计

### 4.1 阶段归属（T0→Phase 1/2，T1→Phase 4/5/6，T2→Phase 7，T3→Phase 8）

| launch() 段 | 目标阶段 | 处理方式 |
|---|---|---|
| T0 前置（`LIRI_HOME`、Windows 安全、wire*Deps、单实例锁、退出记录、AppStateMachine、崩溃兜底、信号处理） | **Phase 1**（保持 `main.ts` 先行） | 维持在 `launch()` 之前执行（管道不重复）；Phase 1 仅就绪确认（现状） |
| T0 并行预读 + 解析器注册 + tiktoken 预载（`main.ts:1208-1244`） | **Phase 2/4 之间** | 新增 `phase: 2.5` 不可行（枚举固定 8 段）⇒ 并入 **Phase 4 的 `pre:di` handler**（在 `di:startup` 之前，`priority` 更高） |
| DIContainer.bootstrap + `initFailures`/`wrapInit` 定义 | **Phase 4** | `di:startup` 保持现状；`initFailures` 改为 `ctx.failures` |
| 模型配置 / trustedWorkspace / ACP / SmartRouter / 工作流模板域 / reply effects | **Phase 5** | 已等价（parity §1），迁入 Phase 5 handler 即可 |
| 工具/命令/监控/模型管理/CoreAPI+Gateway | **Phase 6** | 已等价；`init.ts` 的 Promise.all 原样进 handler |
| T1 其余内联步骤（OTel、跟踪器、llama/Ollama/价格、通知、主动消息、预读等待、CG3、AlwaysOn、Recovery、续接/续跑、PDCA 扫描） | **Phase 5（按依赖序）** | 每块一个命名 handler：`domain:observability`、`domain:model-local`、`domain:notify`、`domain:proactive`、`domain:recovery`、`domain:pdca-preheat` |
| T2 `switch (options.mode)` | **Phase 7** | 查表分发（见 4.2） |
| T3 + `reportBootCompletion(initFailures)` | **Phase 8** | 改读 `BootResult.phases` + `ctx.failures`（见 4.3） |

### 4.2 P1：模式分发注册表（避免 pipeline → main 反向依赖）

```ts
// bootstrap/pipeline/launchModes.ts（新文件，entry 层）
export type LaunchModeHandler = (ctx: BootContext) => Promise<void> | void;
const registry = new Map<BootMode, LaunchModeHandler>();
export function registerLaunchMode(mode: BootMode, fn: LaunchModeHandler): void;
export function resolveLaunchMode(mode: BootMode): LaunchModeHandler | undefined;
```

- `main.ts` 在 `executePipeline(...)` 之前调用 5 次 `registerLaunchMode(...)`，把现有
  `launchREPL/launchMCPServer/launchDaemon/launchTest/launchHealthcheck` 原样注册；
- Phase 7 handler：`const fn = resolveLaunchMode(ctx.mode)`；缺失 ⇒ **fail-closed**（抛错并点名缺失模式，
  不静默回退 REPL —— 现有 `default:` 分支会静默回退，属误导）；
- 注册表键 = 实际启动模式 `repl | mcp | daemon | test | healthcheck`（即 `LaunchMode`）；
  `BootContext.mode` 的 `cli` / `oneshot` 不在当前启动路径上，注册缺失时会被 fail-closed 暴露。

### 4.3 P2：失败聚合与 critical 语义

```ts
// BootContext 扩展
failures: Array<{ step: string; error: unknown; critical: boolean }>;
runStep<T>(name: string, fn: () => Promise<T>, opts?: { critical?: boolean }): Promise<T | undefined>;
```

- `runStep` 捕获异常 → 记入 `ctx.failures` → `critical=false` 时返回 `undefined`（调用方继续），
  `critical=true` 时**重新抛出**，由 `BootPipeline` 标记该阶段失败；
- `BootPipeline` 修改点（最小）：
  1. handler 描述符支持 `critical?: boolean`；critical 失败 ⇒ 该阶段 `phaseSuccess=false`、
     `overallSuccess=false`，且**停止后续阶段**（与现在"启动关键路径失败即终止"的语义对齐）；
  2. 非 critical 失败仍按现状记录日志（不中断）；
  3. `PhaseResult` 增加 `failures: Array<{ id: string; message: string }>`（供 Phase 8 汇总）。
- `reportBootCompletion` 改为接收 `BootResult`：阶段耗时取 `phases[]`，失败清单取 `ctx.failures`
  （输出格式与现有 `initFailures` 汇总一致，用户可见语义不变）。

### 4.4 P3：灰度开关与回滚

- `main.ts` 的 `launch()` 首行判断：`process.env.LIRI_BOOT_PIPELINE === '1'` ⇒ 走 `runViaPipeline()`，
  否则走现有内联路径（**双轨并存一个版本周期**）；
- 两轨共用同一组"步骤实现"（4.1 抽出的命名 handler），差别只在"谁调度"：
  内联路径直接顺序调用同一组函数，管道路径按阶段调度 ⇒ **消除第二套实现**（这是本方案的核心约束，
  否则双轨期间必然漂移）；
- 回滚 = 关开关（无需回滚代码）；开关默认关，随包发布一个版本，观察线上/本机日志后再考虑翻默认。

### 4.5 对照与验收口径

新增 `app/scripts/compare-boot-paths.ts`（**两进程**，不在同一进程里跑两轨）：

| 指标 | 采集方式 | 通过判据 |
|---|---|---|
| 阶段耗时 | 管道路径：`BootResult.phases`；内联路径：`StartupChainProfiler` 的 phase 段 | 各阶段中位耗时不劣化 >20% |
| 失败聚合 | 两轨的失败清单（步骤名 + 错误） | 集合相等（或管道侧为超集且每条有登记） |
| 就绪面 | `GET /v1/health`、`GET /v1/tools`（工具数）、`GET /v1/sandbox/status` | 两轨一致（工具数相等；health 200） |
| 模式覆盖 | REPL / http-only / DAEMON / TEST / HEALTHCHECK / MCP | 每模式各 1 次启动 + 优雅退出（DAEMON 验证挂起与 SIGTERM 清理） |

---

## 5. 实施步骤（每步独立可回滚）

| 步 | 内容 | 验收 |
|---|---|---|
| S0 | ✅ 已完成（`466a4a469`）：把 `main.ts` T1 内联块拆成 `bootstrap/*Steps.ts` 命名函数（**纯搬运 + 依赖注入**，`launch()` 行为不变）。落点选 `bootstrap/` 根而非 `steps/` 子目录（R03-002） | `typecheck` 0；全量 CI 绿（14543 pass / 0 fail）；真机 `--http-only` 对照：工具数 63 / error 2 条（新 HOME 首启噪声）与改动前逐项一致 |
| S1 | ✅ 已完成（`39823b18a`）：新增 `bootstrap/bootContext.ts`（`failures` + `runStep`）；`main.ts` 的 `initFailures`/`wrapInit` 改为薄封装；`BootContext` 增 `failures`/`runStep`，`execute()` 用同一工厂装配（两轨单一实现） | 单测 3 条全绿（非 critical 记录后继续 / critical 上报并 `exit(1)` / 成功透传）；CI 14546 pass；真机冒烟与 S0 基线逐项一致（工具 63、日志 64861 字符） |
| S2 | ✅ 已完成（`8e6a0cba4`）：`BootPipeline` 处理器描述符增 `critical?`；critical 失败 ⇒ 本阶段失败 + 停止后续阶段 + 不发 `boot:complete`；`PhaseResult` 增 `failures[{id,message}]`；非 critical 维持现状 | 单测 2 条全绿（critical 中止 / 非 critical 不中止）；CI 14548 pass；真机 `benchmark-startup`（管道真实路径）1.59s 完成、0 error 行 |
| S3 | ✅ 已完成（`622c27325`）：新增 `bootstrap/launchModes.ts`（register/resolve/dispatch，缺注册抛错）；Phase 7 改查表分发并标 `critical`；`main.ts` 在 `launch()` 开头注册 5 个启动器；`benchmark-startup` 显式声明 test 无接口层启动 | 单测 5 条全绿（缺注册 fail-closed / 已注册分发 / 管道集成）；CI 14553 pass；真机管道 `success=true`、http-only 冒烟 63 工具与基线一致 |
| S4 | ✅ 已完成（`60dcd8e5d`）：新增 `LIRI_BOOT_PIPELINE` 开关（默认关）；`bootstrap/bootT1Pipeline.ts` 的 `bootstrapModuleSystem` 抽为两轨共用，管道实例只注册 `di:startup`(critical) + `domain:t1-steps`，步骤顺序与内联逐行一致；失败清单仍供 T3 汇总。**偏差**：T2 分发 / T3 收尾未迁入 Phase 7/8（需连带搬运 `reportBootCompletion` 与各模式专属语义 ⇒ 留待 S6） | 单测 3 条全绿；CI 14556 pass；真机 `--http-only` 双轨对照：关/开均为 63 工具、2 条首启噪声（开仅多出阶段日志） |
| S5 | ✅ 已完成：新增 `app/scripts/compare-boot-paths.ts`（`bun run compare:boot-paths`，两进程、隔离 HOME、交替顺序、`--runs N` 取中位数）+ 纯函数单测；报告落 `app/docs/boot-paths-compare.json` | 1 轮：两轨均 ready、工具 63/63、失败集 2 条一致；3 轮中位数：就绪 3957ms vs 4280ms（ratio 1.08 ≤ 1.2）、5 条硬判据全绿 |
| S6 | **待裁定（依赖产品决策）**：观察期 ≥1 个版本后决定是否翻转 `LIRI_BOOT_PIPELINE` 默认值；只有翻转且稳定后才删除内联路径。观察口径已登记到 `default-off-switches-review-gates.md §2 #21`（`compare:boot-paths --runs 3` 连续 ≥3 个发布周期全绿 + 六模式真机 + T2/T3 迁移裁定） | 依赖产品裁定，不在本方案内承诺 |

---

## 6. 风险与不变量

**不变量（必须保持）**：
1. T0 的前置动作仍在任何模块初始化之前（`LIRI_HOME`、单实例锁、崩溃钩子、信号处理）；
2. `http-only` 分支仍在 `launchREPL` 内（它依赖 HTTP 端口与 `--http-only`/`DROP_UI`）；
3. DAEMON 仍永久挂起且 `reportBootCompletion` 由 `launchDaemon` 就绪点单独调用一次（现有做法）；
4. `initFailures` 的用户可见汇总不变（只是数据来源改为 `BootResult`）；
5. 非致命失败不阻断启动（现状），critical 失败才终止。

**主要风险**：
- **顺序漂移**：管道按阶段批量执行，而 `launch()` 是严格线性 ⇒ 同一阶段内多个 handler 的
  `priority` 必须显式编码原有先后（本方案要求：**每个阶段内只注册一个 handler**，步骤顺序在其内部串行，
  避免 priority 成为隐式顺序来源）；
- **模式注册缺失**：fail-closed 会让新加模式立刻暴露（这是有意的）；
- **双轨漂移**：S0 的"单一实现 + 两种调度"是硬约束，代码评审需以此为准。

---

## 7. 明确不做

- 不在本方案内改任何 Phase 的业务内容或默认开关；
- 不把 T0 前置动作搬进管道（会让"管道执行前"的语义消失）；
- 不删除 `launch()` 及其子启动器（S6 才会评估）；
- 不在同一进程内并行跑两轨做对照（会双初始化单例）。
