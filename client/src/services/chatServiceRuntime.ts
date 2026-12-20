/**
 * chatService 运行态辅助（自 chatService.ts 外移，R04-001 文件行数治理）
 *
 * 从 chatService.ts 原样迁出 `getTauriCore` / `checkHealth` / `pollHealth`
 * （行为与日志模块名逐字不变），为 chatService.ts 腾出 2000 行硬线以下空间。
 */
import { createLogger } from "../utils/logger";
import { handleClientError } from "../utils/handleError";

const logger = createLogger("chatService");

export async function getTauriCore() {
  if (typeof window === "undefined") {
    return null;
  }
  if (!("__TAURI__" in window) && !("__TAURI_INTERNALS__" in window)) {
    return null;
  }
  try {
    const core = await import("@tauri-apps/api/core");
    if (core && typeof core.invoke === "function") {
      return core;
    }
    return null;
  } catch (e) {
    handleClientError(e, { module: "services:chat", action: "getTauriCore" });
    // 非 Tauri 环境（浏览器运行）时无需警告
    return null;
  }
}

export async function checkHealth(): Promise<boolean> {
  try {
    // W6 闭环（2026-08-31）：健康检查改走统一 http 客户端——Tauri 下经 Rust
    // http_proxy 注入 X-API-Key（JS 无密钥），浏览器直连（后端默认不鉴权）。
    const { http } = await import("./httpClient");
    const res = await http.get<unknown>("/health");
    return res.ok;
  } catch (e) {
    handleClientError(e, { module: "services:chat", action: "checkHealth" });
    return false;
  }
}

export async function pollHealth(
  maxRetries = 10,
  intervalMs = 1000,
): Promise<boolean> {
  for (let i = 0; i < maxRetries; i++) {
    const healthy = await checkHealth();
    if (healthy) {
      if (i > 0) {
        logger.info(
          `[pollHealth] 第 ${i + 1}/${maxRetries} 次探测成功（此前失败 ${i} 次）`,
        );
      }
      return true;
    }
    logger.warn(`[pollHealth] 健康检查失败（${i + 1}/${maxRetries}）`);
    if (i < maxRetries - 1) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  logger.error(`[pollHealth] ${maxRetries} 次重试后后端仍未就绪`);
  return false;
}
