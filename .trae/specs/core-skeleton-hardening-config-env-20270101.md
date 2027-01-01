# 核心骨架硬化 2/3：配置与环境变量单一入口（0.5.0 最小切片，2027-01-01）

- 状态：📐 待评审实施（本轮只写文档，不改代码/规则）
- 来源审计：[核心骨架逃逸清单 v0](core-skeleton-escape-audit-20270101.md) §2
- 目标窗口：0.5.0 前完成 P0（运行时代码直读 env 收敛 + 死别名/旧回退清理 + 负向门禁）；工作区/全局配置分层统一可分批

---

## 1. 现状与问题（证据）

| ID | 证据 | 风险 |
|---|---|---|
| CFG-01 | 直接 `process.env` 约 234 文件 / 582 处（含测试）；`paths.ts` 79、`pyapp.ts` 24（需在实施前重算生产排除测试） | 默认值/优先级/热更新/测试隔离漂移，改一处漏多处 |
| CFG-02 | 多个配置设施/层：`ConfigManager`、`UnifiedConfigManager`、`ConfigLayersService`（YAML bundles/profiles + `EnvVarResolver`）、`RuntimeConfigSnapshot`、工作区 `LiriConfigManager`、featureFlags、environmentProfile；调用面 `configManager.env/get/set` 约 932 处 | 无单一 runtime config 契约；同 key 多解释路径 |
| CFG-03 | `project_rules.md §1.4` 安全开关表存在多个“legacy 别名：全仓无读取点”：`PERMISSION_CHECKS`、`SANDBOX`、`BASH_APPROVED_REVALIDATE` | 死配置/误导、“开关无效” |
| CFG-04 | `paths.ts` 保留旧 env 回退（`PYAPP_PROJECT_DIR` 旧名回退、`LIRI_HOME` 与 home 优先级、`~/.liri` 迁移说明）；历史上不同入口可能写不同输出目录 | 同机不同入口/模块读取不同路径 |
| CFG-05 | `project_rules §1.3` 已明确“当前无正式用户，无需向后兼容”，但旧别名/回退仍存在 | 与项目自身不回退策略冲突，增加维护成本 |

> 分类说明：`ConfigLayersService`（YAML profile/bundle 装配）、`LiriConfigManager`（工作区 `.liri/` 文件配置）、`environmentProfile`（shell 命令可用性快照）、secrets/oauth 凭据存储属于不同职责；目标不是把所有东西合成一个文件，而是**同一个运行时配置契约与读取入口**，各层职责明确。

---

## 2. 目标与非目标

### 目标

- G1：建立 **typed RuntimeConfig schema/registry**：每个运行时配置 key 有 owner、类型、默认值、env 映射、优先级、是否 hot-reload、敏感级别；运行时读取必须经单一 accessor。
- G2：**业务代码禁止直接 `process.env`**；仅保留极小白名单（启动参数、路径解析、凭据/密钥适配器、插件宿主隔离等），白名单集中声明并注释理由。
- G3：**删除死别名与运行时 legacy fallback**：`PERMISSION_CHECKS`、`SANDBOX`、`BASH_APPROVED_REVALIDATE` 等无读取方别名删除；`PYAPP_PROJECT_DIR` 等旧 env 回退要么移除（按 §1.3 无兼容策略），要么移入明确的一次性启动迁移模块并在迁移后消失。
- G4：**配置层与访问唯一**：YAML/profile/bundles 只作为 ConfigManager 的输入层；runtime snapshot 从同一来源派生；工作区 `.liri/`、全局配置、凭据各自 domain API，不互相读对方的 env/文件。
- G5：**负向门禁**：新增业务 `process.env` 直读、新增未登记配置 key、新增 legacy alias/fallback 在 CI 必红。

### 非目标

- 不重写所有配置 UI/CLI/热更新行为；
- 不把模型/provider 的密钥合并到普通配置明文（继续走凭据/secret 机制）；
- 不做“所有配置文件合成一个巨型 JSON”；
- 不为兼容旧用户保留运行时双读/旧 env 回退（当前无正式用户；如以后有用户需重新评估）。

---

## 3. 目标契约（最小）

```text
bootstrap / CLI / 插件宿主 / 密钥适配器（允许直接 env，白名单）
        │ 注入或通过 ConfigManager 读取
        ▼
Typed RuntimeConfig（唯一 schema/registry + 唯一运行时 accessor）
  - key: owner / type / default / envVar(s) / precedence / hotReload / secret
  - 来源优先级：显式运行时覆盖 > env > YAML layer/profile > schema default
  - 输出：config snapshot（hash/revision）供健康/诊断使用
        │
        ├─ 全局配置访问器（业务代码唯一入口）
        ├─ 工作区 `.liri/` 适配器（独立 domain，类型契约，不改全局 env）
        └─ secret/credential 适配器（不进普通 config snapshot/日志）
```

---

## 4. 实施任务拆分

