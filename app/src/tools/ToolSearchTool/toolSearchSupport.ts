/**
 * ToolSearchTool 检索/评分/诊断辅助（P2 切片 15 / issue #1549 自 ToolSearchTool.ts 抽出）
 */
import { BaseTool } from '@openliri/tool-base';
import { Tool, findToolByName, ToolTag } from '../types/Tool';
import { ToolUseContext } from '../types/ToolUseContext';
import { ToolResult, createToolResult } from '../types/ToolResult';
import type { ToolCallProgress } from '../types/Tool';
import {
  isDeferredTool,
  TOOL_SEARCH_TOOL_NAME,
} from '@openliri/tool/utils/toolSearch';
import { ToolSearchOutputSchema, ToolSearchOutputJsonSchema } from './schemas';
// 2026-10-01：`ToolSearchInput` / `ToolSearchOutput` 的**唯一事实源**为 `./schemas.ts`（zod 推导；
// 字段与本文件原手写 interface/type 一致，`ToolSearchInput` 的 zod 版另含 min/max 约束）
// ⇒ 此处**仅非导出引用**，不再重复定义（依 §9.2「一个名字一个规范落点」）。
import type { ToolSearchInput, ToolSearchOutput } from './schemas';
import type { ToolSearchDetail, ToolSearchDiagnostic } from './schemas';
import { getToolRegistry } from '../ToolRegistry';
// 2026-10-11：检索面须排除**有意归档**工具（见 `execute()` 内注释）
import {
  ARCHIVED_MISC_TOOLS,
  isToolInDisabledCapabilityPack,
} from '../toolCategories';
import { readToolVisibilityOverrides } from '../toolVisibilityOverrides';
import { readToolSurfaceProfile } from '../toolSurfaceProfile';
import { toWireToolName } from '@openliri/tool-agent/toolNameCodec';
// 2026-11-23：空结果/裁剪可解释性 —— 复用可见性报表（CS01），不再各写一套判定
import {
  resolveToolVisibilityReport,
  type ToolVisibilityReport,
} from '../toolVisibilityReport';
import { LEGACY_ALIAS_TOOL_NAMES } from '../toolNameConstants';
// 2026-11-23（会话复测 P1）：中文意图词 → 英文词元检索桥
import { bridgeChineseTerms } from './keywordBridge';
import { getSkillRegistryLazy } from '@openliri/tool-agent';
// 2026-11-07（方案 §6.4）：把命中工具记到会话级「已发现」集 ⇒ 下一轮补进工具定义
import { recordDiscoveredTools } from '@modules/tool/discoveredTools';
import { getLogger } from '@openliri/infra/monitoring';
import { capabilityPackRegistry } from '../packs/CapabilityPackRegistry';
import { getRuntimeToolMeta } from '../runtimeToolMeta';

export const toolSearchLogger = getLogger('tools:tool_search');

/**
 * T2：仅 installed+loaded 的 pack 工具可被发现。
 *
 * 未 loaded 的 pack 工具通常尚未注册；此判定作为防御层，避免注册表里残留的
 * 旧实例在卸载后被 `tool_search` 继续检出。
 */
export function isToolDiscoverableByPack(toolName: string): boolean {
  if (!capabilityPackRegistry.ownsTool(toolName)) return true;
  if (capabilityPackRegistry.isToolLoaded(toolName)) return true;
  // 非 pack 加载产生的同名测试/兼容工具（没有该 pack 的 runtime meta）不拦截，
  // 避免把搜索单测/插件注册的探针工具误伤。
  const owner = capabilityPackRegistry.getManifest(
    capabilityPackRegistry
      .listManifests()
      .find((m) => m.tools.includes(toolName))?.id ?? ''
  ).id;
  return getRuntimeToolMeta(toolName)?.pack !== owner;
}

/**
 * 解析工具名称为可搜索部分
 * 处理MCP工具（mcp__server__action）和普通工具（CamelCase）
 */
