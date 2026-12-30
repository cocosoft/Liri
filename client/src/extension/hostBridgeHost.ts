/**
 * T8 / W5：HostBridge 宿主侧请求处理器。
 *
 * 只处理扩展 iframe 通过 postMessage 发来的受限方法；工具调用经宿主
 * HTTP 客户端执行，扩展本身不接触宿主凭据/session 存储。
 */

export interface ExtensionHostBridgeTransport {
  listTools(): Promise<unknown>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    context: { sessionId?: string },
  ): Promise<unknown>;
  getStorage?(extensionId: string, key: string): Promise<unknown>;
  setStorage?(extensionId: string, key: string, value: unknown): Promise<void>;
  deleteStorage?(extensionId: string, key: string): Promise<unknown>;
  listStorage?(extensionId: string): Promise<unknown>;
  showNotification?(payload: {
    extensionId: string;
    title: string;
    message: string;
  }): Promise<void> | void;
  registerHotkey?(payload: {
    extensionId: string;
    accelerator: string;
  }): Promise<void> | void;
  attachContext?(payload: {
    extensionId: string;
    type: string;
    content?: string;
    filePath?: string;
    label?: string;
  }): Promise<void> | void;
  openArtifact?(payload: {
    extensionId: string;
    targetExtensionId: string;
    artifactId?: string;
    path?: string;
  }): Promise<void> | void;
}

const STORAGE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function storageKeyParam(params: Record<string, unknown>): string | null {
  const key = typeof params.key === "string" ? params.key : "";
  return STORAGE_KEY_RE.test(key) && !key.includes("..") ? key : null;
}

export interface ExtensionHostBridgeContext {
  sessionId?: string;
  extensionId?: string;
  theme?: string;
  /** 已启用扩展 manifest 声明的 capabilities（fail-closed：缺失即拒绝受限方法） */
  capabilities?: readonly string[];
}

const METHOD_REQUIRED_CAPABILITIES: Readonly<
  Record<string, readonly string[]>
> = {
  listTools: ["tools", "mcp.client"],
  callTool: ["tools", "mcp.client"],
  "theme.get": ["workbench.ui"],
  "hotkey.register": ["workbench.ui"],
  "notification.show": ["workbench.ui"],
  "composer.attachContext": ["composer"],
  "storage.get": ["storage"],
  "storage.set": ["storage"],
  "storage.delete": ["storage"],
  "storage.list": ["storage"],
  "artifact.openInExtension": ["workbench.ui", "tools"],
};

