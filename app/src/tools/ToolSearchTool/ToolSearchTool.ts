/**
 * 工具搜索工具
 * 用于动态发现**已注册**工具：既含延迟加载的工具（MCP / `shouldDefer`），
 * 也含**被本轮任务类别裁剪掉**的内置工具（2026-10-11 修复，见 `execute()` 注释）。
 * 参考CC源码 cc_code/backend/tools/ToolSearchTool/ToolSearchTool.ts 实现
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
import { isToolDiscoverableByPack } from './toolSearchSupport';
import { readToolVisibilityOverrides } from '../toolVisibilityOverrides';
// 2026-11-23：空结果/裁剪可解释性 —— 复用可见性报表（CS01），不再各写一套判定
import {
  resolveToolVisibilityReport,
  type ToolVisibilityReport,
} from '../toolVisibilityReport';
import { LEGACY_ALIAS_TOOL_NAMES } from '../toolNameConstants';
// 2026-11-23（会话复测 P1）：中文意图词 → 英文词元检索桥
import { bridgeChineseTerms } from './keywordBridge';
import { getSkillRegistryLazy } from '@openliri/tool-agent';
import { capabilityPackRegistry } from '../packs/CapabilityPackRegistry';
// 2026-11-07（方案 §6.4）：把命中工具记到会话级「已发现」集 ⇒ 下一轮补进工具定义
import { recordDiscoveredTools } from '@modules/tool/discoveredTools';
import { getLogger } from '@openliri/infra/monitoring';

/**
 * 工具搜索工具
 * 支持关键词搜索和直接选择（"select:<tool_name>"）
 */
import {
  buildToolDetail,
  buildVisibilityIndex,
  collectKeywordDiagnostics,
  diagnoseMissingTool,
  searchToolsWithKeywords,
  toolSearchLogger,
} from './toolSearchSupport';
export {
  describeHiddenReasons,
  searchToolsWithKeywords,
  stripNegatedSentences,
  truncateToolDescription,
} from './toolSearchSupport';

/**
 * 解析 `select:` 目标工具（#704）：优先走注册表 `getTool()`（真实名 / 别名 / wire 安全名），
 * 结果仍须在检索面 `searchableTools` 内；未命中回落 `findToolByName`。
 */
function resolveToolForSelect(
  registry: { getTool: (name: string) => Tool | undefined },
  searchableTools: Tool[],
  name: string
): Tool | undefined {
  const resolved = registry.getTool(name);
  if (resolved && searchableTools.includes(resolved)) return resolved;
  return findToolByName(searchableTools, name);
}

export class ToolSearchTool extends BaseTool<
  ToolSearchInput,
  ToolSearchOutput
