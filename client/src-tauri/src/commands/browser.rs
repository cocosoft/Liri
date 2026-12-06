// MIT License
// Copyright (c) 2026 190615273@qq.com

//! 独立浏览器窗口（Tauri）：打开 / 导航 / 前进后退 / 刷新 / 读取正文。
//!
//! 方案：`.trae/specs/tauri-browser-panel.md`（M1–M4）。
//! 边界：远程页面不开放 Tauri IPC；导航与读取全部由主窗口经 Rust 单向控制。
//! 读取正文使用 Tauri `eval_with_callback`（结果序列化为 JSON），跨平台一致。

use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// 独立浏览器窗口 label（Tauri 内唯一）
pub const BROWSER_WINDOW_LABEL: &str = "browser";

/// 主窗口 label（事件回传目标）
const MAIN_WINDOW_LABEL: &str = "main";

/// 正文读取上限（字符），与方案 §5.3 一致
const READ_MAX_CHARS: usize = 60_000;

/// 读取正文超时
const READ_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageContent {
    pub title: String,
    pub url: String,
    pub text: String,
    pub truncated: bool,
}

/// 地址归一化：缺协议补 `https://`；仅允许 http/https。
pub fn normalize_browser_url(input: &str) -> Result<Url, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("BROWSER_INVALID_URL: 地址不能为空".into());
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let url = Url::parse(&with_scheme)
        .map_err(|e| format!("BROWSER_INVALID_URL: 无法解析地址（{e}）"))?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        other => Err(format!(
            "BROWSER_INVALID_URL: 不支持的协议 {other}（仅允许 http/https）"
        )),
    }
}

fn browser_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window(BROWSER_WINDOW_LABEL)
        .ok_or_else(|| "BROWSER_WINDOW_NOT_OPEN: 浏览器窗口未打开".to_string())
}

/// 打开（或聚焦）独立浏览器窗口；已存在时只导航并聚焦。
#[tauri::command]
pub async fn browser_open(app: AppHandle, url: Option<String>) -> Result<(), String> {
    let target = url
        .as_deref()
        .map(normalize_browser_url)
        .transpose()?;

    if let Some(window) = app.get_webview_window(BROWSER_WINDOW_LABEL) {
        if let Some(target) = target {
            window
                .navigate(target)
                .map_err(|e| format!("BROWSER_NAVIGATE_FAILED: {e}"))?;
        }
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    // 首次打开必须有地址：无地址时用 about:blank，避免把无关站点当作默认页。
    let initial = match target {
        Some(target) => target,
        None => Url::parse("about:blank").map_err(|e| format!("BROWSER_INVALID_URL: {e}"))?,
    };
    let emitter = app.clone();
    WebviewWindowBuilder::new(
        &app,
        BROWSER_WINDOW_LABEL,
        WebviewUrl::External(initial),
    )
    .title("Liri 浏览器")
    .inner_size(980.0, 760.0)
    .resizable(true)
    .on_navigation(move |url| {
        let _ = emitter.emit_to(MAIN_WINDOW_LABEL, "browser:navigated", url.to_string());
        true
    })
    .build()
    .map_err(|e| format!("BROWSER_OPEN_FAILED: {e}"))?;
    Ok(())
}

/// 导航到指定地址（窗口不存在 ⇒ `BROWSER_WINDOW_NOT_OPEN`）。
#[tauri::command]
pub async fn browser_navigate(app: AppHandle, url: String) -> Result<(), String> {
    let target = normalize_browser_url(&url)?;
    let window = browser_window(&app)?;
    window
        .navigate(target)
        .map_err(|e| format!("BROWSER_NAVIGATE_FAILED: {e}"))
}

/// 后退（WebView2 无稳定 Rust 历史 API ⇒ 页面内 `history.back()`）。
#[tauri::command]
pub async fn browser_back(app: AppHandle) -> Result<(), String> {
    browser_window(&app)?
        .eval("history.back()")
        .map_err(|e| format!("BROWSER_NAVIGATE_FAILED: {e}"))
}

/// 前进
#[tauri::command]
pub async fn browser_forward(app: AppHandle) -> Result<(), String> {
    browser_window(&app)?
        .eval("history.forward()")
        .map_err(|e| format!("BROWSER_NAVIGATE_FAILED: {e}"))
}

/// 刷新
#[tauri::command]
pub async fn browser_reload(app: AppHandle) -> Result<(), String> {
    browser_window(&app)?
        .eval("location.reload()")
        .map_err(|e| format!("BROWSER_NAVIGATE_FAILED: {e}"))
}

/// 关闭浏览器窗口（未打开 ⇒ 幂等成功）
#[tauri::command]
pub async fn browser_close(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(BROWSER_WINDOW_LABEL) {
        window
            .close()
            .map_err(|e| format!("BROWSER_CLOSE_FAILED: {e}"))?;
    }
    Ok(())
}

/// 当前地址（地址栏回显）。
#[tauri::command]
pub async fn browser_get_url(app: AppHandle) -> Result<String, String> {
    let window = browser_window(&app)?;
    window
        .url()
        .map(|url| url.to_string())
        .map_err(|e| format!("BROWSER_URL_FAILED: {e}"))
}

/// 读取当前页面正文（`eval_with_callback`：返回值经 Tauri 序列化为 JSON，跨平台可用）。
#[tauri::command]
pub async fn browser_read_page(app: AppHandle) -> Result<PageContent, String> {
    let window = browser_window(&app)?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    window
        .eval_with_callback(read_page_script(), move |result| {
            let _ = tx.send(result);
        })
        .map_err(|e| format!("BROWSER_EVAL_FAILED: 无法在窗口内执行脚本（{e}）"))?;
    let raw = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(READ_TIMEOUT))
        .await
        .map_err(|e| format!("BROWSER_EVAL_FAILED: {e}"))?
        .map_err(|_| "BROWSER_EVAL_TIMEOUT: 读取正文超时（5s）".to_string())?;
    serde_json::from_str::<PageContent>(&raw)
        .map_err(|e| format!("BROWSER_EVAL_FAILED: 解析正文失败（{e}）"))
}

/// 只读抽取脚本：返回 `{ title, url, text, truncated }`。
fn read_page_script() -> String {
    format!(
        r#"(function(){{var MAX={READ_MAX_CHARS};var raw=(document.body&&document.body.innerText||'').replace(/\n{{3,}}/g,'\n\n').trim();return {{title:document.title||'',url:location.href,text:raw.slice(0,MAX),truncated:raw.length>MAX}};}})()"#
    )
}

#[cfg(test)]
mod tests {
    use super::normalize_browser_url;

    #[test]
    fn adds_https_scheme() {
        let url = normalize_browser_url("example.com").expect("应补全协议");
        assert_eq!(url.as_str(), "https://example.com/");
    }

    #[test]
    fn keeps_http_scheme() {
        let url = normalize_browser_url("http://127.0.0.1:1420/chat").expect("http 合法");
        assert_eq!(url.as_str(), "http://127.0.0.1:1420/chat");
    }

    #[test]
    fn rejects_empty() {
        assert!(normalize_browser_url("   ").is_err());
    }

    #[test]
    fn rejects_non_http_scheme() {
        assert!(normalize_browser_url("file:///C:/Windows/win.ini").is_err());
    }
}
