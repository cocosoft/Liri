import { beforeEach, describe, expect, it } from "vitest";
import { findReusableProjectBlankSession } from "@/utils/projectBlankSession";
import { useRootStore } from "@/stores/root-store";

function seed(chatSessions: unknown[], currentSessionId: string | null) {
  useRootStore.setState({
    chatSessions: chatSessions as never[],
    currentSessionId,
  });
}

describe("findReusableProjectBlankSession", () => {
  beforeEach(() => {
    seed([], null);
  });

  it("项目存在空白会话 ⇒ 优先当前空白会话", () => {
    seed(
      [
        { id: "s1", projectId: "p1", messageCount: 0 },
        { id: "s2", projectId: "p1", messageCount: 0 },
        { id: "s3", projectId: "p1", messageCount: 3 },
        { id: "s4", projectId: "p2", messageCount: 0 },
      ],
      "s2",
    );
    expect(findReusableProjectBlankSession("p1")?.id).toBe("s2");
  });

  it("当前不是空白会话 ⇒ 复用其它空白会话；无空白会话 ⇒ null", () => {
    seed(
      [
        { id: "s1", projectId: "p1", messageCount: 0 },
        { id: "s2", projectId: "p1", messageCount: 2 },
      ],
      "s2",
    );
    expect(findReusableProjectBlankSession("p1")?.id).toBe("s1");

    seed([{ id: "s2", projectId: "p1", messageCount: 2 }], "s2");
    expect(findReusableProjectBlankSession("p1")).toBeNull();
  });
});
