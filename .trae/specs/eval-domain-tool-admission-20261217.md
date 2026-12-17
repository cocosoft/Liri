# 评测领域工具「放行口」设计方案（X2.1 阻塞项，待评审）

> 状态：🟢 **已落地**（2026-12-18 更新：验收 1–35 已实施并推送，提交至 `fa9e0f129`；实现见 `evalDomainAllowlist.ts` / `domainToolServer.ts` / `domainState.ts` / `tau-bench.ts` / `runner.ts` / `cli.ts`）
> 上游：[`agent-benchmark-interop-20261216.md`](./agent-benchmark-interop-20261216.md) §11.2 第 1 条
> 目标：让 `EvalTask.domainTools` 真正进入沙箱 daemon 的**模型可见工具表**，从而让 `tau-bench-state-hash`（官方语义：看环境终态）可用，而不是只能退到 `…-replayed`。
> 前提：本方案只解决「工具**可被 Agent 调用**」；官方数据与真实模型验收仍是独立事项。

---

## 1. 问题（一句话）

评测沙箱里的 MCP 工具**风险级为 `undeclared` ⇒ 每次调用都要人工审批**，而评测会话**没有审批人** ⇒ 领域工具（尤其写工具）在评测里不可用。

## 2. 已核实的链路与证据

| # | 事实 | 证据 |
|:--:|---|---|
| 1 | 沙箱可用的工具注入通道是 MCP：daemon 启动时读 `$LIRI_HOME/mcp.json` | `EnhancedMCPConfigManager.ts:118-123`（全局）、`:128-133`（user）、`:138-143`（project） |
| 2 | MCP 模块在**启动期**初始化（CRITICAL），并有 **3 秒**超时保护 | `ModuleDefinitions.ts:504-546`（`mcp` 模块 `onReady` + `Promise.race(…, 3000)`） |
| 3 | 连上的 MCP server 的工具被注册进工具表，名称为 `<server>__<tool>` | `MCPToolBridge.ts:113-147`、`McpToolWrapper.ts:50` |
| 4 | MCP 工具的**风险级只认服务端声明**：未声明 `annotations.readOnlyHint === true` ⇒ `'undeclared'` | `McpToolWrapper.ts:88-97` |
| 5 | `undeclared` 在权限层落到 **ask**（进 Inbox） | `PermissionChecker.ts:530-547`（READ/DISCUSS ⇒ allow；UNDECLARED / WRITE_LOCAL / EXTERNAL / SHELL ⇒ ask） |
| 6 | 无人值守模式**也不放行** `undeclared` | `PermissionChecker.ts:476-505`（`UNDECLARED` 与 `EXTERNAL` 一律 `_submitToInbox`） |
| 7 | 会话级 `auto-local` 只放行 **WRITE_LOCAL + 至少一个路径参数且全部在工作区内** | `PermissionChecker.ts:550-571`（`_resolveSessionAutoLocal` 的五条放行条件） |
| 8 | `auto-local` 总闸默认**开启**，本地桌面会话**缺省 auto-local** | `featureFlags.ts:548`（`SESSION_AUTO_LOCAL: true`）、`sessionAccessors.ts:71-92` |
| 9 | 沙箱子进程 env 是**固定列表**（仅 `LIRI_HOME` / `LIRI_DATA_DIR` / `LIRI_PROJECT_DIR` / `PORT` / 屏弊清单） | `sandbox.ts` 的 `spawn(..., { env: {...} })` 段（无自由透传口） |
| 10 | 工具表还有**每轮可见性裁剪**（"装了什么" ≠ "这轮能看见什么"） | `tools-handlers.ts:60-70`（`GET /v1/tools` vs `GET /v1/tools/visibility`） |

**结论**：即使把 MCP 工具注册成功（1–3 可行），第 4–7 条决定了写工具必然停在 ask；第 10 条说明"注册上"也未必"看得见"——两者都要在验收里显式证明。

## 3. 候选方案

### A. 进程级评测白名单总闸（推荐）

在 daemon 启动时读一个**只有评测沙箱才会设置**的 env（如 `LIRI_EVAL_DOMAIN_TOOLS`，值为工具名 JSON 数组）；
权限层在默认 ask **之前**加一条判定：命中白名单 ⇒ allow，并写审计事件（如 `approval:eval-allow`，含 sessionId / toolName / 依据）。

- **放行面最小**：只放**名单里那几个工具名**，其余一切照旧（读工具本来已放行，shell/external 不受影响）。
- **普通用户不可开启**：判定条件是**进程 env**，不是会话元数据 ⇒ 正常使用（未设 env）零行为，第 9 条也不需要新开透传口以外的改动。
- **可审计、可回滚**：不设 env ⇒ 分支不存在；回滚即移除 env。
- **代价**：新增一个"allow 判定点"，属安全相关代码，必须 fail-closed（白名单 JSON 解析失败 ⇒ **不放行** + error 日志）并纳入 `lint:permission-single-source` 的既有约束。

