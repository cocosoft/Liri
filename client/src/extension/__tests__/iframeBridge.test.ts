/**
 * T8：iframe bridge 安全契约测试（origin/version/sandbox）。
 */
import { describe, expect, it } from "vitest";

import {
  EXTENSION_BRIDGE_API_VERSION,
  buildExtensionCspHeader,
  createSandboxedIframeProps,
  validateExtensionBridgeMessage,
} from "../iframeBridge";

describe("Workbench iframe bridge（T8）", () => {
  const base = {
    kind: "liri-host-bridge-request",
    version: EXTENSION_BRIDGE_API_VERSION,
    id: "1",
    method: "listTools",
  };

  it("允许 origin 且版本匹配通过；origin 不在白名单拒绝", () => {
    expect(
      validateExtensionBridgeMessage(base, {
        allowedOrigin: "https://plugin-host.example",
        origin: "https://plugin-host.example",
      }),
    ).toEqual({ ok: true });
    const blocked = validateExtensionBridgeMessage(base, {
      allowedOrigin: "https://plugin-host.example",
      origin: "https://evil.example",
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("origin_not_allowed");
  });

  it("版本不匹配 / 非法消息返回结构化错误码", () => {
    const mismatch = validateExtensionBridgeMessage(
      { ...base, version: 99 },
      {
        allowedOrigin: "https://plugin-host.example",
        origin: "https://plugin-host.example",
      },
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe("version_mismatch");
    expect(
      validateExtensionBridgeMessage({ kind: "other" }, { allowedOrigin: "x" })
        .code,
    ).toBe("invalid_message");
  });

  it("iframe sandbox 仅允许 scripts，不授予 allow-same-origin / top-navigation", () => {
    const props = createSandboxedIframeProps(
      "https://plugin-host.example/index.html",
    );
    expect(props.sandbox).toBe("allow-scripts");
    expect(props.sandbox).not.toContain("allow-same-origin");
    expect(props.sandbox).not.toContain("allow-top-navigation");
    expect(props.referrerPolicy).toBe("no-referrer");
  });

  it("CSP 白名单绑定扩展 origin 并拒绝非法 origin", () => {
    const csp = buildExtensionCspHeader("https://plugin-host.example/");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src https://plugin-host.example");
    expect(csp).toContain("connect-src https://plugin-host.example");
    expect(csp).toContain("object-src 'none'");
    expect(() => buildExtensionCspHeader("javascript:alert(1)")).toThrow();
    expect(() => buildExtensionCspHeader("https://a.example; evil")).toThrow();
  });
});
