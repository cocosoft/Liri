// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
export { EnhancedCompanionSystem } from './enhanced';
export { InteractionManager, normalizeInteractionAction } from './interactions';
export type {
  InteractionAction,
  InteractionResult,
  InteractionEntry,
  InteractionHistory,
} from './interactions';
export { AttributeSystem, RARITY_FLOOR } from './attributes';
export type { AttributeDistribution } from './attributes';
// 2026-10-01（子批 B 收口）：**UI 面已迁出本模块** → `ui/buddy/`（ui 层）——
// 含 `CompanionSprite` · `useBuddyNotification` · `isBuddyTeaserWindow` · `isBuddyLive` · `findBuddyTriggerPositions`。
// ⇒ **不再从本桶转出**（app 桶转发 ui 会造出 `app -> ui` 倒挂）。实测本桶**零跨模块消费方**
// （全仓无 `from '@modules/buddy'`）⇒ 删除这些转出**无破坏面**；新落点经 `@modules/ui` 桶出口消费（见 ui/index.ts）。
export {
  getCompanion,
  getCompanionSnapshot,
  buildCompanionFromStored,
  roll,
  rollWithSeed,
  companionUserId,
} from './companion';
export type {
  BuddyCompanionSnapshot,
  StoredCompanionConfig,
} from './companion';
// 2026-11-25 契约收口 A：等级视图由累计经验派生（唯一真源 = buddy-growth.json）
export { resolveBuddyLevel, XP_PER_LEVEL_STEP } from './level';
export type { BuddyLevelView } from './level';
export { companionIntroText, getCompanionIntroAttachment } from './prompt';
export { renderSprite, renderFace, spriteFrameCount } from './sprites';
export {
  BUDDY_FLAGS,
  isBuddyEnabled,
  areBuddyNotificationsEnabled,
  areBuddyInteractionsEnabled,
  areBuddyStatsEnabled,
  isBuddyRarityEnabled,
  areBuddySpritesEnabled,
  isBuddyEnhancedEnabled,
  ifBuddyEnabled,
  ifNotificationsEnabled,
  ifInteractionsEnabled,
  getCompileFlagsJson,
  isBuddyFullyDisabled,
  hasAnyBuddyFeature,
  compileTimeAssert,
  validateBuddyDependencies,
} from './conditional';
export type { BuddyCompileFlags } from './conditional';
export {
  getNotificationManager,
  createHatchedNotification,
  createLevelUpNotification,
  createInteractionNotification,
  createAchievementNotification,
  createDailyCheckinNotification,
  createCelebrationNotification,
  createWarningNotification,
  createInfoNotification,
} from './notifications';
export type {
  NotificationType,
  NotificationPriority,
  BuddyNotification,
} from './notifications';
export {
  RARITIES,
  SPECIES,
  EYES,
  HATS,
  STAT_NAMES,
  RARITY_WEIGHTS,
  RARITY_STARS,
  RARITY_COLORS,
} from './types';
export type {
  Rarity,
  Species,
  Eye,
  Hat,
  StatName,
  CompanionBones,
  CompanionSoul,
  Companion,
  StoredCompanion,
} from './types';
// §5 向后兼容性保障 — 措施2：统一导出入口
// 旧模块的所有原始导出保持不变（上方 barrel export）。
// 2026-12-01（packages 独立化 P2）：删除 `export { createBuddyPlugin } from '@modules/plugins'`
// —— 全仓无消费者（工厂本体在 app 的 `plugins/bundled/BuddyPlugin.ts`，经 `@modules/plugins` 桶出口），
// 保留会让 buddy 包反向依赖 app/src。需要该工厂的调用方请直接从 `@modules/plugins` 取。

// ==================== 梦境集成（AutoDream × Buddy 联动） ====================
export {
  startDreamIntegration,
  stopDreamIntegration,
  initBuddyDreamIntegration,
  initBuddyTaskGrowthIntegration,
  initBuddyCronFeedbackIntegration,
  formatDreamMessage,
  formatGrowthDialogue,
  DreamGrowthTracker,
  DREAM_EVENT,
  recordUserSession,
  recordBuddyInteraction,
} from './dreamIntegration';
export type {
  DreamEvent,
  DreamEventType,
  DreamEventCallback,
} from '@openliri/infra/chronos';

// ==================== 记忆端口（P2-1，伙伴读记忆） ====================
export { setBuddyMemoryPort, getBuddyMemoryPort } from './memoryPort';
export type { BuddyMemoryDigest, BuddyMemoryPort } from './memoryPort';

// ==================== 孵化（2026-11-25：首条用户消息自动孵化） ====================
export { ensureCompanionHatched, buildHatchProfile } from './hatch';
export type { HatchProfile } from './hatch';

// ==================== 资料维护（类型 / 名字 / 性格可由用户选择） ====================
export {
  updateCompanionProfile,
  normalizeCompanionProfilePatch,
} from './profile';
export type {
  CompanionProfilePatch,
  CompanionProfileError,
  NormalizedCompanionProfile,
} from './profile';
