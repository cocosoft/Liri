import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import AppearancePanel from "../AppearancePanel";
import {
  AVATAR_PREFERENCE_STORAGE_KEY,
  useAvatarPreferencesStore,
} from "../../../stores/avatarPreferencesStore";

beforeEach(() => {
  localStorage.clear();
  useAvatarPreferencesStore.setState({
    enabled: false,
    collapsed: false,
    skin: "liri",
  });
});

describe("AppearancePanel — 显示虚拟形象开关", () => {
  it("默认关闭；点击开关更新偏好并持久化到 localStorage", () => {
    render(
      <AppearancePanel
        isDark={false}
        config={{}}
        setConfig={vi.fn()}
        toggleTheme={vi.fn()}
      />,
    );

    expect(useAvatarPreferencesStore.getState().enabled).toBe(false);
    const toggle = screen.getByRole("button", { name: "显示虚拟形象" });
    fireEvent.click(toggle);
    expect(useAvatarPreferencesStore.getState().enabled).toBe(true);
    expect(
      JSON.parse(localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY) ?? "{}"),
    ).toMatchObject({ enabled: true });

    fireEvent.click(toggle);
    expect(useAvatarPreferencesStore.getState().enabled).toBe(false);
    expect(
      JSON.parse(localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY) ?? "{}"),
    ).toMatchObject({ enabled: false });
  });

  it("虚拟人皮肤选项默认 Liri，切换 Buddy 并持久化", () => {
    render(
      <AppearancePanel
        isDark={false}
        config={{}}
        setConfig={vi.fn()}
        toggleTheme={vi.fn()}
      />,
    );

    const select = screen.getByRole("combobox", { name: "虚拟人皮肤" });
    expect(select).toHaveValue("liri");
    fireEvent.change(select, { target: { value: "buddy" } });
    expect(useAvatarPreferencesStore.getState().skin).toBe("buddy");
    expect(
      JSON.parse(localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY) ?? "{}"),
    ).toMatchObject({ skin: "buddy" });
  });
});
