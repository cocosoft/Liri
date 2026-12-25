import { describe, expect, it } from "vitest";
import {
  encodeSessionReferenceUri,
  formatSessionReferenceMention,
  SESSION_REFERENCE_SCHEME,
} from "../utils/sessionReference";

describe("client session reference formatter", () => {
  it("生成 canonical base64url URI 并转义标签", () => {
    const uri = encodeSessionReferenceUri("session_abc-123");
    expect(uri.startsWith(SESSION_REFERENCE_SCHEME)).toBe(true);
    expect(uri.slice(SESSION_REFERENCE_SCHEME.length)).not.toMatch(/[+/=]/);
    const mention = formatSessionReferenceMention({
      sessionId: "session_abc-123",
      label: "会话 ] A",
    });
    expect(mention).toBe(`@[会话 \\] A](${uri})`);
  });

  it("空 sessionId 抛错；空标签回退 sessionId", () => {
    expect(() => encodeSessionReferenceUri("")).toThrow();
    const mention = formatSessionReferenceMention({ sessionId: "s-1", label: "  " });
    expect(mention.startsWith("@[s-1](")).toBe(true);
  });
});