export interface ExtensionHostBridgeRequest {
  kind: "liri-host-bridge-request";
  version?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export type ExtensionHostBridgeResponse =
  | {
      kind: "liri-host-bridge-response";
      version: 1;
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      kind: "liri-host-bridge-response";
      version: 1;
      id: string;
      ok: false;
      error: { code: string; message: string };
    };

function responseError(
  id: string,
  code: string,
  message: string,
): ExtensionHostBridgeResponse {
  return {
    kind: "liri-host-bridge-response",
    version: 1,
    id,
    ok: false,
    error: { code, message },
  };
}

export async function handleHostBridgeRequest(
  message: unknown,
  transport: ExtensionHostBridgeTransport,
  context: ExtensionHostBridgeContext = {},
): Promise<ExtensionHostBridgeResponse | null> {
  if (!message || typeof message !== "object") return null;
  const req = message as ExtensionHostBridgeRequest;
  if (req.kind !== "liri-host-bridge-request") return null;
  const id = typeof req.id === "string" ? req.id : "";
  if (!id) return responseError("", "invalid_request", "missing request id");
  if (req.version !== 1) {
    return responseError(id, "version_mismatch", "unsupported bridge version");
  }
  const method = typeof req.method === "string" ? req.method : "";
  const requiredCapabilities = METHOD_REQUIRED_CAPABILITIES[method];
  if (requiredCapabilities) {
    const granted = new Set(context.capabilities ?? []);
    const missing = requiredCapabilities.filter((cap) => !granted.has(cap));
    if (missing.length > 0) {
      return responseError(
        id,
        "capability_denied",
        `missing capabilities: ${missing.join(", ")}`,
      );
    }
  }
  const params =
    req.params && typeof req.params === "object"
      ? (req.params as Record<string, unknown>)
      : {};
  try {
    if (method === "listTools") {
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: await transport.listTools(),
      };
    }
    if (method === "callTool") {
      const name = typeof params.name === "string" ? params.name.trim() : "";
      if (!name) {
        return responseError(id, "invalid_request", "callTool requires name");
      }
      if (
        params.arguments !== undefined &&
        (params.arguments === null || typeof params.arguments !== "object")
      ) {
        return responseError(
          id,
          "invalid_request",
          "callTool arguments must be an object",
        );
      }
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      if (!context.sessionId) {
        return responseError(
          id,
          "session_required",
          "callTool requires an active session",
        );
      }
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: await transport.callTool(name, args, {
          sessionId: context.sessionId,
        }),
      };
    }
    if (
      method === "storage.get" ||
      method === "storage.set" ||
      method === "storage.delete"
    ) {
      if (!context.extensionId) {
        return responseError(
          id,
          "extension_required",
          "storage requires extension identity",
        );
      }
      const key = storageKeyParam(params);
      if (!key) {
        return responseError(
          id,
          "invalid_request",
          "storage requires safe key",
        );
      }
      if (method === "storage.get") {
        return {
          kind: "liri-host-bridge-response",
          version: 1,
          id,
          ok: true,
          result: await transport.getStorage?.(context.extensionId, key),
        };
      }
      if (method === "storage.set") {
        if (!("value" in params)) {
          return responseError(
            id,
            "invalid_request",
            "storage.set requires value",
          );
        }
        await transport.setStorage?.(context.extensionId, key, params.value);
        return {
          kind: "liri-host-bridge-response",
          version: 1,
          id,
          ok: true,
          result: { ok: true },
        };
      }
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: await transport.deleteStorage?.(context.extensionId, key),
      };
    }
    if (method === "storage.list") {
      if (!context.extensionId) {
        return responseError(
          id,
          "extension_required",
          "storage requires extension identity",
        );
      }
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: await transport.listStorage?.(context.extensionId),
      };
    }
    if (method === "notification.show") {
      if (!context.extensionId) {
        return responseError(
          id,
          "extension_required",
          "notification requires extension identity",
        );
      }
      const title = typeof params.title === "string" ? params.title.trim() : "";
      const message =
        typeof params.message === "string" ? params.message.trim() : "";
      if (!title || !message || title.length > 200 || message.length > 2000) {
        return responseError(
          id,
          "invalid_request",
          "notification.show requires title/message within limits",
        );
      }
      await transport.showNotification?.({
        extensionId: context.extensionId,
        title,
        message,
      });
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: { shown: true },
      };
    }
    if (method === "hotkey.register") {
      if (!context.extensionId) {
        return responseError(
          id,
          "extension_required",
          "hotkey requires extension identity",
        );
      }
      const accelerator =
        typeof params.accelerator === "string" ? params.accelerator.trim() : "";
      if (!accelerator || accelerator.length > 80) {
        return responseError(
          id,
          "invalid_request",
          "hotkey.register requires accelerator",
        );
      }
      await transport.registerHotkey?.({
        extensionId: context.extensionId,
        accelerator,
      });
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: { registered: true },
      };
    }
    if (method === "composer.attachContext") {
      if (!context.extensionId) {
        return responseError(
          id,
          "extension_required",
          "composer context requires extension identity",
        );
      }
      const type = typeof params.type === "string" ? params.type.trim() : "";
      if (!type || type.length > 40) {
        return responseError(
          id,
          "invalid_request",
          "composer.attachContext requires valid type",
        );
      }
      const content =
        typeof params.content === "string" ? params.content : undefined;
      const filePath =
        typeof params.filePath === "string" ? params.filePath : undefined;
      if (!content && !filePath) {
        return responseError(
          id,
          "invalid_request",
          "composer.attachContext requires content or filePath",
        );
      }
      if (content && content.length > 20000) {
        return responseError(
          id,
          "invalid_request",
          "composer.attachContext content exceeds limit",
        );
      }
      const label =
        typeof params.label === "string"
          ? params.label.slice(0, 120)
          : undefined;
      await transport.attachContext?.({
        extensionId: context.extensionId,
        type,
        ...(content ? { content } : {}),
        ...(filePath ? { filePath } : {}),
        ...(label ? { label } : {}),
      });
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: { attached: true },
      };
    }
    if (method === "artifact.openInExtension") {
      if (!context.extensionId) {
        return responseError(
          id,
          "extension_required",
          "artifact requires extension identity",
        );
      }
      const targetExtensionId =
        typeof params.extensionId === "string" ? params.extensionId.trim() : "";
      if (!targetExtensionId || targetExtensionId.length > 128) {
        return responseError(
          id,
          "invalid_request",
          "artifact.openInExtension requires extensionId",
        );
      }
      const artifactId =
        typeof params.artifactId === "string"
          ? params.artifactId.slice(0, 200)
          : undefined;
      const path =
        typeof params.path === "string" ? params.path.slice(0, 500) : undefined;
      await transport.openArtifact?.({
        extensionId: context.extensionId,
        targetExtensionId,
        ...(artifactId ? { artifactId } : {}),
        ...(path ? { path } : {}),
      });
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: { opened: true },
      };
    }
    if (method === "theme.get") {
      return {
        kind: "liri-host-bridge-response",
        version: 1,
        id,
        ok: true,
        result: { theme: context.theme ?? "system" },
      };
    }
    return responseError(
      id,
      "unsupported_method",
      `unsupported bridge method: ${method}`,
    );
  } catch (error) {
    // @ignore-catch — 异常已转为结构化 internal_error 响应返回调用方
    return responseError(
      id,
      "internal_error",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** 宿主默认 HTTP 传输（动态导入以保持测试/首屏边界）。 */
export function createDefaultHostBridgeTransport(): ExtensionHostBridgeTransport {
  return {
    async listTools() {
      const { httpLegacy } = await import("@/services/httpClient");
      return httpLegacy.get("/v1/tools");
    },
    async callTool(name, args, context) {
      const { httpLegacy } = await import("@/services/httpClient");
      return httpLegacy.post(`/v1/tools/${encodeURIComponent(name)}/execute`, {
        sessionId: context.sessionId,
        arguments: args,
      });
    },
    async getStorage(extensionId, key) {
      const { httpLegacy } = await import("@/services/httpClient");
      const response = await httpLegacy.get<{ value?: unknown }>(
        `/v1/extensions/storage/${encodeURIComponent(extensionId)}/${encodeURIComponent(key)}`,
      );
      return response.value ?? null;
    },
    async setStorage(extensionId, key, value) {
      const { httpLegacy } = await import("@/services/httpClient");
      await httpLegacy.put(
        `/v1/extensions/storage/${encodeURIComponent(extensionId)}/${encodeURIComponent(key)}`,
        { value },
      );
    },
    async deleteStorage(extensionId, key) {
      const { httpLegacy } = await import("@/services/httpClient");
      const response = await httpLegacy.delete<{ deleted?: unknown }>(
        `/v1/extensions/storage/${encodeURIComponent(extensionId)}/${encodeURIComponent(key)}`,
      );
      return response.deleted;
    },
    async listStorage(extensionId) {
      const { httpLegacy } = await import("@/services/httpClient");
      const response = await httpLegacy.get<{ keys?: unknown }>(
        `/v1/extensions/storage/${encodeURIComponent(extensionId)}`,
      );
      return response.keys ?? [];
    },
    showNotification(payload) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("liri:extension-notification", { detail: payload }),
        );
      }
    },
    registerHotkey(payload) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("liri:extension-hotkey", { detail: payload }),
        );
      }
    },
    attachContext(payload) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("liri:extension-composer-context", {
            detail: payload,
          }),
        );
      }
    },
    openArtifact(payload) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("liri:extension-open-artifact", { detail: payload }),
        );
      }
    },
  };
}
