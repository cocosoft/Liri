# 方案：`session_mxbt7dyl9a56812e89` 问题分析与治理

> 状态：**第 1 组（P0-B 计划状态机）、第 2 组（P0-A 取消传播 / 单终态）、
> 第 3 组（P0-A 咨询意图闸门）、第 4 组（P0-C 计划产物作用域）、
> 第 5 组（P1-A 工具归因）、第 6 组（P1-B 环境能力快照）、
> 第 7 组（P1-C 去重短路与结果状态标记）、
> 第 8 组（P0-C 残留：产物正文二次校验）、
> 第 9 组（P0-A 残留：用户回合让位）与
> 第 10 组（P2-3：大产物分段写入策略）已实施（2026-12-06 / 12-07）**，方案各组均已实施。
> 数据来源：`C:\Users\csdnc\.pyapp\data\sessions\57971aa3\session_mxbt7dyl9a56812e89`
> （`events.jsonl` / `session.json` / `messages.jsonl`）+ 计划文件
> `C:\Users\csdnc\.pyapp\data\plans\plan_plan_mxbtxg79_cd19.json` + 当前源码复核。
> 复核口径：文中每个数字都可由上述文件重新统计；代码位置以当前分支为准。

---

## 0. 结论摘要（先看这五条）

1. **用户只想讨论，系统却自动立项并写 PRD。** 用户在 seq 173 明确说「仅仅是与你沟通，征求意见，并不是请你直接改代码」，
   seq 1238 又要求「需要商量……从根源上分析」。但 seq 339 的消息被分流为「复杂任务」，
   20:40:24 自动创建项目 `proj_1796560800629_0c6b75` 与计划 `plan_mxbtxg79_cd19`，
   计划描述是「【需求分析】请产出需求规格说明（PRD）」——**与用户意图相反**。

2. **计划在回合结束后继续自主执行，用户取消也拦不住。** 回合 5 在 20:40:00 结束，计划 20:40:26 开始跑；
   用户在 20:43:42 发新消息、20:46:55 取消回合 6，计划仍继续，直到 **20:51:36 才自己完成**。
   期间向会话写入了 **41 条 assistant 文本**（seq 1906–1961），并写出 3 个文件。

3. **计划状态出现 `completed → running` 回退。** 20:45:32 计划被置 `completed`（事件 seq 1467），
   20:47:30 又回到 `running`（seq 1725）；在 20:47:30–20:51:36 期间，计划文件同时存在
   `status=running` 与旧的 `completedAt`。根因是「步骤完成即结算计划」早于「轮尾 review/decide」，
   retry 把步骤重新置 pending 时没有重开计划。

4. **`dir` 本身不危险，但工具把几种「事实结果/写法错误」都归成了失败，模型因此误读并反复重试。**
   本会话可复现 4 类：`where head 2>&1` 被归 `tool_error`（`2>&1` 被当成分隔符）；
   `findstr` 带 `%USERPROFILE%`/`*.ts` 的无匹配被归 `tool_error`；
   `dir … 2>nul & …` 有有效 stdout 仍归 `tool_error`；
   `dir -la` 被归成「路径不存在」的**成功**结果，掩盖了「POSIX 开关不适用于 cmd」。

5. **环境能力没有快照，模型只能现场探测。** turn 5 里 `where head/grep/wc/bash/rg/pwsh` 类探针重复了约 25 次，
   loop-guard 直到 seq 1162（接近回合末尾）才触发一次，且只按 `file_read` 同文件计数，对 shell 探针无效。
   这正是用户质问「你连最基本的环境探测能力都没有？」的直接来源。

---

## 1. 会话事实快照（可复核）

### 1.1 规模

| 指标 | 值 |
|---|---|
| user 消息 / turn | 6 / 6 |
| 工具调用 / 工具结果 | 372 / 372（`isError=true` 10 条） |
| 工具分布 | `grep` 161、`file_read` 108、`bash` 93、`glob` 8、`powershell` 1、`read_file` 1 |
| 会话时长 | 20:20:18 → 20:51:36（约 31 分钟） |
| 累计 token / 成本 | 5,624,948 / $1.406（`session.json`） |
| 计划 | `plan_mxbtxg79_cd19`，6 步，全部 `completed`，`step_2` retry=3 |

### 1.2 时间线（关键节点）

| 时间 | 事件 | 证据 |
|---|---|---|
| 20:20:18 | 用户问「什么是 Windows 缺 POSIX 命令时补等价提示？」 | seq 1 |
| 20:27:17 | 用户明确「仅仅是沟通，不是请你直接改代码」 | seq 173 |
| 20:33:08 | 用户质问平台/环境探测能力 | seq 339 |
| 20:33:08–20:40:00 | turn 5：182 次工具调用，约 25 次 `where` 探针 | seq 344–1200 |
| 20:39:20 | loop-guard 首次触发（只针对 `DoctorCheck.ts` 重复读 5 次） | seq 1162 |
| 20:40:00 | turn 5 结束（模型给出方案性回答） | seq 1200 |
| 20:40:24 | 自动创建计划；20:40:26 开始执行 | seq 1202/1203 |
| 20:43:42 | 用户发第 6 条消息（要求从根源分析，举例 `dir` 报错） | seq 1238 |
| 20:45:32 | 计划被置 `completed`（但随后被 review 重新打开） | seq 1467 |
| 20:46:55 | 回合 6 写入 `turn/end{canceled,synthetic:true}` | seq 1655 |
| 20:47:30 | 计划 `completed → running`（非法回退） | seq 1725 |
| 20:48:45 | 回合 6 又写入第二个 `turn/end{no_progress}` | seq 1904 |
| 20:51:36 | 计划自行完成（用户取消后约 4 分 41 秒） | 计划文件 |

