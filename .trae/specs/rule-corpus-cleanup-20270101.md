# 规则体系减负与清理方案（2027-01-01）

- 状态：📐 待执行（本轮先落盘方案 + 建 Issue + 处理明确冲突；大合并/删除按任务分批评审实施）
- 来源：用户指出规则过多、重叠、长期不清理；只读盘点 `.trae/rules`、`.trae/specs`、脚本/门禁、baseline/例外台账
- 关联：现有 #2955（软门禁/基线）、#2959（dev_docs 本地化/历史清理）、#2963（@deprecated 生命周期）
- 原则：**规则少而硬；先盘后删；同一原则单一权威位置；历史证据/事故记录不进规则正文；清理本身不新增规则文件**

---

## 0. 盘点读数（只读，2027-01-01）

- **规则文件**：20 个，共约 **374,749 字节**（`architecture-compliance.md` 106,644 B/1181 行；`project_rules.md` 53,885 B；`development-workflow.md` 25,365 B；`architecture.md` 24,231 B；`benchmark-rules.md` 17,346 B；其余 15 个合计约 147KB）。
- **Spec**：375 个，共约 **6.96 MB**。
- **门禁/脚本**：`lint:gate-parity` 实测 **83 条 CI 门禁**（82 覆盖 + 1 登记豁免）；根 `scripts` 下 lint/check/gate 脚本约 **42 个**；`app/package.json` 中 `lint*`/`check*`/`ci*` 约 **127 个**。
- **基线/台账**：`.trae/architecture` 下 44 个 baseline/allowlist/exception 类文件（含 error-handling 941 文件、state-literal 51 文件/59 valueOwner、hardcode 多桶、logger-name 132 names、invariant-registry 51 条、tool-governance-matrix 等）。
- **规则过期/冲突信号**：
  - 规则/AGENTS 中 `dev_docs` 引用共 **37 处**：同时存在“设计文档写 dev_docs”“`dev_docs/**` 全量本地不提交”两类表述（`development-workflow.md:72` 已修正为本地草稿/长期方案进 `.trae/specs/`；`project_rules.md` 的 `gh` 失败回退 `dev_docs/error_repairs` 仍需标注“仅本地、不提交”）；
  - `architecture-compliance.md` 例外/历史表含 2026-Q2 5 处、2026-Q3 43 处（含已删除的历史行与仍活跃条目混合），`scripts/layer-exceptions.json` 有 `deprecatedAt: 2026-06-19`、`tinyFileExceptions[0].expiresAt: 2026-11-30` 等已过期日期字段；
  - `architecture-compliance.md` R12-002/R12-003 仍标 `规划中`；`model-usage.md` 仍保留大段“原写规划中”的纠错历史；
  - `AGENTS.md` 仍写执行契约 19 条/CI 78 条（当前注册表 EC 24 条、gate-parity 86 条），规则摘要与实现数目漂移；
  - `project_rules.md` §1.3 明确“无正式用户、无需向后兼容”，但 rules 中仍有 15 处双轨/旧链相关说明及未到期 legacy 例外。
- **规则引用健康**：AGENTS 引用的 2 个 spec、rules 引用的 13 个 spec 当前均存在（无断链）；说明问题主要是**正文重叠/过期/过软**，不是缺文件。

---

## 1. 规则分层模型（清理目标）

把现有规则拆成三类，避免“什么都写成 MUST”：

| 层 | 内容 | 存放 | 加载 |
|---|---|---|---|
| **L0 核心不变量** | 跨实现永久成立的约束（执行契约、所有权、安全边界、单一事实源、禁止双轨、删除安全、废弃生命周期） | 少量 rule 文件；机器事实源 `invariant-registry.json` | 必读；短而硬；每条对应唯一判定点 + gate/test |
| **L1 领域规则/检查清单** | 按任务类型需要的具体规范（前端/模型/路径/工具治理/本地边界等） | 现有领域 rule，但压缩为 MUST/SHOULD 判定 + 索引 | 按需加载；不重复 L0 原则 |
| **L2 设计/历史/证据** | 方案、事故复盘、排障记录、被否决方案、历史订正 | `.trae/specs/**` 或本地 `dev_docs/**`（不提交） | 不作为规则源；正文链接引用 |

规则正文只保留“规范语句 + 单一判定点 + 失效信号/门禁”；实现细节、事故数字、历史修订、台账明细移到 spec/CHANGELOG/spec 附录或删除。**禁止**在 rule 中复制另一份规则正文。

---

## 2. 清理任务拆分

### RC-0 盘点与分类（先做，不改行为）

- 对 20 rule 文件、42 lint/check 脚本、44 baseline/allowlist、83 CI 门禁建立映射表：
  - 规则 ID ↔ 判定脚本/测试 ↔ 例外/baseline ↔ owner ↔ 最近复核；
  - 分类：保留（有效且可执行）/ 合并（与其它规则重复）/ 降级（应移 L1 或 spec）/ 删除（僵尸/已失效）/ 待实现（规划中）。
