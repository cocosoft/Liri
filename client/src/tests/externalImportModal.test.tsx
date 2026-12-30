import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ExternalImportModal from "../components/ChatArea/ExternalImportModal";

const mocks = vi.hoisted(() => ({
  discoverExternalSessions: vi.fn(),
  importExternalSession: vi.fn(),
  loadSessions: vi.fn(),
}));

vi.mock("../services/sessionService", () => ({
  sessionService: {
    discoverExternalSessions: mocks.discoverExternalSessions,
    importExternalSession: mocks.importExternalSession,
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
  mocks.discoverExternalSessions.mockResolvedValue({
    roots: ["/tmp/ext"],
    candidates: [
      {
        sourcePath: "/tmp/ext/a.jsonl",
        fileName: "a.jsonl",
        size: 10,
        mtimeMs: 1,
        contentHash: "h",
        title: "外部会话",
        messageCount: 2,
        skippedLines: 0,
        alreadyImported: false,
      },
    ],
    scannedFiles: 1,
    matchedFiles: 1,
    truncated: false,
    skippedInvalid: 0,
    skippedTooLarge: 0,
  });
  mocks.importExternalSession.mockResolvedValue({
    created: true,
    skipped: false,
    sessionId: "s-new",
    title: "外部会话",
    importedCount: 2,
  });
  mocks.loadSessions.mockResolvedValue(undefined);
});

describe("ExternalImportModal 外部会话导入", () => {
  it("Escape 关闭弹窗并释放键盘监听", () => {
    const onClose = vi.fn();
    const { unmount } = render(<ExternalImportModal open onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("扫描候选并导入后刷新会话列表", async () => {
    const onClose = vi.fn();
    render(<ExternalImportModal open onClose={onClose} />);
    fireEvent.change(screen.getByTestId("external-import-root"), {
      target: { value: "/tmp/ext" },
    });
    fireEvent.click(screen.getByText("扫描"));
    await screen.findByText("外部会话");
    expect(mocks.discoverExternalSessions).toHaveBeenCalledWith("/tmp/ext", {
      limit: 50,
    });

    fireEvent.click(screen.getByText("导入"));
    await waitFor(() =>
      expect(mocks.importExternalSession).toHaveBeenCalledWith({
        sourcePath: "/tmp/ext/a.jsonl",
      }),
    );
    expect(mocks.loadSessions).toHaveBeenCalled();
    await screen.findByText(/已导入：外部会话/);
  });
});
