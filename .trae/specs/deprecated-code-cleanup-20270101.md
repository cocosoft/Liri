# 废弃/过时代码清理方案（2027-01-01）

- 状态：📐 待执行（只读盘点完成；规则 CD08/CD09 已落地；清理分批按 CD01–CD09）
- 关联：Issue #2963、规则 [code-deletion.md](../rules/code-deletion.md)、原则来源 [rule-corpus-cleanup-20270101.md](rule-corpus-cleanup-20270101.md)
- 背景：生产代码存在大量 `@deprecated` / 中文废弃标记 / 文件头过时说明；现有 CD01–CD07 只管“如何证明可删”，没有统一清单、owner、到期与观察期闭环。

---

## 1. 盘点读数（只读，2027-01-01）

- `@deprecated`：**96 处 / 66 个文件**（app/src+packages+client/src，排除测试）；44 个文件在文件头/前 80 行出现；
- 中文“已废弃/已过时/弃用/过时”：**73 处 / 54 个文件**；
- 高密度文件示例：`ModelManager.ts` 6、`PermissionPolicies.ts` 6、`cli/config.ts` 4、`feishu/config-schema.ts` 3、`services/api/errors.ts` 3，多文件各 2（`BootPipelineIntegrator`、`mainLaunchModes`、`mainRepl`、`moduleTypes`、`DIContainer`、`SessionKernelHealth`、`TokenBudgetController`、`ChannelTool`、`workspaceSlice`、`GatewaySessionTracer`、`HealthMonitor`、`cache.ts` 等）；
- 已发现的过期/历史例外线索：
  - `scripts/layer-exceptions.json`：`deprecatedAt: 2026-06-19`（outdatedHistory）、`tinyFileExceptions[0].expiresAt: 2026-11-30`；
  - `architecture-compliance.md` 例外表仍见 2026-Q3 到期条目（如 `agent/events/index.ts` 的 `@deprecated InternalEventBus`、`services/api/client.ts` 的 `@deprecated` 重试迁移等），且表格混杂历史已删除行；需核实哪些活跃例外仍被放行；
- 现有规则：CD01–CD07（删除安全）、CD08–CD09（废弃标记可追踪/到期闭环，已补）、R19-001（仅 error/ 零消费者导出）、R15/R06 局部形态；无全仓废置清单/门禁。

---

## 2. 目标与非目标

### 目标

- 建立**唯一的废弃台账 + 标记格式**：每个 `@deprecated`/中文废弃/文件头过时说明都有 owner、替代入口（或“无替代直接删”）、观察期截止/删除条件、关联 Issue/台账条目；
- 到期/满足条件后按 CD01–CD09 删除或评审续期；过期未续期项进入清理队列；
- 新增标记缺字段/无期限在 CI 被拦截；存量按 owner 分批燃烧；
- 清理完成标准：删除实现 + 测试/注册入口 + 过期 fallback/文档同步 + 回归通过，而不是仅留注释。

### 非目标

- 不把仍有运行时消费者的过渡接口一刀切删除（如权限风险推断回退、fail-closed 兼容门面）；
- 不修改公开行为/协议；不因清理制造新回退；
- 不直接删除关键安全/权限/会话模块，按 CD07 要求运行时可证无消费者；
- 不把历史记录堆进规则正文。

---

## 3. 标记与台账标准

建议统一可机读格式（`scripts/lint-deprecated.ts` 解析；中文/文件头旧格式在存量迁移期兼容）：

```ts
/**
 * @deprecated owner=@module/scope; replace=src/new/path.ts#symbol; removeBy=2027-06-30; tracking=#2963
 */
```

允许字段：`owner`、`replace`（或 `replace=none`）、`removeBy`（日期/版本）或 `removeWhen`（删除条件）、`tracking`（Issue/台账 ID）。中文/文件头标记迁移为可解析注释后再删除旧措辞，或注册豁免并设到期。

台账：可先由 Issue #2963 + 每项 tracking 字段承载；如需要机器清单，新增 `deprecation-registry.json` 必须由扫描生成/校验，不得成为第二事实源。

---

## 4. 任务拆分

### DEP-0 生成清单与分类（只读先行）

- 运行扫描输出 66 + 54 个文件的逐项记录：文件/符号、标记类型、owner、现有消费者（静态 + 动态入口/DI/配置/插件检查）、替代入口、到期/删除条件、关联 Issue；
- 分类：`active-transitional`（有消费者，需迁移计划）/ `zero-consumer`（可删除）/ `stale-comment`（实现已删仅剩标记，清理）/ `false-positive`（误标/历史说明）/ `critical (CD07)`（安全/权限/会话/通道需运行证据）；
- 优先标注过期例外、无 owner、无期限、同一文件多标记项。

