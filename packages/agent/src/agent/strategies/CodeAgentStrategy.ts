/**
 * 代码代理策略
 */

import { BaseAgentStrategy } from './agentStrategy';
import type { AgentTask, AgentResponse, AgentContext } from '../models/types';
import { AgentState } from '../models/types';
import { AIMessageRole } from '@openliri/infra/utils/aiContract';
import { getAiService } from '../llm/aiServiceAccess';
import { assembleSystemPrompt } from '@openliri/service/services/prompt/PromptAssembler';

/**
 * 代码代理策略
 */
export class CodeAgentStrategy extends BaseAgentStrategy {
  constructor() {
    super('code', '代码代理策略，专注于代码编写、调试和优化');
  }

  async execute(
    task: AgentTask,
    context: AgentContext
  ): Promise<AgentResponse> {
    const strategyExtra = `## 策略说明\n\n你是一个代码专家助手，专注于代码编写、调试和优化。\n\n能力范围：\n- 编写高质量代码\n- 调试和修复错误\n- 代码审查和优化\n- 解释代码逻辑\n- 生成测试用例\n- 提供重构建议\n\n使用工具时，明确指定工具名称和参数。`;

    const systemPrompt = await assembleSystemPrompt({
      strategyExtra,
      mode: context.promptMode,
    });
    const userMessage = this.buildUserMessage(task);

    const messages = [
      { role: AIMessageRole.SYSTEM, content: systemPrompt },
      { role: AIMessageRole.USER, content: userMessage },
    ];

    const aiResponse = await getAiService().generate(messages, context.model, {
      temperature: 0.2,
      max_tokens: context.maxTokens,
      tools: this.buildToolDefinitions(context),
    });

    // E1：统一处理原生 tool_calls（此前与 General/Plan 不一致，工具注入但结果被丢弃）
    if (aiResponse.tool_calls && aiResponse.tool_calls.length > 0) {
      try {
        const toolResults = await this.executeToolCalls(
          aiResponse.tool_calls,
          context
        );
        const finalResponse = await this.generateWithToolResults(
          messages,
          context,
          aiResponse.content,
          aiResponse.tool_calls,
          toolResults
        );
        if (finalResponse) return finalResponse;
      } catch (error) {
        return {
          id: aiResponse.id,
          taskId: task.id,
          content: `Error: ${(error as Error).message}`,
          status: AgentState.FAILED,
          error: (error as Error).message,
          timestamp: Date.now(),
        };
      }
    }

    return {
      id: aiResponse.id,
      taskId: task.id,
      content: aiResponse.content,
      status: AgentState.COMPLETED,
      usage: aiResponse.usage
        ? {
            promptTokens: aiResponse.usage.prompt_tokens,
            completionTokens: aiResponse.usage.completion_tokens,
            totalTokens: aiResponse.usage.total_tokens,
          }
        : undefined,
      timestamp: Date.now(),
      finishReason: aiResponse.finish_reason,
    };
  }
}
