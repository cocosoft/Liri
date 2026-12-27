# 会话系统对标 Codex/DSH 三十八阶段 sidechat 并行与生命周期方案

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 37 阶段与 Bash 专项治理完成后，推进会话系统剩余的两个高价值对标差距（GitHub issues #55、#56）：
1. sidechat 独立标签页/并行打开体验（对齐 DSH `client-ui-sidechat` 右侧栏 tab）；
2. sidechat 生命周期缺口：禁止嵌套 sidechat、默认标题按父会话侧会话数量递增。

**Architecture:**
- sidechat 后端生命周期：`packages/service/src/session/gateway/forkSession.ts` 增加 sidechat 来源守卫（legacy/kernel 双链），HTTP handler 在 fork 前校验来源并计算 `侧边对话`/`侧边对话 (N)` 默认标题；客户端传本地化 titlePrefix，旧客户端不传时回退中文默认；
- sidechat 独立标签页：客户端新增纯模型 + Zustand sessionTabs store，`SessionTabBar` 在 ChatArea 顶部展示父会话 + sidechat 标签，支持切换/关闭；当当前会话为 sideChat 时自动根据 `parentSessionId` 补齐父/子标签；`parentSessionId` 在 sessionFlatten 中展平到客户端 Session。

**Spec:** 本文件；对标参考 `E:\PY\Documents\CODES\REF\BA_REF\deepseek-harness-master\packages\experimental\client-ui-sidechat`。

## 剩余差距（对标结论）

| 差距 | DSH/Codex 依据 | Liri 现状 | Issue | 本轮任务 |
|---|---|---|---|---|
| sidechat 无独立标签/并行入口 | DSH sidechat 在右侧栏 tab 打开，主对话保持可见 | 创建后直接 `switchSession(child)` 替换主对话；只能从侧会话筛选返回 | #55 | Task 1 |
| sidechat 可嵌套 + 无默认标题序号 | DSH fork.ts 拒绝 side→side，按来源侧会话数量生成 `侧边对话 (n)` | handler 无来源限制；未传 childTitle 走自动标题 | #56 | Task 2 |

> 说明：DSH 侧栏 tab 的完整右栏布局/窗口持久化/未使用 tab 静默归档、继承 todo/goal/queue 清理属于更大 UI/状态工程，记录为后续候选；本轮先交付独立标签条与生命周期守卫，保持事件事实源与 sidechat 只读策略不变。

## Global Constraints
- 事件日志仍为唯一事实源；不改变普通 fork 语义、不改变 sidechat 只读工具/提示策略；
- 先写失败测试（RED）→ 最小实现（GREEN）→ 相关回归 + typecheck + error-handling/complexity 门禁；单文件 ≤2000 行；
- 新字段/请求参数可选、向后兼容；HTTP 400 语义清晰；
- 提交后推送 `origin/main` 与分支，关闭 issues #55/#56，更新运行 worktree 并重启 daemon 验证 health 200。

## Task 1（Issue #55）：sidechat 独立标签条

**Files:**
- Modify: `client/src/types/session.ts`、`client/src/services/sessionFlatten.ts`（展平 parentSessionId）
- Create: `client/src/utils/sessionTabsModel.ts`（纯函数：upsert/ensure/close/nextActive）
- Create: `client/src/stores/sessionTabsStore.ts`（tabs 状态）
- Create: `client/src/components/ChatArea/SessionTabBar.tsx`
- Modify: `client/src/components/ChatArea/ChatArea.tsx`（挂载 SessionTabBar）
- Test: `client/src/tests/sessionTabsModel.test.ts`、`client/src/tests/sessionTabBar.test.tsx`

**Interfaces:**
- `SessionTab { sessionId: string; title: string; kind: 'main' | 'sidechat'; parentSessionId?: string }`
- `ensureSideChatTabs(tabs, { child: {id,title,parentSessionId?}, parent?: {id,title} })`：有 parent 时补齐父标签（kind main），并插入/更新子标签（kind sidechat）；
- `closeSessionTab(tabs, sessionId)` 返回 `{ tabs, nextActiveSessionId? }`（关闭 active 时优先父会话/相邻标签）；
- `SessionTabBar`：读取 `useSessionStore` 当前会话与 `chatSessions` 标题；当前会话为 sideChat 且有 `parentSessionId` 时自动 ensure 父/子标签；点击标签 `switchSession`；关闭当前标签时切到 nextActive 或父会话。