### DEP-1 过期/无主项清理

- 核查 `layer-exceptions.json` 的 `2026-06-19/2026-11-30` 与 architecture 表格 2026-Q2/Q3 条目：活跃的补到期/owner/续期证据或删除；历史已删除条目迁到归档/spec，不再混在规则正文；
- 无主/无期限标记补元数据；到期且符合 CD01–CD07 的进入删除批次。

### DEP-2 高密度文件与过渡接口

- 对 `ModelManager.ts`、`PermissionPolicies.ts`、`cli/config.ts`、`feishu/config-schema.ts`、`services/api/errors.ts` 等逐个确认消费者与替代入口；
- 需要迁移消费者的：先迁入口/调用方 → 确认无消费者 → 删除实现；
- 明确保留的过渡回退（如权限风险推断、`ToolPermissionManager` fail-closed 门面）：保留必须带 owner/到期/删除条件，并登记为技术债，不能无限期匿名存在。

### DEP-3 删除批次（按 CD01–CD09）

- 按模块 owner 分批独立 commit；每批：先摘入口/导出/注册 → 无运行时消费者证据 → 删除实现/测试/fixture/文档/配置注册 → 回归；
- 删除前记录文件清单/回滚点；关键模块按 CD07 要求运行时可证无消费者，禁止仅凭静态零引用删除；
- 清理后同步删除/更新规则中废弃标记说明、README/app docs 引用（走文档治理规则）。

### DEP-4 门禁与规则索引

- 新增 `scripts/lint-deprecated.ts`（或扩展 lint-architecture）：
  - 新增/修改的 `@deprecated`/中文废弃/文件头 `DEPRECATED` 必须含 owner/replace/removeBy 或 removeWhen/tracking；
  - `removeBy` 已过且未续期 ⇒ 失败（或按基线分级，关键模块阻断）；
  - 过期例外台账字段检查；
  - 允许历史存量基线但只减不增；负向自证（缺字段/过期/新无主标记必红）；
  - 接入 `app/package.json` scripts 与 CI（gate-parity 覆盖）。
- 更新 `code-deletion.md` 规则索引/AGENTS 索引；如新增 gate 需同步规则-门禁映射与 `lint:gate-parity`。

### DEP-5 验收与度量

- 清单 100% 分类、有 owner/到期/替代或删除条件；无主/无期限标记清零（或明确基线+到期）；
- 过期例外清零或有评审续期记录；删除批次通过测试/回归；
- 新增违规门禁负向自证；废弃标记总量、无主/过期数、删除数纳入治理读数，持续下降。

---

## 5. 0.5.0 最小切片与并行协调

- **0.5.0 前**：完成 DEP-0 清单/分类 + DEP-1 过期/开主项核查 + 规则/门禁 MVP；只做低风险注释/过期条目/明确无消费者删除。
- 涉及会话/权限/状态机等文件时，等对应迭代/冻结窗口；每批独立提交，不与功能重构混提。
- 当前会话系统迭代活跃，避免并发改其共享文件/基线；优先处理独立模块与规则/台账项。

---

## 6. DEP-4/DEP-5 收口进展（2027-01-02，#2963）

- 门禁 `scripts/lint-deprecated.ts`（CD08/CD09）已接入 CI：新标记必须带 owner/replace/removeBy|removeWhen/tracking；过期 removeBy 阻断；存量基线 `deprecated-marker-baseline.json` 100 项 / 106 处 grandfather。
- 新增存量登记 `.trae/architecture/deprecated-marker-registry.json`：基线 100 项逐项登记 `owner`（按所属包/模块）、`reason`、`reviewBy=2027-06-30`；门禁对基线条目校验登记存在性、字段完整与复核到期（缺失/到期即阻断）。
- 负向自证：`app/tests/gates/deprecatedGate.test.ts` 覆盖缺元数据/过期 removeBy/中文废弃/存量缺登记/存量登记到期/登记文件缺失，共 **10 pass / 0 fail**。
- 验证：`bun run lint:deprecated` ✅（6090 文件，存量豁免 106 处，新增合规 0）；`typecheck:scripts` / `lint:scripts` ✅。
- 边界：基线中 5 处标记出现次数已因清理下降，可后续用 `--update --reason` 继续下调；具体删除批次按 CD01–CD09 在到期前推进（本 issue 的可追踪性与 owner/到期验收已满足）。
