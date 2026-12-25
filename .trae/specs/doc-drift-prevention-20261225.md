# 文档漂移防治方案（Doc Drift Prevention）

| 项 | 内容 |
|---|---|
| 状态 | ✅ Phase 0–2 已落地（2026-12-25；见文末“实施记录”） |
| 适用仓库 | Liri（`E:\PY\Documents\CODES\PY_APP`） |
| 目标 | 建立“事实单一来源 → 自动生成/校验 → 门禁阻断 → 基线收敛 → 发布冻结”的闭环，避免文档再次落后于代码 |
| 关联审计 | `dev_docs/20261225/Liri发版前全面审计报告-20261225.md`（本机文档面，不入库） |
| 关联规则 | `.trae/rules/readme-maintenance.md`（RM01–RM08）、`.trae/rules/coding-standards.md`（CS06 证据驱动） |

---

## 1. 问题定义：现有门禁为什么拦不住

### 1.1 2026-12-25 发版前审计的实证

审计中暴露的漂移不是“作者粗心”这一种原因，而是**三类结构性问题**叠加：

| 漂移类型 | 审计实例（截至 2026-12-25） | 根因 |
|---|---|---|
| **可机械核对的事实靠手写** | `api-spec.md` 缺失客户端在用/后端已注册接口；Tauri 命令表少记 14 个命令；语音文档测试数 9 文件/89 用例与实测 20 文件/226 用例不符；README 结构树写了不存在的目录 | 同一事实有“代码 + 文档”两份源，文档侧无自动生成/对拍 |
| **门禁扫描面不完整** | `app/docs` 存在 12 处断链，但链接门禁只扫 `README.md`/`README.zh-CN.md`；`app/docs/API.md` 的 32 个导入路径中 29 个不存在，但不在 `lint:doc-code` 断言表内；`configuration.md` 仍写 `PORT`/`bash_exec`，未与 `.env.example`/配置 schema 对拍 | 文档校验只覆盖“已发生过的少数断言”，不是按事实源和扫描面系统覆盖 |
| **“说明性叙事”与“代码事实”混写且无覆盖度约束** | `TOOLS.md` 写“详细介绍所有可用工具”，实际只覆盖部分工具；`api-spec.md` 把未实现的旧路径标成 ❌ 但代码已实现；工具参考索引与真实工具清单脱节 | 没有区分“可生成事实”与“必须人工解释的契约”；没有覆盖度/反向校验（文档出现但代码没有、代码有但文档只字未提） |

### 1.2 现有可复用资产（不要重造）

仓库已经有一批正确的单点门禁，本方案必须先复用、再补缺口：

- **生成式台账**：`STATUS.md`（`app/scripts/gen-status.ts`）、`app/docs/SUPPORT-LEVELS.md`（`gen-support-levels.ts`）、`app/prompts/**`（`export-prompts.ts`）、工具参数资源（`export-tool-params.ts`）、变体能力矩阵（`gen-variant-capability-matrix.ts`）。
- **门禁脚本**：`lint:status`、`lint:support-levels`、`params:check`、`prompts:check`、`lint:doc-code`、`lint:doc-alias`、`lint:skills-parity`、`lint:variant-matrix-doc`、`lint:endpoints`、`lint:shadow-tools`、`version:check`、`check-readme-counts.ts`、`check-readme-links.ts`、`lint:gate-parity`、`lint:workflows`。
- **流程入口**：`.git/hooks/pre-commit`（G1 架构/门禁组合）、`.github/workflows/doc-gate.yml`（无 paths-ignore，承接纯文档/规则/spec 改动）、`.github/workflows/ci.yml`（重型套件）。
- **规则**：`.trae/rules/readme-maintenance.md`（双语文档同提交/结构指纹/事实源分工）。

**结论**：不要新增“大而全的文档检查器”取代现有门禁；应把门禁组织成统一命令，并补齐“缺口四类”：**链接、命令/路径、契约清单、生成物对拍**。

