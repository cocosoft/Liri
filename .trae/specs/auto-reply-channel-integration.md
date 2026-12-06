# 自动回复接渠道入站 —— 立项与实施方案

> 版本 0.1 ｜ 日期 2026-12-06 ｜ 状态：**M1–M3 已实施；M4 本机端到端（mobile 通道）已通过；外部 IM 待人工复验**
> 来源：`dev_docs/20261203/Agent治理方案-20261203.md` §10.3「自动回复：入口已隐藏；接渠道入站待单独立项」
> 边界：本方案只做**渠道入站 → 规则自动回复**；不改变 Agent 对话链路、不新增 IM 平台适配。

---

## 1. 现状事实（已回仓核对）

| 事实 | 证据 |
|---|---|
| 规则引擎已存在：优先级排序、冷却、正则/子串匹配、函数型回复、持久化、统计 | `app/src/auto-reply/AutoReplyEngine.ts`（`process()` 已实现） |
| 引擎已作为单例导出，并经门面暴露读取/注册/统计 | `app/src/auto-reply/index.ts`、`app/src/entrypoints/coreApiAppDepsFacades.ts` |
| HTTP 仅有 CRUD，`AutoReplyEngine.process()` **无调用方** | `app/src/auto-reply/...`、`app/src/runtime/api/...` |
| 「自动回复」导航入口已隐藏（路由保留） | `client/src/config/navRegistry.ts`（2026-12-03 Agent 治理） |
| 渠道入站统一入口已存在：去重 → DM 策略 → 共享会话 → 对话链路，出站经 `onOutbound` | `app/src/infrastructure/http/handlers/channel-handlers.ts`（`inbound.setMessageHandler`）、`packages/channels/src/channels/routing/messageRouter.ts` |

**结论**：缺的不是"规则能力"，而是**入站管线上的接线点**与**安全/观测约束**。

---

## 2. 目标与非目标

**目标**

1. 渠道入站消息在进入 Agent 对话**之前**，先尝试规则自动回复；
2. 命中规则 ⇒ 直接经渠道 `outbound` 回复，**不创建/不续跑对话轮**（零模型成本）；
3. 未命中 / 规则异常 ⇒ **fail-open** 继续走既有对话链路（不得因自动回复失败吞消息）；
4. 复用既有 DM 策略、去重、出站重试；补齐**每发送者冷却、自身/机器人消息过滤、审计事件**；
5. 恢复「自动回复」入口并展示命中统计。

**非目标（v1 不做）**

- ❌ 不做 LLM 生成式自动回复（规则回复是确定性的；生成式归对话链路）；
- ❌ 不做群聊 @ 规则、富媒体回复（文本先行）；
- ❌ 不新增 IM 平台适配器；
- ❌ 不改变 `routeChannelMessage` 的对话/工具语义。

---

## 3. 决策记录

| # | 决策 | 理由 |
|---|---|---|
| D1 | 接线点放在 `routeChannelMessage` **去重 + DM 策略之后、对话创建之前** | 自动回复不得绕过既有的帧去重与 DM 授权；放在 handler 最前面会形成第二条判定链（INV-EC-A1） |
| D2 | 以**端口/回调**注入 `preChatHook`，不在 `packages/channels` 里 import app | 保持包边界（channels 不依赖 app）；app 侧注入 `autoReplyEngine.process` 适配器 |
| D3 | 命中即**短路**：不写用户消息、不建会话、不产生 `turn/start` | 规则回复是确定性应答，进入对话会造成"用户没说话却产生一轮"的假象与成本 |
| D4 | 规则异常/超时 ⇒ fail-open 继续对话，并写 warn 审计 | 自动回复是增强能力，不得成为消息丢失点（CS03 回退最小化 + 可观测） |
| D5 | 命中/未命中都写结构化事件（含 ruleId / channel / sender 哈希） | 与 INV-EC-O1/O2 一致；敏感字段不入日志 |

---

## 4. 架构与数据流

```
渠道入站 (inbound.setMessageHandler)
  └─ routeChannelMessage(message, { dmPolicy, preChatHook, onOutbound, ... })
       ├─ dedup（既有）
       ├─ DM 策略授权（既有）
       ├─ preChatHook(ctx)          ← 新增（app 注入）
       │    ├─ handled=true  → onOutbound(response) → 审计 → 结束
       │    └─ handled=false → 继续
       └─ 对话链路（既有）
```

