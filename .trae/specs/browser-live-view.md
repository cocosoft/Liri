# 客户端实时浏览器视图（Live Browser View）方案

- 日期：2026-12-31
- 状态：**待评审**（未实施）
- 关联：`.trae/specs/tauri-browser-panel.md`、`packages/tool-browser/`、`client/src-tauri/src/commands/browser.rs`、`client/src/components/views/BrowserPage.tsx`
- 参考项目：`deepseek-harness`（下称 dsh，`E:\PY\Documents\CODES\REF\BA_REF\deepseek-harness`）

---

## 1. 问题与目标

**现状（取证）**

| 侧 | 现状 |
|---|---|
| Agent 浏览器 | `packages/tool-browser` 的 Playwright 驱动：进程级共享浏览器（系统 Chrome / Edge / 内置 Chromium，headed 默认），每会话一个 `BrowserContext`；动作 navigate/click/fill/screenshot/get_content/get_tabs/back/reload/close；截图落盘为文件后在聊天里展示，**没有实时画面通道**，也没有 `/v1/browser` HTTP 端点 |
| 客户端浏览器 | `/browser` 页 + Rust `commands/browser.rs`：独立 Tauri `WebviewWindow`，用户自行输入地址、读正文、插入输入框；**与 Agent 浏览器是两套会话（Cookie 不共享）** |
| Tauri | `tauri = { version = "2.11", features = ["tray-icon", "devtools"] }`，**未启用 `unstable`**（多 webview / 主窗口内嵌子 webview 不可用） |

**目标**：在客户端里直接看到 Agent 的 browser 工具正在操作的页面（实时画面），并可选择由用户接管操作（点击/输入）。

**非目标（v1）**：不合并用户 `/browser` 窗口与 Agent 浏览器的 Cookie/登录态；不做 Tauri 内嵌原生 webview 自动化。

---

## 2. dsh 是怎么做的（事实）

- **用户侧栏浏览器**：Electron 桌面端用 `<webview>` / `WebContentsView` 做右侧 Sidebar 的 Browser tab；`keepMounted` 保活、按 Workspace 的**非持久** partition 共享站点存储；guest 严格策略（无 Node/preload、禁止下载/弹窗/权限/嵌套 webview、不继承应用协议与鉴权转发）。
- **dsh 故意不把侧栏 webview 和自动化接在一起**：其笔记明确写"no remote-debugging endpoint or browser-use integration"；`browser-use` 是独立的 MCP provider（Playwright MCP / Chrome DevTools MCP / Stagehand），按 Session 拥有浏览器。

⇒ 可借鉴的是**生命周期（保活/按需释放）、隔离策略、接管边界**，而不是"把宿主 webview 当 Agent 浏览器"。

---

## 3. 为什么不能照抄 dsh 的 webview 方案

1. **Liri 是 Tauri 不是 Electron**：Tauri 没有 HTML `<webview>` 标签；主界面内嵌子 webview 需 `unstable` 特性 + `Window::add_child`，且是**原生子视图浮在 DOM 之上**——z-index、裁剪、抽屉/弹窗遮挡、滚动与缩放都要自行管理；三平台引擎不同（WebView2 / WKWebView / WebKitGTK）。
2. **自动化接不进去**：WKWebView / WebKitGTK 没有 CDP；WebView2 只能靠 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port` 开 CDP（仅 Windows）。而 `tool-browser` 已是 Playwright，本身就握有 CDP，不需要再造一套。
3. **会造成双轨**：旧方案 `tauri-browser-panel.md` D4 已定"自动化唯一实现是后端 `browser` 工具"；在 Tauri 侧再做 WebView 自动化违反该决策与 CS01。

---

## 4. 可选方案对比

| 方案 | 做法 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| **A. CDP 实时画面 + 输入转发**（推荐） | 后端 Playwright 页面开 CDP `Page.startScreencast`，经本机 WebSocket 推帧给客户端；用户输入经 WS 转回 Playwright | 跨平台；web / Tauri 都能用；单一自动化栈；真实 Chrome 渲染；无需 `unstable` | 不是原生控件（是实时画面/远程控制）；帧率与输入延迟有损；IME/下载/剪贴板受限 | **v1 主方案** |
| B. Tauri 内嵌原生 webview 当 Agent 浏览器 | `unstable` 多 webview + 平台 API/CDP 驱动 | 视觉上是"真控件" | 跨平台 CDP 缺口；z-order/裁剪复杂；双轨；Windows-only 才可用 | v1 否决，可单独立 Windows 实验 |
| C. dsh 式用户侧栏 webview（不接 Agent） | 把现有独立 `/browser` 窗口搬进工作台停靠 tab | 体验最好，可读登录态页面 | 与"展示 Agent 浏览器"无关；仍受 `unstable` 限制 | 另立项，不混入本方案 |
| D. 只改进截图展示 | 每个动作后多贴几张延迟截图 | 改动最小 | 不是实时，无法接管 | 仅作兜底，不满足诉求 |

---

## 5. 推荐方案 A 设计

### 5.1 数据流

```
Playwright page（后端）
  └─ CDP Page.startScreencast(jpeg, quality 60, maxWidth 1280, maxHeight 800)
       └─ Page.screencastFrame ──▶ BrowserLiveHub（每会话/标签页一订阅集）
             └─ ack(screencastFrameAck) + WebSocket 帧下发（丢旧保新，不排队）
                  └─ 客户端面板 <canvas>/<img> 渲染