export function parseToolName(name: string): {
  parts: string[];
  full: string;
  isMcp: boolean;
} {
  // 检查是否为MCP工具
  if (name.startsWith('mcp__')) {
    const withoutPrefix = name.replace(/^mcp__/, '').toLowerCase();
    const parts = withoutPrefix.split('__').flatMap((p) => p.split('_'));
    return {
      parts: parts.filter(Boolean),
      full: withoutPrefix.replace(/__/g, ' ').replace(/_/g, ' '),
      isMcp: true,
    };
  }

  // 普通工具 - 按CamelCase和下划线分割
  const parts = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return {
    parts,
    full: parts.join(' '),
    isMcp: false,
  };
}

/**
 * 搜索词匹配模式：纯 ASCII 词保留 \b 词边界正则；含中文的词直接存原词走 includes。
 * JS 的 \b 仅对 [A-Za-z0-9_] 有效，中文词两侧不存在词边界，正则化后恒失配
 * （2026-09-19 修复：此前中文查询只能命中 parts.includes 精确路径，召回率下降）。
 */
export type TermPattern = RegExp | string;

/** 统一匹配入口：string 走 includes（中文词），RegExp 走 test（ASCII 词边界） */
export function matchesPattern(pattern: TermPattern, text: string): boolean {
  return typeof pattern === 'string'
    ? text.includes(pattern)
    : pattern.test(text);
}

/**
 * 编译搜索词为正则表达式（纯 ASCII）或原词（含中文）
 */
export function compileTermPatterns(terms: string[]): Map<string, TermPattern> {
  const patterns = new Map<string, TermPattern>();
  for (const term of terms) {
    if (!patterns.has(term)) {
      if (/[\u4e00-\u9fff]/.test(term)) {
        patterns.set(term, term);
      } else {
        patterns.set(
          term,
          new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
        );
      }
    }
  }
  return patterns;
}

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：**否定句不参与正向命中**。
 *
 * 现场：查询 `pdf 读取 解析 提取文本` 时，生成型 `pdf` 工具的描述里有一句
 * "Reading an existing PDF is NOT supported here: use file_read…" —— 其中 "Reading"
 * 被当成正向命中（+2），把真正能读 PDF 的工具挤到后面，模型因此以为"没有读取工具"。
 *
 * 口径：按句切分，丢弃含否定标记的**整句**（该句通常是"某能力不支持"的排他说明，
 * 不应为工具贡献正向分）。无否定句时逐字不变。
 */
export function stripNegatedSentences(text: string): string {
  return text
    .split(/(?<=[。.!?！？\n])\s*/)
    .filter(
      (sentence) =>
        !/(?:not\s+(?:supported|available|possible)|unsupported|不支持|不可用|无法读取)/i.test(
          sentence
        )
    )
    .join(' ')
    .trim();
}

/** 合并族的旧名（alias-only）—— 检索结果不展示，但可解释"你查的是旧名" */
const LEGACY_ALIAS_SET: ReadonlySet<string> = new Set(LEGACY_ALIAS_TOOL_NAMES);

/**
 * 计算关键词检索可用的**生效别名表**（#774 / #804），与 `ToolRegistry.registerTool()` 同口径：
 * - 排除 legacy alias-only 旧名（`read_vfs` 等仍走 `alias` 诊断）；
 * - 真实名 / wire 名优先：别名撞任意候选工具的真名或 wire 名 ⇒ 跳过；
 * - 别名互撞：先到先得（调用方候选顺序 = 注册表插入顺序）。
 */
