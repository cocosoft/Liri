import { describe, it, expect, beforeEach } from "vitest";
import {
  OFFICE_CHAT_SESSION_KEY,
  loadStoredOfficeChatSessionId,
  saveStoredOfficeChatSessionId,
  pickReusableOfficeChatSessionId,
} from "../officeChatSession";

describe("officeChatSession 持久化", () => {
  beforeEach(() => {
    localStorage.removeItem(OFFICE_CHAT_SESSION_KEY);
  });

  it("保存后可读取同一会话 id", () => {
    saveStoredOfficeChatSessionId("sess-123");
    expect(loadStoredOfficeChatSessionId()).toBe("sess-123");
  });

  it("无记录时返回 null", () => {
    expect(loadStoredOfficeChatSessionId()).toBeNull();
  });
});

describe("pickReusableOfficeChatSessionId", () => {
  const existing = new Set(["sess-current", "sess-stored"]);

  it("current 仍存在时优先复用 current", () => {
    expect(
      pickReusableOfficeChatSessionId("sess-current", "sess-stored", (id) =>
        existing.has(id),
      ),
    ).toBe("sess-current");
  });

  it("current 已删除时回退到仍存在的 stored", () => {
    expect(
      pickReusableOfficeChatSessionId("sess-deleted", "sess-stored", (id) =>
        existing.has(id),
      ),
    ).toBe("sess-stored");
  });

  it("无 current 但 stored 有效时复用 stored", () => {
    expect(
      pickReusableOfficeChatSessionId(null, "sess-stored", (id) =>
        existing.has(id),
      ),
    ).toBe("sess-stored");
  });

  it("current/stored 都失效时返回 null 以便重建", () => {
    expect(
      pickReusableOfficeChatSessionId("sess-a", "sess-b", (id) =>
        existing.has(id),
      ),
    ).toBeNull();
  });

  it("都为空时返回 null", () => {
    expect(pickReusableOfficeChatSessionId(null, null, () => false)).toBeNull();
  });
});
