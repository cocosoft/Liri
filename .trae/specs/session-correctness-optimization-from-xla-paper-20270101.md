# 会话系统正确性与体验优化建议（源自 XLA:TPU 大规模正确性实践）

> **日期**：2027-01-01
> **来源论文**：`E:\PY\Desktop\2611.00624v1.pdf`，*XLA from the Trenches: Correctness on TPU Workloads at Scale*（Google，arXiv:2611.00624v1，2026-10-31）
> **范围**：Liri 会话系统（内核事件存储、旧链投影、回收站/恢复、fork、恢复/维护工具、搜索/列表、前端会话状态与消息视图、会话自检/诊断与长会话运行时健康）
> **性质**：优化建议（不改现状实现；落地时按项目规则拆 Issue、测试先行、小步提交）

---

## 0. 一句话结论

XLA:TPU 论文解决的是「**复杂多级流水线在规模化流量下产生静默错误（silent miscompilation），而传统单测与端到端对比都难以定位**」的问题。Liri 会话系统当前同样是多级派生流水线：

```
事件日志 / 旧链消息 → 内核持久化 → 投影/快照 → 目录/计数/搜索 → 网关合并 → 前端缓存/虚拟列表
```

其中任一环节都可能静默偏离事实源（例如 #2895 的回收站恢复退化 legacy、#2917 的内核-only 回收站不可恢复、#2915 的 prune 绕过内核），且体感上不像崩溃那样显眼。论文最值得迁移的不是某个编译器技巧，而是四件事：

1. **混合验证**：模板引导的合法合成用例（广度）+ 生产真实 trace/流量（深度）同时做；
2. **差分预言机 + 误报治理**：与独立参考实现对比，并把误报当作缺陷来投入工程；
3. **分层隔离定位**：先宏观前缀/回合二分，再微观字段级检查；只读、不扰动现场；
4. **持续运行纪律 + 小补丁 + 可复现最小用例**：把正确性变成日常操作，而不是一次性审计。

结合 `session_my4y4ezt932923542e` 的多轮 Liri 自检实测（见 §1），当前最紧迫的不是再加更多一次性日志扫描，而是把自检本身升级为**有基线、有结构化探针、有去重台账、有修复后复验**的持续闭环：同一个问题（内存水位、审批旧标记、分页回退、超时熔断）不应在每一轮自检里被重新发现和重复报告。

---

## 1. 自检会话实测复盘（`session_my4y4ezt932923542e`）

> 数据快照：会话 37 个 turn、35 条 `user/message`、2,260 次 `assistant/tool_call`、2,262 条 `tool/result`、23,588 条事件；`events.jsonl` 16.5 MB、`messages.jsonl` 957 KB；`metadata.roundCounter=112`（单轮迭代最高 94/65/54 次）、`trajectoryCompactions=[103,19936]`。自检从 12-27 持续到 01-01，包含多次「你再试着跑一下看看 / 还有痛点堵点卡点吗」的只读排查。

### 1.1 自检已经做对的部分（应保留）

- **证据驱动、只读排查**：自检只读日志/源码/磁盘状态，不修改仓库；每条结论附时间戳、sessionId、文件路径/行号，发现后再由用户/IDE 修复。
- **真机复验闭环**：多轮自检都验证上一轮修复是否生效（如 session temp 可写 #2813、低收益压缩退避 #2814、SSE 断连不中止、审批续跑接通），并指出残留问题（分页回退、内存攀升、超时熔断、异常重启等）。
- **产出大量真实缺陷并已进入 Issue/修复链**：本轮自检相关缺陷已登记/修复的包括 #2790/#2791/#2792、#2813/#2814、#2882/#2883/#2885–#2891、#2889/#2890、#2904/#2905 等；本轮复核又登记了 #2915–#2919 与 #2906–#2914（增强项）。说明「只读自检 + 日志/源码取证 + Issue 闭环」有效，不应推翻。

### 1.2 自检暴露的 5 个方法论缺口

1. **没有跨轮基线，重复发现、重复报告**
   - `pagination:pure-tool-fallback` 同一组参数（`total=199, requestedStart=139, fallbackStart=113, kept=86`）在 06:51–07:14Z 重复 14 次并跨多轮报告；
   - 内存 RSS 峰值/告警多轮反复出现（1.5GB→2.0GB→2.45GB）；
   - 陈旧审批标记同一 `messageId` 在 07:26–08:51Z 重复出现清理日志（已登记 #2918）。
   - 缺少「上一轮读数 → 本轮读数 → 是否回归」的基线对比，导致每轮自检重做一次发现工作，也容易把「仍在」误报成「新增」。
