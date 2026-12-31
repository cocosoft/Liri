# Shell 工具统一方案（Bash / PowerShell）

> **状态**：✅ 已实施完成（2026-12-31 按 D1–D5 落地共享 shell 层；真机 smoke 与架构/状态字面量门禁通过）
> **日期**：2026-12-31
> **范围**：`packages/tool-runtime/src/tool-runtime/bash/`、`packages/tool-runtime/src/tool-runtime/PowerShellTool/`、`packages/tool-runtime/src/tool-runtime/shell/`（新增共享层）、`packages/infra/src/security/readOnlyCommands.ts`、`app/src/tools/`（工具描述/提示词装配）、相关测试
> **目标**：用**一份统一 Shell 契约 + 一套共享安全/错误策略 + 两个平台适配器**收口 BashTool 与 PowerShellTool，解决 Windows 下 shell 语义混淆、安全门自相矛盾、错误分类不稳定和重复建设问题。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让模型和用户在任何平台都能明确知道“当前 shell 是什么、支持什么、被拒为什么、下一步用哪个工具”，并让 Bash/PowerShell 共享同一套执行与策略契约。

**Architecture:** 保留现有 `BashTool` / `PowerShellTool` 工具名作为兼容入口；新增 `packages/tool-runtime/src/tool-runtime/shell/` 共享层，统一 `ShellRequest/Result/PolicyDecision`、shell 能力矩阵、安全规则、错误文案与诊断指标；两个工具只保留平台解析器、实际 spawn/命令执行与工具 schema 适配。

**Tech Stack:** TypeScript、Bun、Node child_process、PowerShell AST/statement parser、现有 `windows-sandbox` / `bashLandlockExec` 基础设施、bun:test / vitest。

**Spec:** 本文档（`.trae/specs/shell-tools-unification-20261231.md`）

## Global Constraints

- 不新增 npm 依赖；优先复用 `packages/infra/src/security/readOnlyCommands.ts`、现有 `bashCommandPolicy` / `bashSecurityGate` / `powerShellReadOnly` / `powerShellStatementParser` 能力。
- 遵守 R04-001：单文件 ≤ 2000 行。当前 `PowerShellTool.ts` 已 2040 行（#2731 已登记）、`BashTool.ts` 1964 行、`bashWindowsSandbox.ts` 1991 行：任何实现任务开始前先按本方案拆出共享/子模块，禁止继续向超限文件堆代码。
- 生产代码禁止 mock 数据（CS04）；错误提示必须基于实际 shell/failureKind，不能编造等价写法。
- 不破坏现有工具名、参数 schema、ToolResult 契约和既有测试；Bash/PowerShell 仍分别保留 `bash` / `powershell` 工具名，不在本方案中合并成单一工具名（可后续评估 `shell` 参数）。
- 任何安全策略放宽（如允许只读 foreach、调整 allowlist）都必须有 AST/解析器检查、拒绝用例和真机回归，不得以“字符串 contains”替代状态/语义判断（CS02）。
- 方案落盘阶段不修改产品源码、不提交 issue、不运行会改动用户数据的命令。

## Review Focus

以下输入/失败模式最容易被实现遗漏，必须在对应任务中补测试：

1. **Windows 下在 `bash` 工具里写 PowerShell 语法**（`Select-Object` / `ForEach-Object` / `Get-ChildItem`）：期望明确提示“当前是 cmd.exe，请改用 powershell 工具/等价 cmd 写法”，而不是 `env_unavailable` 或模糊“命令失败”。
2. **只读 PowerShell 控制流**（`foreach`/`ForEach-Object`、只读统计脚本）：期望只读循环可执行，或给出真正可照抄的替代，不得拒绝后又推荐不可行写法。
3. **重定向/命令替换/写文件**（`>`, `$()`, 方法调用、`Set-Content`）：期望统一 fail-closed，且始终提示 `file_write`/`powershell` 工具等正确替代。
4. **非流式/中止/超时结果**：`aborted`、级联中止、超时、非零退出必须与真实 `tool_error` 区分；aborted 不应被计入工具错误率（#2709 同源问题）。
5. **Windows 沙箱/编码/大输出**：完整性标签 Low、`icacls` 授权、GBK/UTF-8 解码、输出截断不得让同一命令在 bash/PowerShell 表现不一致或把环境问题伪装成命令失败。

---

## 1. 结论与决策

**问题：Bash 与 PowerShell 是否需要单独写方案？**

需要方案，但**不建议写成两套割裂方案**。推荐：

- **一份统一方案 + 两个平台适配器**：共享 shell 契约、安全能力矩阵、错误码/文案、测试矩阵、沙箱与观测；
- Bash/PowerShell 仅在以下差异点各自实现：平台 shell 选择、语法解析器（cmd/posix/PowerShell AST）、提示词里平台专属示例、实际 spawn 参数；
- 如果团队排期必须拆任务，可按“Bash 适配任务 / PowerShell 适配任务”拆分，但先冻结共享契约；不要各自发明 failureKind、错误文案和 allowlist。