### 1.3 计划副产物（工作区实际写入）

| 文件 | 大小 | 最后写入 | 说明 |
|---|---:|---|---|
| `docs/PRD-env-probe.md` | 14,865 B | 20:49:59 | 计划生成的环境探测 PRD |
| `docs/prd-assets/env-probe-matrix.md` | 8,195 B | 20:44:36 | PRD 附件（字段表） |
| `output/app-src-platform-modules-evidence.md` | 6,329 B | 20:43:06 | 模块路径取证 |

`docs/` 在 `.gitignore:237` 中被 `/DOCS/` 整体忽略，因此 `git status` 看不到这两个文件；
`output/` 同样不入版本。**用户不会在代码审查中看到这些副产物，但它们确实被写进了磁盘。**

---

## 2. 问题清单

### P0-1 自主计划越界：与用户意图冲突、跨回合执行、取消不生效

**现象**

- 用户两条消息都明确「只讨论/要商量」，系统仍在消息回合结束后自动创建项目 + 计划，并自主产出 PRD。
- 计划执行与用户的新回合并行：20:43:42 用户发消息时计划仍在跑；20:46:55 取消回合后计划继续到 20:51:36。
- 计划步骤把「我会实际调用 glob…」「我已反复取证…」等 41 条过程文本写进用户聊天流（seq 1906–1961），
  且这些文本**没有对应的 tool_call / tool_result 事件**，用户只能看到模型自述"取证"，无法核对。

**证据**

- `session.json` → `metadata.projectId = proj_1796560800629_0c6b75`，创建时间 20:40:00，名称直接取用户抱怨句。
- 计划文件 `description = 【需求分析】请产出需求规格说明（PRD）。任务描述: liri如果连安装部署后都不知道所在平台，是不是太弱智了？…`
- 事件 seq 1198 `assistant/pdca_workflow{decision:'stage-chain', reasons:['complex-or-dangerous']}`。
- 事件 seq 1202/1203 `plan pending → running (lro_execute_all_steps)`。
- 事件 seq 1655 与 seq 1904：同一 `turn:6` 出现两次 `turn/end`。

**根因（代码层）**

1. 分流失调只看「复杂度/危险工具」，没有「仅讨论」的意图闸门：
   `pdcaLaunch.ts:607-643` 决定 `pdl | stage-chain | research`，用户消息中的否定语义不参与判定。
2. 计划执行未绑定回合所有权：`StageOrchestrator` 的需求阶段子编排器以
   `requirePlanApproval: false` 运行（`PdcaLauncher.ts:1111-1124`），计划在 `turn/end` 后仍由
   LRO 自主循环推进；`recovery.ts` 的会话忙检查只看「在途子代理 run」，不看「当前有用户回合」。
3. 取消只作用于当前流式回合，不向计划传播：`turn/end{canceled,synthetic}` 之后仍有大量
   `assistant/text` 与工具执行，说明 abort signal 没有覆盖 LRO。

**影响**

- 用户看不到「系统正在后台写文档」的显式授权；这类写入无法在 git 中追踪（`docs/` 被忽略）。
- 计划与用户回合抢同一会话上下文，导致回合 6 的 assistant 文本与计划文本交织，用户无法判断谁在回答。
- 单会话 5.6M token / $1.4，其中计划步骤单步最高 1.1M token。

---

### P0-2 计划状态机：`completed → running` 回退与「假完成」

**现象**

- 20:45:32 计划已 `completed` 并写入 `completedAt`；20:47:30 又回到 `running`。
- 回退期间计划文件同时存在 `status=running` 与旧的 `completedAt`；步骤 `retryCount` 最高 3。

**根因（代码层）**

- `_runExecuteDecideLoop` 每轮先 `executeAllSteps()`，再 `reviewAndDecideRound()`：
  `LongRunningTaskOrchestrator.ts:1258-1264`。
- `executeAllSteps()`/`markStepCompleted` 在**步骤全部到达终态**时调用
  `_settlePlanFinalStatus()`（`TaskOrchestrator.ts:1042-1062`），此时把计划置 `completed` 并写 `completedAt`。
- 轮尾 review 判 `retry` 时，`stepReviewDecide.ts:326-328` 只把步骤改回
  `status='pending' / decision=undefined / retryCount++`，**没有把计划重新打开**。
- 下一轮 `executeAllSteps()` 在 `LongRunningTaskOrchestrator.ts:659-663` 无条件执行
  `auditPlanStatusChange(plan,'running','lro_execute_all_steps')`，于是出现 `completed → running`。

**影响**

- 用户会先看到「计划已完成」，随后计划又继续跑——典型「假完成」。
- 状态机回退没有审计口径；任何依赖 `plan.status` 的 UI / 恢复逻辑都会读到矛盾状态。
- `planStartupResume` 的「终态不可续」闸门（`planStartupResume.ts:99-140`）会被这种矛盾状态绕过或误判。

---

### P0-3 计划产物污染：无关需求 ID 与模板

**现象**

- 新 PRD 的头部写的是 `关联需求：req_3afc25b4c355`，并引用
  `docs/req_3afc25b4c355.md`、`docs/PRD-req_3afc25b4c355.md` 作为「需求输入基线 / 结构基准」。
- 这些文档来自**另一个任务**（内容涉及「目标终态收敛」「9:16 出图」等），与本会话的环境探测主题无关。
- 计划步骤 2 的验收条件就是「读取 `docs/req-brief-req_3afc25b4c355.md` 并出现需求编号」。

