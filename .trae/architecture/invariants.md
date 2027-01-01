# Liri 架构不变量规范（Invariants）

> 版本 1.0 ｜ 创建 2026-10-10 ｜ 权威范围：**系统必须始终成立的行为约束**
> 机器可读单一事实源：[`invariant-registry.json`](./invariant-registry.json)（本文件为其**人读版**）
> 关联规则：`AGENTS.md`（规则入口）· `.trae/rules/architecture-compliance.md` · `.trae/rules/code-deletion.md`（CD01–CD07）· `development-workflow.md`（GR15）
> 来源：`dev_docs/20261010/升级优化方案-20261010.md` §3 **P1-1**（外部 §③ 文档治理建议的本仓化落地）

---

## §0 三条硬原则（本文件的自我约束）

1. **文档不自证**：任何不变量都**不能仅凭本文件存在**而被视为已执行 —— 必须映射到**源码落点**与**验证落点**，由 CI 门禁（P1-2）校验其可解析。
2. **不把理想写成现状**：每条不变量标注 `status`（`verified` / `partial` / `gap`）—— `gap` = **治理缺口**（尚无自动化验证），**不得**默认已受保护。
3. **唯一事实源**：不变量语义以本文件为准；`Execution` 状态机以 `.trae/specs/execution-lifecycle-ownership.md` 为准；安全开关默认值以 `.trae/rules/project_rules.md §1.4` 为准。三者**互相引用，不各自维护第二套规则**。

---

## §1 验证级别（level）

| 级别 | 含义 |
|---|---|
| `static` | 静态结构 / 编译期 / 依赖方向检查 |
| `unit` | 单元测试 |
| `integration` | 集成测试（跨组件契约） |
| `fault-injection` | 崩溃 / 竞态 / 重启 / 故障注入 |
| `e2e-security` | 真实执行链路 / 内核沙箱的安全端到端 |

> **只有完成了相应级别的验证**，才可标 `verified`；覆盖不完整标 `partial`；无验证手段标 `gap`。

---

## §2 不变量清单

