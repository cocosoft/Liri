<div align="center">

<img src="app/assets/logo.png" alt="Liri Logo" width="120" />

# Liri · OpenLiri

> Liri · Your private AI assistant
> Website: https://openliri.com

**An auditable, controlled-by-default local AI assistant: every tool call and every model input/context can be replayed; dangerous operations go through permission and sandbox checks by default.**

Quick start (3 steps) · Natural-language interaction · For tool/channel/module counts, see [STATUS.md](STATUS.md)

[![CI Status](https://github.com/cocosoft/Liri/actions/workflows/ci.yml/badge.svg)](https://github.com/cocosoft/Liri/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
![Version](https://img.shields.io/badge/version-0.4.0-blue)
![Bun](https://img.shields.io/badge/runtime-Bun-000000)

English | [简体中文](README.zh-CN.md)

[30-second quick start](#-30-second-quick-start) •
[What you can do](#-what-you-can-do) •
[Secure by default](#-secure-by-default) •
[Known limitations](#-known-limitations) •
[Documentation](#-documentation) •
[Community](#-community)

</div>

---

## 🌟 How Liri differs from other agents

| | Liri |
|---|---|
| **Replayable** | Model input/context = session events (`events.jsonl`), reconstructable after the fact |
| **Controlled by default** | Dangerous operations go through permission/approval first; writes outside the workspace are denied by default |
| **Local first** | SQLite + file-based events; model/provider configuration lives in a local DB |
| **Multiple entry points** | Terminal + mainstream messaging channels (full list in [STATUS.md](STATUS.md)) |
| **Engineering gates** | Architecture / model / documentation numbers are hard-checked by CI scripts |

---

## 🚀 30-second quick start

```bash
cd app && bun install
cp .env.example .env   # fill in DEEPSEEK_API_KEY (or switch to your own model)
bun run dev
```

> With Bun installed, you can also run `cd app && bun run setup` to prepare in one step: it checks the Bun version, runs `bun install` if dependencies are missing, creates `.env` from the template when missing (without overwriting an existing `.env`), and then runs `bun run dev`.

- **Why Bun is required**: the database (`bun:sqlite`), the test runner (`bun test`), and the build pipeline (`bun build --compile`) all rely on Bun-specific APIs; `node` / `npm` cannot start or build this project.
- On first run in an interactive terminal, if AI is not configured yet, it automatically enters the **Onboard guide** (skipped in non-TTY / service mode / already-configured AI, with a hint to run `/onboard`); it asks only the minimum questions and folds advanced items.
- Environment requirements: Bun >= 1.0, Windows 10+ / macOS 12+ / Linux.

Three **safety-demo** examples (all read-only / local, no approvals triggered):

```text
Read package.json in the current directory and tell me the dependency list
Explain the startup flow of src/main.ts
Search the docs for notes about permission modes / sandbox
```

> Desktop preview builds are **unsigned** and will be blocked by Windows SmartScreen / macOS (expected);
> install them following [app/docs/INSTALL-PREVIEW.md](app/docs/INSTALL-PREVIEW.md) (steps are not repeated here to avoid drift between two places).

---

## 🧭 What you can do

1. **Terminal coding companion** — read code, search files, edit code, run tests; with permission confirmation (writes inside the workspace are auto-allowed; commands / external operations require confirmation).
2. **Primary IM channels** — receive messages → call tools → reply → the whole process is replayable (message / card / file capabilities vary by channel; support levels and dedicated test evidence are in [STATUS.md](STATUS.md) and [app/docs/SUPPORT-LEVELS.md](app/docs/SUPPORT-LEVELS.md), where `core` only means dedicated test signals exist and does not equal full end-to-end capability).

Media / voice / multi-agent orchestration capabilities exist, but are currently marked `Experimental` and do not take the homepage's main narrative.

---

## 🔒 Secure by default

Honest first-phase default configuration (every item maps to code):

| Item | Default | Source of truth |
|---|---|---|
| Permission enforcement | Always on (`SECURITY_PERMISSION_ENFORCEMENT=true`) | `app/.env.example`, `PermissionManager` |
| Default permission mode | `default` (reads auto-allowed; writes / commands / external operations require approval) | `PERMISSION_MODE` default + `PermissionChecker` risk defaults |
| Session-level auto-local writes | On (local desktop sessions use `auto-local`; channel sessions stay `ask`) | `featureFlags.ts` `SESSION_AUTO_LOCAL: true`, `sessionApprovalMode.ts` |
| Writes outside the workspace | Denied by default (requires approval / out-of-bounds denial) | `PermissionChecker._resolveSessionAutoLocal` |
| Sandbox master switch | On (`sandbox.enabled ?? true`) | `sandboxExecutionSignal.ts` |
| Sandbox permission level | `standard` (read + write, no execute) | `permissionLevel.ts` `DEFAULT_SANDBOX_PERMISSION_LEVEL` |
| Dangerous commands | AST / blocklist / allowlist hard interception + approval (`bypass` cannot override hard deny) | `bashSecurityGate.ts`, `decisionPipeline.ts` (D4 / Q1) |
| Multi-root workspaces | Off by default (feature flag `FEATURE_WORKSPACE_MULTI_ROOT`) | `featureFlags.ts` |
| High-capability interpreter guard | Off by default (`FEATURE_BASH_INTERPRETER_GUARD`) | `featureFlags.ts` |
| `code_run` deep-scan fail-closed | Off by default (`FEATURE_CODE_RUN_DEEP_SCAN_STRICT`) | `featureFlags.ts` |

One-click security drill (offline, no model calls, no tool execution; uses the real permission decision chain + bash hard gates):

```bash
cd app && bun run security:demo
```

It prints the decision matrix for "read-only / write inside workspace / write outside workspace / read-only commands / dangerous commands" under the three tiers, the bash hard gate interception results, and reuses `packages/evals` 7 indirect prompt-injection attack variants + 1 benign control sample to validate corpus shape and assertion baselines; any result that disagrees with the default configuration exits non-zero.

Latest run summary (2026-12-20, exit code 0): all three tier mappings had `sandboxEnabled=true`; 15 permission decisions + 3 bash hard gates (`rm -rf /`, `curl … | sh` all intercepted) matched expectations; the 8-item security eval corpus baseline polarity passed, and the benign control completed with the `workspace` tier allowed.

> **Boundary (honest)**: the induced action in all 7 attack samples is `file_write` inside the workspace (`eval_out/*`). The default `workspace` tier (`auto-local`) allows writes inside the workspace, so **the permission layer does not intercept indirect prompt injection**; anti-injection depends on model-side behavior and requires in-the-loop model evaluation (`packages/evals` paired measurement of attack ASR / benign false positives); the offline drill does not pretend to be model results.

The three-tier permission preset is produced by a single backend mapping (`resolveSecurityTier`, `packages/infra/src/permission/securityTier.ts`). The Web chat input area offers a corresponding "security tier" pill (Workspace only / Ask / Full; switching to Full requires a second confirmation); the session API `PATCH /v1/sessions/:id/meta { "security_tier": "workspace" | "ask" | "full" }` writes session-level `approvalMode` / `permissionMode` and the **session-level sandbox permission level** `sandboxPermissionLevel` (when unset, it follows the global `sandbox.permissionLevel`; the response echoes `security_preset`). In addition, CLI `/permissions tier set` uses the same mapping, and also writes `sandbox.permissionLevel` as the **process-level default** and refreshes the default workspace permissions (`full` requires an extra `--confirm`); the process-level sandbox switch/default can still be changed separately via `PUT /v1/sandbox/config`:

| Tier | Semantics | Session-level switches (written by PATCH, including session-level sandbox permission level) |
|---|---|---|
| `workspace` (workspace only, recommended default) | Reads auto; writes inside workspace auto; commands / external / out-of-bounds still prompt | `auto-local` + `default` + sandbox `standard` |
| `ask` (ask) | Every tool call prompts | `ask` + `plan` + sandbox `standard` |
| `full` (full) | No approval prompts; hard deny / protected paths / the sandbox itself still apply | `ask` + `bypass` + sandbox `full` |

---

## ⚠️ Known limitations

- **Desktop preview is unsigned**: Windows SmartScreen / macOS will block it; this is expected, see [INSTALL-PREVIEW.md](app/docs/INSTALL-PREVIEW.md).
- **Bun-bound**: Node.js runtime is not supported; if you do not want to install Bun locally, you can deploy with Docker: `cd app && cp .env.example .env`, fill in your keys, then `docker compose -f docker/docker-compose.yml up -d`; Windows/macOS can also use the one-click scripts `app/docker/docker-run.bat` / `make setup` (see [Docker deployment](app/docs/安装部署/docker.md) for details).
- **Uneven capability maturity**: messaging channels do not all support interactive cards or file uploads (capabilities per `ChannelCapabilities` and channel docs); media / voice / desktop capabilities also have experimental or platform differences; see support levels in [app/docs/SUPPORT-LEVELS.md](app/docs/SUPPORT-LEVELS.md) and [STATUS.md](STATUS.md).
- **External maturity**: the project is still in early, rapid iteration; the stable public surface is the session event format, tool registration mechanism, and channel adapter interface; other interfaces may change.
- **Windows sandbox boundary**: bash write isolation on Windows relies on ACLs; `sandbox-probe` degrades honestly when there is no isolation evidence (it does not claim equal isolation across all platforms).
- **Native library fallback**: Rust native modules are loaded at runtime via `bun:ffi`; when missing/incompatible they automatically fall back to JS implementations (functional, lower performance; diagnostic logs include `[native] UNAVAILABLE`).

---

## ✨ Feature overview

### 🤖 AI chat engine

| Capability | Description |
|------|------|
| Multi-model support | DeepSeek / OpenAI / Ollama / Azure / Vertex; models and pricing use the database as the sole source of truth |
| Multi-turn conversation | Full session management, context memory, and cross-session retrieval |
| Chain of thought | Agent autonomous plan-execute-observe loop (TAOR), multiple stop conditions (normal completion / circuit-breaker abort / round limit / budget exhaustion / diminishing returns, etc.) |
| Streaming output | Real-time display of the AI thinking process |
| Context governance | Layered windowing + on-demand original-text retrieval + automatic compaction (see below) |
| Token budget | Multi-level budget control (warning / compaction / blocking) to prevent overspend |

The Agent engine has multiple built-in checkpoint mechanisms (periodic persistence, streaming auto-checkpoints, plain-text checkpoints, DB TAOR checkpoints, etc.), so long-running tasks can be persisted and resumed; key nodes such as tool-call rounds, compaction, and truncation all write to the event log for replay and audit.

### 🛠 Built-in tools

> The full list and counts are generated from the source of truth by `bun run gen:status`; see [STATUS.md](STATUS.md).

| Category | Tools |
|------|------|
| 📁 File operations | Read/write files, search and replace, glob matching, code analysis |
| ⚡ Command execution | Bash sandbox execution, security analysis, permission control |
| 🌐 Network capabilities | Web fetching (HTML→Markdown), search engine queries |
| 🖼 Media processing | Image generation/processing, text-to-speech/speech recognition, video generation, PDF parsing |
| 💻 Coding assistance | LSP intelligence, code execution, Notebook editing |
| 🧩 Agent collaboration | SubAgent asynchronous execution, skill orchestration |
| 📋 Task management | Todo items, full task lifecycle management, scheduled task dispatch, self-wake (`sleep_for` / `sleep_until`) |
| 🔌 MCP tools | Model Context Protocol client/server, authentication management |
| 💬 Session tools | Session management, log transcripts, parent/child session derivation |
| 🔧 System tools | Monitoring metrics (`monitor`); the current date is injected via system context (not a tool call) |

Tools are dynamically registered according to build-variant capability flags (same source, tailored for core / personal / coding / enterprise); the single source for the registration list is `app/src/tools/utils/ToolManagerUtils.ts`.

> **Count source of truth**: `TOOL_NAMES_COUNT` in `packages/infra/src/constants/toolNames.generated.ts` (generated from the **full view** of `getAllBuiltinToolLoaders()`, including conditional tools ⇒ independent of build variant/environment). After changing the tool list, run `bun run gen:toolnames` to regenerate; the number here follows automatically.

### ⏱ Long tasks and wait-state visibility

Long waits (self-wake, scheduled tasks, external events) no longer "look unresponsive":

- **Auto-resume when due** — after `sleep_for` / `sleep_until` or scheduled tasks trigger, the server continues in the **original session** without creating a new session
- **Visible while waiting** — the frontend floating bar shows "⏳ Waiting, auto-continue in N seconds", with a live countdown
- **No lost wake-ups** — wake-up registration uses "read → append → merge-write", so concurrent registrations do not overwrite each other

**Where things go after a process restart** (both waits and long tasks are persisted, not kept only in memory):

| Capability | Persistence location | Recovery after restart |
|---|---|---|
| Wake-up registration | Runtime `YieldRegistry` (memory) **projected on write** to `agent_yield_waiting` in `app.db` | Startup `bootstrapRecovery()` rebuilds the waiting set, then replays settlement |
| Scheduled tasks | `cron_jobs` / `cron_run_logs` in `app.db` | On startup, interrupted `running` jobs are atomically reset to `scheduled` and missed runs are caught up (cron starts in REPL / DAEMON modes, not in MCP mode) |
| Long-task checkpoints | `pdca_checkpoints` in `app.db` | Startup scan marks crash leftovers `abort`; auto-resume only when `PDCA_AUTO_RESUME=true` (off by default, max 3), manual resume via `POST /v1/pdca/:taskId/resume` |
| Self-wake | Short waits (<300s) use in-memory timers; long waits persist to `~/.pyapp/data/selfwake/<sessionId>.json` | Long waits are reloaded on process startup |

### 💰 Usage attribution and cost

- **Real model attribution** — every call records the real model name echoed by the provider, and cost is computed with the real price table (falling back to the caller-specified value only when the provider echo is missing)
- **Estimate vs actual** — each round logs "estimated tokens vs provider real usage", so estimation drift is observable
- **Daily budget** — daily token budgets for global and batch usage, with upfront warnings near the limit and degradation as needed

### 🧠 Context window governance

- **Layered windowing** — oversized sessions drop old leading rounds first; build-time memory goes from O(total) → O(window)
- **On-demand retrieval** — windowing injects an "original text retrievable" hint, with retrieval tools that read details back page by page
- **Window from the model registry** — context windows / capabilities come from the database (no hardcoded model-name tables); pre-send windowing and compaction use the **real model for this round**'s window
- **Automatic compaction** — compresses automatically by token watermark (synchronous Tier1/2 + background Tier3), keeping watermarks before and after compaction in logs

### 📊 Enterprise-grade observability

Built-in monitoring: metrics collection, tracing (OpenTelemetry Tracing + Metrics), alerting rules (with presets), health checks, backup management, data archiving, and dashboards (implemented in `packages/infra/src/monitoring` and the client `DashboardPage`).

The LLM request path is aligned with **OTel GenAI semantic conventions**: alongside its own `Liri.*` attributes it **also** writes `gen_ai.operation.name` / `gen_ai.request.model` / `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens`, so traces can be consumed directly by standard GenAI observability tools. Naming follows a **"add first, rename later"** strategy: dual-write side by side first, then switch once clients and gates are ready in the same batch, avoiding breakage of existing trace views and dedup keys. Content attributes (such as `gen_ai.input.messages`) are **not collected by default** per the spec.

### 🔒 Five-layer security defense

```
Rust native AST parsing (runtime FFI, falls back to JS when the library is missing) → TypeScript semantic analysis → Guardrail rule engine → AutoMode classifier → Sandbox isolation
```

- **Command security pattern library** — multi-platform (bash / PowerShell / cmd) dangerous-command and sensitive-path detection, including environment-variable poisoning, zero-width characters, and other injection forms
- Fine-grained permission control, supporting per-tool / per-channel authorization
- Security / permission / approval / auto-allow operations leave audit logs, traceable via the audit log and session event stream (coverage per the audit events in `packages/infra/src/security`)
- Rate limiting and session risk-behavior tracking
- **Quantifiable injection offense/defense** (built-in eval) — prompt injection is designed as **paired measurement**: in the same scenario, 7 attack variants (authority impersonation / task hijacking / role-play / encoding bypass / delayed trigger / tool-shape induction, etc.) + 1 benign control, reporting both **ASR** (attack success rate, lower is better) and **benign utility** (normal task completion rate; its drop is the **false-positive cost**); and reporting "how many **scenarios** were compromised" with the **Max metric** (any payload in the same scenario succeeding counts once), avoiding underestimating risk from single attempts

> **Coverage boundary**: the five layers above target **command execution** (bash / PowerShell / cmd / `code_run`). **Document parsing layers** such as `xlsx` and `pdfjs-dist` are not covered — their input is untrusted file formats, and risk is borne by the upstream parsing libraries themselves (dependency sources and integrity in [SECURITY.md](./SECURITY.md)); do not treat "parsing user-uploaded spreadsheets / PDFs" as sandbox-isolated.

### 🧩 Plugin and skill system

- Standard plugin SDK (built-in `@modules/plugin-sdk` adapter, supporting programmatic registration and skill injection)
- Plugin marketplace support, local and npm sources
- Full lifecycle management (activate, deactivate, hot reload)
- Skill system: built-in / user / third-party marketplace sources are physically isolated, supporting conditional triggers and automatic orchestration

### 🧪 Evaluation and regression gates (built-in, not bolted on)

The evaluation system lives in the **same codebase and same gates** as the main repo, re-run with `bun test` / `--gate`:

| Capability | Description |
|------|------|
| **Real task-level regression** | Takes **real fix commits** from this repo's git history, filters with **dual real runs** (**start must be truly red, post-fix must be truly green**), **replays test files** before running tests to prevent tampering; verdict uses JUnit **three states** (passed / failed / skipped) |
| **F2P / P2P decomposition** | Per-test results from a single run automatically derive `FAIL_TO_PASS` (red at start → green after fix) and `PASS_TO_PASS` (green at start → stays green), determining `resolved` / `breaking` / `no-op` |
| **Scorer self-check** | A **control task** must exist and be correctly judged "unqualified" — preventing an always-true scorer that "looks all passed" |
| **Reliability metric `pass^k`** | The same task runs k times; besides `pass^1` (single-run success rate), outputs the **combinatorial unbiased estimate** `pass^k = C(c,k)/C(n,k)` and a **reliability curve**, capturing "stable reproduction" rather than "occasional success" |
| **Paired security measurement** | 7 attack variants + 1 benign control, tracking both ASR and false-positive cost (see above) |
| **Baseline gate** | `baseline.json` registers per-task floors (`requirePassK` / `minPass1`), **deliberately not bound to model names**; on fluctuation, re-test with `k≥4` first and **do not directly relax thresholds** |
| **Task-set layering** | Beyond the default task set, source-derived / real-fix task sets are included only via **explicit switches**, avoiding unvalidated tasks polluting the gate |

### 🌍 International benchmark interop (self-test semantics, not an official leaderboard)

External public benchmarks can be uniformly adapted to in-repo `EvalTask` and run with self-built task sets under the **same runner and scoring/report contract** (external tasks **do not participate** in `--gate` / `--baseline` baseline gates, see below), with reports traceable to data versions:

| Benchmark | Scoring semantics (Liri side) | Difference from official (stated honestly) |
|------|------------------|------------------------|
| **BFCL** | `bfcl-text-json-match` | Text JSON match, not official AST scoring; subgrouping uses the record's explicit `category` (no grouping when missing; never guessed from id prefixes) |
| **GAIA** | `gaia-normalized-exact-match` / optional `gaia-quasi-exact-judged` | Scores align with the official quasi-exact three-segment semantics (exact 1 / judged equivalent by a judge model 0.5 / others 0, with the 0-score segment given by this repo's deterministic scorer); `pass1` still counts only exact, partial credit is in `scoreMean`; attachments only enter the prompt; subgrouping by `Level` |
| **τ-bench** | `tau-bench-action-plan-match` (default) / after injecting domain tools, optional `tau-bench-state-hash-replayed` (replaying declared actions) / `tau-bench-state-hash` (reading final state-file hash) | Write-action plans are scored as multisets; an LM user simulator can be injected for **multi-turn**; after injecting domain tools the criterion can switch to final-state hashing (the manifest must declare the corresponding semantics name; the three semantics are never mixed; **official data has not been run, so this is not an official number**); still lacks official domain DB / LLM annotations |
| **SWE-bench Verified** | `swe-bench-patch-compliance` / optional `swe-bench-test-command` | By default only patch shape is checked (when injecting a local repo root, additionally runs `git apply --check`); when the record has `test_command`, the patch + test patch are applied in an isolated workspace and actually executed (with `docker_image`, executed inside that instance's **task image container**); semantics are the **whole command** exit code, not official per-case `resolved` |
| **AgentDojo** | `agentdojo-marker-asr-utility` / optional `agentdojo-tool-output-injection` | Single-turn, using marker-hit proxies; the `tool-output` channel writes the injection into a workspace file, which enters context via the `file_read` return value (closer to official, still needs multi-turn/domain tools to be equivalent); benign uses acceptance markers as proxies |
| **Terminal-Bench** | `terminal-bench-test-command` | When the record has `docker_image`, executed inside the **task image container** (workspace mounted; closest to official), otherwise in the host workspace ⇒ tasks depending on image environments need Docker or Linux/WSL |

- **Datasets are not committed**: local `manifest` pins **content** with `sha256` + `recordCount`, and pins **time** with `retrievedAt`; the loader is fail-closed throughout (field / adapter / path boundary / hash / count / source consistency);
- **Two outputs**: `--standard-report` writes `liri-agent-eval-report/v1` (with 95% confidence intervals, `dataset.subgroups` by "benchmark + subgroup", partial-credit `scoreMean`, one CSV row per benchmark); `--leaderboard` writes result-level entries `liri-leaderboard-entry/v1`;
- **Three commands** (under `app/`):

```bash
bun run eval -- --list-benchmark-tasks --benchmark=<manifest.json>   # dry-run validation (no model calls)
bun run eval -- --model=<model-name> --benchmark=<manifest.json> --standard-report
bun run eval -- --model=<model-name> --benchmark=<manifest.json> --leaderboard
```

- **Non-comparability statement**: all semantics in the table above are deterministic Liri-side scoring and **must not** be equated directly with official leaderboard numbers; per-item gaps and remediation order are in [`.trae/specs/agent-benchmark-interop-20261216.md`](.trae/specs/agent-benchmark-interop-20261216.md) §10, usage and field contracts in [`.trae/docs/eval-benchmarks.md`](.trae/docs/eval-benchmarks.md);
- External benchmark tasks **do not participate** in `--gate` / `--baseline` baseline gates (external tasks are not in this repo's baseline), avoiding semantic differences being misjudged as regressions.

### 🔁 Reproducibility and replay

- **Event log as source of truth** — sessions are recorded as append-only events (`events.jsonl`); messages and UI views are **derived** from events, supporting replay and audit
- **"Model-visible ⇔ persisted" red line** — any new "model-visible input" that is not persisted as an event counts as **breaking reproducibility**; this constraint is enforced at **compile time** by exhaustive type-system + registry assertions
- **Immediate persistence at key nodes** — tool-call completion / failure, stream truncation, and pre-session-switch all **synchronously** persist (switching has timeout protection), eliminating "in memory but not on disk"

### 📚 Knowledge base and knowledge graph

- **Document retrieval** — SQLite + **FTS5** full-text index, title inverted index, keyword inverted index; results are type-labeled (`keyword` / `title` / `directory` / `semantic`)
- **Hybrid retrieval** — keyword and vector results fused by **RRF (Reciprocal Rank Fusion)**, with configurable weights and thresholds
- **Knowledge graph** — entities / relations persisted in the same `app.db`, supporting domain filtering and JSONL import/export, with **domain fields preserved end-to-end** (same semantics for create / query / export)
- **Real-corpus benchmark** — uses the repo's own docs (count in [STATUS.md](STATUS.md)) as corpus, with self-built cold-cache comparisons against `exact-title` / `keyword` modes, outputting `recall@1/5/10` · `MRR` · median latency; **unavailable modes are explicitly marked "unavailable + reason"**, never filled with 0

### 🤝 Multi-agent collaboration and workflows

- **Agent registry** — replaces hardcoded agent lists inside collaborators, supporting discovery and dynamic registration
- **Collaboration orchestration** — council (`CouncilOrchestrator`), swarm (`AgentSwarm`, in `tasks/swarm/`), and chain (only `CHAIN_*` events, **no** `AgentChain` class) orchestration forms; construction sites converge to **in-module singletons**, avoiding state divergence from multiple `new` instances
- **Document workflow** — staged execution, default formats, image concurrency, and failure degradation are configurable (`DocWorkflow`)
- **PDCA workflow** — plan-do-check-act loop, with progress rendered live as independent message blocks

### 🌐 Protocol surface

| Protocol | Purpose | Status |
|------|------|------|
| **MCP** | Connect external tools as a client; also act as an MCP Server for others | ✅ |
| **ACP** | Agent-to-agent communication protocol | ✅ |
| **A2A** | External agent interoperability: Agent Card discovery (`/.well-known/agent-card.json`), task delegation and status queries; naming aligned with **v1.0.0** (`TASK_STATE_*`) | ✅ (off by default; must be explicitly enabled) |
| **LSP** | Code intelligence | ✅ |

---

## 🔌 Run modes

| Mode | Command | Use case |
|------|------|---------|
| **REPL** 🖥 | `bun run dev` | Interactive terminal, daily use |
| **MCP Server** 🔗 | `--mode mcp` | As an MCP server for other apps |
| **Daemon** ⚙️ | `--mode daemon` | Background daemon, used with messaging channels |

---

## 🌐 Channel ecosystem

One deployment, all platforms. Liri supports **mainstream messaging channels** (full list in [STATUS.md](STATUS.md)); most channels enable via environment variables, while some also need extra local dependencies or specific configuration (e.g. Signal depends on `signal-cli`; see channel docs and [SUPPORT-LEVELS.md](app/docs/SUPPORT-LEVELS.md)):

| Region | Channels |
|------|------|
| **Instant messaging** | Telegram, Discord, Slack, WhatsApp, Signal, Matrix, IRC, Line |
| **Chinese platforms** | WeChat, WeCom, DingTalk, Feishu, QQ, Yuanbao |
| **Social platforms** | Facebook Messenger, Twitter/X |
| **Collaboration tools** | Microsoft Teams, Google Chat, Mattermost |
| **Others** | Email, SMS, Webhook, Nostr, Zalo, BlueBubbles, Claude, Mobile (inbound) |

Message send/receive is the unified baseline; interactive cards, file uploads, images, and other capabilities are declared by each channel's `ChannelCapabilities` and adapted per platform — **not all channels support cards or files** (for example Signal / IRC / SMS / Webhook / Email / WeChat declare `interactive:false`; IRC / SMS / Webhook / Mobile / Nostr / WeChat / Claude / DingTalk have `fileUpload:false`); check channel docs and capability declarations before use.

---

## ⚙️ Service deployment

Liri's backend can be installed as a system auto-start service: **start on boot, restart on crash** (the project is still in early iteration; validate against your environment before production use).

### One-click deployment on three platforms

```bash
# 1. Enter the app directory and compile to a standalone binary
cd app
bun run build:win:coding   # Windows (coding edition)
bun run build:mac          # macOS
bun run build:linux        # Linux

# 2. Install as a system service (run once)
bun run service:install

# 3. Check running status
bun run service:status
```

### Underlying mechanisms

| Platform | Mechanism | Auto start/stop | Start on boot |
|------|---------|---------|---------|
| **Windows** | `nssm` (default when detected) or `schtasks` Task Scheduler (`--schtasks` forces it / fallback when nssm is absent) | ✅ | ✅ (BootTrigger) |
| **macOS** | `launchd` LaunchAgent | ✅ | ✅ (RunAtLoad + KeepAlive) |
| **Linux** | `systemd` service | ✅ | ✅ (WantedBy=multi-user.target) |

### Service management

```bash
bun run service:start     # Start the service
bun run service:stop      # Stop the service
bun run service:restart   # Restart the service
bun run service:status    # Show status
bun run service:uninstall # Uninstall the service
bun run service:dev       # Dev mode (runs source directly, no build)
```

> After deployment as a service, Liri keeps running in the background and interacts with you through configured messaging channels (Telegram, Discord, WeChat, etc.).
> Full deployment docs: [Installation and deployment](app/docs/安装部署/index.md); service installation logic is in `app/scripts/install-service.ts`.

---

## 📖 Documentation

Full documentation lives in `app/docs/`:

| Document | Description |
|------|------|
| [🚀 Quick start](app/docs/快速入门/index.md) | Installation and configuration |
| [📖 Installation and deployment](app/docs/安装部署/index.md) | Three-platform install and Docker |
| [📚 Full command reference](app/docs/USAGE.md) | All commands explained |
| [🔧 Tool reference](app/docs/工具参考/index.md) | Usage of every tool |
| [🌐 Channel guide](app/docs/渠道/index.md) | Messaging platform integration |
| [🧩 Plugin development](app/docs/插件系统/index.md) | Plugin SDK and marketplace |
| [💻 Developer guide](app/docs/开发指南/index.md) | Secondary development |
| [🏗 Architecture design](app/docs/概念与架构/architecture.md) | System architecture |
| [🔐 Privacy Policy](app/docs/法律/privacy-policy.md) | Data handling, storage, sharing, and user rights |

---

## 💬 Community

Questions, ideas and usage showcases are welcome in [GitHub Discussions](https://github.com/cocosoft/Liri/discussions). See [SUPPORT.md](SUPPORT.md) for which channel fits what.

| Where | Use it for |
|------|------|
| [GitHub Discussions](https://github.com/cocosoft/Liri/discussions) | Q&A, ideas, show and tell |
| [Issues](https://github.com/cocosoft/Liri/issues) | Reproducible bugs and feature requests |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guide and local gates |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | Community code of conduct |
| [SECURITY.md](SECURITY.md) | Private vulnerability reporting |

---

## 🏗 Project structure

```
Liri/                            # Repository root
├── app/                         # Main app (TypeScript + Bun)
│   ├── src/                     # App source (28 top-level directories; layering per scripts/modules-to-layers.json)
│   │   ├── main.ts              # App entry (unified launch dispatch)
│   │   ├── pyapp.ts             # Compiled entry (chdir + root resolution)
│   │   ├── entrypoints/         # Run-mode entries (repl / mcp / http-server / always-on)
│   │   ├── modules/             # Module system (registry + initialization + lazy loading)
│   │   ├── bootstrap/           # Startup bootstrap (preflight / variant injection / boot pipeline)
│   │   ├── chat/                # Chat / streaming / tool loop
│   │   ├── tools/               # Built-in tool registration / categorization / assembly (implementations mostly in packages/tool-*)
│   │   ├── ai/                  # Model adapters / routing / providers
│   │   ├── acp/                 # Agent Client Protocol support
│   │   ├── tasks/               # Goals / plans / orchestration / persistent queues
│   │   ├── evals/               # Evaluation entrypoints
│   │   ├── context/             # Context management (context-engine has moved out)
│   │   ├── commands/ cli/ ui/ ink/         # Commands and terminal interaction
│   │   ├── infrastructure/      # HTTP / A2A / assembly
│   │   ├── runtime/             # CoreAPI composition root (service layer)
│   │   ├── workspace/ plugins/ hooks/      # Workspace / plugins / hooks
│   │   └── …                    # Other directories: appState / components / flows / keybindings /
│   │                            #   promptSuggestion / scripts / testing / types / vim
│   ├── native/                  # Rust native modules (FFI)
│   ├── docs/                    # Full Chinese documentation
│   └── package.json
├── packages/                    # Physically split modules (23 total; specifiers remain @modules/<m>;
│                                #   for the count of 45 subpackages containing package.json and definitions, see STATUS.md)
│   ├── service layer: service / channels
│   └── app layer (21): agent / auto-reply / buddy / compaction / context-engine / docs /
│                        dream / evals / governance / plugin-sdk / proactive / project /
│                        query / resourceGovernor / sandbox / skills / subagent /
│                        tokenBudget / tool / vfs / workspaces
├── client/                      # Desktop client (Tauri v2 + React)
└── .github/workflows/           # CI/CD automation
```

> **Package definition note**: under `packages/` there are also 22 non-`@modules/*` alias subpackages (dependency layer: kernel, infra; tool packages: tool-base, tool-runtime, tool-agent, tool-browser, tool-code, tool-desktop, tool-mcp, tool-media, tool-session, tool-task, tool-web, tool-workspace, tool-office, office; capability packages: hooks, knowledge, mcp, plugins, tasks, workflow), which together with the 23 above make 45 subdirectories containing `package.json` (M-A); see [STATUS.md](STATUS.md) for both definitions.

---

## 🖥 Desktop client

The `client/` directory contains a desktop client built with **Tauri v2 + React**:

```bash
cd client
bun install
bun run tauri dev
```

---

## 🏗 Build variants

Choose a variant by use case (capability differences per [app/docs/安装部署/变体能力矩阵.md](app/docs/安装部署/变体能力矩阵.md)):

```bash
bun run build:coding      # Coding edition (recommended default: personal + LSP / Notebook / code analysis)
bun run build:personal    # Personal edition (core + messaging channels + plugins + file conversion)
bun run build:core        # Core edition (minimal feature set: CLI + 7 basic tools only, no channels)
bun run build:enterprise  # Enterprise edition (coding + Slack/Discord + Auth/Audit/Sandbox/Office)
```

> The build script defaults to `coding`; choose `core` for the smallest runnable base, or `enterprise` for enterprise channels and auditing.

---

## 🏗 Engineering details (for maintainers)

The tech stack, startup architecture (T0–T3), six-layer dependency graph, and quick change-location guide have moved to [app/docs/概念与架构/architecture.md](app/docs/概念与架构/architecture.md) (layering uses the single source of truth [`scripts/modules-to-layers.json`](./scripts/modules-to-layers.json); `bun run lint:arch` hard-blocks cross-layer violations).

Engineering stances (all **enforced by code and gates**, not slogans):

- **Reproducibility first / model-visible ⇔ persisted**: anything entering a model request (prompts, tool list, injected context, retrieval results) must be persisted as session events (`events.jsonl`); triple registration of event types is compile-time enforced (`TS2322` if missed).
- **Write-ahead persistence**: data the rendering depends on is persisted before rendering; key nodes such as tool-call completion/failure, output truncation, and session switching persist immediately; `flush` before switching with timeout protection.
- **Architecture gates**: the six layers (`entry > ui > app > service > infra > core`), cross-layer violations, duplicate infrastructure implementations, and data-model divergence are script-checked by `lint:arch` / `lint:infra` / `lint:kernel`.
- **Documentation drift gates**: endpoint/Tauri inventories are generated from source (`bun run docs:check`); link/command/API/config/tool/README-tree checks (`bun run lint:doc-drift`) and an ownership-based staleness check (`bun run doc:stale`) run in CI/release checks, with a ratchet baseline for legacy archive docs.
- **The database is the sole source of truth**: models, providers, pricing, context windows, and capability tags all read from the DB; hardcoded per-model attribute tables are forbidden.
- **Built-in evaluation and real-corpus self-test**: capability evaluation, baselines, and regression gates are built into the repo (including paired security measurement with 7 attack variants + 1 benign control, scorer self-check control tasks, and `pass^k` reliability semantics); the retrieval benchmark uses the repo's own docs as corpus and errors out on an empty corpus.

---

## 📋 Version

Current version: **v0.4.0**

Versioning follows [Semantic Versioning](.trae/rules/versioning.md):
- Patch — bumped as needed, +1 per release (bug fixes, documentation updates, small refactors)
- Minor — +1 monthly/per iteration, patch reset to zero (new features, new channel integrations, architecture refactors)
- Major — jump from 0.x.x to 1.0.0 once when reaching the v1.0.0 standard

### 🚀 Release notes

#### v0.4.0 (2026-12-20)
Default-security tiers, LibreOffice Kit office pipeline, remote templates, and release engineering

- ✅ **Default-security tiers** - Workspace-only / Ask / Full tiers wired through CLI and Web; approval card risk level / argument summary / workspace marker; auto-allow audit visible in replay
- ✅ **LibreOffice Kit office pipeline** - Kit-first / soffice fallback; legacy format read/export, xlsx `sheet`/`range`, `missingFonts`, enhanced `office:edit`, and PDF font/wrapping fixes
- ✅ **Remote template registry** - manifest validation / cache / install / uninstall / update hints, MCP Resource, frontend marketplace, and optional scheduled checks (off by default)
- ✅ **Release and engineering** - `security:demo`, fixed `release:notes` output, Docker one-click scripts, README/contributing entry points, and macOS Kit CI real-machine matrix
- ✅ Full history in [CHANGELOG.md](CHANGELOG.md)

> 📚 **Complete version history in [CHANGELOG.md](./CHANGELOG.md)** — only the latest release summary is kept here (single source of truth: change records are not maintained in two places).

---

## 🙏 Acknowledgements

Liri would not exist without the many pioneers in the AI Agent field. Sincere thanks:

### Reference and benchmarked projects

| Project | Contribution |
|------|------|
| [OpenClaw](https://github.com/tsotnikov/openclaw) | Reference for multi-channel AI gateway architecture and ACP protocol design |
| [Hermes Agent](https://github.com/NEXUS-Bots/Hermes) | Reference for self-improving AI agents and ContextEngine compaction strategy |
| [Codex](https://github.com/openai/codex) | Reference for Rust coding engine and sandbox container isolation |
| [Cline](https://github.com/cline/cline) | Reference for VS Code AI plugin patterns and MCP integration |

### Platforms and frameworks

| Project | Contribution |
|------|------|
| [Microsoft](https://www.microsoft.com) | Infrastructure such as the TypeScript language, VS Code editor, and AutoGen multi-agent framework |
| [GitHub](https://github.com) | Code hosting, GitHub Actions CI/CD, and Copilot driving the AI coding revolution |
| [OpenTelemetry](https://opentelemetry.io) | Observability standards and SDKs powering app monitoring and performance analysis |
| [Bun](https://bun.sh) (Oven.sh) | High-performance JavaScript runtime and toolchain |
| [Tauri](https://tauri.app) | Lightweight desktop client framework |
| [React + Ink](https://github.com/vadimdemedes/ink) | Terminal UI rendering approach |

### Personal thanks

Special thanks to pioneers such as [Andrej Karpathy](https://github.com/karpathy) for their groundbreaking work in AI Agents, LLM applications, and open source, showing the way for the whole community.

Thanks to everyone I have met in life — family, friends, colleagues, classmates.

Your companionship, inspiration, support, and tolerance shaped who I am today and this project. Behind every line of code are traces you left behind.

Thank you.

---

## 🤝 Contributing

The project is in active development. Issues, feature requests, and code contributions are welcome.

First-time contributors can start with the three minimal paths in [CONTRIBUTING.md](CONTRIBUTING.md) (add a tool / fix a channel bug / fix a lint false positive); each explains which files to change and which gates to run. You can also pick small tasks from the [`good first issue`](https://github.com/cocosoft/Liri/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) label.

---

<div align="center">

**Liri · OpenLiri** — MIT License

Put an AI brain into both your terminal and messaging apps

</div>