**`preChatHook` 契约（channels 包内定义，app 实现）**

```ts
export interface PreChatHookContext {
  channel: string;
  senderId: string;
  content: string;
  messageId: string;
  metadata?: Record<string, unknown>;
}
export interface PreChatHookResult {
  handled: boolean;
  /** handled=true 时的文本回复（由管线统一经 onOutbound 发送） */
  response?: string;
}
/** 抛错/超时 ⇒ 管线按 fail-open 继续对话 */
export type PreChatHook = (
  ctx: PreChatHookContext
) => Promise<PreChatHookResult>;
```

**app 侧适配器**（`app/src/auto-reply/preChatAutoReply.ts`）：

- 入参 → `autoReplyEngine.process(content, channel, senderId)`；
- `handled && response` ⇒ 返回 `{ handled: true, response }`；
- 规则函数返回非字符串 / 空串 ⇒ 视为未命中（不发送空消息）；
- 捕获异常 ⇒ `{ handled: false }` + warn 日志（fail-open）。

---

## 5. 安全、限流与观测

| 项 | 规则 |
|---|---|
| 授权 | 复用 `options.dmPolicy`（pairing / allowlist / open）**之后**执行；未授权发送者不触发自动回复 |
| 冷却 | 规则级 `cooldown`（既有）+ **发送者级冷却**（同一 channel+sender 最小间隔，默认 3s，防刷屏） |
| 回环防护 | 忽略 `senderId` 为自身/bot/`unknown` 的消息；同一 `messageId` 已被 dedup 拦截 |
| 频率 | 单会话每分钟命中上限（默认 20）；超限只记录不回复并继续对话 |
| 规则安全 | 规则数上限 100（既有）；pattern 长度上限（如 512 字符）；非法正则注册时拒绝 |
| 观测 | 事件 `auto_reply/handled`、`auto_reply/skipped`（reason: no_match / cooldown / rate_limit / error）；统计沿用 `getStats()` |
| 隐私 | 事件只写 sender 哈希与内容长度，不写原文；回复内容不落事件正文 |

---

## 6. 里程碑与验收

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M1 接线** | `preChatHook` 契约 + `routeChannelMessage` 调用点 + app 适配器 | 单测：命中 ⇒ `onOutbound` 收到规则文本、**不创建会话**；未命中 ⇒ 继续对话 |
| **M2 安全与限流** | 发送者冷却、速率上限、自身/bot 过滤、fail-open | 单测覆盖 4 条拒绝路径；规则抛错时消息仍进入对话 |
| **M3 UI 与观测** | 恢复 `/autoreply` 导航入口（工作台「自动化」组）、展示命中/跳过统计与最近事件 | 真机：规则 CRUD → 渠道发消息 → 统计 +1；导航可见 |
| **M4 真机验收** | 至少 1 个渠道（QQ/微信/Discord）端到端 | ① 命中规则 ⇒ 渠道收到回复、会话列表无新会话；② 未命中 ⇒ 正常对话；③ 冷却期内重复消息不重复回复；④ 审计事件可查 |

**回归**：`packages/channels` 路由单测、`app/tests/channels/**`、`inboxReplyTiers` 不受影响；`lint:arch` 0 error。

---

## 7. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| 管线短路误伤正常对话 | 用户消息被规则吞掉 | 默认 `enabled=false`；规则需显式启用；未命中/异常 fail-open |
| 自动回复被用于刷屏 | 渠道风控/封号 | 发送者冷却 + 每分钟上限 + 允许按渠道禁用 |
| 规则正则回溯爆炸 | 事件循环阻塞 | pattern 长度上限 + 注册期语法校验；后续可评估 RE2（另行评审） |
| 包边界破坏 | 架构门禁红 | 端口注入（D2），channels 不 import app |

**回滚**：`AutoReplyEngine` 默认关闭 + 移除 `preChatHook` 注入即回到现状；不触碰对话链路，单提交可 revert。

---

## 8. 已确认决策（2026-12-06 用户裁定）

