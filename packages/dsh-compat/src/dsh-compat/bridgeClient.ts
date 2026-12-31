/** DSH bridge 客户端：访问嵌入运行时内 `@openliri/dsh-bridge` 暴露的受令牌保护回环端点。 */

import { DshCompatError } from './errors';

export interface DshBridgeToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface DshBridgeSkillSummary {
  name: string;
  description: string;
  path?: string;
  whenToUse?: string;
  invocation?: unknown;
  source?: string;
  provider?: string;
}

export interface DshBridgeSkillDefinition extends DshBridgeSkillSummary {
  content: string;
}

export interface DshBridgeCommandDescriptor {
  name: string;
  description?: string;
  input?: Record<string, unknown>;
}

export interface DshBridgeSnapshot {
  tools: DshBridgeToolDescriptor[];
  skills: DshBridgeSkillSummary[];
  commands: DshBridgeCommandDescriptor[];
  cwd?: string;
  warnings?: string[];
}

export interface DshBridgePromptSection {
  name: string;
  order?: number;
  text: string;
  complete?: boolean;
}

export interface DshBridgePromptContext {
  name: string;
  text: string;
}

export interface DshBridgeCommandResult {
  executed: boolean;
  commandId?: string;
  result?: {
    kind: 'success' | 'error';
    text?: string;
    sourceEventSeq?: number;
  };
}

export interface DshBridgePromptSnapshot {
  sections: DshBridgePromptSection[];
  contexts: DshBridgePromptContext[];
  warnings?: string[];
}

export interface DshBridgeToolError {
  message?: string;
  code?: string;
  name?: string;
}

export interface DshBridgeToolCallResult {
  isError: boolean;
  content: Array<Record<string, unknown>>;
  value?: unknown;
  error?: DshBridgeToolError;
}

export interface DshBridgeClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class DshBridgeClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DshBridgeClientOptions) {
    if (!options.baseUrl || !options.token) {
      throw new DshCompatError(
        'INVALID_ARGUMENT',
        'DSH bridge 需要 baseUrl 与 token'
      );
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/u, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 65000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number } = {}
  ): Promise<T> {
    const timeoutMs = init.timeoutMs ?? this.timeoutMs;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          'x-liri-bridge-token': this.token,
          ...(init.body !== undefined
            ? { 'content-type': 'application/json' }
            : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new DshCompatError(
        'BRIDGE_FAILED',
        `DSH bridge 请求失败：${path}`,
        { cause: error }
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new DshCompatError(
        'BRIDGE_FAILED',
        `DSH bridge 响应不是 JSON：${path}（HTTP ${response.status}）`,
        { cause: error }
      );
    }
    if (!response.ok) {
      const detail =
        payload &&
        typeof payload === 'object' &&
        'error' in payload &&
        typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : `HTTP ${response.status}`;
      throw new DshCompatError(
        'BRIDGE_FAILED',
        `DSH bridge 返回错误：${path}：${detail}`
      );
    }
    return payload as T;
  }

  async getEndpointStatus(): Promise<{
    ok: boolean;
    name?: string;
    pid?: number;
  }> {
    return this.request('/status');
  }

  async snapshot(): Promise<DshBridgeSnapshot> {
    const raw = await this.request<DshBridgeSnapshot>('/snapshot');
    return {
      tools: Array.isArray(raw.tools) ? raw.tools : [],
      skills: Array.isArray(raw.skills) ? raw.skills : [],
      commands: Array.isArray(raw.commands) ? raw.commands : [],
      ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
      ...(Array.isArray(raw.warnings) ? { warnings: raw.warnings } : {}),
    };
  }

  async getPrompt(): Promise<DshBridgePromptSnapshot> {
    const raw = await this.request<DshBridgePromptSnapshot>('/prompt');
    return {
      sections: Array.isArray(raw.sections) ? raw.sections : [],
      contexts: Array.isArray(raw.contexts) ? raw.contexts : [],
      ...(Array.isArray(raw.warnings) ? { warnings: raw.warnings } : {}),
    };
  }

  async executeCommand(
    line: string,
    options: { cwd?: string; timeoutMs?: number } = {}
  ): Promise<DshBridgeCommandResult> {
    const timeoutMs = options.timeoutMs ?? 35000;
    const raw = await this.request<{
      executed: boolean;
      commandId?: string;
      result?: DshBridgeCommandResult['result'];
    }>('/commands/execute', {
      method: 'POST',
      body: {
        line,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      },
      timeoutMs,
    });
    const result =
      raw.result && typeof raw.result === 'object' ? raw.result : undefined;
    return {
      executed: raw.executed === true,
      ...(typeof raw.commandId === 'string'
        ? { commandId: raw.commandId }
        : {}),
      ...(result
        ? {
            result: {
              kind: result.kind === 'error' ? 'error' : 'success',
              ...(typeof result.text === 'string' ? { text: result.text } : {}),
              ...(typeof result.sourceEventSeq === 'number'
                ? { sourceEventSeq: result.sourceEventSeq }
                : {}),
            },
          }
        : {}),
    };
  }

  async getSkill(name: string): Promise<DshBridgeSkillDefinition | null> {
    const result = await this.request<{
      skill: DshBridgeSkillDefinition | null;
    }>('/skills/get', { method: 'POST', body: { name } });
    return result.skill ?? null;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: { timeoutMs?: number } = {}
  ): Promise<DshBridgeToolCallResult> {
    const callTimeoutMs = options.timeoutMs ?? 60000;
    const raw = await this.request<DshBridgeToolCallResult>('/tools/call', {
      method: 'POST',
      body: {
        name,
        arguments: args,
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      },
      timeoutMs: callTimeoutMs + 5000,
    });
    return {
      isError: raw.isError === true,
      content: Array.isArray(raw.content) ? raw.content : [],
      ...(raw.value !== undefined ? { value: raw.value } : {}),
      ...(raw.error ? { error: raw.error } : {}),
    };
  }
}