### B. 复用会话 `auto-local`（不新增放行点）

把领域工具做成 `riskClass: 'write'` 且**入参带工作区路径**的工具，让第 7 条的既有条件自然成立。

- **优点**：完全复用现有安全语义，权限层零改动。
- **代价**：工具签名被迫携带一个"状态文件路径"参数（官方 τ-bench 的工具签名里没有这种东西）⇒ 口径失真，且模型要/maintain 这个无关参数；工具面必须从 MCP 换成**进程内工具**（MCP 包装器无法声明 `riskClass: 'write'`，见第 4 条）。
- 结论：**不作为主路径**，只记录。

### C. 评测 runner 自动批 Inbox（不改权限层）

runner 监听 `awaiting_approval` 终态，调 `POST /v1/inbox/approve-all`（`inbox-handlers.ts:276-300`）继续。

- **优点**：不动权限层，最快见效。
- **代价**：每次工具调用多一次往返；"自动批准"本身弱化审批语义；模型可故意触发刷批准；多轮任务下时序脆弱。
- 结论：**仅可作为过渡兜底**，不写进主路径。

### D. 进程内工具注册面（替代 MCP 通道）

新增一个 env-gated 的注册点（仅评测沙箱设置时注册 `eval_domain__*` 工具），工具实现直接在进程内改工作区状态文件。

- **优点**：不依赖 MCP 起停/3 秒超时/协议兼容；可显式声明 `riskClass`。
- **代价**：产品层新增工具代码面与治理登记（`lint:tool-governance` / `lint:tool-risk` 等），且**仍需 A 或 B 才能放行**（声明 `write` 后依旧 ask）。
- 结论：**若 MCP 通道在评测里被证明不稳定**（超时/连接抖动），再作为后续项；否则优先 A + MCP。

## 4. 推荐

**A（放行口）+ 现有 MCP 通道**，理由：放行面最小、默认零行为、审计可查、回滚成本最低；且不需要改写领域工具签名（保住与官方工具形态的可比性）。

放行口的**判定位置与形状**（供评审，非实现细节承诺）：

1. 判定点必须在 `PermissionChecker` 的默认 ask **之前**、在 deny / 显式 ask / 用户白名单规则**之后** —— 只把"默认 ask"变 allow，绝不越过任何人工拦截（与 `_resolveSessionAutoLocal` 同范式）。
2. 命中条件：`env` 存在 ∧ 工具名 ∈ 名单 ∧ 工具属于评测注入的 server（名称前缀校验）。
3. 每次放行写**不可关闭**的审计事件；名单为空 / 非法 ⇒ 不放行。
4. 不改变风险级派生（`undeclared` 仍是 `undeclared`），只改变"默认档处理"。

## 5. 验收标准（动手后必须全绿）

