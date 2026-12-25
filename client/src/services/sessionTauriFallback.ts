/**
 * 会话服务的 Tauri 兜底调用（自 sessionService.ts 拆出，保持 <2000 行门禁）。
 */
import type { Session } from "../types";
import { handleClientError } from "../utils/handleError";

const isTauri =
  typeof window !== "undefined" &&
  ("__TAURI__" in window || "__TAURI_INTERNALS__" in window);

async function getTauriCore() {
  if (!isTauri) return null;
  try {
    return await import("@tauri-apps/api/core");
  } catch (e) {
    handleClientError(e, {
      module: "services:session",
      action: "getTauriCore",
    });
    return null;
  }
}

export async function tryTauri<T>(
  method: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  const core = await getTauriCore();
  if (!core) return null;
  try {
    return await core.invoke<T>(method, args);
  } catch (e) {
    handleClientError(e, { module: "services:session", action: "tryTauri" });
    return null;
  }
}

export function createMemorySessionService(
  markFallback: () => void,
) {
  markFallback();
  return {
    list: async (): Promise<Session[]> => [],
    create: async (title: string): Promise<Session> => ({
      id: `local-${Date.now()}`,
      title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messageCount: 0,
      roundCount: 0,
    }),
    switch: async (_id: string): Promise<Session> => ({
      id: _id,
      title: "恢复的会话",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messageCount: 0,
      roundCount: 0,
    }),
    delete: async (_id: string): Promise<void> => {},
    rename: async (_id: string, _title: string): Promise<void> => {},
    getCurrent: async (): Promise<Session | null> => null,
  };
}
