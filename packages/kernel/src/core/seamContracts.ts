/**
 * K2-0：capability seam 契约壳（零 I/O、零上层依赖）。
 *
 * 只定义 tools / llm / agent / session 四个最小契约与 capability key；
 * 现有实现通过 provider 适配器接入，旧 API 与行为保持不变。
 */

import { type CapabilityKey, defineCapability } from './capabilitySeam';

export type FailureKind =
  | 'tool_failure'
  | 'env_unavailable'
  | 'invalid_args'
  | 'permission_denied'
  | 'timeout'
  | 'cancelled'
  | 'workspace_escape';

export interface ToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly riskClass?: string;
}

export interface ToolInvocation {
  readonly name: string;
  readonly input: unknown;
  readonly sessionId?: string;
  readonly callId?: string;
  readonly signal?: AbortSignal;
}

export interface ToolSeamResult {
  readonly status: 'success' | 'failure';
  readonly data?: unknown;
  readonly output?: string;
  readonly error?: string;
  readonly failureKind?: FailureKind;
}

export interface ToolSeam {
  list(): readonly ToolDescriptor[];
  execute(invocation: ToolInvocation): Promise<ToolSeamResult>;
}

export interface LlmMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
}

export interface LlmRequest {
  readonly messages: readonly LlmMessage[];
  readonly model: string;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export type LlmStreamEvent =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool_call';
      readonly id: string;
      readonly name: string;
      readonly arguments: unknown;
    }
  | { readonly type: 'done'; readonly finishReason?: string }
  | {
      readonly type: 'error';
      readonly message: string;
      readonly retryable?: boolean;
    };

export interface LlmSeam {
  stream(request: LlmRequest): AsyncIterable<LlmStreamEvent>;
}

export interface AgentCreateRequest {
  readonly sessionId?: string;
  readonly parentId?: string;
  readonly preset?: string;
}

export interface AgentRunRequest {
  readonly input: string;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}

export interface AgentResult {
  readonly sessionId: string;
  readonly output: string;
  readonly status: 'completed' | 'failed' | 'cancelled';
}

export interface AgentHandle {
  readonly id: string;
  run(request: AgentRunRequest): Promise<AgentResult>;
  abort(reason?: string): Promise<void>;
}

export interface AgentSeam {
  create(request?: AgentCreateRequest): Promise<AgentHandle>;
  resume(sessionId: string): Promise<AgentHandle>;
  get(agentId: string): AgentHandle | undefined;
}

export interface SessionEventInput {
  readonly type: string;
  readonly payload: unknown;
}

export interface SessionEventRecord extends SessionEventInput {
  readonly seq: number;
  readonly at: number;
}

export interface SessionProjection<TState> {
  readonly name: string;
  initial: TState;
  fold(state: TState, event: SessionEventRecord): TState;
}

export interface SessionSeam {
  append(sessionId: string, event: SessionEventInput): SessionEventRecord;
  events(sessionId: string): readonly SessionEventRecord[];
  project<TState>(
    sessionId: string,
    projection: SessionProjection<TState>
  ): TState;
  subscribe(
    sessionId: string,
    listener: (event: SessionEventRecord) => void
  ): () => void;
}

export const TOOLS_SEAM: CapabilityKey<ToolSeam> =
  defineCapability<ToolSeam>('seam.tools');
export const LLM_SEAM: CapabilityKey<LlmSeam> =
  defineCapability<LlmSeam>('seam.llm');
export const AGENT_SEAM: CapabilityKey<AgentSeam> =
  defineCapability<AgentSeam>('seam.agent');
export const SESSION_SEAM: CapabilityKey<SessionSeam> =
  defineCapability<SessionSeam>('seam.session');

export const SEAM_CAPABILITIES = {
  tools: TOOLS_SEAM,
  llm: LLM_SEAM,
  agent: AGENT_SEAM,
  session: SESSION_SEAM,
} as const;