分三阶段推进：

| 阶段 | 内容 | 价值 |
|---|---|---|
| P0（先做） | 统一错误分类/提示文案；明确 Windows BashTool=cmd.exe；修 tool description 与提示词；不改放行范围 | 低风险、直接减少模型反复试错 |
| P1（核心） | 抽共享 `shell/` 契约、能力矩阵、只读 allowlist、AST 策略；拆 `PowerShellTool.ts`；统一沙箱/编码/超时/abort | 解决语义漂移、重复代码和文件超限 |
| P2（可选） | 统一执行器抽象；Windows 下检测 PowerShell 语法提前改道 `powershell` 工具；可选 `shell: auto` 参数 | 进一步降低 syntax 自伤，但需独立开关与真机验证 |

---

## 2. 现状与证据

### 2.1 Windows 下 `bash` 名不副实

- `BashTool.ts` 在 Windows 实际通过 `cmd.exe` 执行；修复历史中曾把 PowerShell cmdlet/拼写错误统一归入 `env_unavailable`（#1840，已 closed），但当前工具描述、错误文案和模型提示仍是混合口径；
- 会话实测出现 `'Select-Object' 不是内部或外部命令`、`head/tail/uniq` 等价建议写成 `powershell -Command ...`，而 `bash` 安全门又对 bash 内包 `powershell -Command` 有额外限制（提示口径不统一）；
- `BashTool.ts` 已有 1964 行，`cmdBuiltinHint.ts` / `bashSecurityGate.ts` / `powerShellWrapper.ts` 各自维护一套提示与判定，容易继续漂移。

### 2.2 PowerShell 安全门缺少只读控制流等价能力

- `PowerShellTool.ts` 仅支持单条命令/单条管道，拒绝 `foreach` / `if` / `for` / `while` / `switch` / `try`（代码与工具描述 `:482/:1055`）；
- 实际只读统计脚本被拒后提示“改用管道 / Where-Object”，但对多条件聚合并不等价，导致重复调用（#2711 open）；
- 文件已 2040 行，超过 R04-001，已有 #2731 阻塞。

### 2.3 安全策略与错误契约分散

- Bash 侧：`bashCommandPolicy.ts`（allowlist）、`bashSecurityGate.ts`（复合命令/重定向/变量/命令替换）、`bashScriptSafety.ts`、`powerShellWrapper.ts`；
- PowerShell 侧：`powerShellReadOnly.ts`、`powerShellGateRegistry.ts`、`powerShellStatementParser.ts`；
- 同一类拒绝（`safety_blocked` / `env_unavailable` / `tool_error`）在两边的 code、文案、可操作建议不一致；`failureKind` 在 `ToolUtils`、工具自身、`ToolRegistry` 三层又被不同路径消耗；
- 观测问题相关：#2709 aborted 被计为工具错误、#2713 工具错误率无集中指标、#2710 路径候选缺失；shell 方案需要避免继续制造不可统计的失败类型。

### 2.4 Windows 沙箱与输出基础设施重复

- `bash/bashWindowsSandbox.ts`（1991 行）与 `PowerShellTool/powershellWindowsSandbox.ts`（557 行）各自做完整性标签/授权/命令执行器，存在行为漂移风险；
- 两会话实测 `windows-grant` / `windows-grant-landing-already-low` 高频出现，完整性标签 Low 时 fail-closed；相关历史 #2615/#1841/#1842（closed）需作为回归基线，不应在新方案中退化；
- 大输出截断、编码（cmd GBK / PowerShell UTF-8）、超时、进程树回收、cwd/环境变量在两边尚未共享同一实现。

---

## 3. 统一架构

### 3.1 分层

```
Tool 层（schema / description / 参数适配）
  BashTool（保留 bash 工具名）      PowerShellTool（保留 powershell 工具名）
              \                         /
               v                       v
        shell/ 共享层（本方案核心）
   ┌──────────────────────────────────────────────┐
   │ shellContract.ts  类型/失败码/结果契约        │
   │ shellCapabilities.ts 每个 ShellKind 能力矩阵  │
   │ shellPolicy.ts    只读/写/allowlist/风险判定  │
   │ shellHints.ts     单一错误文案与替代建议       │
   │ shellExecutor.ts  超时/取消/进程树/输出/编码   │
   │ shellDiagnostics.ts 工具失败指标（按 shell/kind）│
   │ windowsShellSandbox.ts 共享 Windows 授权/完整性│
   └──────────────────────────────────────────────┘
              \                         /
               v                       v
 平台适配：cmd/posix 解析器、PowerShell AST 解析器、spawn 差异
```

**目录规划（本方案确定的落点）：**

