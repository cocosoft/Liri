// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GraphExtractor — LLM 驱动的知识图谱实体/关系提取
 *
 * 在文档编译完成后自动调用，通过 LLM 提取实体和关系，
 * 写入 kg_edges 表。按 modelRouter.resolve('quick') 获取对话模型。
 *
 * 降级策略：
 *   - quick 任务未配置模型 → 跳过（WARNING 日志）
 *   - LLM 调用失败 → 跳过该文档，不阻塞编译管线（WARNING 日志）
 *   - 供应商余额/配额不足 → 上抛给调用方整批快速失败（批次级故障，非单文档问题）
 */

import { getKnowledgeRuntime } from '../runtime';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { KnowledgeGraph } from './KnowledgeGraph';
import { normalizeRelationType } from './ontology';
import {
  callKnowledgeLlm,
  isKnowledgeLlmBudgetExceededError,
} from '../llmCall';
import { extractJsonObjectText } from '../llmJson';
import type { SchemaContainer } from '../schema/SchemaLoader';
import type { AIMessage, AIService } from '@openliri/infra/utils/aiContract';
import { AIMessageRole } from '@openliri/infra/utils/aiContract';
// 内存画像（2026-09-02 排查"会话中断/内存尖峰"用，MEM_PROFILE=1 才采样）
import { memProfile } from '@openliri/infra/monitoring/memProfile';

const logger = getLogger('knowledge:graph:extract');

/** 提取结果 */
export interface ExtractionResult {
  entities: Array<{ id: string; type: string; description: string }>;
  edges: Array<{
    from: string;
    to: string;
    type: string;
    description: string;
    strength: number;
  }>;
}

/**
 * 图谱 schema 约束（K2 本体驱动，opt-in）
 * 仅当调用方显式传入 schema（用户放置 entities.yaml/edges.yaml）时启用白名单；
 * 未传 schema 时保持自由提取，既有 2196 条自由边不受影响。
 */
type GraphSchema = {
  entities: SchemaContainer['entities'];
  edges: SchemaContainer['edges'];
};

/** 构建 schema 白名单描述文本 */
function buildSchemaConstraint(
  schema: GraphSchema | undefined,
  domain: string
): string {
  if (!schema) return '';

  const lines: string[] = [];
  lines.push(`文档领域：${domain}`);
  if (schema.entities.size > 0) {
    const kinds = Array.from(schema.entities.values())
      .map((e) => `  - ${e.kind}（${e.displayName}）：${e.description}`)
      .join('\n');
    lines.push('允许的实体类型（只能输出这些 type）：\n' + kinds);
  }
  if (schema.edges.size > 0) {
    const types = Array.from(schema.edges.values())
      .map(
        (e) =>
          `  - ${e.type}（${e.displayName}）：${e.endpoints?.from ?? '*'} → ${e.endpoints?.to ?? '*'}`
      )
      .join('\n');
    lines.push(
      '允许的关系类型（只能输出这些 type，并遵守端点约束）：\n' + types
    );
  }
  if (schema.entities.size > 0 || schema.edges.size > 0) {
    lines.push(
      `实体 ID 请使用统一格式 "${domain}:{实体类型}:{短横线slug}"（如 ${domain}:concept:ontology）`
    );
  }
  return lines.join('\n\n');
}

/**
 * 构建提取 Prompt
 */
function buildExtractionPrompt(
  content: string,
  domain: string,
  schema?: GraphSchema
): string {
  return `你是一个知识图谱构建助手。请从以下文档内容中提取关键实体和它们之间的关系。

${buildSchemaConstraint(schema, domain)}

规则：
1. 实体应包含唯一 ID、类型和简短描述
2. 关系应包含源实体 ID、目标实体 ID、关系类型、描述和强度(1-10)
3. 只提取明确出现的信息，不要推测
4. 存在 schema 约束时，实体 type 与关系 type 必须属于白名单，否则跳过该条

请以 JSON 格式返回：
{
  "entities": [{ "id": "实体ID", "type": "实体类型", "description": "简短描述" }],
  "edges": [{ "from": "源ID", "to": "目标ID", "type": "关系类型", "description": "关系描述", "strength": 1-10 }]
}

文档内容：
${content.slice(0, 8000)}`;
}