---

## 2. 总体策略：把文档分成三层，分别治理

```text
代码/配置/注册表（唯一事实源）
        │
        ├── 自动抽取/生成 ──▶ 机器可读清单 / 生成块（不可手改，CI 对拍）
        │                       ├─ 端点清单、Tauri 命令、工具目录、配置键、计数
        │                       └─ 生成命令：docs:gen --check
        │
        ├── 约束校验 ────────▶ 人工契约文档（api-spec / app/docs / README）
        │                       ├─ 路径、导入、命令、env、链接、状态词、双语结构
        │                       └─ 新漂移阻断：doc-gate.yml + pre-commit
        │
        └── 人工评审 ────────▶ 叙事/设计/排障文档（ownership + 发布检查）
                                └─ 不生成正文；只校验“来源引用存在 + 过期预警”
```

### 2.1 文档分层与硬规则

| 层级 | 内容 | 默认形态 | 是否手改 | 防漂移手段 |
|---|---|---|---|---|
| **A. 纯事实清单** | 工具/通道/模块/文档数、包数、支持等级、评测基线、工具参数、端点路径、Tauri 命令、env 键 | 生成文件或 `<!-- BEGIN GENERATED:... -->` 块 | ❌ 禁止（只改事实源 + 运行生成器） | `--check` 必须零 diff；没有生成器的新增事实不得写进文档 |
| **B. 契约/操作说明** | `api-spec.md` 的请求/响应/状态码契约、`app/docs/**` 使用步骤、README 安装/能力声明 | 人工维护，不复制 A 层大表 | ✅ 允许，但受门禁约束 | 链接/路径/命令/配置/工具覆盖度检查；A 层生成块内联引用 |
| **C. 叙事/方案/复盘** | `.trae/specs/**` 设计稿、`dev_docs/**` 复盘、CHANGELOG 历史、架构理由 | 人工写作 | ✅ 允许 | 只做“存在性/来源”检查 + ownership/发布评审；不强制生成 |

> **反模式（明确禁止）**：把 A 层清单整段复制到 B 层正文中（双源必然漂移）；把 API 契约大表只靠人工逐条抄进 `api-spec.md`；为了让文档“看起来新”批量覆盖正文而没有证据（违反 CS06）。

---

## 3. 事实源矩阵（纳入代码评审的契约）

| 事实类别 | 唯一事实源（代码侧） | 目标文档/产物 | 现状 | 目标机制 |
|---|---|---|---|---|
| 工具/通道/模块/文档/评测/包数 | `STATUS.md` 生成器读取的源码注册表 | `STATUS.md`、README 引用 | ✅ 已有 `gen-status --check` | 保持；README/其他文档禁止出现独立维护的同类数字 |
| 支持等级台账 | 工具/通道元数据 + 专属测试 | `app/docs/SUPPORT-LEVELS.md` | ✅ 已有 `gen-support-levels` | 保持 |
| 工具参数/提示词资源 | `ToolParam[]` 定义、prompt 源 | `app/prompts/**` | ✅ 已有 `params:check`/`prompts:check` | 保持；新增工具必须同批更新 |
| 端点（方法/路径/域） | 后端路由分发器 + `ModelManagementAPI` + 客户端 `client/src/services/endpoints.ts` | **拟新增** `.trae/docs/generated/endpoint-inventory.md`（或 JSON + md）；`api-spec.md` 只写契约说明与引用 | ❌ 人工维护，审计发现双向缺口 | 生成清单 + `lint:doc-api` 双向对拍；§3.35/§3.36 这类手写附录退役 |
| Tauri 命令 | `client/src-tauri/src/lib.rs` 的 `generate_handler![...]` | **拟新增** `.trae/docs/generated/tauri-commands.md`；`api-spec.md §2` 引用 | ❌ 人工表格与注册表漂移 | 生成清单 + `lint:doc-tauri`；文档中命令必须存在于清单 |
| 环境变量/配置键 | `app/.env.example`、`config/startup.yaml`、`config/governance.json`、配置 schema 注册处 | `app/docs/配置与安全/configuration.md` | ⚠️ 已重写但仍靠人工 | `lint:doc-config`：env/配置键必须有来源；文档示例 JSON/YAML 可被 schema/解析器校验 |
| 工具目录/文档覆盖度 | 内建工具注册表（`toolNames.generated.ts` 等） | `TOOLS.md`、`app/docs/工具参考/index.md` | ⚠️ 覆盖度低、曾宣称“全部工具” | `lint:doc-tools`：文档内工具名必须真实存在；覆盖率用 allowlist/ratchet 展示，禁止虚假“全部”措辞 |
| README 项目结构树 | 仓库实际目录（脚本按白名单排除生成/缓存目录） | `README.md` / `README.zh-CN.md` 的树块 | ⚠️ 曾有 28 目录写成旧清单 | 结构树改为生成块或 `lint:readme-tree` 对拍；中英结构指纹继续生效 |
| 技能/技能文档 | BundledSkillLoader 注册表 | 技能文档 | ✅ 已有 `lint:skills-parity` | 保持 |
| 变体能力矩阵 | 构建变体定义 | 能力矩阵文档 | ✅ 已有 `lint:variant-matrix-doc` | 保持 |
| 文档语料数 | `app/docs/**/*.md` 文件系统 | `STATUS.md` | ✅ 已有 `gen-status`（新增文档需重跑） | 生成器统一收口 |

