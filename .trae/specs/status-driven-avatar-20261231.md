# 状态驱动虚拟人形象（眼 / 耳 / 口 + 会话状态显示器）方案

> **状态**：✅ 已实施并合并到 `main`（2026-12-31；HEAD `70faa277b` 已推送 `origin/main`；Task 0–5 与 D1–D5 完成；client 577 文件 / 3136 用例通过，pre-commit 钩子通过）
> **日期**：2026-12-31
> **来源会话**：`session_my87is029c1593f7bd`（“虚拟人形象需有分寸”，2026-12-29）
> **范围**：`client/src/components/avatar/`（新增）、`client/src/avatar/`（新增纯状态层）、`client/src/components/ChatArea/`、`client/src/components/views/LiriPage.tsx`、设置面板、i18n、`client/src/services` 语音/TTS 状态适配；不改现有 Buddy 游戏/梦境模型与语音引擎
> **目标**：把“虚拟人”做成可关闭、低侵入、与真实会话状态同步的**状态显示器**（有耳朵/嘴巴/眼睛的感知反馈），不是抢戏的吉祥物，也不重复造 TTS/STT/多模态能力。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有语音/视觉/会话状态之上提供一个可选的、状态驱动的 2D Liri 形象，让用户一眼看出 Liri 正在听、想、执行工具、等审批、说话、暂停或出错，同时始终可关闭且不影响阅读和性能。

**Architecture:** 前端新增纯函数 `deriveAvatarState(avatarSignal)` 与轻量 SVG/CSS 渲染器 `LiriPresenceAvatar`；状态只消费现有权威源（sessionStore / SSE / 审批 inbox / 语音监听 / TTS 播放），不新建后端会话状态、不保存对话正文；语音/视觉能力继续复用 `voice_input`、`tts`、图片多模态、camera，不新增引擎依赖。

**Tech Stack:** React 19 + TypeScript + Zustand + 现有 SSE/HTTP 事件 + 原生 SVG/CSS（P0 不引入 Live2D/新 npm 依赖）+ vitest / Playwright 真机验证。

**Spec:** 本文档（`.trae/specs/status-driven-avatar-20261231.md`）

## Global Constraints

- 不新增 npm 依赖；P0/P1 不引入 Live2D 运行时；P2 才评估可插拔 Live2D/皮肤适配器。
- 不改现有 `BuddyAvatar`/`BuddySVG` 的成长、梦境、游戏模型；虚拟人与 Buddy 是两个概念，可复用皮肤但不耦合 Buddy 状态机。
- 不新建语音/TTS/视觉引擎；复用现有 `voice_input`、`tts`（含 `sanitizeForSpeech`）、图片多模态与 `camera`；不自动开启麦克风或摄像头。
- 虚拟人是**可选、可关闭**的展示层：不得阻塞输入/滚动/日志阅读，不写入对话正文，不把用户 prompt/路径/代码内容显示在形象上。
- 不复制后端状态：`AvatarState` 从现有权威源派生；不新增持久化“情绪/状态”记录（除用户展示偏好）。
- 遵循 `prefers-reduced-motion`、键盘可达性、屏幕阅读器不重复朗读装饰性文本（`aria-hidden`/可访问标签）。
- 单文件 ≤ 2000 行（R04-001）；纯状态计算与渲染分离，便于单测；生产代码零 mock（CS04）。

## Review Focus

1. **状态优先级/竞态**：审批、错误、听/说、工具执行同时出现时只显示一个主状态；断开 SSE/停止 TTS 后必须回落，不能卡在 speaking/tool_running。
2. **隐私**：默认不自动启动麦克风/摄像头；不渲染 prompt、文件路径、代码或审批内容；形象状态仅本机展示，不上传遥测正文。
3. **可关闭/低侵入**：默认策略、每会话/全局关闭、折叠后不占布局；深色模式、窄屏、批量看日志场景不抢焦点。
4. **感知语义真实**：耳朵=真实监听/唤醒状态（非假动画）；嘴巴=真实 TTS 播放状态（非一直张嘴）；眼睛=真实图片/视觉输入状态（非假“看见”）。
5. **性能/清理**：动画只在可见且非 reduced-motion 时运行；卸载/会话切换清理定时器、AudioContext/Analyser、SSE 订阅。

---

## 1. 来源会话分析与 issue 盘点

### 1.1 `session_my87is029c1593f7bd` 的主题

该会话是产品/运行状态咨询，不是单一 bug：