| ID | 不变量 | 级别 | 状态 | 源码落点 | 验证落点 |
|---|---|---|:--:|---|---|
| **INV-EXEC-001** | 执行所有权唯一（绝不双 RUNNING） | unit | ✅ verified | `execution/ExecutionManager.ts` | `tests/execution/ExecutionManager.test.ts` · `executionReviewBatchB.test.ts` |
| **INV-EXEC-002** | Generation fencing（迟到提交被拒） | fault-injection | ✅ verified | `execution/ExecutionManager.ts` | `executionReviewBatchB.test.ts` · `processCrashInjection.test.ts` |
| **INV-EXEC-003** | 终态不可逆 | unit | ✅ verified | `execution/types.ts` | `tests/execution/ExecutionManager.test.ts` |
| **INV-EXEC-004** | 取消语义（取消请求 ≠ 进程已退出） | unit | ✅ verified | `execution/ExecutionManager.ts` | `executionReviewBatchB.test.ts` · `processCrashInjection.test.ts` |
| **INV-EXEC-005** | 未结算执行有恢复策略 | fault-injection | ✅ verified | `execution/ExecutionManager.ts` | `recoveryFaultInjection.test.ts` · `processCrashInjection.test.ts` |
| **INV-EXEC-006** | 执行入口契约一致（渠道 / 客户端） | unit | ✅ verified | `channels/routing/messageRouter.ts` · `infrastructure/http/handlers/chat-handlers.ts` | `tests/chat/chatManagerToolLedgerFailClosed.test.ts` · `tests/http/chatStreamExecutionHandler.test.ts` |
| **INV-RECOVERY-001** | 恢复可重复执行（幂等） | fault-injection | ✅ verified | `execution/ExecutionManager.ts` | `specialCResilience.test.ts` · `processCrashInjection.test.ts` |
| **INV-RECOVERY-002** | 写前记账先于副作用（fail-closed） | unit | ✅ verified | `execution/ExecutionManager.ts` · `chat/ChatManager.ts` | `tests/chat/chatManagerToolLedgerFailClosed.test.ts` |
| **INV-RECOVERY-003** | 未知副作用不得无条件重放 | unit | ✅ verified | `tools/toolEffects.ts` | `tests/tools/toolRecoveryPolicy.test.ts` |
| **INV-EVENT-001** | 事件序号并发唯一 | integration | ✅ verified | `execution/ExecutionStore.ts` | `tests/execution/specialCResilience.test.ts` |
| **INV-EVENT-002** | 事件类型三处同批（编译期强制） | static | ✅ verified | `shared/events/eventNames.ts` · `session/types/eventPayloads.ts` · `session/types/knownEventTypes.ts` | `tests/chat/eventTypeParity.test.ts` |
| **INV-SEC-001** | 最终执行安全一致（跨层单调） | integration | ✅ verified | `tools/bash/BashTool.ts` | `tests/security/crossLayerSecurityConsistency.test.ts` |
| **INV-SEC-002** | 审批有效性 | unit | ✅ verified | `tools/bash/BashTool.ts` · `permission/ApprovedCommandRegistry.ts` | `crossLayerSecurityConsistency.test.ts` · `bashSecuritySwitchDefaults.test.ts` |
| **INV-SEC-003** | 沙箱边界由运行时强制执行 | e2e-security | ⚠️ partial | `sandbox/landlock/runWithLandlock.ts` · `tools/bash/bashLandlockExec.ts` | `sandbox/negativeEnforcement.test.ts` · `spawnPathRestrictions.test.ts` |
| **INV-SEC-004** | 深扫未完成不得折叠为放行 | unit | ✅ verified | `tools/CodeRunner/staticValidation.ts` · `security/decision.ts` | `tests/security/securityVerdict.test.ts` |
| **INV-ARCH-001** | SPI 装配顺序约束 | unit | ✅ verified | `entrypoints/spiWiring.ts` · `core/spi/wiringGuard.ts` | `packages/kernel/tests/spiWiringOrder.test.ts` |
| **INV-KB-001** | 混合检索分值域 `(0,1]` + 重叠命中 `hybrid` | unit | ✅ verified | `packages/knowledge/src/knowledge/KnowledgeRouter.ts` · `utils/rrf.ts` | `tests/utils/rrf.test.ts` · `tests/knowledge/KnowledgeRouter.test.ts` |
| **INV-PLUGIN-001** | 第三方插件代码不在主进程执行 | integration | ✅ verified | `plugins/utils/pluginTrust.ts` · `plugins/core/PluginLoader.ts` · `plugins/host/PluginHostSupervisor.ts` | `pluginTrust` · `pluginLoaderHostWiring` |
| **INV-PLUGIN-002** | 插件子进程不继承宿主环境 | e2e-security | ✅ verified | `plugins/host/pluginHostProtocol.ts` | `pluginHostProtocol` · `pluginHostChildE2E` · `pluginLoaderHostWiring` |
| **INV-PLUGIN-003** | 能力未授权即不提供对应能力面 | unit | ✅ verified | `plugins/utils/pluginCapabilities.ts` · `plugins/core/PluginLoader.ts` | `pluginCapabilities` · `pluginInstallCapabilities` · `pluginHostConfig` |
| **INV-PLUGIN-004** | 配置写入经宿主校验落盘，失败可见 | unit | ✅ verified | `plugins/host/pluginConfigPort.ts` · `pluginHostSupervisor.ts` · `pluginHostEntry.ts` | `pluginHostConfig` |
| **INV-PLUGIN-005** | 插件崩溃不连带主进程，且有界重启 | fault-injection | ✅ verified | `plugins/host/PluginHostSupervisor.ts` | `pluginHostSupervisor` |

> 路径相对**仓库根**；源码路径省略 `app/src/` 前缀（除 `shared/` 外）。完整路径见 `invariant-registry.json`。

### §2.1 执行契约链（EC-1 ~ EC-5，2026-11-30 增补；2027-01-01 增补 EC-5 编排控制面）

> 来源：`dev_docs/20261130/长链路执行治理体系-方案.md`。19 条按四类分组：控制权 `C*` / 准入 `A*` / 容量 `B*` / 观测 `O*`；2027-01-01 增补 EC-5 编排控制面 5 条（`INV-EC-A6/A7/C5/B5/O7`，目标不变量，初始 `status=gap`，来源 `.trae/specs/agent-orchestration-gap-remediation-20270101.md`）。
> 本节只列**人读摘要**；`sources` / `tests` / `reopenWhen` / `specs` 以 `invariant-registry.json` 为准。

