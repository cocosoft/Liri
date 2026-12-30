/**
 * lint-tool-schema.ts — 工具 Schema **能力/风险声明棘轮**（D5，2026-10-11）
 *
 * 口径（用户裁定「采纳 · 渐进棘轮」；方案 §4.5.4 N2 + 修正 3）：
 * - **初期仅 WARN**：存量工具**未显式声明**能力 ⇒ 记 WARN（不阻断），避免一次改 81 个文件；
 * - **只对新增工具增量严格**：不在基线 `.trae/architecture/tool-capability-baseline.json` 内
 *   且**未显式声明**能力的工具 ⇒ **ERROR**（exit 1）。
 *
 * "显式声明"判据（工具类内，非继承）：
 * - **`extends BaseTool`**：工具名在 `TOOL_EFFECTS` 有条目即视为已声明 —— 该表以
 *   `Record<ToolName, ToolEffect>` 编译期穷举，**漏声明 / 拼错名 ⇒ `typecheck` 失败**（唯一真源）；
 *   另有类内 `getCapability(` / `capability:` / `sandboxLevel` 等声明也算（2026-10-20 用户裁定）。
 * - **`implements Tool`**：无基类派生 ⇒ 必须在类内显式声明 `idempotent` / `sideEffect` /
 *   `sandboxLevel` / `getCapability()`。
 *
 * 未显式声明时，运行时仍由 `BaseTool.getCapability()` 经 `deriveFromLegacyEffects()` **默认派生**
 * （零侵入：既有 `TOOL_EFFECTS` + `tags/isReadOnly/isDestructive`）。
 *
 * 用法：
 *   bun run lint:tool-schema                   # 校验（WARN + 棘轮 ERROR）
 *   bun run lint:tool-schema --update-baseline # 用当前状态刷新基线（仅在有意接受缺失时）
 *
 * 异常处理：任何 IO/解析异常均**捕获**并输出**双语**信息（禁裸异常栈）。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_NAME_CONSTANTS } from '../src/tools/toolNameConstants';
import { LEGACY_ALIAS_TOOL_NAMES } from '../src/tools/toolNameConstants';
import { TOOL_EFFECTS } from '../src/tools/toolEffects';

const HERE = dirname(fileURLToPath(import.meta.url)); // app/scripts
const APP_DIR = resolve(HERE, '..'); // app
const TOOLS_DIR = join(APP_DIR, 'src', 'tools');
/**
 * 扫描面（U-03 2026-10-19）：除 `src/tools/**` 外，knowledge 工具在 `src/knowledge/tools/**`
 * （`implements Tool` 的另一大簇，原扫描面完全覆盖不到）。
 *
 * 2026-12-08：knowledge 迁入 `packages/knowledge` ⇒ 扫描面同步指向包内 `src/knowledge/tools`，
 * 否则门禁会因"搬目录"静默少检（AR-3）。
 *
 * A–J 档（2026-11-23）：内置工具按域下沉到 `packages/tool-*` 后，扫描面必须同步扩展 ——
 * 否则门禁会因"搬目录"静默少检（实测工具类计数 26 → 22），与 AR-3 同源。
 */
const PACKAGES_DIR = join(APP_DIR, '..', 'packages');
const TOOL_PACKAGE_DIRS: string[] = existsSync(PACKAGES_DIR)
  ? readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('tool-'))
      .map((e) => join(PACKAGES_DIR, e.name, 'src'))
      .filter((dir) => existsSync(dir))
  : [];
const SCAN_DIRS = [
  TOOLS_DIR,
  join(PACKAGES_DIR, 'knowledge', 'src', 'knowledge', 'tools'),
  ...TOOL_PACKAGE_DIRS,
];

/**
 * 族工具目录（`families/`）扫描面。
 *
 * 迁包前族工具在 `app/src/tools/families`；A–J 档后分散到
 * `packages/tool-<domain>/src/tool-<domain>/families` ⇒ 仅扫 `TOOLS_DIR/families`（已不存在）会让
 * "族成员出参声明"门禁**恒空转**（输出 0 族 0 成员），与 AR-3 同源。
 * 故按扫描面递归发现所有名为 `families` 的目录。
 */
const FAMILY_DIRS: string[] = (() => {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      const p = join(dir, entry.name);
      if (entry.name === 'families') {
        if (!out.includes(p)) out.push(p);
      } else if (entry.name !== '__tests__' && !entry.name.startsWith('.')) {
        walk(p);
      }
    }
  };
  for (const dir of SCAN_DIRS) walk(dir);
  return out.sort();
})();
const BASELINE_PATH = resolve(
  APP_DIR,
  '..',
  '.trae',
  'architecture',
  'tool-capability-baseline.json'
);