/**
 * schema 白名单后置过滤（K2，opt-in）
 * - 实体 type 不在白名单 → 丢弃并计数
 * - 关系 type 不在白名单 → 丢弃并计数
 * - 关系端点 ID 可解析为 {domain}:{kind}:{slug} 且 kind 与 schema.endpoints 不符 → 丢弃
 * - 端点 ID 不可解析（历史自由格式）→ 保留（防回归）
 */
function applySchemaFilter(
  extracted: ExtractionResult,
  schema: GraphSchema | undefined
): { result: ExtractionResult; droppedEntities: number; droppedEdges: number } {
  if (!schema)
    return { result: extracted, droppedEntities: 0, droppedEdges: 0 };

  const knownKinds =
    schema.entities.size > 0 ? new Set(schema.entities.keys()) : null;
  const knownEdgeTypes =
    schema.edges.size > 0 ? new Set(schema.edges.keys()) : null;

  let droppedEntities = 0;
  let droppedEdges = 0;

  const entities = knownKinds
    ? extracted.entities.filter((e) => {
        if (knownKinds.has(e.type)) return true;
        droppedEntities++;
        return false;
      })
    : extracted.entities;

  // 关系名先规范化（works_at → works_for），再与 schema 白名单匹配；
  // 仅实体 schema（edges 为空）时保留全部关系，不因缺少关系白名单整批丢弃。
  const normalizedEdges = extracted.edges.map((edge) => ({
    ...edge,
    type: normalizeRelationType(edge.type),
  }));
  const edges = normalizedEdges.filter((edge) => {
    if (!knownEdgeTypes) return true;
    if (!knownEdgeTypes.has(edge.type)) {
      droppedEdges++;
      return false;
    }
    const edgeSchema = schema.edges.get(edge.type);
    if (!edgeSchema) return true;
    const fromParsed = KnowledgeGraph.parseEntityId(edge.from);
    const toParsed = KnowledgeGraph.parseEntityId(edge.to);
    // issue #2276：畸形 schema 缺 endpoints 时按通配 * 处理，不抛错丢弃整页
    const expectedFrom = edgeSchema.endpoints?.from ?? '*';
    const expectedTo = edgeSchema.endpoints?.to ?? '*';
    // 端点不可解析视为历史自由格式，跳过端点校验
    if (
      fromParsed &&
      expectedFrom !== '*' &&
      fromParsed.kind !== expectedFrom
    ) {
      droppedEdges++;
      return false;
    }
    if (toParsed && expectedTo !== '*' && toParsed.kind !== expectedTo) {
      droppedEdges++;
      return false;
    }
    return true;
  });

  return {
    result: { entities, edges },
    droppedEntities,
    droppedEdges,
  };
}

/**
 * 从文档自动提取实体和关系
 *
 * @param aiService AI 服务实例
 * @param knowledgeGraph 知识图谱实例
 * @param content 文档内容
 * @param domain 所属域
 */
