import { describe, expect, it } from "vitest";
import { formatDateKeyInTimeZone } from "../utils/format";

describe("formatDateKeyInTimeZone", () => {
  it("跨 UTC 日界按指定时区生成日期 key", () => {
    const instant = new Date("2026-12-26T18:00:00.000Z");
    expect(formatDateKeyInTimeZone(instant, "Asia/Shanghai")).toBe(
      "2026-12-27",
    );
    expect(formatDateKeyInTimeZone(instant, "UTC")).toBe("2026-12-26");
  });

  it("非法/缺省时区回退本地日期", () => {
    const localDay = new Date(2026, 11, 27, 1, 2, 3);
    expect(formatDateKeyInTimeZone(localDay, "Invalid/Zone")).toBe(
      "2026-12-27",
    );
    expect(formatDateKeyInTimeZone(localDay)).toBe("2026-12-27");
  });
});