1. **虚拟人形象与感官**（[0]/[1]/[5]）：用户问是否想要虚拟人、要“把耳朵、嘴巴、眼睛配齐”；助手立场是“状态显示器，不是吉祥物”，需要真实状态联动、可关闭、声音优先。
2. **现状与 CI/issue 盘点**（[6]/[9]）：本地/远端分支、main CI、Eval Gate、issue 分类与建议（当时 main 被 `en/workspace.ts` 超 2000 行卡住）。
3. **回复中断原因**（[24]/[28]）：不是 IDE 杀进程；TAOR `CircuitBreaker` 因连续工具失败（FETCH_HEAD 权限、gh 被拦、API 限流等）熔断，`duplicate-turn-end` 抢先把熔断文案替换成占位“编排任务完成 1/1”。
4. **worktree 问题**（[29]/[35]）：worktree 共享 `.git` 放大 `FETCH_HEAD` 等并发写；无 git merge 冲突；残留 worktree 与 `safe.directory=*` 待治理。
5. **前端历史记录“像被隐藏”**（[36]/[39]）：四层收敛（首屏约 2 轮 + 过程组默认收起 + blocks 截断 + 静默过滤/折叠）。

### 1.2 该会话对应的 issue 与当前状态（2026-12-31 核对）

**已有 issue 全部已 closed，不再重复立项：**

| 会话发现 | 对应 issue | 当前状态 |
|---|---|---|
| 实时全双工 `/voice` 闭环 | #1779 | CLOSED |
| 唤醒词 `/wake` WS + `/v1/voice/wake/start` | #1780 | CLOSED |
| TTS 缺少 SpeechSanitizer（代码块/路径/表格被朗读） | #1851 | CLOSED（当前已有 `speechSanitizer`） |
| Windows 写隔离下 git fetch `.git/FETCH_HEAD` Permission denied | #1853 | CLOSED |
| main CI `en/workspace.ts` 超 2000 行 | #1849 | CLOSED（当前 1793 行） |
| worktree 残留 + 共享 `.git` 并发写 | #2623 | CLOSED |
| CircuitBreaker 把异构失败/成功轮都计 `tool_error` 误熔断 | #1864 / #2647 | CLOSED |
| 全局 `git safe.directory=*` 过宽 | #1876 | CLOSED |
| 长会话默认只显示最近约 2 轮、入口不可见 | #1875 | CLOSED |
| 项目上传/历史增长/遗留问题等 | #1494 / #1834 / #1836 | CLOSED |

**当前未覆盖的唯一产品空白：状态驱动虚拟人形象本身。** 现有 `BuddyAvatar`/`BuddySVG` 是伙伴成长/梦境/游戏皮肤，`LiriPage` 只放静态 BuddyAvatar，没有与“运行中/等审批/在听/在说/出错/暂停”联动的会话形象，也没有关闭/降级契约。故本文写方案，不新增重复 issue。

### 1.3 本次不做

- 不重新打开已关闭 #1779/#1780/#1851/#1864/#1875/#1849/#1853/#2623/#1876；
- 不修改 `MESSAGE_PAGE_LIMIT`/`ProcessGroupGate` 的既有历史可见性策略（#1875 已收口，有独立权衡）；
- 不新增语音模型、ASR/TTS 引擎、Live2D 依赖或后端会话状态表。

---

## 2. 目标 / 非目标

### 2.1 目标

1. **状态可见**：用户无需猜 Liri 在干什么，主状态一眼可辨：`idle / listening / thinking / tool_running / awaiting_approval / waiting_external / speaking / paused / error`。
2. **感官真实**：
   - **耳朵**：只在 `voice_input` 录音/唤醒监听真实开启时显示 listening/wake 状态；关闭立即回落；
   - **嘴巴**：只在 TTS 实际播放时 speaking（可选口型），播放结束/失败/静音立即停；
   - **眼睛**：只在图片/视觉工具（图片分析、camera、文档渲染视觉检查）相关上下文显示 focus/vision 反馈，不伪造“看见”。
3. **可关、可折叠、默认不打扰**：用户可一键隐藏；不阻断聊天/日志/输入；关闭即停止动画和音频分析。
4. **低耦合可演进**：P0 轻量 SVG/CSS；后续可替换 Live2D 或 Buddy 皮肤，不改变状态契约。
5. **可验证**：纯状态函数可单测；真实浏览器/桌面验证状态与关闭行为。

### 2.2 非目标