export async function extractGraph(
  aiService: AIService,
  knowledgeGraph: KnowledgeGraph,
  content: string,
  domain: string,
  schema?: GraphSchema
): Promise<ExtractionResult | null> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('knowledge.graph.extract', {
    'knowledge.graph.domain': domain,
    'knowledge.graph.schema': schema ? 'constrained' : 'freeform',
  });

  try {
    // 1. 通过 ModelRouter 获取模型配置
    const modelName = getKnowledgeRuntime().resolveModel('quick');
    if (!modelName) {
      logger.warn('图谱提取跳过：未配置 quick 任务模型');
      span?.setAttribute('knowledge.graph.skipped', 'not_configured');
      return null;
    }

    // 2. 构建 Prompt 并调用 LLM（schema 白名单在 prompt 内联）
    const prompt = buildExtractionPrompt(content, domain, schema);
    const messages: AIMessage[] = [
      {
        role: AIMessageRole.SYSTEM,
        content: prompt,
        timestamp: Date.now(),
      },
      {
        role: AIMessageRole.USER,
        content: '请提取实体和关系',
        timestamp: Date.now(),
      },
    ];

    logger.info('图谱提取中', { domain, contentLength: content.length });

    // 内存画像（MEM_PROFILE=1）：LLM 提取前采样（图谱后台任务与用户 agentic
    // 任务并发是 RSS 尖峰候选之一）
    memProfile('graph-extract:llm', { domain, contentLength: content.length });

    // 3. 调用 LLM 并解析 JSON（长文档输出易被 max_tokens 截断导致解析失败，
    //    失败时翻倍 max_tokens 重试一次，提高提取成功率）
    let extracted: ExtractionResult | null = null;
    let maxTokens = 8192;
    for (let attempt = 1; attempt <= 2 && !extracted; attempt++) {
      const response = await callKnowledgeLlm(
        aiService,
        messages,
        modelName,
        { max_tokens: maxTokens },
        'knowledge:graph'
      );
      const rawOutput = response.content.trim();
      const jsonText = extractJsonObjectText(rawOutput);
      if (!jsonText) {
        if (attempt < 2) {
          maxTokens *= 2;
          logger.warn('图谱提取 JSON 不完整，翻倍 max_tokens 重试', {
            attempt,
            maxTokens,
          });
          continue;
        }
        logger.warn('图谱提取失败：无法解析 JSON', {
          rawPreview: rawOutput.slice(0, 200),
        });
        return null;
      }
      try {
        extracted = JSON.parse(jsonText) as ExtractionResult;
      } catch (err) {
        if (attempt < 2) {
          maxTokens *= 2;
          logger.warn('图谱提取 JSON 解析失败，翻倍 max_tokens 重试', {
            attempt,
            maxTokens,
            error: (err as Error).message,
          });
          continue;
        }
        logger.warn('图谱提取失败，跳过该文档', {
          error: (err as Error).message,
          domain,
        });
        otel.recordError(span, err as Error);
        return null;
      }
    }
    // 内存画像（MEM_PROFILE=1）：LLM 提取完成（rawOutput 大字符串释放前）
    memProfile('graph-extract:done', { domain });
    if (!extracted) return null;

    // 3.5 schema 白名单后置过滤（K2 opt-in）：丢弃白名单外实体/关系并计数
    const {
      result: filtered,
      droppedEntities,
      droppedEdges,
    } = applySchemaFilter(extracted, schema);
    const keptEntities = filtered.entities ?? [];
    const keptEdges = filtered.edges ?? [];

    // 4. 写入 kg_edges 表
    let edgeCount = 0;
    for (const edge of keptEdges) {
      await knowledgeGraph.addEdge({
        from: edge.from,
        to: edge.to,
        type: edge.type,
        direction: 'directed',
        domain,
        attributes: {
          description: edge.description,
          strength: edge.strength,
        } as Record<string, unknown>,
      });
      edgeCount++;
    }

    span?.setAttribute('knowledge.graph.entity_count', keptEntities.length);
    span?.setAttribute('knowledge.graph.edge_count', edgeCount);
    if (schema) {
      span?.setAttribute('knowledge.graph.dropped_entities', droppedEntities);
      span?.setAttribute('knowledge.graph.dropped_edges', droppedEdges);
    }
    logger.info('图谱提取完成', {
      domain,
      entities: keptEntities.length,
      edges: edgeCount,
      schema: schema ? 'constrained' : 'freeform',
      droppedEntities,
      droppedEdges,
    });

    return { entities: keptEntities, edges: keptEdges };
  } catch (err) {
    // 供应商余额/配额不足、知识库 LLM 预算耗尽属于**批次级**故障：所有后续文档
    // 同样注定失败 ⇒ 上抛让调用方整批快速失败（否则每个文档各失败一次、各刷一条
    // warn；真机一次编译 43 条）。其余错误仍按"跳过该文档"降级，不阻塞编译管线。
    if (
      isKnowledgeLlmBudgetExceededError(err) ||
      getKnowledgeRuntime().isInsufficientBalanceError(err)
    ) {
      otel.recordError(span, err as Error);
      throw err;
    }
    logger.warn('图谱提取失败，跳过该文档', {
      error: (err as Error).message,
      domain,
    });
    otel.recordError(span, err as Error);
    return null;
  } finally {
    otel.endSpanSafe(span);
  }
}

/** 兼容类形式的导出（用于构造函数注入场景） */
export class GraphExtractor {
  private schema?: GraphSchema;

  constructor(
    private aiService: AIService,
    private knowledgeGraph: KnowledgeGraph,
    schema?: GraphSchema
  ) {
    this.schema = schema;
  }

  async extract(
    content: string,
    domain: string
  ): Promise<ExtractionResult | null> {
    return extractGraph(
      this.aiService,
      this.knowledgeGraph,
      content,
      domain,
      this.schema
    );
  }

  /** 查询指定域是否已存在图谱数据（用于判断是否需要全量构建） */
  async hasDomainEdges(domain: string): Promise<boolean> {
    const edges = await this.knowledgeGraph.queryEdges({ domain, limit: 1 });
    return edges.length > 0;
  }
}
