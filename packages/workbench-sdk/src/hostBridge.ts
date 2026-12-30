/**
 * T8/R1：版本化 HostBridge RPC 协议（iframe/webview ↔ 宿主）。
 *
 * 第三方 UI 默认不可信：只暴露最小 API（listTools/callTool/getScopedConfig/
 * openArtifact/navigate），版本不匹配/未知方法/越权 token 返回结构化错误，
 * 不抛宿主内部异常。
 */

export const HOST_BRIDGE_API_VERSION = 1;

export type HostBridgeMethod =
  | 'listTools'
  | 'callTool'
  | 'getScopedConfig'
  | 'openArtifact'
  | 'navigate'
  | 'theme.get'
  | 'hotkey.register'
  | 'composer.attachContext'
  | 'storage.get'
  | 'storage.set'
  | 'storage.delete'
  | 'storage.list'
  | 'artifact.openInExtension'
  | 'notification.show';

export interface HostBridgeCapabilityToken {
  id: string;
  extensionId: string;
  sessionId: string;
  /** 最小 scope 集合（如 tools/config/workbench.ui） */
  scopes: string[];
  issuedAt: number;
  expiresAt: number;
  revoked?: boolean;
}

const METHOD_REQUIRED_SCOPES: Record<HostBridgeMethod, readonly string[]> = {
  listTools: ['tools', 'mcp.client'],
  callTool: ['tools', 'mcp.client'],
  getScopedConfig: ['config'],
  openArtifact: ['tools', 'workbench.ui'],
  navigate: ['workbench.ui'],
  'theme.get': ['workbench.ui'],
  'hotkey.register': ['workbench.ui'],
  'composer.attachContext': ['composer'],
  'storage.get': ['storage'],
  'storage.set': ['storage'],
  'storage.delete': ['storage'],
  'storage.list': ['storage'],
  'artifact.openInExtension': ['workbench.ui', 'tools'],
  'notification.show': ['workbench.ui'],
};

const COMPOSER_CONTEXT_TYPES = ['text', 'file', 'table', 'selection'] as const;
export type HostBridgeComposerContextType =
  (typeof COMPOSER_CONTEXT_TYPES)[number];

function isSafeStorageKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value) &&
    !value.includes('..')
  );
}

export interface HostBridgeRequest {
  kind: 'liri-host-bridge-request';
  version: number;
  id: string;
  method: HostBridgeMethod;
  params?: Record<string, unknown>;
  token?: HostBridgeCapabilityToken;
}

export type HostBridgeErrorCode =
  | 'invalid_request'
  | 'version_mismatch'
  | 'unknown_method'
  | 'forbidden'
  | 'token_invalid'
  | 'token_expired'
  | 'token_scope'
  | 'execution_failed'
  | 'timeout';

export interface HostBridgeResponse {
  kind: 'liri-host-bridge-response';
  version: number;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: HostBridgeErrorCode;
    message: string;
  };
}

