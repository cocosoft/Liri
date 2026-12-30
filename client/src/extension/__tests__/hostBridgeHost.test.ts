/**
 * T8 / W5：HostBridge 宿主侧请求处理（方法白名单、会话与参数校验）。
 */
import { describe, expect, it, vi } from "vitest";

import { handleHostBridgeRequest } from "../hostBridgeHost";

const transport = {
  listTools: vi.fn(async () => [{ name: "tts" }]),
  callTool: vi.fn(async () => ({ ok: true })),
};

const request = (
  method: string,
  params?: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) => ({
  kind: "liri-host-bridge-request",
  version: 1,
  id: "req-1",
  method,
  ...(params ? { params } : {}),
  ...overrides,
});

describe("HostBridge 宿主处理器（T8/W5）", () => {
  it("listTools / theme.get 直接返回宿主结果", async () => {
    await expect(
      handleHostBridgeRequest(request("listTools"), transport, {
        sessionId: "s-1",
        theme: "dark",
      }),
    ).resolves.toEqual({
      kind: "liri-host-bridge-response",
      version: 1,
      id: "req-1",
      ok: true,
      result: [{ name: "tts" }],
    });
    const theme = await handleHostBridgeRequest(
      request("theme.get"),
      transport,
      { theme: "dark" },
    );
    expect(theme).toMatchObject({ ok: true, result: { theme: "dark" } });
  });

  it("callTool 需要 name、对象参数与当前会话", async () => {
    await expect(
      handleHostBridgeRequest(
        request("callTool", { name: "tts", arguments: { text: "hi" } }),
        transport,
        { sessionId: "s-1" },
      ),
    ).resolves.toMatchObject({ ok: true, result: { ok: true } });
    expect(transport.callTool).toHaveBeenCalledWith(
      "tts",
      { text: "hi" },
      { sessionId: "s-1" },
    );

    const missingName = await handleHostBridgeRequest(
      request("callTool", { arguments: {} }),
      transport,
      { sessionId: "s-1" },
    );
    expect(missingName).toMatchObject({
      ok: false,
      error: { code: "invalid_request" },
    });

    const badArgs = await handleHostBridgeRequest(
      request("callTool", { name: "tts", arguments: "oops" }),
      transport,
      { sessionId: "s-1" },
    );
    expect(badArgs).toMatchObject({
      ok: false,
      error: { code: "invalid_request" },
    });

    const noSession = await handleHostBridgeRequest(
      request("callTool", { name: "tts", arguments: {} }),
      transport,
      {},
    );
    expect(noSession).toMatchObject({
      ok: false,
      error: { code: "session_required" },
    });
  });

  it("storage.* 绑定扩展身份与安全 key，支持读写删列", async () => {
    const storage = new Map<string, unknown>([["theme", "dark"]]);
    const storageTransport = {
      listTools: transport.listTools,
      callTool: transport.callTool,
      getStorage: vi.fn(
        async (_id: string, key: string) => storage.get(key) ?? null,
      ),
      setStorage: vi.fn(async (_id: string, key: string, value: unknown) => {
        storage.set(key, value);
      }),
      deleteStorage: vi.fn(async (_id: string, key: string) =>
        storage.delete(key),
      ),
      listStorage: vi.fn(async () => [...storage.keys()]),
    };
    await expect(
      handleHostBridgeRequest(
        request("storage.get", { key: "theme" }),
        storageTransport,
        { extensionId: "openliri.wb-tts" },
      ),
    ).resolves.toMatchObject({ ok: true, result: "dark" });
    await handleHostBridgeRequest(
      request("storage.set", { key: "lang", value: "zh" }),
      storageTransport,
      { extensionId: "openliri.wb-tts" },
    );
    expect(storage.get("lang")).toBe("zh");
    await expect(
      handleHostBridgeRequest(request("storage.list"), storageTransport, {
        extensionId: "openliri.wb-tts",
      }),
    ).resolves.toMatchObject({ ok: true, result: ["theme", "lang"] });
    await expect(
      handleHostBridgeRequest(
        request("storage.get", { key: "../escape" }),
        storageTransport,
        { extensionId: "openliri.wb-tts" },
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalid_request" } });
    await expect(
      handleHostBridgeRequest(
        request("storage.get", { key: "theme" }),
        storageTransport,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "extension_required" },
    });
  });

  it("拒绝未知方法、错误版本与非 request 消息", async () => {
    expect(
      await handleHostBridgeRequest(request("storage.dump"), transport),
    ).toMatchObject({ ok: false, error: { code: "unsupported_method" } });
    expect(
      await handleHostBridgeRequest(
        request("listTools", undefined, { version: 2 }),
        transport,
      ),
    ).toMatchObject({ ok: false, error: { code: "version_mismatch" } });
    expect(
      await handleHostBridgeRequest({ kind: "other" }, transport),
    ).toBeNull();
    expect(await handleHostBridgeRequest(null, transport)).toBeNull();
  });
});
