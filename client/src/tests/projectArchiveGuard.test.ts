/**
 * Phase 4.2：归档前活跃工作检测（按项目过滤活跃/挂起会话）。
 */
import { describe, expect, it } from "vitest";
import { findActiveSessionIdsForProject } from "@/utils/projectArchiveGuard";

describe("findActiveSessionIdsForProject", () => {
  const sessions = [
    { id: "s1", projectId: "p1" },
    { id: "s2", projectId: "p1" },
    { id: "s3", projectId: "p2" },
    { id: "s4", workspaceId: "p1" },
  ] as never[];

  it("只返回属于目标项目且处于活跃/挂起流的会话", () => {
    const result = findActiveSessionIdsForProject(
      "p1",
      sessions,
      ["s1", "s3", "s4"],
      ["s2"],
    );
    expect(result.sort()).toEqual(["s1", "s2", "s4"]);
  });

  it("无活跃会话 ⇒ 空数组", () => {
    expect(findActiveSessionIdsForProject("p1", sessions, [], [])).toEqual([]);
  });
});