### 3.1 `api-spec.md` 的定位重构（关键）

当前 `api-spec.md` 同时承担“契约解释”和“全量端点登记”，导致人工表格维护不动。建议拆成两部分：

1. **生成物** `.trae/docs/generated/endpoint-inventory.md`（文件头固定 `> GENERATED FILE — DO NOT EDIT`）：
   - 客户端：`key`、方法、路径（从 `ENDPOINTS` + 调用点提取，若调用点无法可靠提取方法，则以 `unknown` 显式暴露并登记 `method-source` 待补）；
   - 服务端：路由文件、方法（能提取时）、路径；
   - 对拍结果分区：`仅前端 / 仅后端 / 双方都有 / 已标注移除`。
2. **人工契约** `api-spec.md`：
   - 只保留：鉴权/错误模型、按域的关键契约（参数、响应、状态码、已知限制），每条契约用 `key`/路径引用生成清单；
   - 删除手工维护的“全量路径索引”附录；`§3.35/§3.36` 临时补录在生成器上线后删除；
   - 任何状态标记（✅/❌/默认关闭）必须能被脚本核对或明确标为 `人工声明（待代码证据）`，禁止把“后端已有”标成 ❌。

**实现边界**：先由 AST/结构化解析 + 显式异常清单产出清单；解析到不认识的注册语法必须**失败并列出文件**（宁可阻断，不要静默漏扫）。若后续路由语法继续分叉，再把“路由清单”提升为代码侧导出常量（第二期），而不是继续堆正则。

### 3.2 生成块协议

```md
<!-- BEGIN GENERATED:<id> -->
<!-- 本区块由 `bun run docs:gen` 生成；禁止手改 -->
...确定性内容（稳定排序，不含时间戳）...
<!-- END GENERATED:<id> -->
```

- 生成器统一入口（拟新增，文件名可按仓库习惯调整）：
  - `bun run docs:gen`：重写所有生成块/生成文件；
  - `bun run docs:check`（`--check`）：只校验，任一 diff ⇒ exit 1；
  - 生成块内出现手改 ⇒ CI 直接失败并提示运行命令；
  - **禁止**在生成器中引入当前时间/随机数/主机路径；排序键固定。
- 生成物若放在 `app/docs/**`，会改变 `STATUS.md` 的文档语料数：生成清单优先放 `.trae/docs/generated/**`（不计入 `app/docs` 语料），如必须放 `app/docs`，生成器/CI 同批调用 `gen:status`。

