// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tracing::{info, warn};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::EnvFilter;

pub mod commands;
#[cfg(test)]
pub mod tests;

use commands::config::ConfigState;
use commands::session::AppState;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub created_at: i64,
    pub last_modified_at: i64,
    pub message_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub role: String,
    pub content: String,
    pub timestamp: i64,
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tool {
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub read_only: bool,
    pub destructive: bool,
}

fn create_app_menu(app: &tauri::AppHandle) -> Result<Menu<tauri::Wry>, tauri::Error> {
    // ── 文件 ──
    let settings = MenuItem::with_id(app, "settings", "设置", true, Some("Ctrl+,"))?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let file_menu = Submenu::with_items(app, "文件", true, &[
        &settings,
        &PredefinedMenuItem::separator(app)?,
        &quit,
    ])?;

    // ── 编辑 ──
    let edit_menu = Submenu::with_items(app, "编辑", true, &[
        &PredefinedMenuItem::undo(app, None)?,
        &PredefinedMenuItem::redo(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::cut(app, None)?,
        &PredefinedMenuItem::copy(app, None)?,
        &PredefinedMenuItem::paste(app, None)?,
        &PredefinedMenuItem::select_all(app, None)?,
    ])?;

    // ── 视图 ──
    let reload = MenuItem::with_id(app, "reload", "重新加载", true, Some("Ctrl+R"))?;
    let devtools = MenuItem::with_id(app, "devtools", "开发者工具", true, Some("F12"))?;
    let view_menu = Submenu::with_items(app, "视图", true, &[
        &reload,
        &devtools,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::fullscreen(app, None)?,
    ])?;

    // ── 帮助 ──
    let about = MenuItem::with_id(app, "about", "关于 Liri", true, None::<&str>)?;
    let help_menu = Submenu::with_items(app, "帮助", true, &[
        &about,
    ])?;

    Menu::with_items(app, &[&file_menu, &edit_menu, &view_menu, &help_menu])
}

/// G8 三期（2026-11-14）：悬浮窗的**系统级**快捷键（`Ctrl+Shift+F`，与主窗口内一致）。
fn floating_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyF)
}

/// 把「切换悬浮窗」的意图转发到主窗口 JS —— `openFloatingWindow` 是**唯一创建点**，
/// Rust 侧不重复实现窗口构建逻辑（托盘菜单与全局快捷键共用本函数）。
fn dispatch_toggle_floating(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.eval("window.dispatchEvent(new CustomEvent('liri:toggle-floating'));");
    }
}

