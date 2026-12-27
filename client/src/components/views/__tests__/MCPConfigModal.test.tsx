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

import MCPConfigModal from "../MCPConfigModal";

function renderModal(overrides: Record<string, unknown> = {}) {
  const props = {
    server: null,
    show: true,
    onClose: vi.fn(),
    onSave: vi.fn(),
    onExport: vi.fn(),
    onVerify: vi.fn(),
    verifying: false,
    saving: false,
    ...overrides,
  };
  const utils = render(<MCPConfigModal {...(props as never)} />);
  return { ...props, ...utils };
}

describe("MCPConfigModal 保存中锁定（Issue #655）", () => {
  it("saving=true 时验证/取消/保存按钮禁用且 Escape/遮罩不关闭", () => {
    const props = renderModal({ saving: true });
    const verify = screen
      .getByText("mcp.verify")
      .closest("button") as HTMLButtonElement | null;
    const cancel = screen
      .getByText("common.cancel")
      .closest("button") as HTMLButtonElement | null;
    const save = screen
      .getByText("common.loading")
      .closest("button") as HTMLButtonElement | null;
    expect(verify?.disabled).toBe(true);
    expect(cancel?.disabled).toBe(true);
    expect(save?.disabled).toBe(true);
    const nameInput = screen.getByPlaceholderText(
      "mcp.namePlaceholder",
    ) as HTMLInputElement;
    expect(nameInput).toBeDisabled();
    const importButton = screen
      .getByText("common.import")
      .closest("button") as HTMLButtonElement | null;
    const exportButton = screen
      .getByText("common.export")
      .closest("button") as HTMLButtonElement | null;
    expect(importButton?.disabled).toBe(true);
    expect(exportButton?.disabled).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    const backdrop = props.container.querySelector(
      "div.absolute.inset-0",
    ) as HTMLElement | null;
    expect(backdrop).toBeTruthy();
    fireEvent.click(backdrop!);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("saving=false 时 Escape 正常关闭", () => {
    const props = renderModal();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});