/** 一个"未显式声明能力"的工具 */
export interface MissingCapabilityDecl {
  name: string;
  file: string;
}

/**
 * `extends BaseTool` 的"已声明"来源：`TOOL_EFFECTS` 的键（编译期穷举的内置工具效果表）。
 * 提到模块级常量，供门禁与测试共用同一口径。
 */
const DEFAULT_DECLARED_EFFECTS: ReadonlySet<string> = new Set(
  Object.keys(TOOL_EFFECTS)
);

/**
 * 2026-11-23：族合并后的 **alias-only 旧名**（`read_vfs` / `enter_worktree` …）。
 *
 * 它们不再独立注册，效果由族工具（`vfs` / `worktree` …）声明 ⇒ 不应计为"存量缺声明"。
 * `music_generate` 等真正的影子工具仍在检查面内（保留告警）。
 */
const LEGACY_ALIAS_NAMES: ReadonlySet<string> = new Set(
  LEGACY_ALIAS_TOOL_NAMES
);

/**
 * 已废弃且**未注册进工具注册表**的旧 memory 工具（全仓零构造点，见各文件 @deprecated 头注；
 * 真实入口是 `recall_memory` / MCP `memory_search`）。
 * 它们不在模型可见工具面，出参声明门禁显式跳过（不是静默放行：新工具不在本集合）。
 */
const UNREGISTERED_DEPRECATED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'memory_get',
  'memory_search',
  'unified_search',
]);

interface SourceFile {
  file: string;
  text: string;
}

/**
 * 判据（**纯函数**，供门禁自证/负向夹具复用）：扫描源码文本，返回"缺显式能力声明"的工具。
 *
 * - 统计**两类工具类**：`extends BaseTool` 与 `implements Tool`
 *   （U-03 2026-10-19：后者含 knowledge/voice/code_analysis/memory/适配器等 37 个类，
 *   原先**完全不在门禁视野**内 ⇒ 新增此类工具缺声明时无人拦截）；
 * - `extends BaseTool`：**工具名在 `TOOL_EFFECTS` 有条目即视为已声明**（2026-10-20 用户裁定：
 *   该表编译期穷举，是 `idempotent` / `sideEffect` 的唯一真源；再要求类内重复写 `getCapability()`
 *   只会制造 58 份副本）；此外类内声明 `getCapability(` / `capability:` /
 *   `idempotent` / `sideEffect` / `sandboxLevel`（`:` 与 `=` 两种写法）同样算已声明；
 * - `implements Tool`：无基类派生 ⇒ 只能靠类内显式声明（同上字段集合）。
 *
 * @param declaredEffects 视为"已由 `TOOL_EFFECTS` 声明"的工具名集合（缺省取真实表的键；
 *   测试可注入以固定夹具，不依赖真实表内容）。
 * @returns `missing`＝缺声明者；`total`＝识别到的工具类总数（两者口径一致）。
 */
export function findToolsMissingCapability(
  sources: ReadonlyArray<SourceFile>,
  declaredEffects: ReadonlySet<string> = DEFAULT_DECLARED_EFFECTS
): { missing: MissingCapabilityDecl[]; total: number } {
  const out: MissingCapabilityDecl[] = [];
  const seen = new Set<string>();
  let total = 0;

  for (const { file, text } of sources) {
    const isBaseToolClass = /extends\s+BaseTool\b/.test(text);
    const implementsTool = /implements\s+[^{;\n]*\bTool\b/.test(text);
    if (!isBaseToolClass && !implementsTool) continue;

    // 工具名：优先常量表引用，其次字面量（允许 `name: string = '…'` 这类显式类型标注）
    const viaConst = text.match(
      /\bname\s*(?::\s*[A-Za-z_$][\w$]*)?\s*=\s*TOOL_NAME_CONSTANTS\.([A-Za-z0-9_]+)/
    );
    const viaLiteral = text.match(
      /\bname\s*(?::\s*[A-Za-z_$][\w$]*)?\s*=\s*'([a-zA-Z0-9_:]+)'/
    );
    const name = viaConst
      ? (TOOL_NAME_CONSTANTS as Record<string, string>)[viaConst[1]]
      : viaLiteral
        ? viaLiteral[1]
        : undefined;
    if (!name) continue;

    total += 1;

    // alias-only 旧名不独立注册（效果由族工具声明）⇒ 不进"缺声明"判定
    if (LEGACY_ALIAS_NAMES.has(name)) continue;

    // 用户裁定（2026-10-20）：`extends BaseTool` 的 `idempotent` / `sideEffect` 由
    // `TOOL_EFFECTS` **唯一声明**（`Record<ToolName, …>` 编译期穷举）⇒ 有条目即视为已声明，
    // 不再要求 58 个类内重复 `getCapability()`（避免第二事实源）。
    if (isBaseToolClass && declaredEffects.has(name)) continue;

    const declaresCapability =
      /getCapability\s*\(/.test(text) ||
      /\bcapability\s*:/.test(text) ||
      /\briskClass\s*[:=]/.test(text) ||
      // 2026-10-20：同时接受**字段初始化器**写法（`override sandboxLevel = 'execution' as const`）
      // —— `extends BaseTool` 的工具以 `=` 声明，原判据只认 `:` ⇒ `bash` / `powershell` /
      // `code_run` 三个**已显式声明**的类被误判为"缺声明"（判据漏检，非工具缺失）。
      /\b(?:idempotent|sideEffect|sandboxLevel)\s*[:=]/.test(text);
    if (declaresCapability) continue;

    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, file });
  }

  return {
    missing: out.sort((a, b) => a.name.localeCompare(b.name)),
    total,
  };
}

