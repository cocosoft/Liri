import {
  getRegisteredSections,
  resolveSystemPromptSections,
  setSectionCacheLocale,
  CACHE_BOUNDARY,
  type SystemPromptSection,
  localToolUseSection,
} from '@openliri/infra/constants';
// 2026-10-01 D-214（子批 E，`services -> ai` 倒挂收口）：原静态导入 app 层 `@modules/ai`
// 的 4 个符号（`buildSystemPrompt` · `modelManager` · `providerRegistry` · `estimateTokens`
// + 类型 `SystemPromptContext`）⇒ 改经 **服务层端口** `getCoreAPI().getAiOpsPort()`
// （service→service 合法；⚠️ 4 个能力在 app 侧是**同步**的 ⇒ 端口方法亦同步，
// 在**异步入口**取一次句柄后**显式下传**给同步 helper —— 方案 A）。
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { AiOpsPort, SystemPromptContextDto } from '../../ports/aiOpsPorts';
import { getRuntimeConfig } from '@openliri/infra/config';
import { providerPromptRegistry } from './ProviderPromptPlugin';
import { getLogger } from '@openliri/infra/monitoring';
import { setCurrentSessionContext } from './MemoryPromptProvider';
import type { MemorySessionContext } from '@openliri/infra/memory/types/SessionContext';
import { generatePromptReport, formatPromptReport } from './SystemPromptReport';
import { resolveConfiguredLanguage } from '@openliri/infra/system/i18n/languageProfiles';
import { resolvePrompt, getPromptAppendices } from './PromptVersionManager';
import {
  generateDiagnosticsReport,
  type DiagnosticsReport,
} from './DiagnosticsReport';
import type { PromptMode } from './types';
export type { PromptMode };
// P0-2（提示词分层治理）：声明式层/可见性元数据（替代 CORE/CONVERSATION/LOCAL 手工 Set）
import { isSectionVisibleIn, getSectionLayer } from './promptSectionLayers';

/**
 * CoreAPI 端口（P30）。
 *
 * 原为 `import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl'`（app 层 `runtime`）。
 * `services` 迁入 `packages/service` 后该**运行期**依赖会把 app 源码整条拉进包程序
 * （连锁 TS2307），改道包外又违反 service 包边界（R8）⇒ 与 P6/P25 同口径反转依赖：
 * 包内只留注入点，实现由 app 启动期提供（`bootstrap/preflight.ts`）。
 */
export interface PromptCoreApiPort {
  getAiOpsPort(): Promise<AiOpsPort>;
}

let coreApiProvider: (() => PromptCoreApiPort) | null = null;

/** 由 app 启动期注入（传 `() => getCoreAPI()`） */
export function setPromptCoreApiProvider(
  provider: () => PromptCoreApiPort
): void {
  coreApiProvider = provider;
}

function requireCoreApi(): PromptCoreApiPort {
  if (!coreApiProvider) {
    throw new AppError(
      '提示词组装缺少 CoreAPI 端口注入（启动期未接线）',
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.HIGH
    );
  }
  return coreApiProvider();
}

const logger = getLogger('prompt:assembler');

/** P3-11: 最近一次诊断报告缓存 */
let _lastDiagnosticsReport: DiagnosticsReport | null = null;

/** P3-11: 获取最近一次诊断报告 */
export function getLastDiagnosticsReport(): DiagnosticsReport | null {
  return _lastDiagnosticsReport;
}

// P0-2（提示词分层治理）：CORE/CONVERSATION/LOCAL 三套手工白名单 Set 已删除，
// 段落可见性统一收敛到 promptSectionLayers.ts 声明式元数据（isSectionVisibleIn）。

