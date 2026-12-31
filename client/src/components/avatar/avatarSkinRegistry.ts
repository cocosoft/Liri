/**
 * Avatar 皮肤注册表（Task 5 / P2）
 *
 * - 外壳（状态语义/无障碍/控件/折叠/错误码）统一由 `LiriPresenceAvatar` 提供；
 * - 皮肤只提供可选视觉节点 `Visual`（默认为内置 Liri 视觉）；
 * - `buddy` 皮肤仅复用 `BuddySVG` 视觉层，不耦合 Buddy 成长/梦境/游戏状态；
 * - Live2D 适配器后续另开 spec 实现，本方案不引入任何新依赖。
 */
import { createElement, type ComponentType } from "react";
import {
  AVATAR_SKIN,
  normalizeAvatarSkin,
  type AvatarSkinId,
  type AvatarState,
} from "../../avatar/avatarContract";
import {
  LiriPresenceAvatar,
  type LiriPresenceAvatarProps,
} from "./LiriPresenceAvatar";
import { BuddySkinVisual } from "./BuddySkinVisual";

export type AvatarSkinProps = LiriPresenceAvatarProps;

export interface AvatarSkinVisualProps {
  state: AvatarState;
}

export interface AvatarSkinDefinition {
  id: AvatarSkinId;
  labelKey: string;
  /** 仅视觉节点；外壳由 `AvatarSkinRenderer` 统一交给 `LiriPresenceAvatar` */
  Visual?: ComponentType<AvatarSkinVisualProps>;
}

const SKIN_DEFINITIONS: Record<AvatarSkinId, AvatarSkinDefinition> = {
  [AVATAR_SKIN.LIRI]: {
    id: AVATAR_SKIN.LIRI,
    labelKey: "avatar.skin.liri",
  },
  [AVATAR_SKIN.BUDDY]: {
    id: AVATAR_SKIN.BUDDY,
    labelKey: "avatar.skin.buddy",
    Visual: BuddySkinVisual,
  },
};

export const AVATAR_SKINS: readonly AvatarSkinDefinition[] = [
  SKIN_DEFINITIONS[AVATAR_SKIN.LIRI],
  SKIN_DEFINITIONS[AVATAR_SKIN.BUDDY],
];

export function resolveAvatarSkin(id?: string | null): AvatarSkinDefinition {
  return SKIN_DEFINITIONS[normalizeAvatarSkin(id)];
}

export interface AvatarSkinRendererProps extends AvatarSkinProps {
  skinId?: string | null;
}

export function AvatarSkinRenderer({
  skinId,
  ...props
}: AvatarSkinRendererProps) {
  const skin = resolveAvatarSkin(skinId);
  return createElement(LiriPresenceAvatar, {
    ...props,
    visual: skin.Visual
      ? createElement(skin.Visual, { state: props.state })
      : undefined,
  });
}
