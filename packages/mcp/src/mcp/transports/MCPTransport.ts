/**
 * MCP传输层基础类
 */

import {
  MCPRequest,
  MCPResponse,
  MCPClientState,
  MCPTransport as IMCPTransport,
} from '../types';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { McpTlsManager, type McpTlsConfig } from './McpTlsManager';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import type { TransitionRules } from '@openliri/infra/state/engine/types';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('services:mcp:transports:MCPTransport');

/**
 * MCP 传输连接状态转移规则表（唯一转移事实源，2027-01-02 迁移）。
 *
 * 现状传输实现实际写入 `connected`/`disconnected`（子类直写经受控 setter 走转移表）；
 * 其余状态为协议预留态，均定义出边以保持可达。
 */
export const MCP_TRANSPORT_TRANSITIONS: TransitionRules<MCPClientState> = {
  disconnected: ['connecting', 'connected', 'error', 'disconnecting'],
  connecting: [
    'connected',
    'authenticating',
    'ready',
    'error',
    'disconnected',
    'disconnecting',
  ],
  connected: [
    'authenticating',
    'ready',
    'disconnecting',
    'error',
    'disconnected',
  ],
  authenticating: [
    'connected',
    'ready',
    'error',
    'disconnected',
    'disconnecting',
  ],
  ready: [
    'connected',
    'authenticating',
    'disconnecting',
    'error',
    'disconnected',
  ],
  error: ['disconnected', 'connecting', 'connected', 'disconnecting'],
  disconnecting: ['disconnected', 'error', 'connected'],
};

/**
 * MCP传输层基础类
 * 具体传输实现（Stdio, HTTP, WebSocket等）在增强层中
 */
export abstract class MCPTransport implements IMCPTransport {
  /** 连接状态机（唯一状态事实源；注册到 StateMachineRegistry） */
  private readonly machine: StateMachine<MCPClientState>;
  private readonly registryId: string;
  private static transportSeq = 0;
  /** TLS 管理器 */
  protected tlsManager: McpTlsManager;

  constructor(tlsConfig?: Partial<McpTlsConfig>) {
    this.tlsManager = new McpTlsManager(tlsConfig);
    this.registryId = `mcp:transport:${++MCPTransport.transportSeq}`;
    this.machine = new StateMachine<MCPClientState>({
      initialState: 'disconnected',
      rules: MCP_TRANSPORT_TRANSITIONS,
      contextId: this.registryId,
      criticalStates: ['error'],
    });
    StateMachineRegistry.getInstance().register(
      this.registryId,
      this.machine as unknown as StateMachine<string>
    );
  }

  /** 获取连接状态机实例（R09-002：注册到 StateMachineRegistry） */
  getStateMachine(): StateMachine<MCPClientState> {
    const registry = StateMachineRegistry.getInstance();
    if (
      registry.find(this.registryId) !==
      (this.machine as unknown as StateMachine<string>)
    ) {
      registry.register(
        this.registryId,
        this.machine as unknown as StateMachine<string>
      );
    }
    return this.machine;
  }

  private setConnectionState(state: MCPClientState, reason: string): void {
    this.getStateMachine().transition(state, reason);
  }

  /**
   * 连接布尔视图（由状态机派生；子类既有 `this.connected = true/false` 写入
   * 统一经状态机转移，禁止绕过转移表）。
   */
  protected get connected(): boolean {
    return this.getStateMachine().getState() === 'connected';
  }

  protected set connected(value: boolean) {
    this.setConnectionState(
      value ? 'connected' : 'disconnected',
      value ? 'connected=true' : 'connected=false'
    );
  }

  /**
   * 获取 TLS 管理器
   */
  getTlsManager(): McpTlsManager {
    return this.tlsManager;
  }

  /**
   * 设置 TLS 配置
   */
  setTlsConfig(config: Partial<McpTlsConfig>): void {
    this.tlsManager = new McpTlsManager(config);
  }

  /**
   * 发送请求
   */
  abstract send(request: MCPRequest): Promise<MCPResponse>;

  /**
   * 连接
   */
  async connect(): Promise<void> {
    this.setConnectionState('connected', 'connect');
  }

  /**
   * 断开连接
   */
  disconnect(): void {
    this.setConnectionState('disconnected', 'disconnect');
  }

  /**
   * 关闭连接
   */
  async close(): Promise<void> {
    this.disconnect();
  }

  /**
   * 检查连接状态
   */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * 获取连接状态
   */
  get state(): MCPClientState {
    return this.getStateMachine().getState();
  }

  /**
   * 接收响应（子类可重写）
   */
  receive(): AsyncIterable<MCPResponse> {
    throw new AppError(
      'receive() not implemented by this transport',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }

  /**
   * 事件监听（子类可重写）
   */
  on(_event: string, _listener: (...args: unknown[]) => void): void {
    // 子类可重写以实现具体的事件监听逻辑
  }
}