export interface AssembleOptions {
  sections?: SystemPromptSection[];
  strategyExtra?: string;
  systemPromptContext?: SystemPromptContextDto;
  mode?: PromptMode;
  providerId?: string;
  sessionContext?: MemorySessionContext;
  /** P0-1（提示词分层治理）：调用方按场景附加的动态段（如 currentGoal/sessionMemory/
   * contextKeepRules/imageContext）。跳过 mode 白名单过滤、恒按 cacheBreak 进入
   * stable/dynamic 分区，并纳入 SystemPromptReport/DiagnosticsReport（账本真实）。 */
  extraDynamicSections?: SystemPromptSection[];
  /** P1（提示词分层治理）：动态注册段 token 预算。resolve 后若动态段总成本超预算，
   * 按层(L3→L2)结构性降级丢弃低价值段（extra 豁免、L0/L1 豁免），避免整串字节截断。
   * 缺省回退环境变量 PROMPT_DYNAMIC_BUDGET_TOKENS；两者都缺省 = 不裁剪（保持现状）。 */
  dynamicBudgetTokens?: number;
  /** C-2/C-4（2026-10-18）：本次组装的 locale（如 'zh-CN' / 'en-US'）。
   * 缺省（不传）⇒ 读用户显式配置 `config.language`（`resolveConfiguredLanguage`）；
   * 再缺省 ⇒ 'zh-CN' 源语言。**不含**系统 locale / 内容检测 —— 提示词语言只由显式配置决定，
   * 否则会随机器或消息内容抖动，破坏 provider 端 prompt cache。
   * 驱动 sectionCache key 前缀与六级链的 locale 子目录。 */
  locale?: string;
  /**
   * TR-12-B（2026-09-22）：逐段解析结果透出（可选）。
   *
   * 用于 `RequestSnapshotService` 落"模型输入快照" —— 让"模型当时看到的系统提示词"
   * 可从事件重建（project_rules §1.6 红线）。`contents[i]` 对应 `sections[i]`，
   * `null` = 该段本轮为空（不参与快照）。
   *
   * 用回调而非改返回类型：现有调用方零影响（CS03／PY_APP §3 外科手术式修改）。
   */
  onSectionsResolved?: (
    sections: SystemPromptSection[],
    contents: (string | null)[]
  ) => void;
}

function filterSectionsByMode(
  sections: SystemPromptSection[],
  mode: PromptMode
): SystemPromptSection[] {
  // P0-2（提示词分层治理）：声明式可见性判定（promptSectionLayers.isSectionVisibleIn）
  const kept = sections.filter((s) => isSectionVisibleIn(s.name, mode));
  if (mode === 'local') {
    // 本地模型：toolUse 替换为 localToolUseSection
    // （去掉"必要时等待用户确认"，避免弱模型反复请求确认死循环）
    return kept.map((s) => (s.name === 'toolUse' ? localToolUseSection : s));
  }
  return kept;
}

/**
 * 从模型名称解析提供商。
 * CS02 FIXED: 优先从 ProviderRegistry 查询，未命中时回退到名称前缀启发式。
 */
function resolveProviderFromModel(modelName: string, ai: AiOpsPort): string {
  // 优先从 ProviderRegistry 查（DB 注册的模型都有精确的 provider）
  try {
    const resolved = ai.resolveProviderIdByModel(modelName);
    if (resolved) return resolved.id;
  } catch {
    /* ProviderRegistry 不可用时回退 */
  }

  // 回退：名称前缀启发式（仅用于未注册的临时模型名）
  logger.debug('PromptAssembler: ProviderRegistry 未命中，回退启发式', {
    modelName,
  });
  const lower = modelName.toLowerCase();
  if (
    lower.startsWith('claude-') ||
    lower.startsWith('opus') ||
    lower.startsWith('sonnet') ||
    lower.startsWith('haiku')
  )
    return 'anthropic';
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  )
    return 'openai';
  if (lower.startsWith('gemini-')) return 'google';
  if (lower.startsWith('deepseek-') || lower.includes('deepseek'))
    return 'deepseek';
  if (
    lower.includes('llama') ||
    lower.includes('mistral') ||
    lower.includes('mixtral')
  )
    return 'groq';
  return 'unknown';
}