/**
 * 模型可见出参声明门禁（#1617，2026-12-28）：扫描工具类源码，要求声明 `outputJsonSchema`。
 *
 * 判据：工具类内出现 `outputJsonSchema:` / `outputJsonSchema =`（含 getInfo 返回对象）即视为已声明；
 * 与能力棘轮同口径跳过 alias-only 旧名与非工具类。真值由运行时测试
 * `toolOutputJsonSchema.test.ts`（实例化 loadTools）兜底。
 */
export function findToolsMissingOutputJsonSchema(
  sources: ReadonlyArray<SourceFile>
): { missing: MissingCapabilityDecl[]; total: number } {
  const out: MissingCapabilityDecl[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const { file, text } of sources) {
    const isBaseToolClass = /extends\s+BaseTool\b/.test(text);
    const implementsTool = /implements\s+[^{;\n]*\bTool\b/.test(text);
    if (isBaseToolClass || implementsTool) {
      const viaConst = text.match(
        /\bname\s*(?::\s*[A-Za-z_$][\w$]*)?\s*=\s*TOOL_NAME_CONSTANTS\.([A-Za-z0-9_]+)/
      );
      const viaLiteral = text.match(
        /\bname\s*(?::\s*[A-Za-z_$][\w$]*)?\s*=\s*'([a-zA-Z0-9_:]+)'/
      );
      const name = viaConst
        ? (TOOL_NAME_CONSTANTS as Record<string, string>)[viaConst[1]]
        : viaLiteral
          ? viaLiteral[1]
          : undefined;
      if (!name) continue;
      if (
        LEGACY_ALIAS_NAMES.has(name) ||
        UNREGISTERED_DEPRECATED_TOOL_NAMES.has(name)
      ) {
        continue;
      }
      total += 1;
      if (/\boutputJsonSchema\s*[:=]/.test(text)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, file });
      continue;
    }

    // #1834：运行期对象字面量注册工具（`const x: Tool = { ... }`）也纳入出参 schema 门禁。
    // 按对象块检查（而非整文件），避免同文件其他工具已声明时掩盖缺失项。
    const objectToolRegex = /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*:\s*Tool\s*=\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = objectToolRegex.exec(text)) !== null) {
      const blockStart = match.index + match[0].length - 1;
      let depth = 0;
      let blockEnd = text.length;
      for (let i = blockStart; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            blockEnd = i + 1;
            break;
          }
        }
      }
      const block = text.slice(match.index, blockEnd);
      const nameMatch = block.match(
        /\bname\s*:\s*(?:TOOL_NAME_CONSTANTS\.([A-Za-z0-9_]+)|['"]([a-zA-Z0-9_:]+)['"])/
      );
      if (!nameMatch) continue;
      const name = nameMatch[1]
        ? (TOOL_NAME_CONSTANTS as Record<string, string>)[nameMatch[1]]
        : nameMatch[2];
      if (
        !name ||
        LEGACY_ALIAS_NAMES.has(name) ||
        UNREGISTERED_DEPRECATED_TOOL_NAMES.has(name)
      ) {
        continue;
      }
      total += 1;
      // spread 辅助构造器（如 baseToolMeta）在别处声明 schema，视为已声明
      if (
        /\boutputJsonSchema\s*[:=]/.test(block) ||
        /\.\.\.\s*[A-Za-z_$][\w$]*\s*\(/.test(block)
      ) {
        continue;
      }
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, file });
    }
  }
  return {
    missing: out.sort((a, b) => a.name.localeCompare(b.name)),
    total,
  };
}

