import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  AVATAR_SKINS,
  AvatarSkinRenderer,
  resolveAvatarSkin,
} from "../avatarSkinRegistry";
import { AVATAR_SKIN } from "../../../avatar/avatarContract";
import { useBuddyStore } from "../../../stores/buddyStore";
import BuddySVG from "../../Buddy/BuddySVG";

function mockReducedMotion(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe("avatarSkinRegistry", () => {
  it("默认/未知皮肤回落 Liri，Buddy 可解析且只提供视觉节点", () => {
    expect(resolveAvatarSkin().id).toBe(AVATAR_SKIN.LIRI);
    expect(resolveAvatarSkin("unknown").id).toBe(AVATAR_SKIN.LIRI);
    expect(resolveAvatarSkin(AVATAR_SKIN.BUDDY).id).toBe(AVATAR_SKIN.BUDDY);
    expect(AVATAR_SKINS.map((skin) => skin.id)).toEqual([
      AVATAR_SKIN.LIRI,
      AVATAR_SKIN.BUDDY,
    ]);
    expect(resolveAvatarSkin(AVATAR_SKIN.LIRI).Visual).toBeUndefined();
    expect(resolveAvatarSkin(AVATAR_SKIN.BUDDY).Visual).toBeDefined();
    expect("Component" in resolveAvatarSkin(AVATAR_SKIN.LIRI)).toBe(false);
  });

  it("皮肤切换不影响主状态/关闭回调，Buddy 视觉复用 BuddySVG", () => {
    mockReducedMotion(false);
    const onClose = vi.fn();
    const { container, rerender } = render(
      <AvatarSkinRenderer
        skinId={AVATAR_SKIN.LIRI}
        state="listening"
        onClose={onClose}
      />,
    );
    expect(
      container.querySelector('[data-avatar-state="listening"]'),
    ).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("聆听中");

    rerender(
      <AvatarSkinRenderer
        skinId={AVATAR_SKIN.BUDDY}
        state="listening"
        onClose={onClose}
      />,
    );
    expect(
      container.querySelector('[data-avatar-state="listening"]'),
    ).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("聆听中");
    expect(container.querySelector('[data-buddy-skin="true"]')).not.toBeNull();
    expect(container.querySelector('[data-buddy-svg="true"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "隐藏虚拟形象" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Buddy 皮肤保留状态提示，折叠/reduced-motion 仍由共享外壳处理", () => {
    mockReducedMotion(true);
    const { container, rerender } = render(
      <AvatarSkinRenderer skinId={AVATAR_SKIN.BUDDY} state="speaking" />,
    );
    expect(container.querySelector('[data-buddy-skin="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-avatar-state-cue="speaking"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-avatar-state="speaking"]')
        ?.getAttribute("data-animated"),
    ).toBe("false");

    rerender(
      <AvatarSkinRenderer
        skinId={AVATAR_SKIN.BUDDY}
        state="speaking"
        collapsed
      />,
    );
    expect(container.querySelector('[data-buddy-skin="true"]')).toBeNull();
    expect(
      container.querySelector(
        '[data-avatar-state="speaking"][data-collapsed="true"]',
      ),
    ).not.toBeNull();
  });

  it("Buddy 皮肤视觉不随 Buddy store 状态变化", () => {
    mockReducedMotion(false);
    useBuddyStore.setState({
      companion: null,
      isLoading: false,
      error: null,
    });
    const { container } = render(
      <AvatarSkinRenderer skinId={AVATAR_SKIN.BUDDY} state="idle" />,
    );
    const before = container.innerHTML;
    act(() => {
      useBuddyStore.setState({
        companion: { name: "Milo", species: "cat" } as never,
        isLoading: true,
        error: "buddy-error",
      });
    });
    expect(container.innerHTML).toBe(before);
  });

  it("BuddySVG shiny 动画在 reduced-motion 下停用", () => {
    mockReducedMotion(true);
    const reduced = render(
      <BuddySVG species="duck" rarity="common" eye="dot" hat="none" shiny />,
    );
    expect(reduced.container.querySelector("animate")).toBeNull();
    reduced.unmount();

    mockReducedMotion(false);
    const animated = render(
      <BuddySVG species="duck" rarity="common" eye="dot" hat="none" shiny />,
    );
    expect(animated.container.querySelector("animate")).not.toBeNull();
  });
});