export async function assembleSystemPrompt(
  options: AssembleOptions = {}
): Promise<string> {
  const {
    sections,
    strategyExtra,
    systemPromptContext,
    mode,
    providerId,
    sessionContext,
    extraDynamicSections,
    dynamicBudgetTokens: dynamicBudgetTokensOpt,
    locale,
  } = options;

  if (sessionContext) {
    setCurrentSessionContext(sessionContext);
  }
  // C-2：段落缓存 key 带 locale（缺省 zh-CN 与内置文本语言一致 ⇒ 行为零变化）
  // C-4：未显式传入时读用户配置 `config.language`（仅显式配置；不含系统 locale / 内容检测，
  // 避免提示词随机器或消息内容抖动而破坏 provider 端 prompt cache）
  const resolvedLocale =
    locale && locale.trim()
      ? locale.trim()
      : (resolveConfiguredLanguage() ?? 'zh-CN');
  setSectionCacheLocale(resolvedLocale);
  const resolvedMode: PromptMode = mode ?? 'full';
  // D-214（方案 A）：端口**在异步入口取一次**，再显式下传给下方同步 helper/循环
  const ai = await requireCoreApi().getAiOpsPort();

  const baseSections = sections ?? getRegisteredSections();
  const providerSections = providerPromptRegistry.applyOverrides(
    providerId,
    baseSections
  );
  const filteredSections = filterSectionsByMode(providerSections, resolvedMode);
  // P0-1（提示词分层治理）：场景附加动态段跳过 mode 白名单过滤、并入分区与报告
  const extraSections = extraDynamicSections ?? [];
  const allSections = [...filteredSections, ...extraSections];

  // P1（提示词分层治理）：动态注册段预算编排。P1.5：resolve 前基于上一轮实测成本缓存
  // （dynamicCostCache）预选跳过昂贵低价值段（compute 不执行），实测后再兜底按层丢弃。
  const dynamicBudgetTokens = resolveDynamicBudgetTokens(
    dynamicBudgetTokensOpt
  );
  const extraNames = new Set(extraSections.map((s) => s.name));
  const preDropIndexes =
    dynamicBudgetTokens !== undefined
      ? planDynamicPreDrops(allSections, extraNames, dynamicBudgetTokens)
      : new Set<number>();
  if (preDropIndexes.size > 0) {
    const skippedNames = Array.from(preDropIndexes).map((i) => {
      const s = allSections[i];
      allSections[i] = { ...s, compute: async () => null };
      return s.name;
    });
    logger.info('prompt:dynamic-budget 预算前置：跳过昂贵动态段 compute', {
      budgetTokens: dynamicBudgetTokens,
      skipped: skippedNames,
    });
  }

  const sectionResults = await resolveSystemPromptSections(allSections);

  // TR-12-B（2026-09-22）：透出逐段解析结果，供 RequestSnapshotService 落"模型输入快照"
  // （§1.6 红线）。**可选回调**：不改返回类型 ⇒ 现有调用方零影响（CS03／§3 外科手术式修改）。
  // 被预算丢弃的段其 compute 已被替换为返回 null ⇒ 下游按"空段"跳过（不产引用占位）。
  try {
    options.onSectionsResolved?.(allSections, sectionResults);
  } catch {
    // @ignore-catch — 快照透出失败不影响提示词组装主流程
  }

  // P1.5：本轮实测成本刷新缓存（被预丢段不刷新——保留旧值供下轮重新评估，
  // 避免段被"永久饿死"；预算放大或内容收敛后会重新纳入）
  if (dynamicBudgetTokens !== undefined) {
    for (let i = 0; i < allSections.length; i++) {
      const s = allSections[i];
      const content = sectionResults[i];
      if (!s.cacheBreak || extraNames.has(s.name) || !content) continue;
      dynamicCostCache.set(s.name, ai.estimateTokensOf(content));
    }
  }

  // 实测兜底：resolve 后（含预丢跳过）仍超预算则按层丢弃（与预丢并集）
  let droppedIndexes = new Set<number>(preDropIndexes);
  if (dynamicBudgetTokens !== undefined) {
    const drop = computeDynamicDrops(
      allSections,
      sectionResults,
      extraNames,
      dynamicBudgetTokens,
      ai
    );
    for (const idx of drop.droppedIndexes) droppedIndexes.add(idx);
    if (drop.droppedInfos.length > 0) {
      logger.info('prompt:dynamic-budget 超预算，按层降级丢弃动态段', {
        budgetTokens: dynamicBudgetTokens,
        dropped: drop.droppedInfos,
        savedTokens: drop.savedTokens,
      });
    }
  }
  const hasDrops = droppedIndexes.size > 0;
  const actualSections = hasDrops
    ? allSections.filter((_, i) => !droppedIndexes.has(i))
    : allSections;
  const actualResults = hasDrops
    ? sectionResults.filter((_, i) => !droppedIndexes.has(i))
    : sectionResults;

  // Liri 复查 P0a 收尾：strategyExtra（策略层注入引导，agent 路径）计入账本——
  // 作为虚拟动态段参与 debug/诊断报告（不入发送串），使"报告合计==实际发送"在
  // agent 路径同样成立。
  const strategyExtraSection: SystemPromptSection = {
    name: 'strategyExtra',
    compute: async () => strategyExtra ?? null,
    cacheBreak: true,
  };
  const reportSections = strategyExtra
    ? [...actualSections, strategyExtraSection]
    : actualSections;
  const reportResults = strategyExtra
    ? [...actualResults, strategyExtra]
    : actualResults;

  {
    const report = generatePromptReport(
      reportSections,
      reportResults,
      resolvedMode,
      ai
    );
    logger.debug(formatPromptReport(report));
  }

  const stableParts: string[] = [];
  const dynamicParts: string[] = [];

  for (let i = 0; i < actualSections.length; i++) {
    const section = actualSections[i];
    let result = actualResults[i];
    if (!result) continue;

    // C-2: 六级解析链（用户→项目→演化→包内→母语回退→内置兜底=fallback）
    result = resolvePrompt(section.name, result, resolvedLocale);

    if (section.cacheBreak) {
      dynamicParts.push(result);
    } else {
      stableParts.push(result);
    }
  }

  // P3-10: 追加外置 custom prompt
  const appendices = getPromptAppendices();
  const parts: string[] = [
    ...stableParts,
    CACHE_BOUNDARY,
    ...dynamicParts,
    ...appendices,
  ];

  const combined = parts.join('\n\n');

  let result = ai.buildSystemPromptText(combined, {
    includeModelGuidance: true,
    ...systemPromptContext,
    ...(systemPromptContext?.provider && systemPromptContext?.modelName
      ? {}
      : resolveModelContext(ai)),
  });

  if (strategyExtra) {
    result = result + '\n\n' + strategyExtra;
  }

  // P3-11: 生成诊断报告（按静态/动态/消息/工具/记忆/MCP 分类的 Token 消耗分解）
  try {
    const sectionData = actualSections.map((s, i) => ({
      name: s.name,
      content: actualResults[i] ?? '',
      cacheBreak: s.cacheBreak,
    }));
    if (strategyExtra) {
      sectionData.push({
        name: 'strategyExtra',
        content: strategyExtra,
        cacheBreak: true,
      });
    }
    // 上下文限制从环境配置获取，默认 200K
    const contextLimit =
      ((systemPromptContext as Record<string, unknown>)
        ?.contextLimit as number) ?? 200_000;
    _lastDiagnosticsReport = generateDiagnosticsReport(
      sectionData,
      0, // messages — 此处不跟踪，由调用方按需补充
      0, // toolDefs
      0, // toolResults
      0, // memoryFiles
      0, // mcpInstructions
      contextLimit
    );
    if (_lastDiagnosticsReport.suggestions.length > 0) {
      logger.debug('diagnostics:suggestions', {
        suggestions: _lastDiagnosticsReport.suggestions,
      });
    }
  } catch {
    // 诊断报告失败不阻断主流程
  }

  return result;
}

