export const BUILTIN_SKILL_SOURCES = [
  "clawhub",
  "github",
  "hermes",
  "gitee",
  "skillhub",
] as const;

const BUILTIN_SET = new Set<string>(BUILTIN_SKILL_SOURCES);

export function isBuiltinSkillSource(source: string): boolean {
  return BUILTIN_SET.has(source);
}

export function partitionSkillSources(sources: string[]): {
  builtin: string[];
  custom: string[];
} {
  const builtin: string[] = [];
  const custom: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    if (seen.has(source)) continue;
    seen.add(source);
    if (isBuiltinSkillSource(source)) builtin.push(source);
    else custom.push(source);
  }
  return { builtin, custom };
}