---

## 4. 门禁设计（按“已存在 / 拟新增”列出）

### 4.1 拟新增门禁（P0/P1）

| 门禁命令（拟） | 扫描面 | 判据 | 首期基线 |
|---|---|---|---|
| `lint:doc-links` | 所有受版本控制 Markdown：`README*.md`、`app/docs/**`、`.trae/docs/**`、`.trae/rules/**`、`.trae/specs/**`、根 `*.md` | 相对本地链接目标存在；忽略外链/锚点/代码围栏内示例；锚点指向当前文件标题时校验 slug | 现有断链已修至 0；若扫描发现历史存量，入基线只减不增 |
| `lint:doc-commands` | `README*.md`、`app/docs/**`、`.trae/docs/**`、`.trae/rules/**`、`.trae/specs/**` 中反引号/代码块里的 `bun run <script>` / `npm run <script>` / `node scripts/<file>` | script 在 `package.json` 存在；脚本路径存在；不把占位符示例（含 `<`、`...`、`$`）当命令 | 存量基线；新增即红 |
| `lint:doc-api` | 生成端点清单 ↔ `api-spec.md` + `client/src/services/endpoints.ts` + 路由分发器 | 前端/后端各自与清单一致；`api-spec` 声明的关键路径不指向不存在路由；明确“已移除”的路径不得再次出现为可用 | 生成清单上线后基线清空；历史人工附录移除 |
| `lint:doc-tauri` | `client/src-tauri/src/lib.rs` `generate_handler!` ↔ `api-spec§2`/生成清单 | 命令名双向一致；未注册命令不得在文档标为可用 | 存量 14 个缺口方向由生成清单直接修正 |
| `lint:doc-config` | `configuration.md` 等配置文档中的 env 键/JSON/YAML 块 ↔ `.env.example`、配置 schema、`startup.yaml`/`governance.json` | 文档中出现的 `KEY` 必须在事实源或代码读取点存在；JSON/YAML 示例必须可解析且符合 schema（或显式标为“示例片段”） | 旧 `PORT`/`bash_exec` 已清理；基线锁新增 |
| `lint:doc-tools` | `TOOLS.md`、`工具参考/index.md`、`工具参考/**` ↔ 工具注册表/工具名快照 | 文档声明的工具名必须存在；工具参考索引链接全部存在；覆盖度按 `documented/total` 输出并登记“允许未收录”而不是写“所有工具” | 先修正虚假“全部工具”措辞；覆盖率作为报告/棘轮；后续逐批补 |
| `lint:readme-tree` | `README.md` / `README.zh-CN.md` 结构树块 ↔ 实际顶层目录/白名单 | 树块为生成块或与目录清单集合一致；中英同步 | 现有树已纠正；纳入 `doc-gate.yml` |
| `lint:doc-generated` | 所有 `GENERATED` 块与 `docs/generated/**` | 重跑生成器零 diff；禁止在生成块内手改 | 配合 `docs:check` |

### 4.2 在现有门禁上的增强（不新建同名能力）

1. **`lint:doc-code`**：保留现有 48 条断言（截至 2026-12-25），只对“已真实发生过漂移 + 高风险常量”追加断言；断言表每条必须有 `id/why/code/docs`，新增断言同批加单测负例。避免把自然语言正文变成脆弱的全文正则。
2. **`lint:doc-alias`**：继续只负责“规则文档里的导入别名可解析”，不扩展成通用文档检查器。
3. **`check-readme-links.ts` / `check-readme-counts.ts`**：README 侧继续保留结构指纹与计数检查；`lint:doc-links` 不替代它们。
4. **`lint:gate-parity`**：新增门禁必须在 `package.json#ci` / `doc-gate.yml` 中有对应执行项，否则该门禁自身会拦住“新增脚本没接入 CI”的漂移。
5. **门禁自证（必须）**：每个新增检查器必须带至少 1 条“合成违规样例必须失败”的测试（沿用 `app/tests/gates/skipRegistry.test.ts` 的 R8-S0 做法），并断言扫描到的文件数/站点数 > 0，防止路径写错导致“0 站点假绿”。