/** 递归收集 `src/tools/**\/*.ts` */
function collectSources(dir: string): SourceFile[] {
  const out: SourceFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSources(p));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push({ file: p, text: readFileSync(p, 'utf8') });
    }
  }
  return out;
}

function loadBaseline(): string[] {
  if (!existsSync(BASELINE_PATH)) return [];
  try {
    const raw = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as {
      tools?: string[];
    };
    return Array.isArray(raw.tools) ? raw.tools : [];
  } catch (error) {
    console.error(
      `[lint:tool-schema] ❌ 基线文件无法解析 / baseline file is not valid JSON: ${BASELINE_PATH}\n  ${String(error)}`
    );
    process.exit(1);
  }
}

function writeBaseline(tools: string[]): void {
  mkdirSync(dirname(BASELINE_PATH), { recursive: true });
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify(
      {
        note:
          'D5 能力/风险声明棘轮基线（存量「缺显式声明能力」的工具）。' +
          '口径（2026-10-20 用户裁定）：`extends BaseTool` 的工具名在 TOOL_EFFECTS（编译期穷举）有条目即视为已声明；' +
          '`implements Tool` 及「不在 TOOL_EFFECTS 的 BaseTool」须在类内显式声明。' +
          '新工具若缺显式声明 ⇒ lint:tool-schema ERROR。由 --update-baseline 生成，勿手改。' +
          '（基线内条目均为**未进 ToolName 联合的影子工具**，故 TOOL_EFFECTS 覆盖不到；随接线/弃用一并处理。）',
        tools,
      },
      null,
      2
    )}\n`,
    'utf8'
  );
}

/**
 * 族工具（`families/*FamilyTool.ts`）的**成员出参声明**检查（2026-11-20，U-03 补齐）。
 *
 * 口径（文本级近似 + 单测兜底真值）：
 * - 每个「`create: () =>`」= 一个成员 ⇒ 必须有对应的 `outputJsonSchema:`；
 * - `declared < members` ⇒ ERROR（新增族 / 新成员漏声明即拦）；
 * - 真值由 `tests/tools/familyToolOutputSchema.test.ts` 断言（实例化 6 族 + 合并形态）。
 *
 * 为什么不用实例化：族成员构造有副作用（如 `SkillTool`），门禁保持**只读**（与 `lint:tool-risk`
 * 的"实例化失败即跳过"口径不同，这里用静态计数即可稳定拦截漏声明）。
 */
function findFamilySchemaGaps(): {
  gaps: Array<{ file: string; members: number; declared: number }>;
  families: number;
  members: number;
} {
  const gaps: Array<{ file: string; members: number; declared: number }> = [];
  let families = 0;
  let members = 0;
  for (const familyDir of FAMILY_DIRS) {
    for (const name of readdirSync(familyDir)) {
      if (!name.endsWith('FamilyTool.ts')) continue;
      families++;
      const text = readFileSync(join(familyDir, name), 'utf8');
      const memberCount = (text.match(/create:\s*\(\)\s*=>/g) ?? []).length;
      const declared = (text.match(/outputJsonSchema\s*:/g) ?? []).length;
      members += memberCount;
      if (memberCount === 0 || declared < memberCount) {
        gaps.push({
          file: relative(APP_DIR, join(familyDir, name)),
          members: memberCount,
          declared,
        });
      }
    }
  }
  return { gaps, families, members };
}

