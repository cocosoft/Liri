import { describe, expect, it } from "vitest";
import {
  BUILTIN_SKILL_SOURCES,
  isBuiltinSkillSource,
  partitionSkillSources,
} from "../skillSources";

describe("skillSources（Issue #360）", () => {
  it("按输入顺序去重分组内置来源与自定义来源", () => {
    const result = partitionSkillSources([
      "clawhub",
      "my-hub",
      "github",
      "my-hub",
      "clawhub",
      "other",
    ]);
    expect(result.builtin).toEqual(["clawhub", "github"]);
    expect(result.custom).toEqual(["my-hub", "other"]);
  });

  it("判定内置来源", () => {
    for (const source of BUILTIN_SKILL_SOURCES) {
      expect(isBuiltinSkillSource(source)).toBe(true);
    }
    expect(isBuiltinSkillSource("my-hub")).toBe(false);
  });
});
