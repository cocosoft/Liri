import { beforeEach, describe, it, expect } from "vitest";
import {
  useSessionControlStore,
  type SessionControlEntry,
} from "../sessionControlStore";
import { useSessionRuntimeStore } from "../chat/sessionRuntimeStore";

function entry(
  sessionId: string,
  revision: number,
  extra: Partial<SessionControlEntry> = {},
): SessionControlEntry {
  return {
    sessionId,
    status: "active",
    streaming: false,
    attachable: false,
    pendingApproval: false,
    revision,
    ...extra,
  };
}

describe("sessionControlStore（Phase 1 per-session 控制态分桶）", () => {
  beforeEach(() => {
    useSessionControlStore.getState().reset();
  });

  it("baseline 按 sessionId 分桶写入；update 只更新目标会话", () => {
    const store = useSessionControlStore.getState();
    store.applyFrame({
      frame: "baseline",
      revision: 1,
      sessions: [
        entry("s-a", 1, { streaming: true }),
        entry("s-b", 1, { status: "requires_action", pendingApproval: true }),
      ],
    });
    let state = useSessionControlStore.getState().sessions;
    expect(state["s-a"].streaming).toBe(true);
    expect(state["s-b"].pendingApproval).toBe(true);

    store.applyFrame({
      frame: "update",
      session: entry("s-a", 2, { streaming: false, status: "active" }),
    });
    state = useSessionControlStore.getState().sessions;
    expect(state["s-a"].streaming).toBe(false);
    expect(state["s-a"].revision).toBe(2);
    // 其他会话不受影响
    expect(state["s-b"].pendingApproval).toBe(true);
  });

  it("旧 revision 帧不覆盖新状态；remove 删除目标会话", () => {
    const store = useSessionControlStore.getState();
    store.applyFrame({
      frame: "update",
      session: entry("s-a", 5, { streaming: true }),
    });
    store.applyFrame({
      frame: "update",
      session: entry("s-a", 4, { streaming: false }),
    });
    expect(useSessionControlStore.getState().sessions["s-a"].streaming).toBe(
      true,
    );

    store.applyFrame({ frame: "remove", sessionId: "s-a", revision: 6 });
    expect(useSessionControlStore.getState().sessions["s-a"]).toBeUndefined();
  });

  it("daemon 重启 epoch 变化 ⇒ 丢弃旧 revision，接受新 baseline", () => {
    const store = useSessionControlStore.getState();
    store.applyFrame({
      frame: "baseline",
      epoch: "boot-1",
      revision: 10,
      sessions: [entry("s-a", 10, { streaming: true })],
    });
    // 新进程：revision 从 1 重新计数，旧状态不得因 revision 更大而残留
    store.applyFrame({
      frame: "baseline",
      epoch: "boot-2",
      revision: 1,
      sessions: [entry("s-a", 1, { streaming: false })],
    });
    const state = useSessionControlStore.getState();
    expect(state.epoch).toBe("boot-2");
    expect(state.sessions["s-a"].streaming).toBe(false);
    expect(state.sessions["s-a"].revision).toBe(1);
  });

  it("baseline 全量快照清理陈旧条目，但保留更新版本的在途状态", () => {
    const store = useSessionControlStore.getState();
    store.applyFrame({
      frame: "baseline",
      revision: 1,
      sessions: [entry("s-old", 1), entry("s-live", 1)],
    });
    store.applyFrame({
      frame: "update",
      session: entry("s-live", 3, { streaming: true }),
    });
    store.applyFrame({
      frame: "baseline",
      revision: 2,
      sessions: [entry("s-live", 2, { streaming: false })],
    });
    const state = useSessionControlStore.getState().sessions;
    expect(state["s-old"]).toBeUndefined();
    // 更新版本的在途 update 不被旧 baseline 覆盖
    expect(state["s-live"].streaming).toBe(true);
    expect(state["s-live"].revision).toBe(3);
  });
});

describe("sessionRuntimeStore（Phase 1 本地运行时 per-session 分桶）", () => {
  beforeEach(() => {
    useSessionRuntimeStore.getState().reset();
  });

  it("patchRuntime 只影响目标会话，互不串扰", () => {
    const store = useSessionRuntimeStore.getState();
    store.patchRuntime("s-a", {
      isStreaming: true,
      streamingStatus: "工具执行中",
    });
    store.patchRuntime("s-b", {
      isStreaming: false,
      error: "boom",
      errorCode: "UNKNOWN",
    });
    const runtimes = useSessionRuntimeStore.getState().runtimes;
    expect(runtimes["s-a"].isStreaming).toBe(true);
    expect(runtimes["s-a"].streamingStatus).toBe("工具执行中");
    expect(runtimes["s-a"].error).toBeNull();
    expect(runtimes["s-b"].isStreaming).toBe(false);
    expect(runtimes["s-b"].error).toBe("boom");
  });
});