2. **修复前后日志窗口混在一起，结论可能过时**
   - 多轮报告扫描的是「最近 1–2 小时日志」，而修复提交（例如 #2885 15:58、#2886 16:02、#2887 15:56、#2888 16:00、#2889 16:06、#2890 16:08 本地时间）恰好落在窗口中间；
   - 因此同一轮报告里既包含修复前日志（如 06:42–06:49Z 的空正文助手拒绝），也包含修复后日志；若不按 `buildCommit`/commit 时间切分窗口，会把已修复项当作仍在发生（论文 §5.2.2 的假阳性问题）。
3. **自检依赖日志抓取与临时脚本，缺少结构化探针/组件归因**
   - 自检反复写临时 `scan_r13*.py`/`scan_r14*.py` 扫 7k–13k 行 `app.log`，靠人工时间戳对齐；
   - 内存归因只有 `tempDir` 一项（`registerMemoryAttributionProvider` 在生产代码 0 处注册），无法回答增长的是事件缓存、投影、工具结果还是前端 store，最终只能报「RSS 高、old_space 1.79GB」而无法定位（#2919）；
   - 审批旧标记只在读路径的内存副本清理、不落盘，重复读重复打日志（#2918）。
4. **自检本身是重负载长工具会话，触发了被排查系统的边界**
   - 自检会话包含多轮 54–94 次工具迭代、16.5 MB 事件、2,260 次工具调用；
   - 递归扫描 `~/.pyapp` 的命令造成 99s / 121s 超时，并且一次超时曾触发 `reActLoop:all-tools-failed`（#2885 已改为 timeout 中性）；
   - 工具密集会话首屏分页反复命中 `pure-tool-fallback`（#2886 已限窗与节流）；
   - 长工具轮叠加旧生代内存升至 2.45GB，即使 `bun.gc` 回收后仍高于基线（#2919）；
   - 说明「会话正确性」不能只看存储/恢复，还必须覆盖**工具轮生命周期、分页、审批状态、压缩、内存预算与日志噪声**。
5. **配置/环境/代码缺陷混在一起，噪音淹没信号**
   - SiliconFlow 401 / `OAUTH_ENCRYPTION_KEY` 未配置属凭证/配置问题（#2890 已加可见降级与冷却），不是会话逻辑 bug；
   - 7 次重启未走优雅关闭链，触发源无法归因（已登记 #2913 增强；#2914 记录 QueryLogStore 启动 6.79s 空档）；
   - 观测噪声高：cron 跨进程锁每 5s 产生约 18% 日志行、启动期固定告警重复、`attachPendingApprovalBlocks` 重复清理日志、`SessionSupervisor` 按设计保留闲置会话；
   - 自检缺少统一的「配置 / 代码 / 性能 / 测试」分类与 `falsifyCondition`，容易让开发者对重复告警脱敏。

### 1.3 对建议的直接影响

- 自检从「一次性报告」升级为「**结构化 Harness + 基线读数 + Issue 去重/复验状态**」；
- 新增会话组件内存归因与预算（#2919）与审批旧标记幂等落盘（#2918）两个明确缺陷项；
- 把 `session_my4y4ezt932923542e` 作为**真实长工具会话 golden specimen**（含 16.5 MB 事件/2,260 次工具调用/多轮压缩/审批续跑），纳入 §4 的合成+真实混合验证与性能回归；
- 自检命令默认只读、限定路径/时间窗/输出条数，避免再让自检本身制造 99–121s 超时与 2GB 内存峰值。

---

## 2. 论文方法提炼（只摘与 Liri 会话系统可迁移的部分）

| 论文机制 | 原文位置 | 核心做法 | 可迁移的结论 |
|---|---|---|---|
| 模板引导合成程序生成 | §3.1.1 | 自顶向下按类型规则构造**语法合法**的程序，不随机破坏不变量；可用模板限制操作集合 | 会话系统需要**事件/操作生成器**：生成合法事件序列与操作序列，而不是随便拼 JSON |
| 生产中顺带 fuzz | §3.1.2 | 把已有 autotuner 搜索变成差分检查，以近零边际成本覆盖真实热点路径 | 会话系统已有 shadow/maintenance/soak 工具，可把它们从「一次性迁移工具」升级为「日常差分验证」 |
| AI Agent Swarms | §3.1.3 | 隔离 checkout、journaled workflow、durable watch、语义 litmus、严重性证明、独立对抗审查、小补丁 | 会话缺陷修复也可固化为「最小失败用例 + 根因 + 原子补丁 + 独立复核」流水线 |
| 误报是采用率杀手 | §5.2.2 | 5% 误报率即可让开发者忽略告警；误报与真 bug 同等对待 | 差分工具必须做**规范化/预期差异建模**，否则告警会失去可信度 |
| 宏观图二分隔离 | §3.2.1 | 拆子图、去重、确定性分片并行、快检查优先短路；反向约束传播生成安全输入；只比较有效输出区域 | 会话问题先按 **turn/事件前缀**二分；对比时屏蔽时间戳/ID/合法覆盖等非确定性字段 |
| 微观融合探查 | §3.2.2 | 不插 barrier（避免 Heisenbug）；先用紧凑统计摘要定位，只对首个分歧窗口做完整 dump；输出可读报告 | 会话排查工具必须**只读/不写盘**、先输出每回合摘要/哈希，定位到首个分歧回合再展开完整消息/块 |
| 经验教训 | §5 | 持续纪律；性能调优与正确性可双用；转化为独立单测；刻意关注静默错误而非崩溃；显式契约/断言 | 会话系统的静默错误应优先于显眼报错；每个修复都转成 hermetic 回归用例；把隐含契约写成断言 |

