// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * noteCaptureLlm — 笔记自动沉淀的可选 LLM 结构化抽取（Task 5）
 *
 * 仅在 `notes.autoCapture.enabled` 与 `notes.autoCapture.useLlm` 同时开启时使用：
 * - 角色模型：`generator`（未配置 ⇒ 返回空数组，不捕获、不报错）；
 * - 流式聚合正文（思考模型非流可能返回空响应，与 verifierModel 同构）；
 * - 只接受 JSON 数组 `[{ title, content }]`，最多 3 条；解析失败返回空数组；
 * - 密钥脱敏、去重、整合、保留淘汰仍由 NoteCaptureHook 统一处理。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type {
  NoteCaptureInput,
  NoteExtractorCandidate,
} from '@openliri/hooks/postSampling/NoteCaptureHook';

const logger = getLogger('chat:manager:noteCaptureLlm');

const MAX_LLM_CANDIDATES = 3;

export function parseNoteExtraction(raw: string): NoteExtractorCandidate[] {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: NoteExtractorCandidate[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { title?: unknown; content?: unknown };
      if (typeof record.content !== 'string') continue;
      const content = record.content.trim();
      if (!content) continue;
      const title =
        typeof record.title === 'string' && record.title.trim().length > 0
          ? record.title.trim().slice(0, 80)
          : undefined;
      result.push({ content, ...(title ? { title } : {}) });
      if (result.length >= MAX_LLM_CANDIDATES) break;
    }
    return result;
  } catch {
    // @ignore-catch — 非法 JSON 视为本轮无可沉淀内容
    return [];
  }
}

export async function extractNotesWithLlm(
  input: NoteCaptureInput
): Promise<NoteExtractorCandidate[]> {
  try {
    const aiOps = await getCoreAPI().getAiOpsPort();
    const modelId = await aiOps.resolveRoleModel('generator');
    if (!modelId) {
      logger.debug('笔记 LLM 抽取：未配置 generator 角色模型，跳过');
      return [];
    }
    const service = await aiOps.createAiService({
      defaultModel: '',
      apiKey: '',
    });
    const messages = [
      {
        role: 'system',
        content: [
          '你是笔记整理助手。判断本轮对话是否包含值得长期保存的事实、结论或约定。',
          '只输出 JSON 数组，每项形如 {"title":"简短标题","content":"Markdown 正文"}。',
          '不要包含密钥、口令或令牌。没有值得保存的内容时输出 []。最多 3 条。',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `用户：${input.userContent}\n\n助手：${input.assistantContent}`,
      },
    ];
    const generator = service.stream(messages as never, modelId, {
      max_tokens: 1200,
    });
    let raw = '';
    for await (const chunk of generator) {
      const content = (chunk as { content?: unknown })?.content;
      if (typeof content === 'string') raw += content;
    }
    return parseNoteExtraction(raw);
  } catch (error) {
    logger.warn('笔记 LLM 抽取失败，跳过本轮自动沉淀', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