- 新建 `packages/tool-runtime/src/tool-runtime/shell/`：
  - `shellContract.ts`
  - `shellCapabilities.ts`
  - `shellPolicy.ts`
  - `shellHints.ts`
  - `shellExecutor.ts`
  - `shellDiagnostics.ts`
  - `windowsShellSandbox.ts`
  - `index.ts`
- 保留并瘦身：
  - `bash/BashTool.ts`（目标 ≤ 1200 行）
  - `bash/bashCommandPolicy.ts`（改为共享 policy 的 cmd/posix 适配或薄转发，避免双份 allowlist）
  - `bash/bashSecurityGate.ts`（平台语法 parser + 调共享 policy）
  - `bash/cmdBuiltinHint.ts` / `bash/pathNotFound.ts`（文案生成器迁移到 `shellHints.ts`，可保留兼容导出）
  - `bash/powerShellWrapper.ts`（改为调用共享 PowerShell 校验，不再独立判定）
  - `PowerShellTool/PowerShellTool.ts`（先按 #2731 拆 <2000，目标 ≤ 1000）
  - `PowerShellTool/powershellWindowsSandbox.ts`（改为适配 `windowsShellSandbox.ts`，保留薄封装兼容测试）
  - `PowerShellTool/powerShellReadOnly.ts` / `powerShellStatementParser.ts`（对外暴露统一 `ShellPolicy` 判定接口）

### 3.2 统一契约草案

`packages/tool-runtime/src/tool-runtime/shell/shellContract.ts`：

```ts
export type ShellKind = 'posix-bash' | 'windows-cmd' | 'powershell' | 'pwsh';

export type ShellFailureKind =
  | 'success'
  | 'safety_blocked'
  | 'permission_denied'
  | 'env_unavailable'
  | 'not_found'
  | 'tool_error'
  | 'timeout'
  | 'aborted'
  | 'expected_nonzero_exit';

export interface ShellRequest {
  shell: ShellKind;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

export interface ShellCapability {
  shell: ShellKind;
  displayName: string;
  supportsPipelines: boolean;
  supportsControlFlow: 'none' | 'pipes-only' | 'readonly-ast' | 'full';
  supportsRedirection: boolean;
  supportsCommandSubstitution: boolean;
  supportsPosixBuiltins: boolean;
  supportsPowerShellCmdlets: boolean;
}

export interface ShellPolicyDecision {
  allowed: boolean;
  failureKind: ShellFailureKind;
  code: string;             // 稳定机器码，如 bash_cmd_mismatch / redirect_denied / ps_foreach_readonly
  message: string;          // 面向模型，必须包含真实 shell 与可执行下一步
  replacementTool?: 'powershell' | 'bash' | 'file_read' | 'file_write' | 'grep' | 'glob';
  normalizedCommand?: string;
}

export interface ShellExecutionResult {
  shell: ShellKind;
  status: 'success' | 'error' | 'aborted' | 'timeout';
  failureKind: ShellFailureKind;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  metadata?: Record<string, unknown>;
}
```

**要求：**

1. `failureKind` 由 `shellPolicy` / `shellExecutor` 产生一次，工具结果与持久化事件不再二次猜测；
2. `message` 由 `shellHints` 按 `(shell, code)` 生成，禁止在 `BashTool`/`PowerShellTool` 内联第二份文案；
3. `aborted` 保持非工具错误语义（`status='aborted'`、不计入 `toolErrorCount`，与 #2709 对齐）；
4. `env_unavailable` 仅用于真实依赖缺失（如 python 未安装）；shell 用错/语法不兼容使用 `tool_error` + `code=wrong_shell/syntax_mismatch`。

### 3.3 Shell 语义与能力矩阵

| 能力/场景 | posix-bash | windows-cmd | powershell | pwsh |
|---|---|---|---|---|
| 实际执行器 | bash | cmd.exe | powershell.exe | pwsh.exe |
| POSIX 工具 (`head`/`grep`/`wc`) | 支持 | 不支持（明确提示改用 powershell 工具或 cmd 等价） | 由 PowerShell 实现/不可用提示 | 同 powershell |
| PowerShell cmdlet (`Get-ChildItem`/`Where-Object`) | 不支持，提示改用 powershell 工具 | 不支持，提示改用 powershell 工具 | 支持（只读白名单） | 支持 |
| 管道 `\|` | 支持只读链 | 支持只读链 | 支持只读链 | 支持 |
| 控制流 `foreach/if/for/while/switch/try` | 按 bash 安全规则 | 拒绝（需拆命令/脚本） | 只读 AST 允许（P1 实现；见 T4） | 同 powershell |
| 重定向 `>`/`>>`/`<` | 拒绝或仅只读策略例外（见决策 D2） | 拒绝 | 拒绝 | 拒绝 |
| 命令替换 `$()`/反引号 | 拒绝 | 拒绝 | AST 只读白名单判定 | 同 powershell |
| 写入文件 | 必须 `file_write`/`file_edit` | 同左 | 同左 | 同左 |
| 默认 shell 选择 | 平台真实 bash | `bash` 工具在 Windows 的实际实现（需明确） | 显式选择 powershell 工具 | 显式选择 powershell 工具 |