| ID | 不变量（摘要） | 状态 |
|---|---|---|
| INV-EC-C1 | 新输入必须显式归为 steer/queue/abort，不得隐式中止在飞工具 | partial |
| INV-EC-C2 | 中断归因唯一，用户文案由归因派生 | partial |
| INV-EC-C3 | 审批为调用级挂起，挂起轮不写 turn/end，批准后同一 turn/callSeq 续跑 | verified |
| INV-EC-C4 | 生命周期迁移只走状态机，非法迁移 fail-fast | partial |
| INV-EC-A1 | 可执行性单一判定点，预检与执行同源 | partial |
| INV-EC-A2 | 批准即等价于可执行，注定被拦不发卡 | partial |
| INV-EC-A3 | 只读探测免问，不被多层安全规则误伤 | partial |
| INV-EC-A4 | 拦截提示必须可照抄执行 | partial |
| INV-EC-A5 | 环境阻塞先 steering 纠偏，后收尾 | partial |
| INV-EC-B1 | 上下文窗口单一事实源（含 UUID 别名） | partial |
| INV-EC-B2 | 压缩单调有效，no_effect 不静默转截断 | partial |
| INV-EC-B3 | 上下文丢弃必须显式留痕 | partial |
| INV-EC-B4 | 分层窗口与模型窗口不混算 | verified |
| INV-EC-O1 | 模型可见即已落盘，工具参数不得落空对象 | verified |
| INV-EC-O2 | 工具结果失败必须如实归因 | verified |
| INV-EC-O3 | 工具结果内容完整性（乱码/截断须归因） | verified |
| INV-EC-O4 | 用户可见运行状态与后端同源 | partial |
| INV-EC-O5 | 每条不变量必须有可复查读数 | verified |
| INV-EC-O6 | 每次尝试必须可重建（每条 `request/start` 必配 `request/end`，结局归因不得静默） | verified |
| INV-EC-A6 | 编排能力/门控无死配置，关闭态不可执行且状态可查询 | partial |
| INV-EC-A7 | 外部来源工作仅按版本化 Policy + Mandate 准入，外部文本不可提权 | partial |
| INV-EC-C5 | 编排工作项唯一 active Assignment/owner，幂等派工与副作用先落盘 | partial |
| INV-EC-B5 | 编排预算/超时单一事实源，超时中止底层并如实归因 | partial |
| INV-EC-O7 | 编排决策/worker 状态/注意力事件同源可回放 | partial |

---

## §3 治理缺口（`gap` / `partial`）—— 如实登记，不粉饰

> **执行契约链（EC）缺口（2026-12-01，S5 更新；2026-12-12 按注册表复核）**：`gap` **0 条**
>（O3 已由 `outputIntegrity` 的检测+归因与单测补齐；原记「A4 为 gap」与注册表不符 —— A4 实为 `partial`）。
> `partial` 17 条 —— C1 / C2 / C4 / A1 / A2 / A3 / A4 / A5 / B1 / B2 / B3 / O4 / **A6 / A7 / C5 / B5 / O7**；
> `verified` 7 条 —— C3 / B4 / O1 / **O2** / O3 / O5 / **O6**；`gap` 0 条。
> 口径：以 `invariant-registry.json` 为准（本段只做人读摘要；EC 24 条 = partial 17 + verified 7 + gap 0）。
> 编排控制面补充（EC-5，2027-01-01）：`INV-EC-A6/C5/B5/O7` 随 P0（#2934/#2935/#2930）落地补齐测试并升 `partial`；P1 O1-1 能力表/决策表、O1-2 唯一 Assignment/worker slot/恢复、O1-3 EffectQueue 幂等/retention/健康问题已补测试（C5/A6 仍 `partial`：非 reply 编排副作用尚未全部迁移为先落盘后执行；O7 待 P2/O2-3 注意力投影）；2027-01-02 复核既有 P33/P35 Policy/Mandate 实现（policyConfig/gate/revalidate/policyChange/policyGatedSource + 94 项 tests 全通过）后，`INV-EC-A7` 由 `gap` 升 `partial`（版本化 Policy/准入/Mandate 重校验已具备；跨来源外部文本提权负向 E2E 仍待补）。
> O2（2026-12-13 升 verified）：五类语义（`not_found` / `aborted` / `permission_denied` /
> `env_unavailable` / `sandbox_write_denied`，后者承接不变量里的 `sandbox_denied`）在
> `packages/**` + `app/src` **各至少一处**真实注入点，且 `resolveToolFailureText()` 在
> `success:false` 且无 `error` 时必产出非空文案 —— 读数 `app/tests/contract/toolFailureKindReadout.test.ts`
> （任一类注入点归零即红）。**如实边界**：只验「有生产者 + 判定点不空归因」，不验单条结果
> `failureKind` 与正文语义是否贴切（那属评审 / L3 读数 `isErrorConsistency`）。
> O6（2026-12-12 升 verified）：四处 `startRequest` 写入点均落 `request/end`（turn 侧
> `settleAttempt` 单点 —— L3 P3 起位于 step 原语 `app/src/chat/attempt/stepAttempt.ts` /
> 工具轮 `_settleRound` / TAOR / 非流式）；真机三场景 3/3 配对（正常流式、非流式、中止 +
> 中止后的 TAOR/PDCA 两轮，中止归 `aborted` 未误标 error）。L3 P4 修：首块前中止的异常从
> TTFB 等待块（chunk 泵 `try` 之外）穿透，`runStreamAttemptsTracked` 按 `isAbortReason`
> 判非中止才置 `threw` ⇒ 补写仍为 `aborted`（`INV-EC-O2`）。**唯一边界**：compaction 摘要请求
> 仍只有 start + `metric/timing`（reporter 契约无 outcome），已在 Spec v0.3 §3.5 登记。
> 读数注意：中止后 TAOR 轮的 end 可能晚到数秒（未绑定中止信号），须等在飞请求落地再判"未配对"。
> O6 早期排查记录（2026-12-12，已收口）：首轮真机复验时曾观察到 **非 turn 边界** 的
> `request/start{reason:'chat'}` 无 end（TAOR / 工具轮 / 非流式尚未落 end）⇒ 当时记的"全局配对假阳性"
> 已由本轮**四处入口补 end** 消除；现仅 compaction 摘要请求仍不配对（见上段）。
> C3 边界：快照与续跑复用已实现（开关 `APPROVAL_CALL_SUSPEND` 默认关），严格等式门禁在真实会话多数 miss
> ⇒ **2026-12-12 开窗真机复验通过后升 `verified`**（见注册表 `reopenWhen`）。
> S5 读数口径：`.trae/architecture/golden-readings-baseline.json`（四标本六读数，方向见 `scripts/lib/goldenReadings.ts`）。