| 任务 | 内容 | 验收 |
|---|---|---|
| **CFG-0 盘点与分类** | 生成生产（排除 tests/evals 夹具）`process.env`、`configManager.*`、`ConfigLayersService`/`LiriConfigManager`/`RuntimeConfigSnapshot`/featureFlags/env 旧别名清单；按「业务配置 / 启动参数 / 路径 / 凭据 / 测试夹具」分类 | 清单 + owner/迁移目标；未分类项为 0 |
| **CFG-1 定义 schema 与 accessor** | 在 `packages/infra/src/config` 落地 typed keys registry + 唯一 `getConfig/requireConfig`（或复用 ConfigManager 扩展）；支持类型/默认值/env 映射/owner/hotReload/secret，保留现有 ConfigManager API 作为内部实现或薄委托 | 新增 key 必须注册；未注册 key 读取失败/门禁阻断；单测覆盖优先级与类型 |
| **CFG-2 业务直读迁移** | 优先迁移生产 `process.env` 高命中的业务模块（如 `app/src/ai/*`、`paths.ts` 除路径核心外、entrypoints、features）；启动/路径/密钥适配器保留并登记 allowlist；禁止新增 | 生产业务代码 `process.env` 仅剩白名单；`lint:env-access` 通过；测试不读取旧 env 路径 |
| **CFG-3 清理死别名与旧回退** | 删除 `PERMISSION_CHECKS`、`SANDBOX`、`BASH_APPROVED_REVALIDATE` 等无读取别名（同步 `project_rules §1.4` 表与 `lint:doc-code` 断言/默认值表）；移除 `PYAPP_PROJECT_DIR` 运行时回退（若确需迁移，移入启动迁移一次性模块并在完成后删除）；清理旧目录回退/重复输出路径 | 全仓无死别名读取/登记；无运行时旧 env fallback；`lint:doc-code`、`project_rules` 一致 |
| **CFG-4 层/边界收口** | 明确 `ConfigLayersService` 只向 ConfigManager 提供合并源；`LiriConfigManager` 保持工作区 domain 并禁止读取全局 env；`RuntimeConfigSnapshot` 从唯一 config 源派生；`environmentProfile` 标明非 config 快照；为每类配置文件登记 owner | 无业务模块绕过 accessor 读 YAML/配置文件；snapshot hash 与来源一致；诊断可查询 key owner |
| **CFG-5 环境变量命名与文档** | 统一/声明 env 前缀/命名规范（现有 `DEEPSEEK_*` / `SECURITY_*` / `LOG_*` / `LIRI_*` / `FEATURE_*` 等的归属与迁移）；更新 `project_rules §1.4`、路径/部署文档；清理 legacy 名 | 文档/代码默认值一致性门禁通过；新 env 必须先登记 |
| **CFG-6 负向门禁** | 新增 `lint:env-access`（基于 AST 或受控扫描）：业务代码 `process.env`、未登记 key、旧别名/fallback 违规必红；白名单文件/理由集中声明且严格校验；CI 阻断 | 负向样例（业务新增 `process.env.FOO`、死别名、未登记 key）必红；现有基线仅白名单通过 |

---

## 5. 测试与验收矩阵

- `config` 单测：优先级（显式 > env > layer > default）、类型/默认值、hot reload snapshot hash、secret 不落入普通日志/快照；
- 迁移测试：旧环境变量不再影响行为（如 `PYAPP_PROJECT_DIR`、`FEATURE_SANDBOX` 等死别名），新 key 读取一致；
- 路径测试：本地/开发/打包/worktree/租户 scoped 根路径只经统一 resolver；无重复输出位置（`validatePathConsistency` 真实有效）；
- 门禁：`lint:env-access` 负向用例；`lint:doc-code` 安全开关一致性；既有 config/paths/environment 测试与 typecheck 通过；
- 回归：`paths.ts` 及 bootstrap 白名单不破坏启动/CLI/daemon/测试隔离（`LIRI_HOME`、临时目录等）。

---

## 6. 风险、回滚与开放问题

- **启动/部署回归风险**：env 直读迁移易漏掉 early bootstrap；先做 CFG-0 清单和启动 smoke，分模块提交、保留白名单。
- **文档/默认值门禁**：删除死别名须同步 `project_rules`、`lint:doc-code` 的 `SAFETY_SWITCHES`/`REGISTRATION_ASSERTIONS` 与 spec，避免双边不一致。
- **开放问题**：
  1. `UnifiedConfigManager` 与 `ConfigManager` 当前分工/历史关系需在 CFG-0 核实：若前者已死，直接删除；若仍被消费，合并为单实现；
  2. `paths.ts` 中 `PYAPP_PROJECT_DIR` 是否仍被测试夹具/外部脚本使用？生产移除、测试夹具改专用临时根或保留测试-only 读取，不让运行时回退；
  3. secret/oauth/模型凭据是否全部纳入统一 secret 适配器清单，避免普通 config 与 secret 混用；该边界需在 CFG-1 schema 定稿时确认。
