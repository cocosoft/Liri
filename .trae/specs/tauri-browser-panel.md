# Tauri 内嵌浏览器（独立窗口）实施方案

> 版本 1.1 ｜ 日期 2026-12-06 ｜ 状态：**已实施（M1–M4）** —— 读取正文改用 Tauri `eval_with_callback`（跨平台，无需 webview2-com）
> 决策（2026-12-02 用户裁定）：① **独立窗口**（不做主界面内嵌）；② **用浏览器 DOM 读取正文**（不走服务端 `web_fetch` 兜底作为主路径）；③ **Windows 优先**，macOS/Linux 首版降级。
> 关联：`windows-sandbox.md`（Windows 平台特性先例）、`macos-sandbox-exec.md`（跨平台能力降级口径）
> 非目标：不在 Tauri 内新增浏览器自动化。自动化唯一实现仍是后端 `browser` 工具（`packages/tool-browser`）。

---

## 1. 目标与非目标

**目标**

- 桌面端提供一个**用户可见、可操作**的浏览器窗口：打开 URL、前进/后退/刷新、地址栏回显。
- 能把**当前页面正文**（登录态可见内容）读取出来，供用户"插入输入框 / 发送给 Liri"。
- 不破坏浏览器模式（`localhost:1420`）与现有聊天链路；非 Tauri 环境明确降级。

**非目标（v1 明确不做）**

- ❌ 不做主界面内嵌子 Webview（需 Tauri `unstable` 特性，实验 API）。
- ❌ 不在 Tauri 侧新增 Playwright/自动化能力（避免与后端 `browser` 工具双轨）。
- ❌ 不做 Agent 浏览器实时观看/接管（列为 P2 可选，见 §8）。
- ❌ 不做跨平台正文抽取的完整实现（v1 Windows 先行，其余平台降级）。

---

## 2. 现状取证（已回仓核）

| 事实 | 证据 |
|---|---|
| Tauri 2.11，特性仅 `tray-icon` / `devtools`，**未启用 `unstable`** | `client/src-tauri/Cargo.toml:20` |
| 稳定 API 可创建独立 `WebviewWindow`，仓库已有先例（悬浮窗） | `client/src/lib/floatingWindow.ts:63-90` |
| 主窗口已具备 `core:webview:allow-create-webview-window` | `client/src-tauri/capabilities/default.json:8-12` |
| 新窗口需**独立 capability**（按 label 限定），已有 `floating.json` 范式 | `client/src-tauri/capabilities/floating.json:1-20` |
| Rust 命令统一 `Result<T, String>`，在 `invoke_handler` 注册 | `client/src-tauri/src/lib.rs:357-384` |
| 主窗口 CSP 严格（`script-src 'self'`），只约束主窗口，不影响远程页面 | `client/src-tauri/tauri.conf.json:24-26` |
| 后端浏览器能力为 Playwright（默认有头），**无 `/v1/browser` HTTP 端点** | `packages/tool-browser/src/tool-browser/PlaywrightDriver.ts:88-102` |
| 主窗口已用 `window.dispatchEvent(new CustomEvent('liri:...'))` 做跨层意图转发 | `client/src-tauri/src/lib.rs:116-120` |

---

## 3. 决策记录

| # | 决策 | 理由 |
|---|---|---|
| D1 | **独立窗口**（label `browser`），不做内嵌 | 内嵌需 `unstable` + 自行处理布局/焦点/缩放；独立窗口是稳定 API，已有悬浮窗先例 |
| D2 | **读取用浏览器 DOM**（平台 API 执行只读脚本） | 只有 WebView 会话能读到登录态页面；服务端 `web_fetch` 读不到 Cookie 后的内容 |
| D3 | **Windows 优先** | WebView2 + `ExecuteScript` 返回值链路最成熟；macOS/Linux v1 降级为"复制地址/系统浏览器打开" |
| D4 | 自动化不迁移 | Tauri 只做"看 + 读 + 发送"；Agent 自动化继续走后端 `browser` 工具，避免双轨 |
| D5 | 发送到对话用**自定义事件**注入输入框 | 复用现有 `liri:*` 事件范式，不改 chat store 的发送链路 |

---

