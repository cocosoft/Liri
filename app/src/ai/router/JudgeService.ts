// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF SERVICE, CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * JudgeService — LLM Judge 分级服务
 *
 * 职责：对用户消息做四级分类（simple/medium/complex/reasoning）。
 * 优先级：本地分类钩子可用时优先本地，否则回退到云端 LLM。
 *
 * Judge 不独立管理 provider 连接——本地路径走注入的本地分类钩子，
 * 云端路径复用系统已有的 ProviderRegistry。
 */

import type { AIProvider } from '../providers/AIProvider.js';
import type { JudgeResult, JudgeCloudConfig, RouterTier } from './types.js';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import { trackUsage } from '@modules/ai';

const logger = getLogger('ai:judge');

/** 四级分类的 prompt 模板（极简，单次生成，非流式） */
const CLASSIFY_PROMPT_TEMPLATE = `你是查询复杂度分类器。请把用户消息归入以下四档之一：

- simple：问候、基础问答、时间/日期、简单命令（无需 LLM 推理）
- medium：一般对话、解释、摘要、翻译（标准 LLM 能力即可）
- complex：代码生成、分析、调试、多步推理（需要强模型）
- reasoning：深度逻辑推理、数学、架构设计、安全评审（需要最强模型）

只返回一个 JSON 对象：{"tier": "simple|medium|complex|reasoning", "confidence": 0.0-1.0}

用户消息：{MESSAGE}`;

/**
 * JudgeService 将分级决策委托给本地分类钩子或云端 LLM
 */
export class JudgeService {
  /**
   * @param classifyLocal - 本地分类函数（可选，注入式本地模型分级），可为 null
   * @param cloudJudge - 云端 Judge 配置（本地分类不可用时需要）
   * @param cloudProvider - 云端 Provider 实例（用于云端分类时的 LLM 调用）
   */
  constructor(
    private classifyLocal: ((message: string) => Promise<RouterTier>) | null,
    private cloudJudge?: JudgeCloudConfig,
    private cloudProvider?: AIProvider
  ) {}

  /**
   * 四级分类主入口
   * 优先级：本地分类钩子 > 云端 LLM > 兜底（'medium'）
   */
  async classify(message: string): Promise<JudgeResult> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ai.judge.classify', {
      'message.length': message.length,
      has_local: !!this.classifyLocal,
      has_cloud: !!(this.cloudJudge && this.cloudProvider),
    });

    // 优先级 1：本地分类钩子可用 → 委托本地模型
    if (this.classifyLocal) {
      try {
        const tier = await this.classifyLocal(message);
        logger.debug('JudgeService: 本地分类完成', { tier });
        otel.endSpanSafe(span, SpanStatusCode.OK);
        return {
          tier,
          confidence: 0.8,
          reason: '本地分类',
          source: 'local',
        };
      } catch (error) {
        await handleError(error, { module: 'ai:judge', action: 'classify' });
        logger.warning('JudgeService: 本地分类失败，回退云端', {
          error,
        });
        // fall through to cloud
      }
    }

    // 优先级 2：云端 Judge 配置 → 调云端 LLM
    if (this.cloudJudge && this.cloudProvider) {
      try {
        const result = await this.classifyCloud(message);
        otel.endSpanSafe(span, SpanStatusCode.OK);
        return result;
      } catch (error) {
        await handleError(error, {
          module: 'ai:judge',
          action: 'classifyCloud',
        });
        logger.warning('JudgeService: 云端分类失败，使用兜底', { error });
      }
    }

    // 兜底
    logger.debug('JudgeService: 无可用 Judge，使用兜底 tier=medium');
    otel.endSpanSafe(span, SpanStatusCode.OK);
    return {
      tier: 'medium',
      confidence: 0.5,
      reason: '无可用 Judge 配置，兜底 medium',
      source: 'default',
    };
  }

  /**
   * 通过云端 LLM 分类
   */
  private async classifyCloud(message: string): Promise<JudgeResult> {
    const prompt = CLASSIFY_PROMPT_TEMPLATE.replace('{MESSAGE}', message);

    const _trackStart = Date.now();
    const timeoutMs = this.cloudJudge?.timeoutMs;
    const controller = new AbortController();
    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;
    let response;
    try {
      response = await this.cloudProvider!.chat(
        [{ role: 'user', content: prompt }],
        {
          model: this.cloudJudge?.model,
          signal: controller.signal,
        }
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    trackUsage(response, {
      model: response.model || 'unknown',
      providerId: this.cloudProvider!.id,
      latencyMs: Date.now() - _trackStart,
    });

    const parsed = this.parseResponse(response.content);
    logger.debug('JudgeService: 云端分类结果', {
      tier: parsed.tier,
      confidence: parsed.confidence,
    });

    return {
      ...parsed,
      source: 'cloud',
    };
  }

  /**
   * 从响应文本中提取首个含 `tier` 的合法 JSON 对象（Issue #660）。
   * 括号配平 + 字符串/转义感知，避免贪婪正则跨多个 JSON 对象误匹配。
   */
  private extractJsonObject(content: string): Record<string, unknown> | null {
    for (
      let start = content.indexOf('{');
      start !== -1;
      start = content.indexOf('{', start + 1)
    ) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = start; i < content.length; i++) {
        const ch = content[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try {
              const parsed: unknown = JSON.parse(content.slice(start, i + 1));
              if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed) &&
                'tier' in (parsed as Record<string, unknown>)
              ) {
                return parsed as Record<string, unknown>;
              }
            } catch {
              // 非合法 JSON 候选：继续尝试后续 `{`
            }
            break;
          }
        }
      }
    }
    return null;
  }

  /**
   * 解析 LLM 返回的 JSON
   */
  private parseResponse(content: string): {
    tier: RouterTier;
    confidence: number;
    reason: string;
  } {
    const parsed = this.extractJsonObject(content);
    if (!parsed) {
      // JSON 解析失败：按关键词启发式兜底
      return {
        tier: this.heuristicClassify(content),
        confidence: 0.5,
        reason: 'Judge 响应解析失败，使用启发式兜底',
      };
    }

    const tier = this.normalizeTier(parsed.tier);
    const rawConfidence = parsed.confidence;
    const confidence =
      typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
        ? Math.min(1, Math.max(0, rawConfidence))
        : 0.7;
    return {
      tier,
      confidence,
      reason: `LLM Judge 分类: ${tier}`,
    };
  }

  /**
   * 归一化 tier 值
   */
  private normalizeTier(tier: unknown): RouterTier {
    const normalized =
      typeof tier === 'string' ? tier.toLowerCase().trim() : '';
    if (['simple', 'medium', 'complex', 'reasoning'].includes(normalized)) {
      return normalized as RouterTier;
    }
    return 'medium';
  }

  /**
   * 启发式分类（JSOn 解析失败的极端情况）
   */
  private heuristicClassify(content: string): RouterTier {
    const lower = content.toLowerCase();
    if (lower.includes('simple')) return 'simple';
    if (lower.includes('reasoning')) return 'reasoning';
    if (lower.includes('complex')) return 'complex';
    return 'medium';
  }
}
