/**
 * VoiceSession
 * 语音会话生命周期管理
 * 桥接 WebSocket 连接 ↔ Provider Adapter ↔ VoiceToolBridge
 * 处理 Client→Server 事件路由、状态管理、会话摘要
 */

import { randomUUID } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
import { handleError } from '@openliri/infra/error';
import { VoiceEventBus } from './VoiceEventBus';
import { buildVoiceToolDeclarations } from './toolDeclarations';
import { VoiceToolBridge } from './VoiceToolBridge';
import {
  VOICE_SESSION_TRANSITIONS,
  type VoiceConnection,
  type VoiceClientEvent,
  type VoiceServerEvent,
  type VoiceSessionConfigEvent,
  type VoiceSessionSummary,
  type VoiceSessionState,
  type VoiceProviderAdapter,
} from './types';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import { GeminiLiveAdapter } from './GeminiLiveAdapter';
import { OpenAIRealtimeAdapter } from './OpenAIRealtimeAdapter';
// P33（2026-11-05）：原 `import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl'`
// （D-207 的 service→service 门面写法）在迁入 `packages/service` 后不可再用
// —— 包内不得引 `app/src` ⇒ 改为端口注入（`runtimePorts`），实现由 preflight 接线。
import {
  resolveVoiceToolManager,
  type VoiceSessionManagerPort,
  type VoiceTranscriptManagerPort,
} from './runtimePorts';
import type { ToolExecutorDelegate } from './VoiceToolBridge';
import {
  MessageType,
  MessageRole,
} from '@modules/session/types/UnifiedMessage';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { getAlertManager } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring';
import { getMetricsService } from '@openliri/infra/monitoring';
import type { HistogramMetric } from '@openliri/infra/monitoring';

/** 提供商标识到构造函数的映射 */
const PROVIDER_ADAPTERS: Record<
  string,
  new (apiKey: string) => VoiceProviderAdapter
> = {
  gemini: GeminiLiveAdapter,
  openai: OpenAIRealtimeAdapter,
};

/** 默认超时（毫秒） */
const VOICE_SESSION_TIMEOUT = 10 * 60 * 1000;

/** 会话集成选项 */
export interface SessionIntegrationOptions {
  sessionManager?: VoiceSessionManagerPort;
  transcriptManager?: VoiceTranscriptManagerPort;
  memoryManager?: MemoryManagerImpl;
  /** 用户侧转录文本回调（供命令路由等上游消费） */
  onUserTranscript?: (text: string) => void;
}

export class VoiceSession {
  private logger = getLogger('voice:session');

  /** 会话唯一标识 */
  readonly id: string;

  /** WebSocket 连接 */
  private connection: VoiceConnection;

  /** 事件总线 */
  private eventBus: VoiceEventBus;

  /** 工具桥接 */
  private toolBridge: VoiceToolBridge;

  /** Provider 适配器 */
  private adapter: VoiceProviderAdapter | null = null;

  /** 会话状态机（唯一状态事实源；注册到 StateMachineRegistry） */
  private readonly machine: StateMachine<VoiceSessionState>;
  /** 清理后不再自动重登记（避免已结束会话重新出现在 Registry） */
  private machineDisposed = false;

  /** 会话开始时间 */
  private _startedAt: number = 0;

  /** 会话结束时间 */
  private _endedAt: number = 0;

  /** 累计音频处理时间（毫秒） */
  private totalAudioMs: number = 0;

  /** 累计 LLM 处理时间（毫秒） */
  private totalLlmMs: number = 0;

  /** 输入 Token 数 */
  private inputTokens: number = 0;

  /** 输出 Token 数 */
  private outputTokens: number = 0;

  /** 工具调用次数 */
  private toolCallCount: number = 0;

  /** 错误记录 */
  private errors: string[] = [];

  /** 会话超时计时器 */
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  /** 连接断开展开函数 */
  private disconnectConnection: (() => void) | null = null;

  /** 活跃音频流计时器 */
  private audioTimerStart: number = 0;

  /** 会话管理器（集成注入） */
  private sessionManager: VoiceSessionManagerPort | null = null;

  /** 转录管理器（集成注入） */
  private transcriptManager: VoiceTranscriptManagerPort | null = null;

  /** 记忆管理器（集成注入） */
  private memoryManager: MemoryManagerImpl | null = null;

  /** 用户侧转录回调（集成注入，供命令路由消费） */
  private onUserTranscript: ((text: string) => void) | null = null;

