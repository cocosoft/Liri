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
import { AVATAR_STATE, type AvatarState } from "../../avatar/avatarContract";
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

/** 非 idle 状态的紧凑视觉提示（皮肤切换不丢“一眼可辨”） */
const STATE_CUE: Partial<Record<AvatarState, string>> = {
  [AVATAR_STATE.LISTENING]: "👂",
  [AVATAR_STATE.THINKING]: "💭",
  [AVATAR_STATE.TOOL_RUNNING]: "⚙",
  [AVATAR_STATE.AWAITING_APPROVAL]: "⏳",
  [AVATAR_STATE.WAITING_EXTERNAL]: "⏳",
  [AVATAR_STATE.SPEAKING]: "💬",
  [AVATAR_STATE.PAUSED]: "⏸",
  [AVATAR_STATE.ERROR]: "⚠",
  [AVATAR_STATE.OFFLINE]: "⚡",
};

export function BuddyPresenceAvatar(props: LiriPresenceAvatarProps) {
  const cue = STATE_CUE[props.state];
  return (
    <LiriPresenceAvatar
      {...props}
      visual={
        <div
          data-avatar-visual="buddy"
          data-buddy-skin="true"
          aria-hidden="true"
          className="relative flex h-14 w-14 items-center justify-center overflow-hidden"
        >
          <div className="scale-75">
            <BuddySVG {...BUDDY_SKIN_LOOK} size={44} />
          </div>
          {cue && (
            <span
              data-avatar-state-cue={props.state}
              className="absolute -right-0.5 -top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-white/90 text-[10px] shadow-sm dark:bg-gray-900/90"
            >
              {cue}
            </span>
          )}
        </div>
      }
    />
  );
}