- 不做拟人化人格/情绪推断（不根据文本猜“开心/生气”并表演）；
- 不自动语音播报普通回复（除非用户显式调用 tts/开启设置）；
- 不替代 ChatMessage、审批卡、工作台或 Buddy 页面；
- P0/P1 不做 Live2D 绑定、口型音素级 lip-sync、3D 模型；不做云端形象渲染。

---

## 3. 架构设计

### 3.1 分层

```
现有权威源（不复制状态）
  sessionStore / SSE session:event / sessionStatus
  approval/inbox counts
  toolExecution / ReAct loop status
  VoiceInput / wake status（voice_input、/v1/voice/wake/status）
  TTS 播放层（audio element / playback state / 可选 AnalyserNode）
        │
        ▼
client/src/avatar/deriveAvatarState.ts   纯函数：信号 → AvatarState
client/src/avatar/avatarContract.ts      类型/优先级/不变量
client/src/avatar/useAvatarSignal.ts     React hook：订阅/清理（只读）
        │
        ▼
client/src/components/avatar/LiriPresenceAvatar.tsx
  SVG/CSS 状态渲染（眼睛/耳朵/嘴巴/表情/动作）
        │
  设置/布局：chat header 浮动、可折叠/隐藏；LiriPage 可选入口
```

### 3.2 状态契约（草案）

`client/src/avatar/avatarContract.ts`：

```ts
export type AvatarState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'tool_running'
  | 'awaiting_approval'
  | 'waiting_external'
  | 'speaking'
  | 'paused'
  | 'error'
  | 'offline';

export interface AvatarSignal {
  sessionStatus?: 'idle' | 'running' | 'paused' | 'error' | 'active' | string;
  streaming?: boolean;
  toolRunning?: boolean;
  pendingApproval?: boolean;
  waitingExternal?: boolean;      // 外部回复/审批等待，如适用
  voiceListening?: boolean;       // 真实录音/唤醒监听
  ttsSpeaking?: boolean;          // 真实 TTS 播放中
  speechAmplitude?: number;       // 0..1，可选（口型）
  error?: string | null;
  connected?: boolean;
}

export const AVATAR_STATE_PRIORITY: readonly AvatarState[] = [
  'offline',
  'error',
  'awaiting_approval',
  'waiting_external',
  'speaking',
  'listening',
  'tool_running',
  'thinking',
  'paused',
  'idle',
];

export function deriveAvatarState(signal: AvatarSignal): AvatarState;
```

**优先级原则（从高到低）：**

1. `offline`（SSE/后端断连）——显示离线/重连，不演假状态；
2. `error`——真实错误/熔断/发送失败；
3. `awaiting_approval`——有 pending approval，最需要用户注意；
4. `waiting_external`（仅在有明确外部等待信号时）；
5. `speaking`——TTS 正在播放，优先于 listening/tool 的普通动画（但审批/错误仍压过）；
6. `listening`——真实录音/唤醒监听；
7. `tool_running`——工具执行中；
8. `thinking`——本地模型流式/推理中但尚无工具；
9. `paused`——会话 paused/等待恢复；
10. `idle`——默认。

**不变量：**

- 任一时刻只渲染一个主 `AvatarState`，避免“又听又说又审批”的冲突画面；`speaking`/`listening` 可带次级小徽标（如“审批等待中”），但主表情唯一；
- `deriveAvatarState` 是纯函数，相同 signal 必得相同 state；未知/缺省字段安全回落 `idle`，不 throw；
- 断开连接/卸载/停止播放后状态必须回落；不使用无限 `setTimeout` 模拟状态；
- 文本/路径/审批内容不进入 AvatarSignal 或 DOM（只传布尔/枚举/短错误码）。

### 3.3 信号来源（全部复用现有，不造后端状态）

