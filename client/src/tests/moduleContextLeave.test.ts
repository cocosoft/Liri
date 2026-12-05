/**
 * 2026-12-05：离开模块必须清空作用域。
 *
 * 真机缺陷：项目页卸载后 moduleContext 残留 projectId，对话模块在窗口期新建的会话
 * 被错误归到项目里（11 条 moduleType=chat + projectId）。
 */
import { describe, expect, it } from "vitest";
import { create } from "zustand";
import {
  createModuleContextSlice,
  type ModuleContextActions,
  type ModuleContextState,
} from "../stores/root-store/moduleContextSlice";

type TestState = ModuleContextState &
  ModuleContextActions & { currentWorkspaceId?: string };

const useStore = create<TestState>()((set, get, api) =>
  createModuleContextSlice(set as never, get as never, api as never),
);

describe("leaveModule：清空模块作用域", () => {
  it("离开项目后 moduleType 回到 chat，projectId 不再残留", () => {
    useStore.getState().enterModule({
      moduleType: "project",
      projectId: "proj_p1",
      projectName: "项目一",
    });
    expect(useStore.getState().moduleContext.projectId).toBe("proj_p1");

    useStore.getState().leaveModule();

    const state = useStore.getState();
    expect(state.moduleContext.moduleType).toBe("chat");
    expect(state.moduleContext.projectId).toBeUndefined();
    expect(state.currentWorkspaceId).toBe("chat");
    expect(state._contextReady).toBe(false);
  });
});
