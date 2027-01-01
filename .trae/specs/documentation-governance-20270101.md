# 文档治理统一规则方案（2027-01-01）

- 状态：📐 待评审/合并实施（作为 `.trae/specs/rule-corpus-cleanup-20270101.md` 的文档治理子方案；正式 rule 在 RC-2 合并现有文档规则时落地，避免净增规则文件）
- 关联 Issue：#2964（规则体系减负）、#2959（dev_docs 本地化）、#2963（废弃生命周期）、#2939（骨架治理）
- 盘点依据（2027-01-01 只读）：
  - `.trae/rules`：20 个文件约 375KB（git 跟踪 19 个，`local-first-boundary.md` 当前未跟踪而 AGENTS 已引用）；`.trae/specs` 375 个/约 7MB；`.trae/docs` 13；`app/docs` 150；根 README/CHANGELOG/STATUS/CONTRIBUTING 5；`dev_docs` 本地磁盘 2885 文件但被跟踪 1118 个；`output` 本地 1931 文件、tracked 0；
  - spec 状态标记混乱：375 个 spec 中 231 个含“状态：”，但状态词混用 `Draft 3 / 草稿 9 / 待评审 40 / 待执行 15 / 待实施 13 / 实施中 16 / 已实施 150 / 已落地 99 / 已完成 190 / 已废弃 5 / Superseded 2 / 归档 30 / 规划中 1`（同一文档可命中多词），缺少统一枚举/owner/复审；
  - 文档门禁碎片化：`docs:gen/docs:check/doc:baseline/docs:baseline/lint:doc-links|commands|api|tauri|config|tools/readme-tree/doc-drift/doc-code/doc-alias/doc:stale/doc:release-check/lint:docs/lint:evidence-*` 等约 25 个相关脚本；
  - 规范与历史混写：`rules` 中出现历史订正、事故数字、过期例外（2026-Q2/Q3、2026-06-19/2026-11-30 日期字段）、`规划中` 条目；`architecture.md §4.1/4.4`、`readme-maintenance.md`、`development-workflow.md`、`benchmark-rules.md`、`versioning/version-consistency`、`paths.md` 之间存在文档职责重叠；
  - 计数漂移：AGENTS 仍写 19 条执行契约/78 条 CI 门禁，而当前 invariant registry 为 EC 24 条、gate-parity 83 条。

---

## 0. 目标与边界

**目标**：用一份统一的文档治理规则/门禁管理所有文档的分类、单一事实源、状态生命周期、本地/入库边界、同步/生成、链接/命名、废弃/归档与清理；把现有分散的文档规则/门禁收编为其子检查，而不是继续新增零散规则。

**非目标**：不要求历史 spec 全文改写；不把 `dev_docs`/`output` 入库；不把文档搬成新的数据库；不把 `benchmark-rules.md` 等领域方法论细节复制进本规则（只引用分类/格式约束）。

---

## 1. 统一规则正文（DG01–DG10，建议正式规则 ID）

### DG01 [MUST] 文档分类与权威层级

所有文档必须属于以下唯一类别并落在对应路径：

| 类 | 路径示例 | 职责 | 可否作为规则依据 |
|---|---|---|---|
| **R 规范规则** | `.trae/rules/**`、`AGENTS.md`（只做索引） | MUST/SHOULD 判定、ID、owner、门禁映射 | 仅此层 |
| **S 设计/决策 spec** | `.trae/specs/**` | 方案、取舍、验收、实施记录 | 否（引用 R 规则） |
| **U 使用/参考文档** | `README*.md`、`app/docs/**`、`.trae/docs/**` | 用户/开发者说明、API/工具/配置参考 | 否 |
| **A 架构机器/证据** | `.trae/architecture/**`、`doc-ownership.json` | invariant/baseline/证据/生成快照 | 仅机器字段 |
| **L 本地资料** | `dev_docs/**`、`output/**`、临时目录 | 本地草稿/分析/日志/备份 | 否，禁止入库 |
| **H 历史归档** | `CHANGELOG.md`、spec_archive/历史节 | 历史修订/已替代方案 | 否 |

同一事实只有一个权威类；其他位置只能链接/摘要，禁止复制正文或手工维护同源计数。

### DG02 [MUST] 单一事实源与禁止重复维护