1. 默认开关：全局 `enabled` 默认 **关**，由用户在 `/autoreply` 显式开启。
   > M1 落地：新建规则经 `POST /v1/auto-reply/rules` 默认 `enabled=false`（用户显式传 `true` 才启用）；
   > 引擎级全局开关的持久化与切换端口留至 M2（当前以「无启用规则即无回复」等效保证）。
2. 回复形态：v1 **仅文本**（富媒体归后续版本）。
3. 适用范围：v1 **仅 DM**（与既有 `dmPolicy` 同口径，群聊不触发）。
4. 导航入口：**M3 验收通过后**恢复 `/autoreply`，避免"配置了但不生效"重演。

---

## 9. 实施记录

### M1 接线（2026-12-06，已实施）

| 文件 | 变更 |
|---|---|
| `packages/channels/src/channels/routing/messageRouterContract.ts` | 新增 `PreChatHookContext` / `PreChatHookResult` / `PreChatHook`；`RouteMessageOptions.preChatHook?` |
| `packages/channels/src/channels/routing/messageRouter.ts` | 在 IngestFunnel 之后、共享会话写入之前执行 hook；命中 ⇒ `onOutbound` 回复 + `finalizeMessage` + 链追踪 `auto_reply/ok` + 返回 `auto_reply_handled`；未命中/异常 ⇒ fail-open 继续对话 |
| `packages/service/src/runtime/api/autoReplyPorts.ts` | `AutoReplyPort.process(message, channel, sender)` + `AutoReplyProcessResult` |
| `app/src/entrypoints/coreApiAppDepsFacades.ts` | `process` 门面实现（仅命中且非空文本才短路） |
| `app/src/infrastructure/http/handlers/channel-handlers.ts` | `buildPreChatAutoReplyHook()`（v1 仅 DM；`isDirectMessage === false` 跳过）+ 两个 `routeChannelMessage` 调用点接线 |
| `app/src/infrastructure/http/handlers/auto-reply-handlers.ts` | 新建规则默认 `enabled=false`（决策 1） |
| `app/tests/channels/MessageRouter.test.ts` | 新增 4 项：命中短路 / 未命中继续 / 抛错 fail-open / 空回复继续 |

**验证读数（2026-12-06）**

- `bun test tests/channels/MessageRouter.test.ts`：**18 pass / 0 fail**
- `bun test tests/channels/messageRouterContract.test.ts tests/channels/messageRouterOrdering.test.ts tests/http/auto-reply-handlers.test.ts`：**16 pass / 0 fail**
- `bun run typecheck`：**exit 0**
- `bun run lint:arch`：**exit 0**（错误 0 / 警告 14，均为存量）

### M2 安全与限流（2026-12-06，已实施）

| 文件 | 变更 |
|---|---|
| `app/src/auto-reply/preChatAutoReply.ts`（新增） | 钩子工厂：仅 DM、自身/bot/unknown 过滤、发送者冷却（默认 3s）、会话每分钟上限（默认 20）；只有**真正回复**才计入冷却/速率；异常不吞（由路由 fail-open） |
| `app/src/auto-reply/defaults.ts`（新增） | 冷却/速率默认值单一事实源（`lint:consts` B 类豁免位） |
| `app/src/auto-reply/index.ts` | 导出钩子工厂与常量 |
| `app/src/infrastructure/http/handlers/channel-handlers.ts` | 改为**懒加载单例**（冷却/速率状态驻留闭包，必须全进程唯一）；初始化失败 ⇒ 返回 `undefined` 并留痕（不阻断入站） |
| `app/src/infrastructure/http/handlers/auto-reply-handlers.ts` | `parsePattern`：长度上限 512 + 注册期拒绝非法正则（400） |
| `app/tests/auto-reply/preChatAutoReply.test.ts`（新增） | 9 项：命中 / 未命中不占冷却 / 冷却 / 跨渠道隔离 / 每分钟上限 / 群聊 / bot 过滤 / 空回复 / selfIds |
| `app/tests/http/auto-reply-handlers.test.ts` | 新增 2 项：pattern 超长 400、非法正则 400 |

**验证读数（2026-12-06）**

- `bun test tests/auto-reply/preChatAutoReply.test.ts tests/http/auto-reply-handlers.test.ts tests/channels/MessageRouter.test.ts`：**38 pass / 0 fail**
- `bun run typecheck`：**exit 0**
- `bun run lint:arch`：**exit 0**（错误 0 / 警告 14；R00-003 动态跨层 36→37，新增 1 处钩子懒加载导入，仅上报）

