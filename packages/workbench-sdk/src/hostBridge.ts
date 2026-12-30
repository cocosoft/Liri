/**
 * T8：版本化 HostBridge RPC 协议（iframe/webview ↔ 宿主）。
 *
 * 第三方 UI 默认不可信：只暴露最小 API（listTools/callTool/getScopedConfig/
 * openArtifact/navigate），版本不匹配/未知方法返回结构化错误，不抛宿主内部异常。
 */

export const HOST_BRIDGE_API_VERSION = 1;

export type HostBridgeMethod =
  | 'listTools'
  | 'callTool'
  | 'getScopedConfig'
  | 'openArtifact'
  | 'navigate';

export interface HostBridgeRequest {
  kind: 'liri-host-bridge-request';
  version: number;
  id: string;
  method: HostBridgeMethod;
  params?: Record<string, unknown>;
}

export interface HostBridgeResponse {
  kind: 'liri-host-bridge-response';
  version: number;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code:
      | 'invalid_request'
      | 'version_mismatch'
      | 'unknown_method'
      | 'forbidden'
      | 'execution_failed'
      | 'timeout';
    message: string;
  };
}

export interface HostBridgeImplementation {
  listTools?: () => Promise<unknown> | unknown;
  callTool?: (params: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<unknown> | unknown;
  getScopedConfig?: (params: {
    key: string;
  }) => Promise<unknown> | unknown;
  openArtifact?: (params: {
    path: string;
  }) => Promise<unknown> | unknown;
  navigate?: (params: { path: string }) => Promise<unknown> | unknown;
}

const METHODS: readonly HostBridgeMethod[] = [
  'listTools',
  'callTool',
  'getScopedConfig',
  'openArtifact',
  'navigate',
];

export function isHostBridgeRequest(value: unknown): value is HostBridgeRequest {
  if (!value || typeof value !== 'object') return false;
  const req = value as Partial<HostBridgeRequest>;
  return (
    req.kind === 'liri-host-bridge-request' &&
    typeof req.id === 'string' &&
    typeof req.method === 'string'
  );
}

export function errorResponse(
  id: string,
  code: HostBridgeResponse['error'] extends infer E
    ? E extends { code: infer C }
      ? C
      : never
    : never,
  message: string,
  version: number = HOST_BRIDGE_API_VERSION
): HostBridgeResponse {
  return {
    kind: 'liri-host-bridge-response',
    version,
    id,
    ok: false,
    error: { code, message },
  };
}

export function okResponse(
  id: string,
  result: unknown,
  version: number = HOST_BRIDGE_API_VERSION
): HostBridgeResponse {
  return {
    kind: 'liri-host-bridge-response',
    version,
    id,
    ok: true,
    result,
  };
}

/**
 * 处理一条来自 iframe 的 RPC 消息。`allowedOrigin` 由宿主按 manifest 配置传入；
 * 未匹配 origin 一律 `forbidden`（fail-closed）。
 */
export async function handleHostBridgeMessage(
  raw: unknown,
  impl: HostBridgeImplementation,
  options: { allowedOrigin: string; origin?: string; version?: number } = {
    allowedOrigin: '',
  }
): Promise<HostBridgeResponse> {
  const version = options.version ?? HOST_BRIDGE_API_VERSION;
  if (!isHostBridgeRequest(raw)) {
    return errorResponse('unknown', 'invalid_request', 'Invalid host bridge request', version);
  }
  const req = raw;
  if (req.version !== version) {
    return errorResponse(
      req.id,
      'version_mismatch',
      `Host bridge API version mismatch: expected ${version}, got ${req.version}`,
      version
    );
  }
  if (!options.allowedOrigin || options.origin !== options.allowedOrigin) {
    return errorResponse(req.id, 'forbidden', 'Origin is not allowed', version);
  }
  if (!METHODS.includes(req.method)) {
    return errorResponse(req.id, 'unknown_method', `Unknown method: ${req.method}`, version);
  }
  try {
    const params = req.params ?? {};
    let result: unknown;
    switch (req.method) {
      case 'listTools':
        result = await impl.listTools?.();
        break;
      case 'callTool': {
        const name = params.name;
        if (typeof name !== 'string' || !name) {
          return errorResponse(req.id, 'invalid_request', 'callTool requires name', version);
        }
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        result = await impl.callTool?.({ name, arguments: args });
        break;
      }
      case 'getScopedConfig': {
        const key = params.key;
        if (typeof key !== 'string' || !key) {
          return errorResponse(req.id, 'invalid_request', 'getScopedConfig requires key', version);
        }
        result = await impl.getScopedConfig?.({ key });
        break;
      }
      case 'openArtifact': {
        const path = params.path;
        if (typeof path !== 'string' || !path) {
          return errorResponse(req.id, 'invalid_request', 'openArtifact requires path', version);
        }
        result = await impl.openArtifact?.({ path });
        break;
      }
      case 'navigate': {
        const path = params.path;
        if (typeof path !== 'string' || !path) {
          return errorResponse(req.id, 'invalid_request', 'navigate requires path', version);
        }
        result = await impl.navigate?.({ path });
        break;
      }
    }
    return okResponse(req.id, result, version);
  } catch (error) {
    return errorResponse(
      req.id,
      'execution_failed',
      error instanceof Error ? error.message : String(error),
      version
    );
  }
}

export interface IframeBridgeClientOptions {
  targetWindow: Pick<Window, 'postMessage'>;
  targetOrigin: string;
  timeoutMs?: number;
  version?: number;
}

/**
 * 扩展 iframe 侧调用宿主的最小客户端（postMessage + id 关联 + 超时）。
 */
export class IframeHostBridgeClient {
  private seq = 0;
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly options: IframeBridgeClientOptions) {}

  async call(
    method: HostBridgeMethod,
    params?: Record<string, unknown>
  ): Promise<unknown> {
    const id = `rpc-${Date.now()}-${++this.seq}`;
    const version = this.options.version ?? HOST_BRIDGE_API_VERSION;
    const timeoutMs = this.options.timeoutMs ?? 10_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Host bridge timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const request: HostBridgeRequest = {
        kind: 'liri-host-bridge-request',
        version,
        id,
        method,
        ...(params ? { params } : {}),
      };
      this.options.targetWindow.postMessage(request, this.options.targetOrigin);
    });
  }

  handleResponse(message: unknown): void {
    if (!message || typeof message !== 'object') return;
    const response = message as Partial<HostBridgeResponse>;
    if (response.kind !== 'liri-host-bridge-response') return;
    if (typeof response.id !== 'string') return;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.id);
    if (response.ok) pending.resolve(response.result);
    else pending.reject(new Error(response.error?.message ?? 'Host bridge error'));
  }
}