**关键决策：**

- **D1（工具入口）**：本方案不新增/合并工具名；保留 `bash` 与 `powershell` 两个工具名。`bash` 在 Windows 的真实语义在 description/所有错误文案中明示为 **cmd.exe**，禁止暗示它支持 PowerShell cmdlet；模型需要 PowerShell 时必须调用 `powershell` 工具。
- **D2（重定向）**：默认继续拒绝 `>`/`>>`/`<`（保持现有安全边界，防止绕过 file_write 与沙箱）。错误文案直接给出 `file_write` 或 `powershell`/`bash` 正确替代；不把重定向加入 P0 放行。
- **D3（PowerShell foreach）**：P1 只支持**只读** `foreach`/`ForEach-Object`（AST 检查只允许只读 cmdlet、无文件写入/外部进程/变量赋值/网络），写操作/未知 cmdlet 一律拒绝；不支持的脚本提供“用 python/node 脚本工具或拆多次命令”的明确提示。
- **D4（allowlist）**：统一以 `readOnlyCommands.ts` 为只读基线；`gh` 只读子命令继续走 #2613 修复的条目；`officecli` 不作为 shell 白名单默认放行（正确路径是 office MCP/工具，错误文案明确说明）；`unzip`/`taskkill` 等写/进程控制命令需要审批或专用工具，不盲加 allowlist。
- **D5（自动改道）**：P2 才考虑在 `BashTool` 检测到 PowerShell cmdlet 时提前直接提示/改道 `powershell` 工具（需开关）；P0/P1 先通过**准确文案 + shell 语义**降低误用，不做隐式执行器切换，避免安全边界变化。

### 3.4 统一安全策略

`shellPolicy.ts` 输入 `(ShellKind, command)` 返回 `ShellPolicyDecision`，内部复用现有只读命令表与解析器：

1. **第一层：语法/平台识别**
   - Windows cmd 下识别 PowerShell cmdlet（`Select-Object` / `Where-Object` / `ForEach-Object` / `Get-ChildItem` / `Set-Content` 等）与 POSIX 内置命令（`pwd`/`head`/`grep`...），返回 `code=wrong_shell`、`replacementTool='powershell'`、真实 shell 说明；
   - 拼写/未知命令返回 `tool_error`（非 `env_unavailable`），附 `where <cmd>` 或 `file_read/grep` 指引；
   - 真实缺失依赖（如 `python` 不存在）才返回 `env_unavailable`。
2. **第二层：危险构造**
   - 重定向、命令替换、反引号、变量拼接、后台执行、复合命令写入：统一拒绝并返回 `safety_blocked`；
   - 只在允许的只读链（`&& || | ;`）内放行；用于修改系统状态的命令族（WMI/CIM、`taskkill`、`del`、`rm` 等）按现有策略拒绝并给专用工具替代；
   - PowerShell 使用现有 `powerShellStatementParser`/`powerShellReadOnly` 做 AST/只读校验；Bash/cmd 使用现有 `bashSecurityGate` 语义解析，二者只负责平台语法，不各自维护白名单。
3. **第三层：allowlist**
   - 单一事实源：`packages/infra/src/security/readOnlyCommands.ts`；`shellPolicy` 只做平台差异映射（例如 cmd 不认 `pwd`、PowerShell 不认 `head`）；
   - 对每个拒绝项输出稳定 `code`，供提示、诊断指标和回归测试断言。
4. **错误提示生成**（`shellHints.ts`）：
   - 输入：`ShellKind`、`ShellPolicyDecision.code`、可选命令/path/环境信息；
   - 输出必须包含：当前 shell 真实名称、被拒原因、**一条可执行替代**（对应工具名，不伪造等价命令）、若无法替代则明确说明限制；
   - 禁止再出现“在 bash 里写 powershell -Command”这类矛盾提示；若需 PowerShell，提示直接调用 `powershell` 工具；
   - `cmdBuiltinHint.ts` / `pathNotFound.ts` / `PowerShellTool` 旧文案全部改为调用统一生成器（保留旧导出兼容测试或逐步替换）。

### 3.5 执行、沙箱与输出统一

`shellExecutor.ts` + `windowsShellSandbox.ts`：