  /**
   * 端到端延迟观测（§4.2 混合路由切换阈值数据源）
   * turn.started 记录本轮开始时间，首个 audio.delta 时记录端到端响应延迟。
   */
  private turnStartMs: number = 0;

  /** 端到端延迟直方图（惰性创建，按 provider 维度） */
  private e2eLatencyHistogram: HistogramMetric | null = null;
  /** 本轮完整响应计时起点（turn.started），用于统计 turn.started → turn.ended */
  private turnTotalStartMs: number = 0;
  private turnLatencyHistogram: HistogramMetric | null = null;

  constructor(
    connection: VoiceConnection,
    integrationOptions?: SessionIntegrationOptions
  ) {
    this.id = connection.id;
    this.connection = connection;
    this.eventBus = new VoiceEventBus();
    this.toolBridge = new VoiceToolBridge();
    this.machine = new StateMachine<VoiceSessionState>({
      initialState: 'idle',
      rules: VOICE_SESSION_TRANSITIONS,
      contextId: `voice:session:${this.id}`,
      criticalStates: ['error'],
    });
    this.registerMachine();
    this.sessionManager = integrationOptions?.sessionManager ?? null;
    this.transcriptManager = integrationOptions?.transcriptManager ?? null;
    this.onUserTranscript = integrationOptions?.onUserTranscript ?? null;
    this.memoryManager = integrationOptions?.memoryManager ?? null;
    this.setupConnectionHandlers();
    this.setupEventBusHandlers();
  }

  /** 获取当前状态 */
  get state(): VoiceSessionState {
    return this.machine.getState();
  }

  /** 获取会话状态机实例（R09-002：注册到 StateMachineRegistry） */
  getStateMachine(): StateMachine<VoiceSessionState> {
    if (!this.machineDisposed) {
      const registry = StateMachineRegistry.getInstance();
      const registryId = `voice:session:${this.id}`;
      if (
        registry.find(registryId) !==
        (this.machine as unknown as StateMachine<string>)
      ) {
        registry.register(
          registryId,
          this.machine as unknown as StateMachine<string>
        );
      }
    }
    return this.machine;
  }

  private registerMachine(): void {
    const registry = StateMachineRegistry.getInstance();
    const registryId = `voice:session:${this.id}`;
    const existing = registry.find(registryId);
    if (
      existing &&
      existing !== (this.machine as unknown as StateMachine<string>)
    ) {
      registry.unregister(registryId);
    }
    if (!existing) {
      registry.register(
        registryId,
        this.machine as unknown as StateMachine<string>
      );
    }
  }

  /** 获取事件总线 */
  get bus(): VoiceEventBus {
    return this.eventBus;
  }

  /** 获取工具桥接 */
  get tools(): VoiceToolBridge {
    return this.toolBridge;
  }

  /** 设置内部状态并更新事件总线，同时通过 WebSocket 推送状态变更 */
  private setState(state: VoiceSessionState): void {
    const previous = this.machine.getState();
    this.getStateMachine().transition(state, 'setState');
    this.eventBus.setState(state);

    // P2-2: 通过 WebSocket 向前端推送状态变更事件
    this.connection.send({
      type: 'session.state_change',
      state,
      previous,
      timestamp: Date.now(),
    });
  }

  /** 设置 WebSocket 连接的消息/关闭/错误处理器 */
  private setupConnectionHandlers(): void {
    this.connection.onMessage((event: VoiceClientEvent) => {
      this.eventBus.emitToServer(event);
    });

    this.connection.onClose((code: number, reason: string) => {
      this.handleDisconnect(`连接关闭 (code=${code}, reason=${reason})`);
    });

    this.connection.onError((error: Error) => {
      this.eventBus.emitError(error);
    });
  }

  /** 设置事件总线处理器 */
  private setupEventBusHandlers(): void {
    this.eventBus.onServerEvent((event: VoiceServerEvent) => {
      this.connection.send(event);
    });

    this.eventBus.onError((error: Error) => {
      this.errors.push(error.message);
      this.connection.send({
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: error.message,
      });
    });

    this.eventBus.onStateChange((state: VoiceSessionState) => {
      if (state === 'disconnected' || state === 'error') {
        this.cleanup();
      }
    });

    this.eventBus.onClientEvent((event: VoiceClientEvent) => {
      this.handleClientEvent(event);
    });
  }