- [x] Step 1: 写失败测试：ensure/upsert/去重/关闭 active 回退父标签/关闭非 active 不移切；组件渲染父与 sidechat 标签、点击切换、关闭行为。
- [x] Step 2: `cd client && .\node_modules\.bin\vitest.exe run src/tests/sessionTabsModel.test.ts src/tests/sessionTabBar.test.tsx` 确认 RED。
- [x] Step 3: 实现纯模型/store/flatten/组件/挂载。
- [x] Step 4: GREEN + client typecheck + 相关测试 + build。

## Task 2（Issue #56）：sidechat 来源限制与默认标题序号

**Files:**
- Modify: `packages/service/src/session/gateway/forkSession.ts`（sideChat source 守卫，legacy + kernel 双链）
- Modify: `app/src/infrastructure/http/handlers/session-sidechat-handler.ts`（来源校验/默认标题/titlePrefix）
- Create: `app/src/infrastructure/http/handlers/session-sidechat-policy.ts`（纯函数：canUseAsSideChatSource / nextSideChatTitle）
- Modify: `client/src/services/sessionService.ts`、`client/src/components/ChatArea/SessionOrganizationPanel.tsx`（传 titlePrefix）
- Modify: `client/src/i18n/locales/zh/base.ts`、`en/base.ts`（sidechat 默认标题文案）
- Test: `app/tests/session/sessionSideChatPolicy.test.ts`、`app/tests/session/kernelFork.test.ts`

**Interfaces:**
- `canUseSideChatSource(source: { metadata?: Record<string, unknown> } | null): boolean`（metadata.sideChat===true ⇒ false）
- `nextSideChatTitle(params: { sourceId; sessions: Array<{ title?; metadata? }>; titlePrefix?: string }): string`：统计 `metadata.parentSessionId===sourceId && metadata.sideChat===true && !metadata.archivedAt` 的侧会话数量；0 ⇒ `侧边对话`，n ⇒ `侧边对话 (n)`；titlePrefix 可覆盖前缀；
- `forkSessionFrom` / `forkKernelSessionFrom`：`options.sideChat && source.metadata.sideChat===true` ⇒ 返回 `{ success:false, error:'a side conversation cannot be the source of another side conversation' }`；
- `POST /v1/sessions/:id/side-chat` body 新增可选 `titlePrefix`（string，非空才生效）；来源为 sideChat ⇒ 400；未传 childTitle 使用 nextSideChatTitle。

- [x] Step 1: 写失败测试：纯函数标题序号（0/1/2、忽略已归档、自定义 prefix）；fork 拒绝 side→side；handler/回归保持普通 fork 不写 sideChat。
- [x] Step 2: `cd app && bun test tests/session/sessionSideChatPolicy.test.ts tests/session/kernelFork.test.ts` 确认 RED。
- [x] Step 3: 实现 gateway 守卫 + handler policy + client titlePrefix。
- [x] Step 4: GREEN + app/client typecheck + 相关回归 + build。

## 执行记录

| 任务 | 状态 | 提交 | 验证 |
|---|---|---|---|
| Task 1（#55）sidechat 独立标签条 | done | 见紧随提交 | sessionTabsModel 3 pass + sessionTabBar 2 pass；client typecheck/build 通过；父/子标签自动补齐、点击切换、关闭当前标签回退父标签 |
| Task 2（#56）sidechat 生命周期 | done | 见紧随提交 | sessionSideChatPolicy 6 pass + kernelFork 1 pass；纯策略/fork side→side 拒绝/HTTP 400/默认标题序号/titlePrefix 覆盖；app/service typecheck 通过 |
| 回归与门禁 | done | — | 后端 16 tests、客户端 21 tests（含 i18n/flatten/sidebar）、error-handling/complexity 门禁通过；client build 通过 |
| 交付 | done | — | 提交推送 origin/main；关闭 GitHub issues #55/#56；运行 worktree 同步并重启 daemon 验证 health 200 |

