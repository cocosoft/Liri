/**
 * 文档漂移门禁 CLI。
 *
 * 子命令：
 *   links | commands | api | tauri | config | env-registry | tools | readme-tree | rules | all | baseline
 *
 * 基线更新（仅 links/commands）：
 *   bun run scripts/doc-drift/check.ts links --update --reason "原因"
 *   bun run scripts/doc-drift/check.ts commands --update --reason "原因"
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectBrokenLinks,
  collectInvalidCommands,
  diffBaseline,
  loadBaseline,
  parseReasonArg,
  REPO_ROOT,
  writeBaseline,
} from './core';
import {
  checkGeneratedArtifacts,
  parseTauriCommands,
  renderTauriCommands,
  TAURI_FILE,
} from './generate';
import { buildEnvNamingRegistryMarkdown } from '../gen-env-naming-registry';

const API_SPEC = '.trae/docs/api-spec.md';
const CONFIG_DOC = 'app/docs/配置与安全/configuration.md';
const ENV_NAMING_REGISTRY_DOC = '.trae/architecture/env-naming-registry.md';
const TOOLS_DOC = 'app/docs/TOOLS.md';
const TOOLS_INDEX = 'app/docs/工具参考/index.md';
const ENDPOINT_GENERATED_REF = 'generated/endpoint-inventory.md';
const TAURI_GENERATED_REF = 'generated/tauri-commands.md';

const TOOL_HEADING_ALIASES: Record<string, string> = {
  FileEditTool: 'file_edit',
  GlobTool: 'glob',
  Agent: 'agent',
  Skill: 'skill',
  SleepTool: 'sleep',
  MonitorTool: 'monitor',
  ComputerUseTool: 'computer_use',
};

function printList(title: string, items: string[]): void {
  if (items.length === 0) return;
  console.error(`❌ ${title}`);
  for (const item of items.slice(0, 50)) console.error(`   - ${item}`);
  if (items.length > 50) {
    console.error(`   ... 其余 ${items.length - 50} 条省略`);
  }
}

function runLinks(root: string, argv: string[]): number {
  const violations = collectBrokenLinks(root);
  const baseline = loadBaseline(root);
  if (argv.includes('--update')) {
    const reason = parseReasonArg(argv);
    if (!reason) {
      console.error('❌ --update 必须提供 --reason "<理由>"');
      return 2;
    }
    baseline.links = violations;
    writeBaseline(root, baseline);
    console.log(
      `✓ 已更新 doc-links 基线：${violations.length} 条（理由：${reason}）`
    );
    return 0;
  }
  const { fresh, resolved } = diffBaseline(
    violations,
    baseline.links,
    (v) => `${v.file}\u0000${v.target}`
  );
  if (fresh.length > 0) {
    printList(
      `doc-links 新增断链（${fresh.length} 条）`,
      fresh.map((v) => `${v.file} -> ${v.target}`)
    );
    return 1;
  }
  console.log(
    `✅ 文档本地链接检查通过（当前 ${violations.length} 条，基线 ${baseline.links.length} 条${resolved.length ? `，已修复 ${resolved.length} 条可下调基线` : ''}）`
  );
  return 0;
}

function runCommands(root: string, argv: string[]): number {
  const violations = collectInvalidCommands(root);
  const baseline = loadBaseline(root);
  if (argv.includes('--update')) {
    const reason = parseReasonArg(argv);
    if (!reason) {
      console.error('❌ --update 必须提供 --reason "<理由>"');
      return 2;
    }
    baseline.commands = violations;
    writeBaseline(root, baseline);
    console.log(
      `✓ 已更新 doc-commands 基线：${violations.length} 条（理由：${reason}）`
    );
    return 0;
  }
  const { fresh, resolved } = diffBaseline(
    violations,
    baseline.commands,
    (v) => `${v.file}\u0000${v.command}`
  );
  if (fresh.length > 0) {
    printList(
      `doc-commands 新增无效命令引用（${fresh.length} 条）`,
      fresh.map((v) => `${v.file}: ${v.command}`)
    );
    return 1;
  }
  console.log(
    `✅ 文档命令引用检查通过（当前 ${violations.length} 条，基线 ${baseline.commands.length} 条${resolved.length ? `，已修复 ${resolved.length} 条可下调基线` : ''}）`
  );
  return 0;
}

export async function runApi(root: string): Promise<number> {
  const errors: string[] = [];
  const specPath = join(root, API_SPEC);
  if (!existsSync(specPath)) {
    errors.push(`缺少 ${API_SPEC}`);
  } else {
    const spec = readFileSync(specPath, 'utf8');
    if (!spec.includes(ENDPOINT_GENERATED_REF)) {
      errors.push(`${API_SPEC} 未引用生成物 ${ENDPOINT_GENERATED_REF}`);
    }
    if (/##\s*§3\.35\s+前端已调用|##\s*§3\.36\s+后端已注册/.test(spec)) {
      errors.push(`${API_SPEC} 仍保留已退役的全量手写端点附录`);
    }
  }
  const generatedDiffs = (await checkGeneratedArtifacts(root)).filter((d) =>
    d.includes('endpoint-inventory.md')
  );
  errors.push(...generatedDiffs);
  if (errors.length > 0) {
    printList('doc-api 校验失败', errors);
    return 1;
  }
  console.log('✅ 端点清单生成物与 api-spec 引用一致');
  return 0;
}

function runTauri(root: string): number {
  const errors: string[] = [];
  const libPath = join(root, 'client/src-tauri/src/lib.rs');
  const specPath = join(root, API_SPEC);
  if (!existsSync(libPath)) {
    errors.push(`缺少 client/src-tauri/src/lib.rs`);
  }
  if (!existsSync(specPath)) {
    errors.push(`缺少 ${API_SPEC}`);
  }
  if (errors.length === 0) {
    const commands = parseTauriCommands(readFileSync(libPath, 'utf8'));
    const spec = readFileSync(specPath, 'utf8');
    if (!spec.includes(TAURI_GENERATED_REF)) {
      errors.push(`${API_SPEC} 未引用生成物 ${TAURI_GENERATED_REF}`);
    }
    const missing = commands.filter((c) => !spec.includes(`\`${c}\``));
    if (missing.length > 0) {
      errors.push(
        `api-spec 缺少已注册 Tauri 命令：${missing.map((c) => `\`${c}\``).join(', ')}`
      );
    }
    const genPath = join(root, TAURI_FILE);
    if (!existsSync(genPath)) {
      errors.push(`缺少生成物 ${TAURI_FILE}（运行 docs:gen）`);
    } else if (
      readFileSync(genPath, 'utf8') !== renderTauriCommands(commands)
    ) {
      errors.push(`${TAURI_FILE} 与 lib.rs 不一致（运行 docs:gen）`);
    }
  }
  if (errors.length > 0) {
    printList('doc-tauri 校验失败', errors);
    return 1;
  }
  console.log('✅ Tauri 命令清单与 api-spec 一致');
  return 0;
}

export function runConfig(root: string): number {
  const errors: string[] = [];
  const docPath = join(root, CONFIG_DOC);
  const envPath = join(root, 'app/.env.example');
  const govPath = join(root, 'app/config/governance.json');
  if (!existsSync(docPath)) {
    errors.push(`缺少 ${CONFIG_DOC}`);
  } else {
    const doc = readFileSync(docPath, 'utf8');
    if (!existsSync(envPath)) {
      errors.push(`缺少 app/.env.example`);
    } else {
      const env = readFileSync(envPath, 'utf8');
      const keys = [...doc.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map(
        (m) => m[1]!
      );
      for (const key of keys) {
        if (key.includes('{') || key.includes('*')) continue;
        if (!env.includes(key)) {
          errors.push(`${CONFIG_DOC} 中环境变量 \`${key}\` 不在 .env.example`);
        }
      }
    }
    if (!existsSync(govPath)) {
      errors.push(`缺少 app/config/governance.json`);
    } else {
      const block = doc.match(/```json\n([\s\S]*?)```/);
      if (!block) {
        errors.push(`${CONFIG_DOC} 缺少 governance.json 示例块`);
      } else {
        try {
          const documented = JSON.parse(block[1]!);
          const actual = JSON.parse(readFileSync(govPath, 'utf8'));
          if (JSON.stringify(documented) !== JSON.stringify(actual)) {
            errors.push(
              `${CONFIG_DOC} 的 governance.json 示例块与 app/config/governance.json 不一致`
            );
          }
        } catch (err) {
          errors.push(`${CONFIG_DOC} 的 JSON 示例无法解析: ${String(err)}`);
        }
      }
    }
  }
  if (errors.length > 0) {
    printList('doc-config 校验失败', errors);
    return 1;
  }
  console.log('✅ 配置文档环境变量/治理示例与事实源一致');
  return 0;
}

/**
 * CFG-5：env 命名登记表（生成物）必须与 RUNTIME_CONFIG_DEFINITIONS 完全一致。
 * 覆盖默认值 / envVar / owner / secret / legacy 列（不只看汇总数字）。
 */
