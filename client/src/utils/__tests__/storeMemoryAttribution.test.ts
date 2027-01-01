import { describe, expect, it } from "vitest";
import {
  buildClientMemorySample,
  estimateJsonBytes,
} from "../storeMemoryAttribution";

describe("storeMemoryAttribution", () => {
  it("估算 JSON 字节并汇总会话/消息 store 规模", () => {
    const sessions = [{ id: "s1", title: "a" }, { id: "s2", title: "b" }];
    const messages = [{ id: "m1", content: "你好" }];
    const sample = buildClientMemorySample({ sessions, messages });
    expect(sample.sessionCount).toBe(2);
    expect(sample.messageCount).toBe(1);
    expect(sample.sessionStoreBytes).toBe(estimateJsonBytes(sessions));
    expect(sample.messageStoreBytes).toBe(estimateJsonBytes(messages));
    expect(sample.totalBytes).toBe(
      sample.sessionStoreBytes + sample.messageStoreBytes
    );
    expect(sample.totalBytes).toBeGreaterThan(0);
  });

  it("不可序列化值降级为 0 字节", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(estimateJsonBytes(cyclic)).toBe(0);
    expect(
      buildClientMemorySample({ sessions: null, messages: undefined })
    ).toMatchObject({
      sessionCount: 0,
      messageCount: 0,
      totalBytes: 0,
    });
  });
});