### 4.3 本地与 CI 分工

```text
pre-commit（快，≤5s，仅暂存/变更文件）
  ├─ 已有：架构/infra/状态词/证据等（不重复）
  ├─ 新增：lint:doc-links --changed、lint:doc-commands --changed
  └─ 若改 generated 源：docs:check --changed（或在 CI 阻断）

doc-gate.yml（全量，无 paths-ignore）
  ├─ 已有：lint:doc-code / lint:doc-alias / lint:invariants / lint:fix-evidence / lint:workflows /
  │         lint:status? / lint:support-levels / readme-counts / readme-links / ...
  └─ 新增：lint:doc-links / lint:doc-commands / lint:doc-api / lint:doc-tauri /
            lint:doc-config / lint:doc-tools / lint:readme-tree / docs:check

release freeze（发版检查清单）
  └─ doc-drift 基线清零（或仅允许带到期日例外）；关键文档 owner 已复核
```

> 注意：`ci.yml` 对 `.md` / `docs/**` / `.trae/**` 有 paths-ignore，纯文档改动依靠 `doc-gate.yml`；新增文档门禁必须明确挂到 `doc-gate.yml`，否则改了文档但门禁不跑。同时检查 `package.json#ci` 的 `lint:gate-parity` 口径。

---

## 5. 基线/棘轮机制（先止新增，再逐步清零）

对历史存量文档问题，直接全量修复成本高且易引入二次漂移；采用与 `lint:state-ratchet`、`lint:composition` 同哲学：

- 基线文件（拟）`.trae/architecture/doc-drift-baseline.json`：
  ```json
  {
    "version": 1,
    "checks": {
      "doc-links": { "app/docs/old-a.md:3": "旧链接" },
      "doc-commands": { "app/docs/legacy.md: bun run foo": "旧脚本" },
      "doc-api": { "api-spec.md: §3.35 手写附录": "待生成器替代" }
    }
  }
  ```
- 规则：
  1. **只减不增**：新增未登记违规 ⇒ exit 1；基线条目修复后必须删除，否则 `--check` 提示下调（锁定成果）。
  2. **更新需理由**：`bun run docs:baseline --update --reason "<理由>"`，CI diff 显示新增条目；禁止开“自动刷新基线”开关。
  3. **到期日/负责人**：每个基线命名空间或高风险存量条目登记 `owner`/`expiresAt`（沿用 `scripts/layer-exceptions.json` 模式）；过期未清 ⇒ 阻断。
  4. **生成物无基线**：`docs:check` 生成块不一致必须直接修事实源/重生成，不允许豁免。
- **首期基线策略**：
  - 先把 `lint:doc-links` 存量压到 0（本次已清掉 12 处 app/docs 断链；全仓扫描若发现少量历史保留基线）；
  - `doc-api`/`doc-tauri`/`doc-config`/`doc-tools` 先以“存量登记 + 新增加红”上线，同时在两周内用生成清单替换 `§3.35/§3.36` 等手工大表；
  - 生成器上线后清理对应基线。

---

## 6. 人员与流程治理（补充机器门禁覆盖不到的 C 层）

机器检查只能防“可验证事实”；设计取舍、限制条件、排障经验仍需人维护：

1. **文档 ownership 注册表**（拟 `.trae/docs/doc-ownership.json`）：
   - 仅登记高风险/入口文档（`api-spec.md`、`README*.md`、`app/docs/快速入门/**`、`配置与安全/configuration.md`、`TOOLS.md`、`工具参考/**`、`.trae/rules/**`）；
   - 字段：`doc`、`sources`（代码 glob，如路由文件、`ENDPOINTS`、`lib.rs`、`.env.example`）、`owner`、`reviewCadence`。