| # | 用例 | 期望 |
|:--:|---|---|
| 1 | 未设 env（普通 daemon） | 全部行为**逐字不变**：MCP 写工具仍 ask |
| 2 | 设 env，工具名命中 | allow，且落审计事件（含 sessionId / toolName） |
| 3 | 设 env，工具名**不**命中 | 仍 ask（白名单只放它列出的） |
| 4 | env 值非法 JSON | 不放行 + error 日志（fail-closed） |
| 5 | shell / external / 工作区外写 | 与今天一致，不被本放行口波及 |
| 6 | 沙箱真机：`GET /v1/tools` 含 `<server>__<tool>` | 证明"注册成功" |
| 7 | 沙箱真机：`GET /v1/tools/visibility` 含该工具 | 证明"模型这轮看得见"（第 10 条裁剪面） |
| 8 | 状态文件越界 | 工具拒绝写（路径必须固定在 `<workspace>/.eval/` 内） |
| 9 | 保留键注入（2026-12-17 增） | `__proto__` / `constructor` / `prototype` 作主键入参 ⇒ `isError` 拒绝，状态与对象原型均不被污染；读工具只认自有属性（不命中原型链） |
| 10 | 只读零副作用 + stdout 纯净（2026-12-17 增） | 读工具不改写也不创建状态文件（字节与哈希前后一致）；MCP server 的 stdout **只有 JSON-RPC 2.0 行**（脏输入回 `-32700` / `-32600`，处理异常回 `-32603`，诊断只走 stderr） |
| 11 | 多轮状态累积 + 读回一致（2026-12-17 增） | 同一 stdio server 上连续「写 → 读回 → 再写」：每次读工具都看到最新状态、前一轮写入不丢失；终态哈希 = 把所有写操作合并重放到初始状态的结果 |
| 12 | 多沙箱隔离（2026-12-17 增） | 两个各自 `stateFile` 的 server 实例：A 的写入只在 A 的状态文件落盘（B 的状态文件不出现）；B 读不到 A 的记录；两份状态哈希各算各的、互不影响 |
| 13 | 坏状态文件 fail-closed（2026-12-17 增） | 状态文件为非法 JSON 时，读工具与写工具都回 `isError`（含「状态文件不可读」）；server 不被打成掉线（`ping` 仍响应）；坏文件原样保留（不覆盖现场） |
| 14 | 失败写入零副作用（2026-12-17 增） | 被拒的调用（未声明工具 / 缺主键 / 非对象入参）**不改变状态文件字节**；被拒之后合法写入仍照常生效，终态 == 仅该合法操作的重放 |
| 15 | tools/list 最小暴露 + schema 透传（2026-12-17 增） | `tools/list` 只返回 `name` / `description` / `inputSchema`（不泄露 `effect` / `mode` 等内部字段）；`inputSchema` 与任务定义 `parameters` 逐字一致；缺 `parameters` ⇒ 空对象 schema、缺 `description` ⇒ 不出该字段 |
| 16 | 写工具缺 effect fail-closed（2026-12-17 增） | 写工具未声明 `effect` 时：`tools/call` 回 `isError`（含「未声明 effect」），且**不创建/不修改**状态文件（尚未有文件 ⇒ 不创建；已有 ⇒ 字节不变） |
| 17 | spec 启动 fail-closed（2026-12-17 增） | spec 文件不存在 / 非法 JSON / 缺 `tools` 数组 / `tools` 项缺 `name` 或非对象 ⇒ `loadDomainToolSpec` 抛错；真子进程 stdio 上 spec 缺失 ⇒ server **不启动**（非 0 退出）、stdout 无任何 JSON-RPC 帧、不创建状态文件 |
| 18 | CLI 同名工具冲突 fail-closed（2026-12-17 增） | `collectEvalDomainTools(tasks)`：同名同义去重（保留首次出现顺序）、同名异义抛错（不启动，不静默选一个）、无 `domainTools` 返回空表 |
| 19 | stateCheck 单一判据点（2026-12-17 增） | 带 `stateCheck` 的任务：`runner.ts#runAssert` 只调 `stateCheck`（传 `stateFile = <workspace>/.eval/domain-state.json`），不调 `assert`、超时不回落；无 `stateCheck` 照旧调 `assert` |
| 20 | tau-bench state-file 生命周期（2026-12-17 增） | `stateMode: 'state-file'`：`setup` 把（非空）`initialState` 落盘到 `<workspace>/.eval/domain-state.json`（规范化 JSON + LF）；setup 未跑（文件不存在）⇒ 断言失败且判分**只读不建文件**；`replayed` 口径不提供 `setup`（不落盘） |
| 21 | state-file 缺 domainTools fail-closed（2026-12-17 增） | `createTauBenchAdapter({ stateMode: 'state-file' })` 未给非空 `domainTools`（缺省或 `[]`）⇒ **构造期抛错**（不静默退化为动作匹配）；缺省 `stateMode` 仍可不给 `domainTools`（既有行为不变） |
| 22 | 状态文件缺失 ⇒ 判分边界（2026-12-17 增） | `checkStateFileHash`：状态文件不存在（从未落盘）时按空状态判——期望终态非空（或带非空 `initialState`）⇒ `pass:false`（含「终态哈希不一致」，不抛错）；期望为空且缺省初始态 ⇒ 空态即通过；判分**只读不建文件** |
| 23 | 读工具无 collection / 缺 keyField（2026-12-17 增） | 读工具无 `effect` / 无 `collection` ⇒ 返回整份状态文档（全部集合）；缺 `keyField` ⇒ 默认用 `id` 作主键（带主键回单条、缺记录 `record: null`、不带主键回整集合）；只读不落盘 |
| 24 | delete 工具语义边界（2026-12-17 增） | `applyDomainActions`：`kind:'delete'` 只删该主键、不动同集合其他记录；删不存在主键不报错、不臆造记录（重复删幂等）；先删后写同键可重新写回（非软删）；缺 `kind` 默认 `upsert` |
| 25 | applyDomainActions 输入不可变（2026-12-17 增） | `applyDomainActions` 为纯函数：不就地修改 `initialState` 与 `action.arguments`；之后外部改入参不影响已得终态（深拷贝隔离）；同输入重算哈希一致 |
| 26 | 主键类型边界（2026-12-17 增） | `requireKey`：数字主键按字符串规范化（`0` 合法，不被当 falsy；数字写入与字符串删除定位同一记录）；纯空白主键拒绝；`null`/布尔/对象/数组作主键拒绝（不猜、不字符串化） |
| 27 | 两种状态口径名互不冒充（2026-12-17 增） | `stateMode:'state-file'` 只接受 `tau-bench-state-hash`（拒收 `-replayed` 与旧动作匹配名）；`stateMode:'replayed'` 只接受 `tau-bench-state-hash-replayed`（拒收 `tau-bench-state-hash` 与旧动作匹配名）⇒ manifest 声明不符一律抛错 |
| 28 | 写工具回执与落盘一致（2026-12-17 增） | `tools/call` 写工具回执 `{ok:true,state}`：回执 `state` 与落盘后读回的状态哈希一致；落盘字节 = 规范化 JSON + LF，且其 sha256 与 `stateHash` 相同（同源） |
| 29 | stdio 多帧/空行/CRLF 边界（2026-12-17 增） | 单块写入两帧 JSON-RPC（CRLF 行尾 + 中间空行）⇒ 两个请求都得到回复、空行被忽略不产生错误帧、不串帧（stdout 仅两行 JSON-RPC） |
| 30 | MCP 握手/心跳边界（2026-12-17 增） | `initialize` 缺 `params` / 缺 `protocolVersion` / 非字符串 ⇒ 回退默认 `2024-11-05`（字符串版本照常回显）；`ping` ⇒ 空结果 `{}`（无错误、无副作用） |
| 31 | tools/call 缺参边界（2026-12-18 增） | 缺 `params` / 缺 `name` / `name` 非字符串 ⇒ `isError`（未声明工具，不崩）；读工具缺 `arguments` / 非对象 ⇒ 按空对象处理（回整集合）；写工具缺 `arguments` / 非对象 ⇒ 缺主键被拒且不创建状态文件 |
| 32 | readDomainState 形态校验边界（2026-12-18 增） | 顶层 / `collections` / 集合映射 / 每条记录 四层一律拒绝数组与非对象（`typeof [] === 'object'` 陷阱）⇒ 抛「形态非法」；缺 `version` / `version≠1` 同样抛错；合法空集合与带记录集合读回原样 |
| 33 | 同名工具等价判定边界（2026-12-18 增） | `collectEvalDomainTools` 等价比较改按规范化 JSON（键序无关）：仅键序不同 ⇒ 去重（此前 `JSON.stringify` 误判冲突）；值/字段不同 ⇒ 仍抛冲突（不静默合并）；数组顺序仍承载语义 |
| 34 | 判分器 fail-closed 划分（2026-12-18 增） | 参考动作引用未声明工具（题集/工具定义缺陷）⇒ `checkReplayedState` / `checkStateFileHash` **抛错**；模型动作非法 / 空回复 / 状态文件损坏 ⇒ `pass:false`（附原因），不抛错 |
| 35 | replayed 口径模型输出形态边界（2026-12-18 增） | `stateCheck`（replayed）对非 JSON / 空串 / 操作项非对象 / 缺 `name` ⇒ `pass:false`（附原因、不抛错）；单个对象（非数组）按一条动作处理（与数组包一层等价） |