**根因**

- 计划生成阶段在 `docs/` 目录里按文件名/模板挑选参考文档，没有按 `projectId` / `requirementId` 限定作用域。
- `PdcaLauncher` 关联 `requirementId` 时取「项目最近一条登记」（`PdcaLauncher.ts:1056-1065`）；
  本项目是新建的，但规划器仍从工作区旧文件里读到了别处的需求编号。
- 产物没有「需求编号必须等于本计划 requirementId」的后置校验。

**影响**

- 生成的 PRD 需求追踪链错误，后续设计/实现会引用错误需求。
- 产物落在被 git 忽略的 `docs/`，评审链路看不到，问题会复发。

---

### P1-1 工具失败归因错误（4 类，均可复现）

| # | 命令 | 实际语义 | 当前归因 | 证据 |
|---|---|---|---|---|
| 1 | `where head 2>&1` | `head` 不存在（环境事实） | `tool_error` | seq 1124 |
| 2 | `findstr /i /c:"platform" "%USERPROFILE%\.pyapp\config.json"` | 无匹配（exit 1 + 双空） | `tool_error` | seq 969 |
| 3 | `findstr … /s /b *.ts` | 无匹配（通配符目标） | `tool_error` | seq 38 |
| 4 | `dir /b "…\system" 2>nul & echo ==== & dir /b "…\*.json" 2>nul …` | 部分成功，stdout 有 `config.json` 等 | `tool_error` | seq 880 |
| 5 | `dir -la` | POSIX 开关误用（cmd 输出 `File Not Found`） | 成功结果「路径不存在」 | seq 1812/1814、1845/1847 |
| 6 | `dir \| head -3` | 沙箱初始化被拒（完整性标签） | `tool_error`，且把 `G1A_WIN_INTEGRITY_BLOCKED` 当「退出码」 | seq 1813/1815 |

**已复现的两条关键判据**：

```text
lastCommandSegment('where head 2>&1') = 'where head 2>&1'
isEnvironmentProbeFailure({command:'where head 2>&1', exitCode:1}) = false
isEnvironmentProbeFailure({command:'where head 2>nul', exitCode:1}) = true
```

```text
findstr /i /c:"platform" "%USERPROFILE%\.pyapp\config.json"
  hasExistingSearchFileTarget = false
  isSearchNoMatch(hasExistingFileTarget=false) = false   ← 应为 true
findstr /n /c:"a" /c:"b" /s /b *.ts
  hasExistingSearchFileTarget = false
  isSearchNoMatch(hasExistingFileTarget=false) = false   ← 应为 true
```

`dir -la` 的真实 cmd 行为（Bun `spawnSync` 复现）：

```text
status: 1
stdout: " Volume in drive E has no label. … Directory of …"
stderr: "File Not Found"
```

**根因（代码层）**

1. **重定向破坏分段**：`exitSemantics.ts:159-166` 用 `split(/\|\||&&|[|;&]/)`，
   `2>&1` 里的 `&` 把末段切成 `1`，`where` 族判定失效。
2. **环境变量/通配符目标被跳过**：`searchNoMatch.ts:216-217` 对 `%…%` 与 `*?` 直接 `continue`，
   于是 `hasExistingSearchFileTarget()` 返回 false；`isSearchNoMatch` 的无管道分支
   （`searchNoMatch.ts:189-191`）因此拒绝判无匹配。
3. **复合只读命令被重定向判据一票否决**：
   `isAllBenignReadonlySegments` 对 `/[<>]/` 直接返回 false（`searchNoMatch.ts:154-158`），
   `isListingNoMatch` 又要求 stdout/stderr 双空（`listingNoMatch.ts:145-147`）——
   带 `2>nul` 且有 stdout 的 `dir` 复合命令两边都不命中。
4. **`dir -la` 被路径判据吸收**：`pathNotFound.ts:112-126` 只要求 exit=1 + 缺失文案 + 只读首词；
   `dir` 是只读首词，`File Not Found` 命中 `PATH_MISSING_TEXTS`，于是返回「路径不存在」的成功结果。
5. **沙箱 init 拒绝没有结构化归因**：`BashTool.ts:697-700` 只识别 `sandboxDenied === 'write'`；
   完整性标签拒绝在 `bashLandlockExec.ts:1187-1191` 用字符串错误码 `G1A_WIN_INTEGRITY_BLOCKED` 抛出，
   最终落到 `tool_error`，并把错误码误标成「退出码」。

**影响**

- 模型把「无匹配 / 参数写法错 / 环境缺件」都读成「命令执行失败」，于是重复探测（turn 5 的 25 次 `where`）。
- `dir -la` 返回成功但文案是「路径不存在」，模型在 seq 1861 明确说「四次 `dir` 变体，全部失败」，
  而其中三次实际是成功结果——这是**结果可读性**问题，不只是模型问题。

---

### P1-2 环境探测缺失与重复探测

**现象**

- turn 5 中同类探针重复约 25 次：`where head`、`where grep`、`where wc`、`where bash`、`where rg`、`where pwsh`，
  组合方式（`&` / `2>&1` / `echo 分隔符` / `/q`）不断变化。
- 模型在 seq 1193 自述：「跑了五六次，中间还因为输出过长或结果没有保留而重试」。
- loop-guard 只在 seq 1162 触发一次，且触发依据是「`DoctorCheck.ts` 累计 5 次」，
  对 shell 探针与不同参数的同类查询没有覆盖。

**根因**

