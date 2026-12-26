import { describe, expect, it } from "vitest";
import {
  countActiveProjectAgentTasks,
  countActiveProjectSchedules,
  findActiveProjectAgentTaskIds,
  findActiveProjectScheduleIds,
} from "@/utils/projectActiveWork";

describe("projectActiveWork", () => {
  it("统计归属项目的活跃 agent 任务（含子任务递归）", () => {
    const tasks = [
      { id: "t1", status: "running", metadata: { projectId: "p1" } },
      { id: "t2", status: "completed", metadata: { projectId: "p1" } },
      { id: "t3", status: "pending", projectId: "p2" },
      {
        id: "t4",
        status: "pending",
        metadata: { workspaceId: "p1" },
        subTasks: [
          { id: "sub1", status: "running", metadata: { projectId: "p1" } },
          { id: "sub2", status: "running", metadata: { projectId: "p2" } },
        ],
      },
    ];
    expect(countActiveProjectAgentTasks("p1", tasks)).toBe(3);
  });

  it("只统计带项目归属且 running 的定时任务", () => {
    const tasks = [
      { id: "c1", status: "running", projectId: "p1" },
      { id: "c2", status: "idle", projectId: "p1" },
      { id: "c3", status: "running", workspaceId: "p2" },
      { id: "c4", status: "running" },
    ];
    expect(countActiveProjectSchedules("p1", tasks)).toBe(1);
    expect(findActiveProjectScheduleIds("p1", tasks)).toEqual(["c1"]);
  });

  it("返回活跃 agent 任务 id（含子任务）", () => {
    const tasks = [
      { id: "t1", status: "running", metadata: { projectId: "p1" } },
      {
        id: "t4",
        status: "pending",
        projectId: "p1",
        subTasks: [{ id: "sub1", status: "running", workspaceId: "p1" }],
      },
    ];
    expect(findActiveProjectAgentTaskIds("p1", tasks).sort()).toEqual([
      "sub1",
      "t1",
      "t4",
    ]);
  });
});