export function runEnvNamingRegistry(root: string): number {
  const abs = join(root, ENV_NAMING_REGISTRY_DOC);
  if (!existsSync(abs)) {
    console.error(`❌ 缺少 ${ENV_NAMING_REGISTRY_DOC}`);
    return 1;
  }
  const expected = buildEnvNamingRegistryMarkdown();
  if (readFileSync(abs, 'utf8') !== expected) {
    console.error(
      `❌ ${ENV_NAMING_REGISTRY_DOC} 与 RUNTIME_CONFIG_DEFINITIONS 不一致（运行 bun run scripts/gen-env-naming-registry.ts）`
    );
    return 1;
  }
  console.log(
    '✅ env 命名登记表与 RUNTIME_CONFIG_DEFINITIONS 一致（envVar/owner/默认值/secret/legacy）'
  );
  return 0;
}

interface ToolCoverage {
  names: Set<string>;
  documented: Set<string>;
  undocumented: string[];
}

function collectToolCoverage(root: string): ToolCoverage {
  const namesPath = join(
    root,
    'packages/infra/src/constants/toolNames.generated.ts'
  );
  const docsPath = join(root, TOOLS_DOC);
  const namesText = existsSync(namesPath)
    ? readFileSync(namesPath, 'utf8')
    : '';
  const names = new Set(
    [...namesText.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]!)
  );
  const docs = existsSync(docsPath) ? readFileSync(docsPath, 'utf8') : '';
  const headings = [
    ...docs.matchAll(/^###\s+([A-Za-z_][A-Za-z0-9_-]*)\b/gm),
  ].map((m) => m[1]!);
  const documented = new Set<string>();
  for (const heading of headings) {
    const mapped = TOOL_HEADING_ALIASES[heading] ?? heading;
    if (names.has(heading) || names.has(mapped)) documented.add(mapped);
  }
  const undocumented = [...names].filter((n) => !documented.has(n)).sort();
  return { names, documented, undocumented };
}