---

## 3. 映射：把 Liri 会话系统看成一条「编译器流水线」

| 论文概念 | Liri 对应物 | 当前事实/已有资产 |
|---|---|---|
| 高级 IR / 优化后 IR / 机器码 | 事件日志（`LiriEvent`）→ `deriveMessagesFromEvents` / `deriveSessionSurface` → 消息投影/快照/目录/搜索 | `packages/service/src/session/kernel/SessionSurfaceProjection.ts`、`SessionQueryProjection.ts`、`SessionCatalogProjection.ts` |
| 参考解释器（reference evaluator） | 冷路径从原始事件重新派生（绕过缓存/快照/增量）的基线 | `SessionMessageSnapshot` 校验失败回退事件派生、`SessionShadowCompare` |
| 多级优化 pass | 快照、投影缓存、overlay、FTS、目录摘要、网关合并、前端消息缓存 | `SessionProjectionCache`、`SessionMessageSnapshot`、`SessionEventLogCache`、`sessionSlice`、`chat-history.slice` |
| 融合内核（黑盒） | 已缓存/已合并的复合视图（消息快照、列表 merge、前端 `_sessionCache`） | 单看最终 UI/数组无法判断哪一级引入偏差 |
| 静默数值漂移 | 静默退化 legacy、缓存陈旧、消息顺序/计数/块错位、回收站恢复丢数据、跨会话串态 | 近期案例：#2895、#2915、#2916、#2917 |
| 综合自动调优器（自然 fuzzer） | `session-kernel maintenance shadow/verify/soak`、迁移 shadow gate、用户删除/恢复/fork/compaction 操作 | `SessionKernelMaintenance.ts`、`SessionShadowScanner.ts`、`SessionCanaryGate.ts`、`SessionRecovery.ts` |
| 显式语义断言 / 不变量 | `.trae/rules/execution-contract.md` 的 `INV-EC-*` + `.trae/architecture/invariant-registry.json` | 已有不变量注册表，可直接挂会话差分检查落点 |

> **归一化原则**：不要把本建议另起一套测试/注册表体系；优先扩展现有 `SessionShadowScanner` / `SessionShadowCompare` / `SessionKernelMaintenance` 与 `INV-EC-*`。

---

## 4. 具体优化建议（按优先级）

### P0：先固化「会话差分预言机」与最小不变量断言

**对应论文：** §3.2.1 参考对比 + §5.3.4 显式契约断言。

当前会话系统的正确性大量依赖各层各自校验（快照 checksum、policy、seq、FTS 计数），但缺少一个**统一、只读、可重复**的「最终事实 vs 独立冷派生」对比入口。建议：

1. **定义统一 Canonical Session Digest**
   - 输入：`sessionId + generation + lastSeq + eventCount`（复用 `SessionObservationMeta`）；
   - 输出：规范化后的消息列表摘要（id、role、内容哈希、blocks 中关键字段哈希、tool 状态/结果摘要、messageCount/roundCount）；
   - **必须规范化**：时间戳/生成时间、sessionId 重写、可配置排序、已知 UI-only 字段、合法 compaction summary 文本、运行时状态等；否则会重复论文 §5.2.2 的误报灾难。
2. **三条对比基线（从快到慢短路，照搬 §3.2.1 的 fast→slow 顺序）**
   - ① 内存缓存/快照命中结果 vs 冷路径 `deriveMessagesFromEvents`（只读、不修复）；
   - ② 内核事件派生视图 vs 旧链 messages/events 派生视图（复用 `SessionShadowCompare`）；
   - ③ 完整冷重建 vs 增量投影（目录/搜索/统计）。
   - 任一先通过就短路，避免每次都跑最慢的参考路径。