function main(): void {
  const updateBaseline = process.argv.includes('--update-baseline');

  // 族工具出参声明（与能力棘轮独立：不参与 --update-baseline 豁免）
  const family = findFamilySchemaGaps();
  // 防"门禁空转"（AR-3）：族目录迁走 / 命名变化时宁可报错，也不静默输出"0 族全部已声明"
  if (family.families === 0 || family.members === 0) {
    console.error(
      '[lint:tool-schema] ❌ 未发现任何族工具（扫描面可能已失效）/ no family tool found (scan roots may be stale)：\n' +
        `  ${FAMILY_DIRS.join('\n  ') || '(none)'}`
    );
    process.exit(1);
    return;
  }
  if (family.gaps.length > 0) {
    console.error(
      '[lint:tool-schema] ❌ 族工具成员缺 outputJsonSchema 声明 / family member(s) missing outputJsonSchema：'
    );
    for (const gap of family.gaps) {
      console.error(
        `  - ${gap.file}：成员 ${gap.members} 个，已声明 ${gap.declared} 个`
      );
    }
    console.error(
      '  → 在 families/*FamilyTool.ts 的每个 member 上补 `outputJsonSchema`（族工具按 op 并集下发；' +
        '成员全 object ⇒ properties 并集 + required 交集；全 string ⇒ 标量；混合 ⇒ 联合 type）。'
    );
    process.exit(1);
    return;
  }

  let missing: MissingCapabilityDecl[];
  let total: number;
  let missingOutput: MissingCapabilityDecl[];
  let outputTotal: number;
  try {
    const sources = SCAN_DIRS.filter((dir) => existsSync(dir)).flatMap((dir) =>
      collectSources(dir)
    );
    ({ missing, total } = findToolsMissingCapability(sources));
    ({ missing: missingOutput, total: outputTotal } =
      findToolsMissingOutputJsonSchema(sources));
  } catch (error) {
    console.error(
      `[lint:tool-schema] ❌ 扫描 src/tools 失败 / failed to scan src/tools:\n  ${String(error)}`
    );
    process.exit(1);
    return;
  }

  if (updateBaseline) {
    writeBaseline(missing.map((m) => m.name));
    console.log(
      `[lint:tool-schema] 基线已更新 / baseline updated: ${missing.length} 个工具 → ${BASELINE_PATH}`
    );
    process.exit(0);
    return;
  }

  const baseline = new Set(loadBaseline());
  const baselined = missing.filter((m) => baseline.has(m.name));
  const novel = missing.filter((m) => !baseline.has(m.name));

  console.log(
    `[lint:tool-schema] 工具类(extends BaseTool | implements Tool): ${total} · ` +
      `已声明能力(类内声明或 TOOL_EFFECTS 条目): ${total - missing.length} · ` +
      `存量缺声明(WARN, 基线内): ${baselined.length} · 新增缺声明(ERROR): ${novel.length}`
  );
  console.log(
    `[lint:tool-schema] 工具出参声明(outputJsonSchema): ${outputTotal - missingOutput.length}/${outputTotal}`
  );

  if (baselined.length > 0) {
    console.warn(
      `[lint:tool-schema] ⚠️ 以下存量工具既不在 TOOL_EFFECTS，也无声明的 capability/risk（仅告警；运行时按既有元数据默认派生）：\n  ${baselined
        .map((m) => m.name)
        .join(', ')}`
    );
  }

  if (novel.length > 0) {
    console.error(
      `[lint:tool-schema] ❌ 新增工具缺少显式 capability/risk 声明 / new tool(s) missing explicit capability declaration：`
    );
    for (const m of novel) {
      console.error(`  - ${m.name}  (${m.file})`);
    }
    console.error(
      `  → 内置工具：在 tools/toolEffects.ts 的 TOOL_EFFECTS 声明（extends BaseTool 的唯一真源）；` +
        `非内置 / implements Tool：在类内声明 idempotent / sideEffect / sandboxLevel 或覆盖 getCapability()。` +
        `确属存量的，经评审后加入基线 / declare capability explicitly (TOOL_EFFECTS entry, or in-class metadata / getCapability()), or, after review, add to baseline.`
    );
    process.exit(1);
    return;
  }

  if (missingOutput.length > 0) {
    console.error(
      `[lint:tool-schema] ❌ 工具缺少模型可见出参声明 outputJsonSchema / tool(s) missing outputJsonSchema：`
    );
    for (const m of missingOutput) {
      console.error(`  - ${m.name}  (${m.file})`);
    }
    console.error(
      '  → 在工具类声明 outputJsonSchema（对象/数组/标量 JSON Schema 片段），与真实出参一致；' +
        '与 tests/tools/toolOutputJsonSchema.test.ts 的运行时棘轮同源。'
    );
    process.exit(1);
    return;
  }

  console.log(
    `[lint:tool-schema] 族工具出参结构：${family.families} 族 / ${family.members} 成员全部已声明`
  );
  console.log('[lint:tool-schema] ✅ 通过 / passed');
  process.exit(0);
}

// 仅**直接运行**时执行（被测试 import 时不触发 ⇒ 便于复用纯判据做门禁自证）
if (import.meta.main) {
  main();
}