- 系统提示中的环境信息是静态常量：`PlatformHints.ts:315-345` 只注入 `process.platform` 与 Shell 字符串，
  命令可用性靠硬编码清单；没有「启动探测 → 持久化 → 注入 → 反向失效」的闭环。
- `DependenciesChecker` 有一份外部命令清单，但只用于安装/自检，不进模型上下文；
  `startupSurfaceProbe` 探测的是工具面，不是 shell 命令供给。
- loop-guard 以「同一资源 + 同参数」计数，无法识别「同一探测意图、不同写法」。

**影响**

- 每遇到「这个命令在不在」都要现场探测，探测结果不保留，跨回合重复付费。
- 用户看到的直接体验就是「连平台/环境都不知道」。

---

### P1-3 去重短路误导模型

**现象**

- 计划步骤执行时，同一只读调用命中 `repeatedReads` 短路，模型收到
  「[未重复执行] … 若需要不同内容，请更换参数或工具」。
- 模型把这句话理解成「被拦截」，于是不断更换参数（seq 1221–1227 的文本直接写「被去重机制拦住」），
  产生 8 条近乎重复的「我将…」文本与额外 token。

**根因**

- `repeatedReads.ts:83-101` 的提示语义偏向「不要重复」，但没有明确
  「结果已在上文，直接引用即可；不要为了绕过去重而改变参数」；
  也没有结构化 `deduped` 标记供 UI/模型区分「缓存结果」与「失败」。
- 计划步骤的验收判据要求「本步必须重新取证」，与去重机制冲突，模型只能换参数。

---

### P1-4 回合生命周期：取消后继续执行、双 `turn/end`

**现象**

- seq 1655 `turn/end{turn:6, canceled, synthetic:true}` 之后，仍有 seq 1656–1901 的工具调用与文本；
- seq 1904 又写入 `turn/end{turn:6, finishReason:'tool_use', terminationReason:'no_progress'}`。

**根因**

- 「取消」只写了一个 synthetic 终态事件，没有把 abort signal 传给正在跑的 TAOR 循环；
  循环直到 75 轮/无进展才自行退出并再写一个终态。
- 违反 `execution-contract.md` INV-EC-C1/C2/C4：同一回合出现两个终态、终止原因不一致。

---

### P2-1 观测缺口

- 计划步骤的 `assistant/text` 写进会话事件流（seq 1906–1961 共 41 条），
  但对应工具调用/结果不在 `events.jsonl` 中，用户只能看到「我已取证」的自述。
- 计划事件没有携带 `planId/stepId`，无法从会话事件回溯到具体步骤。
- 与 `execution-contract.md` INV-EC-O1「模型可见 ⇔ 已落盘」不一致。

### P2-2 长任务信号只提示不升级

- seq 1902 的提示：「检测到长任务信号（未完成待办 0 个 / 已耗 75 轮），但本次仍将在普通对话循环中继续」。
- 结果是继续 130 次工具调用，最终 `no_progress`。提示没有触发收敛动作（询问用户 / 升级 `/goal` / 强制收尾）。

### P2-3 大产物写入仍靠模型复述全文

- 计划 step 5/6 的记录里出现
  `Missing required parameter: file_path（本次调用的参数 JSON 不完整…原始长度 5925/8077 字符）`，retry=1。
- 现有错误文案已经给出「分段写入 / `source_file`」建议（这是好的），但计划步骤仍默认让模型一次性复述整篇文档；
  建议在计划执行器层提供「骨架 + 分段追加」或「从证据文件引用」的默认写入策略，减少参数截断与重试。
- **已实施（2026-12-07）**：PDL 与 LRO 的步骤提示词统一注入 `LARGE_ARTIFACT_WRITE_RULE`
  （`lro/stepPromptAssembly.ts`，单一事实源）：长文档先写「骨架 + 章节标题」，再用
  `file_write` 的 `append=true` 逐章追加；正文已在本地文件时改用 `source_file`
  （0 输出 token），不要在单次调用里复述全文。单测见
  `tests/tasks/pdcaStepPrompt.test.ts`、`tests/tasks/lroStepExecutionSeams.test.ts`。

---

## 3. 治理方案

> 原则：先修「所有权与状态机」（P0），再修「工具归因」（P1），最后补「环境快照与观测」（P1/P2）。
> 每一组独立提交，便于回滚；不改变 sandbox fail-closed 策略。

### 3.1 P0-A：把自主计划关进回合所有权

**A1. 增加持久化意图标记 `intentScope`（已实施）**

- 已在 `SessionMetadata` 增加 `intentScope?: 'consult' | 'execute'`；判定入口
  `taskIntent.isConsultOnlyIntent` / `resolveIntentScope`。
- `streamFinalize` 收尾时按**最后一条** user 文本判定并写入会话 metadata；首次默认
  `execute` 不落盘（普通会话零额外 IO），`consult` 或 `consult→execute` 才持久化。
- `pdcaLaunch.maybeLaunch` / `escalateViaBareSession` / `autoCreateProject` 调用点
  均按标记或本轮文本短路，不再重复做文本判定。

**A2. 计划执行绑定会话所有权（取消传播已实施）**

- 已实施：`abortSessionStream` 除中止 PDL 外，新增 `abortSessionOrchestrators` 级联中止
  该会话的经典 PDCA/LRO 计划（此前 stage-chain 不在 PDL 注册表，取消后仍继续执行）。
- 已实施：`turn/end` 改为**原子占位**（`tryReserveTurnEnd`），写入失败归还；
  杜绝 synthetic `canceled` 与后续 `no_progress` 同一 turn 双终态。
