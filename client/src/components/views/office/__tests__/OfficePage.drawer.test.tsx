// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OfficePage 抽屉/内联布局回归测试：
 * - 1024–1279px（drawer）：AI 抽屉 absolute 覆盖且 Grid 始终预留 rightPanelW 右侧空间
 * - >=1280px（inline）：AI 面板占 Grid 第三列，不预留 padding
 * - <1024px（hidden）：不渲染 AI 面板
 * - 收起/展开 AI 面板切换预留与按钮
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("react-router-dom", () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

vi.mock("../../../../stores/root-store", () => ({
  useRootStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      enterModule: vi.fn(),
      leaveModule: vi.fn(),
      sessions: {},
    }),
}));

vi.mock("../../../../stores/chat", () => ({
  useChatStore: Object.assign(() => ({}), {
    getState: () => ({ sendMessage: vi.fn(), messages: [] }),
  }),
}));

vi.mock("../../../../stores/sessionStore", () => ({
  useSessionStore: {
    getState: () => ({ createSession: vi.fn() }),
  },
}));

vi.mock("../../../../services/officeApi", () => ({
  officeApi: {
    listFiles: vi.fn().mockResolvedValue([]),
    uploadDoc: vi.fn().mockResolvedValue({ ok: true }),
    downloadDoc: vi.fn().mockResolvedValue({ ok: true, data: new Blob(["x"]) }),
  },
}));

vi.mock("../../../../services/officeService", () => ({
  officeService: {
    getDocStatus: vi.fn().mockResolvedValue(null),
    getMailStatus: vi.fn().mockResolvedValue(null),
    getCalendarStatus: vi.fn().mockResolvedValue(null),
    getMailInbox: vi.fn().mockResolvedValue(null),
    getCalendarEvents: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("../../../../hooks/useOfficeHotkeys", () => ({
  useOfficeHotkeys: () => {},
}));

vi.mock("../../../../hooks/useSessionContextSync", () => ({
  useSessionContextSync: () => ({ scheduleSave: vi.fn() }),
}));

vi.mock("../LeftPanel", () => ({
  LeftPanel: () => <div data-testid="left-panel" />,
}));

vi.mock("../CenterPanel", () => ({
  CenterPanel: () => <div data-testid="center-panel" />,
}));

vi.mock("../OfficeCalendarPage", () => ({
  default: () => <div data-testid="calendar-page" />,
}));

vi.mock("../OfficeChatPanel", () => ({
  OfficeChatPanel: (props: {
    drawerMode?: boolean;
    showBackdrop?: boolean;
  }) => (
    <div
      data-testid="chat-panel"
      data-drawer={String(props.drawerMode)}
      data-backdrop={String(props.showBackdrop)}
    />
  ),
}));

import { useOfficeStore } from "../../../../stores/officeStore";
import OfficePage from "../OfficePage";

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    writable: true,
    configurable: true,
    value: width,
  });
}

/** 刷新挂载后异步请求（fetchOfficeStatus / refreshFileList）引起的状态更新 */
async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("OfficePage AI 面板抽屉/内联布局", () => {
  beforeEach(() => {
    useOfficeStore.setState({
      userCollapsed: false,
      responsiveMode: "normal",
      fileList: [],
      selectedFile: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("drawer 模式（1100px）：面板脱离 Grid 以抽屉覆盖，Grid 始终预留右侧宽度", async () => {
    setViewportWidth(1100);
    render(<OfficePage />);
    await flushAsync();

    const grid = screen.getByRole("application");
    expect(grid.style.gridTemplateColumns).toBe("260px minmax(0, 1fr) 0px");
    expect(grid.style.paddingRight).toBe("360px");

    const panel = screen.getByTestId("chat-panel");
    expect(panel.dataset.drawer).toBe("true");
    expect(panel.dataset.backdrop).toBe("false");
    expect(grid.contains(panel)).toBe(false);
  });

  it("inline 模式（1440px）：面板占第三列且不额外预留 padding", async () => {
    setViewportWidth(1440);
    render(<OfficePage />);
    await flushAsync();

    const grid = screen.getByRole("application");
    expect(grid.style.gridTemplateColumns).toBe(
      "260px minmax(0, 1fr) 360px",
    );
    expect(grid.style.paddingRight).toBe("");

    const panel = screen.getByTestId("chat-panel");
    expect(panel.dataset.drawer).toBe("false");
    expect(grid.contains(panel)).toBe(true);
  });

  it("hidden 模式（900px）：不渲染 AI 面板也不预留宽度", async () => {
    setViewportWidth(900);
    render(<OfficePage />);
    await flushAsync();

    const grid = screen.getByRole("application");
    expect(grid.style.gridTemplateColumns).toBe("260px minmax(0, 1fr) 0px");
    expect(grid.style.paddingRight).toBe("");
    expect(screen.queryByTestId("chat-panel")).toBeNull();
  });

  it("drawer 模式收起后释放预留宽度，点击展开按钮恢复", async () => {
    setViewportWidth(1100);
    useOfficeStore.setState({ userCollapsed: true });
    render(<OfficePage />);
    await flushAsync();

    const grid = screen.getByRole("application");
    expect(grid.style.paddingRight).toBe("");
    expect(screen.queryByTestId("chat-panel")).toBeNull();

    act(() => {
      fireEvent.click(screen.getByTitle("展开AI面板"));
    });

    expect(useOfficeStore.getState().userCollapsed).toBe(false);
    expect(screen.getByTestId("chat-panel")).toBeInTheDocument();
    expect(grid.style.paddingRight).toBe("360px");
  });
});
