/**
 * LiriPresenceSlot — ChatArea 右下角浮动挂载点
 *
 * 默认关闭：禁用时不渲染展示层、不调用 useAvatarSignal（无运行态订阅/轮询）。
 * 关闭/折叠状态持久化到本机偏好，不改语音/TTS 实际功能。
 */
import { useAvatarPreferencesStore } from "../../stores/avatarPreferencesStore";
import {
  useAvatarSignal,
  type AvatarRuntimeSlice,
} from "../../avatar/useAvatarSignal";
import { AvatarSkinRenderer } from "./avatarSkinRegistry";

interface LiriPresenceSlotProps {
  /** ChatArea 已计算的等待态切片（单一拉取点；不重复轮询） */
  runtime?: AvatarRuntimeSlice;
  /** 错误态重试入口（复用 ChatArea 既有重试链路） */
  onRetry?: () => void;
}

export function LiriPresenceSlot({ runtime, onRetry }: LiriPresenceSlotProps) {
  const enabled = useAvatarPreferencesStore((s) => s.enabled);
  if (!enabled) return null;
  return <EnabledLiriPresenceSlot runtime={runtime} onRetry={onRetry} />;
}

function EnabledLiriPresenceSlot({ runtime, onRetry }: LiriPresenceSlotProps) {
  const collapsed = useAvatarPreferencesStore((s) => s.collapsed);
  const skin = useAvatarPreferencesStore((s) => s.skin);
  const setCollapsed = useAvatarPreferencesStore((s) => s.setCollapsed);
  const setEnabled = useAvatarPreferencesStore((s) => s.setEnabled);
  const { state, signal } = useAvatarSignal(undefined, runtime);

  return (
    <div className="pointer-events-none absolute bottom-16 right-4 z-20 max-sm:bottom-14 max-sm:right-2">
      <div className="pointer-events-auto">
        <AvatarSkinRenderer
          skinId={skin}
          state={state}
          visionFocused={signal.visionFocused}
          amplitude={signal.speechAmplitude}
          errorCode={signal.error ?? undefined}
          collapsed={collapsed}
          onClose={() => setEnabled(false)}
          onToggleCollapse={() => setCollapsed(!collapsed)}
          onRetry={onRetry}
        />
      </div>
    </div>
  );
}
