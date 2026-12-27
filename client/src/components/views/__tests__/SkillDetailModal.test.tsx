import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("../../../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));

import { SkillDetailModal } from "../SkillDetailModal";
import type { ClawHubSkillMeta } from "../../../services/skillService";

const skill: ClawHubSkillMeta = {
  id: "skill-a",
  name: "Skill A",
  version: "1.0.0",
  description: "demo",
  author: "tester",
};

function renderModal(overrides: Record<string, unknown> = {}) {
  const props = {
    skill,
    isInstalled: true,
    isEnabled: true,
    installing: false,
    onClose: vi.fn(),
    onInstall: vi.fn(),
    onUninstall: vi.fn(),
    onToggle: vi.fn(),
    ...overrides,
  };
  render(<SkillDetailModal {...(props as never)} />);
  return props;
}

describe("SkillDetailModal 卸载确认（Issue #340）", () => {
  it("点击卸载先弹确认，确认后才调用 onUninstall", () => {
    const props = renderModal();
    fireEvent.click(screen.getByText("skill.uninstall"));
    expect(props.onUninstall).not.toHaveBeenCalled();
    expect(screen.getByText("skill.uninstallSkillTitle")).toBeTruthy();

    fireEvent.click(screen.getByText("common.uninstall"));
    expect(props.onUninstall).toHaveBeenCalledTimes(1);
  });

  it("取消确认不调用 onUninstall", () => {
    const props = renderModal();
    fireEvent.click(screen.getByText("skill.uninstall"));
    fireEvent.click(screen.getByText("common.cancel"));
    expect(props.onUninstall).not.toHaveBeenCalled();
    expect(screen.queryByText("skill.uninstallSkillTitle")).toBeNull();
  });

  it("操作中禁用已安装启停与卸载按钮", () => {
    renderModal({ installing: true });
    const toggle = screen
      .getByText("common.disable")
      .closest("button") as HTMLButtonElement | null;
    const uninstall = screen
      .getByText("skill.uninstall")
      .closest("button") as HTMLButtonElement | null;
    expect(toggle?.disabled).toBe(true);
    expect(uninstall?.disabled).toBe(true);
  });

  it("确认框打开时 Escape 仅关闭确认框，再按才关闭详情", () => {
    const props = renderModal();
    fireEvent.click(screen.getByText("skill.uninstall"));
    expect(screen.getByText("skill.uninstallSkillTitle")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.queryByText("skill.uninstallSkillTitle")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});
