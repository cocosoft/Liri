/**
 * 技能运维端口实现（2026-12-27，P1-2 切片 3）
 *
 * 从 `domainSnapshotOps.ts` 拆出以守住 R04-001（2000 行上限），同时把
 * `infrastructure -> skills` 的动态导入统一收敛到 service 层端口实现。
 * 动态导入 `@modules/skills` 属既有 sanctioned `runtime -> skills` 缝。
 */

import type { SkillsOpsPort } from '@openliri/service/runtime/api/skillsOpsPorts';

export function createSkillsOpsPort(): SkillsOpsPort {
  return {
    reloadUserSkills: async () => {
      // 2026-09-30（D-126，`R00-003` P6-b/G6-a）：实现自 `constants` 迁入 `skills`（app）
      const { reloadUserSkills } =
        await import('@modules/skills/BuiltinSkillBootstrap');
      await reloadUserSkills();
    },
    refreshSkillInjection: async () => {
      const { skillInjectionService } = await import('@modules/skills');
      await skillInjectionService.refreshAll();
    },
    getSkillUsageStats: async () => {
      const { skillUsageTracker, summarizeSkillUsage } =
        await import('@modules/skills');
      const stats = await skillUsageTracker.getAll();
      return stats.map(summarizeSkillUsage);
    },
    analyzeSkillSessionQuality: async (sessionId, events) => {
      const { analyzeSkillSessionQuality } = await import('@modules/skills');
      return analyzeSkillSessionQuality(sessionId, events as never);
    },
    loadExecutableSkillPacks: async () => {
      const { loadExecutableSkillPacks } = await import('@modules/skills');
      return loadExecutableSkillPacks();
    },
    getRegistrySkills: async (includeDisabled) => {
      const { skillRegistry } = await import('@modules/skills');
      return skillRegistry.getAll({ includeDisabled }).map((skill) => ({
        name: skill.name,
        description: skill.description || '',
        version: skill.version || '1.0.0',
        ...(skill.source !== undefined ? { source: String(skill.source) } : {}),
      }));
    },
    getBuiltinSkillPromptContent: async (skillId) => {
      const { skillRegistry } = await import('@modules/skills');
      const bundled = skillRegistry.get(skillId);
      if (bundled?.impl?.kind !== 'prompt') return null;
      const prompts = await bundled.impl.getPromptForCommand('', {});
      return {
        content: prompts.map((p) => p.text).join('\n'),
        name: bundled.name,
        description: bundled.description || '',
        version: bundled.version || '1.0.0',
      };
    },
  };
}
/** 取得 ClawHub 适配器（从 DomainSnapshotOps 迁入，保持原判定/回退顺序） */
export async function resolveClawHubSkillAdapter() {
  const { ClawHubAdapter } =
    await import('@modules/skills/loaders/adapter/clawhub/ClawHubAdapter');

  try {
    const { thirdPartyAdapterRegistry } =
      await import('@modules/skills/loaders/adapter/ThirdPartyAdapterRegistry');
    const registered = thirdPartyAdapterRegistry.get('clawhub');
    if (registered instanceof ClawHubAdapter) {
      await registered.initialize();
      return registered;
    }
  } catch {
    /* @ignore-catch — 注册表不可用时回退到 getInstance()，与原实现一致 */
  }

  const adapter = ClawHubAdapter.getInstance();
  await adapter.initialize();
  return adapter;
}

/** 技能 ID 校验（模块叶子懒加载） */
export async function validateSkillIdViaModules(
  id: string
): Promise<string | null> {
  const { validateSkillId } =
    await import('@modules/skills/loaders/adapter/safeSkillId');
  return validateSkillId(id);
}

/** 技能 ID 归一化（模块叶子懒加载） */
export async function sanitizeSkillIdViaModules(name: string): Promise<string> {
  const { sanitizeSkillId } =
    await import('@modules/skills/loaders/adapter/safeSkillId');
  return sanitizeSkillId(name);
}

/** 技能 SKILL.md 权限是否需要审批 */
export async function skillMdRequiresApprovalViaModules(
  skillMdText: string
): Promise<boolean> {
  const { parseSkillPermissions, hasSensitivePermission } =
    await import('@modules/skills/loaders/adapter/SkillPermission');
  return hasSensitivePermission(parseSkillPermissions(skillMdText));
}

/** 解析技能 frontmatter */
export async function parseSkillFrontmatterViaModules(
  content: string
): Promise<{
  frontmatter?: { description?: string | undefined } | undefined;
}> {
  const { parseSkillFrontmatter } =
    await import('@modules/skills/utils/skillParser');
  return parseSkillFrontmatter(content);
}