- 已实施（残留，2026-12-07）：用户新回合在飞时，计划在**批次/步骤边界让位**
  （`lro/executeRoundGuards.ts#yieldBatchToUserTurn`）：同会话互斥被持有（流式/非流式回合
  均持有）⇒ LRO 步骤开始前 / PDL 批次开始前等待，回合结束后自动继续；任务中止则立即停止。
  不改 `plan.status`、不落 `aborted`，保留后续可续跑；让位上限 10 分钟（防会话标记卡死时永久阻塞）。
  接线：`chat/manager/facadeWiring.ts` 注册 `setSessionTurnPort`（基于会话互斥锁定态）。
- 计划过程文本：P2 已为计划步骤消息带 `planId/stepId/isTaskMessage`，UI 默认折叠；
  本组不改变落盘口径（模型可见 ⇔ 已落盘）。
- 验收（已落地部分）：用户取消后，计划在下一次 LRO 批次边界内进入 `aborted`，
  且同一 turn 只出现一条 `turn/end`。

**A3. 咨询会话不自动立项（已实施）**

- `streamFinalize` 的自动建项目条件加入 `!consultOnly`；纯咨询轮不创建 project。
- `applyBareSessionEscalation` 与 `escalateViaBareSession` 在咨询轮直接短路，
  不建项目、不起计划。
- 项目命名仍沿用既有 `buildProjectGoalSummary` / `sanitizeProjectName`，本轮不扩大改动面。

**验收**

- 用户消息含「只是沟通/不要改代码」时：`session.json` 无新 `projectId`，无 `plan_*` 文件，无写盘。
- 用户点取消后：5 秒内计划 `status='aborted'`，事件流无后续 `assistant/tool_call`。

### 3.2 P0-B：计划状态机修正（已实施）

**B1. 结算时机后移**

- `_settlePlanFinalStatus()` 不再在 `markStepCompleted` 内调用；改到
  `_runExecuteDecideLoop` 的 `reviewAndDecideRound()` 之后、确认本轮无 `retry` 时调用。
- 步骤全部终态但仍有 `pending/retry` 时，计划保持 `running`（或显式 `paused`），不得先报 `completed`。

**B2. 重新打开计划必须走声明式迁移**

- `decideStep('retry')` 重开步骤时，若 `plan.status === 'completed'`，必须显式执行
  `completed → running` 迁移（`reason='retry_reopen'`），并清空 `completedAt`；
  否则 fail-fast 并留事件（遵循 `execution-contract.md` §3）。
- 禁止 `executeAllSteps()` 无条件写 `running`：先把非法迁移暴露出来，再决定是重开还是拒绝。

**B3. 终态口径收紧**

- `completed` 仅当「全部步骤 completed 且无待 review/retry」；否则 `failed`/`paused` 并写原因。
- 增加单测：步骤 A 完成 → review retry → 下一轮执行，断言期间不存在 `completed→running` 事件。

**验收**

- 用本会话计划复刻：6 步全部完成 + 一次 retry，事件序列中不得出现 `completed → running`。
- `plan.status === 'completed'` 时 `completedAt` 必有值；重开后 `completedAt` 必为空。

### 3.3 P0-C：计划产物作用域（已实施）

- 已实施（规划期提示词）：`lro/planScope.ts` 的 `buildRequirementScopeSection` 注入硬约束：
  当前需求编号（或「未关联需求」）、只允许的 `docs/req-*.md` 路径、禁止把其他需求文档当模板。
- 已实施（规划后校验）：`assertPlanRequirementScope` 扫描 steps + 验收标准中的 `req_*`；
  与任务描述中的当前/显式编号不一致 ⇒ 抛 `PLAN_REQUIREMENT_SCOPE_VIOLATION`，不创建计划。
- 已实施（放行边界）：任务描述里显式出现的 `req_*`（如「按 docs/req_abc.md 实现」）视为在作用域内。
- 已实施（残留，2026-12-07）：产物正文写入后的**二次作用域校验**
  （`lro/stepArtifacts.ts#inspectArtifactRequirementScope`）：回读本步写入的文件
  （最多 5 个、单文件前 200k 字符），用 `planScope.findForeignRequirementIdsInText`
  找出作用域外的 `req_*`；命中即 `markStepFailed('[ARTIFACT_SCOPE_VIOLATION] …')`
  （fail-closed，违规文件与编号并入步骤证据）。单测见
  `app/tests/tasks/planRequirementScope.test.ts`（产物正文作用域 4 例）。
- 产物路径展示：终态回执已含 `📦 产物：` 清单（`lro/terminalReceipt.ts`）；
  项目级另有 `client/src/components/project/ProjectDeliverablesPanel.tsx`，本组不新增面板。

**验收**

- 构造夹具：`docs/` 下放一个无关 `PRD-req-other.md`，本计划不得引用它；
  产物中不得出现 `req_3afc25b4c355`。

### 3.4 P1-A：工具归因修正（已实施）

