/**
 * BuddyPresenceAvatar — 可选 Buddy 视觉皮肤
 *
 * 只复用 `BuddySVG` 视觉组件，不读取 Buddy 成长/梦境/游戏 store；
 * 状态、无障碍标签、折叠/关闭控件继续由 LiriPresenceAvatar 外壳提供。
 */
import {
  BUDDY_EYES,
  BUDDY_HATS,
  BUDDY_RARITIES,
  BUDDY_SPECIES,
  type BuddyEye,
  type BuddyHat,
  type BuddyRarity,
  type BuddySpecies,
} from "@shared/types/buddy";
import BuddySVG from "../Buddy/BuddySVG";
import {
  LiriPresenceAvatar,
  type LiriPresenceAvatarProps,
} from "./LiriPresenceAvatar";

/** 皮肤静态外观（不随 Buddy 成长状态变化） */
const BUDDY_SKIN_LOOK = {
  species: BUDDY_SPECIES[0] as BuddySpecies,
  rarity: BUDDY_RARITIES[0] as BuddyRarity,
  eye: BUDDY_EYES[0] as BuddyEye,
  hat: BUDDY_HATS[0] as BuddyHat,
  shiny: false,
};

export function BuddyPresenceAvatar(props: LiriPresenceAvatarProps) {
  return (
    <LiriPresenceAvatar
      {...props}
      visual={
        <div
          data-avatar-visual="buddy"
          data-buddy-skin="true"
          aria-hidden="true"
          className="flex h-14 w-14 items-center justify-center overflow-hidden"
        >
          <div className="scale-75">
            <BuddySVG {...BUDDY_SKIN_LOOK} size={44} />
          </div>
        </div>
      }
    />
  );
}