3. **把断言挂进已有不变量体系**
   - 扩展 `.trae/architecture/invariant-registry.json` 的 `tests/sources` 指向新增差分测试；
   - 优先覆盖已暴露的静默错误类型：删除→恢复往返一致、内核-only 回收站条目可见/可恢复、fork 回滚清理、压缩后消息计数/顺序、列表与消息源一致、前后端会话切换无串态。
4. **独立诊断命令而非隐式修复**
   - 复用 `SessionKernelMaintenance` 增加只读 `diff`/`repro` 级别命令（或扩展 `verify` 输出），默认不写盘、不改 policy、不清缓存；
   - 输出 JSON + 可读 HTML 报告（参考论文 §3.2.2 的交互报告），报告里给出首个分歧回合/事件 seq、分歧字段和最小事件窗口。

**验收**：对每个现有会话缺陷（如 #2895/#2915/#2916/#2917/#2918/#2919）都能给出一个只读对比用例，在修复前失败、修复后通过；无写入副作用；报告不泄露密钥/敏感字段。

---

### P0：建立会话自检 Harness（结构化探针 + 跨轮基线 + Issue 去重）

**对应论文：** §3.1.3 持久化 workflow / durable watch + §5.2.2 假阳性疲劳 + §5.1.3 持续纪律；对应 §1 自检复盘。

1. **结构化只读自检入口**
   - 复用现有 diagnostics / `SessionKernelMaintenance` / `runtime-health` 能力，输出固定 JSON schema（`runId`、`repoCommit`、`daemonBuildCommit`、`window`、`probes[]`、`findings[]`），而不是每轮临时写 `scan_*.py` 扫整份 `app.log`；
   - 探针优先走 API/结构化数据：`runtime-health.json`（RSS/heap/external/heapSpaces）、monitoring/pressure 指标、`GET /v1/sessions?lite=true`、分页/审批/续跑遥测、`getSessionObservationMeta`、组件内存 attribution；
   - 日志扫描只作为兜底，必须限定时间窗/文件/条数/输出大小，禁止递归全盘扫描 `~/.pyapp`（自检曾因递归扫描触发 99–121s 超时）。
2. **跨轮基线 + 去重台账**
   - 每次自检保存基线读数（指标名 → 数值/阈值/时间/commit），下一轮对比输出 `new / still_open / fixed / regressed / stale`；
   - 每个 finding 带稳定 `fingerprint`（如 `session.approval.stale_marker:messageId=...`）与 `issueId`；已登记且未回归的问题不重复创建 Issue，只在证据变化/回归时更新；
   - 输出必须区分「修复前窗口」与「修复后窗口」：以 `buildCommit` 和修复提交时间为边界，只有修复后窗口仍命中才报告仍存在；避免像 01-01 自检那样把修复前的 8 次日志和修复后混在同一结论里。
3. **自检自身的负载与卫生约束**
   - 给自检规定默认排除目录（`node_modules`、`backups`、`.trash`、`sessions`、`temp`、日志旋转文件）与搜索预算；优先按 sessionId/模块精确查询；
   - 自检脚本、扫描产物写入受管 temp/session 叶子目录并可回收；不污染仓库与用户会话数据；
   - 将 `session_my4y4ezt932923542e` 脱敏后作为 **tool-dense golden specimen**（含多轮工具、压缩、审批续跑、长事件日志），纳入自检与性能回归。

**验收**：同一份代码连续运行两次自检，第二轮对已修项输出 `fixed` 且不重复创建 Issue；对故意回退的修复能输出 `regressed`；单次自检在限定时长/输出预算内完成且不触发工具超时。

---

### P1：补齐会话生命周期与内存可观测性（自检实测缺陷）

**对应论文：** §3.2.2 先摘要后展开 + §5.3.4 显式契约；对应自检暴露的 #2918/#2919。

1. **内存归因与预算（#2919）**
   - 为会话相关可缓存组件注册生产 `registerMemoryAttributionProvider`（`KernelSessionRuntime` 投影/事件缓存、`EventLogStorage`、`SessionMessagesRead`、持久化投影缓存、`sessionEventLogCache`、前端会话/消息 store），至少上报 entries/bytes/top sessions；
   - 依据自检标本（长工具轮 `old_space` 约 1.8GB、GC 后仍 1.88GB）设字节上限与压力收缩动作，并在 `memory:pressure` 动作日志中记录收缩前后分项；
   - 回归：长工具会话 GC 后 RSS/heap 回落接近基线，不再出现 2.45GB 峰值。