客户端输入（接管模式）
  └─ WebSocket 上行 input 消息（mouseMove/Down/Up/Wheel、keyDown/Up、insertText、scroll）
       └─ BrowserLiveHub 校验白名单/频率 ──▶ page.mouse / page.keyboard（Playwright）
```

### 5.2 后端（`packages/tool-browser` + 本地 HTTP 服务的 WebSocket）

- **Live 附着**：`BrowserSessionDriver` 新增能力——对当前活动 page 调 `page.context().newCDPSession(page)`，`Page.startScreencast`；监听 `Page.screencastFrame` 后先 `Page.screencastFrameAck({ sessionId })`，再广播给该 `(sessionId, tabId)` 的订阅者。
- **按需启停**：无订阅者 / 面板断开 / 会话关闭 / 空闲关闭 / 切页签 → `Page.stopScreencast` + detach；**不保留后台推流**（防止 CPU/带宽泄漏）。
- **多标签页**：只推当前活动页签；客户端从 `get_tabs` 列表切换 → 重新附着到目标页签的 page。
- **传输**：本地 HTTP 服务新增 WebSocket `/v1/browser/live?sessionId=...&tabId=...`（仅回环、沿用现有 API 鉴权；非鉴权请求 401）。控制消息为 JSON，帧可按二进制/JSON base64；心跳 15s；背压策略：新帧覆盖旧帧，不排队。
- **输入转发**：入站 `input` 消息用闭合 schema 校验 + 频率限制；坐标需按 viewport 换算；转发到 Playwright `page.mouse.*` / `page.keyboard.*`（文本用 `keyboard.insertText`）。
- **导航拦截不变**：浏览器导航仍走 Playwright `route` 拦截（SSRF/私网/`file://` 规则原样生效，输入通道不能绕过）。
- **控制权**：每会话一个 `controlOwner: 'agent' | 'user'`，默认 `agent`。
  - 用户点"接管" → 切 `user`；此时新的 `browser` 工具动作直接返回结构化拒绝（如 `browser_user_in_control`），避免与用户抢输入。
  - 用户释放 → 回到 `agent`。
- **日志/事件**：帧数据不落盘、不进日志；接管开始/结束记本地审计事件即可（UI 可见，非模型可见，不涉及"模型可见⇔已落盘"红线）。

### 5.3 前端（`client`）

- 新增工作台页 `/browser-live`（或并入对话侧栏/Inspector，待定见 §7）：
  - 画布：`<canvas>`（或 `<img>`）等比显示帧；
  - 工具栏：当前 URL、标签页下拉、后退/前进/刷新、**接管开关**、状态徽标（AI 操作中 / 你操作中 / 未连接 / 浏览器未启动）；
  - 空状态：「AI 尚未打开浏览器」；若该会话已有 browser 页签则自动附着。