  /** 处理来自客户端的各类事件 */
  private handleClientEvent(event: VoiceClientEvent): void {
    switch (event.type) {
      case 'session.config':
        this.handleConfig(event);
        break;

      case 'audio.append':
        this.handleAudioAppend(event);
        break;

      case 'audio.commit':
        this.handleAudioCommit();
        break;

      case 'frame.append':
        this.handleFrameAppend(event);
        break;

      case 'response.create':
        this.handleResponseCreate();
        break;

      case 'response.cancel':
        this.handleResponseCancel();
        break;

      case 'tool.result':
        this.handleToolResult(event);
        break;

      // P2-2: 心跳响应 — 前端 ping 请求，后端立即回应 pong
      case 'ping':
        this.connection.send({ type: 'pong', timestamp: Date.now() });
        break;
    }
  }

  /** 处理 session.config 事件 */
  private async handleConfig(config: VoiceSessionConfigEvent): Promise<void> {
    if (this.state !== 'idle' && this.state !== 'disconnected') {
      this.logger.warn('会话配置 · 无效状态', {
        sessionId: this.id,
        state: this.state,
      });
      this.connection.send({
        type: 'error',
        code: 'INVALID_STATE',
        message: `无法在 ${this.state} 状态下配置会话`,
      });
      return;
    }

    this.logger.info('会话配置 · 开始', {
      sessionId: this.id,
      provider: config.provider,
    });
    this.setState('connecting');
    this._startedAt = Date.now();

    try {
      const AdapterClass = PROVIDER_ADAPTERS[config.provider];
      if (!AdapterClass) {
        throw new Error(`不支持的提供商: ${config.provider}`);
      }

      const apiKey = this.resolveApiKey(config.provider);
      this.adapter = new AdapterClass(apiKey);

      // 工具桥接委托——连接 VoiceToolBridge 到全局 ToolManager
      // （P33：原 D-207 的 `getCoreAPI()` 门面 → 端口注入；未注入按 error 记录，不静默）
      const toolManager = resolveVoiceToolManager();
      if (!toolManager) {
        this.logger.error('工具管理器端口未注入，本轮会话不注册工具桥接', {
          sessionId: this.id,
        });
      }
      const toolDelegate: ToolExecutorDelegate | null = toolManager
        ? {
            executeTool: async (name, input) => {
              try {
                const result = await toolManager.executeTool(name, input, {
                  sessionId: this.id,
                });
                return JSON.stringify(result);
              } catch (err) {
                void handleError(
                  err instanceof Error ? err : new Error(String(err)),
                  { module: 'voice:session', action: 'executeTool' }
                );
                return JSON.stringify({
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            },
            getToolDeclarations: () =>
              buildVoiceToolDeclarations(toolManager.getAllTools()),
          }
        : null;
      if (toolDelegate) this.toolBridge.setDelegate(toolDelegate);

      // 设置工具桥接的进度回调
      this.toolBridge.setOnToolProgress((callId, summary) => {
        this.connection.send({
          type: 'tool.progress',
          callId,
          summary,
        });
      });

      // 设置工具桥接的结果回调
      this.toolBridge.setOnToolResult((callId, output) => {
        this.adapter?.sendToolResult(callId, output);
      });

      // 将工具声明列表传递给适配器（端口未注入 ⇒ 空列表，模型可见“本轮无工具”）
      const toolOptions = {
        tools: toolDelegate?.getToolDeclarations() ?? [],
      };

      // Phase 2-3: OTel 追踪——Provider 连接
      const otel = getOTelTracing();
      await otel.wrap(
        {
          name: 'voice.session.connect',
          attributes: {
            'voice.session_id': this.id,
            'voice.provider': config.provider,
          },
        },
        async () => {
          await this.adapter!.connect(
            config,
            (event: VoiceServerEvent) => {
              this.handleProviderEvent(event);
            },
            toolOptions
          );
        }
      )();

      // issue #2093：connect 期间断开/清理后不得继续置 connected 或访问空 adapter
      if (this.state === 'disconnected' || !this.adapter) {
        this.logger.info('会话配置 · 连接期间已断开，忽略完成态', {
          sessionId: this.id,
        });
        this.disconnectAdapter();
        return;
      }

      this.setState('connected');
      this.logger.info('会话配置 · 成功', {
        sessionId: this.id,
        provider: config.provider,
      });
      this.startTimeoutTimer();

      // 如果配置包含 brainAgent，则注入上下文
      if (config.brainAgent) {
        this.adapter.injectContext(
          `你正在与 ${config.brainAgent} 协作，请根据上下文回答。`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void handleError(err instanceof Error ? err : new Error(msg), {
        module: 'voice:session',
        action: 'handleConfig',
      });
      this.logger.error('会话配置 · 失败', {
        sessionId: this.id,
        provider: config.provider,
        error: msg,
      });
      this.errors.push(msg);
      this.setState('error');
      this.connection.send({
        type: 'error',
        code: 'CONFIG_FAILED',
        message: msg,
      });
    }
  }

  /** 处理 audio.append 事件 */
  private handleAudioAppend(event: { data: string }): void {
    if (!this.adapter) {
      this.logger.warn('音频追加 · 适配器未配置', { sessionId: this.id });
      this.connection.send({
        type: 'error',
        code: 'NOT_CONFIGURED',
        message: '会话未配置',
      });
      return;
    }

    if (this.state !== 'connected' && this.state !== 'active') {
      this.setState('active');
    }

    this.adapter.sendAudio(event.data);
  }

  /** 处理 audio.commit 事件 */
  private handleAudioCommit(): void {
    if (!this.adapter) return;

    this.adapter.commitAudio();
  }

  /** 处理 frame.append 事件 */
  private handleFrameAppend(event: { data: string; mimeType?: string }): void {
    if (!this.adapter) return;

    this.adapter.sendFrame(event.data, event.mimeType);
  }

  /** 处理 response.create 事件 */
  private handleResponseCreate(): void {
    if (!this.adapter) return;

    this.adapter.createResponse();
  }

  /** 处理 response.cancel 事件 */
  private handleResponseCancel(): void {
    if (!this.adapter) return;

    this.adapter.cancelResponse();
  }

  /** 处理 tool.result 事件 */
  private handleToolResult(event: { callId: string; output: string }): void {
    if (!this.adapter) return;

    this.adapter.sendToolResult(event.callId, event.output);
  }

  /** 处理来自 Provider 的事件 */
  private handleProviderEvent(event: VoiceServerEvent): void {
    // 断开过程中适配器上报的 session.ended 与 handleDisconnect 自身发送重复，过滤之
    if (event.type === 'session.ended' && this.state === 'disconnected') return;
    if (event.type === 'error') {
      // issue #2116：Provider 错误计入会话 errors（摘要/告警/OTel 同源）
      this.errors.push(event.message || event.code || 'Provider error');
      this.logger.error('Provider 错误事件', {
        sessionId: this.id,
        code: event.code,
        message: event.message,
      });
    }

    // §4.2 端到端延迟观测：本轮开始计时（用户音频到达 → 模型响应）
    if (event.type === 'turn.started') {
      const now = Date.now();
      this.turnStartMs = now;
      this.turnTotalStartMs = now;
    }

    // 整轮耗时（turn.started → turn.ended），与首包延迟互补
    if (event.type === 'turn.ended' && this.turnTotalStartMs > 0) {
      const totalLatencyMs = Date.now() - this.turnTotalStartMs;
      if (this.turnLatencyHistogram === null) {
        this.turnLatencyHistogram = getMetricsService().createHistogram({
          name: 'voice.session.turn_latency_ms',
          description:
            '实时语音会话整轮响应延迟（turn.started → turn.ended，ms）',
          labels: { module: 'voice:session' },
        });
      }
      this.turnLatencyHistogram.observe(totalLatencyMs);
      this.turnTotalStartMs = 0;
    }

    // 首个音频回包即端到端首包延迟（STT + LLM + TTS 首包）
    if (event.type === 'audio.delta' && this.turnStartMs > 0) {
      const latencyMs = Date.now() - this.turnStartMs;
      if (this.e2eLatencyHistogram === null) {
        this.e2eLatencyHistogram = getMetricsService().createHistogram({
          name: 'voice.session.e2e_latency_ms',
          description:
            '实时语音会话端到端响应延迟（turn.started → 首个音频回包，ms）',
          labels: { module: 'voice:session' },
        });
      }
      this.e2eLatencyHistogram.observe(latencyMs);
      this.turnStartMs = 0;
    }

    // 用户侧转写完成（3.11/P2-1）——持久化到 TranscriptManager（USER 角色）
    if (event.type === 'transcript.user') {
      this.logger.info('用户侧转写完成', {
        sessionId: this.id,
        textLength: event.text.length,
      });

      if (this.transcriptManager) {
        const message: UnifiedMessage = {
          id: randomUUID(),
          sessionId: this.id,
          type: MessageType.USER,
          role: MessageRole.USER,
          content: event.text,
          timestamp: Date.now(),
        };

        this.transcriptManager.recordMessage(this.id, message).catch((err) => {
          void handleError(
            err instanceof Error ? err : new Error(String(err)),
            { module: 'voice:session', action: 'recordMessage' }
          );
          this.logger.error('用户侧转写持久化失败', {
            sessionId: this.id,
            error: String(err),
          });
        });
      }

      if (this.onUserTranscript) {
        try {
          this.onUserTranscript(event.text);
        } catch (err) {
          void handleError(
            err instanceof Error ? err : new Error(String(err)),
            { module: 'voice:session', action: 'onUserTranscript' }
          );
        }
      }
    }

    // 转录完成——持久化到 TranscriptManager
    if (event.type === 'transcript.done') {
      this.logger.info('转录完成', {
        sessionId: this.id,
        textLength: event.text.length,
      });

      if (this.transcriptManager) {
        const message: UnifiedMessage = {
          id: randomUUID(),
          sessionId: this.id,
          type: MessageType.ASSISTANT,
          role: MessageRole.ASSISTANT,
          content: event.text,
          timestamp: Date.now(),
        };

        this.transcriptManager.recordMessage(this.id, message).catch((err) => {
          void handleError(
            err instanceof Error ? err : new Error(String(err)),
            { module: 'voice:session', action: 'recordMessage' }
          );
          this.logger.error('转录持久化失败', {
            sessionId: this.id,
            error: String(err),
          });
        });
      }
    }

    // 收集指标
    if (event.type === 'tool.call') {
      this.toolCallCount++;
      this.logger.info('工具调用事件', {
        sessionId: this.id,
        toolName: event.name,
        callId: event.id,
      });

      // Phase 2-3: OTel 追踪——工具调用
      getOTelTracing().wrap(
        {
          name: 'voice.tool.call',
          attributes: {
            'voice.session_id': this.id,
            'voice.tool_name': event.name ?? 'unknown',
            'voice.tool_call_id': event.id ?? 'unknown',
          },
        },
        () => {
          void this.toolBridge.onToolCall(event);
        }
      )();
      return;
    }

    if (event.type === 'latency.metrics') {
      this.totalAudioMs += event.audioMs;
      this.totalLlmMs += event.llmMs;
    }

    if (event.type === 'usage.metrics') {
      this.inputTokens += event.inputTokens;
      this.outputTokens += event.outputTokens;
    }

    this.connection.send(event);
  }

  /** 处理断开连接 */
  private handleDisconnect(reason: string): void {
    // 幂等：已断开后重复 close()/onClose 不再重复上报/记录
    if (this.state === 'disconnected') return;

    // issue #2089：先确定结束时间，后续 OTel 耗时/清理记忆摘要使用同一时间
    this._endedAt = Date.now();

    // Phase 2-1: 同步 Token 用量到会话系统
    if (this.sessionManager) {
      const totalTokens = this.inputTokens + this.outputTokens;
      if (totalTokens > 0) {
        this.sessionManager.recordTokenConsumption(
          this.id,
          totalTokens,
          'per_session'
        );
        this.logger.info('Token 用量已同步', {
          sessionId: this.id,
          inputTokens: this.inputTokens,
          outputTokens: this.outputTokens,
          totalTokens,
        });
      }
    }

    // Phase 2-2: 上报语音指标到告警系统
    if (this.errors.length > 0) {
      const alertManager = getAlertManager();
      alertManager.evaluateRules({
        'voice.errors_total': [this.errors.length],
      });
    }

    // Phase 2-3: OTel 追踪——会话断开清理
    const otel = getOTelTracing();
    otel.wrap(
      {
        name: 'voice.session.disconnect',
        attributes: {
          'voice.session_id': this.id,
          'voice.reason': reason,
          'voice.duration_ms': String(this._endedAt - this._startedAt),
          'voice.error_count': String(this.errors.length),
          'voice.token_total': String(this.inputTokens + this.outputTokens),
        },
      },
      () => {
        this.logger.info('会话断开', { sessionId: this.id, reason });
        this.setState('disconnected');

        this.disconnectAdapter();
        this.clearTimeoutTimer();

        this.connection.send({
          type: 'session.ended',
          summary: reason,
          duration: this._endedAt - this._startedAt,
        });
        // issue #2082：关闭底层 WebSocket，避免连接泄漏/客户端收不到关闭
        try {
          this.connection.close();
        } catch {
          // 连接可能已关闭
        }
      }
    )();
  }

  /** 断开适配器连接 */
  private disconnectAdapter(): void {
    if (this.adapter) {
      try {
        this.adapter.disconnect();
      } catch (_err) {
        void handleError(new Error('disconnectAdapter'), {
          module: 'voice:session',
          action: 'disconnectAdapter',
        });
        // 忽略断开时的错误
      }
      this.adapter = null;
    }
  }

  /** 清理资源 */
  private cleanup(): void {
    this.logger.info('会话清理', { sessionId: this.id });
    this.machineDisposed = true;
    const registry = StateMachineRegistry.getInstance();
    const registryId = `voice:session:${this.id}`;
    if (
      registry.find(registryId) ===
      (this.machine as unknown as StateMachine<string>)
    ) {
      registry.unregister(registryId);
    }
    this.saveSessionToMemory();
    this.disconnectAdapter();
    this.clearTimeoutTimer();
    this.eventBus.clear();
    this.toolBridge.clearActiveTools();
  }

  /** 启动会话超时计时器 */
  private startTimeoutTimer(): void {
    this.clearTimeoutTimer();

    this.timeoutTimer = setTimeout(() => {
      this.handleDisconnect('会话超时');
    }, VOICE_SESSION_TIMEOUT);
  }

  /** 清除超时计时器 */
  private clearTimeoutTimer(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  /** 获取会话摘要 */
  getSummary(): VoiceSessionSummary {
    return {
      sessionId: this.id,
      state: this.state,
      startedAt: this._startedAt,
      endedAt: this._endedAt || undefined,
      duration: this._endedAt
        ? this._endedAt - this._startedAt
        : Date.now() - this._startedAt,
      totalAudioMs: this.totalAudioMs,
      totalLlmMs: this.totalLlmMs,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      toolCalls: this.toolCallCount,
      errors: this.errors,
    };
  }

  /**
   * 解析提供商 API Key
   * 仅从环境变量读取（<PROVIDER>_API_KEY / <provider>_API_KEY）
   */
  private resolveApiKey(provider: string): string {
    const envKey = `${provider.toUpperCase()}_API_KEY`;
    const key =
      readUtilEnv(envKey) || readUtilEnv(`${provider}_API_KEY`) || '';

    if (!key) {
      throw new Error(`未设置 ${provider} API Key，请设置环境变量 ${envKey}`);
    }

    return key;
  }

  /** 主动断开会话 */
  close(): void {
    this.handleDisconnect('用户主动结束');
  }

  /** 将会话摘要保存到记忆系统 */
  private saveSessionToMemory(): void {
    if (!this.memoryManager) {
      return;
    }

    const summary = this.getSummary();
    const durationSec = Math.round(summary.duration / 1000);
    const content = [
      `## 语音会话摘要`,
      ``,
      `**会话 ID**: ${summary.sessionId}`,
      `**开始时间**: ${new Date(summary.startedAt).toISOString()}`,
      summary.endedAt
        ? `**结束时间**: ${new Date(summary.endedAt).toISOString()}`
        : '',
      `**持续时长**: ${durationSec} 秒`,
      `**状态**: ${summary.state}`,
      ``,
      `**音频处理**: ${(summary.totalAudioMs / 1000).toFixed(1)} 秒`,
      `**LLM 处理**: ${(summary.totalLlmMs / 1000).toFixed(1)} 秒`,
      `**输入词元**: ${summary.inputTokens}`,
      `**输出词元**: ${summary.outputTokens}`,
      `**工具调用**: ${summary.toolCalls} 次`,
      summary.errors.length > 0 ? `**错误数**: ${summary.errors.length}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    this.memoryManager
      .createMemory({
        content,
        metadata: {
          name: `语音会话 ${this.id.slice(0, 8)}`,
          description: `语音会话摘要 (${durationSec} 秒)`,
          type: 'CONVERSATION',
          tags: ['voice', 'session'],
          createdAt: new Date(summary.startedAt),
          updatedAt: new Date(),
        },
      })
      .catch((err: unknown) => {
        void handleError(err instanceof Error ? err : new Error(String(err)), {
          module: 'voice:session',
          action: 'createMemory',
        });
        this.logger.warn('记忆写入失败', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
}
