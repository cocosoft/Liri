import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { LogToolbar } from "../components/common/LogToolbar";

describe("LogToolbar 共享日志工具栏", () => {
  it("提供 toolbar 语义并渲染子内容", () => {
    render(
      <LogToolbar ariaLabel="日志筛选" isDark={false}>
        <button>refresh</button>
      </LogToolbar>,
    );
    expect(
      screen.getByRole("toolbar", { name: "日志筛选" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "refresh" })).toBeInTheDocument();
  });
});