function resolveActiveSearchAliases(
  tools: readonly Tool[]
): Map<string, string[]> {
  const reservedNames = new Set<string>();
  for (const tool of tools) {
    reservedNames.add(tool.name.toLowerCase());
    reservedNames.add(toWireToolName(tool.name).toLowerCase());
  }
  const aliasOwner = new Map<string, string>();
  const active = new Map<string, string[]>();
  for (const tool of tools) {
    const ownNames = new Set([
      tool.name.toLowerCase(),
      toWireToolName(tool.name).toLowerCase(),
    ]);
    const list: string[] = [];
    for (const alias of tool.aliases ?? []) {
      const key = alias.toLowerCase();
      if (
        LEGACY_ALIAS_SET.has(key) ||
        ownNames.has(key) ||
        reservedNames.has(key)
      ) {
        continue;
      }
      const owner = aliasOwner.get(key);
      if (owner !== undefined && owner !== tool.name) continue;
      aliasOwner.set(key, tool.name);
      list.push(alias);
    }
    active.set(tool.name, list);
  }
  return active;
}

/** 工具真名 / wire 名 / 生效别名的解析形式（#774；#724 冒号→下划线归一） */
function parsedToolNames(
  tool: Tool,
  aliases: readonly string[]
): ReturnType<typeof parseToolName>[] {
  return [tool.name, ...aliases].map((name) =>
    parseToolName(toWireToolName(name))
  );
}

/** 单个名字（真名或别名）对评分词的贡献 */
function scoreParsedNameAgainstTerm(
  parsed: ReturnType<typeof parseToolName>,
  term: string,
  termSpaced: string
): number {
  if (parsed.parts.includes(term)) return parsed.isMcp ? 12 : 10;
  if (parsed.parts.some((part) => part.includes(term))) {
    return parsed.isMcp ? 6 : 5;
  }
  if (parsed.full === termSpaced) return parsed.isMcp ? 12 : 10;
  if (parsed.full.includes(term) || parsed.full.includes(termSpaced)) return 3;
  return 0;
}

/**
 * 单词对单个工具的贡献分（0 = 未命中）。
 *
 * 2026-11-23：抽出为独立函数，供三处共用 —— 评分 / 泛词 df 统计 / 覆盖度计数。
 * 完整工具名（`doc_generate`）按下划线归一（`doc generate`）后精确命中计权。
 */
export function scoreTermAgainstTool(
  tool: Tool,
  term: string,
  pattern: TermPattern,
  aliases: readonly string[] = []
): number {
  // #724 / #774：对真名与生效别名统一按 wire 安全名解析，取最高名匹配分
  const names = parsedToolNames(tool, aliases);
  // 2026-12-06：描述里的否定句不贡献正向命中（见 stripNegatedSentences）。
  const description = stripNegatedSentences(tool.description).toLowerCase();
  const hintNormalized = tool.searchHint?.toLowerCase() ?? '';
  const termSpaced = term.replace(/_/g, ' ');

  let delta = 0;
  for (const parsed of names) {
    delta = Math.max(
      delta,
      scoreParsedNameAgainstTerm(parsed, term, termSpaced)
    );
  }
  if (hintNormalized && matchesPattern(pattern, hintNormalized)) delta += 4;
  if (matchesPattern(pattern, description)) delta += 2;
  return delta;
}

/**
 * 单个词出现在超过该比例候选工具里 ⇒ 视为**泛词**（2026-11-23）。
 *
 * 背景（会话复测）：中文查询 `读取 打开 查看 文件内容` 里「查看」把 skill / sessions /
 * doc_generate 混进结果；这是"高频泛词零权重"的直接后果。泛词仍可加分，但**不能单独**
 * 决定命中（结果必须至少命中一个非泛词）。
 */
export const GENERIC_TERM_RATIO = 0.6;

/**
 * 基于关键词的工具搜索
 *
 * @param candidateTools 可检索的工具集合（**由调用方裁剪**：全量已注册 − 有意归档）
 */
