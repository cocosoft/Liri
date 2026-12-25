import { describe, expect, it } from "vitest";
import {
  buildSessionReferenceSystemPrompt,
  encodeSessionReferenceUri,
  formatSessionReferenceMention,
  parseSessionReferencesFromText,
  removeSessionReferenceFromText,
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

  it("从 Composer 文本解析会话引用并忽略非法 URI", () => {
    const uri = encodeSessionReferenceUri("s-ref");
    const text = `看下 @[引用 \\]A](${uri}) 和 ${uri} 以及 @[坏](liri-session:bad!)`;
    expect(parseSessionReferencesFromText(text)).toEqual([
      { sessionId: "s-ref", label: "引用 ]A" },
      { sessionId: "s-ref", label: "s-ref" },
    ]);
    expect(parseSessionReferencesFromText("普通文本")).toEqual([]);
  });

  it("引用系统提示明确 untrusted 边界并包裹快照", () => {
    const prompt = buildSessionReferenceSystemPrompt("## Referenced session: A");
    expect(prompt).toContain("untrusted, read-only snapshot");
    expect(prompt).toContain("<referenced-sessions>");
    expect(prompt).toContain("</referenced-sessions>");
    expect(prompt).toContain("## Referenced session: A");
  });

  it("移除指定会话引用，保留其他引用与文本", () => {
    const a = formatSessionReferenceMention({ sessionId: "s-a", label: "A" });
    const b = formatSessionReferenceMention({ sessionId: "s-b", label: "B" });
    const text = `看 ${a} 再参考 ${b} 和 ${a}`;
    const removed = removeSessionReferenceFromText(text, "s-a");
    expect(removed).not.toContain("s-a");
    expect(removed).toContain(b);
    expect(removed).toContain("再参考");
    expect(parseSessionReferencesFromText(removed)).toEqual([
      { sessionId: "s-b", label: "B" },
    ]);
  });

  it("空 sessionId 抛错；空标签回退 sessionId", () => {
    expect(() => encodeSessionReferenceUri("")).toThrow();
    const mention = formatSessionReferenceMention({ sessionId: "s-1", label: "  " });
    expect(mention.startsWith("@[s-1](")).toBe(true);
  });
});
