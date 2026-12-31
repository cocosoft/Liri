import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AVATAR_SKINS,
  AvatarSkinRenderer,
  resolveAvatarSkin,
} from "../avatarSkinRegistry";
import { LiriPresenceAvatar } from "../LiriPresenceAvatar";
import { AVATAR_SKIN } from "../../../avatar/avatarContract";

describe("avatarSkinRegistry", () => {
  it("默认/未知皮肤回落 Liri，Buddy 可解析", () => {
    expect(resolveAvatarSkin().id).toBe(AVATAR_SKIN.LIRI);
    expect(resolveAvatarSkin("unknown").id).toBe(AVATAR_SKIN.LIRI);
    expect(resolveAvatarSkin(AVATAR_SKIN.BUDDY).id).toBe(AVATAR_SKIN.BUDDY);
    expect(AVATAR_SKINS.map((skin) => skin.id)).toEqual([
      AVATAR_SKIN.LIRI,
      AVATAR_SKIN.BUDDY,
    ]);
    expect(resolveAvatarSkin(AVATAR_SKIN.LIRI).Component).toBe(
      LiriPresenceAvatar,
    );
  });

  it("皮肤切换不影响主状态/关闭回调", () => {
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

    fireEvent.click(screen.getByRole("button", { name: "隐藏虚拟形象" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Buddy 皮肤保留状态提示，折叠/reduced-motion 仍由共享外壳处理", () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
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

  it("Buddy 皮肤只复用 BuddySVG 视觉组件，不依赖 Buddy 成长状态", () => {
    const files = [
      resolve(__dirname, "../BuddyPresenceAvatar.tsx"),
      resolve(__dirname, "../avatarSkinRegistry.ts"),
    ];
    const joined = files.map((file) => readFileSync(file, "utf-8")).join("\n");
    expect(joined).not.toMatch(/buddyStore|useBuddyStore|BuddyAvatar\b/);
    expect(joined).toContain("BuddySVG");
  });
});