export async function searchToolsWithKeywords(
  query: string,
  candidateTools: Tool[],
  maxResults: number
): Promise<string[]> {
  const queryLower = query.toLowerCase().trim();
  const aliasesByTool = resolveActiveSearchAliases(candidateTools);

  // 快速路径：真实名 / wire 名优先（与 findToolByName / ToolRegistry.getTool 同口径），
  // 未命中再按生效别名匹配（#789 / #804）
  const exactMatch =
    candidateTools.find(
      (t) =>
        t.name.toLowerCase() === queryLower ||
        toWireToolName(t.name).toLowerCase() === queryLower
    ) ??
    candidateTools.find((t) =>
      (aliasesByTool.get(t.name) ?? []).some(
        (alias) => alias.toLowerCase() === queryLower
      )
    );
  if (exactMatch) {
    return [exactMatch.name];
  }

  // 如果查询看起来像MCP工具前缀（mcp__server），查找匹配的工具
  if (queryLower.startsWith('mcp__') && queryLower.length > 5) {
    const prefixMatches = candidateTools
      .filter((t) => t.name.toLowerCase().startsWith(queryLower))
      .slice(0, maxResults)
      .map((t) => t.name);
    if (prefixMatches.length > 0) {
      return prefixMatches;
    }
  }

  const queryTerms = queryLower.split(/\s+/).filter((term) => term.length > 0);

  // 分区为必需（+前缀）和可选词
  const requiredTerms: string[] = [];
  const optionalTerms: string[] = [];
  for (const term of queryTerms) {
    if (term.startsWith('+') && term.length > 1) {
      requiredTerms.push(term.slice(1));
    } else {
      optionalTerms.push(term);
    }
  }

  const allScoringTerms =
    requiredTerms.length > 0
      ? [...requiredTerms, ...optionalTerms]
      : queryTerms;
  // 2026-11-23（会话复测 P1）：中文意图词 → 英文词元（`生成一张图片` ⇒ generate/image）。
  // 扩展词只按**可选词**参与评分，不改变必需词前置过滤。
  const bridgedTerms = bridgeChineseTerms(allScoringTerms);
  const scoringTerms =
    bridgedTerms.length > 0
      ? [...allScoringTerms, ...bridgedTerms]
      : allScoringTerms;
  const termPatterns = compileTermPatterns(scoringTerms);

  // 预过滤匹配所有必需词的工具
  if (requiredTerms.length > 0) {
    candidateTools = candidateTools.filter((tool) => {
      const names = parsedToolNames(tool, aliasesByTool.get(tool.name) ?? []);
      const description = tool.description.toLowerCase();
      const hintNormalized = tool.searchHint?.toLowerCase() ?? '';

      return requiredTerms.every((term) => {
        const pattern = termPatterns.get(term);
        if (!pattern) return false;

        // 2026-11-23：`doc_generate` / `web_fetch` 这类**完整工具名**查询必须命中 ——
        // `parseToolName` 会把名字拆成单词（`doc generate`），原判据只比 `parts`，
        // 完整 snake_case 词因此恒失配（实测多词查询只剩单 token 名能召回）。
        const termSpaced = term.replace(/_/g, ' ');
        const nameMatches = names.some(
          (parsed) =>
            parsed.parts.includes(term) ||
            parsed.parts.some((part) => part.includes(term)) ||
            parsed.full === termSpaced ||
            parsed.full.includes(termSpaced)
        );
        return (
          nameMatches ||
          matchesPattern(pattern, description) ||
          (hintNormalized && matchesPattern(pattern, hintNormalized))
        );
      });
    });
  }

  // 2026-11-23（会话复测）：泛词抑制 —— 逐词 df 超阈值 ⇒ 该词不能单独决定命中
  const candidateTotal = Math.max(candidateTools.length, 1);
  const genericTerms = new Set<string>();
  if (scoringTerms.length > 1) {
    for (const term of scoringTerms) {
      const pattern = termPatterns.get(term);
      if (!pattern) continue;
      const df = candidateTools.filter(
        (tool) =>
          scoreTermAgainstTool(
            tool,
            term,
            pattern,
            aliasesByTool.get(tool.name) ?? []
          ) > 0
      ).length;
      if (df / candidateTotal > GENERIC_TERM_RATIO) genericTerms.add(term);
    }
  }

  // 评分并排序（覆盖度优先：命中词数多者更可能是目标工具）
  const scored = candidateTools.map((tool) => {
    let score = 0;
    let specificScore = 0;
    let coverage = 0;
    for (const term of scoringTerms) {
      const pattern = termPatterns.get(term);
      if (!pattern) continue;
      const delta = scoreTermAgainstTool(
        tool,
        term,
        pattern,
        aliasesByTool.get(tool.name) ?? []
      );
      if (delta <= 0) continue;
      coverage += 1;
      score += delta;
      if (!genericTerms.has(term)) specificScore += delta;
    }
    return { name: tool.name, score, specificScore, coverage };
  });

  // 泛词过滤；若过滤后**一条不剩**（查询本身全是泛词）⇒ 回退到未过滤结果，避免误杀召回
  const filtered = scored.filter(
    (item) =>
      item.score > 0 && (genericTerms.size === 0 || item.specificScore > 0)
  );
  const pool =
    filtered.length > 0 ? filtered : scored.filter((i) => i.score > 0);

  return pool
    .sort((a, b) => b.coverage - a.coverage || b.score - a.score)
    .slice(0, maxResults)
    .map((item) => item.name);
}