- 输入映射：
  - 指针坐标按画布缩放 + `devicePixelRatio` 换算为页面 CSS 坐标；
  - 键盘 `keydown/keyup` 转发；F5 / Ctrl+R 等转为 `reload` 指令而非透传；
  - IME：`compositionend` 走 `insertText`；粘贴文本同样用 `insertText`；v1 不支持文件上传/剪贴板读取，给出提示。
- 生命周期：面板不可见或切走路由 → 断开 WS（停止推流）；重连指数退避；会话结束显示终态。
- 与现有 `/browser` 独立窗口的关系：**保留**；新增「交给 AI 处理此页」入口（把 URL/可选正文交给当前会话），Agent 仍用 Playwright 打开自己的上下文（cookie 不共享，明确边界）。

### 5.4 安全边界

- WS 仅 loopback + 现有鉴权；不公网暴露；不做未鉴权推流。
- 帧只进内存，不写磁盘/日志；截图仍归既有 `screenshotStore` 管理。
- 远程页面依旧不能访问宿主任何 IPC/API；画面流不是宿主 IPC。
- 用户接管输入属于用户本人操作，不经工具权限链，但 UI 必须持续显示"接管中"，且此时 Agent 工具动作被锁。
- 不新增 remote-debugging 端口暴露到外部；CDP session 仅在进程内。

### 5.5 验收标准（可测）

1. **实时可见**：Agent 执行 `navigate/click/fill` 后，面板 500ms 内可见变化；稳定帧率 5–10fps（1280×800、jpeg q60），单会话带宽有上限（验收记录实测值）。
2. **接管可用**：点击/键入（含中文 IME）/滚动生效；释放后 Agent 继续；接管期间 `browser` 工具动作返回结构化拒绝。
3. **无泄漏**：面板关闭/切路由/会话停止后，后端无订阅者即 `stopScreencast`（断言无残留 CDP session / 无持续 CPU）。
4. **安全**：未鉴权 WS 401；`file://`、私网/环回导航仍被拒；帧不落盘（无相关文件/日志）。
5. **环境**：web 模式（非 Tauri）可用；Tauri 桌面端可用；面板仅在有 browser 会话的上下文中出现。

### 5.6 里程碑

| 里程碑 | 内容 | 验收 |
|---|---|---|
| M1 | 后端 Live hub + 只读 WS 帧流 | 标准 1、3、4 |
| M2 | 客户端面板渲染 + 空状态 + 断连重连 | 标准 1、5 |
| M3 | 用户接管输入转发 + 控制权锁 | 标准 2、4 |
| M4（可选） | 多标签页切换体验、审计事件 | — |

### 5.7 风险与回滚

| 风险 | 缓解 |
|---|---|
| CDP screencast 仅 Chromium 支持 | 当前启动只尝试 Chrome / Edge / Chromium，符合；未来若支持 Firefox/WebKit，降级为低频截图刷新 |
| 高 DPI / 缩放导致坐标漂移 | 验收在 100%/125%/150% 缩放下各测一次 |
| IME/组合键不完整 | v1 用 `insertText`，不支持项如实提示，不假装支持 |
| 视频/WebGL 页面帧量大 | 下调帧率/分辨率/质量；背压丢旧帧 |
| 接管与 Agent 竞态 | 控制权锁 + 工具动作拒绝，不做隐式抢占 |
| 回滚 | Live 为独立模块与独立路由；CDP attach 失败只关闭实时视图，不影响 browser 工具主路径 |

---

## 6. 不做清单（v1）

- Tauri 内嵌原生 webview 作为 Agent 浏览器（方案 B）。
- 合并 `/browser` 独立窗口与 Playwright 浏览器的登录态（需单独安全评审，列入后续）。
- 客户端自建浏览器进程 / CEF。

---

## 7. 待拍板的决策点

1. 形态确认：客户端内**实时画面 + 接管**（方案 A）是否符合你说的"真实浏览器控件"？还是要 dsh 式**用户侧栏原生 webview**（方案 C）？
2. 放置位置：独立工作台页 `/browser-live`，还是对话右侧停靠 / Inspector 内嵌？
3. v1 是否包含用户接管（输入转发），还是先只读？
4. 登录态共享是否在近期路线内？（若必须：需持久化 profile 或 Windows-only 的 WebView2 CDP attach，另行评审）
5. web 端是否同步开放？（方案 A 天然支持，建议同步）