/**
 * 解析当前模型上下文（provider + modelName）
 */
function resolveModelContext(ai: AiOpsPort): {
  provider: string;
  modelName: string;
} {
  try {
    const modelName = ai.getCurrentModelId();
    const provider = resolveProviderFromModel(modelName, ai);
    return { provider, modelName };
  } catch {
    return { provider: 'unknown', modelName: 'unknown' };
  }
}

/**
 * P1.5（提示词分层治理）：动态段实测成本缓存（name → 上一轮实测 tokens）。
 * resolve 前据此预选跳过昂贵低价值段（省 compute），resolve 后刷新。
 */
const dynamicCostCache = new Map<string, number>();

/**
 * P1.5（提示词分层治理）：预算前置编排——resolve 前基于成本缓存预选跳过段。
 * - 仅当缓存有该段上一轮实测值才参与（首轮全 resolve，保守起步）
 * - 预丢顺序与 computeDynamicDrops 一致：L3→L2 + token 降序；extra/L0/L1 豁免
 * 返回应跳过 compute 的段索引；无缓存或未超预算返回空集。
 */
function planDynamicPreDrops(
  sections: SystemPromptSection[],
  extraNames: Set<string>,
  budgetTokens: number
): Set<number> {
  const layerRank = (layer: string): number =>
    layer === 'L3' ? 3 : layer === 'L2' ? 2 : layer === 'L1' ? 1 : 0;
  const candidates: Array<{ idx: number; tokens: number; rank: number }> = [];
  let estTotal = 0;
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (!s.cacheBreak || extraNames.has(s.name)) continue;
    const layer = getSectionLayer(s.name);
    const rank = layerRank(layer);
    if (rank < 2) continue; // L0/L1 豁免
    const cached = dynamicCostCache.get(s.name);
    if (cached === undefined) continue; // 首轮/无缓存：不预丢
    estTotal += cached;
    candidates.push({ idx: i, tokens: cached, rank });
  }
  if (estTotal <= budgetTokens || candidates.length === 0) return new Set();
  candidates.sort((a, b) => b.rank - a.rank || b.tokens - a.tokens);
  const preDrop = new Set<number>();
  for (const c of candidates) {
    if (estTotal <= budgetTokens) break;
    preDrop.add(c.idx);
    estTotal -= c.tokens;
  }
  return preDrop;
}