**边界说明**：`auto_reply/handled|skipped` 结构化事件归 M3（UI 与观测）；当前拒绝路径以 logger（debug/warn）留痕。

### M3 UI 与观测（2026-12-06，已实施）

| 文件 | 变更 |
|---|---|
| `client/src/config/navRegistry.ts` | 恢复 `wb-autoreply`（工作台「自动化」组，order 20） |
| `app/src/auto-reply/preChatAutoReply.ts` | 命中/跳过**按原因计数**（ignored_sender / group / cooldown / rate_limit / no_match / error）+ **有界**最近事件（50 条，sender 仅 sha256 前 12 位，不存原文/回复正文）；`initPreChatAutoReplyHook` 全进程唯一实例、`getPreChatAutoReplyStats`、`mergeAutoReplyStats` |
| `app/src/auto-reply/defaults.ts` | `MAX_RECENT_EVENTS = 50` |
| `app/src/entrypoints/coreApiAppDepsFacades.ts` | `getStats` = 引擎统计 + 预处理统计（`skip` / `recent`） |
| `app/src/infrastructure/http/handlers/channel-handlers.ts` | 钩子单例下沉到 auto-reply 域（`initPreChatAutoReplyHook`），handler 只注入端口 |
| `client/src/services/autoReplyService.ts` | `AutoReplyStats` / `AutoReplyEvent` / `AutoReplySkipReason` 类型 |
| `client/src/components/views/AutoReplyPage.tsx` | 统计卡片（已处理/命中/跳过/规则数）+ 跳过原因标签 + 最近事件列表 + 刷新按钮 |
| `client/src/i18n/locales/{zh,en}/workspace.ts` | `autoReply.stats.*` / `autoReply.skipReason.*` / `recentEvents` / `eventHandled` |
| `app/tests/auto-reply/preChatAutoReply.test.ts` | 新增 7 项：事件隐私/哈希、拒绝原因计数、error 计数 + 上抛、事件上限、统计合并 |
| `client/src/tests/agentGovernanceWiring.test.ts`、`client/src/config/__tests__/workbenchGroups.test.ts` | 更新为 M3 口径（入口恢复、自动化组 2 项、总数 30） |

**验证读数（2026-12-06）**

- `bun test tests/auto-reply/preChatAutoReply.test.ts tests/http/auto-reply-handlers.test.ts tests/channels/MessageRouter.test.ts`：**45 pass / 0 fail**
- `cd client && bun run test`：**1328 pass / 0 fail**（194 文件）
- 后端 `bun run typecheck` / 前端 `bun run typecheck`：**exit 0**
- `bun run lint:arch`：**exit 0**（错误 0 / 警告 14；R00-003 动态跨层 37 处，仅上报）

**M3 剩余（M4 真机验收前）**：结构化 `auto_reply/*` 事件尚未接入全局事件日志（当前为进程内有界事件 + 日志留痕），如需跨重启审计归 M4 决定。

### M4 本机端到端验收（2026-12-06，mobile 通道已通过）

后端以当前代码重启（`bun app/src/main.ts --http-port 18990 --http-only`），用移动端通道完成闭环：

1. `POST /v1/channels/mobile/pairing/code` + `verify` ⇒ 设备 token；
2. `POST /v1/auto-reply/rules`（`enabled=true`）建规则（pattern `m4-ping`）；
3. `POST /v1/channels/mobile/messages`（`Authorization: Bearer <device token>`，文本含关键词）；
4. 读数：`stats.matched` **0 → 1**、`totalProcessed` 0 → 1、`recent[0] = {channel:"mobile", outcome:"handled", replyLength:7}`、`skip` 全 0；
5. `GET /v1/sessions`：**191 → 191，未创建会话**（命中短路生效）；
6. 清理：删除测试规则。

**仍需外部 IM 的人工复验（不在自动化能力内）**：QQ / 微信 / Discord 需真人从客户端发消息；建议按 §6 M4 的四项口径复验（命中回复、无新会话、冷却不重复、事件可查）。另：当前结构化事件为进程内（重启清空），跨重启审计需接入全局事件日志（另行评估）。