/**
 * 详情里的描述截断长度（2026-11-23：200 → 360）。
 *
 * 现场（会话复测）：200 字符会把关键参数指引切断（`pdf` 的 "you MUST pass content_file in…"、
 * `image` 的 "transform an existing i…"）⇒ 搜索结果不足以决策。360 覆盖常见工具描述的关键句，
 * 同时仍远低于全文（`agent` ≈3.5k），不会挤占窗口。
 */
export const DETAIL_DESCRIPTION_MAX = 360;

/** 截断时优先回退到的句子/分句边界（避免把 `content_file` 这类关键字从中间切断） */
export const SENTENCE_BOUNDARIES = [
  '。',
  '！',
  '？',
  '. ',
  '；',
  '; ',
  '\n',
] as const;

/** 按边界截断工具描述（短文本原样返回；超长时在 max 内的最后一个句/分句边界收口） */
export function truncateToolDescription(
  text: string,
  max: number = DETAIL_DESCRIPTION_MAX
): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  let boundary = -1;
  for (const mark of SENTENCE_BOUNDARIES) {
    const index = slice.lastIndexOf(mark);
    if (index > boundary) boundary = index;
  }
  const cut =
    boundary >= Math.floor(max * 0.6) ? slice.slice(0, boundary + 1) : slice;
  return `${cut}…`;
}

/** 可见性索引（仅解释用；判定仍以 `filterToolsByTask` 同源报表为准） */
export function buildVisibilityIndex(
  overrides: ReturnType<typeof readToolVisibilityOverrides>
): Map<string, ToolVisibilityReport> {
  const index = new Map<string, ToolVisibilityReport>();
  // #542：报表与真实下发面同源读取 `settings.toolSurface`（minimal/lean/standard/full）
  const surface = readToolSurfaceProfile();
  for (const entry of resolveToolVisibilityReport({ overrides, surface })) {
    index.set(entry.name, entry);
  }
  return index;
}

/** 族工具的判别字段名（`FamilyTool` 固定把 discriminator 放在 params[0]） */
const OP_PARAM_NAMES: ReadonlySet<string> = new Set(['op', 'mode', 'action']);

/**
 * 不可见原因的**中文解释**（2026-11-23，会话复测）。
 *
 * 现场困惑：`team_create` 是 `not-in-task-whitelist`、`worktree` 是 `not-in-default-disclosure`
 * —— 同为"不可见"，但**由两条不同规则产生**（类别不在任务白名单 vs 类别允许但被默认披露
 * 白名单收窄）。原始 reason 码保留给机器判定，这里给人/模型可读的解释。
 */
