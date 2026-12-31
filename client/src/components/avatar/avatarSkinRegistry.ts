/**
 * Avatar 皮肤注册表（Task 5 / P2）
 *
 * - 默认皮肤仍是 `LiriPresenceAvatar`；
 * - `buddy` 皮肤仅复用 `BuddySVG` 视觉层，不耦合 Buddy 成长/梦境/游戏状态；
 * - Live2D 适配器后续另开 spec 实现，本方案不引入任何新依赖。
 */
import { createElement, type ComponentType } from "react";
import { AVATAR_SKIN, type AvatarSkinId } from "../../avatar/avatarContract";
import {
  LiriPresenceAvatar,
  type LiriPresenceAvatarProps,
} from "./LiriPresenceAvatar";
import { BuddyPresenceAvatar } from "./BuddyPresenceAvatar";

export type AvatarSkinProps = LiriPresenceAvatarProps;

export interface AvatarSkinDefinition {
  id: AvatarSkinId;
  labelKey: string;
  Component: ComponentType<AvatarSkinProps>;
}

const SKIN_DEFINITIONS: Record<AvatarSkinId, AvatarSkinDefinition> = {
  [AVATAR_SKIN.LIRI]: {
    id: AVATAR_SKIN.LIRI,
    labelKey: "avatar.skin.liri",
    Component: LiriPresenceAvatar,
  },
  [AVATAR_SKIN.BUDDY]: {
    id: AVATAR_SKIN.BUDDY,
    labelKey: "avatar.skin.buddy",
    Component: BuddyPresenceAvatar,
  },
};

export const AVATAR_SKINS: readonly AvatarSkinDefinition[] = [
  SKIN_DEFINITIONS[AVATAR_SKIN.LIRI],
  SKIN_DEFINITIONS[AVATAR_SKIN.BUDDY],
];

export function resolveAvatarSkin(id?: string | null): AvatarSkinDefinition {
  return id === AVATAR_SKIN.BUDDY
    ? SKIN_DEFINITIONS[AVATAR_SKIN.BUDDY]
    : SKIN_DEFINITIONS[AVATAR_SKIN.LIRI];
}

export interface AvatarSkinRendererProps extends AvatarSkinProps {
  skinId?: string | null;
}

export function AvatarSkinRenderer({
  skinId,
  ...props
}: AvatarSkinRendererProps) {
  const skin = resolveAvatarSkin(skinId);
  return createElement(skin.Component, props);
}
