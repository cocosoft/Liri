/**
 * Agent 身份配置（SOUL）保存中输入禁用（issue #880）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import AgentIdentityConfig from "../components/Agent/AgentIdentityConfig";

afterEach(() => {
  cleanup();
});

describe("AgentIdentityConfig 保存中输入禁用（issue #880）", () => {
  it("saving=true 时 SOUL 文本域不可编辑，saving=false 时可编辑", () => {
    const { rerender } = render(
      <AgentIdentityConfig
        isDark={false}
        content="# SOUL"
        onChange={vi.fn()}
        onSave={vi.fn()}
        saving={true}
        message={null}
      />,
    );
    const textarea = screen.getByRole("textbox");
    expect(textarea).toBeDisabled();

    rerender(
      <AgentIdentityConfig
        isDark={false}
        content="# SOUL"
        onChange={vi.fn()}
        onSave={vi.fn()}
        saving={false}
        message={null}
      />,
    );
    expect(screen.getByRole("textbox")).not.toBeDisabled();
  });
});