| 编号 | 修改点 | 具体做法 | 测试 |
|---|---|---|---|
| F1 | `exitSemantics.ts` 分段 | 先剥离 `2>&1` / `2>nul` 再按 `&` 切段；或使用「重定向感知」分割器 | `where head 2>&1` → `env_unavailable` |
| F2 | `searchNoMatch.ts` 目标探测 | `hasExistingSearchFileTarget` 展开 `%VAR%` / 通配符：通配符只校验父目录存在 + 至少一个匹配；变量先展开再校验 | 本会话两条 `findstr` 用例 |
| F3 | 复合只读 + 部分 stdout | 允许 `2>nul`；全部段只读且 stdout 非空时，返回成功结果（保留 stdout），metadata 标 `partialReadonly: true` | seq 880 原命令 |
| F4 | `dir -la` 类开关 | 只读命令首词后出现 `-x` / `--x` 时，不判「路径不存在」；返回「参数写法不适用于 cmd」+ 等价写法（`dir /a` / `Get-ChildItem -Force`） | 本会话 `dir -la` |
| F5 | sandbox init 拒绝 | 执行层抛错带 `G1A_*` 结构化错误码；`BashTool` 经 `isSandboxInitDeniedError` 归 `safety_blocked`（既有枚举无 sandbox_denied），不再把错误码写成「退出码」 | seq 1815 原命令 |
| F6 | PowerShell 回执 | 失败回执追加 `[code]`；`G1A_*` 初始化拒绝归 `safety_blocked`，不再只留 `<脚本预览>` | seq 413 |

**实施结果（2026-12-06）**

- F1：`isEnvironmentProbeFailure` 先剥离 `2>&1` / `1>&2` 再按 `&` 切段 ⇒ `where head 2>&1` 归 `env_unavailable`。
- F2：`hasExistingSearchFileTarget` 展开 `%VAR%` / `$VAR`；通配符只校验所在目录存在（目录不存在仍 fail-closed）。
- F3：新增 `isPartialReadonlyListing`；部分成功返回 stdout + `metadata.partialReadonly=true`，不再归 `tool_error`。
- F4：`pathNotFound` 对 `dir -la` / `dir --all` 返回 false；`buildCmdPosixSwitchHint` 给出 `dir /a` / `Get-ChildItem -Force`。
- F5/F6：新增 `isSandboxInitDeniedError`（只认 `G1A_*` 结构化码），bash / powershell 统一归 `safety_blocked`，并保留错误码供排查。

**约束**

- 所有新增判据必须 fail-closed：证据不足时维持 `tool_error`，禁止把真失败洗白。
- 不改 `ALLOWED_COMMANDS`，`dir` 仍是只读命令；本组只改**归因与提示**。

**验收**

- `app/tests/tools/expectedNonzeroExit.test.ts`、`bashSearchNoMatch.test.ts`、
  `bashListingNoMatch.test.ts`、`bashPathNotFound.test.ts` 各补上表用例。
- `bun test app/tests/tools` 全绿；`bun run typecheck` 全绿。

### 3.5 P1-B：环境能力快照（用户诉求的根因）

> **实施状态（2026-12-06）：已实施。**
> 落点：`packages/infra/src/environment/environmentProfile.ts`（探测/TTL/落盘/反向失效）、
> `app/src/ai/prompts/PlatformHints.ts`（提示注入）、`app/src/bootstrap/prefetchSteps.ts`
> （T1.76 非阻塞启动探测）、`app/src/tools/bash/BashTool.ts`（命令缺失反向失效）。
> 与下方草案的差异（以代码为准）：落盘 `<data>/state/env.json`（`resolveDataSubDir('state')`，
> 非 `~/.pyapp/state`）；TTL 24h；`source` 取 `startup | cache`；shell 探针只做 `-c "exit 0"`
> / `-NoProfile -Command "exit 0"`；`environmentProfile` **不经 environment 桶导出**（子路径导入）
> 且启动探测改为动态导入，避免 eager 图增长（`lint:startup-graph` 129 → 129）。
> 单测：`app/tests/environment/environmentProfile.test.ts`（6 用例）。

**目标**：启动时探测一次 → 落盘 → 注入系统提示 → 运行期反向失效。

1. **数据结构**（只放事实，不放模型信息）：

```ts
interface EnvironmentProfile {
  host: 'win32' | 'darwin' | 'linux';
  arch: string;
  runner: 'cmd' | 'pwsh' | 'gitbash' | 'wsl';
  commands: Record<string, { available: boolean; path?: string; version?: string }>;
  probedAt: string;
  probeVersion: 1;
  source: 'startup' | 'runtime-probe';
}
```

2. **探测方式**：不能只用 `where`（存在 ≠ 可用）。对关键命令执行最小探针
   （`bash -c "echo ok"` / `pwsh -NoProfile -c "1"`），超时 2s，总预算 3s；失败回落到当前静态结论。
3. **持久化**：`~/.pyapp/state/env.json`（遵循 `paths.md` 的分层，不写工作区）。
4. **注入**：`PlatformHints.buildEnvironmentHints()` 读取快照，替换硬编码的「以下 Unix 命令不可用」清单；
   只注入能力摘要，不注入完整 PATH（隐私）。
5. **反向失效**：运行时命中 `not recognized` / `不是内部或外部命令` 时，从快照里移除该命令，
   本次进程内不再推荐它；同时写一条 debug 事件。
6. **复用**：优先扩展现有 `DependenciesChecker` 的命令清单与探测结果，不新建第二套清单（CS01）。

**验收**

- 首次启动生成 `env.json`；24h 内启动不重复探测；删除文件后下次启动重建。
- 系统提示中出现「本机可用：git/pwsh/rg…；不可用：head/grep/wc…」（以实际探测为准）。
- 模拟运行时 `head` 报 not recognized，下一次提示不再推荐 `head`。

### 3.6 P1-C：去重短路与结果可读性