- 输出清理清单：每个候选给出合并目标/删除理由/风险/验证方式；不直接删安全/删除/权限/执行契约。

### RC-1 明确冲突与过期项清理（低风险先行）

- `dev_docs` 表述：所有规则中写入 `dev_docs` 的指令必须明确“仅本地草稿、禁止 `git add/commit/push`”；需要长期跟踪的必须放 `.trae/specs/`；同步 AGENTS/README/规则索引。
- `architecture-compliance.md` 例外/历史表：区分“历史已删除（strikethrough/归档）”与“仍活跃例外”；活跃例外的过期日期必须补到期/owner/续期或清理；历史行迁到 spec/归档，不留在规则正文。
- `layer-exceptions.json` 过期日期字段：核实 gate 是否实际拦截 `expiresAt`；过期未续期的条目标记并在安全切片中处理。
- 过期“规划中”条目：R12-002/R12-003 等若没有实施计划 → 移回 backlog/spec 或明确状态/owner/日期；纠错历史移出规则正文（保留 Git 历史/CHANGELOG 足够）。
- 同步文档计数：AGENTS.md 的执行契约条数、CI 门禁数、规则文件表；以实际 `invariant-registry` / `lint:gate-parity` 输出为准，禁止手写漂移（可在 gate 中校验）。

### RC-2 合并/降级（需逐项评审）

候选方向（实施前评审，不直接拍板）：
- 把 `architecture-compliance.md`（106KB）中的**长期背景/事故数字/例外台账/历史修订**剥离到 spec/附录，只保留规则判定；拆分为“核心架构规则 + 架构例外台账/历史”或迁出到独立台账文件/生成视图。
- `project_rules.md`（54KB）：移除纠错历史/大段背景（如“原写 V-14/近期订正”），保留安全开关表、行为规范；安全开关表由代码/文档一致性门禁维护，避免手写表双源。
- 重复/近义规则合并候选：`versioning.md` + `version-consistency.md`；`PY_APP.md`/`task-execution.md`/`coding-standards.md` 中重复的“先思考/简洁/证据/外科手术”原则；`architecture.md` 与 `architecture-compliance.md` 中重复的“双轨制/唯一性”表述只保留一处权威定义。
- 仅保留少量 L0 核心不变量；领域规则不要复制 L0 语句，只引用规则 ID。

### RC-3 门禁与基线减量

- 把 warning/只增不减 baseline 按骨架优先级升级为阻断或删除（与 #2955/#2949/#2957 等联动）；
- 每个保留规则有且仅有一个门禁/测试，避免同一检查重复跑在多处；
- 清除僵尸 lint 脚本/过期 allowlist（须先跑 gate-parity/负向对照证明不误伤）；
- 设定规则数量/总字节/baseline 条数的**只减不增**目标（每季度复核一次）。

### RC-4 规则新增纪律（防止再次膨胀）

- 新问题先分类：修 bug / 补测试 / 更新现有规则 / 真需要新不变量（默认前三种）；
- 新增规则前必须搜索现有规则是否已覆盖（CS01 归一化）；优先更新现有规则，不新建文件；
- 每条规则必须有：ID、owner、唯一判定点、自动化证据、例外硬过期、复审日期；
- 规则正文禁止事故数字/历史修订/临时方案；这些放 spec/Issue/CHANGELOG；
- 规则总数/总大小/例外数纳入健康读数，只降不升。

---

## 3. 目标与验收

- 目标（非硬性数字，按评审调整）：规则正文显著压缩、历史/台账与规范分离；同一原则只有一个权威定义；过期例外清零或有评审续期；无新增僵尸规则；AGENTS 只做短入口 + L0 不变量索引 + 按需加载表。
- 验收：
  - Rule↔Gate↔Test↔Baseline 映射表完整；每条保留规则有可执行证据；
  - `dev_docs` 规则表述一致（本地不提交）；AGENTS/规则中计数与 `lint:gate-parity`/invariant registry 一致；
  - 过期例外、历史条目、规划中条目分类清楚，无静默放行；
  - 清理提交均独立、可回滚；删除类规则按 `code-deletion.md` CD01–CD07/CD08–CD09 执行；
  - 门禁负向自证通过；既有测试/typecheck/文档门禁不回归。

---

## 4. 执行顺序（与并行会话迭代协调）

1. 先做 RC-0 盘点/映射（只读，产出清单），不改规则正文；
2. RC-1 低风险修冲突/过期/计数（可与会话迭代并行，只要不碰其修改中的文件；当前已先修 `development-workflow.md` 的 `dev_docs` 冲突）；
3. 会话迭代冻结/合入窗口后再做 RC-2 大合并/拆规则（避免 100KB 规则文件并发冲突）；
4. RC-3 门禁/基线减量与骨架硬化（#2936-#2963）协同，删除/升级按批验证；
5. 每批独立 commit + 回滚点，更新本 spec 状态与清理台账。
