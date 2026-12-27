import { describe, expect, it } from "vitest";
import { safeExternalHttpUrl } from "../externalUrl";

describe("safeExternalHttpUrl（#151）", () => {
  it("允许 http/https 并返回规范化 URL", () => {
    expect(safeExternalHttpUrl("https://example.com/repo")).toBe(
      "https://example.com/repo",
    );
    expect(safeExternalHttpUrl("http://example.com")).toBe(
      "http://example.com/",
    );
  });

  it("拒绝 javascript/data/file/相对地址与空值", () => {
    expect(safeExternalHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalHttpUrl("data:text/html,<script>")).toBeNull();
    expect(safeExternalHttpUrl("file:///etc/passwd")).toBeNull();
    expect(safeExternalHttpUrl("/relative/path")).toBeNull();
    expect(safeExternalHttpUrl("")).toBeNull();
    expect(safeExternalHttpUrl(undefined)).toBeNull();
  });
});
