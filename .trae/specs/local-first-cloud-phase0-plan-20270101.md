# 本地优先与云端认证 Phase 0 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 完成主方案 Phase 0：落盘本地优先边界规则、认证契约与威胁模型，并把范围治理/feature flag 原则固化为后续 Phase 1–4 的实施门禁；不实现云端服务或客户端云账号功能。

**Architecture:** 以“规则文件 + AGENTS 入口 + Phase 0 契约/威胁模型 + 执行清单”组成可评审基线；规则文件提供 LF01–LF12 的行为红线，契约文件固定 OIDC/OAuth2/token/API v1/审计/数据分类，计划文件逐项追踪完成与待办（存量 Issue 标注需 GitHub 权限，单列为尾项）。

**Tech Stack:** Markdown / 仓库规则体系（`.trae/rules/`、`AGENTS.md`、`.trae/specs/`）；不涉及运行时 TypeScript 代码改动。

**Spec:** `.trae/specs/local-first-cloud-multitenant-auth-solution-20270101.md`（v2）

## Global Constraints

- 遵守 `AGENTS.md` 与既有规则：不删除/不改写既有 principal/scoped 基础设施语义；不修改模型供应商 OAuth；不改变 `liri-website` 静态部署形态。
- 严格遵守主方案 §0.1 核心不变量与 §0.2 非目标；不把多租户分区引入本地默认路径。
- 本 Phase 只做文档/规则/治理落盘；不添加云端运行时依赖、不写 Mock 生产代码、不提交无关的并发 office/会话改动。
- 只 `git add` 本计划明确列出的文件，禁止 `git add -A`。
- 验证命令/结果必须如实记录；存量 GitHub Issue 标注无法在当前环境执行时如实标记为待执行，不编造完成数量。

## Review Focus

- 新规则文件与 `AGENTS.md` 链接/计数不一致 → 检查第二层索引、快速索引、规则体系说明三处同步更新。
- 规则与既有规则冲突（如路径规范/文档门禁）→ 新规则只引用既有规则 ID 与路径，不复制相互矛盾的规定；文档内不引入失效别名。
- 规则文件把“本地优先”写成绝对禁止所有租户代码 → 必须保留既有 scoped/principal 基础设施与已登记安全保护，只禁止本地默认路径扩张。
- 契约默认值被当成已实现事实 → 文档必须标明“草案/默认契约值”，不声称云端服务或测试已存在。
- 存量 Issue 标注需要 GitHub 权限 → 不得伪造已完成；在 Phase 0 清单保留待执行项和流程。

---

### Task 1: 新增本地优先边界规则并接入 AGENTS.md

**Files:**
- Create: `.trae/rules/local-first-boundary.md`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: 既有规则文件格式（frontmatter + 规则 ID）、`AGENTS.md` 加载顺序/快速索引/关键 MUST 规则速查/规则体系说明。
- Produces: 规则 ID `LF01–LF12`，供主方案、Phase 0 契约、后续评审与 Issue triage 引用。

- [x] **Step 1: 创建规则文件**

`.trae/rules/local-first-boundary.md` 覆盖：本机不登录/离线可用、云 token 不进入本地 API、本地默认单用户、静态官网边界、凭据最小暴露、单一 token owner、默认不上传、服务端租户权威、缓存切换隔离、模型 OAuth 与云账号分离、错误语义、Issue 范围治理。

- [x] **Step 2: 更新 AGENTS.md**

在第二层领域规范新增本地/云端边界行；快速索引新增本机登录/云账号/同步/官网查询入口；关键 MUST 规则速查登记 LF 关键项；规则文件总数由 19 更新为 20，并注明 `local-first-boundary.md` LF01–LF12。

- [x] **Step 3: 验证规则引用**

Run（仓库根目录）：`rg -n "local-first-boundary|LF01|规则文件总数" AGENTS.md .trae/rules/local-first-boundary.md`
Expected: AGENTS.md 能定位规则文件与 LF 规则；规则文件包含 LF01–LF12 定义；计数为 20。