- 共享执行生命周期：spawn → 超时计时器 → AbortSignal → 杀进程树（Windows Job/`taskkill` 逻辑复用现有实现）→ settle 清理 timer/listener；
- 共享输出：统一 UTF-8 优先 + GBK 兜底解码（cmd/PowerShell 编码差异仅在适配器设置），统一 `bashOutputTruncate` 风格截断上限与“输出已自动截断，不要用 head/tail”提示；
- 共享 cwd/环境变量注入；`cwd` 参数与 `cd` 前缀语义一致；
- 共享 Windows 沙箱：把 `bashWindowsSandbox` 中 grant/restore/完整性自检的通用部分抽到 `windowsShellSandbox.ts`，`powershellWindowsSandbox` 改为薄适配；保留 #2615/#1841 的 Low 完整性判定/修复语义，`icacls` 超时返回可操作错误而非静默失败；
- `ShellExecutionResult` 统一 `aborted` 与 `timeout`；`expected_nonzero_exit`（测试/类型检查非零）不计工具故障（避免模型重试）；
- 失败指标：`shellDiagnostics.ts` 记录 `shell_kind`、`tool_name`、`failure_kind`、`code`、duration；接入 #2713 的工具错误指标（aborted 单列）。

### 3.6 提示词与工具描述

- 新增/维护单一工具说明片段（由 `shellCapabilities` 生成或共享常量）：
  - Windows：`bash` 工具实际运行 `cmd.exe`；**不要把 PowerShell cmdlet 写进 bash**；需要 PowerShell 请用 `powershell` 工具；
  - 重定向/写文件：使用 `file_write`/`file_edit`；只读优先 `file_read/grep/glob`；
  - 输出自动截断，不要管道 `head/tail`；cmd 无 POSIX 工具时给出可用替代或明确不可用；
  - PowerShell 支持单条管道及（P1 后）只读 foreach 的具体范围，避免模型盲试；
- `BashTool` / `PowerShellTool` description、system prompt 片段、错误提示引用同一份定义，防漂移；
- 可选：在 `ToolRegistry` 元数据标记 `shellKind`，供工具选择器/诊断读取。

---

## 4. 分阶段实施任务

### Task 0: 基线与契约冻结（P0 前置）

**Files:**
- Create: `.trae/specs/shell-tools-unification-20261231.md`（本文件）
- Add tests: `packages/tool-runtime/src/tool-runtime/shell/shellContract.test.ts`（后续 T1 建模块前先建类型测试）
- Verify: `bun run lint:size` / `bun run lint:arch`（方案阶段仅核对文件行数基线）

- [x] **Step 1: 记录实施前基线**：记录 `BashTool.ts` 1964 行、`PowerShellTool.ts` 2040 行（#2731）、两沙箱文件行数及当前 shell 相关测试命令；作为任务完成后对照。
- [x] **Step 2: 冻结本方案 D1–D5 决策**：2026-12-31 已按建议确认“不合并工具名、默认拒绝重定向、P1 只读 foreach、allowlist 单一事实源、P2 才考虑自动改道”。
- [x] **Step 3: 建立验收清单**：把 §5 的回归用例映射到各任务；不修改产品代码。
- [x] **Step 4: Commit**（仅文档/测试骨架，如用户确认进入实施）。

### Task 1: 新增共享契约与能力矩阵

**Files:**
- Create: `packages/tool-runtime/src/tool-runtime/shell/shellContract.ts`
- Create: `packages/tool-runtime/src/tool-runtime/shell/shellCapabilities.ts`
- Create: `packages/tool-runtime/src/tool-runtime/shell/index.ts`
- Test: `packages/tool-runtime/src/tool-runtime/shell/__tests__/shellContract.test.ts`

**Interfaces:**
- Produces: §3.2 中的 `ShellKind` / `ShellRequest` / `ShellExecutionResult` / `ShellPolicyDecision` / `ShellCapability` 及 `getShellCapability(kind: ShellKind): ShellCapability`、`shellDisplayName(kind): string`。

- [x] **Step 1: 写失败的契约测试**：断言四种 `ShellKind` 的能力矩阵（cmd 不支持 POSIX 工具/PowerShell cmdlet；powershell 不支持 POSIX 工具；bash 不支持 PowerShell cmdlet）；断言 `failureKind` 枚举与 `ShellExecutionResult` 默认值。
- [x] **Step 2: 实现 `shellContract.ts` + `shellCapabilities.ts`**：只放纯类型/常量/矩阵查询，不 import 具体工具。
- [x] **Step 3: 运行测试并通过**：`bun test packages/tool-runtime/src/tool-runtime/shell/__tests__/shellContract.test.ts`（或仓库实际 test runner 对应文件）。
- [x] **Step 4: Commit**。

### Task 2: 统一错误提示生成器（P0）

**Files:**
- Create: `packages/tool-runtime/src/tool-runtime/shell/shellHints.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/cmdBuiltinHint.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/pathNotFound.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/BashTool.ts`（仅替换文案调用，不改变放行/执行逻辑）
- Modify: `packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts`（先仅替换文案函数并保持现有行为）
- Test: `packages/tool-runtime/src/tool-runtime/shell/__tests__/shellHints.test.ts`