2. **过期预警（非初始阻断）**：
   - 脚本 `doc:stale` 对比 `git log -1`：当 `sources` 在文档最后修改之后发生变更时，输出“疑似过期”清单；
   - 先在 release/nightly 或 PR 注释告警跑（不阻塞日常开发），稳定后再把“发布阻断”纳入 `doc:stale --release`；
   - 避免一开始按代码行变更就强绑文档（噪声大，会被绕过）。
3. **提交/评审规范**：
   - PR 模板增加 3 项：改了什么事实源、是否运行 `bun run docs:check`（或受影响门禁）、是否更新/归档旧文档；
   - 同一提交更新文档与代码（尤其新增/删除接口、脚本、配置键、工具、文档移动）；
   - 新增文档必须登记到文档所有权或至少被 README/app docs 索引链接，防止孤儿文档；
   - 变更日志/版本号沿用现有 `versioning.md` + `sync-version.ts`。
4. **发布冻结检查**：
   - 发版前运行统一命令（拟 `bun run doc:release-check`）：全部文档门禁 + 基线未过期 + 关键文档 owner 复核记录；
   - 任何 P0 文档阻断不允许“发版说明里口头解释”代替修复；已知限制必须变为事实源注释或文档条目（有 owner/复审条件）。

---

## 7. 分阶段落地计划

### Phase 0（发版前止血，1–2 天）

1. 将审计中的一次性检查固化为脚本与测试：
   - `lint:doc-links`（全仓 Markdown 本地链接；含 code fence/占位符跳过与时区无关的路径解析，跨平台分隔符测试）；
   - `lint:doc-commands`（`bun run` / `node scripts/...` 引用存在性）；
   - `readme-tree` 结构树对拍/生成；
   - `lint:doc-tools`（`TOOLS.md` / `工具参考/index.md` 链接与工具名存在性；修正“所有工具”类措辞）。
2. 把上述门禁接入 `app/package.json`、`doc-gate.yml`、pre-commit（快检），并更新 `lint:gate-parity` 登记。
3. 清理 `docs:gen` 临时的手工补录（`api-spec §3.35/§3.36`）并建立端点/ Tauri 生成器原型。

**验收**：新增 4 个检查命令 exit 0；对每个检查器有合成违规样例测试；在干净树上 CI 通过；故意制造断链/错误脚本引用/错误命令名会被阻断。

### Phase 1（1 周，消除最大双源）

1. `docs:gen` 统一生成器：
   - `.trae/docs/generated/endpoint-inventory.md`：客户端 `ENDPOINTS` × 后端路由 × `api-spec` 对拍；
   - `.trae/docs/generated/tauri-commands.md`：从 `lib.rs` 生成；
   - `docs:check` 接入 `doc-gate.yml`。
2. `api-spec.md` 瘦身：删除手工全量路径大表，仅保留契约说明并引用生成清单；所有“❌/已移除/默认关闭”状态可核对。
3. `lint:doc-config`：配置文档 env/JSON/YAML 与 `.env.example`/schema 对拍；补 `configuration.md` 与 `StartupConfig`/`ModuleDefinitions` 的映射断言。

**验收**：`api-spec` 与代码端点/ Tauri 命令零人工对拍缺口；新增路由/Tauri 命令未登记 ⇒ 自动失败；`docs:check` 零 diff。

### Phase 2（2–3 周，从“防增量”到“持续收敛”）

1. `lint:doc-tools` 覆盖度棘轮：先输出“未收录工具”列表并登记 allowlist，逐批补文档；禁止用“所有工具”反向承诺。
2. 文档 ownership + `doc:stale` 预警；发布清单加入 `doc:release-check`。
3. 将 `lint:doc-links` / `doc-commands` / `doc-api` / `doc-tauri` 的存量基线按 owner 到期日收敛到 0；在 `lint:gate-parity` 与 `doc-gate.yml` 中固化。
4. 复盘：统计“漂移被发现的时间点”（PR/CI/发版/审计）并每季度复查扫描面覆盖（新增目录/新增文档类型是否自动纳入扫描根）。