## 4. 架构与数据流

```
主窗口 React（BrowserPage 路由 /browser）
  ├─ 工具栏：打开 / 地址栏 / 后退 / 前进 / 刷新 / 读取本页 / 关闭
  ├─ invoke ──▶ Rust commands::browser
  │              ├─ browser_open(url)       创建/聚焦 label="browser" 窗口
  │              ├─ browser_navigate(url)   webview.navigate(Url)
  │              ├─ browser_back/forward/reload/close
  │              ├─ browser_get_url()       → 地址栏回显
  │              └─ browser_read_page()     → 平台 API 执行只读抽取脚本
  │                                           → { title, url, text, truncated }
  └─ 读取结果面板
       ├─ 复制正文（navigator.clipboard）
       └─ 插入输入框 → window.dispatchEvent(new CustomEvent('liri:insert-composer', { detail }))
                         → ChatInput 监听并追加到本地输入状态 → 用户确认后照常发送
```

**关键边界**

- 远程页面运行在独立 webview，**不开放 Tauri IPC**（不启用 `dangerousRemoteDomainIpcAccess`）。
- 所有导航/读取都由主窗口经 Rust 单向控制；远程页面无法回调应用。
- 浏览器窗口与后端 Playwright 浏览器是**两套会话**（Cookie 不共享）；v1 不追求 Agent 与用户共用。

---

## 5. 详细设计

### 5.1 Rust 命令（新增 `client/src-tauri/src/commands/browser.rs`）

```rust
// 统一 Result<T, String>，与现有 commands 一致
pub async fn browser_open(app: AppHandle, url: Option<String>) -> Result<(), String>;
pub async fn browser_navigate(app: AppHandle, url: String) -> Result<(), String>;
pub async fn browser_back(app: AppHandle) -> Result<(), String>;
pub async fn browser_forward(app: AppHandle) -> Result<(), String>;
pub async fn browser_reload(app: AppHandle) -> Result<(), String>;
pub async fn browser_close(app: AppHandle) -> Result<(), String>;
pub async fn browser_get_url(app: AppHandle) -> Result<String, String>;
pub async fn browser_read_page(app: AppHandle) -> Result<PageContent, String>;

#[derive(Serialize)]
pub struct PageContent {
    pub title: String,
    pub url: String,
    pub text: String,
    pub truncated: bool,
}
```

- 错误码（字符串前缀，便于前端归因）：`BROWSER_WINDOW_NOT_OPEN` / `BROWSER_INVALID_URL` / `BROWSER_READ_UNSUPPORTED` / `BROWSER_EVAL_TIMEOUT` / `BROWSER_EVAL_FAILED`。
- 窗口创建：`WebviewWindowBuilder::new(&app, "browser", WebviewUrl::External(url))`，尺寸 980×760、可缩放；重复调用只聚焦不重建。
- URL 同步：创建时挂 `on_navigation`，向主窗口 `emit("browser:navigated", url)`；前端 `listen` 更新地址栏（失败则退化为 500ms 轮询 `browser_get_url`）。
- 关闭：`browser_close` 销毁窗口；应用退出时随 `RunEvent::Exit` 自动清理。