2. **审批陈旧标记幂等清理（#2918）**
   - 无 pending 审批时清理 `awaiting_approval` 收尾标记必须**持久化一次**或按 fingerprint 幂等缓存，不能每次读取改副本并重复写 info 日志；
   - 回归：连续多次 GET messages/重启后，持久化 `messages.jsonl` 不再含陈旧标记，日志只记录一次实际变更。
3. **工具密集长会话正确性**
   - 将 `pure-tool-fallback` 分页、超时中性分类（#2885）、审批续跑（#2823 系列）与压缩/上下文摘要纳入 golden specimen 差分测试；
   - 大事件日志（16.5MB/23,588 事件）作为压缩、分页、搜索、事件缓存预算与恢复工具的固定压力标本（脱敏）。

---

### P1：混合验证——合法合成会话 + 生产轨迹回放

**对应论文：** §3.1.1 模板引导合成 + §3.1.2 真实生产 trace + §5.1.2 合成广度与生产深度互补。

#### 1) 类型安全的会话事件/操作生成器（合成广度）

- 建设一个**事件语法与操作模板生成器**，遵循会话不变量而不是随意拼字段；
- 生成器必须覆盖合法边界：空会话、单回合、多回合、工具调用成功/失败/中断、审批挂起/续跑、压缩/回退、标题改名、归档/分区、临时会话、project/workspace 作用域、fork 血缘、删除/回收站恢复；
- 事件前置约束建议做成显式校验（类似论文语义 litmus）：seq 连续、turn 开始/结束配对、tool_call 与 tool_result 配对、schemaVersion、事件类型与 payload 必填字段、sessionId 一致；
- 生成器输出**最小可复现 fixture**（可直接落到 `app/tests/session/` 的 hermetic 用例），而不是只留随机种子日志。

**建议落点**：`app/tests/session/` 下新增 property/fixture 测试或独立 fuzz helper；优先复用 `packages/service/src/session/kernel/SessionShadowScanner.ts`、`SessionRecovery.ts`、`SessionMessageProjectionOverlay.ts` 的解析/派生函数。

#### 2) 生产轨迹回放（真实深度）

- 复用现有 `SessionKernelMaintenance` 的 `shadow` / `soak` / `verify` 思路：
  - 对真实 `session-kernel` 事件日志做脱敏抽样的**只读回放**，对比冷派生、快照命中、legacy 导出与目录/统计摘要；
  - 将 `SessionStability` 场景中的长会话、工具密集会话、多压缩会话、多 fork 会话列为固定标本（golden specimen），纳入定期维护；
- **把用户操作当成自然 fuzzer**：删除/恢复、fork/回滚、压缩、导入、导出、恢复修复等操作天然探索边界配置；每次操作后记录轻量 verifier 结果（成功/失败/省略原因），而不是只在迁移时对比一次；
- **性能与正确性双用**：论文 §5.1.1 的关键是「性能调优与正确性验证同一套流量」。Liri 可把分页/冷热缓存/legacy-kernel 双轨作为变体，对同一会话跑同一读取请求，比较两侧 canonical digest；这样既验证分页/缓存优化，也捕获语义漂移。

---

### P1：分层隔离——会话级前缀二分 + 回合级微 diff

**对应论文：** §3.2.1 macro graph bisection + §3.2.2 micro fusion inspection。

建议做一个只读排障路径（CLI/维护命令/测试工具均可）：

1. **宏观层：按回合/事件前缀二分**
   - 把会话事件按 `turn/start ... turn/end`、压缩区间、fork 边界切成段；
   - 对每段逐步应用并调用冷派生，比较 canonical digest；
   - 二分定位到**首个分歧回合/事件 seq**（例如压缩后第 N 条消息内容变化、恢复后消息数从 37 变 0）；
   - 对多分支/多会话场景（同一 session 多次删除恢复、多个 fork 子会话）去重后确定性执行，结果可重复（对应论文去重 + 确定性分片）。
2. **微观层：首个分歧回合内字段级检查**
   - 只展开该回合的 message 列表、blocks（tool_call 参数/状态/结果）、thinking/text/content、计数与投影 overlay；
   - 输出「首个分歧点 + 前后值摘要」，不整段 dump 大会话；必要时再允许按 `--window` 展开原始事件；
   - **只读防 Heisenbug**：不要为了诊断调用会写快照/清缓存/写 overlay 的 API；必须走只读 port / 临时副本或在明确隔离的 sandbox 目录里做，并在报告里标注读取源（memory/snapshot/events/legacy）。
   - 摘要先行：每回合输出紧凑摘要（事件数、消息数、首末 seq、digest、关键字段），仅在首个分歧窗口展开完整 payload（对应论文 16-byte 统计摘要 + 窄窗口完整 dump）。

---

### P1：误报治理与语义预检（否则工具会被开发者忽略）