---

## 8. 风险、反模式与边界

| 风险/反模式 | 对策 |
|---|---|
| 生成器把错误事实/空列表写进文档（假绿） | 生成器必须断言输入源非空/扫描文件数 > 0；空集视为失败并列出扫描根；CS06 禁止编造 |
| 正则解析路由/命令太脆，语法一变就漏扫 | 首期对未知语法 **fail loud**；关键事实逐步迁到显式导出清单；检查器带合成样例自证 |
| 文档门禁过多导致 PR 噪音，开发者绕过 | A 层生成、B 层仅查“可验证事实”；基线与 allowlist 限制阻断面；pre-commit 只跑快检；告警类（stale）不阻断日常 |
| 用 `--update` 一键洗白漂移 | `--update` 必须 `--reason`（沿用 state-ratchet 约定），基线条目只减不增 + 到期日/owner；生成块禁止手动改 |
| 中文/英文文档漂移（只改一侧） | README 沿用 RM01–RM08 + `check-readme-links` 结构指纹；其他双语页面维护 key/链接/代码块结构检查或明确单语归属 |
| 生成物改变文档语料计数 | 生成物放 `.trae/docs/generated/` 或同批 `gen:status`；CI `lint:status` 兜底 |
| 文档移动/命名破坏别名与链接 | `lint:doc-links` + `lint:doc-alias` 双检查；移动文档走“同提交改链接”规则 |
| 把人工叙事强行生成 | 只生成 A 层事实清单；C 层保持人工 + ownership/评审，不伪造解释 |

---

## 9. 需要拍板的决策点（建议默认）

| 决策 | 建议默认 |
|---|---|
| 生成物存放位置 | `.trae/docs/generated/`（不计入 `app/docs` 语料；由 `doc-gate`/release 引用）；用户文档只保留链接与说明 |
| 端点清单解析方式 | 首期 AST/结构化提取 + 未知语法 fail loud；二期如需彻底稳定，引入代码侧 `route manifest` 唯一事实源 |
| 基线是否允许新增条目 | 默认不允许；确需登记必须 `--reason` + owner + expiresAt，并在 PR 中单独说明 |
| `doc:stale` 是否日常阻断 | 先告警（nightly/PR comment），稳定后仅 release 阻断，避免高频误报 |
| 工具参考是否强制 82 个工具全有独立页 | 不强制每个工具独立页；要求“已链接工具必须真实、口径不虚假、覆盖率可见并逐步收敛” |

---

## 10. 落地检查清单（可直接复制到后续 issue）

- [ ] `scripts/doc-drift/`（或等价目录）新增检查器：links / commands / api / tauri / config / tools / readme-tree / generated。
- [ ] 每个检查器含正例 + 合成违规负例测试（防假绿）。
- [ ] `app/package.json` 增加 `docs:gen`、`docs:check`、`lint:doc-*` 脚本；`lint:gate-parity` 登记。
- [ ] `.github/workflows/doc-gate.yml` 接入全部新门禁；pre-commit 接入快检。
- [ ] `.trae/architecture/doc-drift-baseline.json` 与更新脚本（`--update --reason`，到期/owner）。
- [ ] `api-spec.md` 移除手工全量附录，引用 `.trae/docs/generated/endpoint-inventory.md` 与 `tauri-commands.md`。
- [ ] `app/docs/配置与安全/configuration.md` 示例通过 schema/解析校验；`.env.example` 与文档键集对拍。
- [ ] `TOOLS.md`/`工具参考/index.md` 去掉“全部工具”虚假口径，覆盖度可见并登记 allowlist。
- [ ] README 结构树同步生成/对拍，中英文结构指纹继续通过。
- [ ] 新增文档门禁更新 `.trae/rules/coding-standards.md` / `readme-maintenance.md` 引用（如需要，保持规则计数一致）。
- [ ] 发版前运行 `doc:release-check` 并记录结果到发布记录；基线清零或有到期日例外。