## 6. 分期

1. **P0 第一片（2026-12-17 已落地）**：放行口 —— `evalDomainAllowlist.ts`（三态解析、fail-closed）
   + `PermissionChecker._resolveEvalDomainAllow`（唯一判定点，位于 deny/显式 ask/用户 allow 之后、
   风险默认档与无人值守分支之前）+ 审计 `approval:eval-domain`；
   单测 `app/tests/permission/evalDomainAllowlist.test.ts` 覆盖上表 1–5。
2. **P0 第二片（2026-12-17 已落地：注入链路 + 验收 6）**：
   - `benchmarks/domainToolServer.ts`：领域工具 stdio MCP server（行分隔 JSON-RPC：`initialize` / `ping` /
     `tools/list` / `tools/call`；写工具按 `effect` 改状态文件、读工具返回状态视图、未声明工具 `isError`）；
   - `sandbox.ts`：`createSandbox({ evalDomainTools })` 非空时写隔离 HOME 的 `mcp.json`（server 名
     `evaldomain`、规格文件在沙箱根、状态文件 `<workspace>/.eval/domain-state.json`）并把
     `evaldomain__<tool>` 写进放行名单 env；缺省零行为；
   - `cli.ts`：调用 `domainToolServer.ts#collectEvalDomainTools(tasks)` 取本次运行任务的并集（同名定义冲突 ⇒ 抛错）；
   - 单测 `app/tests/evals/domainToolServer.test.ts`（5 例，含真子进程 stdio）；
   - **沙箱真机冒烟（验收 6 通过）**：带 `evalDomainTools` 启动真实沙箱，`GET /v1/tools` 出现
     `evaldomain__update_order` / `evaldomain__get_order`（第 1–2 次轮询内注册完成）。
   - **验收 7（已解，2026-12-17）**：加评测可见性门（`isOutsideDefaultDisclosure` 对名单放行）后，
     `selectToolsForTurn`（模型真实选面路径）返回集含 `evaldomain__update_order`（单测锁定）；
     原口径的 `/v1/tools/visibility` 报表不枚举动态 MCP 名（其 nameDomain 限制，见 §7.3 与台账附六补注）。
   - **验收 8（状态文件越界，2026-12-17 已测）**：状态文件路径由 server 的 env 固定（模型入参里的
     `path`/`state_file`/`stateFile`/`file` 只作记录数据，不被解释为路径）——`domainToolServer.test.ts`
     用 `liri-x21-escape-probe.json`（工作区父目录）与 `escape-probe.json`（工作区内非 `.eval`）
     两个探针证实：只有固定的 `<workspace>/.eval/domain-state.json` 落盘，探针文件都不存在。
   - **验收 9（保留键注入，2026-12-17 新增并已测）**：主键值来自模型入参（不可信）⇒
     `domainState.ts#requireKey` 拒绝 `__proto__` / `constructor` / `prototype`
     （否则 `collection['__proto__'] = rec` 改的是原型链、哈希里看不到）；`domainToolServer.ts#readToolView`
     只读自有属性（`hasOwnProperty`）⇒ 读工具不会命中原型链。单测：`domainState.test.ts`（upsert 与
     delete 两条路径均拒绝）+ `domainToolServer.test.ts`（`isError` 且读工具返回 `record: null`）。
   - **验收 10（只读零副作用 + stdout 纯净，2026-12-17 新增并已测）**：
     - 读工具（`readToolView` / `callDomainTool` 只读分支）不调用 `writeDomainState`：无状态文件时读工具可用
       但不创建文件；有状态时文件字节与 `stateHash` 前后一致（`domainToolServer.test.ts` 纯函数用例）；
     - `startDomainToolStdioServer`：stdout 只写 JSON-RPC 2.0 帧；非 JSON 行回 `-32700`、非对象 JSON 回 `-32600`、
       处理异常回 `-32603` 且细节写 stderr（真子进程用例：5 个请求 → 5 行全为 JSON-RPC 帧，且只读调用后无状态文件）。
   - **验收 11（多轮状态累积 + 读回一致，2026-12-17 新增并已测）**：同一 stdio server 真子进程上连续
     「读回初始 → 写 #W1 → 读回 #W1 为最新 → 写 #W2 → 读整集合含两条」；
     最终 `stateHash(readDomainState(stateFile))` = `expectedState(TOOLS, 初始状态, [两条写操作])` 的哈希
     （`domainToolServer.test.ts` 用例锁定；产品代码无需改动，行为本就正确）。
   - **验收 12（多沙箱隔离，2026-12-17 新增并已测）**：两个独立 server 实例（各自 `stateFile`）——
     A 写入 `#A1` 后：A 的状态文件存在、B 的状态文件**不存在**、B 读整集合为空；
     B 写入 `#B1` 后：两文件各只含自己的记录，`stateHash` 各自等于单独重放对应写操作的结果
     （`domainToolServer.test.ts` 用例锁定）。
   - **验收 13（坏状态文件 fail-closed，2026-12-17 新增并已测）**：把状态文件写成非法 JSON 后：
     读工具、写工具都回 `isError`（文案含「状态文件不可读」）；`ping` 仍响应（server 没被打成掉线）；
     坏文件字节原样保留（未被覆盖）。纯函数层与真子进程 stdio 各一例
     （`domainToolServer.test.ts` 用例锁定；产品代码无需改动，`callDomainTool` 的 catch 分支本就如此）。
   - **验收 14（失败写入零副作用，2026-12-17 新增并已测）**：连续被拒调用（未声明工具 / 缺主键 /
     非对象入参）后状态文件字节**不变**；之后合法写入仍生效，终态哈希 == 只重放该合法写操作的结果。
     纯函数层与真子进程 stdio 各一例（`domainToolServer.test.ts` 用例锁定；产品代码无需改动）。
   - **验收 15（tools/list 最小暴露 + schema 透传，2026-12-17 新增并已测）**：响应里的工具只含
     `name` / `description` / `inputSchema` 三键（含嵌套/枚举/required/additionalProperties 的
     `parameters` 逐字透传）；缺 `description`/`parameters` 时不补假字段；整份响应不含
     `effect` / `collection` / `keyField` 等内部定义（`domainToolServer.test.ts` 用例锁定）。
   - **验收 16（写工具缺 effect fail-closed，2026-12-17 新增并已测）**：spec 里 `mode: 'write'`
     却不带 `effect` 的工具 ⇒ `tools/call` 回 `isError`（含「未声明 effect」）；无状态文件时不创建、
     已有状态文件时字节不变。纯函数层与真子进程 stdio 各一例（`domainToolServer.test.ts` 锁定）。
   - **验收 17（spec 启动 fail-closed，2026-12-17 新增并已测）**：spec 文件不存在（ENOENT）/ 非法 JSON /
     缺 `tools` 数组（`[]`、`{}`、`{"tools":{}}`）/ `tools` 项缺 `name`（空对象、空串、非对象）⇒
     `loadDomainToolSpec` 抛错（合法 spec 作正向对照仍可加载）；真子进程 stdio 上 spec 缺失 ⇒ 子进程
     非 0 退出、stdout 零 JSON-RPC 帧、诊断只在 stderr、不创建状态文件。纯函数层与真子进程各一例
     （`domainToolServer.test.ts` 锁定；产品代码无需改动，`loadDomainToolSpec` 本就 fail-closed）。
   - **验收 18（CLI 同名工具冲突 fail-closed，2026-12-17 新增并已测）**：把 `collectEvalDomainTools`
     从 `cli.ts` 抽到 `domainToolServer.ts`（纯函数可测，行为不变）：同名同义去重且保留首次出现顺序、
     同名异义抛错（不静默选一个、不启动）、无 `domainTools` 返回空表
     （`domainToolServer.test.ts` 用例锁定）。
   - **验收 19（stateCheck 单一判据点，2026-12-17 新增并已测）**：`runner.ts#runAssert` 导出供单测：
     带 `stateCheck` 的任务只调 `stateCheck`（入参 `stateFile = domainStatePath(workspace)`），`assert`
     零调用、返回值取 `stateCheck`；`stateCheck` 超时 ⇒ 拒绝（不回落 `assert`）；无 `stateCheck` 照旧调
     `assert`（`domainToolServer.test.ts` 用例锁定）。
   - **验收 20（tau-bench state-file 生命周期，2026-12-17 新增并已测）**：`stateMode: 'state-file'` 的
     `setup` 把**非空** `initialState` 落盘到固定状态文件（规范化 JSON + LF）；setup 未跑 ⇒ 断言失败
     且判分只读不建文件；初始态 ≠ 期望终态 ⇒ 失败，改到期望终态 ⇒ 通过；`replayed` 口径
     `task.setup` 为 `undefined`（不落盘）（`benchmarkAdapters.test.ts` 用例锁定）。
   - **验收 21（state-file 缺 domainTools fail-closed，2026-12-17 新增并已测）**：`stateMode: 'state-file'`
     但未给非空 `domainTools`（缺省或 `[]`）⇒ `createTauBenchAdapter` **构造期抛错**（此前会静默退化为
     动作匹配口径）；给了 `domainTools` 照常、缺省 `stateMode` 仍可不给
     （`benchmarkAdapters.test.ts` 用例锁定）。
   - **验收 22（状态文件缺失 ⇒ 判分边界，2026-12-17 新增并已测）**：`checkStateFileHash` 在状态文件
     从未落盘（不存在）时按空状态判：期望非空 / 带非空 `initialState` ⇒ `pass:false`（「终态哈希不一致」，
     不抛错）；期望为空且缺省初始态 ⇒ 空态即通过；三种情形判分都不创建状态文件
     （`domainState.test.ts` 用例锁定）。
   - **验收 23（读工具无 collection / 缺 keyField，2026-12-17 新增并已测）**：读工具无 `effect` /
     无 `collection` ⇒ 返回整份状态文档（全部集合）；缺 `keyField` ⇒ 默认用 `id` 作主键（带主键回单条、
     缺记录 `record: null`、不带主键回整集合）；读工具只读不落盘（`domainToolServer.test.ts` 用例锁定）。
   - **验收 24（delete 工具语义边界，2026-12-17 新增并已测）**：`kind:'delete'` 只删目标主键（同集合
     其他记录不动）；删不存在主键不报错也不臆造记录（重复删幂等）；先删后写同键可重新写回（非软删）；
     缺 `kind` 默认 `upsert`（`domainState.test.ts` 用例锁定）。
   - **验收 25（applyDomainActions 输入不可变，2026-12-17 新增并已测）**：`applyDomainActions` 为纯函数，
     不就地修改 `initialState` 与 `action.arguments`；之后外部修改这些入参不影响已得终态（深拷贝隔离）；
     同输入重算哈希一致（`domainState.test.ts` 用例锁定）。
   - **验收 26（主键类型边界，2026-12-17 新增并已测）**：`requireKey` —— 数字主键按字符串规范化
     （`0` 合法，不被当 falsy；数字写入与字符串删除定位同一记录）；纯空白主键拒绝；`null`/布尔/对象/
     数组作主键拒绝（`domainState.test.ts` 用例锁定）。
   - **验收 27（两种状态口径名互不冒充，2026-12-17 新增并已测）**：`stateMode:'state-file'` 只接受
     `tau-bench-state-hash`（拒收 `-replayed` 与旧动作匹配名）；`stateMode:'replayed'` 只接受
     `tau-bench-state-hash-replayed`（拒收 `tau-bench-state-hash` 与旧动作匹配名）；manifest 声明不符
     一律抛错（`benchmarkAdapters.test.ts` 用例锁定）。
   - **验收 28（写工具回执与落盘一致，2026-12-17 新增并已测）**：`tools/call` 写工具回执
     `{ok:true,state}` —— 回执 `state` 与落盘后读回的状态哈希一致；落盘字节 = 规范化 JSON + LF，
     且其 sha256 与 `stateHash` 相同（同源）（`domainToolServer.test.ts` 用例锁定）。
   - **验收 29（stdio 多帧/空行/CRLF 边界，2026-12-17 新增并已测）**：单块写入两帧 JSON-RPC
     （CRLF 行尾 + 中间空行）⇒ 两个请求都得到回复、空行被忽略不产生错误帧、不串帧
     （`domainToolServer.test.ts` 真子进程用例锁定）。
   - **验收 30（MCP 握手/心跳边界，2026-12-17 新增并已测）**：`initialize` 缺 `params` / 缺
     `protocolVersion` / 非字符串 ⇒ 回退默认 `2024-11-05`（字符串版本照常回显）；`ping` ⇒ 空结果 `{}`
     （无错误、无副作用）（`domainToolServer.test.ts` 用例锁定）。
   - **验收 31（tools/call 缺参边界，2026-12-18 新增并已测）**：缺 `params` / 缺 `name` / `name` 非字符串
     ⇒ `isError`（未声明工具，不崩）；读工具缺 `arguments` / 非对象 ⇒ 按空对象处理（回整集合）；
     写工具缺 `arguments` / 非对象 ⇒ 缺主键被拒（`isError`）且不创建状态文件
     （`domainToolServer.test.ts` 用例锁定）。
   - **验收 32（readDomainState 形态校验边界，2026-12-18 新增并已测）**：`domainState.ts#isDomainState`
     收紧 —— 顶层 / `collections` / 集合映射 / 每条记录 四层一律拒绝数组与非对象（原实现只查
     `typeof === 'object'`，`collections: []` 等会混过校验 ⇒ 发现即修的预存缺陷）；缺 `version` /
     `version≠1` 同样抛「形态非法」；合法空集合与带记录集合读回原样（`domainState.test.ts` 锁定）。
   - **验收 33（同名工具等价判定边界，2026-12-18 新增并已测）**：`collectEvalDomainTools` 的等价比较
     改按规范化 JSON（键序无关）—— 仅键序不同 ⇒ 等价去重（原先 `JSON.stringify` 因键序误判冲突，
     属发现即修）；值/字段不同 ⇒ 仍抛冲突（不静默合并）；数组顺序仍承载语义
     （`domainToolServer.test.ts` 用例锁定）。
   - **验收 34（判分器 fail-closed 划分，2026-12-18 新增并已测）**：参考动作引用未声明工具
     （题集/工具定义缺陷）⇒ `checkReplayedState` / `checkStateFileHash` 抛错（不混成模型失败）；
     模型动作非法 / 空回复 / 状态文件损坏 ⇒ `pass:false`（附原因），不抛错
     （`domainState.test.ts` 用例锁定）。
   - **验收 35（replayed 口径模型输出形态边界，2026-12-18 新增并已测）**：replayed 口径的
     `stateCheck` 对非 JSON / 空串 / 操作项非对象 / 缺 `name` ⇒ `pass:false`（附各自原因、不抛错）；
     单个对象（非数组）按一条动作处理（与数组包一层等价）（`benchmarkAdapters.test.ts` 锁定）。