/**
 * P1（提示词分层治理）：动态注册段预算丢弃编排。
 * - 参与裁剪：cacheBreak=true 的注册动态段，且层 ∈ {L2, L3}（extra 旁路段豁免）
 * - 丢弃顺序：先按层高(L3→L2)、同层按 token 大→小（结构性降级，非字节截断）
 * 返回被丢弃段索引（供组装/报告剔除，账本保持真实）。
 */
function computeDynamicDrops(
  sections: SystemPromptSection[],
  results: Array<string | null>,
  extraNames: Set<string>,
  budgetTokens: number,
  ai: AiOpsPort
): {
  droppedIndexes: Set<number>;
  droppedInfos: Array<{ name: string; tokens: number; layer: string }>;
  savedTokens: number;
} {
  const layerRank = (layer: string): number =>
    layer === 'L3' ? 3 : layer === 'L2' ? 2 : layer === 'L1' ? 1 : 0;
  const candidates: Array<{
    idx: number;
    tokens: number;
    rank: number;
    name: string;
    layer: string;
  }> = [];
  let totalTokens = 0;
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    // 稳定段（前缀缓存）与 extra（旁路行为段）不参与丢弃
    if (!s.cacheBreak || extraNames.has(s.name)) continue;
    const content = results[i];
    if (!content) continue;
    const layer = getSectionLayer(s.name);
    const rank = layerRank(layer);
    if (rank < 2) continue; // L0/L1 豁免
    const tokens = ai.estimateTokensOf(content);
    totalTokens += tokens;
    candidates.push({ idx: i, tokens, rank, name: s.name, layer });
  }
  if (totalTokens <= budgetTokens) {
    return { droppedIndexes: new Set(), droppedInfos: [], savedTokens: 0 };
  }
  candidates.sort((a, b) => b.rank - a.rank || b.tokens - a.tokens);
  const droppedIndexes = new Set<number>();
  const droppedInfos: Array<{ name: string; tokens: number; layer: string }> =
    [];
  for (const c of candidates) {
    if (totalTokens <= budgetTokens) break;
    droppedIndexes.add(c.idx);
    droppedInfos.push({ name: c.name, tokens: c.tokens, layer: c.layer });
    totalTokens -= c.tokens;
  }
  return {
    droppedIndexes,
    droppedInfos,
    savedTokens: droppedInfos.reduce((acc, d) => acc + d.tokens, 0),
  };
}

/**
 * P1（提示词分层治理）：动态段 token 预算解析——options 优先，
 * 其次环境变量 PROMPT_DYNAMIC_BUDGET_TOKENS；两者缺省 = 不裁剪（保持现状）。
 */
function resolveDynamicBudgetTokens(explicit?: number): number | undefined {
  if (explicit !== undefined && explicit >= 0) return explicit;
  // 经统一出入口（R05-012）
  const raw = getRuntimeConfig<string>('prompt.dynamicBudgetTokens');
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
