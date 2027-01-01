# 核心骨架硬化 3/3：状态机默认化与门禁扩展（0.5.0 最小切片，2027-01-01）

- 状态：📐 待评审实施（本轮只写文档，不改代码/规则）
- 来源审计：[核心骨架逃逸清单 v0](core-skeleton-escape-audit-20270101.md) §1
- 目标窗口：0.5.0 前完成 P0（门禁扩面 + 关键域迁移 + 存量清理基线）；全量状态域迁移可分批

---

## 1. 现状与问题（证据）

| ID | 证据 | 风险 |
|---|---|---|
| SM-01 | `architecture-compliance.md` R09-006 硬门禁只识别 `export enum *Status/*State` 与 `*_STATUSES/*_STATUSES` const/Set；`type *State/*Status` 联合与内联字面量不在门禁范围（规则自述 150+ 处） | 新有状态域可合法手写状态、无转移表/无注册 |
| SM-02 | `stateMachineCatalog.ts` 约 31 条目；`scripts/state-machine-allowlist.json` 46 条豁免；`state-literal-baseline.json` 51 文件 / 59 valueOwner | 存量债务可持续存在；新代码沿基线扩散 |
| SM-03 | R09 自述 Task/Connection 域待专项迁移；`StateMachineRegistry` 生产注册仅见 AppLifecycle、BackgroundTask、Task 等少量 | 大量业务状态无法统一观测/对账/恢复 |
| SM-04 | Catalog 中 `source-read` 条目仅人工阅读/条目存在断言，无机器状态值/转换校验 | 目录与源码漂移难自动发现 |
| SM-05 | 导出状态/状态类型声明扫描约 206 条 / 187 个文件（含 UI 展示态） | 需要分类：哪些是真有状态域，哪些是派生展示态；不分类会造成误伤或继续漏报 |

---

## 2. 目标与非目标

### 目标

- G1：**新代码默认走状态机**：新增/修改的有状态运行时域必须显式选择
  - 使用 `state/engine/StateMachine` + 登记 `stateMachineCatalog` + 迁移转移表/转移函数；或
  - 证明为非状态机（如纯 UI 展示派生）并登记 `state-machine-allowlist`。
- G2：**R09-006 门禁扩面**：把 exported `type *State/*Status = literal union` 纳入登记/豁免门禁；对未登记新增声明 fail-closed；存量通过 catalog/allowlist 分类收口，不强制一次性全改。
- G3：**关键域迁移**：优先完成 R09 已点名的 Task/Connection 等运行态域，确保注册、统一转移、快照/对账/审计证据。
- G4：**存量基线下降**：`state-literal-baseline.json` 与 allowlist 只减不增；新增状态字面量必须登记 owner/理由；`state-literal-ratchet` 作为 CI 阻断。
- G5：**负向证明**：新增未登记状态机/状态字面量/手写状态判断必须被门禁拦下，而不是只出 warning。

### 非目标

- 不要求所有 UI 展示枚举/组件局部 UI 状态都改造成后端状态机（可显式豁免，但必须分类）；
- 不为了统一而重写 `ReActLoop`/`ChatManager` 等既有复杂运行态（先新代码/关键域）；
- 不新建第二套状态机框架；复用既有 `StateMachine`、`StateMachineRegistry`、`stateMachineCatalog` 与治理 spec。

---

## 3. 目标契约（最小）

```text
有状态域（连接/任务/后台进程/会话生命周期/工作流/审批…）
   ├─ 必须：StateMachine 实例 + 转移表/转移函数（单一事实源）
   ├─ 必须：stateMachineCatalog 登记（owner / persistence / terminalStates / reconcile / audit）
   ├─ 必须：StateMachineRegistry 注册（运行时可见；持久态支持快照/重启恢复）
   └─ 允许：非状态机展示/派生状态 → state-machine-allowlist（reason）

门禁：
  R09-006（扩展）：新增/未登记 enum/union/Set 状态声明 ⇒ error（除非 catalog/allowlist）
  state-literal-ratchet：新增未报备状态字面量 ⇒ error；基线只降不升
  新增有状态域测试：转移合法性/非法迁移 fail-fast/恢复/观测
```

---

## 4. 实施任务拆分

