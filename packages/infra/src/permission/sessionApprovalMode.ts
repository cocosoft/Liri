// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话级审批模式的**单一判定**（2026-12-13：从 chat 的 `getSessionApprovalMode` 下沉）。
 *
 * 为什么下沉：聊天主链（app）与 HTTP / CoreAPI 直调入口（service）都要按同一口径判定
 * 「本地会话缺省 `auto-local`」。规则留在 app 层时，service 侧只能跨层 import（R00-001
 * 阻断）或复制一份（CS01 禁止）⇒ 下沉到 `infra/permission`，双方都合法依赖，规则只此一份。
 *
 * 口径（P2-B 2026-11-17 用户裁定，行为不变）：
 * - 显式 `metadata.approvalMode` 永远优先（含显式 `ask`）；
 * - 本地桌面会话（`type==='local'` 或 `metadata.sessionType==='local'`）缺省 `auto-local`；
 * - 渠道 / 无人值守会话保持 `ask`；
 * - 总闸 `FEATURE_SESSION_AUTO_LOCAL=false` ⇒ 全部回到 `ask`。
 */
import { feature } from '@openliri/kernel';

export type SessionApprovalMode = 'ask' | 'auto-local';

/** 解析会话级审批模式（纯判定；不读磁盘、不碰会话对象） */
export function resolveSessionApprovalMode(input: {
  /** `metadata.approvalMode`（显式声明优先；脏值忽略） */
  declared?: unknown;
  /** 会话实体 `type`（本地桌面会话 = `'local'`） */
  sessionType?: unknown;
  /** `metadata.sessionType`（兼容旧存储：实体无 `type` 时仍能识别本地会话） */
  metaSessionType?: unknown;
}): SessionApprovalMode {
  const { declared } = input;
  if (declared === 'auto-local' || declared === 'ask') return declared;
  const isLocal =
    input.sessionType === 'local' || input.metaSessionType === 'local';
  return isLocal && feature('SESSION_AUTO_LOCAL') ? 'auto-local' : 'ask';
}