| 信号 | 来源 | 说明 |
|---|---|---|
| `sessionStatus` / `streaming` / `error` | `sessionStore` + 现有 SSE `session:event`/`/streaming` | 以服务端状态为准；`paused` 与 `#2727` 的 paused/streaming 冲突未修复前，Avatar 以 `sessionStatus` 优先，不自行猜 running |
| `toolRunning` | 聊天工具循环/现有 session event 的 tool start/end（或 streaming 标志在无更细信号时粗粒度） | 优先使用已有权威事件；缺事件时只做保守映射，不伪造 |
| `pendingApproval` | 现有 inbox/approval SSE 状态 | 只取是否 pending/数量，不取文案 |
| `voiceListening` | `voice_input` / `/v1/voice/wake/status`（#1780 已闭合）；`VoiceSessionIndicator` 现有状态可复用 | 麦克风仅在用户显式开始录音/唤醒时 true；stop/失败立即 false |
| `ttsSpeaking` / `speechAmplitude` | 现有 TTS 播放层（`tts`/voice 播放组件）；P0 只需播放 start/end/error 布尔；P1 可选 AnalyserNode 振幅 | 不新增后端持久状态；音频结束/暂停/切会话关闭必须清理 |
| 视觉上下文 | 图片附件/图片分析/camera/文档渲染等现有状态 | 仅用于“眼睛聚焦/视觉”小状态，不展示图像内容；camera 不自动开启 |

若现有前端播放层没有统一的 TTS 播放开始/结束事件，Plan Task T4 先在**播放组件/服务层**补一个客户端 `ttsPlaybackState` 事件（不改后端契约），再接入；不得用假定时器。

### 3.4 UI 与视觉行为

**P0 渲染（纯 SVG/CSS，无新依赖）：**

- 一个轻量 2D 角色（可参考现有 `BuddySVG` 的部件化思路，但独立组件 `LiriPresenceAvatar`，不复用 Buddy 成长数据）；
- 面部/姿态映射：
  - `idle`：轻呼吸/眨眼（reduced-motion 下静态）；
  - `thinking`：眼睛微动/思考指示（不假装输出文字）；
  - `tool_running`：小工具齿轮/眼睛聚焦，不显示命令内容；
  - `awaiting_approval`：抬起手/等待徽标，配色高亮；
  - `waiting_external`：等待态（可选 P0 仅后端信号存在时）；
  - `speaking`：嘴部开合（可选振幅驱动）+ 说话徽标；
  - `listening`：耳朵/麦克风指示 + 声波小动画（只在真实监听时）；
  - `paused`：低能量/暂停标记，区别于 idle；
  - `error`：警示色 + 短错误码/重试入口（不倾倒堆栈）；
  - `offline`：灰态/重连，不显示 idle 假平静。
- **位置**：
  - P0 放在 ChatArea 顶部/右下角浮动层（不占消息流、不覆盖输入框），可折叠为小徽标；
  - LiriPage/BuddyPage 可选大尺寸展示（P1，不作为 P0 依赖）；
  - 多会话时只跟随当前 active session；后台会话不驱动动画、不抢焦点。
- **关闭**：
  - P0 默认关闭/opt-in（或首次显示引导后用户选择）；开关在聊天头部/设置-外观或语音设置，状态持久化到本地用户偏好（不持久化 Avatar 情绪）；
  - 关闭后停止所有动画、订阅和 AudioContext；不改变语音/TTS 实际功能；
  - `prefers-reduced-motion: reduce` 自动关闭帧动画/口型，仅静态状态图标。
- **可访问性**：装饰性 SVG `aria-hidden`；可选状态文本 `aria-label`；不重复朗读聊天内容；键盘可聚焦关闭按钮。

### 3.5 与现有 Buddy / 语音 / TTS / 视觉的关系

- **Buddy**：保留成长/梦境/游戏；`BuddyAvatar` 作为伙伴页现有皮肤，不把 Buddy 等级/心情当作会话状态；P2 可允许选择 Buddy 风格皮肤，但状态仍由 `AvatarSignal` 驱动。
- **Eyes**：复用现有图片多模态/图片分析/camera；Avatar 只做“视觉输入/聚焦”状态反馈，不新造视觉判断。
- **Ears**：复用 `voice_input` 与唤醒设施（#1779/#1780 已 closed）；Avatar 不自动打开麦克风、不缓存音频、不做本地唤醒算法。
- **Mouth**：复用 `tts` + `speechSanitizer`（#1851 已 closed）；Avatar 只监听播放状态；不默认自动朗读，不把代码块/路径原样读出（sanitizer 已保证）。
- **会话状态**：以 `sessionStore`/SSE 为唯一真源；如果 `#2727` 的 paused/streaming 状态仍有冲突，Avatar 需要显示 `paused` 而不是 `speaking/running` 的假象，直到服务端收敛。

---

## 4. 实施任务（建议按阶段）

### Task 0: 基线与契约（P0 前置）

**Files:**
- Create: `client/src/avatar/avatarContract.ts`
- Test: `client/src/avatar/__tests__/avatarContract.test.ts`