**对应论文：** §5.2.2 假阳性疲劳 + §3.2.1 reverse constraint propagation / output region restriction。

会话差分工具最容易产生的误报来源及处置：

| 误报源 | 处置建议 |
|---|---|
| 事件/消息的合法覆盖（删除墓碑、编辑覆盖、compaction 摘要、rollback 前缀标记） | 对比前显式应用 `SessionProjectionOverlay` / compactionRanges / revert boundary，并把 overlay 变化视为预期差异 |
| 时间戳、随机 ID、sessionId 重写、生成文本差异 | canonicalize 或在用例生成器层固定种子/时钟；报告里区分「事实源字段」与「展示字段」 |
| kernel/legacy 正常语义差异（例如 legacy 索引滞后、FTS 分片） | 只对比事实源派生部分；索引类结果用「是否覆盖/是否陈旧」的语义断言，不直接做字符串全等 |
| 未初始化/半写状态（写入中、快照写到一半、临时 `.tmp`） | 差分只跑已完成 persisted 状态；并发测试用明确 barrier/测试钩子，不把半写当 bug |
| 坏数据/旧版本格式兼容 | 先过 preflight/格式解析校验，给出 `unsupported/corrupt` 原因，避免报成内容分歧 |

**原则**：每出现一次误报，都要像修 bug 一样修生成器/规范化器/断言，并保留误报样例作为回归；不要通过静音整个类别来降低噪音。

---

### P2：把正确性检查与性能/体验优化合一

**对应论文：** §5.1.3 持续纪律 + §5.1.2 真实负载深度；同时回应上一轮会话系统排查中的具体问题。

建议以「差分变体」约束下列优化，避免优化引入静默退化：

