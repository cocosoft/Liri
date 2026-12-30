/**
 * LiriPresenceSlot — ChatArea 右下角浮动挂载点
 *
 * 默认关闭：禁用时不渲染展示层、不调用 useAvatarSignal（无运行态订阅/轮询）。
 * 关闭/折叠状态持久化到本机偏好，不改语音/TTS 实际功能。
 */
import { useAvatarPreferencesStore } from "../../stores/avatarPreferencesStore";
import { useAvatarSignal } from "../../avatar/useAvatarSignal";
import { LiriPresenceAvatar } from "./LiriPresenceAvatar";

export function LiriPresenceSlot() {
  const enabled = useAvatarPreferencesStore((s) => s.enabled);
  if (!enabled) return null;
  return <EnabledLiriPresenceSlot />;
}

function EnabledLiriPresenceSlot() {
  const collapsed = useAvatarPreferencesStore((s) => s.collapsed);
  const setCollapsed = useAvatarPreferencesStore((s) => s.setCollapsed);
  const setEnabled = useAvatarPreferencesStore((s) => s.setEnabled);
  const { state, signal } = useAvatarSignal();

  return (
    <div className="pointer-events-none absolute bottom-16 right-4 z-20 max-sm:bottom-14 max-sm:right-2">
      <div className="pointer-events-auto">
        <LiriPresenceAvatar
          state={state}
          visionFocused={signal.visionFocused}
          amplitude={signal.speechAmplitude}
          collapsed={collapsed}
          onClose={() => setEnabled(false)}
          onToggleCollapse={() => setCollapsed(!collapsed)}
        />
      </div>
    </div>
  );
}