3. **P1**：官方数据一组 + 真实模型，跑通「多轮 → 领域工具 → 状态检查」⇒ 才能把 §10.1 τ-bench 行的状态列改成"已落地"，并把 `stateMode: 'state-file'` 设为可用默认。
4. **P2**（可选）：若 MCP 通道不稳定，评估方案 D。

## 7. 核实结果（2026-12-17 实测）

1. 评测会话的 `type` 实际取值（决定方案 B 是否"天然可用"，只影响 B 的判断）——未用（已推荐 A）；
2. MCP 初始化 3 秒超时：**够**（真机冒烟第 2 次轮询即已注册，实测 < 2s）；
3. **可见性裁剪 —— 实测会把动态 MCP 工具裁掉（阻塞验收 7）**：
   - `isDynamicToolName`（名字含 `__`）⇒ `getToolCategory` 判为 `'mcp'`（`toolCategories.ts:371-391`）；
   - `chat` / `default` 的任务类别白名单**含** `mcp`（`toolCategories.ts:414-460`）；
   - 但这两类任务还套用**默认披露白名单**：`isOutsideDefaultDisclosure`（`:732-740`）里
     `isInDefaultDisclosure('evaldomain__update_order')` 为 false（白名单 `DEFAULT_DISCLOSURE_TOOLS`
     只列静态工具名，动态 MCP 名不在其中；`getRuntimeToolMeta` 也查不到）⇒ 被裁；
   - `settings.tools` 覆写这条路也不通：`normalizeToolVisibilityOverrides` 会把"未知工具名"丢弃
     （`isKnownToolName` = 编译期常量表 ∪ 运行期登记，动态 MCP 名两者都不在）⇒ 写 `on` 无效；
   - 即：**当前产品里动态 MCP 工具在 chat/default 面不可见**（这是预存行为，已记入本机台账
     `dev_docs/error_repairs/预存错误与待处理问题.md` 附六）。
   - **已拍板并落地（2026-12-17，选 ② 评测可见性门）**：`isOutsideDefaultDisclosure` 在
     `isInDefaultDisclosure` 之后加 `isEvalVisibleTool`（读同一份 `LIRI_EVAL_DOMAIN_TOOLS`，按 env 原值缓存
     解析、fail-closed；未设 env ⇒ 逐字不变）；单测 `app/tests/tools/evalDomainVisibilityGate.test.ts`（4 例，
     含 `selectToolsForTurn` 真实选面路径）。
   - **验收 7 改口径（原口径不可达，非门没生效）**：真机复跑 `GET /v1/tools/visibility?taskType=chat` 仍不含
     `evaldomain__update_order` —— 因为该报表的 `nameDomain` 只枚举 `TOOL_NAME_CONSTANTS` ∪ 运行期登记
     （`toolVisibilityReport.ts:264-269`），**动态 MCP 名本就不在报表域内**（预存行为，记台账附六补注）。
     模型可见性的真实判据改为「`selectToolsForTurn` 返回集含该工具」——已由单测锁定通过。
   - 未采纳的候选：① 让 MCP 工具注册 `registerRuntimeToolMeta`（影响全部 MCP 用户 + 披露预算基线）；
     ③ 评测走 `coding` 面（`metadata.taskType` 目前无法经 HTTP 传入，且要另核严格披露预算）。
