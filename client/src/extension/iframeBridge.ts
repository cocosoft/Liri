/**
 * T8：Workbench UI iframe 消息契约（客户端侧）。
 *
 * 第三方页面默认不可信：独立 origin + sandbox（无 allow-same-origin），
 * postMessage 必须版本匹配且 origin 在 allowlist 内。
 */

export const EXTENSION_BRIDGE_API_VERSION = 1;

export type ExtensionBridgeErrorCode =
  | "invalid_message"
  | "version_mismatch"
  | "origin_not_allowed";

export interface ExtensionBridgeValidation {
  ok: boolean;
  code?: ExtensionBridgeErrorCode;
  message?: string;
}

export function validateExtensionBridgeMessage(
  message: unknown,
  options: { allowedOrigin: string; origin?: string; version?: number },
): ExtensionBridgeValidation {
  if (!message || typeof message !== "object") {
    return { ok: false, code: "invalid_message", message: "message must be an object" };
  }
  const msg = message as {
    kind?: unknown;
    version?: unknown;
  };
  if (msg.kind !== "liri-host-bridge-request") {
    return {
      ok: false,
      code: "invalid_message",
      message: "unsupported message kind",
    };
  }
  const version = options.version ?? EXTENSION_BRIDGE_API_VERSION;
  if (msg.version !== version) {
    return {
      ok: false,
      code: "version_mismatch",
      message: `bridge version mismatch: expected ${version}, got ${String(msg.version)}`,
    };
  }
  if (!options.allowedOrigin || options.origin !== options.allowedOrigin) {
    return {
      ok: false,
      code: "origin_not_allowed",
      message: "iframe origin is not in allowlist",
    };
  }
  return { ok: true };
}

export function createSandboxedIframeProps(entry: string): {
  src: string;
  sandbox: string;
  referrerPolicy: "no-referrer";
  allow: string;
} {
  return {
    src: entry,
    // 第三方默认不允许 allow-same-origin / allow-top-navigation，防止访问宿主 DOM/store
    sandbox: "allow-scripts allow-forms",
    referrerPolicy: "no-referrer",
    allow: "clipboard-write",
  };
}