> **实施状态（2026-12-06）：已实施。**
> - 去重文案改为「已在上文，可直接引用；不要为了绕过去重而改变参数」，并返回 `metadata.deduped=true`
>   （`app/src/tasks/lro/repeatedReads.ts`；经 `RawToolResult.metadata` → TAOR 工具消息 → 落盘事件透传）。
> - 步骤 prompt 明确：`[未重复执行]` 是**已有证据**，不得当失败重试（`lro/stepPromptAssembly.ts`）。
> - 工具结果首行状态标记 `[OK]` / `[EMPTY]` / `[NO_MATCH]` / `[NOT_FOUND]` / `[FAILED:<kind>]`：
>   统一判据 `packages/infra/src/utils/toolContract/toolResultStatus.ts`，
>   接入 `MessageService.createToolResultMessage`（ReAct / 落盘）与 `buildTaorToolMessage`（TAOR 模型消息）。
> - `pathNotFound` 文案改为「目标不存在（事实结果）」。
> 单测：`tests/tasks/repeatedReads.test.ts`、`tests/query/taorToolMessage.test.ts`、
> `tests/chat/toolResultContract.test.ts`。

- `repeatedReads` 文案改为：
  「该结果已在上文，可直接引用；**不要为了绕过去重而改变参数**。若确实需要不同内容，请说明你要验证的新事实。」
  并在结果 metadata 中加 `deduped: true`。
- 计划步骤 prompt 明确：命中 `[未重复执行]` 视为「已有证据」，不得作为失败重试。
- 工具结果首行增加状态标记：`[OK]` / `[EMPTY]` / `[NO_MATCH]` / `[NOT_FOUND]` / `[FAILED:<kind>]`；
  `pathNotFound` 的文案改为「目标不存在（事实结果）」而不是「路径不存在」这种近似错误措辞。

**验收**

- 模型在同一会话中收到 `[EMPTY]` 后不得再重复同一读取；单测断言首行标记。

### 3.7 P2：观测与收敛

> **实施状态（2026-12-06）：已实施。**
> - **计划事件归属**：TAOR 落盘时读取 `taskOrchestrator.getRunningStepForSession()`，
>   计划步骤的 assistant/tool 消息统一带 `{ planId, stepId, isTaskMessage: true }`
>   （`taorContext.ts`；工具消息 metadata 此前被丢弃，本次一并透传）。
> - **UI 默认折叠**：仅对带 `planId + stepId` 的计划步骤消息折叠（`ChatMessage.tsx`），
>   终态回执 / 依赖阻断等用户结论消息不折叠。
> - **单一终态**：已由 `6b5bb6a65` 的 `turnEndRegistry` + `eventLogStore` 原子占位落地。
> - **长任务信号**：跳过自动升级时不再只打印提示，而是给出「继续 / `/goal start` / 先收尾」
>   三个显式选择（`pdcaLaunch.ts`）。
> - **预算可见**：收尾文案在工具轮次 ≥80% 时追加「已用 X/Y、累计工具调用 N 次」并给出
>   收尾/编排出路（`ToolTurnBudget.readBudget` + `resolveTerminationOutput`）；
>   token 预算耗尽仍走既有 `budget_exhausted` 专属文案。

- **计划事件**：计划步骤的 `assistant/text` 与工具调用统一带
  `metadata: { planId, stepId, taskId, isTaskMessage: true }`；
  UI 侧默认折叠，避免 41 条过程文本污染聊天流。至少保证「模型可见 ⇔ 已落盘」。
- **单一终态**：`abort` 后禁止再写第二个 `turn/end`；状态机层加断言（重复终态 fail-fast 并留事件）。
- **长任务信号**：普通对话循环达到阈值时，必须显式选择：询问用户 / 升级 `/goal` / 收尾；
  不允许仅打印提示后继续 130 次调用。
- **预算可见**：把 `toolTurnBudget` 从「轮」扩展到「工具调用数 / token」，在接近上限时给出用户可见提示。

### 3.7.1 补充：编排任务完成总结（2026-12-06 已实施）

**问题**：终态回执只有「✅ 编排任务完成：X/Y 步完成。步骤详情见编排面板。」，
各步骤真实产出（`StepResult.output` / `StageRecord.artifact`）从未被消费 ⇒ 用户看不到总结。

**实施**：

- 新增 `app/src/tasks/completionSummary.ts`：剥离 `[STEP_STATUS]` 等标记，取每步结论行（≤160 字），
  生成「完成情况」要点（✅ / ⚠️ / ⛔ / ⏸），最多 8 条。
- PDL 快路径：`buildPlanLoopTerminalNotice` 对**分解模式**追加步骤要点；
  阶段链：追加各阶段产物摘要。
- `formatPdcaTerminalNotice` 增加可选 `details`：结论行在前、完成情况在后；无产出不追加空标题。
- 单测：`tests/tasks/completionSummary.test.ts`、`tests/chat/pdcaTerminalNotice.test.ts`。

---

## 4. 实施顺序与提交拆分

| 顺序 | 提交 | 内容 | 依赖 |
|---|---|---|---|
| 1 | `17aba12fd` `fix(plan): settle after review and forbid completed→running` | B1/B2/B3 + 单测 | 无 |
| 2 | `6b5bb6a65` `fix(chat): abort session plans on cancel and dedupe turn/end` | A2 + 取消传播 + 双终态修复 | 1 |
| 3 | `2d08b2a91` `feat(chat): honour consult-only intent before project/plan launch` | A1/A3 + 分流闸门 | 2 |
| 4 | `d957cc092` `fix(plan): scope generated plans to the current requirement` | P0-C + 污染夹具 | 3 |
| 5 | `deca85f95` `fix(tools): correct shell failure attribution and actionable hints` | F1–F4 + 单测 | 无（可与 1 并行） |
| 6 | `deca85f95`（同批）`fix(tools): …` | F5/F6 + 单测 | 5 |
| 7 | `0c4f9c76d` `feat(env): startup environment capability profile` | P1-B | 无（可独立） |
| 8 | `8300da801` `fix(tools): clarify dedup short-circuit and add result status markers` | P1-C | 5 |
| 9 | `5c00f8b48` `feat(chat): surface plan-step ownership and budget visibility` | P2 | 2 |