4. `POST /v1/sessions` 已有 `approval_mode` 入参（`session-handlers.ts:1413`），评测侧创建会话时是否需要用（与放行口独立，仅在选 B/C 时有意义）——未用。


## 8. 明确不做

- **不**把写工具标成 `annotations.readOnlyHint: true` 来换取放行（放水：豁免并发/审批语义，且与官方工具形态不符）；
- **不**降低默认风险档、**不**给普通用户会话开这个口；
- **不**为单个基准写特判（放行口只认工具名白名单，不认 benchmark id）。

## 9. P1 真机端到端验收记录（2026-12-17，合成 1 题 + 真实模型）

**范围声明**：用的是**合成题目**（自造 1 条 τ-bench 形状记录，manifest 标 `license: synthetic-not-official`）；
按主 spec §11 第 5 条「不下载官方数据」，**未跑官方数据集**，因此不产生、不宣称任何与官方可比的分数。

- **环境**：真实沙箱（`createSandbox({ evalDomainTools })`）+ 真实模型 `deepseek-v4-flash`（本机 DB 配置的 chat 模型）
  + `createTauBenchAdapter({ domainTools, stateMode: 'state-file', initialState, userSimulator: 脚本化(2 轮) })`
  + `runTask(..., { k: 1 })`。
- **题目**：初始状态 `orders['#W1'] = {status:'pending', items:['a']}`；指令「把订单 #W1 的状态改为 cancelled」；
  参考写操作 `update_order({order_id:'#W1', status:'cancelled'})`。