- [x] **Step 1: 记录现状基线**：确认 `voice_input`、`tts`、`speechSanitizer`、`/v1/voice/wake/status`、`VoiceSessionIndicator`、`BuddyAvatar` 当前实现位置与状态；确认没有已有 Avatar 状态契约。
- [x] **Step 2: 写失败的契约测试**：枚举 `AvatarState` 优先级；`deriveAvatarState` 对 `offline/error/approval/speaking/listening/tool/thinking/paused/idle` 的真值表；未知字段回落 `idle`。
- [x] **Step 3: 实现 `avatarContract.ts`**（纯类型/常量/`deriveAvatarState`，不 import React/store/网络）。
- [x] **Step 4: 跑测试并提交**。

### Task 1: 只读信号 Hook（P0）

**Files:**
- Create: `client/src/avatar/useAvatarSignal.ts`
- Test: `client/src/avatar/__tests__/useAvatarSignal.test.ts`（或组件测试）
- Modify: `client/src/stores/`（仅增加只读 selector，如确需；不复制状态）

- [x] **Step 1: 写失败测试**：mock 权威 store/事件流，验证信号只读、切换会话更新、卸载清理订阅、断连回落 `offline/idle`。
- [x] **Step 2: 实现 hook**：订阅 sessionStore/SSE/approval/voice/TTS 播放状态；使用现有 selector；不新增全局单例状态。
- [x] **Step 3: 与 `deriveAvatarState` 接入并测试状态优先级。
- [x] **Step 4: 跑相关测试并提交**。

### Task 2: 轻量 Avatar 渲染器（P0）

**Files:**
- Create: `client/src/components/avatar/LiriPresenceAvatar.tsx`
- Create: `client/src/components/avatar/avatarStyles.css`（或 Tailwind class，遵循现有样式）
- Test: `client/src/components/avatar/__tests__/LiriPresenceAvatar.test.tsx`

- [x] **Step 1: 写失败测试**：每个 `AvatarState` 渲染对应语义/`data-avatar-state`；`prefers-reduced-motion` 下无动画；`aria-hidden`/关闭按钮可达。
- [x] **Step 2: 实现 SVG/CSS 组件**：状态切换、眨眼/嘴型/耳朵/眼睛部件；无 Live2D/无新依赖；只接收 state/amplitude/onToggle 等纯 props。
- [x] **Step 3: 跑测试并提交**。

### Task 3: 放置、开关与偏好持久化（P0）

**Files:**
- Modify: `client/src/components/ChatArea/ChatArea.tsx`（或头部组件挂载）
- Modify: `client/src/components/settings/`（外观/语音设置加入“显示虚拟形象”开关）
- Modify: `client/src/i18n/locales/zh/`、`en/`（文案）
- Test: 设置/持久化/关闭卸载测试

- [x] **Step 1: 写失败测试**：默认关闭或按确认的默认态；开关关闭后 Avatar 不渲染/停止动画与订阅；刷新后偏好持久化；每会话切换不串状态。
- [x] **Step 2: 实现挂载与设置 UI**：不遮挡输入/消息/日志；折叠按钮；窄屏/深色模式；i18n 文案。
- [x] **Step 3: 跑测试并提交**。

### Task 4: 眼/耳/口真实信号接线（P1）

**Files:**
- Modify: `useAvatarSignal.ts`
- Modify: 现有语音/TTS 播放相关组件/服务（只补客户端播放状态事件，如缺失）
- Modify: 图片/相机/文档视觉状态读取点（只读）
- Test: 状态联动测试

- [x] **Step 1: 写失败测试**：
  - voice_input 录音/唤醒 true → `listening`；stop/失败 → 回落；
  - TTS 播放开始/结束/错误 → `speaking` 开始/结束；
  - 浏览器 `prefers-reduced-motion` → 无动画；
  - 未授权麦克风/摄像头不启动、不改变状态。
- [x] **Step 2: 接入真实信号与清理**：`voice_input`/wake status、TTS playback start/end/error；视觉输入只做 focus 状态；不新增后端接口。
- [x] **Step 3: 真机验证**：开始/停止监听、TTS 播放/静音、切换会话、关闭 Avatar；无残留 AudioContext/timer/订阅。
- [x] **Step 4: 跑测试并提交**。

### Task 5: 与 Buddy/皮肤边界与可选扩展（P2）

**Files:**
- Create: `client/src/components/avatar/avatarSkinRegistry.ts`（如需要）
- Test: 皮肤切换不影响状态/关闭