const HIDDEN_REASON_TEXT: Readonly<Record<string, string>> = {
  'not-in-task-whitelist': '当前任务类别的白名单不含该工具类别',
  'not-in-default-disclosure': '不在 AC-16 默认披露白名单（预算收窄）',
  'not-in-minimal-surface': '当前工具面档位为 minimal（仅 L0 核心可见）',
  'not-in-lean-surface':
    '当前工具面档位为 lean（仅常驻核心/任务/记忆/技能可见，长尾可 select 拉入）',
  'capability-pack-off': '所属能力包当前关闭',
  'not-in-disclosure-budget': '超出当前任务面的严格披露预算（按优先级截断）',
  'user-off': '用户在工具设置里显式关闭',
  'feature-gate-off': '对应功能开关关闭',
  archived: '已归档（默认不可见）',
  conditional: '已声明但当前未注册（条件门控 / 未接线）',
};

/**
 * 这些原因下**按名调用同样不可用**（其余原因只表示"本轮不自动下发"，
 * 仍可经 select / 按名调用）—— 2026-11-23（会话复测 P3）：提示语必须区分两者，
 * 否则模型会把"预算收窄"误读成"工具不可用"而绕路。
 */
const NON_CALLABLE_REASONS: ReadonlySet<string> = new Set([
  'archived',
  'feature-gate-off',
  'user-off',
  'conditional',
]);

/** 把可见性 reason 码翻译成中文解释（未知码原样保留） */
export function describeHiddenReasons(
  reasons: readonly string[],
  opts: { callableByName?: boolean } = {}
): string {
  const text = reasons.map((r) => HIDDEN_REASON_TEXT[r] ?? r).join('；');
  if (opts.callableByName === undefined || reasons.length === 0) return text;
  return `${text}（${
    opts.callableByName ? '仍可按名 / select 直接调用' : '按名调用同样不可用'
  }）`;
}

