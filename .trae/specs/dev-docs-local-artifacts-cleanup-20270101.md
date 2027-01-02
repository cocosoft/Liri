# dev_docs / 本地资料与仓库边界清理方案（2027-01-01）

- 状态：📐 待执行（需与所有活跃分支/并行会话协调；**历史重写需用户明确批准**）
- 关联：Issue #2959、文档治理方案 [documentation-governance-20270101.md](documentation-governance-20270101.md) DG04、规则减负 [rule-corpus-cleanup-20270101.md](rule-corpus-cleanup-20270101.md)
- 背景：`dev_docs` 被长期跟踪并已推送到远端，违反“仅本地、不提交公开仓库”的用户裁定；同时出现规则文件未跟踪但被 AGENTS 引用等仓库卫生问题。

---

## 1. 现状（只读核实，2027-01-01）

- `dev_docs` 在本地 `HEAD` 与本地记录的 `origin/main` 中各跟踪 **1118 个文件**；磁盘仍有 **2885 个本地文件**；当前工作区有 1118 条未提交 `D dev_docs/...`（另一方可能正在清理，不能覆盖/删除本地文件）；
- `.gitignore` 多次写 `dev_docs/*`，并附有 2026-10-10 裁定注释，但 `.gitignore` 不处理已跟踪文件；近期提交（如 `9a412ad0e4`、`f6ff431f8a`、`f7a3570022`、`0d89fc5043`、`ad7ba8d5b1` 等）仍新增过 `dev_docs` 文件；
- `output/` 本地 1931 文件、tracked 0（符合本地资料边界）；`dev_docs/error_repairs` tracked 0；
- 本地存在分支显著分叉/并行会话；曾出现清理提交未同步到所有活跃分支；
- `.trae/rules/local-first-boundary.md` 当前未被 Git 跟踪（`??`），但 `AGENTS.md` 已引用为规则；需确认是否并行会话尚未提交，避免规则“索引有、仓库无”；
- 受跟踪 `.jsonl` 仅架构证据日志等（`.trae/architecture/archive/evidence-detail.jsonl`、`.trae/architecture/fix-evidence-log.jsonl`），不在本专项直接处置；敏感名启发式未直接发现 `.env`/私钥，但 dev_docs 历史暴露需单独评估。

---

## 2. 目标与红线

### 目标

- 所有活跃分支/远端不再跟踪 `dev_docs/**`，本地文件完整保留；
- CI 不可绕过地阻止新增/重新跟踪 `dev_docs` 与本地资料（`output`/日志/备份等）；
- 规则/文档/AGENTS 表述一致：`dev_docs` 本地草稿、禁止提交；长期方案放 `.trae/specs`；
- 评估并（经用户批准后）清除公开 Git 历史中的 dev_docs；如含敏感信息按安全流程处置；
- 规则文件（如 `local-first-boundary.md`）与 AGENTS 引用保持一致。

### 红线

- 不删除/覆盖本地 `dev_docs`、`output` 或用户数据；只做 untrack（`git rm --cached`）时不删磁盘文件；
- 不在没有备份/协调时执行历史重写/强推；
- 不因清理泄露敏感信息（审查提交信息/PR/Issue 不粘贴隐私内容）；
- 不触碰无关并行会话的未提交改动。

---

## 3. 任务拆分

### DD-0 盘点与协调

- 确认当前 1118 条 `D dev_docs` 的来源/所有者，暂停覆盖；记录本地 2885 个文件清单与敏感内容扫描（只读、不打印敏感值）；
- 列出所有活跃本地/远端分支及跟踪 `dev_docs` 的状态（`main`、`integrate/ptc-into-main`、远端分支、tag、PR refs）；
- 检查 `.gitignore`、CI、pre-commit、AGENTS/rules 中的 `dev_docs` 引用（37 处）并分类。

### DD-1 所有活跃分支 untrack（保留本地文件）

- 在目标分支执行 `git rm -r --cached dev_docs`（不删除工作区文件）；提交独立 commit，信息说明“仅停止跟踪本地资料，本地文件保留”；
- 验证：`git ls-files dev_docs` 为空；`git status` 不再显示 dev_docs 跟踪项；磁盘 `dev_docs` 文件仍在；
- 同步所有活跃分支/远端；合并旧分支前检查是否会重新引入（必要时 rebase/合并后再执行 untrack，或加门禁拒绝）。

### DD-2 CI 硬门禁

- 新增 CI job（非 pre-commit only）：`git ls-files dev_docs` 非空 ⇒ 失败；提交/PR diff 包含 `dev_docs/**` ⇒ 失败；同时覆盖本地资料目录（`output/`、`.screenshots`、日志/备份等按清单）；
- 门禁接入 `app/package.json`/`.github/workflows/ci.yml` 与 `lint:gate-parity`；负向自证（提交 dev_docs 时红）；不依赖可被 `--no-verify` 绕过的 hook；
- 在 AGENTS/rules 文档中写明硬规则（唯一权威位置，DG04）。