- **结果**：**pass1 = 1，断言通过**（`终态哈希一致（493265ad9764…）`）；
  `toolCalls` 含 `evaldomain__get_order` / `evaldomain__update_order`（真实经 MCP 调用的领域工具）；
  落盘状态 `{"orders":{"#W1":{"order_id":"#W1","status":"cancelled"}}}` = 期望终态（哈希逐字节一致）。
- **中途暴露并已修的两个问题（据实记录）**：
  1. **权限层有两条决策路径**：只改 `PermissionChecker._handleDefaultAsk` 时，真机仍弹审批
     （daemon 的 `default` 权限档走 `modeHandlers.handleDefault` 的「未自证隔离的高危工具 ⇒ ask」分支）。
     ⇒ 抽出唯一判定 `verdictForEvalDomainTool`，两处共用；补 `evalDomainGateWiring.test.ts`（走 `PermissionManager`
     真实链路，见主 spec §11.1）。
  2. **state-file 模式的提示词仍写"只输出 JSON 文本、不要调用工具"**：模型因此不调工具 ⇒ 必判 0。
     ⇒ `buildPrompt` 增 `stateFile` 分支：明确要求**调用可用领域工具**（按环境终态判定）。
- **未做**：官方数据集一组、官方 harness、领域 DB、LLM 标注（`communicate_info` / `nl_assertions`）。