**Interfaces:**
- Produces: `buildShellHint(input: { shell: ShellKind; code: string; command?: string; detail?: string }): string`
- Produces: `buildWrongShellHint(shell: ShellKind, command: string): ShellPolicyDecision`

- [x] **Step 1: 写失败测试**：
  - windows-cmd + `Select-Object` → 文案包含 `cmd.exe`、`powershell` 工具，不得包含“环境不可用/安装依赖”；
  - cmd + `head` → 不推荐在 bash 内 `powershell -Command`，直接说用 `powershell` 工具或 `file_read`；
  - powershell + `foreach` → 给出只读管道/脚本工具两种真实替代，不伪造等价命令；
  - redirect/`$()` → 指明 `file_write`/安全门原因。
- [x] **Step 2: 实现 `shellHints.ts`** 并在 Bash/PowerShell 现有错误分支接入（保持原业务代码路径不变，只改变文案/失败 code 生成）。
- [x] **Step 3: 更新 `cmdBuiltinHint`/`pathNotFound` 的调用方**：保留旧导出避免大改测试；新路径走统一生成器。
- [x] **Step 4: 跑 shell 相关现有测试 + 新测试**；确认行为断言无回归（仅错误分类/文案变化需更新旧断言）。
- [x] **Step 5: Commit**。

### Task 3: 统一策略与 allowlist（P1）

**Files:**
- Create: `packages/tool-runtime/src/tool-runtime/shell/shellPolicy.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashCommandPolicy.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashSecurityGate.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/PowerShellTool/powerShellReadOnly.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/PowerShellTool/powerShellGateRegistry.ts`
- Test: `packages/tool-runtime/src/tool-runtime/shell/__tests__/shellPolicy.test.ts`
- Test: 既有 `bash*` / `powerShell*` 回归测试（补充而不是删除断言）

**Interfaces:**
- Produces: `evaluateShellPolicy(request: { shell: ShellKind; command: string }): ShellPolicyDecision`
- Produces: `isBaseCommandAllowed(baseCommand: string): boolean` 的单一允许表来自 `readOnlyCommands.ts`（保留原模块薄转发）。

