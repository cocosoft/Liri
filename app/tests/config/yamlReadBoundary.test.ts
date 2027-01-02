/**
 * CFG-4：YAML 解析面边界守卫（新增 YAML 解析面必须显式登记 owner/reason）。
 *
 * 口径：运行时配置覆盖层（profile/bundle/home patch）由 infra/config-layers 只读解析；
 * AI 模型/能力 YAML、知识库文档/frontmatter/schema YAML 属于各自 domain 的配置/数据，
 * 由对应 owner 显式登记。业务模块不得自行引入 js-yaml 绕过统一配置入口。
 *
 * 新增合法 YAML 解析面时：在本表登记 owner + reason，再改测试期望（棘轮只减不增的登记式）。
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../../..');

interface YamlReader {
  file: string;
  owner: string;
  reason: string;
}

/** YAML 解析面登记表（唯一事实源：新增 js-yaml 使用者必须在此登记） */
const YAML_READERS: readonly YamlReader[] = [
  {
    file: 'app/src/ai/config/ConfigLoader.ts',
    owner: 'ai/config',
    reason: 'AI 模型/供应商 YAML 配置解析（domain 配置，不覆盖运行时 config）',
  },
  {
    file: 'app/src/ai/config/defaultModels.ts',
    owner: 'ai/config',
    reason: '默认模型目录 YAML 解析',
  },
  {
    file: 'app/src/ai/services/CapabilityService.ts',
    owner: 'ai/capabilities',
    reason: '能力注册表 YAML 解析',
  },
  {
    file: 'app/src/ai/services/capabilityYamlSync.ts',
    owner: 'ai/capabilities',
    reason: '能力 YAML 与 DB 同步解析',
  },
  {
    file: 'packages/infra/src/config/layers/BundleManager.ts',
    owner: 'infra/config-layers',
    reason: 'CLI 只读层叠解析：bundle YAML',
  },
  {
    file: 'packages/infra/src/config/layers/ConfigLayersService.ts',
    owner: 'infra/config-layers',
    reason: 'CLI 只读层叠解析：home patch YAML',
  },
  {
    file: 'packages/infra/src/config/layers/ProfileManager.ts',
    owner: 'infra/config-layers',
    reason: 'CLI 只读层叠解析：profile YAML',
  },
  {
    file: 'packages/infra/src/config/loader/ConfigLoader.ts',
    owner: 'infra/config',
    reason: 'UnifiedConfigManager 编排用 ConfigLoader（legacy 多源加载）',
  },
  {
    file: 'packages/knowledge/src/knowledge/domain/DomainManager.ts',
    owner: 'knowledge',
    reason: '知识域配置 YAML（domain 数据）',
  },
  {
    file: 'packages/knowledge/src/knowledge/frontmatter.ts',
    owner: 'knowledge',
    reason: '知识文档 frontmatter YAML',
  },
  {
    file: 'packages/knowledge/src/knowledge/KnowledgeBaseWriter.ts',
    owner: 'knowledge',
    reason: '知识库文档 YAML 读取/回写',
  },
  {
    file: 'packages/knowledge/src/knowledge/lint/wikiSchemaRule.ts',
    owner: 'knowledge',
    reason: '知识库 lint Schema YAML',
  },
  {
    file: 'packages/knowledge/src/knowledge/schema/SchemaLoader.ts',
    owner: 'knowledge',
    reason: '知识库 Schema YAML',
  },
];

function walkTs(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === 'node_modules' ||
          entry.name === 'dist' ||
          entry.name === 'tests' ||
          entry.name === '__tests__'
        ) {
          continue;
        }
        stack.push(abs);
      } else if (
        (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
        !entry.name.endsWith('.d.ts') &&
        !entry.name.endsWith('.test.ts') &&
        !entry.name.endsWith('.spec.ts')
      ) {
        out.push(abs);
      }
    }
  }
  return out;
}

const productionFiles = [
  join(repoRoot, 'app/src'),
  ...readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(repoRoot, 'packages', entry.name, 'src'))
    .filter((dir) => existsSync(dir)),
].flatMap(walkTs);

function rel(file: string): string {
  return relative(repoRoot, file).replace(/\\/g, '/');
}

const JS_YAML_IMPORT =
  /(?:from\s+['"]js-yaml['"]|require\(\s*['"]js-yaml['"]\s*\)|import\(\s*['"]js-yaml['"]\s*\))/;

describe('YAML 解析面边界（js-yaml 使用者登记）', () => {
  test('登记表 owner/reason 非空且文件唯一存在', () => {
    const seen = new Set<string>();
    for (const reader of YAML_READERS) {
      expect(reader.file.trim().length).toBeGreaterThan(0);
      expect(reader.owner.trim().length).toBeGreaterThan(0);
      expect(reader.reason.trim().length).toBeGreaterThan(0);
      expect(seen.has(reader.file)).toBe(false);
      seen.add(reader.file);
      expect(existsSync(join(repoRoot, reader.file))).toBe(true);
    }
  });

  test('生产代码中的 js-yaml 使用者必须全部在登记表内（新增未登记 ⇒ 失败）', () => {
    const actual = productionFiles
      .filter((file) => JS_YAML_IMPORT.test(readFileSync(file, 'utf-8')))
      .map(rel)
      .sort();
    const registered = YAML_READERS.map((reader) => reader.file).sort();
    expect(actual).toEqual(registered);
  });

  test('业务模块（ai/knowledge 之外）不得新增 YAML 解析：登记 owner 限制在允许域', () => {
    const allowedOwners = new Set([
      'ai/config',
      'ai/capabilities',
      'infra/config',
      'infra/config-layers',
      'knowledge',
    ]);
    for (const reader of YAML_READERS) {
      expect(allowedOwners.has(reader.owner)).toBe(true);
    }
  });
});