---

## 11. 实施记录（2026-12-25）

Phase 0–2 已完成首版落地（后续按实际运行继续收敛存量基线）：

- **脚本**：
  - `scripts/doc-drift/core.ts`：扫描/链接/命令/基线公共逻辑（支持 `DOC_DRIFT_REPO_ROOT` 夹具）
  - `scripts/doc-drift/check.ts`：`links` / `commands` / `api` / `tauri` / `config` / `tools` / `readme-tree` / `all` / `baseline`
  - `scripts/doc-drift/generate.ts`：生成 `.trae/docs/generated/endpoint-inventory.md` 与 `tauri-commands.md`
  - `scripts/doc-drift/stale.ts`：依据 `.trae/docs/doc-ownership.json` 的 `doc:stale` 过期预警（默认告警，`--release` 阻断）
- **命令（`app/package.json`）**：`docs:gen`、`docs:check`、`doc:baseline`/`docs:baseline`、`lint:doc-links`、`lint:doc-commands`、`lint:doc-api`、`lint:doc-tauri`、`lint:doc-config`、`lint:doc-tools`、`lint:readme-tree`、`lint:doc-drift`、`doc:stale`、`doc:release-check`（含 `doc:stale --release` 过期阻断）。
- **CI/本地**：`.github/workflows/doc-gate.yml` 接入 `docs:check` 与各 `lint:doc-*`；`app/package.json#ci` 接入 `docs:check`/`lint:doc-drift`；`release.yml` 发版 tag 的 lint-test 接入 `doc:release-check`（checkout 使用 `fetch-depth: 0` 供 `doc:stale` 比较历史）；`app/scripts/setup-git-hooks.ts` 的生成物门禁列表接入 `lint:doc-drift`。
- **基线/生成物**：`.trae/architecture/doc-drift-baseline.json`（历史归档断链/旧命令存量，只减不增；`--update --reason` 才可收编）；`api-spec.md` 移除 §3.35/§3.36 手写端点附录，改为引用生成物；`TOOLS.md` 任务工具章节改为实际 `task_list`/`task_output`/`task_stop`。
- **自证测试**：`app/tests/scripts/docDrift.test.ts`（链接/命令/基线差分/Tauri 解析/配置/工具/README 树合成违规夹具；含工具覆盖度棘轮负向用例）。
- **Phase 2 收敛**：
  - 修复活跃文档中的过时脚本名（清理缓存/配置校验/迁移/打包/依赖检查等）为现行 `bun pm cache rm`、`modules:migrate`/`modules:validate`、`test:coverage`、`lint:arch`、`typecheck` 等；并修复最后 3 条历史 spec 中的失效命令（benchmark 脚本迁至 `app/tests/knowledge/`、`security-scan` 实际脚本、旧 `verify:docs` → `lint:doc-alias`）；`lint:doc-commands` 基线从 15 清零为 0。
  - `lint:doc-tools` 增加工具文档覆盖度棘轮：按 `app/prompts/zh-CN/tool-descriptions.json` 为其余 62 个内置工具在 `TOOLS.md` 补齐标题/摘要，覆盖度达 82/82，基线清零；新增工具未写文档仍直接阻断。
  - `lint:doc-links` 历史 `.trae/specs` 断链 198 条清零：140 条按唯一文件名重定向、26 条按路径后缀评分重定向、10 条修复相对前缀（含 dev_docs 本机面）、22 条已删除/归档目标转为纯文本引用；当前活跃文档与归档文档均 0 断链，links/commands/tools 三条基线均为 0。
  - README/README.zh-CN/API.md 已刷新（`doc:stale` 清零，`doc:release-check` 含 `doc:stale --release`）。