1. **前端分页统一（#2916）**：把删除当前会话/404 回退/并发回退三处 `loadConversation` 统一到分页 helper；验收不仅看请求带 `limit`，还要对比分页首屏 + `loadOlder` 合并后的 canonical digest 与冷加载全量一致（预期字段规范化后），并验证分页结果不误写完整缓存。
2. **内核-only 回收站可见/可恢复（#2917）**：扩展回收站列表与恢复门控；验收用「删除→list→restore→冷派生 digest」往返对比，确保 legacy-only 仍兼容。
3. **修剪接线与内核一致（#2915）**：补生产 pruner 装配，并让 prune 走统一清理管线；验收验证内核会话 prune 后不再出现在 list/search，且不留下策略/快照悬挂。
4. **列表/观测读取性能**：
   - `GET /v1/sessions?paginated=1` 当前 [sessionCoreHandlers.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/infrastructure/http/handlers/sessionCoreHandlers.ts) 仍先全量加载再切片；可把分页/作用域/归档过滤下推，并评估侧栏使用 `lite` + revision/ETag 增量刷新；
   - [sessionEventLogCache.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/infrastructure/http/handlers/sessionEventLogCache.ts) 与 [SessionLogProjectionCache.ts](file:///e:/PY/Documents/CODES/PY_APP/packages/service/src/session/kernel/SessionLogProjectionCache.ts) 为完整事件数组增加字节预算（与 `KernelSessionRuntime` 的 48MB 预算同口径），避免 32 个大会话叠加内存；
   - 前端消息搜索（[ChatMessageList.tsx](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/ChatArea/ChatMessageList.tsx) 的 `matchedIds`）加 debounce/预计算搜索文本；
   - 所有这些变体都用同一组 canonical fixture 做「优化前后语义一致」对比，防止用性能优化之名改变结果。

---

### P2：Agent 工作流与评审守门（迁移论文 §3.1.3 / §5.3）

Liri 已有「修复后补回归 + Issue 证据 + 独立审查」的习惯，可进一步固化为会话领域模板：

- **修复包四件套**：最小失败 fixture（修复前失败）+ 原子补丁（限制改动面）+ 根因说明（指出破坏哪条 `INV-EC-*` / 哪条数据不变量）+ 验收读数（测试/差分报告）；
- **优先静默错误**：像论文 §5.3.1 刻意避开「响亮崩溃」转向静默数值错误一样，会话排查优先投入「不报错但结果错/丢/退化」的路径（回收站恢复、缓存陈旧、双轨合并、分页遗漏、投影覆盖），而不是只追显眼 500；
- **对抗式复核**：对高风险会话改动（删除/恢复/迁移/fork/压缩/缓存失效）要求独立复核常见边界：空会话、单条首消息、只有工具结果无 assistant、只有内核无旧链、重复删除/恢复、同名不同 worktree、临时会话、跨租户/owner、超长事件日志；
- **禁止以「测试通过」替代语义验证**：像论文「fix root causes, never disable tests」一样，任何跳过/删除既有回归或放宽断言都必须写明理由并单独评审。

---

## 5. 建议落地阶段与交付物

| 阶段 | 交付物 | 验收标准 |
|---|---|---|
| 阶段 A（P0） | Canonical digest 工具（只读）+ 首个差分报告格式 + 挂接 2-3 条现有 `INV-EC-*` 测试 | 对 #2895/#2917 等用例可复现失败；只读无副作用；报告含首个分歧 seq/字段 |
| 阶段 B（P1） | 合法会话事件/操作生成器 + 最小 fixture 生成 + `SessionKernelMaintenance` shadow/verify 扩展 | 随机种子可重放；生成用例 100% 通过前置语义校验；至少覆盖 turn/tool/approval/compaction/trash/fork 模板 |
| 阶段 C（P1） | ✅ 已落地 | `SessionEventSegmentation`（turn/compaction/fork 分段 + 前缀二分）；`SessionKernelHealth`/`replay` 只读诊断；`INV-SESSION-DIAG-001`/`INV-SESSION-CANON-001`（旧 legacy diff/bisect 命令已随旧链清理移除） |
| 阶段 D（P1） | 自检 Harness（结构化探针 + 基线 + Issue 去重/复验）+ 长工具会话 golden specimen | 重复运行不重复造 Issue；修复窗口切分正确；自检自身不触发超时/大内存 |
| 阶段 E（P1/P2） | 会话内存 attribution/budget（#2919）、审批旧标记幂等清理（#2918）、前端分页统一(#2916)、内核-only 回收站(#2917)、prune 接线(#2915) | 对应 Issue 关闭；优化前后 canonical digest 一致；长期会话内存回落基线；相关单测/类型检查通过 |

> 说明：阶段划分按依赖关系排列，不给工期估算；每阶段应独立可交付、可回滚，遵循项目「外科手术式修改」与「测试先行」规则。

---

## 6. 风险与边界

- **不要把差分工具做成新的「双轨事实源」**：它只做只读验证/报告，不写回事件、投影或前端缓存；修复仍走正常 API/迁移流程。
- **不要把目标定成「所有字段全等」**：会话系统存在合法的非确定性字段（时间戳、运行时状态、压缩摘要文本、overlay）；必须先规范化，否则误报会摧毁工具可信度。
- **注意隐私与日志体积**：真实 trace 回放要脱敏，报告只保留摘要与首个分歧窗口，避免把整段用户消息写入日志/Issue。
- **复用优先**：现有 `SessionShadowScanner` / `SessionShadowCompare` / `SessionKernelMaintenance` / `INV-EC-*` 已覆盖部分能力，扩展而非另建体系。
- **自检窗口必须按修复时间切分**：日志窗口横跨修复前后时，只能把修复提交之后的证据算作「仍未修复」；否则会制造假阳性并重复报告已关闭问题。
- **配置/环境问题不要伪装成代码缺陷**：凭证 401、密钥未配置、外部服务未启动应进入配置降级与提示通道（如 #2890），不要把整个自检预算耗在重复抓 401 日志上；重启触发源等未知项单独列为待验证缺口，不写成结论。

---

## 7. 参考

- 论文：*XLA from the Trenches: Correctness on TPU Workloads at Scale*，Google，arXiv:2611.00624v1（2026-10-31），§3.1 Hybrid Compiler Fuzzing、§3.2 Hierarchical Isolation、§5 Experiences and Lessons Learned。
- 仓库内相关实现：`packages/service/src/session/kernel/SessionShadowScanner.ts`、`SessionShadowCompare.ts`、`SessionKernelMaintenance.ts`、`SessionRecovery.ts`、`SessionFactSource.ts`（原 `SessionCanaryGate.ts` 等双轨模块已随 v0.5.0 退役删除）、`app/src/chat/manager/kernelRuntimeProvider.ts`、`app/src/entrypoints/sessionStartupMigration.ts`、`packages/service/src/session/gateway/sessionRemovalOps.ts`、`client/src/stores/root-store/sessionSlice.ts`。
- 相关规则与不变量：`.trae/rules/execution-contract.md`、`.trae/architecture/invariant-registry.json`、`.trae/rules/coding-standards.md`。
- 自检实测会话：`session_my4y4ezt932923542e`（37 turn / 35 user message / 2,260 tool_call / 23,588 events / `events.jsonl` 16.5MB / `messages.jsonl` 957KB / 多轮压缩与审批续跑）；日志 `C:\Users\csdnc\.pyapp\data\logs\app.log`、`runtime-health.json`；相关磁盘证据 `session_mycfjzgx8a1c881769`（审批旧标记残留）。
- 本轮排查/自检 Issue：#2915、#2916、#2917、#2918、#2919；自检相关历史修复：#2790–#2792、#2813/#2814、#2823、#2882/#2883、#2885–#2891、#2904/#2905；已有增强登记：#2906–#2914。

---

## 8. 落地状态（2027-01-01）

| 阶段 | 状态 | 主要交付 / 证据 |
|---|---|---|
| 阶段 A（P0） | ✅ 已落地 | `SessionCanonicalDigest`（canonical digest/diff/HTML 报告/脱敏）；`SessionCanonicalBaseline`；canonical diff/HTML 报告保留为库函数（旧 `session-kernel-maintenance` 的 `diff` CLI 已随后续旧链清理移除）；`INV-SESSION-CANON-001` |
| 阶段 B（P1） | ✅ 已落地 | `SessionEventGenerator`（合法事件/操作生成器，覆盖 turn/tool/approval/compaction/fork/section/project_scope/temporary/archive，含 schemaVersion/seq/sessionId/payload 校验）；hermetic fixture；`kernelLegacyEventsBatch`/granular 测试 |
| 阶段 C（P1） | ✅ 已落地 | `SessionEventSegmentation`（turn/compaction/fork 分段 + 前缀二分）；`SessionKernelHealth`/`replay` 只读诊断；`INV-SESSION-DIAG-001`/`INV-SESSION-CANON-001`（旧 legacy diff/bisect 命令已随旧链清理移除） |
| 阶段 D（P1） | ✅ 已落地 | `SessionSelfCheckHarness`（结构化探针：runtime-health/pressure/sessions.lite/health.report/log 扫描；finding 去重 + 修复时间窗口 + baseline 台账）；`session-self-check` CLI；扩展 golden specimens（120 轮长会话/工具密集/多压缩/多 fork）；真实 `session_my4y...` 只读 replay 验收（26419 events，issues=0，snapshot identity匹配） |
| 阶段 E（P1/P2） | ✅ 已落地 | #2915 prune 统一清理 + list/search 不可见断言；#2916 前端搜索索引/`useDeferredValue`/分页 canonical 一致性验收；#2917 回收站 list/restore/canonical digest 往返断言；#2918 审批旧标记幂等；#2919 缓存预算/内存归因/压力收缩 + 前端 store 内存上报 `/v1/client-memory/report` → health.report；`INV-SESSION-MEM-001` |
| Phase P1 误报治理 | ✅ 已落地 | 时间戳/UI-only/eventSeq 规范化、overlay 投影回归、preflight `ok/status/badLines/reason`、`sessionFalsePositiveGovernance`/`sessionGoldenSpecimensExtended`/`sessionNaturalFuzzerLedger`（含 fork） |
| Phase P2 工作流模板 | ✅ 已落地 | `.trae/templates/session-fix-pack-template.md`（四件套 + 对抗复核清单） |
| Phase P2 会话列表性能 | ✅ 已落地 | `lite`/完整列表 ETag/`X-Session-Revision`/304；`paginated=1` 仅对页内条目计算 `hasUnread`；`lite=true&paginated=1` 与完整 `paginated=1` 的作用域/归档/分区/排序/分页已收口到 `SessionGateway.listLiteSessionsPage` / `listSessionsPage`（`queryLiteSessions` / `querySessions`）；内核 lite 列表新增持久化轻量 metadata 索引 `lite-sessions.v1.json`（按 `generation:lastSeq` 失效、单会话损坏跳过、删除清理），重启后命中索引避免逐会话事件回放；仍保留完整投影重建回退 |
| v0.5.0 双轨退休 | ✅ 已落地 | kernel-only 运行时 + 启动期单向迁移（备份/孤儿跳过/迁移后移除旧目录）；删除 canary policy/router/promotion/rollback/gate/preflight/cleanup/reverse-export/死 legacy fallback 模块与 CLI；测试夹具清理；`INV-SESSION-KERNEL-ONLY-001`；#2920/#2921/#2922/#2923 均关闭；CHANGELOG v0.5.0 条目 |

> 后续清理进展：#2932 的旧链清理已完成——移除 `SessionMessagesRead` legacy 读取、`SessionGateway` 旧存储/回收站/fork/FTS/transcript/metadata 旧链、`EventLogStorage` 与旧存储修复链、旧 `SessionStore`/`SessionManager`/`SessionStorage` 适配器、`FileSystemUnifiedStorage`/`MemoryUnifiedStorage`/`StorageFactory`/`ScopedStorageRegistry`、旧迁移/影子诊断模块与旧脚本，以及本地旧会话数据与备份；生产路径以 kernel 事件 + sidecar 为唯一事实源，相关旧测试已退休/迁移。
