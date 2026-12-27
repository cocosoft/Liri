import { describe, expect, it } from "vitest";
import { formatRatingStars } from "../ratingStars";

describe("formatRatingStars（Issue #562）", () => {
  it("将异常评分夹到 0..5 且始终返回 5 个星字符", () => {
    const cases: Array<[unknown, number]> = [
      [-2, 0],
      [0, 0],
      [4.4, 4],
      [4.6, 5],
      [5, 5],
      [9, 5],
      [Number.NaN, 0],
      [undefined, 0],
    ];
    for (const [input, expected] of cases) {
      const stars = formatRatingStars(input);
      expect(stars).toHaveLength(5);
      expect(stars.split("★").length - 1).toBe(expected);
      expect(stars.split("☆").length - 1).toBe(5 - expected);
    }
  });
});