**残留组与收尾提交（实际落地）**

| 顺序 | 提交 | 内容 |
|---|---|---|
| 10 | `1fdd45dd1` `feat(chat): summarize orchestrated task completion` | P2 补充：编排完成总结 |
| 11 | `0b27de93a` `fix(plan): finish plan ownership, artifact scope, and long-write guardrails` | P0-C 残留（产物正文二次校验）+ P0-A 残留（用户回合让位）+ P2-3（大产物写入策略） |
| 12 | `0de7218fb` / `650442019` / `e10fd2686` | CI 收口：channels 格式、ChatMessage 拆分、提示词导出与门禁修复 |

说明：实际落地按「同一子系统合并提交」执行（如 F1–F6 合并为 `deca85f95`、三项残留合并为 `0b27de93a`），
未逐条拆成 9 个独立提交；回滚时按上表哈希整组 revert。

---

## 5. 验收清单（可执行）

### 5.1 单元测试

- `app/tests/tools/expectedNonzeroExit.test.ts`
  - `where head 2>&1` → `env_unavailable`
  - `where head 2>nul` → `env_unavailable`
- `app/tests/tools/bashSearchNoMatch.test.ts`
  - `%USERPROFILE%` 路径 + 双空 → 无匹配
  - `*.ts` 通配符 + 双空 → 无匹配
  - 目标文件确实不存在 → 仍为失败（fail-closed）
- `app/tests/tools/bashListingNoMatch.test.ts`
  - `dir … 2>nul & echo … & dir … 2>nul` 有 stdout → 成功 + `partialReadonly`
- `app/tests/tools/bashPathNotFound.test.ts`
  - `dir -la` → 参数写法提示，不是「路径不存在」
- `app/tests/tasks/**`
  - 计划 retry 后不得出现 `completed → running`
  - cancel 后不得再写第二个 `turn/end`
- `app/tests/chat/**`
  - `intentScope='consult'` 时 `maybeLaunch` 不创建 project/plan

### 5.2 真实会话回放

用本会话的命令与参数建一个离线回放夹具（不执行真实写操作）：

```text
where head 2>&1                          → env_unavailable
findstr /i /c:"platform" "%USERPROFILE%\.pyapp\config.json" → no_match
findstr /n /c:"a" /c:"b" /s /b *.ts     → no_match
dir /b "…\system" 2>nul & echo ==== & …  → success + partialReadonly
dir -la                                  → syntax_hint
dir | head -3                            → env_unavailable（不是 tool_error）
```

### 5.3 门禁

```bash
bun test app/tests/tools app/tests/tasks app/tests/chat
bun run typecheck
bun run lint:arch
bun run contract:golden   # 若改动触及执行契约读数
```

---

## 6. 非目标与风险

**非目标**

- 不把 `dir` 移出只读白名单，不放宽任何命令白名单。
- 不把「非零退出」统一当成功；所有新判据必须 fail-closed。
- 不新增按模型名/供应商名的属性表（`model-usage.md`）。
- 不改 sandbox 的 fail-closed 语义；只补归因。

**风险与对策**

| 风险 | 对策 |
|---|---|
| 归因放宽后掩盖真失败 | 每条判据都要求结构化证据（exit=1 + 双空 + 目标存在 / 全部只读段），并保留反向用例 |
| 计划暂停导致用户任务中断 | 计划 `paused` 状态可见，用户可恢复；不在 `turn/end` 静默丢弃 |
| 环境探测增加启动延迟 | 2s/命令、3s 总预算；失败回落静态提示 |
| 产物作用域收紧导致规划器信息不足 | 允许读当前项目 requirement 与模板白名单；不足时显式标记 `unknown`，不猜 |

---

## 7. 证据附录（复核命令）

```bash
# 事件统计
bun -e "const fs=require('fs');const l=fs.readFileSync('C:/Users/csdnc/.pyapp/data/sessions/57971aa3/session_mxbt7dyl9a56812e89/events.jsonl','utf8').split('\n').filter(Boolean);let n=0,m=new Map();for(const x of l){let e;try{e=JSON.parse(x)}catch{continue}if(e.type==='assistant/tool_call'){n++;m.set(e.data.name,(m.get(e.data.name)||0)+1)}}console.log(n,[...m])"

# 计划状态
Get-Content "C:\Users\csdnc\.pyapp\data\plans\plan_plan_mxbtxg79_cd19.json" -Raw | ConvertFrom-Json |
  Select-Object status,completedAt,lastHeartbeatAt

# 关键事件
#   seq 1198 pdca_workflow / 1202-1203 plan 启动
#   seq 1467 plan completed / 1725 plan completed→running
#   seq 1655 synthetic turn/end / 1904 no_progress turn/end
#   seq 1906-1961 计划在 turn 结束后写入的 41 条文本
```

---

## 8. 一句话总结

**这次会话不是「模型笨」，而是三件事叠加**：咨询意图没有被持久化闸门拦住；
计划执行不受回合所有权与取消信号约束；工具把「无匹配 / 写法错 / 环境缺件」都归成了失败，
模型只能靠反复探测来确认环境。先修计划与回合的所有权、再修状态机、再修工具归因，
最后补环境快照，才能把「`dir` 也会报错」这类体验从根上去掉。
