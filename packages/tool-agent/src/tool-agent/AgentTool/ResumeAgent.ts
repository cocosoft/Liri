import { join, resolve, sep } from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
// B2-3（2026-09-23）：恢复指示文案的唯一来源（原为本文件内的硬编码，Spec §5.3.1 #3）
import { CONTINUATION_TEMPLATES } from '@openliri/infra/constants/goalTemplates';

const logger = getLogger('tools:AgentTool:resumeAgent');

/** #2369：严格校验 agentId 并确保解析后路径位于 agents 根内 */
function resolveAgentDir(agentId: string): string | null {
  if (
    typeof agentId !== 'string' ||
    agentId.trim().length === 0 ||
    agentId === '.' ||
    agentId === '..' ||
    /[\\/\0]/.test(agentId) ||
    agentId.includes('..')
  ) {
    return null;
  }
  const agentsRoot = resolve(resolvePyappHome(), 'agents');
  const dir = resolve(agentsRoot, agentId);
  if (dir !== agentsRoot && !dir.startsWith(agentsRoot + sep)) return null;
  return dir;
}

export type ResumeAgentInput = {
  agentId: string;
  prompt: string;
  model?: string;
  maxTurns?: number;
};

export type ResumeAgentResult = {
  agentId: string;
  description: string;
  status: 'resumed' | 'failed';
  error?: string;
};

export type ResumeAgentCallback = {
  onProgress?: (message: string) => void;
  onComplete?: (result: ResumeAgentResult) => void;
  onError?: (error: Error) => void;
};

async function readAgentTranscript(
  agentId: string
): Promise<Array<{ role: string; content: string }> | null> {
  try {
    const agentDir = resolveAgentDir(agentId);
    if (!agentDir) return null;
    const { existsSync, readFileSync } = await import('fs');
    const transcriptPath = join(agentDir, 'conversation.json');
    if (!existsSync(transcriptPath)) {
      return null;
    }
    const content = readFileSync(transcriptPath, 'utf-8');
    return JSON.parse(content) as Array<{ role: string; content: string }>;
  } catch (err) {
    handleError(err, {
      module: 'tools:AgentTool:resumeAgent',
      action: 'readTranscript',
    });
    return null;
  }
}

async function readAgentMetadata(
  agentId: string
): Promise<Record<string, unknown> | null> {
  try {
    const agentDir = resolveAgentDir(agentId);
    if (!agentDir) return null;
    const { existsSync, readFileSync } = await import('fs');
    const metaPath = join(agentDir, 'meta.json');
    if (!existsSync(metaPath)) {
      return null;
    }
    const content = readFileSync(metaPath, 'utf-8');
    return JSON.parse(content) as Record<string, unknown>;
  } catch (err) {
    handleError(err, {
      module: 'tools:AgentTool:resumeAgent',
      action: 'readMetadata',
    });
    return null;
  }
}

function reconstructSystemPrompt(
  originalPrompt: string,
  resumeContext: string
): string {
  return `${originalPrompt}

=== RESUME CONTEXT ===
This agent was previously paused. Below is the context from the prior execution:

${resumeContext}

${CONTINUATION_TEMPLATES.resume_agent}
=== END RESUME CONTEXT ===`;
}

function formatTranscriptContext(
  messages: Array<{ role: string; content: string }>,
  maxMessages = 30
): string {
  const recent = messages.slice(-maxMessages);
  return recent
    .map((m) => {
      const prefix = m.role === 'user' ? 'User' : 'Assistant';
      const content = m.content.slice(0, 500);
      return `${prefix}: ${content}`;
    })
    .join('\n\n');
}

export async function resumeAgent(
  input: ResumeAgentInput,
  callbacks?: ResumeAgentCallback
): Promise<ResumeAgentResult> {
  const { agentId, prompt } = input;

  callbacks?.onProgress?.(`Reading transcript for agent ${agentId}...`);

  const [transcript, _metadata] = await Promise.all([
    readAgentTranscript(agentId),
    readAgentMetadata(agentId),
  ]);

  if (!transcript) {
    const error = `No transcript found for agent ID: ${agentId}`;
    callbacks?.onError?.(new Error(error));
    return {
      agentId,
      description: prompt,
      status: 'failed',
      error,
    };
  }

  callbacks?.onProgress?.('Reconstructing conversation context...');
  callbacks?.onProgress?.('Resuming agent execution...');

  // #2368：导出 API 尚未接入真实续跑引擎，禁止在未执行工作时返回 resumed 假成功
  const error =
    'resumeAgent 续跑执行尚未实现：未调用子代理引擎执行 prompt/model/transcript；请使用 resume_agent 控制面工具或等待后续实现';
  const result: ResumeAgentResult = {
    agentId,
    description: prompt,
    status: 'failed',
    error,
  };
  callbacks?.onError?.(new Error(error));
  return result;
}

export async function canResumeAgent(agentId: string): Promise<boolean> {
  const transcript = await readAgentTranscript(agentId);
  return transcript !== null && transcript.length > 0;
}

export async function getAgentResumeSummary(agentId: string): Promise<{
  canResume: boolean;
  messageCount: number;
  lastActivity?: string;
}> {
  const transcript = await readAgentTranscript(agentId);
  if (!transcript) {
    return { canResume: false, messageCount: 0 };
  }

  const lastMessage = transcript[transcript.length - 1];
  return {
    canResume: true,
    messageCount: transcript.length,
    lastActivity: lastMessage
      ? `${lastMessage.role}: ${lastMessage.content.slice(0, 80)}`
      : undefined,
  };
}
