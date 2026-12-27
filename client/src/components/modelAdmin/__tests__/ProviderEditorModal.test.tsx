import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const toastWarningMock = vi.hoisted(() => vi.fn());

vi.mock("../../../stores/toastStore", () => ({
  toastWarning: toastWarningMock,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import ProviderEditorModal from "../ProviderEditorModal";

function renderModal() {
  const onSave = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <ProviderEditorModal
      provider={null}
      isSaving={false}
      isDark={false}
      onSave={onSave}
      onClose={onClose}
    />,
  );
  return { ...utils, onSave, onClose };
}

describe("ProviderEditorModal 必填校验（Issue #1182）", () => {
  it("空名称点击保存显示提示且不提交", () => {
    const { onSave } = renderModal();
    vi.clearAllMocks();

    fireEvent.click(screen.getByText("common.save"));

    expect(toastWarningMock).toHaveBeenCalledWith("model.providerNameRequired");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("空 Base URL 点击保存显示提示且不提交", () => {
    const { container, onSave } = renderModal();
    vi.clearAllMocks();
    const inputs =
      container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    fireEvent.change(inputs[0], { target: { value: "My Provider" } });
    fireEvent.click(screen.getByText("common.save"));

    expect(toastWarningMock).toHaveBeenCalledWith(
      "model.providerBaseUrlRequired",
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  it("名称与 Base URL 均填时正常提交", () => {
    const { container, onSave } = renderModal();
    vi.clearAllMocks();
    const inputs =
      container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    fireEvent.change(inputs[0], { target: { value: "My Provider" } });
    fireEvent.change(inputs[1], {
      target: { value: "https://api.example.com" },
    });
    fireEvent.click(screen.getByText("common.save"));

    expect(toastWarningMock).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({
      name: "My Provider",
      baseUrl: "https://api.example.com",
    });
  });
});
