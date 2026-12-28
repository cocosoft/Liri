import { beforeEach, describe, expect, it } from "vitest";
import {
  clearDisabledSchedules,
  rememberDisabledSchedules,
  takeDisabledSchedules,
} from "@/utils/archiveScheduleUndo";

describe("archiveScheduleUndo", () => {
  beforeEach(() => {
    clearDisabledSchedules("p1");
  });

  it("记录并一次性取出被停用的 schedule id", () => {
    rememberDisabledSchedules("p1", ["c1", "c2"]);
    expect(takeDisabledSchedules("p1")).toEqual(["c1", "c2"]);
    expect(takeDisabledSchedules("p1")).toEqual([]);
  });

  it("空列表不记录；可显式清理", () => {
    rememberDisabledSchedules("p1", []);
    expect(takeDisabledSchedules("p1")).toEqual([]);
    rememberDisabledSchedules("p1", ["c3"]);
    clearDisabledSchedules("p1");
    expect(takeDisabledSchedules("p1")).toEqual([]);
  });
});