fn create_tray_menu(app: &tauri::AppHandle) -> Result<Menu<tauri::Wry>, tauri::Error> {
    let show = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏窗口", true, None::<&str>)?;
    // G8 二期（2026-11-14）：悬浮窗开关（真正的创建/聚焦在 JS 单点实现，Rust 只转发意图）
    let floating = MenuItem::with_id(app, "floating", "悬浮窗", true, None::<&str>)?;
    let separator = MenuItem::with_id(app, "sep", "---", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    Menu::with_items(app, &[&show, &hide, &floating, &separator, &quit])
}

/// 初始化 tracing：控制台 + 文件双输出。
/// 发布版（windows_subsystem=windows，无控制台）下控制台日志不可见，
/// 文件输出（%APPDATA%/com.liri.client/logs/liri-client.log）保证启动/崩溃链路可回溯。
fn init_tracing() -> tracing_appender::non_blocking::WorkerGuard {
    let log_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.liri.client")
        .join("logs");
    let _ = std::fs::create_dir_all(&log_dir);

    let file_appender = tracing_appender::rolling::daily(&log_dir, "liri-client.log");
    let (file_writer, guard) = tracing_appender::non_blocking(file_appender);

    let filter = EnvFilter::from_default_env()
        .add_directive(tracing::Level::INFO.into());

    let file_layer = tracing_subscriber::fmt::layer()
        .with_writer(file_writer)
        .with_ansi(false)
        .with_target(false);

    let console_layer = tracing_subscriber::fmt::layer()
        .with_ansi(true)
        .with_target(false);

    tracing_subscriber::registry()
        .with(filter)
        .with(console_layer)
        .with(file_layer)
        .init();

    info!("tracing 初始化完成: 控制台 + 文件({}/liri-client.log)", log_dir.display());

    guard
}

/// 升级后清理 WebView2 里遗留的 **Service Worker** 注册与缓存（Windows）。
///
/// 2026-11-22（真机实测）：桌面端此前会注册 PWA Service Worker —— 前端 `registerSW.js`
/// 只排除了 `localhost` / `127.*`，而 Tauri 生产环境的 host 是 `tauri.localhost` ⇒ 未被排除。
/// `sw.js` 对同源静态资源用 **cache-first**，于是升级后仍返回旧版 `index.html` / JS chunk，
/// 与新区块不匹配 ⇒ 白屏，页面只剩 SW 的兜底响应体 `offline`（`new Response("offline", {status:503})`），
/// 这与两次真机复现的界面文本完全一致。
///
/// 前端已改为在 Tauri 环境不注册 SW；本函数负责**破掉已安装旧版本的既有注册**：
/// 按应用版本变化删除 `EBWebView/Default/Service Worker`（注册表 + cache storage），
/// 保留 `Local Storage` 等用户数据不动。清理发生在窗口（WebView）创建之前，避免文件占用。
#[cfg(windows)]
fn purge_stale_service_worker() {
    let version = env!("CARGO_PKG_VERSION");
    let (Some(local), Some(appdata)) = (
        std::env::var_os("LOCALAPPDATA"),
        std::env::var_os("APPDATA"),
    ) else {
        return;
    };
    let sw_dir = PathBuf::from(local)
        .join("com.liri.client")
        .join("EBWebView")
        .join("Default")
        .join("Service Worker");
    let stamp = PathBuf::from(appdata)
        .join("com.liri.client")
        .join("webview_version.txt");

    if std::fs::read_to_string(&stamp).ok().as_deref() == Some(version) {
        return;
    }
    if sw_dir.exists() {
        match std::fs::remove_dir_all(&sw_dir) {
            Ok(()) => info!("[webview] 已清理旧版本 Service Worker: {}", sw_dir.display()),
            Err(e) => warn!(
                "[webview] 清理 Service Worker 失败（忽略，WebView 会重建）: {} ({})",
                sw_dir.display(),
                e
            ),
        }
    }
    // 版本戳写入失败不影响启动；下次启动会再尝试
    if let Some(parent) = stamp.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(e) = std::fs::write(&stamp, version) {
        warn!("[webview] 写入 WebView 版本戳失败: {} ({})", stamp.display(), e);
    }
}

#[cfg(not(windows))]
fn purge_stale_service_worker() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _tracing_guard = init_tracing();

    info!("Starting Liri Client");

    // 必须在 WebView 创建前执行（见函数注释）
    purge_stale_service_worker();

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        // updater 插件已禁用（无更新服务器）
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        // G8 三期（2026-11-14）：系统级全局快捷键 —— 应用未聚焦时也能唤起悬浮窗
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if shortcut == &floating_shortcut()
                        && event.state() == ShortcutState::Pressed
                    {
                        dispatch_toggle_floating(app);
                    }
                })
                .build(),
        )
        .manage(AppState::default())
        .manage(ConfigState::default())
        .setup(|app| {
            info!("Application setup started");

            // W8 修复：IPC 会话持久化到 app_data_dir/sessions.json，
            // 重启后降级路径创建的会话不再丢失
            let session_state = app.state::<AppState>();
            let sessions_path = app.path().app_data_dir()?.join("sessions.json");
            session_state.init_storage(sessions_path);

            let handle = app.handle();

            // G8 三期：注册失败（快捷键被其他应用占用等）只告警，不阻断启动
            if let Err(err) = handle.global_shortcut().register(floating_shortcut()) {
                tracing::warn!("注册全局快捷键 Ctrl+Shift+F 失败: {}", err);
            }

            let menu = create_tray_menu(handle)?;
            let _tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Liri")
                .on_menu_event(|app, event| {
                    let window = app.get_webview_window("main");
                    match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = window {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "hide" => {
                            if let Some(win) = window {
                                let _ = win.hide();
                            }
                        }
                        // G8 二期：悬浮窗 —— 转发到主窗口 JS（`openFloatingWindow` 是唯一创建点，
                        // 避免在 Rust 侧再写一份窗口构建逻辑）
                        "floating" => dispatch_toggle_floating(app),
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;

            // 设置窗口顶部菜单栏
            let app_menu = create_app_menu(handle)?;
            app.set_menu(app_menu)?;

            // 菜单事件处理
            app.on_menu_event(|app_handle, event| {
                let window = app_handle.get_webview_window("main");
                match event.id().as_ref() {
                    "settings" => {
                        if let Some(win) = window {
                            let _ = win.eval("window.dispatchEvent(new CustomEvent('liri:navigate', { detail: '/settings' }));");
                        }
                    }
                    "reload" => {
                        if let Some(win) = window {
                            let _ = win.eval("location.reload();");
                        }
                    }
                    "devtools" => {
                        if let Some(webview) = app_handle.get_webview_window("main") {
                            if webview.is_devtools_open() {
                                let _ = webview.close_devtools();
                            } else {
                                let _ = webview.open_devtools();
                            }
                        }
                    }
                    "about" => {
                        if let Some(win) = window {
                            let _ = win.eval(
                                "alert('Liri v0.4.25 - 你的 AI 私人助手');",
                            );
                        }
                    }
                    "quit" => {
                        app_handle.exit(0);
                    }
                    _ => {}
                }
            });

            let window = app.get_webview_window("main").unwrap();
            window.set_title("Liri").unwrap();

            info!("Application setup completed");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::backend_ctrl::start_backend,
            commands::backend_ctrl::stop_backend,
            commands::backend_ctrl::get_backend_status,
            commands::backend_ctrl::http_proxy,
            commands::backend_ctrl::http_proxy_stream,
      commands::backend_ctrl::http_proxy_cancel,
            commands::backend_ctrl::set_backend_port,
            commands::app_config::get_app_config,
            commands::app_config::set_app_config,
            commands::chat::set_backend_url,
            commands::chat::send_message,
            commands::chat::stream_message,
            commands::session::list_sessions,
            commands::session::create_session,
            commands::session::switch_session,
            commands::session::delete_session,
            commands::session::get_current_session,
            commands::session::rename_session,
            commands::session::get_session,
            commands::session::get_session_messages,
            commands::session::clear_all_sessions,
            commands::model::list_models,
            commands::tool::list_tools,
            commands::tool::execute_tool,
            commands::config::get_config,
            commands::config::set_config,
            commands::config::list_config,
            // 2026-12-06：独立浏览器窗口（M1–M4，见 .trae/specs/tauri-browser-panel.md）
            commands::browser::browser_open,
            commands::browser::browser_navigate,
            commands::browser::browser_back,
            commands::browser::browser_forward,
            commands::browser::browser_reload,
            commands::browser::browser_close,
            commands::browser::browser_get_url,
            commands::browser::browser_read_page,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // W6 回归修复：应用退出时自动停止后端进程并清理共享密钥。
            // 否则后端进程独立存活，重启后前端拿不到密钥 → 直连请求 401 → 前端显示"后端已停止"。
            if let tauri::RunEvent::Exit = event {
                info!("[RunEvent::Exit] 应用退出，清理后端进程与共享密钥");
                commands::backend_ctrl::shutdown_backend(app_handle);
            }
        });
}