| ID | 缺口 | 处置（触发条件） |
|---|---|---|
| **INV-SEC-003** | 沙箱真实负向验证受**平台/opt-in 门控**（Linux+helper / `PERMISSION_SHIELD_E2E=1`） | ✅ **P1-6 已落地**：CI `sandbox-negative` job（ubuntu-latest 构建 helper + `SANDBOX_NEGATIVE_REQUIRE=1` ⇒ **环境不满足即失败**，不得静默跳过）；**跨平台无强隔离后端**仍属边界（**P2-4** 记入**本文件 §6**） |

> ✅ **INV-EXEC-006 已收口（B2，2026-10-10）**：原缺口「客户端路径的 **handler 级**行为（记账/终态结算/断开结算）无自动化用例」已补
> `app/tests/http/chatStreamExecutionHandler.test.ts`（4 例：记账 / 终态结算 / 断开结算 / 开关关零行为变更）⇒ 状态由 `partial` 升为 `verified`，
> **已不再是**「翻转 `CLIENT_STREAM_EXECUTION` 默认值」的阻断项（见 `.trae/specs/boundary-convergence-plan.md §2-P0-3`）；翻转本身仍须走 `default-off-switches-review-gates.md §2.3` 复评 + 用户裁定。

---

## §4 ADR / 设计决策索引（由既有 `.trae/specs/` 承担）

> 本仓**不另建** `docs/architecture/adr/` —— 既有 `.trae/specs/`（150+）已承担"背景 / 决策 / 替代方案 / 验收 / 实施记录"职能。
> 下表仅为**不变量 ↔ spec** 的索引（避免重复维护）：

| spec | 覆盖不变量 |
|---|---|
| `.trae/specs/execution-lifecycle-ownership.md` | INV-EXEC-001/002/003/004 |
| `.trae/specs/durable-execution.md` | INV-RECOVERY-001/002 · INV-EVENT-001 |
| `.trae/specs/process-crash-injection.md` | INV-EXEC-005 · INV-RECOVERY-001 |
| `.trae/specs/unknown-tool-call-recovery.md` | INV-RECOVERY-003 |
| `.trae/specs/client-stream-execution.md` | INV-EXEC-006 |
| `.trae/specs/security-decision-verdict.md` | INV-SEC-004 |
| `.trae/specs/bash-security-9th-review-hardening.md` | INV-SEC-001/002 |
| `.trae/specs/ast-family-phased-plan.md` | INV-SEC-003 |
| `.trae/specs/shared-event-name-single-source.md` | INV-EVENT-002 |
| `.trae/specs/kernel-style-architecture-governance.md` | INV-ARCH-001 |
| `.trae/specs/unified-rrf-retrieval.md` | INV-KB-001 |
| `.trae/specs/plugin-process-isolation.md` | INV-PLUGIN-001/002/003/004/005 |
| `.trae/specs/agent-orchestration-gap-remediation-20270101.md` | INV-EC-A6/A7/C5/B5/O7 |

