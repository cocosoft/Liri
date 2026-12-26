import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const { list } = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));
vi.mock("../services/backgroundTaskService", () => ({
  cronService: { list },
}));

import SessionCronIndicator from "../components/ChatArea/SessionCronIndicator";

beforeEach(() => {
  list.mockReset();
});

describe("SessionCronIndicator", () => {
  it("仅统计当前会话已启用的定时任务并展示悬浮摘要", async () => {
    list.mockResolvedValue([
      {
        id: "1",
        name: "alpha",
        enabled: true,
        target: { kind: "session", sessionId: "s1" },
        nextRun: Date.UTC(2026, 0, 1, 9, 0, 0),
      },
      {
        id: "2",
        name: "beta",
        enabled: true,
        target: { kind: "session", sessionId: "s2" },
      },
      {
        id: "3",
        name: "gamma",
        enabled: false,
        target: { kind: "session", sessionId: "s1" },
      },
    ]);

    render(<SessionCronIndicator sessionId="s1" />);
    const chip = await screen.findByTitle(/alpha/);
    expect(chip.title).toContain("alpha");
    expect(chip.title).not.toContain("beta");
    expect(chip.title).not.toContain("gamma");
    expect(chip.textContent).toContain("cron.sessionCronIndicator");
  });
});