export interface HostBridgeImplementation {
  listTools?: () => Promise<unknown> | unknown;
  callTool?: (params: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<unknown> | unknown;
  getScopedConfig?: (params: { key: string }) => Promise<unknown> | unknown;
  openArtifact?: (params: { path: string }) => Promise<unknown> | unknown;
  navigate?: (params: { path: string }) => Promise<unknown> | unknown;
  getTheme?: () => Promise<unknown> | unknown;
  registerHotkey?: (params: {
    accelerator: string;
    id?: string;
  }) => Promise<unknown> | unknown;
  attachContext?: (params: {
    type: HostBridgeComposerContextType;
    title?: string;
    content?: string;
    filePath?: string;
  }) => Promise<unknown> | unknown;
  getStorage?: (params: { key: string }) => Promise<unknown> | unknown;
  setStorage?: (params: {
    key: string;
    value: unknown;
  }) => Promise<unknown> | unknown;
  deleteStorage?: (params: { key: string }) => Promise<unknown> | unknown;
  listStorage?: () => Promise<unknown> | unknown;
  openInExtension?: (params: {
    extensionId: string;
    payload?: Record<string, unknown>;
  }) => Promise<unknown> | unknown;
  showNotification?: (params: {
    title: string;
    message: string;
    level?: string;
  }) => Promise<unknown> | unknown;
}

const METHODS: readonly HostBridgeMethod[] = [
  'listTools',
  'callTool',
  'getScopedConfig',
  'openArtifact',
  'navigate',
  'theme.get',
  'hotkey.register',
  'composer.attachContext',
  'storage.get',
  'storage.set',
  'storage.delete',
  'storage.list',
  'artifact.openInExtension',
  'notification.show',
];

export function mintHostBridgeToken(params: {
  extensionId: string;
  sessionId: string;
  scopes: readonly string[];
  ttlMs?: number;
  now?: number;
}): HostBridgeCapabilityToken {
  const issuedAt = params.now ?? Date.now();
  const ttlMs = params.ttlMs ?? 5 * 60 * 1000;
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${issuedAt}-${Math.random().toString(36).slice(2)}`;
  return {
    id: `hb-${random}`,
    extensionId: params.extensionId,
    sessionId: params.sessionId,
    scopes: [...new Set(params.scopes)],
    issuedAt,
    expiresAt: issuedAt + ttlMs,
  };
}

export function isHostBridgeTokenValid(
  token: HostBridgeCapabilityToken | undefined,
  params: {
    method: HostBridgeMethod;
    extensionId?: string;
    sessionId?: string;
    now?: number;
  }
): { valid: boolean; code?: HostBridgeErrorCode; message?: string } {
  if (!token || typeof token !== 'object') {
    return {
      valid: false,
      code: 'token_invalid',
      message: 'Missing capability token',
    };
  }
  if (token.revoked) {
    return {
      valid: false,
      code: 'token_invalid',
      message: 'Capability token revoked',
    };
  }
  if (params.extensionId && token.extensionId !== params.extensionId) {
    return {
      valid: false,
      code: 'token_invalid',
      message: 'Token extension mismatch',
    };
  }
  if (params.sessionId && token.sessionId !== params.sessionId) {
    return {
      valid: false,
      code: 'token_invalid',
      message: 'Token session mismatch',
    };
  }
  const now = params.now ?? Date.now();
  if (token.expiresAt <= now) {
    return {
      valid: false,
      code: 'token_expired',
      message: 'Capability token expired',
    };
  }
  if (token.issuedAt > now + 60_000) {
    return {
      valid: false,
      code: 'token_invalid',
      message: 'Token issuedAt is in the future',
    };
  }
  const required = METHOD_REQUIRED_SCOPES[params.method];
  if (!required.some((scope) => token.scopes.includes(scope))) {
    return {
      valid: false,
      code: 'token_scope',
      message: `Token lacks required scope for ${params.method}`,
    };
  }
  return { valid: true };
}

export function isHostBridgeRequest(
  value: unknown
): value is HostBridgeRequest {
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
  code: HostBridgeErrorCode,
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
 * 未匹配 origin 一律 `forbidden`（fail-closed）。提供 token 时按能力 scope 校验；
 * `requireToken=true` 时缺失 token 也拒绝。
 */
export async function handleHostBridgeMessage(
  raw: unknown,
  impl: HostBridgeImplementation,
  options: {
    allowedOrigin: string;
    origin?: string;
    version?: number;
    token?: HostBridgeCapabilityToken;
    requireToken?: boolean;
    extensionId?: string;
    sessionId?: string;
    now?: number;
  } = {
    allowedOrigin: '',
  }
): Promise<HostBridgeResponse> {
  const version = options.version ?? HOST_BRIDGE_API_VERSION;
  if (!isHostBridgeRequest(raw)) {
    return errorResponse(
      'unknown',
      'invalid_request',
      'Invalid host bridge request',
      version
    );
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
    return errorResponse(
      req.id,
      'unknown_method',
      `Unknown method: ${req.method}`,
      version
    );
  }
  if (options.requireToken || options.token || req.token) {
    const token = options.token ?? req.token;
    const validation = isHostBridgeTokenValid(token, {
      method: req.method,
      extensionId: options.extensionId,
      sessionId: options.sessionId,
      now: options.now,
    });
    if (!validation.valid) {
      return errorResponse(
        req.id,
        validation.code ?? 'token_invalid',
        validation.message ?? 'Invalid capability token',
        version
      );
    }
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
          return errorResponse(
            req.id,
            'invalid_request',
            'callTool requires name',
            version
          );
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
          return errorResponse(
            req.id,
            'invalid_request',
            'getScopedConfig requires key',
            version
          );
        }
        result = await impl.getScopedConfig?.({ key });
        break;
      }
      case 'openArtifact': {
        const path = params.path;
        if (typeof path !== 'string' || !path) {
          return errorResponse(
            req.id,
            'invalid_request',
            'openArtifact requires path',
            version
          );
        }
        result = await impl.openArtifact?.({ path });
        break;
      }
      case 'navigate': {
        const path = params.path;
        if (typeof path !== 'string' || !path) {
          return errorResponse(
            req.id,
            'invalid_request',
            'navigate requires path',
            version
          );
        }
        result = await impl.navigate?.({ path });
        break;
      }
      case 'theme.get':
        result = await impl.getTheme?.();
        break;
      case 'hotkey.register': {
        const accelerator = params.accelerator;
        if (typeof accelerator !== 'string' || !accelerator.trim()) {
          return errorResponse(
            req.id,
            'invalid_request',
            'hotkey.register requires accelerator',
            version
          );
        }
        const id = typeof params.id === 'string' ? params.id : undefined;
        result = await impl.registerHotkey?.({
          accelerator: accelerator.trim(),
          ...(id ? { id } : {}),
        });
        break;
      }
      case 'composer.attachContext': {
        const type = params.type;
        if (
          typeof type !== 'string' ||
          !(COMPOSER_CONTEXT_TYPES as readonly string[]).includes(type)
        ) {
          return errorResponse(
            req.id,
            'invalid_request',
            'composer.attachContext requires valid type',
            version
          );
        }
        const content =
          typeof params.content === 'string' ? params.content : undefined;
        const filePath =
          typeof params.filePath === 'string' ? params.filePath : undefined;
        if (content && content.length > 100_000) {
          return errorResponse(
            req.id,
            'invalid_request',
            'composer.attachContext content exceeds limit',
            version
          );
        }
        if (type === 'text' || type === 'selection' || type === 'table') {
          if (!content || !content.trim()) {
            return errorResponse(
              req.id,
              'invalid_request',
              'composer.attachContext requires content',
              version
            );
          }
        }
        if (type === 'file' && (!filePath || !filePath.trim())) {
          return errorResponse(
            req.id,
            'invalid_request',
            'composer.attachContext file requires filePath',
            version
          );
        }
        const title =
          typeof params.title === 'string' ? params.title : undefined;
        result = await impl.attachContext?.({
          type: type as HostBridgeComposerContextType,
          ...(title ? { title } : {}),
          ...(content ? { content } : {}),
          ...(filePath ? { filePath } : {}),
        });
        break;
      }
      case 'storage.get':
      case 'storage.delete': {
        const key = params.key;
        if (!isSafeStorageKey(key)) {
          return errorResponse(
            req.id,
            'invalid_request',
            `${req.method} requires a safe key`,
            version
          );
        }
        result =
          req.method === 'storage.get'
            ? await impl.getStorage?.({ key })
            : await impl.deleteStorage?.({ key });
        break;
      }
      case 'storage.set': {
        const key = params.key;
        if (!isSafeStorageKey(key)) {
          return errorResponse(
            req.id,
            'invalid_request',
            'storage.set requires a safe key',
            version
          );
        }
        if (!('value' in params)) {
          return errorResponse(
            req.id,
            'invalid_request',
            'storage.set requires value',
            version
          );
        }
        result = await impl.setStorage?.({ key, value: params.value });
        break;
      }
      case 'storage.list':
        result = await impl.listStorage?.();
        break;
      case 'artifact.openInExtension': {
        const extensionId = params.extensionId;
        if (typeof extensionId !== 'string' || !extensionId.trim()) {
          return errorResponse(
            req.id,
            'invalid_request',
            'artifact.openInExtension requires extensionId',
            version
          );
        }
        const payload =
          params.payload && typeof params.payload === 'object'
            ? (params.payload as Record<string, unknown>)
            : undefined;
        result = await impl.openInExtension?.({
          extensionId: extensionId.trim(),
          ...(payload ? { payload } : {}),
        });
        break;
      }
      case 'notification.show': {
        const title = params.title;
        const message = params.message;
        if (
          typeof title !== 'string' ||
          !title.trim() ||
          typeof message !== 'string' ||
          !message.trim()
        ) {
          return errorResponse(
            req.id,
            'invalid_request',
            'notification.show requires title and message',
            version
          );
        }
        const level =
          typeof params.level === 'string' ? params.level : undefined;
        result = await impl.showNotification?.({
          title: title.trim(),
          message: message.trim(),
          ...(level ? { level } : {}),
        });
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
  capabilityToken?: HostBridgeCapabilityToken;
}

/**
 * 扩展 iframe 侧调用宿主的最小客户端（postMessage + id 关联 + 超时）。
 */
export class IframeHostBridgeClient {
  private seq = 0;
  private readonly pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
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
        ...(this.options.capabilityToken
          ? { token: this.options.capabilityToken }
          : {}),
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
    else
      pending.reject(new Error(response.error?.message ?? 'Host bridge error'));
  }
}