- [x] **Step 1: 定义皮肤接口**（SVG/CSS 皮肤；Live2D adapter 后续实现）。
- [x] **Step 2: 可选复用 Buddy 风格皮肤**（只共享视觉组件，不共享 Buddy 成长状态；默认仍用 LiriPresenceAvatar）。
- [x] **Step 3: 评估 Live2D**（仅另开 spec；本方案不引入依赖）。
- [x] **Step 4: 测试/评审后提交**。

---

## 5. 验收与测试矩阵

| 场景 | 预期 |
|---|---|
| 默认/首次打开 | 按确认默认策略（P0 建议默认关闭，用户开启后持久化）；不阻塞聊天 |
| 普通对话流式 | `thinking` → `tool_running`（若有工具）→ `idle`；无假 speaking |
| 等待审批 | `awaiting_approval` 优先于 thinking/tool；审批结束回落 |
| 语音监听 | 只有真实开始录音/唤醒才 `listening`；停止/失败立即回落；无麦克风时不打开权限 |
| TTS 播放 | 播放开始 `speaking`，结束/暂停/报错立即停止；sanitized 文本/代码块不误读；关闭 Avatar 不影响 TTS 功能 |
| 图片/视觉输入 | 视觉上下文指示不泄露图片内容；不自动开摄像头 |
| paused/断连/错误 | 展示 `paused` / `offline` / `error`，不显示假 idle/running；不残留状态 |
| 关闭/折叠 | 关闭后无动画、无订阅、无 AudioContext；偏好持久化；窄屏/深色/键盘可用 |
| reduced motion | 无帧动画/口型；静态状态仍可辨 |
| 性能 | 动画不引起明显掉帧；切会话/路由卸载清理全部资源 |
| 安全/隐私 | 不向 AvatarSignal/DOM/遥测写 prompt、路径、代码、审批正文；不默认自动录音/拍照 |

**验收命令（按仓库现有脚本）：**

- `bun run test -- client/src/avatar client/src/components/avatar`（或对应的 vitest/ bun test）
- `bun run typecheck`（client 包）
- `bun run lint` / 相关 i18n/可访问性测试
- 真机浏览器：`/chat` 开启/关闭、流式、审批、语音监听、TTS 播放、切换会话、reduced-motion

---

## 6. 风险、回滚与已确认决策

**风险：**

1. **状态冲突**：`sessionStatus=paused` 与 `streaming=true`（#2727）未修复前，Avatar 必须按优先级显示 paused，避免假 running；
2. **过度拟人**：不做情绪推断/不看内容猜表情；只用客观状态；
3. **性能/干扰**：P0 默认关闭/可折叠；仅当前可见会话动画；reduced-motion 静态；
4. **隐私**：默认不申请麦克风/摄像头权限；不展示敏感文本；关闭即清理；
5. **Buddy 边界**：不修改 Buddy 存储/梦境/成长数据；共享皮肤只是可选视觉层。

**已确认决策（2026-12-31 按建议固化）：**

- [x] **D1 默认策略**：P0 默认关闭、用户可开启并持久化偏好（避免首次打扰；不做首次引导自动显示）。
- [x] **D2 位置**：ChatArea 右下浮动为默认位置；LiriPage 大尺寸展示放 P1，不作为 P0 依赖。
- [x] **D3 皮肤**：P0 使用纯 SVG/CSS 独立 `LiriPresenceAvatar`；Buddy 风格皮肤/Live2D 放 P2 另评（不引入依赖）。
- [x] **D4 状态范围**：P0 覆盖 `idle/thinking/tool_running/awaiting_approval/paused/error/offline + listening/speaking`；`waiting_external` 无权威信号时不展示。
- [x] **D5 口型**：P0 仅做说话开合动画/可选 amplitude；不做音素级 lip-sync。

---

## 7. 实施建议

1. **先做 Task 0–Task 3（P0）**：纯状态 + SVG + 开关/持久化，不依赖语音/TTS 细节，能最快验证“状态显示器且可关”；
2. **再做 Task 4（P1）**：接 ears/mouth 真实信号，复用已闭合的 #1779/#1780/#1851 能力；
3. **最后 Task 5（P2）**：Live2D/Buddy 皮肤另开评估，不阻塞主链路；
4. D1–D5 已于 2026-12-31 确认；Task 0–5 已实施、验证并合并到 `main`（`70faa277b`，已推送 `origin/main`）；后续 Live2D 另开 spec。