- 每条规范只在 R 层定义一次；S/U 文档引用规则 ID，不复制规则正文；
- 版本号、工具/通道/包数量、默认开关、API/配置/命令表、状态枚举、模块清单等必须来自代码/registry/生成器，禁止多份手写；由 doc-code/生成门禁校验；
- 文档间引用使用相对链接/唯一锚点；禁止“同一文档内容在 README + app/docs + spec 三处各维护一份”；
- 每份受跟踪文档必须有唯一 owner（模块/责任域）；`doc-ownership.json` 作为所有权/分类映射事实源之一，发现无主文档必须登记。

### DG03 [MUST] 文档状态与生命周期元数据

所有 R/S 文档（以及受生命周期管理的 U 文档）必须有统一状态头，枚举固定为：

`draft | proposed | approved | in_progress | implemented | superseded | archived`

并至少带：owner、状态、最近复审日期（或创建/更新日期）、关联 Issue/spec（如有）。规则：
- 状态变更与实现/废弃同步更新，不允许“已完成/已落地/已实施”多词并存（历史词统一映射到 `implemented`/`archived`）；
- `implemented` 后仍保留的决策背景归入归档/历史引用；`superseded/archived` 不再作为必读/权威文档；
- 超过复审期限未复核的文档进入过期清单（提醒/门禁），不允许无限期“待评审/待执行”。

### DG04 [MUST] 本地资料与入库边界

- `dev_docs/**`、`output/**`、日志/备份/临时/敏感分析资料**不得被 Git 跟踪或提交**；`.gitignore` + CI 必须验证 `git ls-files` 为空；
- 规则/文档中提及这些目录时必须注明“仅本地、禁止提交”；长期方案放 `.trae/specs/`；
- 受跟踪文档不得包含凭据、token、私钥、用户隐私数据；本地资料的历史暴露按安全流程处置（含历史清理评估）；
- 生成资料/临时 fixture 若必须入库，放入测试 fixture 或受控生成目录并说明 owner/保留。

### DG05 [MUST] 命名、路径、链接与生成文档

- 文档路径/命名遵循分类与唯一事实源；模块 README 与 `app/docs` 分工沿用 architecture 的“实现 vs 使用”边界，不得越界重复；
- 自动生成文档（endpoint inventory、Tauri commands、variant matrix 等）必须带“生成”标记，禁止手工编辑；生成/检查同源；
- 所有相对链接、锚点、源码引用路径必须可解析；`README.md`/`README.zh-CN.md` 保持结构指纹/同提交同步（收编现有 RM01–RM08）；
- 文档路径/移动/重命名同提交更新引用与 alias。

### DG06 [MUST] 变更同步

- 改变行为/接口/配置默认值/工具枚举/版本/命令/README 事实时，必须在**同一提交**更新对应文档或生成物；
- 文档不能滞后于实现；spec 在 implementation 完成时更新状态/验收证据；规则/门禁变更同步规则索引/映射；
- 禁止“代码已变、文档仍写旧默认值/旧计数/旧路径”；由 doc-code/readme/doc-drift/doc-links/生成检查强制。

### DG07 [MUST] 规范正文卫生

- R 层规则只写规范语句、唯一判定点、失效信号/门禁映射；**事故数字、历史修订、实施细节、过期台账**放 S/CHANGELOG/证据，不留在规则正文；
- 同一原则只保留一个权威定义；其他规则/文档引用该规则 ID；
- 规则必须有唯一 ID、owner、自动化证据；`@deprecated`/废弃规则按 code-deletion CD08/CD09 管理，不无限期保留。

### DG08 [MUST] 新建文档/规则准入门禁

- 新建前必须搜索并证明现有文档/规则不能更新（CS01）；默认更新现有，不新建文件；
- 新文档必须登记分类、owner、状态、权威层级、关联 Issue/规则；无 owner/用途不明的文档不得合并；
- 新规则必须满足 #2964 RC-4：唯一判定点 + gate/test + 例外到期 + 复审日期；不新增与现有规则重复的规则文件；
- 文档/规则数量、总大小、baseline/例外数纳入健康读数，目标只减不增（按阶段评审）。

### DG09 [MUST] 清理、归档与废弃