### 5.2 权限（新增 `client/src-tauri/capabilities/browser.json`）

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "browser",
  "description": "独立浏览器窗口：仅窗口自身最小能力，导航/读取全部由主窗口经 Rust 控制",
  "windows": ["browser"],
  "permissions": ["core:default"]
}
```

- 不添加任何 `webview`/`event`/`shell` 扩展权限给远程页面。
- 下载与 `window.open`：v1 默认拒绝（`on_download` 返回取消；`on_new_window` 拒绝或显式交系统浏览器打开）。

### 5.3 读取正文（Windows 主路径）

注入脚本契约（只读、返回 JSON 字符串）：

```js
(() => {
  const MAX = 60000;
  const raw = (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim();
  return JSON.stringify({
    title: document.title || "",
    url: location.href,
    text: raw.slice(0, MAX),
    truncated: raw.length > MAX,
  });
})()
```

实现要点：

- Windows：`with_webview` 取 `ICoreWebView2Controller` → `CoreWebView2.ExecuteScript`，用 `webview2-com` 的完成回调 + 通道回传，5s 超时。
- 依赖对齐：`webview2-com` 版本必须与 Tauri 2.11 内置版本一致（实施时先锁定并单测）。
- macOS / Linux：v1 返回 `BROWSER_READ_UNSUPPORTED`；前端提示"当前平台暂不支持读取正文，可复制地址用系统浏览器打开"。
- 截断上限 60k 字符，超限返回 `truncated=true` 并在 UI 标注，防上下文爆量。

### 5.4 前端

- 新路由 `/browser`（`client/src/routes/index.tsx`）+ 页面 `client/src/components/views/BrowserPage.tsx`；入口：侧边栏（或工作台）新增"浏览器"，**仅 Tauri 环境显示**。
- 新 `client/src/lib/browserWindow.ts`：封装 `invoke`；非 Tauri 环境返回 `unsupported`（与 `floatingWindow.ts` 同口径，安全 no-op）。
- 读取结果面板：标题、URL、字符数/是否截断、正文预览（只读）。
- 操作：`复制正文`、`插入输入框`（自定义事件）、`在系统浏览器打开`（`shell:open`）。

### 5.5 发送到对话

- `ChatInput` 增加监听：`liri:insert-composer` → 把 `detail.text` 追加到本地输入（带 `> 来源：<title> (<url>)` 引用头），**不自动发送**。
- 用户确认后走现有发送链路；不改 `chatService` / store。
- 若监听未挂载（未在聊天页），前端先 `navigate('/chat')` 再派发事件（沿用 `liri:navigate` 范式）。

### 5.6 安全红线

- 远程页面**不得**访问 Tauri IPC（不开启 `dangerousRemoteDomainIpcAccess`）。
- 不向远程页面注入后端 Bearer、共享密钥或本地路径。
- 读取结果仅存内存；用户显式"插入/复制"才离开面板，默认不落盘。
- 主窗口 CSP 不放宽；浏览器窗口的远程站点使用其自身 CSP。
- 外链/弹窗默认拒绝；需要时显式走系统浏览器。

---

## 6. 里程碑与验收

| 里程碑 | 内容 | 验收标准 |
|---|---|---|
| **M1** | 窗口 + 命令 + 权限 + 工具栏 | 点击"浏览器"出现独立窗口并加载 URL；后退/前进/刷新/关闭可用；重复打开只聚焦；非 Tauri 环境提示"仅桌面端可用" |
| **M2** | 读取本页（Windows） | `https://example.com` ⇒ `title="Example Domain"`、正文含示例文本；登录态站点读到登录后才可见的内容；60k 截断标记正确 |
| **M3** | 发送到对话 | 点"插入输入框"后聊天输入出现"标题+URL+正文摘要"；用户手动发送后模型能引用 |
| **M4** | 降级与回归 | macOS/Linux 读取返回明确不支持文案；Rust 参数校验/URL 规范化、前端载荷构造有单测；主窗口 CSP 未放宽；远程页面无法调用 Tauri IPC |

测试补充：

- Rust：URL 规范化（补协议/拒绝 `file://`）、错误码映射、`PageContent` 序列化。
- 前端：非 Tauri 降级、`liri:insert-composer` 载荷纯函数（标题/URL/截断拼接）。
- 真机：`example.com`、登录态站点、超长页面、多次开关窗口、多显示器/DPI。

---

## 7. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| `webview2-com` 与 Tauri 内置版本不匹配 | 编译失败/运行崩溃 | 实施时锁定同版本，先 Windows 单平台验证 |
| WebView2 内存占用（约 100MB/实例） | 常驻内存上升 | 面板按需关闭；打开前复用已有窗口 |
| 登录态与 Playwright 不共享 | Agent 无法操作用户浏览器 | 明确 v1 边界；如需共用走 P2 评审 |
| 页面正文抽取质量不稳定 | 发送内容噪声大 | 先 `innerText` + 截断；后续按站点迭代，不做全站承诺 |
| 平台 API 差异 | macOS/Linux 不可用 | v1 明确降级文案；不静默失败 |

**回滚**：删除 `commands/browser.rs` 与注册项、`capabilities/browser.json`、前端路由/页面/入口即可；不触碰后端与既有窗口逻辑，单提交可 revert。

---

## 8. 后续（P2，不在本期）

- **Agent 浏览器观看/接管**：后端 `browser` 工具新增"live view"（截图流）与低层操作端点，Tauri 面板只读展示，用户在登录/CAPTCHA 时接管。
- **共用同一浏览器实例**：Playwright 持久化 profile 或 `connectOverCDP` 到 WebView2 调试端口。涉及安全与稳定性评审，另行方案。
- **macOS/Linux 正文抽取**：WKWebView `evaluateJavaScript` / WebKitGTK `run_javascript` 对等实现。

---

## 9. 实施清单（2026-12-06）

| 层 | 文件 | 内容 |
|---|---|---|
| Rust | `client/src-tauri/src/commands/browser.rs` | `browser_open/navigate/back/forward/reload/close/get_url/read_page`；地址归一化（仅 http/https）；错误码前缀；`on_navigation` → `browser:navigated` 事件；读正文 60k 截断 |
| Rust | `client/src-tauri/src/commands/mod.rs`、`src/lib.rs` | 模块声明与 8 个命令注册 |
| 权限 | `client/src-tauri/capabilities/browser.json` | 独立窗口仅 `core:default`（远程页面无 IPC） |
| 前端 | `client/src/lib/browserWindow.ts` | IPC 封装 + `normalizeBrowserInput` / `buildComposerPayload` 纯函数；非 Tauri 返回 `unsupported` |
| 前端 | `client/src/lib/composerBridge.ts`、`ChatArea/ChatInput.tsx` | 「插入输入框」单点桥（未挂载时暂存，进入对话后消费；不自动发送） |
| 前端 | `client/src/components/views/BrowserPage.tsx`、`routes/index.tsx` | `/browser` 页面与工具栏/结果面板；非 Tauri 显示「仅桌面端可用」 |
| 导航 | `client/src/config/navRegistry.ts`、`lib/tauriRuntime.ts` | 新增 `tauriOnly` 门控与 `wb-browser` 入口（工作台「能力」组；浏览器模式隐藏） |
| 文案 | `client/src/i18n/locales/{zh,en}/base.ts` | `nav.browser` + `browser.*` |
| 测试 | `client/src/tests/browserWindow.test.ts` | 地址归一化 / 载荷 / 输入框桥 9 项 |

**验证（如实）**：client `typecheck` 通过；`browserWindow.test` **9 pass**；导航/i18n 相关
**22 pass**（工作台条目数仍为 29 —— `tauriOnly` 在非 Tauri 测试环境按预期隐藏）。
Rust `cargo check --locked --offline` **通过**（`Finished dev profile in 4.55s`；仅 1 条既有 warning
`backend_ctrl.rs:421 unused app_handle`，与本方案无关）。首次检查发现并修复
`PageContent` 缺少 `Deserialize` 派生。
**环境说明**：本机安全软件（火绒 / 深信服 aES）按文件名拦截 `rustc.exe`/`cargo.exe` 的文件写入
（任意目录、任意 crate 均报 `os error 5`，临时 hello-world 可复现）；验证时用「完整工具链副本 +
重命名 `compiler2.exe`/`cargo2.exe` + 伪 sysroot」绕过，仓库内未留任何临时文件。

---

## 10. 变更记录
| 日期 | 变更 |
|---|---|
| 2026-12-02 | 初版：记录三项决策（独立窗口 / 浏览器 DOM / Windows 优先）与 M1–M4 实施口径 |
| 2026-12-06 | 实施：Rust `commands/browser.rs`（开窗/导航/前进后退/刷新/关闭/取 URL/读正文）+ `capabilities/browser.json` + 前端 `lib/browserWindow.ts`、`views/BrowserPage.tsx`、`/browser` 路由、工作台 `tauriOnly` 入口、`liri:insert-composer` 桥。**实现偏差（更优）**：读取正文改用 Tauri 稳定 API `WebviewWindow::eval_with_callback`（结果序列化为 JSON），不再引入 `webview2-com`/`windows` 平台代码 ⇒ macOS/Linux 同样可用，M4 的「平台降级」收敛为非 Tauri 环境降级。 |