- [x] **Step 1: 写失败测试矩阵**（表格驱动）：
  - cmd 下 `Select-Object`/`Get-ChildItem` → `code=wrong_shell`、`failureKind=tool_error`、`replacementTool=powershell`；
  - cmd 下 `head`/`wc` → `env_unavailable` 仅当真实缺失（或 tool_error+明确提示，按 Task 2 决策统一），不得建议 bash 内包 powershell；
  - `>`/`>>`/`<`、`$()`、`` ` `` → `safety_blocked`；
  - allowlist：`gh issue list` 只读通过，`gh repo delete` 拒绝；`officecli` 拒绝并提示 office 工具；`unzip`/`taskkill` 走审批/专用工具；
  - PowerShell 只读管道通过；`Set-Content`/`Remove-Item`/`Invoke-WebRequest` 拒绝。
- [x] **Step 2: 抽 `shellPolicy.ts`**：平台识别 + 危险构造 + allowlist；Bash/cmd/PowerShell 旧 gate 改为调用共享策略，不复制规则。
- [x] **Step 3: 更新错误返回**：统一 `ShellPolicyDecision` 字段，确保 `failureKind` 不再落到 `env_unavailable` 误分类。
- [x] **Step 4: 跑策略单测 + 既有 security gate 回归**；核对所有旧拒绝用例仍被拒绝（安全不退化）。
- [x] **Step 5: Commit**。

### Task 4: PowerShell 只读 foreach 与文件拆分（P1，关联 #2711 / #2731）

**Files:**
- Modify/Split: `packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts`（先拆出执行/工具描述/结果格式化子模块，降到 <2000 行）
- Modify: `packages/tool-runtime/src/tool-runtime/PowerShellTool/powerShellStatementParser.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/PowerShellTool/powerShellReadOnly.ts`
- Test: `packages/tool-runtime/src/tool-runtime/PowerShellTool/__tests__/foreachReadonly.test.ts`

- [x] **Step 1: 写失败测试**：
  - 只读 `foreach ($x in $items) { ... Select-Object/Measure-Object }` 通过（若按能力矩阵实现只读 AST）；
  - 含 `Set-Content`/`Remove-Item`/`Start-Process`/`Invoke-Expression`/网络 cmdlet 的 foreach 拒绝 `safety_blocked`；
  - 无法解析的语法/嵌套控制流拒绝并给出可执行替代；
  - #2731 门禁：`PowerShellTool.ts` 行数 < 2000，相关文件拆分后导出兼容。
- [x] **Step 2: 实现只读 foreach AST 校验**：在 `powerShellStatementParser` 增加只读循环节点允许列表；写/未知语句 fail-closed。
- [x] **Step 3: 拆文件**：按职责抽 `powerShellToolDescription.ts` / `powerShellResultFormat.ts` / `powerShellExecution.ts`（具体文件名以现有架构规则为准），保持导出接口与既有测试。
- [x] **Step 4: 更新工具描述**：明确仅支持只读 foreach/管道，不夸大能力；错误提示引用统一 hints。
- [x] **Step 5: 跑 PowerShell 全部单测 + `bun run lint:size` / `lint:arch`**，确认 #2731 解除。
- [x] **Step 6: Commit**。

### Task 5: 执行器/Windows 沙箱/输出统一（P1/P2）

**Files:**
- Create: `packages/tool-runtime/src/tool-runtime/shell/shellExecutor.ts`
- Create: `packages/tool-runtime/src/tool-runtime/shell/windowsShellSandbox.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/BashTool.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/PowerShellTool/powershellWindowsSandbox.ts`
- Test: `packages/tool-runtime/src/tool-runtime/shell/__tests__/shellExecutor.test.ts`

- [x] **Step 1: 写失败测试**：
  - `aborted`/timeout 杀进程树、清理 timer/listener、结果 `status='aborted'`/`failureKind='aborted'`；
  - cmd 与 PowerShell 输出解码 GBK/UTF-8 与截断一致；
  - Windows sandbox grant/restore 对两工具同一 cwd 行为一致；Low 完整性/icacls 超时返结构化 `safety_blocked/env_unavailable` 而非裸错误；
  - 输出截断提示统一“输出已截断，勿用 head/tail”。
- [x] **Step 2: 抽 `shellExecutor.ts` 公共生命周期与 `windowsShellSandbox.ts`**，旧文件保留薄适配/既有导出；`PowerShellTool` 接入统一 executor。
- [x] **Step 3: 接入 `shellDiagnostics.ts`**：记录 shellKind/failureKind/code/duration，aborted 单独计数，供 #2713 指标使用。
- [x] **Step 4: 真机回归**：Windows 上分别跑 bash/cmd 与 powershell 最小命令、超时、取消、Low 完整性场景（不影响用户数据）。
- [x] **Step 5: Commit**。

### Task 6: 工具描述/提示词单一来源（P0/P1）

**Files:**
- Create/Modify: `packages/tool-runtime/src/tool-runtime/shell/shellGuide.ts`（或复用 `shellHints.ts` 导出工具描述片段）
- Modify: `BashTool.ts` / `PowerShellTool.ts` 的 description/searchHint
- Modify: 系统提示词中 shell 相关段落（如有独立装配文件；搜索 `cmdBuiltinHint` / `powershell` 提示常量）
- Test: `packages/tool-runtime/src/tool-runtime/shell/__tests__/shellGuide.test.ts`

- [x] **Step 1: 写失败测试**：工具描述/提示词必须包含：
  - Windows bash=cmd.exe；不写 PowerShell cmdlet in bash；
  - 用 powershell 工具执行 cmdlet；
  - 禁止重定向/命令替换，写文件用 file_write；
  - 输出自动截断，勿用 head/tail；
  - 两个工具的描述共享同一来源。
- [x] **Step 2: 实现 `shellGuide` 并替换内联文案**；禁止在工具类里重复拼接同义提示。
- [x] **Step 3: 跑描述/提示词相关 lint（如有 `lint:prompt-*`/description 门禁）与测试**。
- [x] **Step 4: Commit**。

### Task 7: 可选自动改道（P2，需开关与评审）

**Files:**
- Modify: `bash/BashTool.ts`（或 `shellPolicy` 前置识别）
- Test: `bash/__tests__/wrongShellRouting.test.ts`

- [x] **Step 1: 先写测试**：BashTool 输入 PowerShell cmdlet 时，返回明确 `wrong_shell` 错误（不执行），带 `replacementTool='powershell'` 与可照抄的等价调用；不得自动执行未验证的内层脚本。
- [x] **Step 2: 实现前置检测**（仅识别确定性 cmdlet/语法，不确定时不改道）；由开关控制，默认不改变真实执行器。
- [x] **Step 3: 评估是否提供 `shell: auto` 参数**：本方案默认不做；如要做，另开 spec，先保证显式工具调用安全边界不变。
- [x] **Step 4: 真机对比**：BashTool 写 `Select-Object` 不再出现“不是内部或外部命令”这类低信息错误；PowerShell 调用正常。
- [x] **Step 5: Commit**。

---

## 5. 验收与测试矩阵

| 类别 | 用例 | 预期 |
|---|---|---|
| 平台语义 | Windows `bash`: `git status \| Select-Object -First 5` | `tool_error` + `wrong_shell`，提示当前 cmd.exe / 改用 powershell 工具，非 `env_unavailable` |
| 平台语义 | Windows `bash`: `dir` / `where` | 正常执行；`head/wc` 不使用 bash 内包 powershell 的提示 |
| PowerShell 只读 | `Get-ChildItem ... \| Where-Object ...` | 通过 |
| PowerShell 只读 | 只读 `foreach` 统计 | 按 T4 支持后通过；含写 cmdlet/外部进程/网络拒绝 |
| 安全门 | Python/PowerShell 重定向 `>`、`$()`、反引号、`Set-Content` | `safety_blocked`，建议 `file_write` 或安全替代 |
| allowlist | `gh issue list` 通过；`gh repo delete` 拒绝；`officecli` 拒绝并指 office 工具；`unzip`/`taskkill` 不自动放行 | 与 `readOnlyCommands.ts` 一致，单一事实源 |
| 错误契约 | 普通命令非零退出 | `expected_nonzero_exit`/`tool_error` 区分，不误报 `env_unavailable` |
| 错误契约 | 用户取消/级联中止/超时 | `aborted`/`timeout` 单列，不计入工具错误率，杀进程树并清 timer |
| 沙箱 | Windows Low 完整性/`icacls` 失败 | 结构化错误 + 可操作修复；bash/powershell 语义一致 |
| 输出/编码 | GBK cmd 输出、UTF-8 PowerShell、大输出 | 解码正确、截断提示一致、不把截断当错误 |
| 文件门禁 | `PowerShellTool.ts` 行数 | < 2000（#2731 关闭）；`BashTool.ts` 保持 < 2000 |
| 观测 | 指标 | 可按 shellKind/failureKind/code 查询；aborted 不混入 error |
| 真机 | Windows cmd / PowerShell / Git Bash(如有) + 非 Windows bash 冒烟 | 通过；不改变既有工具名/schema |

**建议测试命令（实施阶段按仓库实际脚本调整）：**

- 单测：`bun test packages/tool-runtime/src/tool-runtime/shell/__tests__` 及相关 `bash/__tests__`、`PowerShellTool/__tests__`
- 类型/架构：`bun run lint:size`、`bun run lint:arch`、`bun run lint:infra`（或对应 package 脚本）
- 真机：按 launcher/test helper 跑 Windows 最小命令集；不得在测试中改用户会话数据

---

## 6. 风险、回滚与边界

1. **安全边界变化风险**：允许只读 foreach/修改 allowlist 必须用 AST 白名单 + 拒绝用例锁定；先开关灰度，默认保持拒绝的保守策略，P1 通过后再启用支持。
2. **文件拆分回归**：拆分 `PowerShellTool.ts`/`BashTool.ts` 时保留原导出/工具注册路径，先跑旧测试再改行为。
3. **提示词/错误断言大量更新**：Task 2 只改文案与 failureKind，不同时改执行逻辑；单独 commit 便于回归定位。
4. **自动改道（P2）不可隐式绕过安全**：若做，必须只做“提前拒绝+引导”，内层 PowerShell 仍经 PowerShell 安全链；不做隐式 shell 切换。
5. **与既有 issue 关系**：本方案是 #2711、#2731、#2709、#2713 等问题的结构性收口；不覆盖 #2615/#1841 已 closed 的完整修复历史，只要求在 Task 5 回归中不退化。
6. **本次落盘不实现代码**：D1–D5 与实施顺序已于 2026-12-31 确认；下一步进入 Task 0/Task 1，实施前仍不改产品源码。

---

## 7. 已确认决策（2026-12-31 按建议固化）

- [x] **D1**：保留 `bash` / `powershell` 两个工具名，不新增统一 `shell` 工具（兼容优先）。
- [x] **D2**：P0/P1 继续拒绝重定向 `>`/`>>`/`<`，仅改提示文案并给出 `file_write`/正确工具替代；不支持只读重定向放行。
- [x] **D3**：P1 支持只读 `foreach`/`ForEach-Object`（作为 #2711 修复方向；写操作/外部进程/网络/未知语句 fail-closed），不支持时给出 python/node 脚本或拆分命令的真实替代。
- [x] **D4**：`officecli` 不放 shell allowlist，明确引导 office/MCP 工具；`unzip`/`taskkill` 等写/进程控制命令走审批或专用工具，不盲加 allowlist；`gh` 只读子命令继续走既有只读基线。
- [x] **D5**：P2 才评估 Windows `BashTool` 对 PowerShell cmdlet 的提前拒绝/自动改道；P0/P1 先做错误提示与策略统一，不做隐式执行器切换。
- [x] **实施顺序**：**P0（Task 2 + Task 6）先独立实现/合入**，再进入 P1（Task 1/3/4/5），最后评估 P2（Task 7）。

### 实施验收记录（2026-12-31）

- Windows 真机 PowerShellTool smoke：`Write-Output 'smoke-ok'` → success:true、输出 smoke-ok。
- 共享 shell 层 6 个测试文件 29 项通过；PowerShell 相关 34 项通过；Bash pathNotFound/语义成功 14 项通过。
- lint:architecture 0 error / 0 warning；状态字面量棘轮无未报备新增。
