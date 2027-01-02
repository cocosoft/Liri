/**
 * 生成 / 校验「环境变量命名登记表」（CFG-5）。
 *
 * 唯一事实源：`RUNTIME_CONFIG_DEFINITIONS`（packages/infra/src/config/runtimeConfigDefinitions）。
 * 用法：
 *   bun run scripts/gen-env-naming-registry.ts           # 生成 .trae/architecture/env-naming-registry.md
 *   bun run scripts/gen-env-naming-registry.ts --check   # 校验文档与注册表一致（不一致 exit 1）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RUNTIME_CONFIG_DEFINITIONS } from '../packages/infra/src/config/runtimeConfigRegistry';

const ROOT = resolve(import.meta.dir, '..');
const DOC_REL = '.trae/architecture/env-naming-registry.md';
const LEGACY_ENV_RE = /^(Liri_|PYAPP_|PY_APP_)/;

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatDefault(
  def: (typeof RUNTIME_CONFIG_DEFINITIONS)[number]
): string {
  if (def.secret) return '—';
  return '`' + cell(JSON.stringify(def.defaultValue)) + '`';
}

export function buildEnvNamingRegistryMarkdown(): string {
  const defs = [...RUNTIME_CONFIG_DEFINITIONS].sort((a, b) =>
    a.key.localeCompare(b.key)
  );
  const legacyCount = defs.filter((d) => LEGACY_ENV_RE.test(d.envVar)).length;
  const secretCount = defs.filter((d) => d.secret).length;
  const typeCounts = new Map<string, number>();
  for (const def of defs) {
    typeCounts.set(def.type, (typeCounts.get(def.type) ?? 0) + 1);
  }
  const typeSummary = [...typeCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([type, count]) => `${type} ${count}`)
    .join(' / ');

  const lines: string[] = [
    '# 环境变量命名登记表（CFG-5）',
    '',
    '> **GENERATED FILE — DO NOT EDIT**',
    '> 生成器：`scripts/gen-env-naming-registry.ts`；事实源：`RUNTIME_CONFIG_DEFINITIONS`',
    '> （`packages/infra/src/config/runtimeConfigDefinitions/part1–part4.ts`）。',
    '> 重新生成：`bun run scripts/gen-env-naming-registry.ts` ｜ 校验：`bun run scripts/gen-env-naming-registry.ts --check`',
    '',
    '## 口径',
    '',
    '- **范围**：`runtimeConfigRegistry` 已登记的运行时配置 key（本表 + `PLATFORM_ENV_KEYS` 等结构性 env 面之外的全部 Liri 自有配置）。',
    '- **命名**：envVar 必须为标准大写 snake（`^[A-Z][A-Z0-9_]*$`）；注册表层遗留前缀（`Liri_*` / `PYAPP_*` / `PY_APP_*`）为 0（2027-01-02 CFG-5 改名/去重）。',
    '- **默认值**：`secret=true` 的 key 默认值列显示 `—`（不输出值）；其余列为注册表默认值。',
    '- **读取入口**：`getRuntimeConfig`（未登记 key / 非法值 fail-closed）；动态名走 `configManager.env(name)`，infra 低层 utils 走 `readUtilEnv`。',
    '- **不在本表**：平台/终端环境事实（`scripts/envAccessCore.ts#PLATFORM_ENV_KEYS`，36 个）、结构性 `process.env` allowlist（44 文件）、配置层 `LIRI_LAYERS_*` env layer（CLI 只读预览；原 `PYAPP_*` 命名空间已下线）、domain 数据文件（AI 能力 / 知识库 YAML 等）。',
    '',
    '## 汇总',
    '',
    '| 项 | 值 |',
    '|---|---|',
    `| key 总数 | ${defs.length} |`,
    `| envVar 总数 | ${new Set(defs.map((d) => d.envVar)).size} |`,
    `| secret key | ${secretCount} |`,
    `| 遗留前缀 envVar | ${legacyCount} |`,
    `| 类型分布 | ${typeSummary} |`,
    '',
    '## 登记表',
    '',
    '| 逻辑 key | envVar | owner | type | default | secret | legacy |',
    '|---|---|---|---|---|---|---|',
  ];

  for (const def of defs) {
    lines.push(
      `| \`${cell(def.key)}\` | \`${cell(def.envVar)}\` | ${cell(def.owner)} | ${def.type} | ${formatDefault(def)} | ${def.secret ? '是' : '否'} | ${LEGACY_ENV_RE.test(def.envVar) ? '是' : '否'} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function main(): number {
  const check = process.argv.includes('--check');
  const abs = join(ROOT, DOC_REL);
  const expected = buildEnvNamingRegistryMarkdown();
  if (check) {
    if (!existsSync(abs)) {
      console.error(
        `❌ 缺少 ${DOC_REL}（运行 bun run scripts/gen-env-naming-registry.ts）`
      );
      return 1;
    }
    if (readFileSync(abs, 'utf-8') !== expected) {
      console.error(
        `❌ ${DOC_REL} 与 RUNTIME_CONFIG_DEFINITIONS 不一致（运行 bun run scripts/gen-env-naming-registry.ts）`
      );
      return 1;
    }
    console.log(
      '✅ env naming registry doc matches RUNTIME_CONFIG_DEFINITIONS'
    );
    return 0;
  }
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, expected, 'utf-8');
  console.log(`✓ 已生成 ${DOC_REL}`);
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