---

## §5 变更时必须复查本文件的情形

- 修改**执行状态机 / 所有权 / 取消 / 恢复** ⇒ 复查 `INV-EXEC-*` / `INV-RECOVERY-*`；
- 修改**事件类型 / 载荷 / 序号** ⇒ 复查 `INV-EVENT-*`；
- 修改**安全门禁 / 审批 / 沙箱 / 深扫** ⇒ 复查 `INV-SEC-*`（并同步 `project_rules §1.4` 安全开关表）；
- 修改**检索融合 / 归一化 / 命中类型** ⇒ 复查 `INV-KB-001`（并同步 `.trae/specs/unified-rrf-retrieval.md`）；
- **新增执行入口** ⇒ 复查 `INV-EXEC-006`（并登记 `.trae/architecture/execution-entrypoints.md`，P1-3）；
- 修改**插件信任 / 加载入口 / 子进程 env / 能力面 / 配置通道** ⇒ 复查 `INV-PLUGIN-*`（并同步 `.trae/specs/plugin-process-isolation.md`）；
- 修改**编排决策 / 能力门控 / 工作项与派工 / 超时预算 / Swarm 与注意力事件** ⇒ 复查 `INV-EC-A6/A7/C5/B5/O7`（并同步 `.trae/specs/agent-orchestration-gap-remediation-20270101.md`）。

> 门禁（P1-2）：`scripts/lint-invariants.ts` 校验本注册表**每条** `sources`/`tests` 路径**存在**；
> `status=gap` 的项**必须**在 §3 缺口表出现（防"缺口被遗忘"）。

---

## §6 安全边界（跨平台隔离姿态，P2-4）

> **口径**：本节**如实**声明各平台**实际**具备的隔离能力 —— 用于防止两种虚假宣称：
> ①把"沙箱能力存在"说成"运行时不可越权"；②把"默认关"说成"已启用"。
> 复评裁定见 `.trae/specs/default-off-switches-review-gates.md §2.3`；门禁见 P1-6（`sandbox-negative` job）。

| 维度 | Linux | Windows / macOS | 依据 |
|---|:--:|:--:|---|
| **内核级隔离**（Landlock） | ✅ 可用（内核 5.13+ + `landlock-run` helper） | ❌ **无强隔离后端** | `sandbox/landlock/{LandlockDetector,runWithLandlock}.ts` |
| **bash 内核沙箱** | ⚠️ **默认关**（`sandbox.landlock.bashEnabled=false` ⇒ 默认仅**静态检查**） | ❌ 不可用 | `sandbox/landlock/config.ts` `DEFAULT_LANDLOCK_CONFIG` · R25 |
| **code_run 内核沙箱** | ✅ 启用（`landlock.enabled=true`）且**网络全禁**（`--net-deny`） | ❌ 不可用（降级为进程级限制） | `tools/CodeRunner/LinuxSandboxRunner.ts` |
| **文件系统收窄**（路径检查 / PathShield） | ✅ | ✅（跨平台） | `sandbox/utils/PathRestrictions.ts` · `pathShield*` |
| **最终环境清洗**（敏感键 / 执行控制键剥离） | ✅ | ✅（跨平台） | `security/sensitiveEnv.ts` · `INV-SEC-002` |
| **真实内核负向验证** | ✅ CI 强制（`sandbox-negative` job，见 P1-6） | — | `.github/workflows/ci.yml` |

**红线（不得违反的宣称）**：

1. **不得**在 Linux 之外宣称"运行时不可越权"—— 该平台**只有**静态检查 + 路径收窄；
2. **不得**在 bash 路径宣称"已受内核沙箱保护"—— `bashEnabled` **默认关**（翻转须经用户裁定，见 §2.3）；
3. **不得**把"沙箱类被调用"当作"越权被拒绝"的证据 —— 须有**真实文件/进程结果**断言（`INV-SEC-003`）。