### DD-3 规则与索引修正

- 规则内所有“写 dev_docs/error_repairs 回退”表述明确为“仅本地草稿、禁止提交；长期方案进 `.trae/specs`”；`development-workflow.md:72` 已补，其余按清单同步；
- 处理 `.trae/rules/local-first-boundary.md`：确认由创建者提交并纳入跟踪/AGENTS 索引；若属待实现草稿，则补齐评审/状态，不得让 AGENTS 引用未跟踪规则；
- 检查 spec/README/文档链接中的 dev_docs 引用：不得依赖本地文件作为入库必读；必要内容转移到 `.trae/specs`/`.trae/docs` 并同步链接；
- 清理 `.gitignore` 中重复/过期评论（保留清晰 `dev_docs/*` + 说明），避免继续矛盾。

### DD-4 历史暴露评估与清理（需用户批准）

- 扫描历史中的 `dev_docs` 内容类型：内部设计/日志/路径/凭据/用户隐私/第三方代码；形成敏感度报告（不把敏感内容写进公开 Issue/commit）；
- 若决定清除历史：制定 `git filter-repo`（或 BFG）方案，覆盖所有活跃分支/tags/PR refs，强推后通知协作者重新克隆；评估 GitHub 缓存/PR 残留与必要支持请求；如含密钥则立即轮换；
- 若暂不重写历史：明确记录风险、访问控制/仓库可见性影响及后续决定时间；禁止只做一次删除提交就宣称“已彻底清理”。

### DD-5 验证与持续防护

- 验证所有活跃远端分支 `git ls-files dev_docs` 为空；CI 负向测试通过；本地文件完整；文档门禁/链接不回归；
- 定期审计（每次发布/月末）`git ls-files` 本地资料目录、`.gitignore` 与 AGENTS/rules 表述一致性；
- 在文档治理 DG04 的度量中记录“本地资料 tracked 数 = 0”。

---

## 4. 验收与回滚

- 验收：`git ls-files dev_docs` 在本地与所有活跃远端分支为 0；本地 `dev_docs`/`output` 文件保留；CI 新增 `dev_docs` 必红；规则/AGENTS 表述一致；`local-first-boundary.md` 引用/跟踪状态合法；历史处置有用户批准的明确结论或延后记录。
- 回滚：untrack 提交可通过恢复索引/回退 commit 复原（不涉及本地文件删除）；CI 门禁必须保留（即使回滚跟踪也不能取消门禁）；历史重写不可轻率回滚，必须按批准方案。

---

## 5. DD-4 历史暴露评估与处置决定（2027-01-02，#2959）

- **当前状态核验**：`git ls-files dev_docs` = 0、`git ls-files output` = 0；本地 `dev_docs` 4003 文件保留；全部远端分支（`origin/*`）均不再跟踪 `dev_docs/**`；`lint:local-docs` 通过（dev_docs/output/.screenshots 无 Git 跟踪）。
- **CI/规则**：`scripts/lint-local-docs.ts` 已接入 package.json#ci 与 pre-commit（gate-parity 覆盖），非 git/检查失败 fail-closed；`.trae/rules/local-first-boundary.md` 已跟踪（另见 #2966 的规则引用门禁）。
- **历史曝光扫描（只读、不输出内容）**：遍历 `git rev-list --objects --all -- dev_docs` 的 **10857** 个对象（2025 个触及 dev_docs 的提交），扫描其中 ≤1MiB 的 **2489** 个文本 blob；模式计数：
  - 私钥头 `-----BEGIN … PRIVATE KEY-----`：2 个 blob（均来自同一份「自动沉淀PEM私钥脱敏修复方案」文档的示例行，非真实私钥材料）；
  - AWS key / GitHub token / GitHub PAT / `sk-` key / Slack token / `password=` 赋值：0。
- **结论与风险**：未发现高置信度硬编码密钥/令牌；历史中仍包含内部设计与日志类 dev_docs 文档（可能含内部路径/实现细节），属于**内部资料暴露风险**而非凭据泄露。
- **处置决定**：**暂不重写历史**（`git filter-repo`/BFG 强推属不可逆且需用户明确批准）；建议仓库保持私有/限制可见性，后续如需公开再按批准方案清除历史并轮换任何届时确认的凭据。复核到期：**2027-06-30**。
- **验证**：`bun run lint:local-docs` ✅；`git ls-files dev_docs` / `git ls-files output` 均为 0；远端分支扫描 0 命中。