> {
  /**
   * 工具名称
   */
  name = TOOL_SEARCH_TOOL_NAME;

  /**
   * 出参契约（P1-3 A 档；2026-09-29 **归一化**为引用 `./schemas.ts`）。
   *
   * 覆盖**两处出口**（`:403` / `:467` 的 `createToolResult`）共有的结构骨架：
   * `{ matches, query, total_deferred_tools, deferredToolNames }`。
   *
   * ⚠️ **2026-09-29 更正（T6 取证）**：本字段原为**内联**定义，且把 `matches` 写成
   * `z.array(z.unknown())`（此前"刻意不细化"）。实测 `matches` **就是 `string[]`（工具名）** ——
   * `:371-375` 的 `const found: string[]` + `found.push(tool.name)`、`:434` 的
   * `const matches = [...toolMatches]` ⇒ 改用 `./schemas.ts` 的 `ToolSearchOutputSchema`
   * （`matches: z.array(z.string())`），**消除内联重复**（CS01 归一化）。
   */
  outputSchema = ToolSearchOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构 */
  override outputJsonSchema = ToolSearchOutputJsonSchema;

  /**
   * 工具描述
   *
   * 2026-10-11：措辞由"搜索**延迟加载**的工具"放宽为"搜索**已注册**工具" —— 关键词分支
   * 现覆盖全量已注册工具（含被本轮任务类别裁剪掉的内置工具），描述须与真实覆盖面一致。
   */
  description =
    '搜索工具。当需要使用的工具未出现在当前工具列表中（延迟加载，或因本轮任务裁剪而不可见）时，用此工具按关键词或 "select:<tool_name>" 查找。命中项附描述与必填参数；未命中时给出原因（not_registered / declared_unregistered / archived / capability_gated / feature_gate_off / task_filtered / alias）与处置建议。';

  override tags = [ToolTag.READ];

  /**
   * 工具参数
   */
  params = [
    {
      name: 'query',
      type: 'string',
      description:
        '搜索查询。使用 "select:<tool_name>" 进行直接选择，或使用关键词搜索已注册的工具。',
      required: true,
    },
    {
      name: 'max_results',
      type: 'number',
      description: '最大返回结果数（默认：5）',
      required: false,
      default: 5,
    },
  ];

  override searchHint = 'search registered tools by keyword';

  override maxResultSizeChars = 100_000;

  override isReadOnly(): boolean {
    return true;
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  /**
   * 匹配技能名/描述（模型找技能路径引导）
   * 技能是 SkillTool 参数而非独立工具，tool_search 工具搜索永不命中；
   * 此处按技能名/描述匹配查询，返回 skill:<name> 形式引导模型用 Skill 工具执行。
   * 名匹配优先；名未命中时描述兜底（避免常见词命中大量技能描述）。
   */
  private matchSkillNames(query: string, limit: number): string[] {
    const registry = getSkillRegistryLazy();
    if (!registry) return [];
    const q = query.toLowerCase().trim();
    if (!q) return [];
    const skills = registry
      .getAll()
      .filter(
        (s) =>
          s.impl.kind === 'prompt' &&
          !(s.isEnabled && s.isEnabled() === false) &&
          // #2705：pack 未 loaded（含 DROP_OFFICE）不返回其技能
          capabilityPackRegistry.isSkillLoaded(s.name)
      );
    const byName = skills.filter((s) => {
      const name = s.name.toLowerCase();
      return name.includes(q) || q.includes(name);
    });
    // 描述兜底：查询按空白分词，全部词均出现在描述中才命中
    //（整串 includes 会漏掉分词查询，如 "知乎 搜索" 在描述中不连续）
    const terms = q.split(/\s+/).filter(Boolean);
    const matched =
      byName.length > 0
        ? byName
        : terms.length > 0
          ? skills.filter((s) => {
              const desc = (s.description ?? '').toLowerCase();
              return terms.every((t) => desc.includes(t));
            })
          : [];
    return matched.slice(0, limit).map((s) => `skill:${s.name}`);
  }

  /**
   * 执行工具搜索
   */
  override async execute(
    input: ToolSearchInput,
    context: ToolUseContext,
    _onProgress?: ToolCallProgress
  ): Promise<ToolResult<ToolSearchOutput>> {
    const { query, max_results = 5 } = input;

    // 获取所有工具
    const registry = getToolRegistry();
    const allTools = Array.from(registry.getTools().values());
    const deferredTools = allTools.filter(isDeferredTool);
    // 可检索面 = 全量已注册 − **有意归档**工具（`ARCHIVED_MISC_TOOLS`，如 `computer_use`
    // 高风险桌面自动化）。归档语义是"对模型**永久不可见**"（见 toolCategories.ts 注释）⇒
    // 2026-10-11 放宽关键词检索面时必须同步排除，否则检索会成为绕过归档的旁路。
    // P2（2026-10-16，方案 §3.3）：归档语义由「永久」放宽为「**默认**不可见」—— 用户显式
    // `on` 的工具（`settings.tools`）纳入检索面（否则"设置页开了却搜不到"）；默认空表 ⇒ 与
    // 改动前逐字等价（零行为变更）。
    const overrides = readToolVisibilityOverrides();
    const searchableTools = allTools.filter(
      (t) =>
        isToolDiscoverableByPack(t.name) &&
        (!ARCHIVED_MISC_TOOLS.has(t.name) || overrides[t.name] === 'on')
    );
    // 2026-11-23：可见性索引（解释"为什么不在本轮清单里"）—— 惰性到真正需要时才建，
    // 但两个分支都要用，这里统一建一次。
    const visibility = buildVisibilityIndex(overrides);
    // 2026-11-23：真实注册面（≠ 生成物 TOOL_NAMES）—— 诊断"未注册"必须用它，否则 flag 关闭的
    // 工具会被误报成「已注册但被裁剪」并承诺可直接调用（会话复测实证）。
    const registeredNames: ReadonlySet<string> = new Set(
      searchableTools.map((t) => t.name)
    );

    // 检查直接选择前缀
    const selectMatch = query.match(/^select:(.+)$/i);
    if (selectMatch) {
      const requested = selectMatch[1]!
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const found: string[] = [];
      const diagnostics: ToolSearchDiagnostic[] = [];
      for (const toolName of requested) {
        const tool = resolveToolForSelect(registry, searchableTools, toolName);
        if (tool) {
          if (!found.includes(tool.name)) found.push(tool.name);
        } else {
          diagnostics.push(
            diagnoseMissingTool(
              toolName,
              visibility,
              overrides,
              registeredNames
            )
          );
        }
      }
      const details = found
        .map((name) => searchableTools.find((t) => t.name === name))
        .filter((t): t is Tool => Boolean(t))
        .map((t) => buildToolDetail(t, visibility, context.visibleToolNames));

      // A 项（2026-08-30）：未命中时给出候选提示——模型反复换词搜索同一目标
      //（如 select:skills_list 连续 40+ 轮全空）是工具死循环的放大器。返回
      // 相近工具名（子串匹配）或非延迟工具示例，引导模型一次定位或放弃。
      let hint = '';
      if (found.length === 0) {
        const lower = requested.map((r) => r.toLowerCase());
        const candidates = searchableTools
          .map((t) => t.name)
          .filter((name) =>
            lower.some(
              (r) =>
                name.toLowerCase().includes(r) || r.includes(name.toLowerCase())
            )
          )
          .slice(0, 5);
        const fallback = searchableTools
          .filter((t) => !isDeferredTool(t))
          .map((t) => t.name)
          .slice(0, 10);
        const hintList = candidates.length > 0 ? candidates : fallback;
        hint =
          hintList.length > 0 ? `；可用工具示例: ${hintList.join(', ')}` : '';
      }

      // 2026-11-23：单名未命中 ⇒ 顶层直接给 `reason` / `hint`（与 diagnostics[0] 同源）
      const singleMiss =
        requested.length === 1 && diagnostics.length === 1
          ? diagnostics[0]
          : undefined;
      const diagText = diagnostics
        .map((d) => `${d.name}（${d.reason}${d.hint ? `：${d.hint}` : ''}）`)
        .join('；');

      // 2026-11-07（方案 §6.4）：记到会话级「已发现」集（`skill:` 引导项除外 —— 它们不是工具）
      recordDiscoveredTools(context.sessionId, found);
      toolSearchLogger.info('tool_search:discovered', {
        sessionId: context.sessionId ?? null,
        found,
        diagnostics: diagnostics.map((d) => `${d.name}:${d.reason}`),
      });

      return createToolResult(
        {
          matches: found,
          query,
          total_deferred_tools: deferredTools.length,
          deferredToolNames: deferredTools.map((t) => t.name),
          ...(details.length > 0 ? { details } : {}),
          ...(diagnostics.length > 0 ? { diagnostics } : {}),
          ...(singleMiss ? { reason: singleMiss.reason } : {}),
          ...(singleMiss?.hint ? { hint: singleMiss.hint } : {}),
        },
        {
          newMessages: [
            {
              role: 'system',
              content:
                found.length > 0
                  ? `已选择工具: ${found.join(', ')}${diagText ? `；未命中: ${diagText}` : ''}`
                  : `未找到匹配的工具: ${requested.join(', ')}${diagText ? ` —— ${diagText}` : ''}${hint}`,
            },
          ],
        }
      );
    }

    // 关键词搜索
    // 2026-10-11（真机事故修复）：搜索面由 `deferredTools` 放宽为 **`searchableTools`
    // （全量已注册 − 有意归档）**。动因：任务类别裁剪（`filterToolsByTask`）会把不在本轮
    // 白名单里的**内置**工具从模型函数清单中移除，而关键词分支只搜延迟工具 ⇒ **明明注册了
    // 却搜不到**（现场：模型查 "execute shell command bash …" 返回空 ⇒ 自述"环境无 shell
    // 工具"）。`select:` 分支本就按全量查找 ⇒ 本次使两个分支**口径一致**（均排除归档项），
    // 不再引入新的可见性缺口（被裁剪的工具名一旦被检索到，即可按名调用并由注册表解析执行）。
    const toolMatches = await searchToolsWithKeywords(
      query,
      searchableTools,
      max_results
    );
    // 技能匹配增强（2026-09-01）：模型反复用 tool_search 找技能（"zhihu 技能"、
    // "技能列表"）返回空是死循环放大器——技能不是工具（SkillTool 参数），
    // 此处按技能名/描述匹配，返回 skill:<name> 引导模型用 Skill 工具执行。
    const skillMatches = this.matchSkillNames(query, max_results);
    const matches = [...toolMatches];
    for (const s of skillMatches) {
      if (!matches.includes(s)) matches.push(s);
    }

    // A 项增强（2026-08-31）：关键词搜索空结果同样给出候选引导——与 select: 分支
    // 对齐。日志实证：模型反复 tool_search 关键词模式（skills_list/skill_view 等）
    // 连续 40+ 轮全空，缺引导是死循环放大器。
    let keywordHint = '';
    if (matches.length === 0) {
      const terms = query
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 0);
      const candidates = searchableTools
        .map((t) => t.name)
        .filter((name) => {
          const lowerName = name.toLowerCase();
          return terms.some(
            (term) => lowerName.includes(term) || term.includes(lowerName)
          );
        })
        .slice(0, 5);
      const fallback = searchableTools
        .filter((t) => !isDeferredTool(t))
        .map((t) => t.name)
        .slice(0, 10);
      const hintList = candidates.length > 0 ? candidates : fallback;
      if (hintList.length > 0) {
        keywordHint = `；可用工具示例: ${hintList.join(', ')}`;
      }
    }

    // 2026-11-23：关键词**空结果**同样给结构化诊断（与 select: 对齐）
    const keywordDiagnostics =
      toolMatches.length === 0
        ? collectKeywordDiagnostics(
            query,
            visibility,
            overrides,
            registeredNames
          )
        : [];

    // 2026-11-23：命中工具带出**描述 + 必填参数 + 本轮可见性** —— 模型无需再逐名
    // 试调即可判断"是不是我要的工具"（回应「tool_search 只回名字」的实测痛点）。
    // `matches` 里混有 `skill:<name>` 引导项（非工具）⇒ 详情只按真实工具名映射。
    const details = toolMatches
      .map((name) => searchableTools.find((t) => t.name === name))
      .filter((t): t is Tool => Boolean(t))
      .map((t) => buildToolDetail(t, visibility, context.visibleToolNames));

    // 2026-11-07（方案 §6.4）：只登记**真实工具名**（`matches` 里还混有 `skill:` 引导项）
    recordDiscoveredTools(context.sessionId, toolMatches);
    toolSearchLogger.info('tool_search:discovered', {
      sessionId: context.sessionId ?? null,
      found: toolMatches,
    });

    const keywordDiagText = keywordDiagnostics
      .map((d) => `${d.name}（${d.reason}${d.hint ? `：${d.hint}` : ''}）`)
      .join('；');

    // 2026-11-23（会话复测 P2）：关键词**裸空**也要给 reason/hint（与 select: 分支对等）。
    // 现场：搜 `xyz_abc_zzz` 只回 `matches: []`，模型无法区分"工具不存在"与"关键词不对"
    // ⇒ 反复换词直至死循环。诊断已知名字时优先沿用其 reason（如 alias / declared_unregistered）。
    const keywordMissReason =
      matches.length === 0
        ? (keywordDiagnostics[0]?.reason ?? 'no_keyword_match')
        : undefined;
    const keywordMissHint =
      matches.length === 0
        ? `${
            keywordDiagnostics[0]?.hint ??
            '没有工具名/描述命中这些关键词；可改用 select:<工具名> 精确查找，或使用工具的英文名/更具体的词'
          }${keywordHint}`
        : undefined;

    return createToolResult(
      {
        matches,
        query,
        total_deferred_tools: deferredTools.length,
        deferredToolNames: deferredTools.map((t) => t.name),
        ...(details.length > 0 ? { details } : {}),
        ...(keywordDiagnostics.length > 0
          ? { diagnostics: keywordDiagnostics }
          : {}),
        ...(keywordMissReason ? { reason: keywordMissReason } : {}),
        ...(keywordMissHint ? { hint: keywordMissHint } : {}),
      },
      {
        newMessages: [
          {
            role: 'system',
            content:
              matches.length > 0
                ? `找到 ${matches.length} 个匹配的工具: ${matches.join(', ')}`
                : `未找到匹配的工具${keywordHint}${keywordDiagText ? ` —— ${keywordDiagText}` : ''}`,
          },
        ],
      }
    );
  }

  override userFacingName(): string {
    return '工具搜索';
  }

  override getActivityDescription(
    input?: Partial<ToolSearchInput>
  ): string | null {
    if (input?.query) {
      return `搜索工具: ${input.query}`;
    }
    return '搜索工具';
  }
}

/**
 * 创建工具搜索工具实例
 */
export function createToolSearchTool(): ToolSearchTool {
  return new ToolSearchTool();
}