/** 命中工具的可读详情（描述截断 + 必填参数 + 条件必填 + 族工具判别字段 + 本轮可见性） */
export function buildToolDetail(
  tool: Tool,
  visibility: Map<string, ToolVisibilityReport>,
  visibleToolNames?: readonly string[]
): ToolSearchDetail {
  const info = tool.getInfo();
  const report = visibility.get(tool.name);
  const raw = info.description ?? '';
  // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：把 `searchHint` 一并带给模型。
  // 背景：`file_read` 的源码描述保持极简（AC-16 披露面预算只减不增），
  // 但"PDF 自动转 Markdown / 分页"这类能力词只存在于 searchHint ⇒ 检索命中后
  // 若详情不展示，模型仍不知道它能读 PDF（真机因此退回 bash+python）。
  // 仅在 searchHint 有内容且未被描述覆盖时追加，避免重复。
  const hint = tool.searchHint?.trim();
  const rawWithHint =
    hint && !raw.toLowerCase().includes(hint.toLowerCase())
      ? `${raw}（检索词：${hint}）`
      : raw;
  const reportReasons = (report?.reasons ?? []).filter(
    (r) => r !== 'mandatory'
  );
  // 2026-11-23（会话复测 P3）：字段语义正名 —— 它只表示"本轮是否**自动下发**"，
  // 不代表"能否调用"（预算收窄/任务裁剪时仍可按名调用）。
  // #650：执行上下文已给出本轮真实可见工具面时，以其为唯一事实源（任务面/渠道收敛
  // 等上下文裁剪无法从默认 taskType 报表反推）；未提供时保留既有报表兜底口径。
  const autoDisclosed =
    visibleToolNames !== undefined
      ? // 上下文工具面为 wire-safe 名（`workflow:run-template` → `workflow_run-template`）
        visibleToolNames.includes(toWireToolName(tool.name))
      : report
        ? report.effective === 'visible'
        : true;
  const reasons = autoDisclosed ? [] : reportReasons;
  const callableByName = !reasons.some((r) => NON_CALLABLE_REASONS.has(r));
  const params = info.params ?? [];
  // 2026-11-23（会话复测）：族工具的 discriminator `required: false`（兼容旧名调用）
  // ⇒ requiredParams 为空。显式带出判别字段与取值，避免模型"不知道该怎么调"。
  const discriminator = params.find(
    (p) =>
      OP_PARAM_NAMES.has(p.name) &&
      Array.isArray(p.enum) &&
      (p.enum?.length ?? 0) > 0
  );
  return {
    name: tool.name,
    description: truncateToolDescription(rawWithHint),
    requiredParams: params.filter((p) => p.required).map((p) => p.name),
    // 2026-11-23：条件必填（OR-of-ANDs / 按 action）—— 只报无条件必填会漏 content|content_file
    ...(info.requiredAnyOf
      ? { requiredAnyOf: info.requiredAnyOf.map((g) => [...g]) }
      : {}),
    ...(info.requiredAnyOfByOp
      ? {
          requiredByOp: Object.fromEntries(
            Object.entries(info.requiredAnyOfByOp).map(([op, groups]) => [
              op,
              groups.map((g) => [...g]),
            ])
          ),
        }
      : {}),
    ...(discriminator
      ? {
          opParam: {
            name: discriminator.name,
            values: [...discriminator.enum!],
          },
        }
      : {}),
    autoDisclosed,
    notAutoDisclosedReasons: autoDisclosed ? [] : reasons,
    ...(autoDisclosed
      ? {}
      : {
          notAutoDisclosedHint:
            reasons.length > 0
              ? describeHiddenReasons(reasons, { callableByName })
              : '当前会话的可见工具集不含该工具；仍可按名 / select 直接调用',
        }),
  };
}

/**
 * 未命中项的**结构化诊断**（2026-11-23）。
 *
 * 回应实测痛点：`select:` 空结果只回 `matches: []`，模型无法区分
 * 「不存在 / 归档 / 能力包关闭 / 任务裁剪 / 旧名」⇒ 反复换词搜索。
 * 原因判定尽量复用既有事实源（归档集 / 能力包 / 可见性报表），不新增手写清单。
 */