export function runTools(root: string): number {
  const errors: string[] = [];
  const namesPath = join(
    root,
    'packages/infra/src/constants/toolNames.generated.ts'
  );
  const docsPath = join(root, TOOLS_DOC);
  if (!existsSync(namesPath)) {
    errors.push('缺少 packages/infra/src/constants/toolNames.generated.ts');
  }
  if (!existsSync(docsPath)) {
    errors.push(`缺少 ${TOOLS_DOC}`);
  }
  if (errors.length === 0) {
    const { names, documented, undocumented } = collectToolCoverage(root);
    const docs = readFileSync(docsPath, 'utf8');
    const headings = [
      ...docs.matchAll(/^###\s+([A-Za-z_][A-Za-z0-9_-]*)\b/gm),
    ].map((m) => m[1]!);
    for (const heading of headings) {
      const mapped = TOOL_HEADING_ALIASES[heading] ?? heading;
      if (!names.has(heading) && !names.has(mapped)) {
        errors.push(
          `${TOOLS_DOC} 标题中的工具 \`${heading}\` 不在工具注册表（toolNames.generated.ts）`
        );
      }
    }
    for (const [alias, target] of Object.entries(TOOL_HEADING_ALIASES)) {
      if (docs.includes(`### ${alias}`) && !names.has(target)) {
        errors.push(`工具别名 ${alias} -> ${target} 指向不存在的工具`);
      }
    }
    if (/本文档详细介绍\s*Liri\s*中所有可用的工具|所有可用工具/.test(docs)) {
      errors.push(
        `${TOOLS_DOC} 仍宣称“所有可用工具”，请改为“常用工具”并引用工具全集`
      );
    }
    for (const v of collectBrokenLinks(root)) {
      if (v.file === TOOLS_DOC || v.file.startsWith('app/docs/工具参考/')) {
        errors.push(`${v.file} 断链 -> ${v.target}`);
      }
    }
    for (const rel of [TOOLS_DOC, TOOLS_INDEX]) {
      if (!existsSync(join(root, rel))) {
        errors.push(`缺少 ${rel}`);
      }
    }
    const baseline = loadBaseline(root);
    const fresh = undocumented.filter(
      (n) => !baseline.toolsUndocumented.includes(n)
    );
    if (fresh.length > 0) {
      errors.push(
        `新增工具未在 ${TOOLS_DOC} 编写标题（覆盖度棘轮）：${fresh.map((n) => `\`${n}\``).join(', ')}`
      );
    }
    console.log(
      `ℹ️ 工具文档覆盖：${documented.size}/${names.size} 个工具在 ${TOOLS_DOC} 有标题（未文档化 ${undocumented.length} 个，基线 ${baseline.toolsUndocumented.length} 个；新增工具须先写文档）`
    );
  }
  if (errors.length > 0) {
    printList('doc-tools 校验失败', errors);
    return 1;
  }
  console.log('✅ 工具文档引用的工具名/链接有效，覆盖度棘轮维持');
  return 0;
}

export function runReadmeTree(root: string): number {
  const errors: string[] = [];
  const appSrcDir = join(root, 'app/src');
  const actualSrcDirs = existsSync(appSrcDir)
    ? readdirSync(appSrcDir, { withFileTypes: true }).filter((e) =>
        e.isDirectory()
      ).length
    : -1;
  const trees: Record<string, Set<string>> = {};
  for (const rel of ['README.md', 'README.zh-CN.md']) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      errors.push(`缺少 ${rel}`);
      continue;
    }
    const text = readFileSync(abs, 'utf8');
    const blockMatch = text
      .match(/```[\s\S]*?```/g)
      ?.find((b) => b.includes('├──') || b.includes('└──'));
    if (!blockMatch) {
      errors.push(`${rel} 未找到项目结构树代码块`);
      continue;
    }
    const topDirs = new Set(
      [...blockMatch.matchAll(/^[├└]──\s+([^/\s]+)\//gm)].map((m) => m[1]!)
    );
    trees[rel] = topDirs;
    for (const dir of topDirs) {
      if (!existsSync(join(root, dir))) {
        errors.push(`${rel} 结构树列出的顶层目录不存在: ${dir}/`);
      }
    }
    const countMatch = text.match(
      /(\d+)\s+top-level directories|(\d+)\s+个顶层目录/
    );
    if (!countMatch) {
      errors.push(`${rel} 未找到 app/src 顶层目录数量声明`);
    } else {
      const claimed = Number(countMatch[1] ?? countMatch[2]);
      if (claimed !== actualSrcDirs) {
        errors.push(
          `${rel} 声明 app/src 顶层目录数 ${claimed} ≠ 实际 ${actualSrcDirs}`
        );
      }
    }
  }
  const en = trees['README.md'];
  const zh = trees['README.zh-CN.md'];
  if (en && zh) {
    const onlyEn = [...en].filter((d) => !zh.has(d));
    const onlyZh = [...zh].filter((d) => !en.has(d));
    if (onlyEn.length || onlyZh.length) {
      errors.push(
        `README 中英结构树顶层目录不一致（仅en: ${onlyEn.join(',')}；仅zh: ${onlyZh.join(',')}）`
      );
    }
  }
  if (errors.length > 0) {
    printList('readme-tree 校验失败', errors);
    return 1;
  }
  console.log('✅ README 中英结构树与目录/数量一致');
  return 0;
}

async function runAll(root: string): Promise<number> {
  const results: Array<[string, number]> = [
    ['links', runLinks(root, [])],
    ['commands', runCommands(root, [])],
    ['api', await runApi(root)],
    ['tauri', runTauri(root)],
    ['config', runConfig(root)],
    ['env-registry', runEnvNamingRegistry(root)],
    ['tools', runTools(root)],
    ['readme-tree', runReadmeTree(root)],
    ['rules', runRuleRefs(root)],
  ];
  const failed = results.filter(([, code]) => code !== 0);
  if (failed.length > 0) {
    console.error(
      `❌ doc-drift 门禁失败: ${failed.map(([name]) => name).join(', ')}`
    );
    return 1;
  }
  console.log('✅ doc-drift 全部检查通过');
  return 0;
}

/**
 * AGENTS / 规则索引引用守卫（DG10 · #2966）：
 * - AGENTS.md 引用的 `.trae/rules/*.md` 必须存在且被 Git 跟踪；
 * - AGENTS.md 声明的规则文件总数必须与 `.trae/rules/*.md` 实际数量一致。
 *
 * fail-closed：git 不可用/不在仓库内 ⇒ 直接失败，不静默通过。
 */
function runRuleRefs(root: string): number {
  const agentsPath = join(root, 'AGENTS.md');
  if (!existsSync(agentsPath)) {
    console.error('❌ 缺少 AGENTS.md，无法校验规则引用');
    return 1;
  }
  let tracked: Set<string>;
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    tracked = new Set(out.split(/\r?\n/).filter((line) => line.length > 0));
  } catch {
    console.error('❌ 无法执行 git ls-files（规则引用门禁 fail-closed）');
    return 1;
  }
  const agents = readFileSync(agentsPath, 'utf-8');
  const rulesDir = join(root, '.trae', 'rules');
  const actualRuleFiles = existsSync(rulesDir)
    ? readdirSync(rulesDir).filter((name) => name.endsWith('.md'))
    : [];
  const errors: string[] = [];
  const references = [
    ...new Set(
      [...agents.matchAll(/\.trae\/rules\/([A-Za-z0-9._-]+\.md)/g)].map(
        (match) => match[1]!
      )
    ),
  ];
  for (const name of references) {
    const rel = `.trae/rules/${name}`;
    if (!existsSync(join(root, rel))) {
      errors.push(`${rel} 被 AGENTS.md 引用但文件不存在`);
    } else if (!tracked.has(rel)) {
      errors.push(`${rel} 被 AGENTS.md 引用但未被 Git 跟踪`);
    }
  }
  const declared = agents.match(/规则文件总数\*\*[：:]\s*(\d+)\s*个/);
  if (!declared) {
    errors.push('AGENTS.md 缺少「规则文件总数**：N 个」声明');
  } else if (Number(declared[1]) !== actualRuleFiles.length) {
    errors.push(
      `AGENTS.md 声明规则文件总数 ${declared[1]} 个，实际 .trae/rules/*.md 为 ${actualRuleFiles.length} 个`
    );
  }
  if (errors.length > 0) {
    printList(`doc-rules 校验失败（${errors.length} 条）`, errors);
    return 1;
  }
  console.log(
    `✅ AGENTS 规则引用检查通过（引用 ${references.length} 个规则文件，实际 ${actualRuleFiles.length} 个，全部存在且被 Git 跟踪）`
  );
  return 0;
}

function runBaseline(root: string, argv: string[]): number {
  const reason = parseReasonArg(argv);
  if (!reason) {
    console.error('❌ baseline 更新必须提供 --reason "<理由>"');
    return 2;
  }
  const baseline = loadBaseline(root);
  baseline.links = collectBrokenLinks(root);
  baseline.commands = collectInvalidCommands(root);
  baseline.toolsUndocumented = collectToolCoverage(root).undocumented;
  writeBaseline(root, baseline);
  console.log(
    `✓ 已重生成 doc-drift 基线（links ${baseline.links.length} / commands ${baseline.commands.length} / toolsUndocumented ${baseline.toolsUndocumented.length}，理由：${reason}）`
  );
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0] ?? 'all';
  const rest = argv.slice(1);
  switch (cmd) {
    case 'links':
      return runLinks(REPO_ROOT, rest);
    case 'commands':
      return runCommands(REPO_ROOT, rest);
    case 'api':
      return runApi(REPO_ROOT);
    case 'tauri':
      return runTauri(REPO_ROOT);
    case 'config':
      return runConfig(REPO_ROOT);
    case 'env-registry':
      return runEnvNamingRegistry(REPO_ROOT);
    case 'tools':
      return runTools(REPO_ROOT);
    case 'readme-tree':
      return runReadmeTree(REPO_ROOT);
    case 'rules':
      return runRuleRefs(REPO_ROOT);
    case 'baseline':
      return runBaseline(REPO_ROOT, rest);
    case 'all':
      return runAll(REPO_ROOT);
    default:
      console.error(`❌ 未知子命令：${cmd}`);
      return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ doc-drift 检查异常: ${String(err)}`);
      process.exit(1);
    });
}