| 任务 | 内容 | 验收 |
|---|---|---|
| **SM-0 分类盘点** | 对 R09-006 可覆盖声明与 `type *State/*Status` 联合/内联字面量做全量分类：`catalog` / `allowlist`（UI 派生/非状态域，带 reason）/ `to-migrate`（真正运行态域）；标注 owner、持久化/终态/审计需求 | 187 文件清单有归属；`to-migrate` 有优先级；无未分类 |
| **SM-1 扩展 R09-006 门禁** | `scripts/lint-architecture.ts`（或独立状态机门禁）增加识别 exported `type *Status/*State = 'a' \| 'b'` 与必要形态；新声明必须登记到 catalog 或 allowlist；读取失败 fail-closed；负向样例自证；保留已有 150+ 存量迁移策略（先分类/配额，不误伤） | 负向测试：新增未登记 union/enum/Set 必红；现有存量按分类/白名单通过；CI 阻断 |
| **SM-2 关键域迁移（Task/Connection 等）** | 按 R09 待迁移清单，将运行时状态域接入 `StateMachine` + catalog + `StateMachineRegistry`；补转移函数、非法迁移 fail-fast、状态持久化/恢复（必要时 reconcile/audit 证据） | Task/Connection 及相关域不再手写布尔/字符串状态；`GET /v1/state/all` 可见；重启恢复测试 |
| **SM-3 基线/豁免燃烧** | 对 `state-machine-allowlist.json`（46 条）和 `state-literal-baseline.json`（51 文件/59 valueOwner）逐项去重/迁移/缩减；设定“只减不增” ratchet；禁止把新违规加入基线 | 基线与 allowlist 数量下降；ratchet 负向测试：新增超基线必红 |
| **SM-4 规则与验证同步** | 更新 `architecture-compliance.md` R09 条目/说明：type union 已纳入门禁、存量分类与目标；更新 `state-machine-governance.md` 关联状态；必要时补不变量/测试 | `lint:arch`、状态机治理测试、负向样例通过；文档无漂移 |
| **SM-5 新代码默认化** | 为未来新状态域提供模板/checklist（StateMachine + catalog + registry + tests）；review 模板中增加“是否新增状态/是否登记”检查；对 warning/error 级别做提升 | 新提 PR 模板与门禁生效；后续新增状态无未登记逃逸 |

---

## 5. 测试与验收矩阵

- 负向门禁：新增 `export enum XStatus` / `export type XState = ...` / `X_STATUSES as const` 未登记 ⇒ 失败；新增状态字面量超基线 ⇒ 失败；
- 分类正确性：UI 派生/非状态域 allowlist 有 reason；真正运行态域进入 catalog 且非仅 `source-read`；
- 关键域：Task/Connection 状态机注册、合法/非法迁移、终态不可逆/恢复、`/v1/state/all` 可见；
- 基线：`state-machine-allowlist` 与 `state-literal-baseline` 不增长；ratchet 自证；
- 回归：`lint:arch`、`tests/state/stateMachineCatalog.test.ts`、状态机治理测试、typecheck；已有运行态行为不回归；
- 与 XLA：不把状态机验证工具并入运行时；必要时 golden specimen 覆盖状态恢复。

---

## 6. 风险、回滚与开放问题

- **误伤风险**：类型联合/内联字面量数量大且含 UI 展示态；必须先 SM-0 分类，门禁从“新增 fail-closed + 存量分类白名单”开始，禁止一次性全量改。
- **迁移风险**：Task/Connection 涉及并发取消/恢复；按域独立迁移、保留现有测试并补 fail-fast 负向测试，可回滚。
- **开放问题**：
  1. 本轮 0.5.0 是否只迁移 Task/Connection 与审批/后台任务，还是把会话生命周期/工作流状态也纳入？建议先前者，后者排后续里程碑；
  2. `state-literal-baseline.json` 的 `valueOwners` 如何与实际 owner 对齐、谁负责逐项清账，需要在 SM-0 明确；
  3. 是否把 `state-machine-allowlist` 的 46 条逐项转 catalog（真正状态域）或删除（非状态域），并设到期时间；建议与 0.5.0 同期完成分类，清理放后续 ratchet。