export function diagnoseMissingTool(
  name: string,
  visibility: Map<string, ToolVisibilityReport>,
  overrides: ReturnType<typeof readToolVisibilityOverrides>,
  registeredNames: ReadonlySet<string>
): ToolSearchDiagnostic {
  // 2026-11-23：名字统一按小写归一 —— 声明面 / 归档集 / 别名单均为小写；
  // 否则 `select:Music_Generate` 会被误判成 `not_registered`。
  const key = name.toLowerCase();
  if (ARCHIVED_MISC_TOOLS.has(key) && overrides[key] !== 'on') {
    return {
      name,
      reason: 'archived',
      hint: '该工具被有意归档（默认对模型不可见）；确需使用可在工具设置中显式开启',
    };
  }
  if (LEGACY_ALIAS_SET.has(key)) {
    return {
      name,
      reason: 'alias',
      hint: '这是工具族合并后的旧名（alias-only），不再单独注册；请改用族名（vfs / sleep / skill / cron / worktree / task_list）并传 op',
    };
  }
  const report = visibility.get(key);
  // 2026-11-23（会话复测）：`TOOL_NAMES` 是「全量 ∧ 可实例化」的**生成物**，不含运行期 flag 状态
  // ⇒ 未注册（如 VFS_ENABLED=false 的 vfs / CODE_ANALYSIS=false 的 code_analysis）会被旧逻辑
  // 当成「已注册但被本轮裁剪」，进而返回 task_filtered + "select 选中后可直接调用"（假承诺）。
  // 以**真实注册表**为准：未注册 ⇒ 只能给 declared_unregistered / capability_gated / not_registered。
  if (!registeredNames.has(key)) {
    if (isToolInDisabledCapabilityPack(key)) {
      return {
        name,
        reason: 'capability_gated',
        hint: '该工具所属能力包当前关闭；在工具设置中启用对应能力包后可用',
      };
    }
    if (!report) {
      return {
        name,
        reason: 'not_registered',
        hint: '声明面中不存在此名（确认拼写；不确定名字时改用关键词检索）',
      };
    }
    if (report.reasons.includes('feature-gate-off')) {
      return {
        name,
        reason: 'feature_gate_off',
        hint: '对应功能开关处于关闭状态（如 BROWSER / COMPUTER_USE）；在「功能开关」中开启后下一轮即可见，无需重启',
      };
    }
    return {
      name,
      reason: 'declared_unregistered',
      hint: '该工具已声明但当前进程未注册（条件开关 / 未接线，如 VFS_ENABLED、CODE_MODE）；开启并重启后可用',
    };
  }
  if (isToolInDisabledCapabilityPack(key)) {
    return {
      name,
      reason: 'capability_gated',
      hint: '该工具所属能力包当前关闭；在工具设置中启用对应能力包后可用',
    };
  }
  if (!report) {
    return {
      name,
      reason: 'not_registered',
      hint: '声明面中不存在此名（确认拼写；不确定名字时改用关键词检索）',
    };
  }
  const reasons = report.reasons;
  if (reasons.includes('feature-gate-off')) {
    return {
      name,
      reason: 'feature_gate_off',
      hint: '对应功能开关处于关闭状态（如 BROWSER / COMPUTER_USE）；开启并重启后可用',
    };
  }
  if (reasons.includes('conditional')) {
    return {
      name,
      reason: 'declared_unregistered',
      hint: '该工具已声明但当前未注册（条件门控 / 未接线）；可改用等价能力或反馈给维护者',
    };
  }
  if (
    reasons.some(
      (r) =>
        r === 'not-in-task-whitelist' ||
        r === 'not-in-default-disclosure' ||
        r === 'not-in-minimal-surface' ||
        r === 'not-in-lean-surface' ||
        r === 'user-off'
    )
  ) {
    return {
      name,
      reason: 'task_filtered',
      hint: '工具已注册，但不在当前（默认）披露面；select 选中后可直接调用',
    };
  }
  return {
    name,
    reason: 'not_registered',
    hint: '声明面中不存在此名（确认拼写；不确定名字时改用关键词检索）',
  };
}

/**
 * 关键词分支的**结构化诊断**（2026-11-23）：只对"确实是工具名 / 旧名 / 归档名"的词判定，
 * 避免把 `list` / `file` 这类普通单词判成 `not_registered`。
 */
export function collectKeywordDiagnostics(
  query: string,
  visibility: Map<string, ToolVisibilityReport>,
  overrides: ReturnType<typeof readToolVisibilityOverrides>,
  registeredNames: ReadonlySet<string>
): ToolSearchDiagnostic[] {
  const out: ToolSearchDiagnostic[] = [];
  const seen = new Set<string>();
  for (const term of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (seen.has(term)) continue;
    seen.add(term);
    const known =
      visibility.has(term) ||
      LEGACY_ALIAS_SET.has(term) ||
      ARCHIVED_MISC_TOOLS.has(term);
    if (!known) continue;
    const diagnostic = diagnoseMissingTool(
      term,
      visibility,
      overrides,
      registeredNames
    );
    // 关键词空结果里只会出现"根本没进检索面"的原因；task_filtered 不适用
    if (
      diagnostic.reason !== 'not_registered' &&
      diagnostic.reason !== 'task_filtered'
    ) {
      out.push(diagnostic);
    }
  }
  return out;
}
