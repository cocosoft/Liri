# 评测领域工具「放行口」设计方案（X2.1 阻塞项，待评审）

> 状态：🟡 方案（**未实现**，不改产品代码）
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

## 6. 分期

1. **P0 第一片（2026-12-17 已落地）**：放行口 —— `evalDomainAllowlist.ts`（三态解析、fail-closed）
   + `PermissionChecker._resolveEvalDomainAllow`（唯一判定点，位于 deny/显式 ask/用户 allow 之后、
   风险默认档与无人值守分支之前）+ 审计 `approval:eval-domain`；
   单测 `app/tests/permission/evalDomainAllowlist.test.ts` 覆盖上表 1–5。
2. **P0 第二片（未做）**：沙箱侧写 `$LIRI_HOME/mcp.json`（工具定义取本次运行任务**并集**，
   因为 daemon 工具表在启动时固定）+ 领域工具 stdio server + 冒烟（上表 6–8，其中 8 含状态文件路径越界）。
3. **P1**：官方数据一组 + 真实模型，跑通「多轮 → 领域工具 → 状态检查」⇒ 才能把 §10.1 τ-bench 行的状态列改成"已落地"，并把 `stateMode: 'state-file'` 设为可用默认。
4. **P2**（可选）：若 MCP 通道不稳定，评估方案 D。

## 7. 动手前待核实（写进 P0 前置检查）

1. 评测会话的 `type` 实际取值（决定方案 B 是否"天然可用"，只影响 B 的判断）；
2. MCP 初始化 3 秒超时在"多工具 + 冷启动"下是否够（不够 ⇒ 需评估超时配置，而不是把工具面做小）；
3. 可见性裁剪规则是否会把 `<server>__<tool>` 裁掉（上表 #7 会测到，但需先知道裁剪依据的登记处）；
4. `POST /v1/sessions` 已有 `approval_mode` 入参（`session-handlers.ts:1413`），评测侧创建会话时是否需要用（与放行口独立，仅在选 B/C 时有意义）。

## 8. 明确不做

- **不**把写工具标成 `annotations.readOnlyHint: true` 来换取放行（放水：豁免并发/审批语义，且与官方工具形态不符）；
- **不**降低默认风险档、**不**给普通用户会话开这个口；
- **不**为单个基准写特判（放行口只认工具名白名单，不认 benchmark id）。