- 历史/已替代 spec、已删除规则、过期例外/基线必须归档或删除；`superseded/archived` 文档不参与“当前权威”索引；
- 废弃规则/文档按 CD08/CD09 标 owner/替代/到期并清理；禁止僵尸文档长期挂在规则/索引/必读列表；
- 定期（或每次发布前）盘点：过期状态、无主文档、断链、重复内容、过期 baseline/例外、未跟踪本地资料；
- 清理批次独立 commit/可回滚；历史保留在 Git/CHANGELOG，不在规则正文堆积。

### DG10 [MUST] 统一门禁与度量

- 由**一套文档治理门禁**（`lint:docs-governance` 或统一门禁入口）承载 DG01–DG09 检查：分类/路径/状态元数据/owner/链接/生成新鲜度/计数与代码一致/本地资料未跟踪/重复与过期/规则正文历史标记；
- 现有 `lint:doc-*`、`doc-drift`、`readme-tree`、`doc-code`、`doc-alias`、`doc:stale`、`lint:evidence-*` 等保留为**子检查实现**，不再各自形成第二套规则/索引；`lint:gate-parity` 纳入该统一门禁；
- 存量通过基线/宽限期 grandfather，但**基线只减不增**；新增文档/规则必须即时通过，不允许“先提交后补文档”；负向测试覆盖每个门禁；
- 度量输出：文档分类/总数/状态分布、无主/过期/断链/重复数、本地资料 tracked 数、规则/文档字节数、门禁通过率，纳入健康报告/治理看板。

---

## 2. 与现有规则/门禁的收敛关系

| 现有资产 | 处置 |
|---|---|
| `readme-maintenance.md` RM01-08 | 收敛为 DG05/DG06 的 README/双语/计数子规则（保留原 ID 引用，不再独立重复原则） |
| `architecture.md §4.1/4.4` | 文档结构/README 与 app/docs 分工迁入 DG01/DG05 事实源，architecture 只保留链接 |
| `development-workflow.md` spec 流程 | 状态/生命周期/准入与 DG03/DG06/DG08 对齐，去重 |
| `benchmark-rules.md` | 保留领域方法论，其报告格式/存放/引用服从 DG01–DG05；不复制通用治理条款 |
| `versioning.md`/`version-consistency.md` README 版本 | 归 DG06 的版本/README 同步子检查 |
| `paths.md` 文档路径/别名 | 归 DG05；不再散落别名校验 |
| `.trae/docs/doc-ownership.json` | 升级为文档所有权/分类/状态查询事实源，参与 DG02/DG10 |
| 约 25 个 doc 相关 scripts | 统一入口/子检查编排；清理重复/过期检查，保留负向自证 |

---

## 3. 分阶段实施（归属 #2964 / 0.5.0 前最小切片）

1. **DG-0 盘点/规范化模板**：统计文档分类/status/owner；为 R/S 文档定义统一元数据头；建立 `doc-ownership` 补齐清单；不一次性改 375 份 spec 正文；
2. **DG-1 低风险修冲突**：完成 `dev_docs`/本地资料边界（与 #2959 联动）；同步 AGENTS/规则计数；把规则中的历史/过期条目分类移出；
3. **DG-2 统一门禁 MVP**：先对**新增/修改文档**强制元数据/分类/链接/本地边界/生成一致/计数；存量以基线只减不增；
4. **DG-3 收敛门禁/规则**：在会话迭代冻结窗口合并 `readme-maintenance`/architecture 文档章节/重复 doc 检查，更新 AGENTS/规则索引（不增加净规则文件）；
5. **DG-4 存量清理**：spec 状态归一与 archive、规则历史移出、过期例外/未跟踪规则处理、重复文档合并；按批次提交/回滚；XLA/文档门禁验证。

---

## 4. 验收标准

- 所有 R/S 文档有合法分类、owner、标准状态/复审元数据；无 `dev_docs`/`output`/本地日志/备份/敏感数据 tracked；
- 无同源计数/默认值/规则正文双份维护；生成文档与代码同步；中英文 README 结构/链接/计数一致；
- 过期/无主/断链/重复/废弃文档有清单并只减不增；规则正文无事故历史/过期台账；
- 文档门禁统一入口可运行、`lint:gate-parity` 覆盖、负向样例必红；存量基线有到期且下降；
- 规则文件/总字节/spec 数量基线不增，阶段评审后显著下降；现有业务/自动化验收不回归。
