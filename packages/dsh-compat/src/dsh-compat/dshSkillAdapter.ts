/** 从 DSH bridge 拉取技能摘要与正文，映射为 Liri 可注册的技能条目。 */

import type { DshBridgeClient } from './bridgeClient';

export interface DshLiriSkill {
  name: string;
  description: string;
  content: string;
  provider: 'dsh';
  path?: string;
  whenToUse?: string;
}

export interface LoadDshSkillsResult {
  skills: DshLiriSkill[];
  warnings: string[];
}

export async function loadDshSkills(
  client: DshBridgeClient
): Promise<LoadDshSkillsResult> {
  const warnings: string[] = [];
  const snapshot = await client.snapshot();
  if (Array.isArray(snapshot.warnings)) {
    warnings.push(...snapshot.warnings);
  }
  const skills: DshLiriSkill[] = [];
  for (const summary of snapshot.skills) {
    try {
      const definition = await client.getSkill(summary.name);
      if (!definition) {
        warnings.push(`skill ${summary.name}: not loadable`);
        continue;
      }
      skills.push({
        name: definition.name,
        description: definition.description,
        content: definition.content,
        provider: 'dsh',
        ...(definition.path !== undefined ? { path: definition.path } : {}),
        ...(definition.whenToUse !== undefined
          ? { whenToUse: definition.whenToUse }
          : {}),
      });
    } catch (error) {
      warnings.push(
        `skill ${summary.name}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return { skills, warnings };
}
