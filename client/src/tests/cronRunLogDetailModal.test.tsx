import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));

import RunLogDetailModal from "../components/Cron/RunLogDetailModal";

const scheduledAtMs = Date.UTC(2026, 0, 1, 9, 0, 0);
const runAtMs = scheduledAtMs + 5000;

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    jobId: "job-a",
    ts: runAtMs,
    action: "finished" as const,
    status: "ok" as const,
    summary: "执行成功",
    runAtMs,
    scheduledAtMs,
    deliveryStatus: "ok",
    ...overrides,
  };
}

describe("RunLogDetailModal 观测字段", () => {
  it("展示计划时间与本地化投递成功状态", () => {
    render(
      <RunLogDetailModal
        entry={makeEntry()}
        taskName="alpha"
        onClose={() => {}}
      />,
    );

    expect(screen.getByText("Scheduled At")).toBeInTheDocument();
    expect(
      screen.getByText(new Date(scheduledAtMs).toLocaleString()),
    ).toBeInTheDocument();
    expect(screen.getByText("Delivered")).toBeInTheDocument();
  });

  it("skipped 状态本地化，未知状态回退原始值", () => {
    const { rerender } = render(
      <RunLogDetailModal
        entry={makeEntry({ deliveryStatus: "skipped" })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Skipped")).toBeInTheDocument();

    rerender(
      <RunLogDetailModal
        entry={makeEntry({ deliveryStatus: "mystery" })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("mystery")).toBeInTheDocument();
  });
});