- [ ] **Step 4: Commit（仅在明确需要时执行）**

只暂存任务文件后提交，例如：

```powershell
git add -- .trae/rules/local-first-boundary.md AGENTS.md
git commit -m "docs(rules): add local-first cloud auth boundary rules"
```

---

### Task 2: 落盘 Phase 0 契约与威胁模型

**Files:**
- Create: `.trae/specs/local-first-cloud-phase0-contract-20270101.md`

**Interfaces:**
- Consumes: 主方案 v2 §3–§10、本地优先规则 `LF01–LF12`。
- Produces: OIDC/OAuth2 默认配置、token/租户声明、云 API v1 草案与错误契约、数据分类/审计、威胁矩阵 T1–T14、Issue triage 流程、feature flag/回滚原则、Phase 0 完成清单。

- [x] **Step 1: 编写 OIDC/OAuth2 与 token 契约**

明确 issuer/client_id/redirect URI/PKCE/state/nonce/TTL/JWKS 等默认值；明确 access token `tid` 绑定、ID token 用途、refresh token 轮换/重放撤销、租户切换端点与服务端校验顺序。

- [x] **Step 2: 编写云 API v1 草案、错误/审计/数据分类**

固定 `/v1` 通用约定、Phase 1 最小端点、统一错误 envelope 与状态码映射；定义审计最小字段、数据分类、隐私/生命周期边界。

- [x] **Step 3: 编写威胁模型与映射**

覆盖 T1–T14，并映射到规则与主方案 §9 验收场景；列明残余风险与实施前必验项（域名/安全存储/合规/依赖）。

- [x] **Step 4: 验证文档链接与契约完整性**

Run（仓库根目录）：`rg -n "LF0[1-9]|LF1[0-2]|T1[0-4]|Phase 0 完成清单" .trae/specs/local-first-cloud-phase0-contract-20270101.md`
Expected: 规则/威胁编号与主方案一致；Phase 0 清单存在且待执行项如实标注。

---

### Task 3: 落盘 Phase 0 执行清单与存量 Issue 流程

**Files:**
- Create: `.trae/specs/local-first-cloud-phase0-plan-20270101.md`（本文件）

**Interfaces:**
- Consumes: Task 1/2 产物、主方案 §7/§8。
- Produces: 可追踪任务、完成状态、验证命令、遗留事项（存量 Issue 标注与契约评审）。

- [x] **Step 1: 记录 Phase 0 任务、约束与 Review Focus**

- [x] **Step 2: 标记已完成与待执行项**

已完成：规则文件、AGENTS 接入、契约/威胁模型、本计划。
待执行：存量 Issue 范围标注（需 GitHub 权限）、契约评审/威胁模型签核、Phase 2 feature flag 名称登记。

- [ ] **Step 3: 交付前自检**

核对所有新增文件存在、AGENTS 链接/计数正确、无运行时/Mock/静态官网改动、计划勾选与实际一致；汇报时区分“本环境已完成”与“需外部权限的待执行项”。

---

### Task 4: Phase 0 尾项（需后续执行，不在本次环境内伪造完成）

**Files:**
- 依赖外部：GitHub issues/labels、契约评审记录。

**Interfaces:**
- Consumes: Phase 0 契约 §8 triage 规则、§10 清单。
- Produces: 存量 issue 的 `scope:*` 标签与拆分后的本地/云端 backlog 记录；契约评审/威胁模型签核记录。

- [ ] **Step 1: 标注存量 open issues**

需要 GitHub 权限；按 `scope:local` / `scope:cloud-tenant` / `scope:both` 判定，记录执行日期、范围与执行人。

- [ ] **Step 2: 完成契约与威胁模型评审签核**

在进入 Phase 1 实现前完成；变更契约先更新 `local-first-cloud-phase0-contract-20270101.md` 与主方案。

- [ ] **Step 3: 进入 Phase 1 前确认退出条件**

主方案 §8 Phase 0 退出条件全部满足；未满足项不得进入 `auth-service`/`tenant-service` 实现。
