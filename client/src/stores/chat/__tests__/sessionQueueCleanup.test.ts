import { afterEach, describe, expect, it } from "vitest";
import { useChatStore } from "@/stores/chat";
import { chatCoordinator } from "../chatCoordinator";

const initialQueue = useChatStore.getState().messageQueue;

afterEach(() => {
  useChatStore.setState({ messageQueue: initialQueue });
});

describe("会话消息队列清理（P4）", () => {
  it("clearSessionQueue 只移除指定会话的排队项", () => {
    useChatStore.setState({
      messageQueue: [
        { content: "a1", sessionId: "s-a" },
        { content: "b1", sessionId: "s-b" },
        { content: "a2", sessionId: "s-a" },
        { content: "legacy" },
      ],
    });
    useChatStore.getState().clearSessionQueue("s-a");
    expect(useChatStore.getState().messageQueue).toEqual([
      { content: "b1", sessionId: "s-b" },
      { content: "legacy" },
    ]);
  });

  it("不传 sessionId 清空全部队列；coordinator 透传清理", async () => {
    useChatStore.setState({
      messageQueue: [
        { content: "a1", sessionId: "s-a" },
        { content: "b1", sessionId: "s-b" },
      ],
    });
    await chatCoordinator.clearSessionQueue("s-b");
    expect(useChatStore.getState().messageQueue).toEqual([
      { content: "a1", sessionId: "s-a" },
    ]);
    await chatCoordinator.clearSessionQueue();
    expect(useChatStore.getState().messageQueue).toEqual([]);
  });
});
