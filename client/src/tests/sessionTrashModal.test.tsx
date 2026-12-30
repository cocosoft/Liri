import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import SessionTrashModal from "../components/ChatArea/SessionTrashModal";

const mocks = vi.hoisted(() => ({
  listTrashSessions: vi.fn(),
  restoreTrashSession: vi.fn(),
  loadSessions: vi.fn(),
}));

vi.mock("../services/sessionService", () => ({
  sessionService: {
    listTrashSessions: mocks.listTrashSessions,
    restoreTrashSession: mocks.restoreTrashSession,
  },
}));
vi.mock("../stores/sessionStore", () => ({
  useSessionStore: {
    getState: () => ({ loadSessions: mocks.loadSessions }),
  },
}));
vi.mock("../utils/handleError", () => ({ handleClientError: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listTrashSessions.mockResolvedValue({
    items: [
      {
        trashId: "session_s1_1790000000000",
        sessionId: "session_s1",
        deletedAt: 1790000000000,
        title: "已删除会话",
        messageCount: 3,
      },
    ],
  });
  mocks.restoreTrashSession.mockResolvedValue({
    ok: true,
    sessionId: "session_s1",
  });
  mocks.loadSessions.mockResolvedValue(undefined);
});

describe("SessionTrashModal 回收站", () => {
  it("Escape 关闭弹窗并释放键盘监听", async () => {
    const onClose = vi.fn();
    const { unmount } = render(<SessionTrashModal open onClose={onClose} />);
    await screen.findByText("已删除会话");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("列出回收条目并恢复后刷新会话列表", async () => {
    const onClose = vi.fn();
    render(<SessionTrashModal open onClose={onClose} />);
    await screen.findByText("已删除会话");
    expect(mocks.listTrashSessions).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("session-trash-restore-session_s1"));
    await waitFor(() =>
      expect(mocks.restoreTrashSession).toHaveBeenCalledWith(
        "session_s1",
        "session_s1_1790000000000",
      ),
    );
    expect(mocks.loadSessions).toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.listTrashSessions).toHaveBeenCalledTimes(2),
    );
  });
});
