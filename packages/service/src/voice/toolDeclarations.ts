/**
 * 工具声明映射：将内部 Tool 列表映射为语音会话/命令路由可见的 JSON Schema 声明。
 */
import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import type { VoiceToolDeclaration } from './types';

export function buildVoiceToolDeclarations(
  tools: Tool[]
): VoiceToolDeclaration[] {
  return tools.map((t) => {
    const required = t.params.filter((p) => p.required).map((p) => p.name);
    return {
      name: t.name,
      description: t.description,
      parameters: {
        type: 'object',
        properties: t.params.reduce(
          (acc, p) => {
            acc[p.name] = {
              type: p.type,
              description: p.description,
              ...(p.enum ? { enum: p.enum } : {}),
            };
            return acc;
          },
          {} as Record<string, unknown>
        ),
        ...(required.length > 0 ? { required } : {}),
      },
    };
  });
}
