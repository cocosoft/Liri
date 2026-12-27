import { describe, expect, test } from "bun:test";
import { inheritForkWorkspaceMetadata } from "../../../packages/service/src/session/gateway/forkSession";

describe("fork 工作区归属继承（Issue #1284）", () => {
  test("仅继承白名单工作区字段，忽略无关字段与非法值", () => {
    expect(
      inheritForkWorkspaceMetadata({
        projectId: "proj-1",
        workspaceId: "ws-1",
        workspacePath: "E:\\proj",
        moduleType: "project",
        workspaceStrict: true,
        workspaceRoots: ["E:\\proj", "", 3, "E:\\extra"],
        parentSessionId: "p0",
        owner: "should-not-copy",
        pinned: true,
      })
    ).toEqual({
      projectId: "proj-1",
      workspaceId: "ws-1",
      workspacePath: "E:\\proj",
      moduleType: "project",
      workspaceStrict: true,
      workspaceRoots: ["E:\\proj", "E:\\extra"],
    });
  });

  test("空/非对象/全部非法值返回空对象", () => {
    expect(inheritForkWorkspaceMetadata(null)).toEqual({});
    expect(inheritForkWorkspaceMetadata("str")).toEqual({});
    expect(inheritForkWorkspaceMetadata([])).toEqual({});
    expect(
      inheritForkWorkspaceMetadata({
        projectId: "  ",
        workspaceStrict: false,
        workspaceRoots: [1, null],
      })
    ).toEqual({});
  });
});
